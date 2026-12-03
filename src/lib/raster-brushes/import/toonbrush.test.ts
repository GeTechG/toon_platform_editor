import { afterEach, describe, expect, it } from 'bun:test';
import { fakeIndexedDB, setIndexedDB, type Stores } from '../../test-support/fake-idb';
import { RasterBrushRegistry } from '../registry';
import { computePresetRevision, type RasterBrushPresetBodyV1 } from '../schema';
import {
  hashBrushAssetBytes,
  loadBrushPresets,
  readBrushAsset,
  resetBrushStoreConnection,
  saveBrushPreset,
} from '../store';
import { encodePngRgba } from './png';
import { exportToonbrushPack, importToonbrushPack, installImportedBrushes } from './toonbrush';
import { encodeLosslessWebp } from './webp-codec';
import { analyzeBrushImportFiles } from './worker-core';
import { readZipBounded, writeZip } from './zip';

afterEach(() => {
  resetBrushStoreConnection();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

async function makeSampleBitmapPreset(id: string, name: string): Promise<{
  preset: RasterBrushPresetBodyV1;
  webp: Uint8Array;
  hash: string;
}> {
  const rgba = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const dx = (x - 7.5) / 7.5;
      const dy = (y - 7.5) / 7.5;
      const a = Math.max(0, Math.round((1 - Math.hypot(dx, dy)) * 255));
      const i = (y * 16 + x) * 4;
      rgba[i] = 255;
      rgba[i + 1] = 255;
      rgba[i + 2] = 255;
      rgba[i + 3] = a;
    }
  }
  const webp = await encodeLosslessWebp(16, 16, rgba);
  const hash = await hashBrushAssetBytes(webp);
  const preset: RasterBrushPresetBodyV1 = {
    schema: 1,
    id,
    engine: 'dab',
    engineVersion: 1,
    name,
    size: { default: 32, min: 2, max: 256 },
    tip: {
      kind: 'bitmap',
      assetHash: hash,
      colorMode: 'alpha',
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.14,
      scatterRadius: 0.05,
      rotationMode: 'follow',
      rotationJitterDeg: 10,
      stabilizer: 'ema',
      stabilizerStrength: 0.3,
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 0.9,
      flow: 0.65,
    },
    dynamics: {
      size: {
        combine: 'multiply',
        strength: 1,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
      },
    },
  };
  return { preset, webp, hash };
}

describe('Native .toonbrush ZIP container (Seam 2)', () => {
  it('round-trips presets, lossless WebP assets, preview.png, and exact revision in a clean IndexedDB store', async () => {
    // 1. Author creates a custom bitmap brush in browser profile A
    const profileA: Stores = new Map();
    setIndexedDB(fakeIndexedDB(profileA, 1));

    const { preset, webp, hash } = await makeSampleBitmapPreset('user-charcoal-1', 'Charcoal Grain');
    const savedA = await saveBrushPreset(preset, {
      source: 'user',
      assets: new Map([[hash, { bytes: webp, mime: 'image/webp', width: 16, height: 16 }]]),
    });
    const previewPng = await encodePngRgba(4, 4, new Uint8ClampedArray(64).fill(180));

    // Export to .toonbrush ZIP
    const packBytes = await exportToonbrushPack([savedA.preset], readBrushAsset, {
      previews: new Map([[savedA.id, previewPng]]),
    });

    // Verify ZIP contents follow manifest.json + assets/<sha256>.webp + preview.png
    const zipEntries = await readZipBounded(packBytes);
    expect(zipEntries.has('manifest.json')).toBe(true);
    expect(zipEntries.has(`assets/${hash}.webp`)).toBe(true);
    expect(zipEntries.has('preview.png')).toBe(true);

    // 2. Switch to a completely clean browser profile B
    resetBrushStoreConnection();
    const profileB: Stores = new Map();
    setIndexedDB(fakeIndexedDB(profileB, 1));
    expect(await loadBrushPresets()).toHaveLength(0);

    // Import through the worker analysis seam
    const analysis = await analyzeBrushImportFiles([{ name: 'charcoal.toonbrush', bytes: packBytes }]);
    expect(analysis.errors).toHaveLength(0);
    expect(analysis.items).toHaveLength(1);
    expect(analysis.items[0].status).toBe('supported');
    expect(analysis.items[0].defaultSelected).toBe(true);
    expect(analysis.items[0].requiresOptIn).toBe(false);
    expect(analysis.items[0].previewPng).toEqual(previewPng);

    // Install into clean IndexedDB store + registry
    const registryB = new RasterBrushRegistry();
    const installResult = await installImportedBrushes(analysis.items, analysis.assets, {
      registry: registryB,
      source: 'user',
    });
    expect(installResult.failed).toHaveLength(0);
    expect(installResult.installed).toHaveLength(1);
    const installed = installResult.installed;

    const expectedRevision = await computePresetRevision(preset, [hash]);
    expect(installed[0].revision).toBe(savedA.revision);
    expect(installed[0].revision).toBe(expectedRevision);
    expect(installed[0].preset).toEqual(savedA.preset);

    const storedB = await loadBrushPresets();
    expect(storedB).toHaveLength(1);
    expect(storedB[0].revision).toBe(savedA.revision);
    expect(storedB[0].preset).toEqual(savedA.preset);

    const storedAssetB = await readBrushAsset(hash);
    expect(storedAssetB?.mime).toBe('image/webp');
    expect(storedAssetB?.bytes).toEqual(webp);
    expect(registryB.get('user-charcoal-1')?.hostOp).toBe('dab');
  });

  it('rejects .toonbrush with SHA-256 asset mismatch or invalid manifest', async () => {
    const { preset, webp, hash } = await makeSampleBitmapPreset('tampered', 'Tampered');
    const badWebp = new Uint8Array(webp);
    badWebp[badWebp.length - 1] ^= 0xff; // corrupt asset bytes

    const tamperedZip = await writeZip([
      {
        path: 'manifest.json',
        bytes: new TextEncoder().encode(JSON.stringify({ format: 'toonbrush', version: 1, presets: [preset] })),
        compress: true,
      },
      {
        path: `assets/${hash}.webp`,
        bytes: badWebp,
        compress: false,
      },
    ]);

    await expect(importToonbrushPack('tampered.toonbrush', tamperedZip)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'TOONBRUSH_HASH_MISMATCH',
    });

    const missingManifest = await writeZip([
      { path: 'other.txt', bytes: new TextEncoder().encode('nope'), compress: false },
    ]);
    await expect(importToonbrushPack('broken.toonbrush', missingManifest)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'TOONBRUSH_INVALID',
    });
  });

  it('rejects truncated/corrupt WebP payloads even when SHA-256 and VP8L header match (F6)', async () => {
    const { preset, webp } = await makeSampleBitmapPreset('corrupt-webp', 'Corrupt WebP');
    // Truncate VP8L payload but keep valid RIFF/VP8L 5-byte header, then fix RIFF/chunk sizes and recompute SHA-256
    const vp8lOffset = 12;
    const truncated = webp.slice(0, vp8lOffset + 8 + 6); // only 6 bytes of VP8L payload (corrupt bitstream)
    const dv = new DataView(truncated.buffer);
    dv.setUint32(4, truncated.byteLength - 8, true);
    dv.setUint32(vp8lOffset + 4, 6, true);
    const matchingHash = await hashBrushAssetBytes(truncated);
    const corruptPreset: RasterBrushPresetBodyV1 = {
      ...preset,
      tip: preset.tip.kind === 'bitmap' ? { ...preset.tip, assetHash: matchingHash } : preset.tip,
    };

    const zip = await writeZip([
      {
        path: 'manifest.json',
        bytes: new TextEncoder().encode(JSON.stringify({ format: 'toonbrush', version: 1, presets: [corruptPreset] })),
        compress: true,
      },
      { path: `assets/${matchingHash}.webp`, bytes: truncated, compress: false },
    ]);

    await expect(importToonbrushPack('corrupt.toonbrush', zip)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'TOONBRUSH_INVALID',
    });
  });

  it('enforces importer 512-entry ceiling during exportToonbrushPack (F7)', async () => {
    const base = await makeSampleBitmapPreset('exp-0', 'Exp 0');
    const presets: RasterBrushPresetBodyV1[] = [];
    const previews = new Map<string, Uint8Array>();
    const tinyPng = await encodePngRgba(1, 1, new Uint8ClampedArray([0, 0, 0, 255]));
    for (let i = 0; i < 512; i++) {
      const id = `exp-${i}`;
      presets.push({ ...base.preset, id, name: `Exp ${i}` });
      previews.set(id, tinyPng);
    }
    // 1 manifest + 1 asset + 512 previews + 1 cover preview > 512 entries
    await expect(
      exportToonbrushPack(
        presets,
        async (h) => (h === base.hash ? { id: h, mime: 'image/webp', bytes: base.webp, width: 16, height: 16 } : undefined),
        { previews },
      ),
    ).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_TOO_MANY_ENTRIES',
    });
  });

  it('protects built-in and existing user IDs on conflict, handles idempotent re-imports, and reports partial failures (F1, F13)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, 1));

    const { preset, webp, hash } = await makeSampleBitmapPreset('dab-soft-round', 'Shadow Builtin');
    const registry = new RasterBrushRegistry();
    registry.registerDab(
      { ...preset, name: 'Real Builtin', tip: { kind: 'procedural', shape: 'circle', hardness: 0.2, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true } },
      { source: 'builtin', builtin: true },
    );

    const item = {
      key: 'k1',
      name: preset.name,
      sourceFile: 'a.toonbrush',
      sourceFormat: 'toonbrush' as const,
      status: 'supported' as const,
      reasons: [],
      omittedFeatures: [],
      missingResources: [],
      preset,
      defaultSelected: true,
      requiresOptIn: false,
    };
    const assets = { [hash]: { hash, mime: 'image/webp' as const, bytes: webp, width: 16, height: 16 } };

    // Built-in ID collision -> renamed, never shadows built-in!
    const r1 = await installImportedBrushes([item], assets, { registry, source: 'user' });
    expect(r1.installed).toHaveLength(1);
    expect(r1.installed[0].id).not.toBe('dab-soft-round');
    expect(registry.get('dab-soft-round')?.builtin).toBe(true);
    expect(registry.get('dab-soft-round')?.label).toBe('Real Builtin');

    // Re-importing the exact same renamed preset -> idempotent skip
    const sameItem = { ...item, key: 'k2', preset: r1.installed[0].preset };
    const r2 = await installImportedBrushes([sameItem], assets, { registry, source: 'user' });
    expect(r2.installed).toHaveLength(0);
    expect(r2.skipped).toHaveLength(1);
    expect(r2.skipped[0].reason).toBe('identical');

    // Partial failure mid-batch: 1st succeeds, 2nd fails -> reports both cleanly
    const itemA = { ...item, key: 'batch-a', preset: { ...preset, id: 'batch-a', name: 'Batch A' } };
    const itemB = { ...item, key: 'batch-b', preset: { ...preset, id: 'batch-b', name: 'Batch B' } };
    let call = 0;
    const partial = await installImportedBrushes([itemA, itemB], assets, {
      registry,
      source: 'user',
      savePreset: async (body, opts) => {
        call++;
        if (call === 2) throw new Error('QuotaExceededError');
        return saveBrushPreset(body, opts);
      },
    });
    expect(partial.installed).toHaveLength(1);
    expect(partial.installed[0].id).toBe('batch-a');
    expect(partial.failed).toHaveLength(1);
    expect(partial.failed[0].key).toBe('batch-b');
    expect(partial.failed[0].message).toContain('QuotaExceededError');

    // Concurrent installs with the same ID & different bodies MUST serialize and preserve BOTH (F1)
    const concA = { ...item, key: 'conc-a', preset: { ...preset, id: 'same-concurrent', name: 'Concurrent A', size: { default: 12, min: 1, max: 100 } } };
    const concB = { ...item, key: 'conc-b', preset: { ...preset, id: 'same-concurrent', name: 'Concurrent B', size: { default: 28, min: 1, max: 100 } } };
    const [resA, resB] = await Promise.all([
      installImportedBrushes([concA], assets, { registry, source: 'user' }),
      installImportedBrushes([concB], assets, { registry, source: 'user' }),
    ]);
    expect(resA.installed).toHaveLength(1);
    expect(resB.installed).toHaveLength(1);
    expect(resA.installed[0].id).not.toBe(resB.installed[0].id);
    const allStored = await loadBrushPresets();
    expect(allStored.some((p) => p.preset.name === 'Concurrent A')).toBe(true);
    expect(allStored.some((p) => p.preset.name === 'Concurrent B')).toBe(true);

    // Failing loadPresets must fail safely instead of writing blindly (F1)
    await expect(
      installImportedBrushes([concA], assets, {
        registry,
        source: 'user',
        loadPresets: async () => {
          throw new Error('IDBReadFailed');
        },
      }),
    ).rejects.toThrow('IDBReadFailed');
  });

  it('propagates native IndexedDB add() ConstraintError before tx.error is set and retries under a renamed ID (F17)', async () => {
    const stores: Stores = new Map();
    const baseFactory = fakeIndexedDB(stores, 1) as IDBFactory;

    // Wrap fakeIndexedDB to expose native-style store.add() following W3C IndexedDB event ordering:
    // req.onerror fires -> bubbles to tx.onerror WHILE tx.error is still null -> tx.onabort fires later.
    const nativeLikeFactory = {
      open(name: string, version?: number) {
        const openReq = baseFactory.open(name, version);
        const origSuccessDesc = Object.getOwnPropertyDescriptor(openReq, 'onsuccess');
        let userOnSuccess: ((ev: Event) => void) | null = null;
        Object.defineProperty(openReq, 'onsuccess', {
          configurable: true,
          get: () => userOnSuccess,
          set: (fn) => {
            userOnSuccess = fn;
            if (origSuccessDesc?.set) {
              origSuccessDesc.set.call(openReq, fn);
            }
          },
        });
        const origOpenThen = openReq;
        queueMicrotask(() => {
          const db = origOpenThen.result as IDBDatabase | undefined;
          if (!db) return;
          const origTx = db.transaction.bind(db);
          (db as unknown as { transaction: typeof db.transaction }).transaction = ((
            storeNames: string | Iterable<string>,
            mode?: IDBTransactionMode,
          ) => {
            const tx = origTx(storeNames, mode);
            const origObjectStore = tx.objectStore.bind(tx);
            (tx as unknown as { objectStore: typeof tx.objectStore }).objectStore = ((storeName: string) => {
              const os = origObjectStore(storeName);
              const map = stores.get(storeName);
              (os as unknown as { add?: (val: { id: string }) => IDBRequest }).add = (val: { id: string }) => {
                const req: Record<string, unknown> = {
                  error: null,
                  result: undefined,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  if (map?.has(val.id)) {
                    const err = new DOMException(`Key already exists: ${val.id}`, 'ConstraintError');
                    req.error = err;
                    // Per W3C IndexedDB spec: req.onerror fires, then bubbles to tx.onerror while tx.error is STILL null
                    (req.onerror as ((e: unknown) => void) | null)?.({ target: req });
                    (tx.onerror as ((e: unknown) => void) | null)?.({ target: req });
                    (tx as unknown as { error: DOMException }).error = err;
                    (tx.onabort as ((e: unknown) => void) | null)?.({ target: tx });
                  } else {
                    map?.set(val.id, val);
                    req.result = val.id;
                    (req.onsuccess as ((e: unknown) => void) | null)?.({ target: req });
                    (tx.oncomplete as ((e: unknown) => void) | null)?.({ target: tx });
                  }
                });
                return req as unknown as IDBRequest;
              };
              return os;
            }) as typeof tx.objectStore;
            return tx;
          }) as typeof db.transaction;
        });
        return openReq;
      },
    } as unknown as IDBFactory;

    setIndexedDB(nativeLikeFactory);

    const { preset, webp, hash } = await makeSampleBitmapPreset('cross-tab-id', 'Tab 1 Brush');
    const assets = { [hash]: { hash, mime: 'image/webp' as const, bytes: webp, width: 16, height: 16 } };
    const registry = new RasterBrushRegistry();

    // Simulate Tab 1 already writing 'cross-tab-id' into IndexedDB
    await saveBrushPreset(preset, {
      source: 'user',
      assets: new Map([[hash, { bytes: webp, mime: 'image/webp', width: 16, height: 16 }]]),
    });

    // Simulate Tab 2 having stale read snapshot (loadPresets returns [] before Tab 1 committed)
    let loadCalls = 0;
    const tab2Preset: RasterBrushPresetBodyV1 = { ...preset, name: 'Tab 2 Brush', size: { default: 48, min: 1, max: 200 } };
    const tab2Item = {
      key: 'tab2-k1',
      name: tab2Preset.name,
      sourceFile: 'tab2.toonbrush',
      sourceFormat: 'toonbrush' as const,
      status: 'supported' as const,
      reasons: [],
      omittedFeatures: [],
      missingResources: [],
      preset: tab2Preset,
      defaultSelected: true,
      requiresOptIn: false,
    };

    const res = await installImportedBrushes([tab2Item], assets, {
      registry,
      source: 'user',
      loadPresets: async () => {
        loadCalls++;
        return loadCalls === 1 ? [] : loadBrushPresets();
      },
    });

    // Tab 2 MUST hit ConstraintError on 'cross-tab-id', retry, and install under a unique renamed ID!
    expect(res.failed).toHaveLength(0);
    expect(res.installed).toHaveLength(1);
    expect(res.installed[0].id).toBe('cross-tab-id-2');
    const storedAll = await loadBrushPresets();
    expect(storedAll.map((r) => [r.id, r.preset.name]).sort()).toEqual([
      ['cross-tab-id', 'Tab 1 Brush'],
      ['cross-tab-id-2', 'Tab 2 Brush'],
    ]);
  });

  it('rejects export when distinct bitmap tips exceed importer 64 MiB decoded pixel ceiling (F7)', async () => {
    // 5 distinct 2048x2048 solid lossless WebP tips -> tiny compressed ZIP (~10 KiB), 80 MiB decoded RGBA > 64 MiB
    const assetStore = new Map<string, { id: string; bytes: Uint8Array; mime: 'image/webp'; width: number; height: number }>();
    const presets: RasterBrushPresetBodyV1[] = [];
    for (let i = 0; i < 5; i++) {
      const rgba = new Uint8ClampedArray(2048 * 2048 * 4);
      rgba[0] = i + 1;
      rgba[3] = 255;
      const webp = await encodeLosslessWebp(2048, 2048, rgba);
      const hash = await hashBrushAssetBytes(webp);
      assetStore.set(hash, { id: hash, bytes: webp, mime: 'image/webp', width: 2048, height: 2048 });
      presets.push({
        schema: 1,
        id: `huge-tip-${i}`,
        engine: 'dab',
        engineVersion: 1,
        name: `Huge Tip ${i}`,
        size: { default: 32, min: 1, max: 300 },
        tip: { kind: 'bitmap', assetHash: hash, colorMode: 'alpha', aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
        stroke: { spacing: 0.15, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
        paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
      });
    }

    await expect(
      exportToonbrushPack(presets, async (h) => assetStore.get(h)),
    ).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_BOMB',
    });
  });

  it('round-trips compound pipe + texture + maskingBrush preset and all 3 assets with identical revision (Task 5.1)', async () => {
    // 12x4 pipe strip (3 frames of 4x4), 8x8 texture, 4x4 masking tip
    const pipeRgba = new Uint8ClampedArray(12 * 4 * 4).fill(220);
    const texRgba = new Uint8ClampedArray(8 * 8 * 4).fill(128);
    const maskRgba = new Uint8ClampedArray(4 * 4 * 4).fill(180);
    const pipeWebp = await encodeLosslessWebp(12, 4, pipeRgba);
    const texWebp = await encodeLosslessWebp(8, 8, texRgba);
    const maskWebp = await encodeLosslessWebp(4, 4, maskRgba);
    const pipeHash = await hashBrushAssetBytes(pipeWebp);
    const texHash = await hashBrushAssetBytes(texWebp);
    const maskHash = await hashBrushAssetBytes(maskWebp);

    const compound: RasterBrushPresetBodyV1 = {
      schema: 1,
      id: 'compound-pipe',
      engine: 'dab',
      engineVersion: 1,
      name: 'Compound Pipe',
      size: { default: 20, min: 1, max: 300 },
      tip: {
        kind: 'pipe',
        assetHash: pipeHash,
        frameCount: 3,
        select: 'pressure',
        colorMode: 'alpha',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
      stroke: { spacing: 0.15, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      paint: { mode: 'wash', op: 'normal', opacity: 1, flow: 1 },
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
        preset: {
          schema: 1,
          id: 'mask-inner',
          engine: 'dab',
          engineVersion: 1,
          name: 'Mask Inner',
          size: { default: 12, min: 1, max: 300 },
          tip: {
            kind: 'bitmap',
            assetHash: maskHash,
            colorMode: 'alpha',
            aspect: 1,
            angleDeg: 0,
            anchor: [0.5, 0.5],
            antiAlias: true,
          },
          stroke: { spacing: 0.2, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
        },
      },
    };

    const assetMap = new Map([
      [pipeHash, { id: pipeHash, mime: 'image/webp' as const, bytes: pipeWebp, width: 12, height: 4 }],
      [texHash, { id: texHash, mime: 'image/webp' as const, bytes: texWebp, width: 8, height: 8 }],
      [maskHash, { id: maskHash, mime: 'image/webp' as const, bytes: maskWebp, width: 4, height: 4 }],
    ]);

    const packed = await exportToonbrushPack([compound], async (h) => assetMap.get(h));
    const reimported = await importToonbrushPack('compound.toonbrush', packed);
    expect(reimported.errors).toHaveLength(0);
    expect(reimported.items[0]?.status).toBe('supported');
    expect(Object.keys(reimported.assets).sort()).toEqual([pipeHash, texHash, maskHash].sort());
    expect(reimported.items[0]?.preset).toEqual(compound);

    // Wide 8-frame pipe strip (2400x2 > 2048px single-frame limit) round-trips cleanly
    const wideRgba = new Uint8ClampedArray(2400 * 2 * 4).fill(180);
    const wideWebp = await encodeLosslessWebp(2400, 2, wideRgba, { maxWidth: 16384 });
    const wideHash = await hashBrushAssetBytes(wideWebp);
    const widePreset: RasterBrushPresetBodyV1 = {
      schema: 1,
      id: 'wide-pipe-pack',
      engine: 'dab',
      engineVersion: 1,
      name: 'Wide Pipe',
      size: { default: 30, min: 1, max: 300 },
      tip: {
        kind: 'pipe',
        assetHash: wideHash,
        frameCount: 8,
        select: 'random',
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
      stroke: { spacing: 0.2, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    };
    const widePack = await exportToonbrushPack([widePreset], async (h) => (
      h === wideHash ? { id: wideHash, mime: 'image/webp', bytes: wideWebp, width: 2400, height: 2 } : undefined
    ));
    const wideRe = await importToonbrushPack('wide.toonbrush', widePack);
    expect(wideRe.errors).toHaveLength(0);
    expect(wideRe.assets[wideHash]?.width).toBe(2400);
  });
});
