import { afterEach, describe, expect, it } from 'bun:test';
import type { RasterCel, ToonDocument } from '../format/types';
import { createDocument, replaceRasterCel } from '../model/operations';
import { resetRasterEncoder } from './raster-encode';
import { TILE_BYTES, tileKey } from './raster-tile-grid';
import { TileWorkingSurface } from './raster-tile-surface';
import { FLUSH_DEBOUNCE_MS, RasterFlushCoordinator } from './raster-flush-coordinator';

const origWorker = globalThis.Worker;

afterEach(() => {
  resetRasterEncoder();
  globalThis.Worker = origWorker;
});

function makeSolidTile(r: number, g: number, b: number, a = 255): Uint8ClampedArray<ArrayBuffer> {
  const tile = new Uint8ClampedArray(TILE_BYTES);
  for (let i = 0; i < TILE_BYTES; i += 4) {
    tile[i] = r;
    tile[i + 1] = g;
    tile[i + 2] = b;
    tile[i + 3] = a;
  }
  return tile;
}

function setupDoc(): ToonDocument {
  const doc = createDocument();
  doc.width = 128 * 8;
  doc.height = 128 * 8;
  doc.layers[0].kind = 'raster';
  return doc;
}

describe('RasterFlushCoordinator (Task 2.1: debounced coalescing, settle barrier, zero-copy)', () => {
  it('exposes ~900 ms default debounce and coalesces 5 rapid strokes into 1 WebP encode', async () => {
    expect(FLUSH_DEBOUNCE_MS).toBe(900);

    const doc = setupDoc();
    const row = doc.layers[0];
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const targetCell = row.frames[0];
    let encodeCalls = 0;
    const committed: Array<RasterCel | undefined> = [];

    const coordinator = new RasterFlushCoordinator({
      debounceMs: 60,
      target: () => ({
        surface,
        row,
        frame: 0,
        ownedCell: targetCell,
        layerIndex: 0,
      }),
      doc: () => doc,
      encodeWebp: async (rgba, width, height) => {
        encodeCalls += 1;
        return new Uint8Array([width, height, rgba[0], rgba[3], encodeCalls]);
      },
      keepAsset: async () => true,
      applyCel: (layer, frame, cel) => {
        replaceRasterCel(doc, layer, frame, cel);
        committed.push(cel);
      },
    });

    // 5 rapid strokes at 20 ms intervals (< 60 ms debounce)
    for (let i = 0; i < 5; i++) {
      surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(10 + i * 20, 40, 80, 255)]]));
      coordinator.schedule();
      if (i < 4) await Bun.sleep(20);
    }

    expect(encodeCalls).toBe(0);
    // Wait past debounce window
    await Bun.sleep(100);
    await coordinator.settle();

    expect(encodeCalls).toBe(1);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toBeDefined();
    expect(coordinator.dirty).toBe(false);
    expect(coordinator.stats.encodeCount).toBe(1);
    expect(coordinator.stats.lastPhasesMs.encodeMs).toBeGreaterThanOrEqual(0);
    expect(coordinator.stats.lastPhasesMs.boundsMs).toBeGreaterThanOrEqual(0);
    surface.dispose();
  });

  it('settle() flushes immediately without waiting for the 900ms debounce and supports erase-to-empty', async () => {
    const doc = setupDoc();
    const row = doc.layers[0];
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const target = {
      surface,
      row,
      frame: 0,
      ownedCell: row.frames[0],
      layerIndex: 0,
    };
    let encodeCalls = 0;
    const committed: Array<RasterCel | undefined> = [];

    const coordinator = new RasterFlushCoordinator({
      debounceMs: 900,
      target: () => target,
      doc: () => doc,
      encodeWebp: async () => {
        encodeCalls += 1;
        return new Uint8Array([1, 2, 3, 4]);
      },
      keepAsset: async () => true,
      applyCel: (layer, frame, cel) => {
        replaceRasterCel(doc, layer, frame, cel);
        committed.push(cel);
      },
    });

    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(200, 10, 20, 255)]]));
    coordinator.schedule();

    const t0 = performance.now();
    await coordinator.settle();
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(300);
    expect(encodeCalls).toBe(1);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toBeDefined();

    // Erase to empty: commits undefined without calling encodeWebp
    surface.applyTileDiff(new Map([[tileKey(0, 0), null]]));
    coordinator.schedule();
    await coordinator.settle();
    expect(encodeCalls).toBe(1);
    expect(committed).toHaveLength(2);
    expect(committed[1]).toBeUndefined();
    surface.dispose();
  });

  it('transfers cropped RGBA buffer zero-copy to raster-encode-worker via encodeRasterPixels', async () => {
    let transferredBuffers = 0;
    let transferredByteLength = 0;

    class MockWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      postMessage(msg: { id: number; buffer: ArrayBuffer }, transfer?: Transferable[]): void {
        transferredBuffers = transfer?.length ?? 0;
        transferredByteLength = msg.buffer.byteLength;
        queueMicrotask(() => {
          this.onmessage?.({ data: { id: msg.id, bytes: new Uint8Array([82, 73, 70, 70]) } } as MessageEvent);
        });
      }
      terminate(): void {}
    }
    globalThis.Worker = MockWorker as unknown as typeof Worker;
    resetRasterEncoder();

    const doc = setupDoc();
    const row = doc.layers[0];
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const targetCell = row.frames[0];

    const coordinator = new RasterFlushCoordinator({
      target: () => ({
        surface,
        row,
        frame: 0,
        ownedCell: targetCell,
        layerIndex: 0,
      }),
      doc: () => doc,
      keepAsset: async () => true,
      applyCel: (layer, frame, cel) => {
        replaceRasterCel(doc, layer, frame, cel);
      },
    });

    // Write 1 pixel at (5, 5) -> cropped RGBA is 1x1x4 = 4 bytes
    const tile = new Uint8ClampedArray(TILE_BYTES);
    tile.set([11, 22, 33, 255], (5 * 64 + 5) * 4);
    surface.applyTileDiff(new Map([[tileKey(0, 0), tile]]));
    coordinator.schedule();
    await coordinator.settle();

    expect(transferredBuffers).toBe(1);
    expect(transferredByteLength).toBe(4);
    expect(doc.layers[0].frames[0]?.raster?.width).toBe(1);
    expect(doc.layers[0].frames[0]?.raster?.height).toBe(1);
    surface.dispose();
  });
});

describe('RasterFlushCoordinator (Task 2.2: synchronous revision/target guards & 3 outcomes)', () => {
  it('discards stale encoded result when surface revision advances (new edit or Undo) during encode', async () => {
    const doc = setupDoc();
    const row = doc.layers[0];
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const target = {
      surface,
      row,
      frame: 0,
      ownedCell: row.frames[0],
      layerIndex: 0,
    };

    let resolveFirstEncode!: (bytes: Uint8Array<ArrayBuffer>) => void;
    let encodeCall = 0;
    const appliedColors: number[] = [];

    const coordinator = new RasterFlushCoordinator({
      debounceMs: 15,
      target: () => target,
      doc: () => doc,
      encodeWebp: async (rgba) => {
        encodeCall += 1;
        if (encodeCall === 1) {
          return await new Promise<Uint8Array<ArrayBuffer>>((resolve) => {
            resolveFirstEncode = resolve;
          });
        }
        return new Uint8Array([rgba[0], rgba[1], rgba[2], rgba[3]]);
      },
      keepAsset: async () => true,
      applyCel: (layer, frame, cel) => {
        replaceRasterCel(doc, layer, frame, cel);
        appliedColors.push(surface.grid.readRect({ x: 0, y: 0, width: 1, height: 1 })[0]);
      },
    });

    // Stroke 1 (red = 111) starts encoding in background
    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(111, 0, 0, 255)]]));
    coordinator.schedule();
    await Bun.sleep(30);
    expect(encodeCall).toBe(1);
    expect(coordinator.flushing).toBe(true);

    // While rev 1 is encoding, user draws Stroke 2 (red = 222)
    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(222, 0, 0, 255)]]));
    coordinator.schedule();

    // Now resolve the stale rev 1 encode -> MUST be discarded, rev 2 must be encoded & applied
    resolveFirstEncode(new Uint8Array([111, 0, 0, 255]));
    await coordinator.settle();

    expect(appliedColors).toEqual([222]);
    expect(coordinator.stats.invalidatedCount).toBeGreaterThanOrEqual(1);
    expect(coordinator.dirty).toBe(false);
    surface.dispose();
  });

  it('rejects commit synchronously if layer is deleted or hold is broken during IDB storage', async () => {
    const doc = setupDoc();
    const row = doc.layers[0];
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const target = {
      surface,
      row,
      frame: 0,
      ownedCell: row.frames[0],
      layerIndex: 0,
    };

    let releaseKeep!: (durable: boolean) => void;
    let applyCalls = 0;

    const coordinator = new RasterFlushCoordinator({
      debounceMs: 10,
      target: () => target,
      doc: () => doc,
      encodeWebp: async () => new Uint8Array([1, 2, 3, 4]),
      keepAsset: () => new Promise<boolean>((resolve) => {
        releaseKeep = resolve;
      }),
      applyCel: (layer, frame, cel) => {
        applyCalls += 1;
        replaceRasterCel(doc, layer, frame, cel);
      },
    });

    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(55, 66, 77, 255)]]));
    const settling = coordinator.settle();
    await Bun.sleep(10);

    // Delete the layer while keepAsset is awaiting IDB
    doc.layers.splice(0, 1);
    releaseKeep(true);
    await settling;

    expect(applyCalls).toBe(0);
    expect(coordinator.stats.invalidatedCount).toBe(1);
    surface.dispose();
  });

  it('preserves all 3 keepAsset outcomes: durable, session-only, and hard-failure', async () => {
    const doc = setupDoc();
    const row = doc.layers[0];
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const target = {
      surface,
      row,
      frame: 0,
      ownedCell: row.frames[0],
      layerIndex: 0,
    };

    let mode: 'durable' | 'session-only' | 'hard-failure' = 'durable';
    let sessionOnlyNotified = 0;
    let errorsCaught = 0;
    const durableFlags: boolean[] = [];

    const coordinator = new RasterFlushCoordinator({
      debounceMs: 10,
      target: () => target,
      doc: () => doc,
      encodeWebp: async (rgba) => new Uint8Array([rgba[0], rgba[1], rgba[2], rgba[3]]),
      keepAsset: async () => {
        if (mode === 'hard-failure') throw new Error('IDB quota exceeded');
        return mode === 'durable';
      },
      applyCel: (layer, frame, cel, durable) => {
        replaceRasterCel(doc, layer, frame, cel);
        durableFlags.push(durable);
      },
      onSessionOnly: () => {
        sessionOnlyNotified += 1;
      },
      onError: () => {
        errorsCaught += 1;
      },
    });

    // 1. Durable
    mode = 'durable';
    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(10, 0, 0, 255)]]));
    await coordinator.settle();
    expect(durableFlags).toEqual([true]);
    expect(sessionOnlyNotified).toBe(0);
    expect(errorsCaught).toBe(0);

    // 2. Session-only
    mode = 'session-only';
    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(20, 0, 0, 255)]]));
    await coordinator.settle();
    expect(durableFlags).toEqual([true, false]);
    expect(sessionOnlyNotified).toBe(1);
    expect(errorsCaught).toBe(0);
    const celBeforeFailure = doc.layers[0].frames[0]?.raster;

    // 3. Hard failure: doc is untouched, error callback fired, surface stays dirty, settle() returns false
    mode = 'hard-failure';
    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(30, 0, 0, 255)]]));
    const settledOk = await coordinator.settle();
    expect(settledOk).toBe(false);
    expect(durableFlags).toEqual([true, false]);
    expect(errorsCaught).toBe(1);
    expect(doc.layers[0].frames[0]?.raster).toBe(celBeforeFailure);
    expect(coordinator.dirty).toBe(true);
    surface.dispose();
  });

  it('pauses background debounced flushes during active strokes and fires onSettled with flushing === false (F2, F3)', async () => {
    const doc = setupDoc();
    const row = doc.layers[0];
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const target = {
      surface,
      row,
      frame: 0,
      ownedCell: row.frames[0],
      layerIndex: 0,
    };

    let encodeCalls = 0;
    const flushingInsideOnSettled: boolean[] = [];

    const coordinator = new RasterFlushCoordinator({
      debounceMs: 25,
      target: () => target,
      doc: () => doc,
      encodeWebp: async (rgba) => {
        encodeCalls += 1;
        return new Uint8Array([rgba[0], rgba[1], rgba[2], rgba[3]]);
      },
      keepAsset: async () => true,
      applyCel: (layer, frame, cel) => {
        replaceRasterCel(doc, layer, frame, cel);
        target.ownedCell = row.frames[frame];
      },
      onSettled: () => {
        flushingInsideOnSettled.push(coordinator.flushing);
      },
    });

    // Stroke 1 dirties and schedules debounce, then user pauses for Stroke 2 before debounce fires
    surface.applyTileDiff(new Map([[tileKey(0, 0), makeSolidTile(10, 20, 30, 255)]]));
    coordinator.schedule();
    coordinator.setPaused(true);
    await Bun.sleep(60);
    expect(encodeCalls).toBe(0);

    // Resuming re-arms the flush and clears flushing before invoking onSettled
    coordinator.setPaused(false);
    const settled = await coordinator.settle();
    expect(settled).toBe(true);
    expect(encodeCalls).toBe(1);
    expect(flushingInsideOnSettled).toEqual([false]);
    expect(coordinator.dirty).toBe(false);
    expect(coordinator.flushing).toBe(false);
    surface.dispose();
  });
});
