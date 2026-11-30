import { describe, expect, it } from 'bun:test';
import { DAB_ANGLE, DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_PIPE_FRAME, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from './interpolator';
import {
  dabStreamBounds,
  renderDabsToCanvas2D,
  renderDabsToRgba,
  type DabCanvasTarget,
  type DabTipPixels,
} from './renderer';
import type { RasterBrushPresetBodyV1 } from './schema';

function makeDabBuffer(dabs: Array<{
  x: number;
  y: number;
  size: number;
  opacity: number;
  flow: number;
  angle?: number;
  pipeFrame?: number;
  hardness?: number;
}>): Float32Array {
  const buf = new Float32Array(dabs.length * DAB_STRIDE);
  for (let i = 0; i < dabs.length; i++) {
    const d = dabs[i];
    const o = i * DAB_STRIDE;
    buf[o + DAB_X] = d.x;
    buf[o + DAB_Y] = d.y;
    buf[o + DAB_SIZE] = d.size;
    buf[o + DAB_OPACITY] = d.opacity;
    buf[o + DAB_FLOW] = d.flow;
    buf[o + DAB_ANGLE] = d.angle ?? 0;
    buf[o + DAB_PIPE_FRAME] = d.pipeFrame ?? 0;
    buf[o + DAB_HARDNESS] = d.hardness ?? 1;
  }
  return buf;
}

function makePreset(overrides: Partial<RasterBrushPresetBodyV1> = {}): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id: 'px-test',
    engine: 'dab',
    engineVersion: 1,
    name: 'Pixel Test',
    size: { default: 8, min: 1, max: 100 },
    tip: {
      kind: 'procedural',
      shape: 'circle',
      hardness: 1,
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.1,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 1,
      flow: 1,
    },
    ...overrides,
  };
}

function pixelAt(buf: Uint8ClampedArray, width: number, x: number, y: number): [number, number, number, number] {
  const i = (y * width + x) * 4;
  return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]];
}

describe('Canvas 2D dab renderer pixel math', () => {
  it('uses per-dab dabOpacity in build-up mode for both alpha and rgba tips', () => {
    const w = 16;
    const h = 16;

    // Alpha tip: solid 4x4 alpha=255
    const alphaTip: DabTipPixels = {
      width: 4,
      height: 4,
      rgba: new Uint8ClampedArray(4 * 4 * 4).fill(255),
    };
    const alphaPreset = makePreset({
      tip: { kind: 'bitmap', assetHash: 'a'.repeat(64), colorMode: 'alpha', aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1.0, flow: 1.0 },
    });
    const dstAlpha = new Uint8ClampedArray(w * h * 4);
    // dabOpacity = 0.4, dabFlow = 0.5 -> effective alpha = 1.0 * 0.5 * 0.4 = 0.2 (~51)
    const dabs = makeDabBuffer([{ x: 8, y: 8, size: 4, opacity: 0.4, flow: 0.5 }]);
    renderDabsToRgba(dstAlpha, w, h, dabs, 0, 1, alphaPreset, '#ff0000', alphaTip);
    const [r, g, b, a] = pixelAt(dstAlpha, w, 8, 8);
    expect(r).toBe(255);
    expect(g).toBe(0);
    expect(b).toBe(0);
    expect(a).toBeGreaterThanOrEqual(50);
    expect(a).toBeLessThanOrEqual(52);

    // RGBA tip: solid green (0, 200, 100, 255) preserves tip color and scales by dabFlow * dabOpacity
    const rgbaPixels = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < rgbaPixels.length; i += 4) {
      rgbaPixels[i] = 0;
      rgbaPixels[i + 1] = 200;
      rgbaPixels[i + 2] = 100;
      rgbaPixels[i + 3] = 255;
    }
    const rgbaPreset = makePreset({
      tip: { kind: 'bitmap', assetHash: 'b'.repeat(64), colorMode: 'rgba', aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1.0, flow: 1.0 },
    });
    const dstRgba = new Uint8ClampedArray(w * h * 4);
    renderDabsToRgba(dstRgba, w, h, dabs, 0, 1, rgbaPreset, '#ff0000', { width: 4, height: 4, rgba: rgbaPixels });
    const [rr, rg, rb, ra] = pixelAt(dstRgba, w, 8, 8);
    expect(rr).toBe(0);
    expect(rg).toBeGreaterThanOrEqual(195);
    expect(rb).toBeGreaterThanOrEqual(95);
    expect(ra).toBeGreaterThanOrEqual(50);
    expect(ra).toBeLessThanOrEqual(52);
  });

  it('caps self-overlapping strokes at paint.opacity in wash mode while build-up darkens beyond it', () => {
    const w = 24;
    const h = 24;
    const repeated = makeDabBuffer(
      Array.from({ length: 12 }, () => ({ x: 12, y: 12, size: 10, opacity: 0.4, flow: 0.5, hardness: 1 })),
    );

    // Build-up: 12 overlapping dabs at 0.4 * 0.5 = 0.2 each -> 1 - 0.8^12 ≈ 0.931 (~237)
    const buildupDst = new Uint8ClampedArray(w * h * 4);
    const buildupPreset = makePreset({ paint: { mode: 'build-up', op: 'normal', opacity: 0.4, flow: 0.5 } });
    renderDabsToRgba(buildupDst, w, h, repeated, 0, 12, buildupPreset, '#000000');
    const buildupAlpha = pixelAt(buildupDst, w, 12, 12)[3];
    expect(buildupAlpha).toBeGreaterThan(220);

    // Wash: 12 overlapping dabs accumulate in stroke buffer up to ~1.0, composited ONCE at constant paint.opacity=0.4 (~102)
    const washDst = new Uint8ClampedArray(w * h * 4);
    const washPreset = makePreset({ paint: { mode: 'wash', op: 'normal', opacity: 0.4, flow: 0.5 } });
    renderDabsToRgba(washDst, w, h, repeated, 0, 12, washPreset, '#000000', undefined, 0.4);
    const washAlpha = pixelAt(washDst, w, 12, 12)[3];
    expect(washAlpha).toBeGreaterThanOrEqual(98);
    expect(washAlpha).toBeLessThanOrEqual(103);
  });

  it('soft dab eraser smoothly reduces alpha via destination-out in build-up and wash', () => {
    const w = 24;
    const h = 24;
    const filled = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < filled.length; i += 4) {
      filled[i] = 20;
      filled[i + 1] = 40;
      filled[i + 2] = 200;
      filled[i + 3] = 255;
    }

    const softErasePreset = makePreset({
      tip: { kind: 'procedural', shape: 'circle', hardness: 0.2, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
      paint: { mode: 'build-up', op: 'erase', opacity: 1, flow: 0.5 },
    });
    const dabs = makeDabBuffer([{ x: 12, y: 12, size: 12, opacity: 1, flow: 0.5, hardness: 0.2 }]);
    renderDabsToRgba(filled, w, h, dabs, 0, 1, softErasePreset, '#000000');

    const centerAlpha = pixelAt(filled, w, 12, 12)[3];
    const edgeAlpha = pixelAt(filled, w, 16, 12)[3];
    const outsideAlpha = pixelAt(filled, w, 0, 0)[3];

    // Center erased ~50% (~128), soft edge erased less than center, outside untouched
    expect(centerAlpha).toBeGreaterThanOrEqual(120);
    expect(centerAlpha).toBeLessThanOrEqual(136);
    expect(edgeAlpha).toBeGreaterThan(centerAlpha);
    expect(edgeAlpha).toBeLessThan(255);
    expect(outsideAlpha).toBe(255);
  });

  it('selects distinct frames for 1D pipe tips', () => {
    const w = 16;
    const h = 16;
    // 2-frame horizontal pipe strip: 8x4 (frame 0 = red 4x4, frame 1 = blue 4x4)
    const strip = new Uint8ClampedArray(8 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i0 = (y * 8 + x) * 4;
        strip[i0] = 255; strip[i0 + 1] = 0; strip[i0 + 2] = 0; strip[i0 + 3] = 255;
        const i1 = (y * 8 + (x + 4)) * 4;
        strip[i1] = 0; strip[i1 + 1] = 0; strip[i1 + 2] = 255; strip[i1 + 3] = 255;
      }
    }
    const pipePreset = makePreset({
      tip: {
        kind: 'pipe',
        assetHash: 'c'.repeat(64),
        frameCount: 2,
        select: 'incremental',
        colorMode: 'rgba',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
    });
    const dst = new Uint8ClampedArray(w * h * 4);
    const dabs = makeDabBuffer([
      { x: 4, y: 8, size: 4, opacity: 1, flow: 1, pipeFrame: 0 },
      { x: 12, y: 8, size: 4, opacity: 1, flow: 1, pipeFrame: 1 },
    ]);
    renderDabsToRgba(dst, w, h, dabs, 0, 2, pipePreset, '#000000', { width: 8, height: 4, rgba: strip });

    expect(pixelAt(dst, w, 4, 8)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(dst, w, 12, 8)).toEqual([0, 0, 255, 255]);
  });

  it('computes tight clamped workRect bounds and drives Canvas 2D composite ops accurately', () => {
    const preset = makePreset({ paint: { mode: 'build-up', op: 'erase', opacity: 0.8, flow: 0.5 } });
    const dabs = makeDabBuffer([
      { x: 10, y: 12, size: 6, opacity: 0.8, flow: 0.5 },
      { x: 20, y: 24, size: 10, opacity: 0.5, flow: 0.5 },
    ]);
    const bounds = dabStreamBounds(dabs, 2, { width: 100, height: 100 });
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeLessThanOrEqual(7);
    expect(bounds!.y).toBeLessThanOrEqual(9);
    expect(bounds!.x + bounds!.width).toBeGreaterThanOrEqual(25);
    expect(bounds!.y + bounds!.height).toBeGreaterThanOrEqual(29);

    // Verify Canvas 2D driver sets destination-out and exact dabFlow * dabOpacity
    const ops: Array<{ gco: string; alpha: number }> = [];
    const fakeCtx: DabCanvasTarget = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {
        ops.push({ gco: this.globalCompositeOperation, alpha: this.globalAlpha });
      },
    };
    const fakeStamp = { width: 32, height: 32 } as unknown as CanvasImageSource;
    renderDabsToCanvas2D(fakeCtx, dabs, 0, 2, preset, '#000000', {
      resolveStamp: () => fakeStamp,
    });
    expect(ops).toHaveLength(2);
    expect(ops[0].gco).toBe('destination-out');
    expect(ops[0].alpha).toBeCloseTo(0.4, 5); // 0.8 * 0.5
    expect(ops[1].alpha).toBeCloseTo(0.25, 5); // 0.5 * 0.5
    // Restores globalCompositeOperation & globalAlpha after rendering
    expect(fakeCtx.globalCompositeOperation).toBe('source-over');
    expect(fakeCtx.globalAlpha).toBe(1);
  });

  it('computes exact transformed corner bounds and renders off-center anchored and rotated tips without clipping (F7)', () => {
    const offCenterPreset = makePreset({
      tip: {
        kind: 'procedural',
        shape: 'square',
        hardness: 1,
        aspect: 1,
        angleDeg: 0,
        anchor: [0, 0],
        antiAlias: false,
      },
    });
    const dabs = makeDabBuffer([
      { x: 150, y: 150, size: 100, opacity: 1, flow: 1, angle: 0, hardness: 1 },
    ]);
    const bounds = dabStreamBounds(dabs, 1, { width: 300, height: 300 }, offCenterPreset.tip);
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeLessThanOrEqual(150);
    expect(bounds!.y).toBeLessThanOrEqual(150);
    expect(bounds!.x + bounds!.width).toBeGreaterThanOrEqual(250);
    expect(bounds!.y + bounds!.height).toBeGreaterThanOrEqual(250);

    // Pixel renderer must paint the entire [150..249, 150..249] footprint
    const dst = new Uint8ClampedArray(300 * 300 * 4);
    renderDabsToRgba(dst, 300, 300, dabs, 0, 1, offCenterPreset, '#ff0000');
    expect(pixelAt(dst, 300, 151, 151)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(dst, 300, 248, 248)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(dst, 300, 140, 140)).toEqual([0, 0, 0, 0]);

    // Rotated 45deg off-center square tip: far corner at (150, 150 + 100*sqrt(2)) ~= (150, 291.4)
    const rotDabs = makeDabBuffer([
      { x: 150, y: 150, size: 100, opacity: 1, flow: 1, angle: Math.PI / 4, hardness: 1 },
    ]);
    const rotBounds = dabStreamBounds(rotDabs, 1, { width: 320, height: 320 }, offCenterPreset.tip);
    expect(rotBounds).not.toBeNull();
    expect(rotBounds!.y + rotBounds!.height).toBeGreaterThanOrEqual(291);
    const rotDst = new Uint8ClampedArray(320 * 320 * 4);
    renderDabsToRgba(rotDst, 320, 320, rotDabs, 0, 1, offCenterPreset, '#00ff00');
    expect(pixelAt(rotDst, 320, 150, 285)[3]).toBe(255);
  });
});
