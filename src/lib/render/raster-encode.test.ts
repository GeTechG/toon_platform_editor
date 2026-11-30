import { afterEach, describe, expect, it } from 'bun:test';
import { createDocument } from '../model/operations';
import {
  admitsBucketSheet,
  admitsWorkRect,
  isLowTierMemory,
  rasterMemoryBudgets,
} from '../raster-brushes/memory-tier';
import { DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from '../raster-brushes/interpolator';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { encodeRasterPixels, resetRasterEncoder } from './raster-encode';
import {
  paintRasterDabs,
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
