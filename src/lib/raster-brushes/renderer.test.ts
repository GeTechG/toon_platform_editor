import { describe, expect, it } from 'bun:test';
import { FIXED_POINT_SCALE } from '../format/constants';
import type { Canvas2DLike } from '../render/canvas2d';
import { buildLiveDabIncremental, buildPendingLayerOps } from '../render/raster-pending-ops';
import {
  DAB_ANGLE,
  DAB_ASPECT,
  DAB_DARKEN,
  DAB_FLOW,
  DAB_HARDNESS,
  DAB_HUE_DELTA,
  DAB_MIRROR_FLAGS,
  DAB_NOISE_SEED,
  DAB_OPACITY,
  DAB_PIPE_FRAME,
  DAB_SAT_DELTA,
  DAB_SHARPNESS,
  DAB_SIZE,
  DAB_SOFTNESS,
  DAB_STRIDE,
  DAB_VAL_DELTA,
  DAB_X,
  DAB_Y,
  StrokeInterpolator,
} from './interpolator';
import {
  applySharpnessThreshold,
  clearDabStampCache,
  dabStreamBounds,
  getMaskedLiveScratchBytes,
  hasDynamicWashOpacity,
  releaseMaskedLiveScratch,
  renderDabsToCanvas2D,
  renderDabsToRgba,
  type DabCanvasTarget,
  type DabTipPixels,
} from './renderer';
import {
  applyKritaTextureBlend,
  preprocessKritaTextureMask,
  resolveTextureStrokeOffset,
} from './texture';
import { validateRasterBrushPresetBodyV1, type RasterBrushPresetBodyV1, type RasterBrushTextureV1 } from './schema';

it('mixes both sides of a color edge through the selected brush shape', () => {
  const width = 20;
  const height = 16;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixels.set(x < 8 ? [240, 40, 0, 255] : [0, 40, 240, 255], (y * width + x) * 4);
    }
  }
  const preset = makePreset();
  if (preset.tip.kind !== 'procedural') throw new Error('Expected a procedural tip');
  const square = { ...preset, tip: { ...preset.tip, shape: 'square' as const, hardness: 1 } };
  const dabs = makeDabBuffer([{ x: 10, y: 8, size: 8, hardness: 1, opacity: 1, flow: 1 }]);
  renderDabsToRgba(pixels, width, height, dabs, 0, 1, square, '#00ff00', undefined, undefined, { smudge: true });
  expect(pixelAt(pixels, width, 7, 8)).toEqual([160, 40, 80, 255]);
  expect(pixelAt(pixels, width, 8, 8)).toEqual([80, 40, 160, 255]);
  expect(pixelAt(pixels, width, 9, 8)).toEqual([0, 40, 240, 255]);
  expect(pixelAt(pixels, width, 7, 4)).toEqual([160, 40, 80, 255]);
  expect(pixelAt(pixels, width, 7, 3)).toEqual([240, 40, 0, 255]);
});

it('restricts Blur to the effective tip of a compound brush', () => {
  const width = 20;
  const height = 20;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixels.set(x < 10 ? [240, 40, 0, 255] : [0, 40, 240, 255], (y * width + x) * 4);
    }
  }
  const primary = makePreset({
    tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
  });
  const preset = makePreset({
    tip: primary.tip,
    maskingBrush: { preset: primary, compositeOp: 'multiply', useMasterSize: false, masterSizeCoeff: 1 },
  });
  const dab = { x: 10, y: 10, opacity: 1, flow: 1, hardness: 1 };
  const dabs = makeDabBuffer([{ ...dab, size: 12 }]);
  const maskingDabs = makeDabBuffer([{ ...dab, size: 4 }]);
  const base = pixels.slice();
  const options = { smudge: true, maskingDabs, maskingCount: 1 };
  renderDabsToRgba(pixels, width, height, dabs, 0, 1, preset, '#00ff00', undefined, undefined, options);
  expect(pixelAt(pixels, width, 9, 10)).toEqual([160, 40, 80, 255]);
  expect(pixelAt(pixels, width, 10, 10)).toEqual([80, 40, 160, 255]);
  expect(pixelAt(pixels, width, 9, 6)).toEqual([240, 40, 0, 255]);
  expect(pixelAt(pixels, width, 10, 6)).toEqual([0, 40, 240, 255]);

  const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1 };
  const input = { preset, dabs, count: 1, color: '#00ff00', ...options };
  const live = base.slice();
  const ctx = rgbaCanvas(live, width, height);
  buildLiveDabIncremental(input, viewport).paintRange(ctx, 0, 1);
  expect(live).toEqual(pixels);
  live.set(base);
  buildPendingLayerOps([{ kind: 'dab', id: 1, ...input }], viewport)[0].paint(ctx);
  expect(live).toEqual(pixels);
});

it('blurs existing cel pixels locally without applying the selected paint color', () => {
  const width = 24;
  const height = 16;
  const image = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width / 2; x++) image.set([240, 40, 0, 255], (y * width + x) * 4);
  }
  const pixel = (x: number, y: number) => [...image.slice((y * width + x) * 4, (y * width + x) * 4 + 4)];
  const dabs = makeDabBuffer([{ x: 12, y: 8, size: 12, opacity: 1, flow: 1 }]);
  const preset = makePreset({ paint: { mode: 'build-up', op: 'blur', opacity: 1, flow: 1 } });

  renderDabsToRgba(image, width, height, dabs, 0, 1, preset, '#0000ff');

  expect(pixel(11, 8)).toEqual([240, 40, 0, 170]);
  expect(pixel(12, 8)).toEqual([240, 40, 0, 85]);
  expect(pixel(1, 8)).toEqual([240, 40, 0, 255]);
  expect(pixel(12, 0)).toEqual([0, 0, 0, 0]);
});

it('deposits paint over the blurred result and matches live and queued rendering', () => {
  const width = 24;
  const height = 16;
  const base = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width / 2; x++) base.set([240, 0, 0, 255], (y * width + x) * 4);
  }
  const dabs = makeDabBuffer([{ x: 12, y: 8, size: 12, opacity: 1, flow: 1 }]);
  const preset = makePreset({ paint: { mode: 'build-up', op: 'blur', opacity: 1, flow: 1, blurColor: 0.5 } });
  const rendered = base.slice();
  renderDabsToRgba(rendered, width, height, dabs, 0, 1, preset, '#0000ff');
  expect(pixelAt(rendered, width, 12, 8)).toEqual([60, 0, 191, 170]);
  expect(pixelAt(rendered, width, 15, 8)).toEqual([0, 0, 255, 128]);

  const input = { preset, dabs, count: 1, color: '#0000ff' };
  const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1 };
  const pixels = base.slice();
  const ctx = rgbaCanvas(pixels, width, height);
  buildLiveDabIncremental(input, viewport).paintRange(ctx, 0, 1);
  expect(pixels).toEqual(rendered);
  pixels.set(base);
  buildPendingLayerOps([{ kind: 'dab', id: 1, ...input }], viewport)[0].paint(ctx);
  expect(pixels).toEqual(rendered);
});

function rgbaCanvas(pixels: Uint8ClampedArray, width: number, height: number): Canvas2DLike {
  return {
    canvas: { width, height },
    setTransform() {},
    getImageData(x: number, y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        const start = ((y + row) * width + x) * 4;
        data.set(pixels.subarray(start, start + w * 4), row * w * 4);
      }
      return { width: w, height: h, data };
    },
    putImageData({ width: w, height: h, data }: ImageData, x: number, y: number) {
      for (let row = 0; row < h; row++) {
        pixels.set(data.subarray(row * w * 4, (row + 1) * w * 4), ((y + row) * width + x) * 4);
      }
    },
  } as unknown as Canvas2DLike;
}

it('uses independent pen pressure for paint deposition and keeps the mouse at full paint', () => {
  const parsed = validateRasterBrushPresetBodyV1(makePreset({
    paint: { mode: 'build-up', op: 'blur', opacity: 1, flow: 1, blurColor: 0.5 },
    dynamics: {
      blurColor: { combine: 'multiply', strength: 1, bindings: [
        { sensor: 'pressure', curve: [[0, 0], [0.57, 0], [1, 1]] },
      ] },
    },
  }));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const width = 20;
  const height = 20;
  const base = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width / 2; x++) base.set([240, 0, 0, 255], (y * width + x) * 4);
  }
  const stamp = (pointerType: string, pressure: number) => {
    const stream = new StrokeInterpolator(parsed.value, { size: 12 });
    stream.push({ x: 10, y: 10, timeStamp: 0, pointerType, pressure });
    const pixels = base.slice();
    renderDabsToRgba(pixels, width, height, stream.dabs(), 0, stream.count, parsed.value, '#0000ff');
    return pixelAt(pixels, width, 10, 10);
  };
  expect(stamp('pen', 0.4)).toEqual([240, 0, 0, 85]);
  expect(stamp('pen', 1)).toEqual([60, 0, 191, 170]);
  expect(stamp('mouse', 0.5)).toEqual([60, 0, 191, 170]);
});

it('accumulates very light overlapping paint-and-blur dabs before rounding to 8-bit pixels', () => {
  const width = 16;
  const height = 16;
  const count = 64;
  const dab = { x: 8, y: 8, size: 100, opacity: 0.05, flow: 0.05 };
  const dabs = makeDabBuffer(Array.from({ length: count }, () => dab));
  const preset = makePreset({ paint: { mode: 'build-up', op: 'blur', opacity: 0.05, flow: 0.05, blurColor: 0.34 } });
  const pixels = new Uint8ClampedArray(width * height * 4);
  renderDabsToRgba(pixels, width, height, dabs, 0, count, preset, '#ff0000');

  expect(pixelAt(pixels, width, 8, 8)).toEqual([255, 0, 0, 14]);

  const livePixels = new Uint8ClampedArray(pixels.length);
  const ctx = {
    canvas: { width, height },
    setTransform() {},
    getImageData: () => ({ width, height, data: livePixels.slice() }),
    putImageData: (image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        livePixels.set(image.data.subarray(from, from + image.width * 4), ((y + row) * width + x) * 4);
      }
    },
  } as unknown as Canvas2DLike;
  const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1 };
  for (let from = 0; from < count; from += 8) {
    const to = from + 8;
    buildLiveDabIncremental({ preset, dabs, count: to, color: '#ff0000' }, viewport).paintRange(ctx, from, to);
  }
  expect(livePixels).toEqual(pixels);

  livePixels.fill(0);
  buildPendingLayerOps([{ kind: 'dab', id: 1, preset, dabs, count, color: '#ff0000' }], viewport)[0].paint(ctx);
  expect(livePixels).toEqual(pixels);
});

it('accumulates light paint-and-blur deposits for a full-size dab with its sampling halo', () => {
  const side = 1100;
  const center = 550;
  const preset = makePreset({ paint: { mode: 'build-up', op: 'blur', opacity: 0.05, flow: 0.05, blurColor: 0.34 } });
  const sample = { x: center, y: center, size: 1024, opacity: 0.05, flow: 0.05, hardness: 1 };
  const dabs = makeDabBuffer(Array.from({ length: 4 }, () => sample));
  const pixels = new Uint8ClampedArray(side * side * 4);
  renderDabsToRgba(pixels, side, side, dabs, 0, 4, preset, '#0000ff');
  expect(pixels[(center * side + center) * 4 + 3]).toBe(1);
});

it('leaves the canvas untouched in the blur sampling halo and between separate dabs', () => {
  const width = 64;
  const height = 24;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const protectedPixels = [[5, 5], [32, 12]] as const;
  for (const [x, y] of protectedPixels) pixels.set([213, 25, 151, 59], (y * width + x) * 4);
  const ctx = {
    canvas: { width, height },
    setTransform() {},
    getImageData(x: number, y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        const from = ((y + row) * width + x) * 4;
        data.set(pixels.subarray(from, from + w * 4), row * w * 4);
      }
      for (const [px, py] of protectedPixels) {
        if (px >= x && px < x + w && py >= y && py < y + h) {
          data[((py - y) * w + px - x) * 4] = 80;
        }
      }
      return { width: w, height: h, data };
    },
    putImageData(img: ImageData, x: number, y: number) {
      for (let row = 0; row < img.height; row++) {
        pixels.set(img.data.subarray(row * img.width * 4, (row + 1) * img.width * 4), ((y + row) * width + x) * 4);
      }
    },
  } as unknown as Canvas2DLike;
  const stamp = { y: 12, size: 12, opacity: 1, flow: 1 };
  const dabs = makeDabBuffer([{ x: 12, ...stamp }, { x: 52, ...stamp }]);
  const preset = makePreset({ paint: { mode: 'build-up', op: 'blur', opacity: 1, flow: 1, blurColor: 0.34 } });
  const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1 };
  buildPendingLayerOps([{ kind: 'dab', id: 1, preset, dabs, count: 2, color: '#0000ff' }], viewport)[0].paint(ctx);

  expect(pixelAt(pixels, width, 12, 12)[3]).toBeGreaterThan(0);
  expect(pixelAt(pixels, width, 52, 12)[3]).toBeGreaterThan(0);
  for (const [x, y] of protectedPixels) expect(pixelAt(pixels, width, x, y)).toEqual([213, 25, 151, 59]);
});

it.each([
  { width: 384, height: 96, batchSize: 5, reads: 1, path: [53, 62, 101, 122, 139, 145].map((x) => [x, 29]) },
  { width: 384, height: 96, batchSize: 1, reads: 3, path: [53, 65, 116, 129, 176, 200, 224, 258, 265, 290].map((x) => [x, 29]) },
  { width: 1100, height: 1100, batchSize: 1, reads: undefined,
    path: [[20, 20], [70, 20], [260, 20], [453, 20], [645, 20], [838, 20], [880, 1030], [20, 20]] },
])('reuses the local blur window and preserves stroke pixels', ({ width, height, batchSize, reads: expectedReads, path }) => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  if (expectedReads !== undefined) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      pixels.set(x % 8 < 4 ? [220, 45, 0, 128] : [0, 26, 80, 255], (y * width + x) * 4);
    }
  }
  const expected = pixels.slice();
  let reads = 0;
  const ctx = {
    canvas: { width, height },
    setTransform() {},
    getImageData(x: number, y: number, w: number, h: number) {
      reads++;
      const data = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        const start = ((y + row) * width + x) * 4;
        data.set(pixels.subarray(start, start + w * 4), row * w * 4);
      }
      return { width: w, height: h, data };
    },
    putImageData(image: ImageData, x: number, y: number) {
      for (let row = 0; row < image.height; row++) {
        const start = row * image.width * 4;
        pixels.set(image.data.subarray(start, start + image.width * 4), ((y + row) * width + x) * 4);
      }
    },
  } as unknown as Canvas2DLike;
  const stamp = expectedReads !== undefined ? { size: 16, opacity: 0.68, flow: 0.77 }
    : { size: 16, opacity: 0.06, flow: 0.04, hardness: 1 };
  const dabs = makeDabBuffer(path.map(([x, y]) => ({ ...stamp, x, y })));
  const preset = makePreset({ paint: { mode: 'build-up', op: 'blur', opacity: 1, flow: 1, blurColor: 0.5 } });
  renderDabsToRgba(expected, width, height, dabs, 0, path.length, preset, '#0000ff');
  const preview = buildLiveDabIncremental({ preset, dabs, count: path.length, color: '#0000ff' }, {
    scale: 1 / FIXED_POINT_SCALE, dpr: 1,
  });
  for (let from = 0; from < path.length; from += batchSize) {
    preview.paintRange(ctx, from, Math.min(path.length, from + batchSize));
  }

  if (expectedReads !== undefined) expect(reads).toBe(expectedReads);
  expect(pixels.every((byte, index) => byte === expected[index])).toBe(true);
});

it.each([false, true])('keeps a single-color pressure wash consistent with texture=%s when Canvas perturbs a live pixel', (textured) => {
  const width = 16;
  const height = 16;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const noisy = (7 * width + 7) * 4;
  const ctx = {
    canvas: { width, height },
    setTransform() {},
    getImageData(x: number, y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        const from = ((y + row) * width + x) * 4;
        data.set(pixels.subarray(from, from + w * 4), row * w * 4);
      }
      if (pixels[noisy + 3] > 0 && x <= 7 && x + w > 7 && y <= 7 && y + h > 7) {
        data[((7 - y) * w + 7 - x) * 4 + 2] = 12;
      }
      return { width: w, height: h, data };
    },
    putImageData(img: ImageData, x: number, y: number) {
      for (let row = 0; row < img.height; row++) {
        pixels.set(img.data.subarray(row * img.width * 4, (row + 1) * img.width * 4), ((y + row) * width + x) * 4);
      }
    },
  } as unknown as Canvas2DLike;
  const texturePixels = textured ? { width: 1, height: 1, rgba: new Uint8ClampedArray([136, 136, 136, 255]) } : undefined;
  const preset = makePreset({
    paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 0.7 },
    dynamics: { opacity: { combine: 'multiply', strength: 1, bindings: [
      { sensor: 'pressure', curve: [[0, 0], [1, 1]] },
    ] } },
    ...(textured ? { texture: { assetHash: 'a'.repeat(64), mode: 'multiply', strength: 0.6, scale: 1,
      brightness: 0, contrast: 1, neutralPoint: 0.5, invert: false, cutoffPolicy: 0, cutoffLeft: 0,
      cutoffRight: 255, offsetX: 0, offsetY: 0, randomOffsetX: false, randomOffsetY: false } } : {}),
  });
  const dabs = makeDabBuffer([
    { x: 7.5, y: 7.5, size: 9, opacity: 0.65, flow: 0.7 },
    { x: 8, y: 7.5, size: 9, opacity: 0.41, flow: 0.7 },
  ]);
  const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1 };
  const input = { preset, dabs, count: 2, color: '#0026ff', texturePixels };
  const preview = buildLiveDabIncremental(input, viewport);
  preview.paintRange(ctx, 0, 1);
  expect(pixels[noisy + 3]).toBeGreaterThan(0);
  const appended = new Proxy(dabs.slice(), {
    get(target, key) {
      if (key === String(DAB_OPACITY)) throw new Error('an append reread the preceding opacity sample');
      return Reflect.get(target, key, target);
    },
  });
  buildLiveDabIncremental({ ...input, dabs: appended }, {
    scale: 1 / FIXED_POINT_SCALE, dpr: 1,
  }).paintRange(ctx, 1, 2);
  expect([...pixels.subarray(noisy, noisy + 3)]).toEqual([0, 38, 255]);
  const incremental = pixels.slice();
  pixels.fill(0);
  buildLiveDabIncremental({ ...input, rebuildVersion: 1 }, viewport).paintRange(ctx, 0, 2);
  expect(pixels).toEqual(incremental);
});

it('keeps a 2px blur visible in live and queued previews at half resolution', () => {
  const preset = makePreset({ paint: { mode: 'build-up', op: 'blur', opacity: 0.85, flow: 0.75 } });
  const dabs = makeDabBuffer([{ x: 2, y: 2, size: 2, opacity: 0.85, flow: 0.75, hardness: 0.25 }]);
  const native = new Uint8ClampedArray(16 * 4);
  for (let i = 3; i < native.length; i += 4) if ((i >> 2) % 4 < 2) native[i] = 255;
  renderDabsToRgba(native, 4, 4, dabs, 0, 1, preset, '#f00');
  const nativeAlpha = native[(1 * 4 + 2) * 4 + 3];
  expect(nativeAlpha).toBeGreaterThan(0);

  const input = { preset, dabs, count: 1, color: '#f00' };
  const viewport = { scale: 0.5 / FIXED_POINT_SCALE, dpr: 1 };
  const pixels = new Uint8ClampedArray(16);
  const ctx = {
    canvas: { width: 2, height: 2 },
    setTransform() {},
    getImageData: () => ({ width: 2, height: 2, data: pixels.slice() }),
    putImageData: (img: ImageData) => { pixels.set(img.data); },
  } as unknown as Canvas2DLike;
  pixels[3] = pixels[11] = 255;
  buildLiveDabIncremental(input, viewport).paintRange(ctx, 0, 1);
  const liveAlpha = pixels[7];
  expect(liveAlpha).toBeGreaterThan(0);
  expect(liveAlpha).toBeLessThanOrEqual(nativeAlpha);

  pixels.fill(0);
  pixels[3] = pixels[11] = 255;
  buildPendingLayerOps([{ kind: 'dab', id: 1, ...input }], viewport)[0].paint(ctx);
  expect(pixels[7]).toBe(liveAlpha);
});

function makeDabBuffer(dabs: Array<{
  x: number;
  y: number;
  size: number;
  opacity: number;
  flow: number;
  angle?: number;
  pipeFrame?: number;
  hardness?: number;
  aspect?: number;
  softness?: number;
  sharpness?: number;
  mirrorFlags?: number;
  noiseSeed?: number;
  hueDelta?: number;
  satDelta?: number;
  valDelta?: number;
  darken?: number;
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
    buf[o + DAB_ASPECT] = d.aspect ?? 0;
    buf[o + DAB_SOFTNESS] = d.softness ?? 0;
    buf[o + DAB_SHARPNESS] = d.sharpness ?? 0;
    buf[o + DAB_MIRROR_FLAGS] = d.mirrorFlags ?? 0;
    buf[o + DAB_HUE_DELTA] = d.hueDelta ?? 0;
    buf[o + DAB_SAT_DELTA] = d.satDelta ?? 0;
    buf[o + DAB_VAL_DELTA] = d.valDelta ?? 0;
    buf[o + DAB_DARKEN] = d.darken ?? 0;
    buf[o + DAB_NOISE_SEED] = d.noiseSeed ?? 0;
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
  it('keeps the diagonal edge of a flat wash stroke from forming steps wider than a few pixels', () => {
    const preset = makePreset({
      size: { default: 60, min: 1, max: 100 },
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 0.22, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
      stroke: { ...makePreset().stroke, spacing: 0.08, minSpacingPx: 1 },
      paint: { mode: 'wash', op: 'normal', flow: 1, opacity: 1, washAccumulation: 'max' },
    });
    const stroke = new StrokeInterpolator(preset);
    stroke.push({ x: 32.5, y: 32.5, pointerType: 'mouse' });
    stroke.push({ x: 128.5, y: 80.5, pointerType: 'mouse' });
    stroke.finish();

    const width = 164;
    const height = 90;
    const pixels = new Uint8ClampedArray(width * height * 4);
    renderDabsToRgba(pixels, width, height, stroke.dabs(), 0, stroke.count, preset, '#132231');

    // A 1:2 diagonal advances by one row for every two columns. Sampling
    // the edge in the middle of the stroke allows for one column of rounding.
    const scanRows = Array.from({ length: height }, (_, y) => y);
    const rows = Array.from({ length: 40 }, (_, column) => {
      const x = 75 + column;
      return scanRows.find((y) => pixelAt(pixels, width, x, y)[3] >= 128);
    });
    expect(rows.every((row) => row !== undefined)).toBe(true);
    expect(rows.every((row, i) => i < 3 || row !== rows[i - 3])).toBe(true);
  });

  it('uses pixel coverage for a hard flat wash tip when anti-aliasing is enabled', () => {
    const dabs = makeDabBuffer([{ x: 4.75, y: 4.5, size: 8, opacity: 1, flow: 1 }]);
    const preset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
      paint: { mode: 'wash', op: 'normal', flow: 1, opacity: 1, washAccumulation: 'max' },
    });
    const pixels = new Uint8ClampedArray(10 * 10 * 4);
    renderDabsToRgba(pixels, 10, 10, dabs, 0, 1, preset, '#132231');
    expect([0, 1, 8, 9].map((x) => pixelAt(pixels, 10, x, 4)[3])).toEqual([64, 255, 191, 0]);

    const scratch = new Uint8ClampedArray(pixels.length);
    const ctx = {
      canvas: { width: 10, height: 10 },
      getImageData: () => ({ data: scratch.slice() }),
      putImageData: (image: ImageData) => { scratch.set(image.data); },
    } as unknown as DabCanvasTarget;
    renderDabsToCanvas2D(ctx, dabs, 0, 1, preset, '#132231', { maskMode: 'wash-scratch' });
    expect(scratch).toEqual(pixels);

    const sharpPreset = { ...preset, tip: { ...preset.tip, antiAlias: false } };
    pixels.fill(0);
    renderDabsToRgba(pixels, 10, 10, dabs, 0, 1, sharpPreset, '#132231');
    expect([0, 1, 8, 9].map((x) => pixelAt(pixels, 10, x, 4)[3])).toEqual([0, 255, 255, 0]);
  });

  it('keeps only the strongest overlapping dab in a maximum-coverage wash', () => {
    const dabs = makeDabBuffer([0.4, 0.7, 0.6].map((flow) => ({
      x: 4.5, y: 4.5, size: 8, opacity: 0.5, flow,
    })));
    const preset = makePreset({
      paint: { mode: 'wash', op: 'normal', flow: 1, opacity: 0.5, washAccumulation: 'max' },
    });
    const pixels = new Uint8ClampedArray(9 * 9 * 4);
    renderDabsToRgba(pixels, 9, 9, dabs, 0, 3, preset, '#132231');
    expect(pixelAt(pixels, 9, 4, 4)[3]).toBe(89);

    const scratch = new Uint8ClampedArray(9 * 9 * 4);
    const ctx = {
      canvas: { width: 9, height: 9 },
      getImageData: () => ({ data: scratch.slice() }),
      putImageData: (image: ImageData) => { scratch.set(image.data); },
    } as unknown as DabCanvasTarget;
    renderDabsToCanvas2D(ctx, dabs, 0, 1, preset, '#132231', { maskMode: 'wash-scratch' });
    renderDabsToCanvas2D(ctx, dabs, 1, 3, preset, '#132231', { maskMode: 'wash-scratch' });
    expect(pixelAt(scratch, 9, 4, 4)[3]).toBe(178);
  });

  it('scales paper texture coverage by the strength declared in the stored preset', () => {
    const dabs = makeDabBuffer([{ x: 4.5, y: 4.5, size: 8, opacity: 1, flow: 1 }]);
    const texturePixels = { width: 1, height: 1, rgba: new Uint8ClampedArray([0, 0, 0, 255]) };
    const texture = {
      assetHash: 'a'.repeat(64), mode: 'multiply', scale: 1,
      brightness: 0, contrast: 1, neutralPoint: 0.5, invert: false,
      cutoffPolicy: 0, cutoffLeft: 0, cutoffRight: 255,
      offsetX: 0, offsetY: 0, randomOffsetX: false, randomOffsetY: false,
    } as const;
    for (const [strength, expectedAlpha] of [[0, 255], [0.25, 191], [1, 0]]) {
      const preset = makePreset({ texture: { ...texture, strength } });
      const pixels = new Uint8ClampedArray(9 * 9 * 4);
      renderDabsToRgba(pixels, 9, 9, dabs, 0, 1, preset, '#132231', undefined, undefined, { texturePixels });
      expect(pixelAt(pixels, 9, 4, 4)[3]).toBe(expectedAlpha);
    }
  });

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

  it('renders Krita MaskGenerators (default asym fade, gauss, soft curve, spikes>2, density, randomness)', () => {
    // 1. Default asymmetric fadeX != fadeY: horizontal axis fades slower than vertical
    const asymPreset = makePreset({
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 0.5,
        falloff: 'default',
        fadeX: 0.9,
        fadeY: 0.1,
        spikes: 2,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    const asymDst = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(asymDst, 40, 40, makeDabBuffer([{ x: 20, y: 20, size: 30, opacity: 1, flow: 1 }]), 0, 1, asymPreset, '#000000');
    // At center: full 255
    expect(pixelAt(asymDst, 40, 20, 20)[3]).toBe(255);
    // Mid-radius horizontal (dx=6, dy=0): inside horizontal fadeX=0.9 -> very opaque
    // Mid-radius vertical (dx=0, dy=6): outside vertical fadeY=0.1 -> softer than horizontal
    expect(pixelAt(asymDst, 40, 26, 20)[3]).toBeGreaterThan(pixelAt(asymDst, 40, 20, 26)[3]);

    // 2. Gaussian falloff circle & square
    const gaussPreset = makePreset({
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 0.4,
        falloff: 'gauss',
        fadeX: 0.4,
        fadeY: 0.4,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    const gaussDst = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(gaussDst, 40, 40, makeDabBuffer([{ x: 20, y: 20, size: 30, opacity: 1, flow: 1 }]), 0, 1, gaussPreset, '#000000');
    const gc = pixelAt(gaussDst, 40, 20, 20)[3];
    const gm = pixelAt(gaussDst, 40, 27, 20)[3];
    const ge = pixelAt(gaussDst, 40, 33, 20)[3];
    expect(gc).toBeGreaterThan(240);
    expect(gm).toBeGreaterThan(ge);
    expect(ge).toBeGreaterThan(0);

    // 3. Soft falloff with custom softnessCurve & spikes = 4 (4-lobed star symmetry)
    const starPreset = makePreset({
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.8,
        falloff: 'soft',
        softnessCurve: [[0, 1], [0.5, 0.5], [1, 0]],
        spikes: 4,
        aspect: 0.25,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
    });
    const starDst = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(starDst, 40, 40, makeDabBuffer([{ x: 20, y: 20, size: 30, opacity: 1, flow: 1, softness: 1 }]), 0, 1, starPreset, '#000000');
    // Both X-lobe (dx=10, dy=0) and Y-lobe (dx=0, dy=10) are solid while diagonal (dx=9, dy=9) is cut out!
    expect(pixelAt(starDst, 40, 30, 20)[3]).toBeGreaterThan(100);
    expect(pixelAt(starDst, 40, 20, 10)[3]).toBeGreaterThan(100);
    expect(pixelAt(starDst, 40, 29, 29)[3]).toBe(0);

    // 4. Density < 1 & randomness > 0: deterministic sparse/textured alpha across repeated renders
    const sparsePreset = makePreset({
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 1,
        falloff: 'default',
        fadeX: 1,
        fadeY: 1,
        density: 0.4,
        randomness: 0.5,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
    });
    const sparse1 = new Uint8ClampedArray(40 * 40 * 4);
    const sparse2 = new Uint8ClampedArray(40 * 40 * 4);
    const sDab = makeDabBuffer([{ x: 20, y: 20, size: 20, opacity: 1, flow: 1, noiseSeed: 424242 }]);
    renderDabsToRgba(sparse1, 40, 40, sDab, 0, 1, sparsePreset, '#000000');
    renderDabsToRgba(sparse2, 40, 40, sDab, 0, 1, sparsePreset, '#000000');
    expect(sparse1).toEqual(sparse2);
    let zeroCount = 0;
    let nonZeroCount = 0;
    for (let y = 14; y < 26; y++) {
      for (let x = 14; x < 26; x++) {
        const a = pixelAt(sparse1, 40, x, y)[3];
        if (a === 0) zeroCount++;
        else nonZeroCount++;
      }
    }
    expect(zeroCount).toBeGreaterThan(20);
    expect(nonZeroCount).toBeGreaterThan(20);
  });

  it('applies Krita Sharpness threshold (tol/lowTol) and Mirror X/Y flips with bounds sync (Task 3.2)', () => {
    // 1. applySharpnessThreshold exact Krita cutoffs: threshold=0.22 -> tol=floor(255-0.22*255)=198, softness=35 -> lowTol=floor(65*198/100)=128
    expect(applySharpnessThreshold(210 / 255, 0.22, 35)).toBe(1);
    expect(applySharpnessThreshold(100 / 255, 0.22, 35)).toBe(0);
    expect(applySharpnessThreshold(160 / 255, 0.22, 35)).toBeCloseTo(160 / 255, 5);

    // 2. renderDabsToRgba with asymmetric gradient bitmap tip & Sharpness threshold
    // 4x1 grayscale gradient: [80, 160, 210, 250] alpha
    const gradRgba = new Uint8ClampedArray([
      0, 0, 0, 80,
      0, 0, 0, 160,
      0, 0, 0, 210,
      0, 0, 0, 250,
    ]);
    const gradTip: DabTipPixels = { width: 4, height: 1, rgba: gradRgba };
    const sharpPreset = makePreset({
      tip: {
        kind: 'bitmap',
        assetHash: 'c'.repeat(64),
        colorMode: 'alpha',
        aspect: 0.25,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      sharpness: { softness: 35, alignOutline: false, threshold: 0.22 },
    });
    const sharpDst = new Uint8ClampedArray(8 * 4 * 4);
    renderDabsToRgba(
      sharpDst,
      8,
      4,
      makeDabBuffer([{ x: 4, y: 2, size: 4, opacity: 1, flow: 1, aspect: 0.25, sharpness: 1.22 }]),
      0,
      1,
      sharpPreset,
      '#000000',
      gradTip,
    );
    // Pixels at x=2,3,4,5, y=2: 80->0, 160->160, 210->255, 250->255
    expect(pixelAt(sharpDst, 8, 2, 2)[3]).toBe(0);
    expect(pixelAt(sharpDst, 8, 3, 2)[3]).toBe(160);
    expect(pixelAt(sharpDst, 8, 4, 2)[3]).toBe(255);
    expect(pixelAt(sharpDst, 8, 5, 2)[3]).toBe(255);

    // 3. Mirror X/Y flips asymmetric 2x2 bitmap tip (TL=255, TR=50, BL=10, BR=0)
    const asymTipRgba = new Uint8ClampedArray([
      0, 0, 0, 255, 0, 0, 0, 50,
      0, 0, 0, 10, 0, 0, 0, 0,
    ]);
    const asymTip: DabTipPixels = { width: 2, height: 2, rgba: asymTipRgba };
    const mirPreset = makePreset({
      tip: {
        kind: 'bitmap',
        assetHash: 'd'.repeat(64),
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
        mirrorX: true,
        mirrorY: true,
      },
    });
    // mirrorFlags=1 (X flip): TL gets 50, TR gets 255
    const mirX = new Uint8ClampedArray(4 * 4 * 4);
    renderDabsToRgba(mirX, 4, 4, makeDabBuffer([{ x: 2, y: 2, size: 2, opacity: 1, flow: 1, mirrorFlags: 1 }]), 0, 1, mirPreset, '#000000', asymTip);
    expect(pixelAt(mirX, 4, 1, 1)[3]).toBe(50);
    expect(pixelAt(mirX, 4, 2, 1)[3]).toBe(255);
    // mirrorFlags=3 (XY flip): BR gets 255
    const mirXY = new Uint8ClampedArray(4 * 4 * 4);
    renderDabsToRgba(mirXY, 4, 4, makeDabBuffer([{ x: 2, y: 2, size: 2, opacity: 1, flow: 1, mirrorFlags: 3 }]), 0, 1, mirPreset, '#000000', asymTip);
    expect(pixelAt(mirXY, 4, 2, 2)[3]).toBe(255);
    expect(pixelAt(mirXY, 4, 1, 1)[3]).toBe(0);

    // 4. Off-center anchor + mirrorX updates dabStreamBounds
    const offPreset = makePreset({
      tip: {
        kind: 'bitmap',
        assetHash: 'd'.repeat(64),
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0, 0],
        antiAlias: false,
        mirrorX: true,
      },
    });
    const mirDabs = makeDabBuffer([{ x: 100, y: 100, size: 40, opacity: 1, flow: 1, mirrorFlags: 1 }]);
    const mirBounds = dabStreamBounds(mirDabs, 1, { width: 200, height: 200 }, offPreset.tip);
    expect(mirBounds).not.toBeNull();
    expect(mirBounds!.x).toBeLessThanOrEqual(60);
    expect(mirBounds!.x + mirBounds!.width).toBeGreaterThanOrEqual(100);

    // 5. Canvas 2D passes scale(-1, -1) for mirrorFlags=3 and sets imageSmoothingEnabled=false when sharpness active
    const scales: Array<[number, number]> = [];
    let smoothingDuringDraw: boolean | undefined;
    const mockCtx: DabCanvasTarget = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      imageSmoothingEnabled: true,
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale(sx, sy) {
        scales.push([sx, sy]);
      },
      drawImage() {
        smoothingDuringDraw = this.imageSmoothingEnabled;
      },
    };
    const fakeStamp = { width: 16, height: 16 } as unknown as CanvasImageSource;
    renderDabsToCanvas2D(
      mockCtx,
      makeDabBuffer([{ x: 10, y: 10, size: 16, opacity: 1, flow: 1, sharpness: 1.5, mirrorFlags: 3 }]),
      0,
      1,
      sharpPreset,
      '#000000',
      { resolveStamp: () => fakeStamp },
    );
    expect(scales).toContainEqual([-1, -1]);
    expect(smoothingDuringDraw).toBe(false);
    expect(mockCtx.imageSmoothingEnabled).toBe(true);
  });

  it('uses Krita ALPHA_DARKEN in wash mode when dynamics.opacity is present without losing dark pixels or exceeding ceiling (Task 3.3)', () => {
    const dynWashPreset = makePreset({
      paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 1 },
      dynamics: {
        opacity: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }],
        },
      },
    });
    expect(hasDynamicWashOpacity(dynWashPreset)).toBe(true);

    // 4 overlapping square hard dabs at center (20, 20):
    // dab 0: op=0.3, flow=0.6 -> avg=0.3 -> outA = 0.18 (~46)
    // dab 1: op=0.3, flow=0.6 -> avg=0.3 -> outA = 0.18 + (0.3-0.18)*0.6 = 0.252 (~64 <= 0.3)
    // dab 2: op=0.9, flow=0.6 -> avg=0.6 -> opacity(0.9)>avg -> outA = 0.252 + (0.9-0.252)*0.6 = 0.6408 (~163)
    // dab 3: op=0.2, flow=0.6 -> avg=0.4 -> dstA(0.6408)>avg & dstA>op -> stays 0.6408 (~163), never lowered!
    const hardSquare = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 1 },
      dynamics: dynWashPreset.dynamics,
    });
    const dabs = makeDabBuffer([
      { x: 20, y: 20, size: 10, opacity: 0.3, flow: 0.6, hardness: 1 },
      { x: 20, y: 20, size: 10, opacity: 0.3, flow: 0.6, hardness: 1 },
      { x: 20, y: 20, size: 10, opacity: 0.9, flow: 0.6, hardness: 1 },
      { x: 20, y: 20, size: 10, opacity: 0.2, flow: 0.6, hardness: 1 },
    ]);

    const after1 = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(after1, 40, 40, dabs, 0, 1, hardSquare, '#102030');
    expect(pixelAt(after1, 40, 20, 20)[3]).toBeCloseTo(46, -1);

    const after2 = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(after2, 40, 40, dabs, 0, 2, hardSquare, '#102030');
    expect(pixelAt(after2, 40, 20, 20)[3]).toBeCloseTo(64, -1);
    expect(pixelAt(after2, 40, 20, 20)[3]).toBeLessThanOrEqual(77); // capped <= 0.3 * 255

    const after3 = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(after3, 40, 40, dabs, 0, 3, hardSquare, '#102030');
    const a3 = pixelAt(after3, 40, 20, 20)[3];
    expect(a3).toBeGreaterThan(150);
    expect(a3).toBeCloseTo(163, -1);

    const after4 = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(after4, 40, 40, dabs, 0, 4, hardSquare, '#102030');
    expect(pixelAt(after4, 40, 20, 20)[3]).toBe(a3);

    // Erase mode with dynamic wash opacity reduces target alpha
    const eraseTarget = new Uint8ClampedArray(40 * 40 * 4);
    for (let i = 0; i < eraseTarget.length; i += 4) {
      eraseTarget[i] = 200;
      eraseTarget[i + 1] = 100;
      eraseTarget[i + 2] = 50;
      eraseTarget[i + 3] = 255;
    }
    const dynErasePreset = {
      ...hardSquare,
      paint: { mode: 'wash' as const, op: 'erase' as const, opacity: 1, flow: 1 },
    };
    renderDabsToRgba(eraseTarget, 40, 40, dabs, 0, 3, dynErasePreset, '#000000');
    expect(pixelAt(eraseTarget, 40, 20, 20)[3]).toBeLessThan(110);

    // Canvas 2D wash-scratch with getImageData/putImageData executes ALPHA_DARKEN pixel math
    const canvasData = new Uint8ClampedArray(40 * 40 * 4);
    let putCalled = 0;
    const pixelCtx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: 40, height: 40 },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {
        throw new Error('drawImage should not be used when pixel ALPHA_DARKEN handles wash-scratch');
      },
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let row = 0; row < sh; row++) {
          const srcStart = ((sy + row) * 40 + sx) * 4;
          sub.set(canvasData.subarray(srcStart, srcStart + sw * 4), row * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        putCalled++;
        for (let row = 0; row < img.height; row++) {
          const dstStart = ((dy + row) * 40 + dx) * 4;
          canvasData.set(img.data.subarray(row * img.width * 4, (row + 1) * img.width * 4), dstStart);
        }
      },
    };
    renderDabsToCanvas2D(pixelCtx, dabs, 0, 4, hardSquare, '#102030', { maskMode: 'wash-scratch' });
    expect(putCalled).toBe(1);
    expect(pixelAt(canvasData, 40, 20, 20)[3]).toBe(a3);
  });

  it('preprocesses Krita textures and applies TexturingModes consistently in sheet coordinates across RGBA and Canvas2D (Task 6.1)', () => {
    // 2x2 texture: [white (255), black (0); mid-gray (128), transparent]
    const rawTex: DabTipPixels = {
      width: 2,
      height: 2,
      rgba: new Uint8ClampedArray([
        255, 255, 255, 255, 0, 0, 0, 255,
        128, 128, 128, 255, 0, 0, 0, 0,
      ]),
    };
    const texCfg: RasterBrushTextureV1 = {
      assetHash: 'e'.repeat(64),
      mode: 'multiply',
      scale: 1,
      brightness: 0,
      contrast: 1,
      neutralPoint: 0.5,
      invert: false,
      cutoffPolicy: 0,
      cutoffLeft: 0,
      cutoffRight: 255,
      offsetX: 0,
      offsetY: 0,
      randomOffsetX: false,
      randomOffsetY: false,
      softTexturing: false,
    };

    const mask = preprocessKritaTextureMask(rawTex, texCfg);
    expect(mask.width).toBe(2);
    expect(mask.height).toBe(2);
    // (0,0) white -> ~1.0; (1,0) black -> ~0.0; (1,1) alpha=0 -> maskValue=1.0 in Krita!
    expect(mask.alpha[0]).toBeCloseTo(1, 3);
    expect(mask.alpha[1]).toBeCloseTo(0, 3);
    expect(mask.alpha[3]).toBeCloseTo(1, 3);

    // Inverted mask flips (0,0)->0 and (1,0)->1
    const invMask = preprocessKritaTextureMask(rawTex, { ...texCfg, invert: true });
    expect(invMask.alpha[0]).toBeCloseTo(0, 3);
    expect(invMask.alpha[1]).toBeCloseTo(1, 3);

    // TexturingMode blends
    expect(applyKritaTextureBlend(0.8, 0.25, 'multiply', 1, false)).toBeCloseTo(0.2, 4);
    expect(applyKritaTextureBlend(0.8, 0.25, 'subtract', 1, false)).toBeCloseTo(0.05, 4);
    expect(applyKritaTextureBlend(0.8, 0.25, 'darken', 1, false)).toBeCloseTo(0.25, 4);
    expect(applyKritaTextureBlend(0.6, 0.2, 'overlay', 1, false)).toBeLessThan(0.6);
    expect(applyKritaTextureBlend(0.5, 0.2, 'height', 1, false)).toBeCloseTo(0, 4);
    expect(applyKritaTextureBlend(0.8, 0.5, 'linear-height', 1, false)).toBeGreaterThan(0);

    // Deterministic randomOffsetX/Y by strokeSeed
    expect(resolveTextureStrokeOffset({ ...texCfg, randomOffsetX: true, randomOffsetY: true }, 64, 64, 777)).toEqual(
      resolveTextureStrokeOffset({ ...texCfg, randomOffsetX: true, randomOffsetY: true }, 64, 64, 777),
    );

    // Stroke in RGBA + Canvas2D dirty-rect matches identically in tiled sheet coordinates
    const texPreset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
      texture: texCfg,
    });
    const dabs = makeDabBuffer([{ x: 4, y: 4, size: 4, opacity: 1, flow: 1, hardness: 1 }]);
    const rgbaDst = new Uint8ClampedArray(10 * 10 * 4);
    renderDabsToRgba(rgbaDst, 10, 10, dabs, 0, 1, texPreset, '#000000', undefined, undefined, {
      texturePixels: rawTex,
      strokeSeed: 1,
    });
    // Pixel (2,2) hits tex (0,0)=255; pixel (3,2) hits tex (1,0)=0!
    expect(pixelAt(rgbaDst, 10, 2, 2)[3]).toBe(255);
    expect(pixelAt(rgbaDst, 10, 3, 2)[3]).toBe(0);

    const cData = new Uint8ClampedArray(10 * 10 * 4);
    const cCtx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: 10, height: 10 },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * 10 + sx) * 4;
          sub.set(cData.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * 10 + dx) * 4;
          cData.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };
    renderDabsToCanvas2D(cCtx, dabs, 0, 1, texPreset, '#000000', { texturePixels: rawTex, strokeSeed: 1 });
    expect(cData).toEqual(rgbaDst);
  });

  it('modulates primary stroke alpha via MaskingBrush compositeOp in RGBA and Canvas2D parity (Task 6.2)', () => {
    const maskInner = makePreset({
      id: 'mask-sub',
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 0.5, flow: 1 },
    });
    const host = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: maskInner,
      },
    });
    // Primary dab 10x10 at (10,10); masking dab 4x4 at (10,10) with opacity 0.5:
    // Center (10,10) is covered by masking dab -> mainA(1) * maskA(0.5) = 0.5 (~128).
    // Corner (6,6) is inside primary 10x10 ([5..15]) but outside masking 4x4 ([8..12]) -> mainA(1) * maskA(0) = 0!
    const dabs = makeDabBuffer([{ x: 10, y: 10, size: 10, opacity: 1, flow: 1, hardness: 1 }]);
    const maskDabs = makeDabBuffer([{ x: 10, y: 10, size: 4, opacity: 0.5, flow: 1, hardness: 1 }]);

    const dst = new Uint8ClampedArray(20 * 20 * 4);
    renderDabsToRgba(dst, 20, 20, dabs, 0, 1, host, '#102030', undefined, undefined, {
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    expect(pixelAt(dst, 20, 10, 10)[3]).toBeCloseTo(128, -1);
    expect(pixelAt(dst, 20, 6, 6)[3]).toBe(0);

    // Canvas 2D pixel path matches RGBA output identically
    const cData = new Uint8ClampedArray(20 * 20 * 4);
    const cCtx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: 20, height: 20 },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * 20 + sx) * 4;
          sub.set(cData.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * 20 + dx) * 4;
          cData.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };
    renderDabsToCanvas2D(cCtx, dabs, 0, 1, host, '#102030', {
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    expect(cData).toEqual(dst);
  });

  it('applies per-dab HSV shifts and Darken in RGBA and Canvas2D paths (Task 6.3)', () => {
    const preset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
      dynamics: {
        hue: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
        darken: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
      },
    });
    // Hue delta +2/3 shifts pure red (#ff0000 -> h=0) to green (#00ff00 -> h=120deg) when positive, or blue at +240deg
    const hueDabs = makeDabBuffer([{ x: 4, y: 4, size: 4, opacity: 1, flow: 1, hueDelta: 2 / 3 }]);
    const rgbaDst = new Uint8ClampedArray(8 * 8 * 4);
    renderDabsToRgba(rgbaDst, 8, 8, hueDabs, 0, 1, preset, '#ff0000');
    const px = pixelAt(rgbaDst, 8, 4, 4);
    expect(px[0]).toBeLessThan(15);
    expect(px[1]).toBeGreaterThan(240);
    expect(px[2]).toBeLessThan(15);

    // Darken = 0.5 halves brightness
    const darkDabs = makeDabBuffer([{ x: 4, y: 4, size: 4, opacity: 1, flow: 1, darken: 0.5 }]);
    const darkDst = new Uint8ClampedArray(8 * 8 * 4);
    renderDabsToRgba(darkDst, 8, 8, darkDabs, 0, 1, preset, '#ff0000');
    expect(pixelAt(darkDst, 8, 4, 4)[0]).toBeCloseTo(128, -1);

    // Canvas2D matches RGBA identically
    const cData = new Uint8ClampedArray(8 * 8 * 4);
    const cCtx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: 8, height: 8 },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * 8 + sx) * 4;
          sub.set(cData.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * 8 + dx) * 4;
          cData.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };
    renderDabsToCanvas2D(cCtx, darkDabs, 0, 1, preset, '#ff0000');
    expect(cData).toEqual(darkDst);
  });

  it('applies predefined tip brightness/contrast, colorAsMask, and lightnessMap (Task 6.3)', () => {
    // 2x2 RGBA tip: (0,0)=white opaque, (1,0)=black opaque, (0,1)=mid gray opaque, (1,1)=transparent
    const tipPixels: DabTipPixels = {
      width: 2,
      height: 2,
      rgba: new Uint8ClampedArray([
        255, 255, 255, 255,
        0, 0, 0, 255,
        127, 127, 127, 255,
        0, 0, 0, 0,
      ]),
    };
    const dabs = makeDabBuffer([{ x: 4, y: 4, size: 2, opacity: 1, flow: 1 }]);

    // 1. lightnessMap with red #ff0000 preserves tip alpha and shades lighter/darker by luma
    const lightPreset = makePreset({
      tip: {
        kind: 'bitmap',
        assetHash: 'f'.repeat(64),
        colorMode: 'rgba',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
        lightnessMap: true,
        lightnessStrength: 1,
      },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    });
    const lightDst = new Uint8ClampedArray(8 * 8 * 4);
    renderDabsToRgba(lightDst, 8, 8, dabs, 0, 1, lightPreset, '#ff0000', tipPixels);
    // White pixel -> brightest (near 255,255,255); black pixel -> darkest (near 0,0,0); transparent -> alpha 0
    expect(pixelAt(lightDst, 8, 3, 3)[0]).toBeGreaterThan(200);
    expect(pixelAt(lightDst, 8, 3, 3)[1]).toBeGreaterThan(200);
    expect(pixelAt(lightDst, 8, 4, 3)[0]).toBeLessThan(20);
    expect(pixelAt(lightDst, 8, 4, 4)[3]).toBe(0);

    // 2. colorAsMask turns black into opaque mask (alpha=255) and white into transparent (alpha=0)
    const maskPreset = makePreset({
      tip: {
        kind: 'bitmap',
        assetHash: 'f'.repeat(64),
        colorMode: 'alpha',
        colorAsMask: true,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    });
    const maskDst = new Uint8ClampedArray(8 * 8 * 4);
    renderDabsToRgba(maskDst, 8, 8, dabs, 0, 1, maskPreset, '#00ff00', tipPixels);
    expect(pixelAt(maskDst, 8, 3, 3)[3]).toBe(0);   // white -> alpha 0
    expect(pixelAt(maskDst, 8, 4, 3)[3]).toBe(255); // black -> alpha 255
    expect(pixelAt(maskDst, 8, 4, 3)[1]).toBe(255); // tinted green

    // 3. brightness adjustment (+0.8) pushes mid-gray (127 -> higher luma -> lower mask alpha in colorAsMask)
    const brightPreset = makePreset({
      tip: {
        kind: 'bitmap',
        assetHash: 'f'.repeat(64),
        colorMode: 'alpha',
        colorAsMask: true,
        brightness: 0.8,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    });
    const brightDst = new Uint8ClampedArray(8 * 8 * 4);
    renderDabsToRgba(brightDst, 8, 8, dabs, 0, 1, brightPreset, '#000000', tipPixels);
    expect(pixelAt(brightDst, 8, 3, 4)[3]).toBeLessThan(pixelAt(maskDst, 8, 3, 4)[3]);
  });

  it('applies paint.blendOp in software renderDabsToRgba and Canvas2D (Task 6.3)', () => {
    const multPreset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1, blendOp: 'multiply' },
    });
    const dst = new Uint8ClampedArray(8 * 8 * 4);
    // Fill background with mid-red #ff8000 (255, 128, 0, 255)
    for (let i = 0; i < dst.length; i += 4) {
      dst[i] = 255; dst[i + 1] = 128; dst[i + 2] = 0; dst[i + 3] = 255;
    }
    const dabs = makeDabBuffer([{ x: 4, y: 4, size: 4, opacity: 1, flow: 1 }]);
    // Multiply #ff8000 by #80ff00 -> R=round(1*0.5*255)=128, G=round(0.5*1*255)=128, B=0
    renderDabsToRgba(dst, 8, 8, dabs, 0, 1, multPreset, '#80ff00');
    const center = pixelAt(dst, 8, 4, 4);
    expect(center[0]).toBeCloseTo(128, -1);
    expect(center[1]).toBeCloseTo(128, -1);
    expect(center[2]).toBe(0);

    // Wash mode also applies blendOp on final composite
    const washMultPreset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 1, blendOp: 'multiply' },
    });
    const washDst = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 0; i < washDst.length; i += 4) {
      washDst[i] = 255; washDst[i + 1] = 128; washDst[i + 2] = 0; washDst[i + 3] = 255;
    }
    renderDabsToRgba(washDst, 8, 8, dabs, 0, 1, washMultPreset, '#80ff00');
    expect(pixelAt(washDst, 8, 4, 4)[0]).toBeCloseTo(128, -1);
    expect(pixelAt(washDst, 8, 4, 4)[1]).toBeCloseTo(128, -1);

    // Fast Canvas2D path forwards globalCompositeOperation = 'multiply'
    const recordedOps: GlobalCompositeOperation[] = [];
    const mockCtx: DabCanvasTarget = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {
        recordedOps.push(this.globalCompositeOperation);
      },
    };
    renderDabsToCanvas2D(mockCtx, dabs, 0, 1, multPreset, '#80ff00', {
      resolveStamp: () => ({} as CanvasImageSource),
    });
    expect(recordedOps).toEqual(['multiply']);
  });

  it('scopes copy blendOp to stamped dab footprints without erasing distant marks or earlier dabs (F1)', () => {
    const copyPreset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1, blendOp: 'copy' },
    });
    const cData = new Uint8ClampedArray(20 * 20 * 4);
    // Distant pre-existing green pixel at (1, 1)
    cData[(1 * 20 + 1) * 4 + 1] = 255;
    cData[(1 * 20 + 1) * 4 + 3] = 255;

    let setGlobalCopyCount = 0;
    const cCtx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: 20, height: 20 },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {
        if (this.globalCompositeOperation === 'copy') setGlobalCopyCount++;
      },
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * 20 + sx) * 4;
          sub.set(cData.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * 20 + dx) * 4;
          cData.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };
    const twoDabs = makeDabBuffer([
      { x: 6, y: 10, size: 4, opacity: 1, flow: 1 },
      { x: 14, y: 10, size: 4, opacity: 1, flow: 1 },
    ]);
    renderDabsToCanvas2D(cCtx, twoDabs, 0, 2, copyPreset, '#ff0000');
    expect(setGlobalCopyCount).toBe(0);
    // Distant mark preserved, both dab 1 and dab 2 painted!
    expect(pixelAt(cData, 20, 1, 1)).toEqual([0, 255, 0, 255]);
    expect(pixelAt(cData, 20, 6, 10)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(cData, 20, 14, 10)).toEqual([255, 0, 0, 255]);

    // Wash + copy blendOp ALSO preserves distant pre-existing marks and earlier dabs
    const washCopyPreset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 1, blendOp: 'copy' },
    });
    cData.fill(0);
    cData[(1 * 20 + 1) * 4 + 1] = 255;
    cData[(1 * 20 + 1) * 4 + 3] = 255;
    renderDabsToCanvas2D(cCtx, twoDabs, 0, 2, washCopyPreset, '#0000ff');
    expect(pixelAt(cData, 20, 1, 1)).toEqual([0, 255, 0, 255]);
    expect(pixelAt(cData, 20, 6, 10)).toEqual([0, 0, 255, 255]);
    expect(pixelAt(cData, 20, 14, 10)).toEqual([0, 0, 255, 255]);
  });

  it('matches masked dynamic wash opacity between Canvas wash-scratch and RGBA without scaling up (F4)', () => {
    const dynMaskedWash = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'wash', op: 'normal', opacity: 0.2, flow: 1 },
      dynamics: {
        opacity: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
      },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'mask-half',
          tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
          paint: { mode: 'build-up', op: 'normal', opacity: 0.5, flow: 1 },
        }),
      },
    });
    const dabs = makeDabBuffer([{ x: 6, y: 6, size: 4, opacity: 0.2, flow: 1 }]);
    const maskDabs = makeDabBuffer([{ x: 6, y: 6, size: 4, opacity: 0.5, flow: 1 }]);

    const rgbaDst = new Uint8ClampedArray(12 * 12 * 4);
    renderDabsToRgba(rgbaDst, 12, 12, dabs, 0, 1, dynMaskedWash, '#102030', undefined, undefined, {
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    const cData = new Uint8ClampedArray(12 * 12 * 4);
    const cCtx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: 12, height: 12 },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * 12 + sx) * 4;
          sub.set(cData.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * 12 + dx) * 4;
          cData.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };
    renderDabsToCanvas2D(cCtx, dabs, 0, 1, dynMaskedWash, '#102030', {
      maskMode: 'wash-scratch',
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    // Expected alpha ~ 0.2 * 0.5 * 255 ~= 26 (NOT 128!)
    expect(pixelAt(rgbaDst, 12, 6, 6)[3]).toBeCloseTo(26, -1);
    expect(cData).toEqual(rgbaDst);
  });

  it('distinguishes cached procedural stamps by softnessCurve (F9)', () => {
    const curveA = makePreset({
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 0.5,
        falloff: 'soft',
        softnessCurve: [[0, 0], [1, 1]],
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    const curveB = makePreset({
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 0.5,
        falloff: 'soft',
        softnessCurve: [[0, 1], [1, 1]],
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    const drawn: unknown[] = [];
    const mockCtx: DabCanvasTarget = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage(img) {
        drawn.push(img);
      },
    };
    const dab = makeDabBuffer([{ x: 10, y: 10, size: 20, opacity: 1, flow: 1 }]);
    const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    class FakeStampCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData() {},
        };
      }
    }
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = FakeStampCanvas;
    try {
      renderDabsToCanvas2D(mockCtx, dab, 0, 1, curveA, '#000000');
      renderDabsToCanvas2D(mockCtx, dab, 0, 1, curveB, '#000000');
      expect(drawn).toHaveLength(2);
      expect(drawn[0]).not.toBe(drawn[1]);
    } finally {
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    }
  });

  it('applies flat wash opacity BEFORE masking compositeOp (F12)', () => {
    const flatMaskedWash = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'wash', op: 'normal', opacity: 0.4, flow: 1 },
      maskingBrush: {
        compositeOp: 'darken',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'mask-75',
          tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
          paint: { mode: 'build-up', op: 'normal', opacity: 0.75, flow: 1 },
        }),
      },
    });
    const dabs = makeDabBuffer([{ x: 6, y: 6, size: 4, opacity: 1, flow: 1 }]);
    const maskDabs = makeDabBuffer([{ x: 6, y: 6, size: 4, opacity: 0.75, flow: 1 }]);

    const rgbaDst = new Uint8ClampedArray(12 * 12 * 4);
    renderDabsToRgba(rgbaDst, 12, 12, dabs, 0, 1, flatMaskedWash, '#102030', undefined, undefined, {
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    // Canonical: darken(baseA=0.4, maskA=0.75) = min(0.4, 0.75) = 0.4 -> 102 (NOT darken(1.0, 0.75)*0.4 = 76)
    expect(pixelAt(rgbaDst, 12, 6, 6)[3]).toBeCloseTo(102, 0);

    const makeCanvasMock = () => {
      const data = new Uint8ClampedArray(12 * 12 * 4);
      const ctx: DabCanvasTarget & {
        canvas: { width: number; height: number };
        getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
        putImageData(img: ImageData, dx: number, dy: number): void;
      } = {
        canvas: { width: 12, height: 12 },
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        save() {},
        restore() {},
        translate() {},
        rotate() {},
        scale() {},
        drawImage() {},
        getImageData(sx, sy, sw, sh) {
          const sub = new Uint8ClampedArray(sw * sh * 4);
          for (let r = 0; r < sh; r++) {
            const s0 = ((sy + r) * 12 + sx) * 4;
            sub.set(data.subarray(s0, s0 + sw * 4), r * sw * 4);
          }
          return { width: sw, height: sh, data: sub } as unknown as ImageData;
        },
        putImageData(img, dx, dy) {
          for (let r = 0; r < img.height; r++) {
            const d0 = ((dy + r) * 12 + dx) * 4;
            data.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
          }
        },
      };
      return { ctx, data };
    };

    const washScratch = makeCanvasMock();
    renderDabsToCanvas2D(washScratch.ctx, dabs, 0, 1, flatMaskedWash, '#102030', {
      maskMode: 'wash-scratch',
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    expect(washScratch.data).toEqual(rgbaDst);

    const strokeScratch = makeCanvasMock();
    renderDabsToCanvas2D(strokeScratch.ctx, dabs, 0, 1, flatMaskedWash, '#102030', {
      maskMode: 'stroke-scratch',
      fromMaskingIndex: 0,
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    expect(strokeScratch.data).toEqual(rgbaDst);
  });

  it('incrementally stamps masked stroke-scratch deltas (including mask-only growth) matching single-pass RGBA with O(1) dirty rect (F14)', () => {
    const maskedSubtract = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 0.9, flow: 1 },
      maskingBrush: {
        compositeOp: 'subtract',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'mask-sub',
          tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
          paint: { mode: 'build-up', op: 'normal', opacity: 0.35, flow: 1 },
        }),
      },
    });
    const dabs = makeDabBuffer([
      { x: 10, y: 10, size: 8, opacity: 0.8, flow: 1 },
      { x: 20, y: 10, size: 8, opacity: 0.8, flow: 1 },
    ]);
    const maskDabs = makeDabBuffer([
      { x: 10, y: 10, size: 6, opacity: 0.35, flow: 1 },
      { x: 20, y: 10, size: 6, opacity: 0.35, flow: 1 },
      { x: 10, y: 10, size: 6, opacity: 0.35, flow: 1 },
    ]);

    const w = 32;
    const h = 24;
    const expected = new Uint8ClampedArray(w * h * 4);
    renderDabsToRgba(expected, w, h, dabs, 0, 2, maskedSubtract, '#336699', undefined, undefined, {
      maskingDabs: maskDabs,
      maskingCount: 3,
    });

    const data = new Uint8ClampedArray(w * h * 4);
    const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
    const ctx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: w, height: h },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * w + sx) * 4;
          sub.set(data.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        rects.push({ x: dx, y: dy, w: img.width, h: img.height });
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * w + dx) * 4;
          data.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };

    // Frame 1: primary 0..1, mask 0..1
    renderDabsToCanvas2D(ctx, dabs, 0, 1, maskedSubtract, '#336699', {
      maskMode: 'stroke-scratch',
      fromMaskingIndex: 0,
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    // Frame 2: primary 1..2, mask 1..2
    renderDabsToCanvas2D(ctx, dabs, 1, 2, maskedSubtract, '#336699', {
      maskMode: 'stroke-scratch',
      fromMaskingIndex: 1,
      maskingDabs: maskDabs,
      maskingCount: 2,
    });
    // Frame 3: mask-only growth (primary 2..2, mask 2..3 overlapping (10,10))
    renderDabsToCanvas2D(ctx, dabs, 2, 2, maskedSubtract, '#336699', {
      maskMode: 'stroke-scratch',
      fromMaskingIndex: 2,
      maskingDabs: maskDabs,
      maskingCount: 3,
    });

    expect(data).toEqual(expected);
    // Dirty rect on frame 3 only touched the overlapping mask dab around (10,10), NOT the entire 0..24 span
    expect(rects).toHaveLength(3);
    expect(rects[2]!.w).toBeLessThanOrEqual(12);
  });

  it('uses bounded sparse tiles across tile boundaries and explicitly releases masked live buffers (F16)', () => {
    const maskedTilePreset = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'wash', op: 'normal', opacity: 0.6, flow: 1 },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'mask-tile',
          tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
          paint: { mode: 'build-up', op: 'normal', opacity: 0.5, flow: 1 },
        }),
      },
    });
    const w = 1920;
    const h = 1920;
    const dabs = makeDabBuffer([
      { x: 126, y: 126, size: 16, opacity: 1, flow: 1 },
      { x: 132, y: 130, size: 16, opacity: 1, flow: 1 },
    ]);
    const maskDabs = makeDabBuffer([
      { x: 126, y: 126, size: 14, opacity: 0.5, flow: 1 },
      { x: 132, y: 130, size: 14, opacity: 0.5, flow: 1 },
      { x: 128, y: 128, size: 12, opacity: 0.5, flow: 1 },
    ]);

    const tileStorage = new Map<string, Uint8ClampedArray>();
    const readBlock = (sx: number, sy: number, sw: number, sh: number): Uint8ClampedArray => {
      const sub = new Uint8ClampedArray(sw * sh * 4);
      for (let r = 0; r < sh; r++) {
        for (let c = 0; c < sw; c++) {
          const px = tileStorage.get(`${sx + c},${sy + r}`);
          if (px) sub.set(px, (r * sw + c) * 4);
        }
      }
      return sub;
    };
    const ctx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: w, height: h },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        return { width: sw, height: sh, data: readBlock(sx, sy, sw, sh) } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          for (let c = 0; c < img.width; c++) {
            const off = (r * img.width + c) * 4;
            const a = img.data[off + 3];
            const key = `${dx + c},${dy + r}`;
            if (a > 0) {
              tileStorage.set(key, img.data.slice(off, off + 4));
            } else {
              tileStorage.delete(key);
            }
          }
        }
      },
    };

    // Single tap near (126,126) crossing 128px tile boundary on 1920x1920 sheet MUST NOT allocate 28 MiB full-sheet arrays
    renderDabsToCanvas2D(ctx, dabs, 0, 1, maskedTilePreset, '#224466', {
      maskMode: 'stroke-scratch',
      fromMaskingIndex: 0,
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    const bytesAfterTap = getMaskedLiveScratchBytes(ctx);
    expect(bytesAfterTap).toBeGreaterThan(0);
    expect(bytesAfterTap).toBeLessThanOrEqual(512 * 1024);

    // Append across tile boundaries + mask-only delta
    renderDabsToCanvas2D(ctx, dabs, 1, 2, maskedTilePreset, '#224466', {
      maskMode: 'stroke-scratch',
      fromMaskingIndex: 1,
      maskingDabs: maskDabs,
      maskingCount: 2,
    });
    renderDabsToCanvas2D(ctx, dabs, 2, 2, maskedTilePreset, '#224466', {
      maskMode: 'stroke-scratch',
      fromMaskingIndex: 2,
      maskingDabs: maskDabs,
      maskingCount: 3,
    });

    // Compare cropped 40x40 patch [110..150) against canonical renderDabsToRgba
    const patchSize = 40;
    const expectedPatch = new Uint8ClampedArray(patchSize * patchSize * 4);
    const shiftedPrimary = new Float32Array(dabs);
    shiftedPrimary[DAB_X] -= 110;
    shiftedPrimary[DAB_Y] -= 110;
    shiftedPrimary[DAB_STRIDE + DAB_X] -= 110;
    shiftedPrimary[DAB_STRIDE + DAB_Y] -= 110;
    const shiftedMask = new Float32Array(maskDabs);
    for (let i = 0; i < 3; i++) {
      shiftedMask[i * DAB_STRIDE + DAB_X] -= 110;
      shiftedMask[i * DAB_STRIDE + DAB_Y] -= 110;
    }
    renderDabsToRgba(expectedPatch, patchSize, patchSize, shiftedPrimary, 0, 2, maskedTilePreset, '#224466', undefined, undefined, {
      maskingDabs: shiftedMask,
      maskingCount: 3,
    });
    expect(readBlock(110, 110, patchSize, patchSize)).toEqual(expectedPatch);

    releaseMaskedLiveScratch(ctx);
    expect(getMaskedLiveScratchBytes(ctx)).toBe(0);
  });

  it('produces crop-invariant masking noise between full-sheet live pass and cropped commit workRect (F18)', () => {
    const noisyMasked = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'noisy-mask-40',
          tip: {
            kind: 'procedural',
            shape: 'square',
            hardness: 1,
            falloff: 'default',
            aspect: 1,
            angleDeg: 0,
            anchor: [0.5, 0.5],
            antiAlias: false,
            density: 0.5,
            randomness: 0.4,
          },
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
        }),
      },
    });
    const dabs = makeDabBuffer([{ x: 40, y: 40, size: 8, opacity: 1, flow: 1, noiseSeed: 4242 }]);
    const maskDabs = makeDabBuffer([{ x: 40, y: 40, size: 40, opacity: 1, flow: 1, noiseSeed: 7373 }]);

    // Full 80x80 live render
    const fullSheet = new Uint8ClampedArray(80 * 80 * 4);
    renderDabsToRgba(fullSheet, 80, 80, dabs, 0, 1, noisyMasked, '#112233', undefined, undefined, {
      maskingDabs: maskDabs,
      maskingCount: 1,
    });

    // Cropped 16x16 commit workRect at offset (-32, -32) -> covers sheet [32..48) x [32..48)
    const cropData = new Uint8ClampedArray(16 * 16 * 4);
    const cropCtx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: 16, height: 16 },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * 16 + sx) * 4;
          sub.set(cropData.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * 16 + dx) * 4;
          cropData.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };
    renderDabsToCanvas2D(cropCtx, dabs, 0, 1, noisyMasked, '#112233', {
      maskMode: 'none',
      maskingDabs: maskDabs,
      maskingCount: 1,
      offsetX: -32,
      offsetY: -32,
      scale: 1,
    });

    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        expect(pixelAt(cropData, 16, x, y)).toEqual(pixelAt(fullSheet, 80, 32 + x, 32 + y));
      }
    }
  });

  it('evicts LRU sparse tiles without full-history fallback when a long diagonal masked stroke exceeds 4 MiB, and restores evicted tiles accurately on loop-back (F14)', () => {
    const longMasked = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'wash', op: 'normal', opacity: 0.7, flow: 1 },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'mask-160',
          tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
          paint: { mode: 'build-up', op: 'normal', opacity: 0.6, flow: 1 },
        }),
      },
    });
    const w = 1920;
    const h = 1920;
    const dabList = Array.from({ length: 65 }, (_, i) => ({
      x: 90 + i * 26,
      y: 90 + i * 26,
      size: 160,
      opacity: 0.7,
      flow: 1,
    }));
    // Loop-back 66th dab overlaps dab 0's evicted corner at (90, 90)
    dabList.push({ x: 90, y: 90, size: 120, opacity: 0.7, flow: 1 });
    const dabs = makeDabBuffer(dabList);
    const maskDabs = makeDabBuffer(
      dabList.map((d) => ({ x: d.x, y: d.y, size: d.size, opacity: 0.6, flow: 1 })),
    );

    // Track only the (0..220) patch pixels + record every putImageData rect size
    const patchPixels = new Uint8ClampedArray(220 * 220 * 4);
    const rectHistory: Array<{ w: number; h: number }> = [];
    const ctx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: w, height: h },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {},
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        const ix0 = Math.max(0, sx);
        const iy0 = Math.max(0, sy);
        const ix1 = Math.min(220, sx + sw);
        const iy1 = Math.min(220, sy + sh);
        for (let y = iy0; y < iy1; y++) {
          for (let x = ix0; x < ix1; x++) {
            const si = (y * 220 + x) * 4;
            const di = ((y - sy) * sw + (x - sx)) * 4;
            sub.set(patchPixels.subarray(si, si + 4), di);
          }
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        rectHistory.push({ w: img.width, h: img.height });
        const ix0 = Math.max(0, dx);
        const iy0 = Math.max(0, dy);
        const ix1 = Math.min(220, dx + img.width);
        const iy1 = Math.min(220, dy + img.height);
        for (let y = iy0; y < iy1; y++) {
          for (let x = ix0; x < ix1; x++) {
            const si = ((y - dy) * img.width + (x - dx)) * 4;
            const di = (y * 220 + x) * 4;
            patchPixels.set(img.data.subarray(si, si + 4), di);
          }
        }
      },
    };

    try {
      for (let i = 0; i < dabList.length; i++) {
        renderDabsToCanvas2D(ctx, dabs, i, i + 1, longMasked, '#335577', {
          maskMode: 'stroke-scratch',
          fromMaskingIndex: i,
          maskingDabs: maskDabs,
          maskingCount: i + 1,
        });
        expect(getMaskedLiveScratchBytes(ctx)).toBeLessThanOrEqual(4 * 1024 * 1024);
        if (i >= 5) {
          // After warm-up, cache MUST stay populated (no clear/reset to 0 on overflow)
          expect(getMaskedLiveScratchBytes(ctx)).toBeGreaterThan(0);
        }
      }
      // Every single dab update stayed bounded to its local ~164px bbox (never fell back to full 1800x1800)
      expect(Math.max(...rectHistory.map((r) => r.w))).toBeLessThanOrEqual(256);
      expect(Math.max(...rectHistory.map((r) => r.h))).toBeLessThanOrEqual(256);

      // Verify loop-back dab at (90,90) produced exact canonical RGBA pixels over the evicted (0,0) corner
      const expectedPatch = new Uint8ClampedArray(220 * 220 * 4);
      renderDabsToRgba(expectedPatch, 220, 220, dabs, 0, dabList.length, longMasked, '#335577', undefined, undefined, {
        maskingDabs: maskDabs,
        maskingCount: dabList.length,
      });
      expect(patchPixels).toEqual(expectedPatch);
    } finally {
      releaseMaskedLiveScratch(ctx);
    }
  });

  it('preserves intra-batch dabs when restoring a tile evicted and revisited inside one rebuild or split batch (F19)', () => {
    const buildUpMasked = makePreset({
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 0.5, flow: 1 },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'mask-opaque',
          tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
        }),
      },
    });
    const w = 1920;
    const h = 1920;
    // Dab 0 at corner (40,40), dabs 1..65 across 65 distinct tiles to force eviction of tile (0,0), dab 66 back at (40,40)
    const dabsInput: Array<{ x: number; y: number; size: number; opacity: number; flow: number }> = [
      { x: 40, y: 40, size: 40, opacity: 0.5, flow: 1 },
    ];
    for (let k = 1; k <= 65; k++) {
      const tx = 1 + ((k - 1) % 13);
      const ty = Math.floor((k - 1) / 13);
      dabsInput.push({ x: tx * 130 + 64, y: ty * 130 + 64, size: 40, opacity: 0.5, flow: 1 });
    }
    dabsInput.push({ x: 40, y: 40, size: 40, opacity: 0.5, flow: 1 });

    // Make masking dabs stay near (40,40) (1 tile) while primary dabs visit 65 distinct tiles -> primary evicts tile (0,0) and revisits it at dab 66
    const dabs = makeDabBuffer(dabsInput);
    const maskDabs = makeDabBuffer([{ x: 40, y: 40, size: 40, opacity: 1, flow: 1 }]);

    const expectedCorner = new Uint8ClampedArray(128 * 128 * 4);
    renderDabsToRgba(expectedCorner, 128, 128, dabs, 0, dabsInput.length, buildUpMasked, '#112233', undefined, undefined, {
      maskingDabs: maskDabs,
      maskingCount: 1,
    });
    // Overlapping build-up 0.5 + 0.5 under opaque mask -> alpha = round((1 - 0.5*0.5)*255) = 191 (NOT 128)
    expect(pixelAt(expectedCorner, 128, 40, 40)[3]).toBeGreaterThanOrEqual(191);

    const runBatches = (batches: Array<[number, number]>) => {
      const cornerPixels = new Uint8ClampedArray(128 * 128 * 4);
      const ctx: DabCanvasTarget & {
        canvas: { width: number; height: number };
        getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
        putImageData(img: ImageData, dx: number, dy: number): void;
      } = {
        canvas: { width: w, height: h },
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        save() {},
        restore() {},
        translate() {},
        rotate() {},
        scale() {},
        drawImage() {},
        getImageData(sx, sy, sw, sh) {
          const sub = new Uint8ClampedArray(sw * sh * 4);
          const ix0 = Math.max(0, sx);
          const iy0 = Math.max(0, sy);
          const ix1 = Math.min(128, sx + sw);
          const iy1 = Math.min(128, sy + sh);
          for (let y = iy0; y < iy1; y++) {
            for (let x = ix0; x < ix1; x++) {
              sub.set(cornerPixels.subarray((y * 128 + x) * 4, (y * 128 + x) * 4 + 4), ((y - sy) * sw + (x - sx)) * 4);
            }
          }
          return { width: sw, height: sh, data: sub } as unknown as ImageData;
        },
        putImageData(img, dx, dy) {
          const ix0 = Math.max(0, dx);
          const iy0 = Math.max(0, dy);
          const ix1 = Math.min(128, dx + img.width);
          const iy1 = Math.min(128, dy + img.height);
          for (let y = iy0; y < iy1; y++) {
            for (let x = ix0; x < ix1; x++) {
              const si = ((y - dy) * img.width + (x - dx)) * 4;
              const di = (y * 128 + x) * 4;
              cornerPixels.set(img.data.subarray(si, si + 4), di);
            }
          }
        },
      };
      try {
        for (const [fromIdx, toIdx] of batches) {
          renderDabsToCanvas2D(ctx, dabs, fromIdx, toIdx, buildUpMasked, '#112233', {
            maskMode: 'stroke-scratch',
            fromMaskingIndex: fromIdx === 0 ? 0 : 1,
            maskingDabs: maskDabs,
            maskingCount: 1,
          });
        }
        return cornerPixels;
      } finally {
        releaseMaskedLiveScratch(ctx);
      }
    };

    // 1. Single full-stroke rebuild batch [0..67]
    expect(runBatches([[0, dabsInput.length]])).toEqual(expectedCorner);
    // 2. Split multi-dab batches crossing eviction boundary
    expect(runBatches([[0, 35], [35, dabsInput.length]])).toEqual(expectedCorner);
  });

  it('renders rotated Sharpness procedural dabs pixel-for-pixel identically between renderDabsToCanvas2D and renderDabsToRgba', () => {
    const w = 48;
    const h = 48;
    const inkSharpPreset = makePreset({
      size: { default: 20, min: 1, max: 300 },
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.5,
        falloff: 'default',
        fadeX: 0.5,
        fadeY: 0.5,
        aspect: 0.35,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 0.6 },
      stroke: { ...makePreset().stroke, rotationMode: 'follow' },
      sharpness: { softness: 35, alignOutline: false, threshold: 0.22 },
    });

    const dabs = makeDabBuffer([
      { x: 18, y: 24, size: 18, opacity: 1, flow: 0.6, angle: 0.6, hardness: 0.5, aspect: 0.35, sharpness: 1.22 },
      { x: 24, y: 24, size: 18, opacity: 1, flow: 0.6, angle: 1.1, hardness: 0.5, aspect: 0.35, sharpness: 1.22 },
      { x: 30, y: 24, size: 18, opacity: 1, flow: 0.6, angle: 2.3, hardness: 0.5, aspect: 0.35, sharpness: 1.22 },
    ]);

    const rgbaDst = new Uint8ClampedArray(w * h * 4);
    renderDabsToRgba(rgbaDst, w, h, dabs, 0, 3, inkSharpPreset, '#111111');

    const canvasData = new Uint8ClampedArray(w * h * 4);
    const ctx: DabCanvasTarget & {
      canvas: { width: number; height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(img: ImageData, dx: number, dy: number): void;
    } = {
      canvas: { width: w, height: h },
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      drawImage() {
        throw new Error('drawImage stamp path must not be used for rotated sharpness when pixel path is available');
      },
      getImageData(sx, sy, sw, sh) {
        const sub = new Uint8ClampedArray(sw * sh * 4);
        for (let r = 0; r < sh; r++) {
          const s0 = ((sy + r) * w + sx) * 4;
          sub.set(canvasData.subarray(s0, s0 + sw * 4), r * sw * 4);
        }
        return { width: sw, height: sh, data: sub } as unknown as ImageData;
      },
      putImageData(img, dx, dy) {
        for (let r = 0; r < img.height; r++) {
          const d0 = ((dy + r) * w + dx) * 4;
          canvasData.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), d0);
        }
      },
    };

    renderDabsToCanvas2D(ctx, dabs, 0, 3, inkSharpPreset, '#111111', {
      maskMode: 'wash-scratch',
    });
    expect(canvasData).toEqual(rgbaDst);

    const tapPreset = {
      ...inkSharpPreset,
      velocityNormPxPerMs: 30,
      stroke: { ...inkSharpPreset.stroke, rotationMode: 'fixed' as const },
    };
    for (const [size, aspect] of [[1, 0.25], [1.25, 0.85]]) {
      const tap = makeDabBuffer([
        { x: 8.5, y: 8.5, size, opacity: 1, flow: 1, angle: Math.PI / 4, hardness: 0.5, aspect, sharpness: 1.22 },
      ]);
      canvasData.fill(0);
      renderDabsToCanvas2D(ctx, tap, 0, 1, tapPreset, '#111111', { maskMode: 'wash-scratch' });
      expect(pixelAt(canvasData, w, 8, 8)[3]).toBe(255);
    }
  });

  it('respects sub-0.5px procedural dab height for Krita procedural presets while preserving 0.5px floor for legacy bitmap brushes', () => {
    const w = 16;
    const h = 16;
    const thinPreset = makePreset({
      size: { default: 1, min: 1, max: 100 },
      velocityNormPxPerMs: 30,
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.5,
        falloff: 'default',
        fadeX: 0.5,
        fadeY: 0.5,
        aspect: 0.25,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    });
    // Centered at (8.5, 8.3): pixel (8, 8) center is (8.5, 8.5), dy = 0.2.
    // With exact height = 1 * 0.25 = 0.25 (halfH = 0.125), |dy| = 0.2 > 0.125 -> outside ellipse -> alpha = 0.
    // If height were wrongly clamped to 0.5 (halfH = 0.25), dy = 0.2 < 0.25 would be painted!
    const dst = new Uint8ClampedArray(w * h * 4);
    const dabs = makeDabBuffer([{ x: 8.5, y: 8.3, size: 1.0, opacity: 1, flow: 1, hardness: 0.5, aspect: 0.25 }]);
    renderDabsToRgba(dst, w, h, dabs, 0, 1, thinPreset, '#000000');
    expect(pixelAt(dst, w, 8, 8)[3]).toBe(0);

    // Legacy thin bitmap brush (20x1 tip, size=4, aspect=0.05 -> nominal height 0.2px, legacy 0.5px floor reaches y=8.5)
    const thinBitmapPreset = makePreset({
      size: { default: 4, min: 1, max: 300 },
      tip: {
        kind: 'bitmap',
        assetHash: '0'.repeat(64),
        colorMode: 'alpha',
        aspect: 0.05,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1, blendOp: 'copy' },
      stroke: { spacing: 0.25, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
    });
    const bmpStroke = new StrokeInterpolator(thinBitmapPreset, { seed: 1 });
    bmpStroke.pushBatch([
      { x: 3.5, y: 8.3, timeStamp: 0 },
      { x: 12.5, y: 8.3, timeStamp: 100 },
    ]);
    const bmpDst = new Uint8ClampedArray(w * h * 4);
    renderDabsToRgba(bmpDst, w, h, bmpStroke.dabs(), 0, bmpStroke.count, thinBitmapPreset, '#111111', {
      width: 20,
      height: 1,
      rgba: new Uint8ClampedArray(20 * 4).fill(255),
    });
    let painted = 0;
    for (let i = 3; i < bmpDst.length; i += 4) {
      if (bmpDst[i] > 0) painted++;
    }
    expect(painted).toBe(14);
  });

  it('uses cached stamping for fixed-angle Sharpness brushes and keeps bitmap edges hard', () => {
    const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    let allocatedStamps = 0;
    let maxStampSide = 0;
    class CountingStampCanvas {
      width: number;
      height: number;
      lastImageData: Uint8ClampedArray | null = null;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        allocatedStamps++;
        maxStampSide = Math.max(maxStampSide, w, h);
      }
      getContext() {
        return {
          createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: (img: ImageData) => {
            this.lastImageData = img.data;
          },
        };
      }
    }
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = CountingStampCanvas;
    clearDabStampCache();

    try {
      const roundSharp = makePreset({
        size: { default: 300, min: 1, max: 300 },
        velocityNormPxPerMs: 30,
        tip: {
          kind: 'procedural',
          shape: 'circle',
          hardness: 0.5,
          falloff: 'default',
          aspect: 1,
          angleDeg: 0,
          anchor: [0.5, 0.5],
          antiAlias: false,
        },
        paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 0.6 },
        stroke: { spacing: 0.1, autoSpacing: { enabled: true, coeff: 0.05 }, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
        sharpness: { threshold: 0.22, softness: 35, alignOutline: false },
      });
      const roundInterp = new StrokeInterpolator(roundSharp, { seed: 1 });
      roundInterp.pushBatch([
        { x: 200, y: 160, timeStamp: 0 },
        { x: 1200, y: 160, timeStamp: 1000 },
      ]);
      expect(roundInterp.count).toBe(1155);

      let drawCalls = 0;
      let rotateCalls = 0;
      let lastDrawWidth = 0;
      let cachedDrawsBeforeRead: number | undefined;
      const fastCtx: DabCanvasTarget = {
        canvas: { width: 1500, height: 320 },
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        save() {},
        restore() {},
        translate() {},
        rotate() {
          rotateCalls++;
        },
        scale() {},
        drawImage(_image, _x, _y, width) {
          drawCalls++;
          lastDrawWidth = width;
        },
        getImageData() {
          throw new Error('getImageData must not be called for cached unrotated/fixed sharp stamps');
        },
        putImageData() {
          throw new Error('putImageData must not be called for cached unrotated/fixed sharp stamps');
        },
      };

      renderDabsToCanvas2D(fastCtx, roundInterp.dabs(), 0, roundInterp.count, roundSharp, '#111111', {
        maskMode: 'wash-scratch',
      });
      expect(allocatedStamps).toBe(1);
      expect(drawCalls).toBe(roundInterp.count);
      expect(rotateCalls).toBe(0);

      // Fixed-angle (30 deg) elliptical Sharpness brush also builds one pre-rotated cached stamp
      allocatedStamps = 0;
      drawCalls = 0;
      rotateCalls = 0;
      const angledEllipticalSharp = makePreset({
        size: { default: 300, min: 1, max: 300 },
        velocityNormPxPerMs: 30,
        tip: {
          kind: 'procedural',
          shape: 'ellipse',
          hardness: 0.5,
          falloff: 'default',
          aspect: 0.35,
          angleDeg: 30,
          anchor: [0.5, 0.5],
          antiAlias: false,
        },
        paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 0.6 },
        stroke: { spacing: 0.1, autoSpacing: { enabled: true, coeff: 0.05 }, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
        sharpness: { threshold: 0.22, softness: 35, alignOutline: false },
      });
      const angledInterp = new StrokeInterpolator(angledEllipticalSharp, { seed: 2 });
      angledInterp.pushBatch([
        { x: 200, y: 160, timeStamp: 0 },
        { x: 1200, y: 160, timeStamp: 1000 },
      ]);
      renderDabsToCanvas2D(fastCtx, angledInterp.dabs(), 0, angledInterp.count, angledEllipticalSharp, '#111111', {
        maskMode: 'wash-scratch',
      });
      expect(allocatedStamps).toBe(1);
      expect(drawCalls).toBe(angledInterp.count);
      expect(rotateCalls).toBe(0);

      const normalDrawWidth = lastDrawWidth;
      allocatedStamps = 0;
      maxStampSide = 0;
      drawCalls = 0;
      renderDabsToCanvas2D(fastCtx, angledInterp.dabs(), 0, angledInterp.count, angledEllipticalSharp, '#111111', {
        maskMode: 'wash-scratch',
        scale: 2,
      });
      expect(allocatedStamps).toBe(1);
      expect(drawCalls).toBe(angledInterp.count);
      expect(maxStampSide).toBeLessThanOrEqual(512);
      expect(Math.abs(lastDrawWidth - 2 * normalDrawWidth)).toBeLessThanOrEqual(1);

      const tail = makeDabBuffer([
        { x: 400.25, y: 100.25, size: 0.5, opacity: 1, flow: 1, angle: Math.PI / 6, aspect: 0.35, sharpness: 1.22 },
      ]);
      const tapered = new Float32Array((angledInterp.count + 1) * DAB_STRIDE);
      tapered.set(angledInterp.dabs());
      tapered.set(tail, angledInterp.count * DAB_STRIDE);
      drawCalls = 0;
      let tailAlpha = 0;
      renderDabsToCanvas2D({
        ...fastCtx,
        getImageData(_x, _y, width, height) {
          cachedDrawsBeforeRead = drawCalls;
          expect(width).toBeLessThan(10);
          expect(height).toBeLessThan(10);
          return { width, height, data: new Uint8ClampedArray(width * height * 4) } as ImageData;
        },
        putImageData(img, x, y) {
          tailAlpha = pixelAt(img.data, img.width, 800 - x, 200 - y)[3];
        },
      }, tapered, 0, angledInterp.count + 1, angledEllipticalSharp, '#111111', {
        maskMode: 'wash-scratch',
        scale: 2,
      });
      expect(cachedDrawsBeforeRead).toBe(angledInterp.count);
      expect(tailAlpha).toBe(255);

      const stampPixels = (size: number, threshold = 0.22, softness = 35): Uint8ClampedArray | null => {
        const dab = makeDabBuffer([
          { x: 32, y: 32, size, opacity: 1, flow: 1, angle: 24 * Math.PI / 180, aspect: 0.6, sharpness: 1 + threshold },
        ]);
        const preset = {
          ...angledEllipticalSharp,
          sharpness: { threshold, softness, alignOutline: false },
        };
        let pixels: Uint8ClampedArray | null = null;
        renderDabsToCanvas2D({
          ...fastCtx,
          drawImage(image) {
            pixels = (image as unknown as CountingStampCanvas).lastImageData;
          },
        }, dab, 0, 1, preset, '#111111');
        return pixels;
      };
      stampPixels(48.51);
      const warmPixels = stampPixels(49.14);
      clearDabStampCache();
      const coldPixels = stampPixels(49.14);
      expect(coldPixels).toBeInstanceOf(Uint8ClampedArray);
      expect(warmPixels).toEqual(coldPixels);
      expect(stampPixels(20, 0, 0)?.some((value, index) => index % 4 === 3 && value > 0)).toBe(false);
      expect(stampPixels(20, 0.001, 0)?.some((value, index) => index % 4 === 3 && value === 255)).toBe(true);

      const bitmapPreset = makePreset({
        tip: {
          kind: 'bitmap', assetHash: '0'.repeat(64), colorMode: 'alpha', aspect: 0.5,
          angleDeg: 30, anchor: [0.5, 0.5], antiAlias: true,
        },
        sharpness: { threshold: 0.8, softness: 0, alignOutline: false },
      });
      const bitmapDab = makeDabBuffer([
        { x: 8.5, y: 8.5, size: 8, opacity: 1, flow: 1, angle: Math.PI / 6 },
      ]);
      let bitmapAlpha: number[] = [];
      renderDabsToCanvas2D({
        ...fastCtx,
        imageSmoothingEnabled: true,
        drawImage(image) {
          expect(this.imageSmoothingEnabled).toBe(false);
          const mask = (image as unknown as CountingStampCanvas).lastImageData!;
          bitmapAlpha = [mask[3], mask[7]];
        },
      }, bitmapDab, 0, 1, bitmapPreset, '#111111', {
        tipPixels: { width: 2, height: 1, rgba: new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 0]) },
      });
      expect(bitmapAlpha).toEqual([255, 0]);

      const pressurePreset: RasterBrushPresetBodyV1 = {
        ...angledEllipticalSharp,
        dynamics: { size: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] } },
      };
      const pressureStroke = new StrokeInterpolator(pressurePreset, { seed: 3 });
      pressureStroke.pushBatch([
        { x: 200, y: 160, timeStamp: 0, pressure: 0.98, pointerType: 'pen' },
        { x: 700, y: 160, timeStamp: 500, pressure: 1, pointerType: 'pen' },
      ]);
      clearDabStampCache();
      allocatedStamps = 0;
      const pressureOptions = {
        maskMode: 'wash-scratch',
        scale: 2,
      } as const;
      renderDabsToCanvas2D(fastCtx, pressureStroke.dabs(), 0, pressureStroke.count, pressurePreset, '#111111', pressureOptions);
      expect(pressureStroke.count).toBeGreaterThan(500);
      expect(allocatedStamps).toBeLessThan(32);
      allocatedStamps = 0;
      renderDabsToCanvas2D(fastCtx, pressureStroke.dabs(), 0, pressureStroke.count, pressurePreset, '#111111', pressureOptions);
      expect(allocatedStamps).toBe(0);
    } finally {
      clearDabStampCache();
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    }
  });
});
