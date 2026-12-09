import { afterEach, describe, expect, it } from 'bun:test';
import decodeWebp from '@jsquash/webp/decode';
import encodeWebp from '@jsquash/webp/encode';
import { FIXED_POINT_SCALE } from '../format/constants';
import { BUILTIN_DAB_PRESETS } from '../raster-brushes/builtins';
import { encodeLosslessWebp } from '../raster-brushes/import/webp-codec';
import { createDocument } from '../model/operations';
import {
  admitsBucketSheet,
  admitsWorkRect,
  isLowTierMemory,
  LOW_TIER_TILE_HISTORY_BYTES,
  LOW_TIER_WORK_RECT_MAX_BYTES,
  rasterMemoryBudgets,
  STANDARD_TILE_HISTORY_BYTES,
} from '../raster-brushes/memory-tier';
import { DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from '../raster-brushes/interpolator';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { encodeRasterPixels, resetRasterEncoder } from './raster-encode';
import {
  paintRasterDabs,
  paintRasterPixels,
  paintRasterStroke,
  RasterMemoryLimitError,
  readRasterFillBuffers,
} from './raster-paint';

const origWorker = globalThis.Worker;

afterEach(() => {
  resetRasterEncoder();
  globalThis.Worker = origWorker;
});

function fakeImageData(w: number, h: number): ImageData {
  return {
    data: new Uint8ClampedArray(w * h * 4).fill(128),
    width: w,
    height: h,
    colorSpace: 'srgb',
  } as unknown as ImageData;
}

it('preserves the original RGBA samples through a lossless dab commit', async () => {
  const width = 64, height = 32;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set([39, 71, 110, 137], i);
  const hiddenPixel = (16 * width + 51) * 4;
  pixels.set([231, 17, 181, 0], hiddenPixel);
  const source = new Blob([await encodeWebp({ width, height, data: pixels } as ImageData, { lossless: 1, exact: 1 })]);
  const cel = { x: 0, y: 0, width, height, hash: 'a'.repeat(64) };
  const preset = BUILTIN_DAB_PRESETS.find((brush) => brush.id === 'dab-soft-round')!;
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = dabs[DAB_Y] = 10;
  dabs[DAB_SIZE] = 8;
  dabs[DAB_OPACITY] = dabs[DAB_FLOW] = dabs[DAB_HARDNESS] = 1;
  const result = await paintRasterDabs(
    { width: width * FIXED_POINT_SCALE, height: height * FIXED_POINT_SCALE }, cel,
    { preset, dabs, count: 1, color: '#d000ee' }, 2, async () => source,
  );
  if (!result.changed || !result.blob) throw new Error('Expected a changed cel');
  const decoded = await decodeWebp(await result.blob.arrayBuffer());
  expect([...decoded.data.subarray(hiddenPixel, hiddenPixel + 8)]).toEqual([231, 17, 181, 0, 39, 71, 110, 137]);
});

it.each([
  ['round filter', false, false, (brush: RasterBrushPresetBodyV1) => brush.paint.op === 'blur'],
  ['selected brush', true, false, (brush: RasterBrushPresetBodyV1) => brush.id === 'dab-soft-round'],
  ['compound brush', true, true, (brush: RasterBrushPresetBodyV1) => brush.id === 'dab-soft-round'],
] as const)('saves local blur with the %s and preserves off-stroke color', async (_kind, smudge, masked, matches) => {
  const width = 48;
  const height = 24;
  const original = new Uint8ClampedArray(width * height * 4);
  const remote = [237, 21, 183, 37];
  const transparentInHalo = [231, 17, 181, 0];
  original.set([11, 23, 71, 255], (2 * width + 2) * 4);
  original.set(transparentInHalo, (4 * width + 4) * 4);
  original.set(remote, (10 * width + 46) * 4);
  original.set([248, 69, 31, 255], (10 * width + 10) * 4);
  const bytes = await encodeWebp({ width, height, data: original } as ImageData, { lossless: 1, exact: 1 });
  const asset = new Blob([new Uint8Array(bytes)], { type: 'image/webp' });
  const previous = { x: 0, y: 0, width, height, hash: 'a'.repeat(64) };
  const base = BUILTIN_DAB_PRESETS.find(matches)!;
  const squareMask: RasterBrushPresetBodyV1 = {
    ...base,
    tip: { kind: 'procedural', shape: 'square', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false },
  };
  const preset: RasterBrushPresetBodyV1 = masked
    ? { ...base, maskingBrush: { preset: squareMask, compositeOp: 'multiply', useMasterSize: false, masterSizeCoeff: 1 } }
    : base;
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = 10;
  dabs[DAB_Y] = 10;
  dabs[DAB_SIZE] = 12;
  dabs[DAB_OPACITY] = 1;
  dabs[DAB_FLOW] = 1;
  dabs[DAB_HARDNESS] = 1;
  const maskingDabs = masked ? dabs.slice() : undefined;
  if (maskingDabs) maskingDabs[DAB_SIZE] = 2;
  const result = await paintRasterDabs(
    { width: width * FIXED_POINT_SCALE, height: height * FIXED_POINT_SCALE },
    previous, { preset, dabs, count: 1, color: '#0000ff', smudge, maskingDabs, maskingCount: masked ? 1 : 0 },
    undefined, async () => asset,
  );
  if (!result.changed || !result.blob || !result.cel) throw new Error('Expected a changed cel');
  const decoded = await decodeWebp(await result.blob.arrayBuffer());
  const { cel } = result;
  const pixel = (x: number, y: number) => {
    const offset = ((y - cel.y) * decoded.width + x - cel.x) * 4;
    return [...decoded.data.subarray(offset, offset + 4)];
  };
  expect(pixel(10, 10)).toEqual([248, 69, 31, 28]);
  expect(pixel(11, 10)).toEqual(masked ? [0, 0, 0, 0] : [248, 69, 31, 28]);
  expect(pixel(4, 4)).toEqual(transparentInHalo);
  expect(pixel(46, 10)).toEqual(remote);
});

it.each([
  ['textured wash', 'dab-wash-marker'],
  ['build-up', 'dab-soft-round'],
  ['erase', 'dab-soft-eraser'],
] as const)('saves a %s stroke without changing pixels outside the stroke', async (kind, id) => {
  const width = 48;
  const height = 24;
  const original = new Uint8ClampedArray(width * height * 4);
  const remote = [237, 21, 183, 37];
  original.set(remote, (20 * width + 46) * 4);
  original.set([10, 34, 200, 255], (10 * width + 10) * 4);
  original.set([10, 34, 200, 255], (2 * width + 2) * 4);
  const encoded = await encodeLosslessWebp(width, height, original);
  const asset = new Blob([new Uint8Array(encoded)], { type: 'image/webp' });
  const previous = { x: 0, y: 0, width, height, hash: 'a'.repeat(64) };
  const base = BUILTIN_DAB_PRESETS.find((brush) => brush.id === id)!;
  const preset: RasterBrushPresetBodyV1 = kind === 'textured wash' ? {
    ...base,
    texture: { assetHash: 'b'.repeat(64), mode: 'multiply', strength: 0.6, scale: 1, brightness: 0,
      contrast: 1, neutralPoint: 0.5, invert: false, cutoffPolicy: 0, cutoffLeft: 0, cutoffRight: 255,
      offsetX: 0, offsetY: 0, randomOffsetX: false, randomOffsetY: false },
  } : base;
  const texturePixels = { width: 1, height: 1, rgba: new Uint8ClampedArray([128, 128, 128, 255]) };
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = dabs[DAB_Y] = 10;
  dabs[DAB_SIZE] = 8;
  dabs[DAB_OPACITY] = dabs[DAB_FLOW] = dabs[DAB_HARDNESS] = 1;
  const result = await paintRasterDabs({ width: width * FIXED_POINT_SCALE, height: height * FIXED_POINT_SCALE },
    previous, { preset, dabs, count: 1, color: '#d000ee', texturePixels }, 2, async () => asset);
  if (!result.changed || !result.blob || !result.cel) throw new Error('Expected a changed cel');
  const { x, y } = result.cel;
  const decoded = await decodeWebp(await result.blob.arrayBuffer());
  const pixel = (px: number, py: number) => {
    const offset = ((py - y) * decoded.width + px - x) * 4;
    return [...decoded.data.subarray(offset, offset + 4)];
  };
  expect(pixel(46, 20)).toEqual(remote);
  expect(pixel(35, 15)[3]).toBe(0);
  expect(pixel(10, 10)).not.toEqual([10, 34, 200, 255]);
});

it('keeps the pigment at the antialiased edge of a saved RGBA brush tip', async () => {
  const base = BUILTIN_DAB_PRESETS.find((brush) => brush.id === 'dab-soft-round')!;
  const preset: RasterBrushPresetBodyV1 = {
    ...base,
    tip: { kind: 'bitmap', assetHash: 'a'.repeat(64), colorMode: 'rgba', aspect: 2,
      angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
  };
  const tipPixels = { width: 2, height: 1, rgba: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 0, 0]) };
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = dabs[DAB_Y] = 10.5;
  dabs[DAB_SIZE] = 8;
  dabs[DAB_OPACITY] = dabs[DAB_FLOW] = dabs[DAB_HARDNESS] = 1;
  const size = 32 * FIXED_POINT_SCALE;
  const result = await paintRasterDabs({ width: size, height: size }, undefined,
    { dabs, count: 1, color: '#000000', preset, tipPixels });
  if (!result.changed || !result.blob || !result.cel) throw new Error('Expected a changed cel');
  const { x, y } = result.cel;
  const { data, width } = await decodeWebp(await result.blob.arrayBuffer());
  const middle = ((10 - y) * width + 10 - x) * 4;
  expect([...data.subarray(middle, middle + 4)]).toEqual([255, 0, 0, 128]);
});

it('uses geometric brush coverage without saving the Canvas readback color', async () => {
  const width = 48;
  const height = 24;
  const original = new Uint8ClampedArray(width * height * 4);
  original.set([10, 34, 200, 255], (2 * width + 2) * 4);
  original.set([237, 21, 183, 37], (20 * width + 46) * 4);
  const encoded = await encodeLosslessWebp(width, height, original);
  const previous = { x: 0, y: 0, width, height, hash: 'a'.repeat(64) };
  class CoverageCanvas {
    constructor(readonly width: number, readonly height: number) {}
    getContext() {
      return {
        setTransform() {}, beginPath() {}, arc() {}, fill() {},
        getImageData(_x: number, _y: number, w: number, h: number) {
          const data = new Uint8ClampedArray(w * h * 4);
          data.set([199, 12, 131, 255], (7 * w + 7) * 4);
          return { data };
        },
      };
    }
  }
  const originalCanvas = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = CoverageCanvas as unknown as typeof OffscreenCanvas;
  try {
    const result = await paintRasterStroke({ width: width * FIXED_POINT_SCALE, height: height * FIXED_POINT_SCALE }, previous,
      { tool: { kind: 'pencil', geometry: 'smooth', width: 4 * FIXED_POINT_SCALE, color: '#004488' },
        points: [10 * FIXED_POINT_SCALE, 10 * FIXED_POINT_SCALE] }, 2,
      async () => new Blob([new Uint8Array(encoded)], { type: 'image/webp' }));
    if (!result.changed || !result.blob || !result.cel) throw new Error('Expected a changed cel');
    const { x, y } = result.cel;
    const { data, width: outputWidth } = await decodeWebp(await result.blob.arrayBuffer());
    const pixel = (px: number, py: number) => {
      const offset = ((py - y) * outputWidth + px - x) * 4;
      return [...data.subarray(offset, offset + 4)];
    };
    expect(pixel(10, 10)).toEqual([0, 68, 136, 255]);
    expect(pixel(46, 20)).toEqual([237, 21, 183, 37]);
    expect(pixel(31, 10)[3]).toBe(0);
  } finally {
    globalThis.OffscreenCanvas = originalCanvas;
  }
});

it('reads the stored fill target directly so fill cannot save unrelated Canvas pixels', async () => {
  const doc = createDocument({ width: 32 * FIXED_POINT_SCALE, height: 24 * FIXED_POINT_SCALE });
  doc.layers[0].kind = 'raster';
  doc.layers[0].frames[0] = { strokes: [], raster: { x: 4, y: 6, width: 2, height: 1, hash: 'a'.repeat(64) } };
  const original = new Uint8ClampedArray([237, 21, 183, 37, 10, 44, 200, 255]);
  const encoded = await encodeLosslessWebp(2, 1, original);
  const result = await readRasterFillBuffers(doc, 0, 0, false, {
    readTargetAsset: async () => new Blob([new Uint8Array(encoded)], { type: 'image/webp' }),
    createSurface() { throw new Error('Filling the active raster does not need a Canvas surface'); },
  });
  if (!result) throw new Error('Expected a raster target');
  const offset = (6 * result.width + 4) * 4;
  expect([...result.target.subarray(offset, offset + 8)]).toEqual([...original]);
  expect(result.source).toBe(result.target);
});

it('preserves the full-sheet fill pixels so the queue can still present them after encoding', async () => {
  class EncodingWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    postMessage(msg: { id: number; buffer: ArrayBuffer }, transfer: Transferable[]) {
      const { id } = structuredClone(msg, { transfer });
      queueMicrotask(() => this.onmessage?.({ data: { id, bytes: new Uint8Array([172]) } } as MessageEvent));
    }
    terminate() {}
  }
  globalThis.Worker = EncodingWorker as unknown as typeof Worker;
  const pixels = new Uint8ClampedArray(16).fill(128);
  const result = await paintRasterPixels(pixels, 2, 2, undefined);
  if (!result.changed) throw new Error('Expected a changed cel');
  expect(result.cel?.width).toBe(2);
  expect([...pixels]).toEqual(Array(16).fill(128));
});

it('saves the cropped brush result from one worker request while keeping the live dabs readable', async () => {
  const rgba = new Uint8ClampedArray([0, 0, 255, 255]);
  const bytes = new Uint8Array(await encodeLosslessWebp(1, 1, rgba));
  const sent: { kind: string; job: { stroke: { dabs: Float32Array } }; transfer?: Transferable[] }[] = [];
  class MockWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    postMessage(msg: { id: number; kind: string; job: { stroke: { dabs: Float32Array } } }, transfer?: Transferable[]) {
      sent.push({ ...msg, transfer });
      queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, dabResult: {
        kind: 'cel', bounds: { x: 10, y: 10, width: 1, height: 1 }, bytes,
      } } } as MessageEvent));
    }
    terminate() {}
  }
  globalThis.Worker = MockWorker as unknown as typeof Worker;
  const builtin = BUILTIN_DAB_PRESETS.find((brush) => brush.paint.op === 'blur')!;
  const preset = { ...builtin, paint: { ...builtin.paint, blurColor: 1 } };
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = dabs[DAB_Y] = 10;
  dabs[DAB_SIZE] = 12;
  dabs[DAB_OPACITY] = dabs[DAB_FLOW] = dabs[DAB_HARDNESS] = 1;
  const doc = { width: 48 * FIXED_POINT_SCALE, height: 24 * FIXED_POINT_SCALE };

  const result = await paintRasterDabs(doc, undefined, { preset, dabs, count: 1, color: '#0000ff' });

  expect(sent).toHaveLength(1);
  expect(sent[0].job.stroke.dabs).toBe(dabs);
  expect(sent[0].transfer).toBeUndefined();
  if (!result.changed || !result.blob || !result.cel) throw new Error('Expected a changed cel');
  expect(result.cel).toMatchObject({ x: 10, y: 10, width: 1, height: 1 });
  expect((await decodeWebp(await result.blob.arrayBuffer())).data).toEqual(rgba);
});

it('commits the first blur stroke when the raster worker fails to start asynchronously', async () => {
  class StartupFailingWorker {
    onerror: ((event: Event) => void) | null = null;
    postMessage() { queueMicrotask(() => this.onerror?.(new Event('error'))); }
    terminate() {}
  }
  globalThis.Worker = StartupFailingWorker as unknown as typeof Worker;
  const builtin = BUILTIN_DAB_PRESETS.find((brush) => brush.paint.op === 'blur')!;
  const preset = { ...builtin, paint: { ...builtin.paint, blurColor: 1 } };
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = dabs[DAB_Y] = 10;
  dabs[DAB_SIZE] = 8;
  dabs[DAB_OPACITY] = dabs[DAB_FLOW] = dabs[DAB_HARDNESS] = 1;
  const doc = { width: 32 * FIXED_POINT_SCALE, height: 32 * FIXED_POINT_SCALE };
  const result = await paintRasterDabs(doc, undefined, { preset, dabs, count: 1, color: '#0000ff' });
  if (!result.changed) throw new Error('Expected the stroke to be committed');
  expect(result.blob?.size).toBeGreaterThan(0);
});

it('skips a pressure-gated blur dab on blank space before admitting raster memory', async () => {
  const builtin = BUILTIN_DAB_PRESETS.find((brush) => brush.paint.op === 'blur')!;
  const preset: RasterBrushPresetBodyV1 = {
    ...builtin, paint: { ...builtin.paint, blurColor: 1 },
    dynamics: { blurColor: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] } },
  };
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = dabs[DAB_Y] = 3800;
  dabs[DAB_SIZE] = 12;
  dabs[DAB_OPACITY] = dabs[DAB_FLOW] = dabs[DAB_HARDNESS] = 1;
  const doc = { width: 4096 * FIXED_POINT_SCALE, height: 4096 * FIXED_POINT_SCALE };
  const previous = { x: 0, y: 0, width: 2, height: 2, hash: 'a'.repeat(64) };
  await expect(paintRasterDabs(doc, previous, { preset, dabs, count: 1, color: '#0000ff' }, 2,
    async () => { throw new Error('Blank touch must not read the cel'); })).resolves.toEqual({ changed: false });
});

it('skips a blur dab whose sampling halo is the only part touching the sheet', async () => {
  const builtin = BUILTIN_DAB_PRESETS.find((brush) => brush.paint.op === 'blur')!;
  const preset = { ...builtin, paint: { ...builtin.paint, blurColor: 1 } };
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = 4102;
  dabs[DAB_Y] = 3800;
  dabs[DAB_SIZE] = 12;
  dabs[DAB_OPACITY] = dabs[DAB_FLOW] = dabs[DAB_HARDNESS] = 1;
  const doc = { width: 4096 * FIXED_POINT_SCALE, height: 4096 * FIXED_POINT_SCALE };
  const previous = { x: 0, y: 0, width: 2, height: 2, hash: 'a'.repeat(64) };
  await expect(paintRasterDabs(doc, previous, { preset, dabs, count: 1, color: '#0000ff' }, 2,
    async () => { throw new Error('Off-sheet stroke must not read the cel'); })).resolves.toEqual({ changed: false });
});

describe('zero-copy transfer in encodeRasterPixels', () => {
  it('transfers pixel ArrayBuffer via transfer list to the encoder worker', async () => {
    let seenTransfer: Transferable[] | undefined;
    let seenPayload: { id: number; buffer: ArrayBuffer; width: number; height: number } | undefined;

    class MockWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      postMessage(msg: { id: number; buffer: ArrayBuffer; width: number; height: number }, transfer?: Transferable[]) {
        seenPayload = msg;
        seenTransfer = transfer;
        queueMicrotask(() => {
          const out = new Uint8Array([82, 73, 70, 70]);
          this.onmessage?.({ data: { id: msg.id, bytes: out } } as MessageEvent);
        });
      }
      terminate() {}
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;
    const pixels = fakeImageData(4, 4);
    const backing = pixels.data.buffer;

    const encoded = await encodeRasterPixels(pixels);
    expect(encoded).toEqual(new Uint8Array([82, 73, 70, 70]));
    expect(seenPayload?.width).toBe(4);
    expect(seenPayload?.height).toBe(4);
    expect(seenPayload?.buffer).toBe(backing);
    expect(seenTransfer).toEqual([backing]);
  });

  it('aborts cleanly as hard failure on worker crash after transfer without calling main-thread fallback', async () => {
    let fallbackCalled = false;

    class CrashingWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      postMessage(_msg: unknown, _transfer?: Transferable[]) {
        queueMicrotask(() => {
          this.onerror?.(new Event('error'));
        });
      }
      terminate() {}
    }

    globalThis.Worker = CrashingWorker as unknown as typeof Worker;
    const pixels = fakeImageData(4, 4);

    await expect(encodeRasterPixels(pixels, {
      mainThreadEncode: async () => {
        fallbackCalled = true;
        return new Uint8Array([1, 2, 3]);
      },
    })).rejects.toThrow();
    expect(fallbackCalled).toBe(false);
  });

  it('uses main-thread fallback only when worker is unavailable before transfer', async () => {
    let fallbackCalled = false;
    globalThis.Worker = undefined as unknown as typeof Worker;
    const pixels = fakeImageData(2, 2);

    const out = await encodeRasterPixels(pixels, {
      mainThreadEncode: async (img) => {
        fallbackCalled = true;
        expect(img.data.byteLength).toBe(16);
        return new Uint8Array([9, 8, 7]);
      },
    });
    expect(fallbackCalled).toBe(true);
    expect(out).toEqual(new Uint8Array([9, 8, 7]));
  });
});

describe('conservative low-tier budgets and 16 MiB workRect / bucket admission', () => {
  it('activates low-tier profile when deviceMemory <= 2 or absent', () => {
    expect(isLowTierMemory(undefined)).toBe(true);
    expect(isLowTierMemory(1)).toBe(true);
    expect(isLowTierMemory(2)).toBe(true);
    expect(isLowTierMemory(4)).toBe(false);

    const low = rasterMemoryBudgets(undefined);
    expect(low.decodedRasterBytes).toBe(16 * 1024 * 1024);
    expect(low.compressedRasterBytes).toBe(8 * 1024 * 1024);
    expect(low.unsavedRasterBytes).toBe(16 * 1024 * 1024);
    expect(low.tipCacheBytes).toBe(8 * 1024 * 1024);
    expect(low.workRectMaxBytes).toBe(16 * 1024 * 1024);
    expect(low.bucketSheetMaxBytes).toBe(16 * 1024 * 1024);
    expect(LOW_TIER_TILE_HISTORY_BYTES).toBe(16 * 1024 * 1024);
    expect(STANDARD_TILE_HISTORY_BYTES).toBe(64 * 1024 * 1024);
    expect(LOW_TIER_WORK_RECT_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(low.tileHistoryBytes).toBe(LOW_TIER_TILE_HISTORY_BYTES);
    expect(rasterMemoryBudgets(2).tileHistoryBytes).toBe(LOW_TIER_TILE_HISTORY_BYTES);
    const standard = rasterMemoryBudgets(4);
    expect(standard.tileHistoryBytes).toBe(STANDARD_TILE_HISTORY_BYTES);
    expect(standard.workRectMaxBytes).toBe(Infinity);

    // 1920x1920 = 14.06 MiB passes; 4096x4096 = 64 MiB is rejected on low-tier
    expect(admitsWorkRect(1920, 1920, 2).ok).toBe(true);
    expect(admitsWorkRect(4096, 4096, 2).ok).toBe(false);
    expect(admitsBucketSheet(1920, 1920, 2).ok).toBe(true);
    expect(admitsBucketSheet(4096, 4096, 2).ok).toBe(false);
  });

  it('rejects editing a legacy 4096x4096 cel on low-tier before allocating surfaces', async () => {
    const doc = createDocument();
    doc.width = 4096 * 8;
    doc.height = 4096 * 8;
    doc.layers[0].kind = 'raster';
    const legacyCel = { hash: 'a'.repeat(64), x: 0, y: 0, width: 4096, height: 4096 };
    doc.layers[0].frames[0] = { strokes: [], raster: legacyCel };

    // Geometry stroke on legacy 4096x4096 cel rejects before canvas allocation
    await expect(paintRasterStroke(doc, legacyCel, {
      points: [100, 100, 200, 200],
      tool: { kind: 'pencil', geometry: 'smooth', width: 24, color: '#000000' },
    }, 2)).rejects.toBeInstanceOf(RasterMemoryLimitError);

    // Dab stroke on legacy 4096x4096 cel rejects before canvas allocation
    const dabs = new Float32Array(DAB_STRIDE);
    dabs[DAB_X] = 50; dabs[DAB_Y] = 50; dabs[DAB_SIZE] = 20; dabs[DAB_OPACITY] = 1; dabs[DAB_FLOW] = 1; dabs[DAB_HARDNESS] = 1;
    const preset: RasterBrushPresetBodyV1 = {
      schema: 1,
      id: 't',
      engine: 'dab',
      engineVersion: 1,
      name: 'T',
      size: { default: 20, min: 1, max: 100 },
      tip: { kind: 'procedural', shape: 'circle', hardness: 1, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
      stroke: { spacing: 0.1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    };
    await expect(paintRasterDabs(doc, legacyCel, { preset, color: '#000000', dabs, count: 1 }, 2))
      .rejects.toBeInstanceOf(RasterMemoryLimitError);

    // Bucket on 4096x4096 rejects before allocating any surface
    let surfacesCreated = 0;
    await expect(readRasterFillBuffers(doc, 0, 0, false, {
      deviceMemory: 2,
      createSurface: () => {
        surfacesCreated++;
        throw new Error('should not allocate');
      },
    })).rejects.toBeInstanceOf(RasterMemoryLimitError);
    expect(surfacesCreated).toBe(0);
  });
});

it('stores transformed raster pixels with exact hidden RGB inside the cel', async () => {
  const pixels = new Uint8ClampedArray([15, 23, 40, 175, 9, 200, 201, 0, 1, 99, 180, 255]);
  const result = await paintRasterPixels(pixels, 3, 1, undefined);
  if (!result.changed || !result.blob) throw new Error('Expected a changed cel');
  const decoded = await decodeWebp(await result.blob.arrayBuffer());
  expect(Array.from(decoded.data)).toEqual([15, 23, 40, 175, 9, 200, 201, 0, 1, 99, 180, 255]);
});
