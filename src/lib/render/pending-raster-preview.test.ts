import { describe, expect, it } from 'bun:test';
import { addLayer, createDocument } from '../model/operations';
import { DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from '../raster-brushes/interpolator';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { FrameComposer, type ComposeBuffer, type ComposeTarget, type FrameScene } from './frame-compose';
import { buildLiveDabIncremental, buildPendingLayerOps, type PendingRasterOp } from './raster-pending-ops';
import type { Canvas2DLike } from './canvas2d';

interface RecordedDraw {
  bufferId: number;
  op: string;
  gco: string;
  alpha: number;
  srcBufferId?: number;
  args?: number[];
}

function makeDab(x: number, y: number, size: number, opacity: number, flow: number): Float32Array {
  const buf = new Float32Array(DAB_STRIDE);
  buf[DAB_X] = x;
  buf[DAB_Y] = y;
  buf[DAB_SIZE] = size;
  buf[DAB_OPACITY] = opacity;
  buf[DAB_FLOW] = flow;
  buf[DAB_HARDNESS] = 1;
  return buf;
}

function makeDabPreset(mode: 'build-up' | 'wash', op: 'normal' | 'erase', opacity = 1, flow = 1): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id: `test-${mode}-${op}`,
    engine: 'dab',
    engineVersion: 1,
    name: `Test ${mode} ${op}`,
    size: { default: 12, min: 1, max: 100 },
    tip: { kind: 'procedural', shape: 'circle', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
    stroke: { spacing: 0.1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
    paint: { mode, op, opacity, flow },
  };
}

function createFakeComposerHarness() {
  const draws: RecordedDraw[] = [];
  const buffers: Array<{ id: number; w: number; h: number; clears: number }> = [];
  let nextId = 1;

  const makeCtx = (bufferId: number): Canvas2DLike & { globalAlpha: number } => {
    const state = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over' as GlobalCompositeOperation,
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      lineCap: 'round' as CanvasLineCap,
      lineJoin: 'round' as CanvasLineJoin,
      imageSmoothingEnabled: true,
    };
    const ctx = {
      get globalAlpha() { return state.globalAlpha; },
      set globalAlpha(v: number) { state.globalAlpha = v; },
      get globalCompositeOperation() { return state.globalCompositeOperation; },
      set globalCompositeOperation(v: GlobalCompositeOperation) { state.globalCompositeOperation = v; },
      get fillStyle() { return state.fillStyle; },
      set fillStyle(v: string) { state.fillStyle = v; },
      get strokeStyle() { return state.strokeStyle; },
      set strokeStyle(v: string) { state.strokeStyle = v; },
      get lineWidth() { return state.lineWidth; },
      set lineWidth(v: number) { state.lineWidth = v; },
      get lineCap() { return state.lineCap; },
      set lineCap(v: CanvasLineCap) { state.lineCap = v; },
      get lineJoin() { return state.lineJoin; },
      set lineJoin(v: CanvasLineJoin) { state.lineJoin = v; },
      get imageSmoothingEnabled() { return state.imageSmoothingEnabled; },
      set imageSmoothingEnabled(v: boolean) { state.imageSmoothingEnabled = v; },
      setTransform() {},
      clearRect(...args: number[]) {
        draws.push({ bufferId, op: 'clearRect', gco: state.globalCompositeOperation, alpha: state.globalAlpha, args });
      },
      fillRect() {},
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      bezierCurveTo() {},
      closePath() {},
      stroke() { draws.push({ bufferId, op: 'stroke', gco: state.globalCompositeOperation, alpha: state.globalAlpha }); },
      fill() { draws.push({ bufferId, op: 'fill', gco: state.globalCompositeOperation, alpha: state.globalAlpha }); },
      drawImage(img: unknown, ...args: number[]) {
        const srcBufferId = typeof img === 'object' && img !== null && '__bufferId' in img
          ? (img as { __bufferId: number }).__bufferId
          : undefined;
        draws.push({ bufferId, op: 'drawImage', gco: state.globalCompositeOperation, alpha: state.globalAlpha, srcBufferId, args });
      },
      clip() {},
      rect() {},
    };
    return ctx as unknown as Canvas2DLike & { globalAlpha: number };
  };

  const factory = (): ComposeBuffer => {
    const id = nextId++;
    const info = { id, w: 0, h: 0, clears: 0 };
    buffers.push(info);
    const ctx = makeCtx(id);
    const image = { __bufferId: id } as unknown as CanvasImageSource;
    return {
      ctx,
      image,
      size(w: number, h: number) {
        info.w = w;
        info.h = h;
      },
      clear() {
        info.clears++;
      },
    };
  };

  const target = makeCtx(0) as ComposeTarget;
  return { factory, target, draws, buffers };
}

function pixelBuffer(): ComposeBuffer {
  const canvas = { width: 0, height: 0, pixels: new Uint8ClampedArray(0) };
  function index(x: number, y: number): number {
    return (y * canvas.width + x) * 4;
  }
  const ctx = {
    canvas,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    setTransform() {},
    clearRect(x: number, y: number, width: number, height: number) {
      for (let row = y; row < y + height; row++) {
        canvas.pixels.fill(0, index(x, row), index(x + width, row));
      }
    },
    getImageData(x: number, y: number, width: number, height: number) {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let row = 0; row < height; row++) {
        data.set(canvas.pixels.subarray(index(x, y + row), index(x + width, y + row)), row * width * 4);
      }
      return { width, height, data };
    },
    putImageData({ width, height, data }: ImageData, x: number, y: number) {
      for (let row = 0; row < height; row++) {
        canvas.pixels.set(data.subarray(row * width * 4, (row + 1) * width * 4), index(x, y + row));
      }
    },
    // This fixture draws onto a transparent base, at integer positions and without scaling.
    drawImage(source: typeof canvas, ...args: number[]) {
      const [sx, sy, width, height, dx, dy] = args.length === 2
        ? [0, 0, source.width, source.height, ...args]
        : args;
      for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
          const from = ((sy + row) * source.width + sx + col) * 4;
          if (source.pixels[from + 3]) {
            canvas.pixels.set(source.pixels.subarray(from, from + 4), index(dx + col, dy + row));
          }
        }
      }
    },
  };
  return {
    ctx: ctx as unknown as Canvas2DLike,
    image: canvas as unknown as CanvasImageSource,
    size(width, height) {
      if (width === canvas.width && height === canvas.height) return;
      canvas.width = width;
      canvas.height = height;
      canvas.pixels = new Uint8ClampedArray(width * height * 4);
    },
    clear() { canvas.pixels.fill(0); },
  };
}

describe('FrameComposer ordered pending raster preview', () => {
  it('can present one plain raster layer directly, including its pending and live paint', () => {
    const { factory, target, draws } = createFakeComposerHarness();
    const composer = new FrameComposer(factory);
    const doc = createDocument();
    const activeLayer = addLayer(doc, 1, false, 'raster');
    const viewport = { scale: 1 / 8, dpr: 1 };
    const scene: FrameScene = { doc, frame: 0, activeLayer, viewport, tools: doc.tools,
      pendingOps: [{ key: 'pending', mode: 'direct', paint: (ctx) => ctx.fill() }],
      live: { id: 4, incremental: { count: 1, paintRange: (ctx) => ctx.stroke() } } };
    const source = composer.directLayerSource(64, 64, scene);
    const liveBuffer = draws.find((draw) => draw.op === 'stroke')!.bufferId;
    expect((source as unknown as { __bufferId: number } | undefined)?.__bufferId).toBe(liveBuffer);
    expect(draws.some((draw) => draw.bufferId === 0)).toBe(false);
    composer.compose(target, 64, 64, scene);
    expect(draws.at(-1)?.srcBufferId).toBe(liveBuffer);
    expect(composer.directLayerSource(64, 64, { ...scene, alpha: 0.5 })).toBeUndefined();
    doc.layers[activeLayer].opacity = 50;
    expect(composer.directLayerSource(64, 64, scene)).toBeUndefined();
  });

  it('keeps the painted live stroke and renders only its tail when it joins the same pending stack', () => {
    const { factory, target, draws } = createFakeComposerHarness();
    const composer = new FrameComposer(factory);
    const doc = createDocument();
    const viewport = { scale: 1 / 8, dpr: 1 };
    const ranges: Array<[number, number]> = [];
    const paintRange = (ctx: Canvas2DLike, from: number, to: number) => {
      ranges.push([from, to]);
      ctx.fill();
    };
    const repaintPrefix = { key: 'first', mode: 'direct' as const, paint: () => prefixCalls++ };
    let prefixCalls = 0;
    let replayCalls = 0;
    const scene: FrameScene = { doc, frame: 0, activeLayer: 0, viewport, tools: doc.tools,
      pendingOps: [repaintPrefix], live: { id: 7, incremental: { count: 3, rebuildVersion: 1, paintRange } } };
    composer.compose(target, 64, 64, scene);
    const liveBuffer = draws.find((draw) => draw.op === 'fill')!.bufferId;
    const finished = {
      key: 'finished', mode: 'direct' as const, paint: () => replayCalls++,
      fromLive: { id: 7, incremental: { count: 4, rebuildVersion: 1, paintRange } },
    };
    const next = { ...scene, live: null, pendingOps: [repaintPrefix, finished] };
    draws.length = 0;
    composer.compose(target, 64, 64, next);
    expect(ranges).toEqual([[0, 3], [3, 4]]);
    expect(prefixCalls).toBe(1);
    expect(replayCalls).toBe(0);
    expect(draws.some((draw) => draw.bufferId === 0 && draw.srcBufferId === liveBuffer)).toBe(true);

    composer.invalidate();
    composer.compose(target, 64, 64, { ...next, viewport: { ...viewport, scale: 0.25 } });
    expect(replayCalls).toBe(1);
  });

  it('keeps the pressure-opacity wash preview and stamps only the dabs received on release', () => {
    const { factory, draws } = createFakeComposerHarness();
    const composer = new FrameComposer(factory);
    const doc = createDocument();
    const activeLayer = addLayer(doc, 1, false, 'raster');
    const viewport = { scale: 1 / 8, dpr: 1 };
    const scene: FrameScene = { doc, frame: 0, activeLayer, viewport, tools: doc.tools };
    const dabs = new Float32Array(DAB_STRIDE * 4);
    for (let i = 0; i < 4; i++) dabs.set(makeDab(12 + 4 * i, 20, 12, 0.4, 0.9), i * DAB_STRIDE);
    const stamp = { __bufferId: -1 } as unknown as CanvasImageSource;
    const brush = {
      preset: {
        ...makeDabPreset('wash', 'normal', 0.4, 0.9),
        dynamics: { opacity: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }] } },
      } satisfies RasterBrushPresetBodyV1,
      color: '#ff0000',
      dabs,
      resolveStamp: () => stamp,
    };
    const id = 7;
    const preview = composer.directLayerSource(64, 64, {
      ...scene,
      live: { id, incremental: buildLiveDabIncremental({ ...brush, count: 3 }, viewport) },
    });
    expect(preview).toBeDefined();
    expect(draws.filter((draw) => draw.srcBufferId === -1)).toHaveLength(3);

    draws.length = 0;
    const pendingOps = buildPendingLayerOps([{
      ...brush, kind: 'dab', id: 10, count: 4, livePreview: { id, rebuildVersion: 0 },
    }], viewport);
    expect(composer.directLayerSource(64, 64, { ...scene, pendingOps })).toBe(preview);
    expect(draws.filter((draw) => draw.srcBufferId === -1)).toHaveLength(1);
  });

  it('matches full replay at the hard edge of a wash stroke at one-third sheet scale', () => {
    const composer = new FrameComposer(pixelBuffer);
    const freshComposer = new FrameComposer(pixelBuffer);
    const doc = createDocument();
    const activeLayer = addLayer(doc, 1, false, 'raster');
    const viewport = { scale: 1 / (3 * 8), dpr: 1 };
    const scene: FrameScene = { doc, frame: 0, activeLayer, viewport, tools: doc.tools };
    const base = makeDabPreset('wash', 'normal');
    const preset: RasterBrushPresetBodyV1 = {
      ...base,
      tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
      dynamics: { opacity: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }] } },
    };
    const dabs = new Float32Array(2 * DAB_STRIDE);
    dabs.set(makeDab(26.5, 50, 32, 0.8, 1));
    dabs.set(makeDab(23.5, 47, 32, 0.3, 1), DAB_STRIDE);
    const brush = { preset, dabs, color: '#123456' };
    composer.directLayerSource(32, 32, {
      ...scene,
      live: { id: 7, incremental: buildLiveDabIncremental({ ...brush, count: 1 }, viewport) },
    });
    const pendingOps = buildPendingLayerOps([{
      ...brush, kind: 'dab', id: 10, count: 2, livePreview: { id: 7, rebuildVersion: 0 },
    }], viewport);
    const completed = { ...scene, pendingOps };
    const pixels = (source: CanvasImageSource | undefined) => (source as unknown as { pixels: Uint8ClampedArray }).pixels;
    const replay = pixels(freshComposer.directLayerSource(32, 32, completed));
    expect(replay[(11 * 32 + 3) * 4 + 3]).toBe(204);
    expect(pixels(composer.directLayerSource(32, 32, completed))).toEqual(replay);
  });

  it('applies paint -> erase -> paint in order using positive erase mask -> destination-out before layer opacity/blend', () => {
    const { factory, target, draws, buffers } = createFakeComposerHarness();
    const composer = new FrameComposer(factory);
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    doc.layers[0].opacity = 50;
    doc.layers[0].blend = 'multiply';

    const fakeStamp = { __stamp: true } as unknown as CanvasImageSource;
    const paintA: PendingRasterOp = {
      kind: 'dab',
      id: 1,
      preset: makeDabPreset('build-up', 'normal', 1, 0.8),
      color: '#ff0000',
      dabs: makeDab(10, 10, 12, 1, 0.8),
      count: 1,
      resolveStamp: () => fakeStamp,
    };
    const eraseB: PendingRasterOp = {
      kind: 'dab',
      id: 2,
      preset: makeDabPreset('build-up', 'erase', 1, 0.6),
      color: '#000000',
      dabs: makeDab(10, 10, 10, 1, 0.6),
      count: 1,
      resolveStamp: () => fakeStamp,
    };
    const paintC: PendingRasterOp = {
      kind: 'dab',
      id: 3,
      preset: makeDabPreset('wash', 'normal', 0.4, 0.9),
      color: '#0000ff',
      dabs: makeDab(14, 14, 12, 0.4, 0.9),
      count: 1,
      resolveStamp: () => fakeStamp,
    };

    const viewport = { scale: 1 / 8, dpr: 1 };
    const scene: FrameScene = {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      pendingOps: buildPendingLayerOps([paintA, eraseB, paintC], viewport),
    };

    composer.compose(target, 64, 64, scene);

    // Inspect operations targeting the single shared #pendingSettled buffer:
    // 1. Copy active base onto #pendingSettled (source-over)
    // 2. Paint A directly onto #pendingSettled (source-over, alpha 0.8)
    // 3. Erase B accumulated as positive alpha mask (source-over) in #liveMask, then applied to #pendingSettled via destination-out
    // 4. Paint C (wash) accumulated in #washScratch (source-over, alpha 0.9), then applied to #pendingSettled via source-over with alpha 0.4
    // 5. Final blit onto target uses layer blend 'multiply' and opacity 0.5!
    const dstOutOps = draws.filter((d) => d.gco === 'destination-out');
    expect(dstOutOps).toHaveLength(1);
    const pendingBufId = dstOutOps[0].bufferId;
    const maskBufId = dstOutOps[0].srcBufferId!;
    expect(maskBufId).toBeDefined();
    expect(maskBufId).not.toBe(pendingBufId);

    // Mask buffer received eraseB as positive source-over mask, NOT destination-out
    const maskDraws = draws.filter((d) => d.bufferId === maskBufId);
    expect(maskDraws.length).toBeGreaterThanOrEqual(1);
    expect(maskDraws.every((d) => d.gco === 'source-over')).toBe(true);

    // Exact chronological order on #pendingSettled: base -> A (source-over) -> B (destination-out) -> C (source-over, alpha 0.4)
    const settledDraws = draws.filter((d) => d.bufferId === pendingBufId);
    expect(settledDraws.map((d) => d.gco)).toEqual(['source-over', 'source-over', 'destination-out', 'source-over']);
    expect(settledDraws[1].alpha).toBeCloseTo(0.8, 5);
    expect(settledDraws[3].alpha).toBeCloseTo(0.4, 5);

    // Final blit onto target applies active layer's blend mode & opacity
    const targetBlits = draws.filter((d) => d.bufferId === 0);
    expect(targetBlits.some((d) => d.gco === 'multiply' && Math.abs(d.alpha - 0.5) < 1e-5)).toBe(true);

    // Buffer reuse: adding 10 more pending ops creates NO additional buffers
    const bufferCountBefore = buffers.length;
    const manyOps: PendingRasterOp[] = Array.from({ length: 10 }, (_, idx) => ({
      ...paintA,
      id: 100 + idx,
    }));
    composer.compose(target, 64, 64, { ...scene, pendingOps: buildPendingLayerOps(manyOps, viewport) });
    expect(buffers.length).toBe(bufferCountBefore);

    // Releasing buffers to 0x0 once queue empties
    composer.compose(target, 64, 64, { ...scene, pendingOps: [] });
    const pendingInfo = buffers.find((b) => b.id === pendingBufId)!;
    const maskInfo = buffers.find((b) => b.id === maskBufId)!;
    expect(pendingInfo.w).toBe(0);
    expect(pendingInfo.h).toBe(0);
    expect(maskInfo.w).toBe(0);
    expect(maskInfo.h).toBe(0);
  });

  it('holds back stale fill preview when preceded by pending ops or marked invalid', () => {
    const { factory, target, draws } = createFakeComposerHarness();
    const composer = new FrameComposer(factory);
    const doc = createDocument();
    doc.layers[0].kind = 'raster';

    const fakeStamp = { __stamp: true } as unknown as CanvasImageSource;
    const fakeFillImg = { __bufferId: 999 } as unknown as CanvasImageSource;

    const paintA: PendingRasterOp = {
      kind: 'dab',
      id: 1,
      preset: makeDabPreset('build-up', 'normal', 1, 1),
      color: '#ff0000',
      dabs: makeDab(8, 8, 8, 1, 1),
      count: 1,
      resolveStamp: () => fakeStamp,
    };
    const fillB: PendingRasterOp = {
      kind: 'fill',
      id: 2,
      preview: fakeFillImg,
      width: 64,
      height: 64,
      valid: true,
    };

    const viewport = { scale: 1 / 8, dpr: 1 };
    // Case 1: paintA precedes fillB -> fillB preview MUST be held back
    composer.compose(target, 64, 64, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      pendingOps: buildPendingLayerOps([paintA, fillB], viewport),
    });
    expect(draws.some((d) => d.srcBufferId === 999)).toBe(false);

    // Case 2: fillB is first but invalid (stale cel or reference stack) -> still held back
    draws.length = 0;
    composer.compose(target, 64, 64, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      pendingOps: buildPendingLayerOps([{ ...fillB, valid: false }], viewport),
    });
    expect(draws.some((d) => d.srcBufferId === 999)).toBe(false);

    // Case 3: fillB is first AND valid -> fillB preview IS rendered
    draws.length = 0;
    composer.compose(target, 64, 64, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      pendingOps: buildPendingLayerOps([fillB], viewport),
    });
    expect(draws.some((d) => d.srcBufferId === 999)).toBe(true);
  });

  it('uses dirty-rect compositing for incremental masked (wash) live strokes without full-frame reseed', () => {
    const { factory, target, draws, buffers } = createFakeComposerHarness();
    const composer = new FrameComposer(factory);
    const doc = createDocument();
    doc.layers[0].kind = 'raster';

    const fakeStamp = { __stamp: true } as unknown as CanvasImageSource;
    const preset = makeDabPreset('wash', 'normal', 0.45, 0.8);
    const dabs = new Float32Array(DAB_STRIDE * 2);
    // Dab 0 near (100, 100)
    dabs.set(makeDab(100, 100, 20, 0.45, 0.8), 0);
    // Dab 1 near (800, 600)
    dabs.set(makeDab(800, 600, 20, 0.45, 0.8), DAB_STRIDE);

    const viewport = { scale: 1 / 8, dpr: 1 };
    // Frame 1: initial dab 0 -> seeds full buffer once
    composer.compose(target, 1920, 1920, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 7,
        incremental: buildLiveDabIncremental({
          preset,
          color: '#1b263b',
          dabs,
          count: 1,
          resolveStamp: () => fakeStamp,
        }, viewport),
      },
    });

    // Identify the #live buffer (the one blitted onto target)
    const liveBufId = draws.find((d) => d.bufferId === 0 && d.op === 'drawImage')?.srcBufferId;
    expect(liveBufId).toBeDefined();
    const liveBufInfo = buffers.find((b) => b.id === liveBufId)!;
    const clearsAfterFrame1 = liveBufInfo.clears;

    // Frame 2: dab 1 added -> MUST update only dirty rect around (800, 600), no full clear()
    draws.length = 0;
    composer.compose(target, 1920, 1920, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 7,
        incremental: buildLiveDabIncremental({
          preset,
          color: '#1b263b',
          dabs,
          count: 2,
          resolveStamp: () => fakeStamp,
        }, viewport),
      },
    });

    expect(liveBufInfo.clears).toBe(clearsAfterFrame1);
    const liveDraws = draws.filter((d) => d.bufferId === liveBufId);
    const clearRects = liveDraws.filter((d) => d.op === 'clearRect');
    const croppedBlits = liveDraws.filter((d) => d.op === 'drawImage' && d.args?.length === 8);
    expect(clearRects).toHaveLength(1);
    expect(croppedBlits).toHaveLength(2);
    // Dirty rect should be localized near (800, 600), much smaller than 1920x1920
    const [rx, ry, rw, rh] = clearRects[0].args!;
    expect(rx).toBeGreaterThan(750);
    expect(ry).toBeGreaterThan(550);
    expect(rw).toBeLessThan(80);
    expect(rh).toBeLessThan(80);

    // Frame 3: same count -> 0 work on #live
    draws.length = 0;
    composer.compose(target, 1920, 1920, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 7,
        incremental: buildLiveDabIncremental({
          preset,
          color: '#1b263b',
          dabs,
          count: 2,
          resolveStamp: () => fakeStamp,
        }, viewport),
      },
    });
    expect(draws.filter((d) => d.bufferId === liveBufId)).toHaveLength(0);
  });

  it('invalidates #pendingSettled cache when a fill transitions from queued preview to committed replacement (F14)', () => {
    const { factory, target, draws } = createFakeComposerHarness();
    const composer = new FrameComposer(factory);
    const doc = createDocument();
    doc.layers[0].kind = 'raster';

    const previewCanvas = { __bufferId: 777 } as unknown as CanvasImageSource;
    const acceptedCanvas = { __bufferId: 888 } as unknown as CanvasImageSource;
    const viewport = { scale: 1 / 8, dpr: 1 };

    // Frame 1: queued fill preview (id: 5, committed: false, revision: 1)
    composer.compose(target, 64, 64, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      pendingOps: buildPendingLayerOps([{
        kind: 'fill',
        id: 5,
        preview: previewCanvas,
        width: 64,
        height: 64,
        valid: true,
        committed: false,
        revision: 1,
      }], viewport),
    });
    expect(draws.some((d) => d.srcBufferId === 777)).toBe(true);

    // Frame 2: same fill id 5 commits with updated final tolerance pixels while bitmap decode is delayed
    draws.length = 0;
    composer.compose(target, 64, 64, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      pendingOps: buildPendingLayerOps([{
        kind: 'fill',
        id: 5,
        preview: acceptedCanvas,
        width: 64,
        height: 64,
        valid: true,
        committed: true,
        revision: 2,
      }], viewport),
    });
    // MUST redraw #pendingSettled with acceptedCanvas (888), NOT reuse cached 777!
    expect(draws.some((d) => d.srcBufferId === 888)).toBe(true);
  });

  it('uses alpha=1 on wash scratch compositing when dynamics.opacity is present (ALPHA_DARKEN)', () => {
    const baseWash = makeDabPreset('wash', 'normal', 0.45, 0.8);
    const dynWash: RasterBrushPresetBodyV1 = {
      ...baseWash,
      dynamics: {
        opacity: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
      },
    };
    const dabs = makeDab(50, 50, 16, 0.45, 0.8);

    const flatOps = buildPendingLayerOps([
      { kind: 'dab', id: 1, preset: baseWash, color: '#000000', dabs, count: 1 },
    ], { scale: 1, dpr: 1 });
    expect(flatOps[0]?.alpha).toBeCloseTo(0.45, 5);

    const dynOps = buildPendingLayerOps([
      { kind: 'dab', id: 2, preset: dynWash, color: '#000000', dabs, count: 1 },
    ], { scale: 1, dpr: 1 });
    expect(dynOps[0]?.alpha).toBe(1);

    const dynInc = buildLiveDabIncremental({
      preset: dynWash,
      color: '#000000',
      dabs,
      count: 1,
    }, { scale: 1, dpr: 1 });
    expect(dynInc.alpha).toBe(1);
  });

  it('retains stable rebuildVersion and passes secondaryCount on masked strokes while recomposing mask-only deltas (F3 + F14)', () => {
    const maskedPreset: RasterBrushPresetBodyV1 = {
      ...makeDabPreset('wash', 'normal', 0.4, 1),
      maskingBrush: {
        compositeOp: 'darken',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makeDabPreset('build-up', 'normal', 0.75, 1),
      },
    };
    const primaryDabs = makeDab(50, 50, 16, 1, 1);
    const inc1 = buildLiveDabIncremental({
      preset: maskedPreset,
      color: '#000000',
      dabs: primaryDabs,
      count: 1,
      maskingDabs: primaryDabs,
      maskingCount: 1,
    }, { scale: 1, dpr: 1 });
    expect(inc1.masked).toBe(true);
    expect(inc1.secondaryCount).toBe(1);
    expect(inc1.alpha).toBe(1);

    const inc2MaskGrew = buildLiveDabIncremental({
      preset: maskedPreset,
      color: '#000000',
      dabs: primaryDabs,
      count: 1,
      maskingDabs: primaryDabs,
      maskingCount: 2,
    }, { scale: 1, dpr: 1 });
    expect(inc2MaskGrew.rebuildVersion).toBe(inc1.rebuildVersion);
    expect(inc2MaskGrew.secondaryCount).toBe(2);

    const inc3PrimaryGrew = buildLiveDabIncremental({
      preset: maskedPreset,
      color: '#000000',
      dabs: primaryDabs,
      count: 2,
      maskingDabs: primaryDabs,
      maskingCount: 2,
    }, { scale: 1, dpr: 1 });
    expect(inc3PrimaryGrew.rebuildVersion).toBe(inc2MaskGrew.rebuildVersion);

    // FrameComposer drives paintRange & dirtyRect on mask-only growth without resetting #liveMask
    const { factory, target, buffers } = createFakeComposerHarness();
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    const viewport = { scale: 1, dpr: 1 };
    const composer = new FrameComposer(factory);
    const rangeCalls: Array<[number, number, number | undefined, number | undefined]> = [];

    composer.compose(target, 100, 100, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 8,
        incremental: {
          count: 1,
          secondaryCount: 1,
          masked: true,
          rebuildVersion: 0,
          dirtyRect: (f, t, sf, st) => {
            rangeCalls.push([f, t, sf, st]);
            return { x: 40, y: 40, width: 20, height: 20 };
          },
          paintRange: (_ctx, f, t, sf, st) => {
            rangeCalls.push([f, t, sf, st]);
          },
        },
      },
    });
    const clearsAfterFrame1 = buffers.reduce((s, b) => s + b.clears, 0);
    rangeCalls.length = 0;

    composer.compose(target, 100, 100, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 8,
        incremental: {
          count: 1,
          secondaryCount: 2,
          masked: true,
          rebuildVersion: 0,
          dirtyRect: (f, t, sf, st) => {
            rangeCalls.push([f, t, sf, st]);
            return { x: 40, y: 40, width: 20, height: 20 };
          },
          paintRange: (_ctx, f, t, sf, st) => {
            rangeCalls.push([f, t, sf, st]);
          },
        },
      },
    });
    expect(buffers.reduce((s, b) => s + b.clears, 0)).toBe(clearsAfterFrame1);
    expect(rangeCalls).toEqual([
      [1, 1, 1, 2],
      [1, 1, 1, 2],
    ]);
  });

  it('resets and bumps rebuildVersion on wash + copy incremental growth so earlier dabs are not overwritten (F11)', () => {
    const washCopyPreset: RasterBrushPresetBodyV1 = {
      ...makeDabPreset('wash', 'normal', 0.5, 1),
      paint: { mode: 'wash', op: 'normal', opacity: 0.5, flow: 1, blendOp: 'copy' },
    };
    const dabs = makeDab(50, 50, 16, 1, 1);
    const inc1 = buildLiveDabIncremental({ preset: washCopyPreset, color: '#000000', dabs, count: 1 }, { scale: 1, dpr: 1 });
    const inc2 = buildLiveDabIncremental({ preset: washCopyPreset, color: '#000000', dabs, count: 2 }, { scale: 1, dpr: 1 });
    expect(inc1.masked).toBe(false);
    expect(inc2.rebuildVersion).not.toBe(inc1.rebuildVersion);
  });

  it('disposes retained masked live scratch state when live stroke ends or FrameComposer disposes (F16)', () => {
    const maskedPreset: RasterBrushPresetBodyV1 = {
      ...makeDabPreset('wash', 'normal', 0.5, 1),
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makeDabPreset('build-up', 'normal', 0.5, 1),
      },
    };
    const dabs = makeDab(50, 50, 16, 1, 1);
    const built = buildLiveDabIncremental({
      preset: maskedPreset,
      color: '#000000',
      dabs,
      count: 1,
      maskingDabs: dabs,
      maskingCount: 1,
    }, { scale: 1, dpr: 1 });
    expect(typeof built.dispose).toBe('function');

    const { factory, target } = createFakeComposerHarness();
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    const viewport = { scale: 1, dpr: 1 };
    const composer = new FrameComposer(factory);
    let disposedCount = 0;

    composer.compose(target, 100, 100, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 10,
        incremental: {
          count: 1,
          secondaryCount: 1,
          masked: true,
          rebuildVersion: 0,
          paintRange() {},
          dispose() {
            disposedCount += 1;
          },
        },
      },
    });
    // Still active across append
    composer.compose(target, 100, 100, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 10,
        incremental: {
          count: 2,
          secondaryCount: 2,
          masked: true,
          rebuildVersion: 0,
          paintRange() {},
          dispose() {
            disposedCount += 1;
          },
        },
      },
    });
    expect(disposedCount).toBe(0);

    // Ending live stroke releases retained masked buffers
    composer.compose(target, 100, 100, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
    });
    expect(disposedCount).toBe(1);

    // Re-acquiring then calling composer.dispose() releases again
    composer.compose(target, 100, 100, {
      doc,
      frame: 0,
      activeLayer: 0,
      viewport,
      tools: doc.tools,
      live: {
        id: 11,
        incremental: {
          count: 1,
          secondaryCount: 1,
          masked: true,
          rebuildVersion: 0,
          paintRange() {},
          dispose() {
            disposedCount += 1;
          },
        },
      },
    });
    composer.dispose();
    expect(disposedCount).toBe(2);
  });
});
