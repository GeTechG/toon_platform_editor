import { afterEach, describe, expect, it } from 'bun:test';
import { fakeIndexedDB, setIndexedDB, type Stores } from '../test-support/fake-idb';
import {
  BRUSH_DB_NAME,
  BRUSH_DB_VERSION,
  collectUnusedBrushAssets,
  deleteBrushPreset,
  hashBrushAssetBytes,
  loadBrushPresets,
  readBrushAsset,
  resetBrushStoreConnection,
  saveBrushPreset,
} from './store';
import { TipBitmapCache, tipCacheBudget, tipMaxCacheDimension } from './tip-cache';
import { computePresetRevision, type RasterBrushPresetBodyV1 } from './schema';

function makeBitmapPreset(id: string, assetHash: string): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id,
    engine: 'dab',
    engineVersion: 1,
    name: `Brush ${id}`,
    size: { default: 24, min: 1, max: 200 },
    tip: {
      kind: 'bitmap',
      assetHash,
      colorMode: 'alpha',
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.15,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 1,
      flow: 0.6,
    },
  };
}

const origLocks = (globalThis.navigator as { locks?: unknown } | undefined)?.locks;

afterEach(() => {
  resetBrushStoreConnection();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
  if (globalThis.navigator) {
    Object.defineProperty(globalThis.navigator, 'locks', {
      value: origLocks,
      configurable: true,
      writable: true,
    });
  }
});

describe('toonop-brushes IndexedDB store', () => {
  it('stores raw Uint8Array assets before presets and reloads offline with unchanged revision', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, 1));

    const rawBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const hash = await hashBrushAssetBytes(rawBytes);
    const presetBody = makeBitmapPreset('offline-chalk', hash);
    const expectedRevision = await computePresetRevision(presetBody, [hash]);

    const saved = await saveBrushPreset(presetBody, {
      source: 'user',
      assets: new Map([[hash, { bytes: rawBytes, mime: 'image/png', width: 64, height: 64 }]]),
    });
    expect(saved.revision).toBe(expectedRevision);

    // Must store raw Uint8Array (never Blob)
    const rawAssetRecord = stores.get('assets')?.get(hash) as { bytes?: unknown } | undefined;
    expect(rawAssetRecord?.bytes).toBeInstanceOf(Uint8Array);
    expect(rawAssetRecord?.bytes instanceof Blob).toBe(false);

    // Simulate offline page reload: drop connection, reopen same backing stores
    resetBrushStoreConnection();
    setIndexedDB(fakeIndexedDB(stores, 1));

    const reloaded = await loadBrushPresets();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].id).toBe('offline-chalk');
    expect(reloaded[0].revision).toBe(expectedRevision);
    expect(reloaded[0].preset).toEqual(presetBody);

    const loadedAsset = await readBrushAsset(hash);
    expect(loadedAsset?.bytes).toEqual(rawBytes);
  });

  it('commits assets transactionally before presets and writes no preset when asset write fails', async () => {
    const stores: Stores = new Map();
    const order: string[] = [];
    const base = fakeIndexedDB(stores, 1) as { open: (name: string, version: number) => unknown };
    let failAssetWrite = true;

    setIndexedDB({
      open(name: string, version: number) {
        expect(name).toBe(BRUSH_DB_NAME);
        expect(version).toBe(BRUSH_DB_VERSION);
        const req = base.open(name, version) as { onsuccess: (() => void) | null; result: IDBDatabase };
        const origSuccess = () => {
          const db = req.result;
          const origTx = db.transaction.bind(db);
          db.transaction = ((storeNames: string | string[], mode?: IDBTransactionMode) => {
            const tx = origTx(storeNames, mode);
            const origStore = tx.objectStore.bind(tx);
            tx.objectStore = ((storeName: string) => {
              const store = origStore(storeName);
              if (mode === 'readwrite') {
                const origPut = store.put.bind(store);
                store.put = ((val: unknown) => {
                  order.push(storeName);
                  if (storeName === 'assets' && failAssetWrite) {
                    queueMicrotask(() => {
                      (tx as unknown as { error: unknown }).error = new DOMException('QuotaExceeded', 'QuotaExceededError');
                      tx.onerror?.(new Event('error'));
                    });
                    return {} as IDBRequest;
                  }
                  return origPut(val);
                }) as typeof store.put;
              }
              return store;
            }) as typeof tx.objectStore;
            return tx;
          }) as typeof db.transaction;
        };
        const wrapReq = new Proxy(req, {
          set(target, prop, value) {
            if (prop === 'onsuccess' && typeof value === 'function') {
              target.onsuccess = () => {
                origSuccess();
                value();
              };
              return true;
            }
            (target as unknown as Record<PropertyKey, unknown>)[prop] = value;
            return true;
          },
        });
        return wrapReq;
      },
    });

    const rawBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const hash = await hashBrushAssetBytes(rawBytes);
    const body = makeBitmapPreset('failing-write', hash);

    await expect(saveBrushPreset(body, {
      source: 'user',
      assets: new Map([[hash, { bytes: rawBytes, mime: 'image/png' }]]),
    })).rejects.toThrow();

    // Preset must NOT have been written
    expect(stores.get('presets')?.size ?? 0).toBe(0);
    expect(order).toEqual(['assets']);

    // Now allow write and verify assets are written strictly before presets
    failAssetWrite = false;
    order.length = 0;
    await saveBrushPreset(body, {
      source: 'user',
      assets: new Map([[hash, { bytes: rawBytes, mime: 'image/png' }]]),
    });
    expect(order).toEqual(['assets', 'presets']);
  });

  it('runs garbage collection under navigator.locks and protects pinned active stroke hashes', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, 1));

    const bytesA = new Uint8Array([10, 20, 30]);
    const bytesB = new Uint8Array([40, 50, 60]);
    const hashA = await hashBrushAssetBytes(bytesA);
    const hashB = await hashBrushAssetBytes(bytesB);

    await saveBrushPreset(makeBitmapPreset('keep-me', hashA), {
      source: 'user',
      assets: new Map([[hashA, { bytes: bytesA, mime: 'image/png' }]]),
    });
    await saveBrushPreset(makeBitmapPreset('delete-me', hashB), {
      source: 'user',
      assets: new Map([[hashB, { bytes: bytesB, mime: 'image/png' }]]),
    });

    await deleteBrushPreset('delete-me');

    const lockCalls: Array<{ name: string; opts: unknown }> = [];
    let lockBusy = true;
    Object.defineProperty(globalThis.navigator, 'locks', {
      configurable: true,
      writable: true,
      value: {
        request: async (name: string, opts: { ifAvailable?: boolean; mode?: string }, cb: (lock: unknown) => Promise<unknown>) => {
          lockCalls.push({ name, opts });
          if (opts?.ifAvailable && lockBusy) return cb(null);
          return cb({ name, mode: opts?.mode ?? 'exclusive' });
        },
      },
    });

    // When lock is busy, GC does not run
    const skipped = await collectUnusedBrushAssets();
    expect(skipped).toEqual({ collected: false, deleted: 0 });
    expect(await readBrushAsset(hashB)).toBeDefined();

    // When hashB is pinned by an active stroke, GC keeps it
    lockBusy = false;
    const pinnedResult = await collectUnusedBrushAssets(() => [hashB]);
    expect(pinnedResult).toEqual({ collected: true, deleted: 0 });
    expect(await readBrushAsset(hashB)).toBeDefined();

    // Once unpinned, GC deletes hashB and keeps hashA
    const cleaned = await collectUnusedBrushAssets();
    expect(cleaned).toEqual({ collected: true, deleted: 1 });
    expect(await readBrushAsset(hashA)).toBeDefined();
    expect(await readBrushAsset(hashB)).toBeUndefined();
    expect(lockCalls.some((c) => c.name === 'toonop:brushes-storage')).toBe(true);
  });

  it('retains compound texture and maskingBrush assets during garbage collection until preset is removed', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, 1));

    const tipBytes = new Uint8Array([1, 2, 3]);
    const texBytes = new Uint8Array([4, 5, 6]);
    const maskBytes = new Uint8Array([7, 8, 9]);
    const tipHash = await hashBrushAssetBytes(tipBytes);
    const texHash = await hashBrushAssetBytes(texBytes);
    const maskHash = await hashBrushAssetBytes(maskBytes);

    const compoundPreset: RasterBrushPresetBodyV1 = {
      ...makeBitmapPreset('compound-keep', tipHash),
      texture: {
        assetHash: texHash,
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
      },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: true,
        masterSizeCoeff: 1,
        preset: makeBitmapPreset('mask-sub', maskHash),
      },
    };

    await saveBrushPreset(compoundPreset, {
      source: 'user',
      assets: new Map([
        [tipHash, { bytes: tipBytes, mime: 'image/webp' }],
        [texHash, { bytes: texBytes, mime: 'image/webp' }],
        [maskHash, { bytes: maskBytes, mime: 'image/webp' }],
      ]),
    });

    const gc1 = await collectUnusedBrushAssets();
    expect(gc1).toEqual({ collected: true, deleted: 0 });
    expect(await readBrushAsset(tipHash)).toBeDefined();
    expect(await readBrushAsset(texHash)).toBeDefined();
    expect(await readBrushAsset(maskHash)).toBeDefined();

    await deleteBrushPreset('compound-keep');
    const gc2 = await collectUnusedBrushAssets();
    expect(gc2).toEqual({ collected: true, deleted: 3 });
  });
});

describe('TipBitmapCache', () => {
  it('applies conservative 8 MiB budget on low-tier or absent deviceMemory', () => {
    expect(tipCacheBudget(undefined)).toBe(8 * 1024 * 1024);
    expect(tipCacheBudget(1)).toBe(8 * 1024 * 1024);
    expect(tipCacheBudget(2)).toBe(8 * 1024 * 1024);
    expect(tipCacheBudget(4)).toBe(32 * 1024 * 1024);
    expect(tipMaxCacheDimension(undefined)).toBe(512);
    expect(tipMaxCacheDimension(2)).toBe(512);
    expect(tipMaxCacheDimension(8)).toBe(1024);
  });

  it('evicts least-recently-used tips by total RGBA bytes and downsamples cache-only without mutating stored bytes', async () => {
    const rawStored = new Uint8Array([9, 8, 7, 6]);
    const originalCopy = rawStored.slice();

    // 1024x1024 RGBA would be 4 MiB; cache maxDimension=256 downsamples to 256x256 (256 KiB)
    const cache = new TipBitmapCache({
      maxBytes: 300 * 1024,
      maxDimension: 256,
      decode: async () => {
        const rgba = new Uint8ClampedArray(1024 * 1024 * 4);
        rgba.fill(200);
        return { width: 1024, height: 1024, rgba };
      },
    });

    const tip1 = await cache.getOrDecode('hash1', rawStored);
    expect(tip1.naturalWidth).toBe(1024);
    expect(tip1.naturalHeight).toBe(1024);
    expect(tip1.width).toBe(256);
    expect(tip1.height).toBe(256);
    expect(tip1.downsampled).toBe(true);
    expect(tip1.bytes).toBe(256 * 256 * 4);
    expect(rawStored).toEqual(originalCopy);

    // Adding a second 256x256 (256 KiB) evicts tip1 because 512 KiB > 300 KiB budget
    await cache.getOrDecode('hash2', rawStored);
    expect(cache.bytes).toBe(256 * 256 * 4);
    expect(cache.has('hash1')).toBe(false);
    expect(cache.has('hash2')).toBe(true);
  });
});
