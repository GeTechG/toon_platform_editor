import { afterEach, describe, expect, it } from 'bun:test';
import { fakeIndexedDB, setIndexedDB, type Stores } from '../test-support/fake-idb';
import { decodeProject, encodeProject } from '../format/project';
import { addLayer, createDocument, replaceRasterCel } from '../model/operations';
import { parseDraft } from '../draft/restore';
import { createDefaultRasterBrushRegistry, DEFAULT_RASTER_BRUSH_ID } from './builtins';
import { BRUSH_PACK_CATALOG_SCHEMA, type BrushPackCatalogEntry } from './catalog';
import { exportToonbrushPack } from './import/toonbrush';
import { encodeLosslessWebp } from './import/webp-codec';
import { analyzeBrushImportFiles } from './import/worker-core';
import {
  analyzeCatalogBrushPack,
  duplicateRasterBrushAsUser,
  installCatalogBrushPack,
  namespacedBrushId,
  removeCatalogBrushPack,
} from './pack-install';
import { createPinnedRasterStroke, RasterBrushPinTracker } from './pinning';
import { RasterTipResolver } from './tip-resolver';
import type { RasterBrushPresetBodyV1 } from './schema';
import { planRestoredRasterBrush, resolveRestoredRasterBrushId } from './selection';
import {
  BRUSH_DB_VERSION,
  collectUnusedBrushAssets,
  hashBrushAssetBytes,
  listInstalledBrushPacks,
  loadBrushPresets,
  readBrushAsset,
  resetBrushStoreConnection,
  type StoredBrushAsset,
} from './store';

function makeBitmapPreset(id: string, name: string, assetHash: string, size = 18): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id,
    engine: 'dab',
    engineVersion: 1,
    name,
    size: { default: size, min: 1, max: 200 },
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
      spacing: 0.14,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 0.9,
      flow: 0.7,
    },
  };
}

async function makePackArchive(
  packName: string,
  specs: readonly { id: string; name: string; pixel: number; size?: number }[],
): Promise<{ bytes: Uint8Array; sha256: string; hashes: Record<string, string> }> {
  const assets = new Map<string, StoredBrushAsset>();
  const bodies: RasterBrushPresetBodyV1[] = [];
  const hashes: Record<string, string> = {};

  for (const s of specs) {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = s.pixel;
      rgba[i + 1] = s.pixel;
      rgba[i + 2] = s.pixel;
      rgba[i + 3] = 255;
    }
    const webp = await encodeLosslessWebp(4, 4, rgba);
    const hash = await hashBrushAssetBytes(webp);
    assets.set(hash, { id: hash, mime: 'image/webp', bytes: webp, width: 4, height: 4 });
    hashes[s.id] = hash;
    bodies.push(makeBitmapPreset(s.id, s.name, hash, s.size ?? 18));
  }

  const bytes = await exportToonbrushPack(bodies, async (hash) => assets.get(hash), { packName });
  const sha256 = await hashBrushAssetBytes(bytes);
  return { bytes, sha256, hashes };
}

function makeEntry(id: string, version: string, sha256?: string): BrushPackCatalogEntry {
  return {
    id,
    version,
    schema: BRUSH_PACK_CATALOG_SCHEMA,
    name: `Pack ${id}`,
    description: `Version ${version}`,
    url: `https://brushes.example/packs/${id}-${version}.toonbrush`,
    ...(sha256 ? { sha256 } : {}),
    catalog: 'https://brushes.example/',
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

describe('Raster brush pack lifecycle, pinning, updates, GC & fallback (Seam 4, Task 3.1)', () => {
  it('pins { presetId, revision, presetBody, assetHashes } on pointerDown and protects assets from navigator.locks GC until released', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const lockRequests: string[] = [];
    Object.defineProperty(globalThis.navigator, 'locks', {
      configurable: true,
      writable: true,
      value: {
        request: async (name: string, opts: { mode?: string; ifAvailable?: boolean }, cb: (lock: unknown) => Promise<unknown>) => {
          lockRequests.push(name);
          return cb({ name, mode: opts?.mode ?? 'exclusive' });
        },
      },
    });

    const v1 = await makePackArchive('sketch', [{ id: 'pencil', name: 'Sketch Pencil', pixel: 180 }]);
    const entryV1 = makeEntry('sketch', '1.0.0', v1.sha256);
    const registry = createDefaultRasterBrushRegistry();

    const prep = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v1.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) throw new Error('expected ok');

    const installed = await installCatalogBrushPack(entryV1, prep.analysis, undefined, { registry });
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error('expected ok');

    const brushId = namespacedBrushId('catalog', 'sketch', 'pencil');
    const regEntry = registry.get(brushId);
    expect(regEntry?.hostOp).toBe('dab');
    if (regEntry?.hostOp !== 'dab') throw new Error('expected dab');

    // Simulate pointerDown: pin { presetId, revision, presetBody, assetHashes }
    const tracker = new RasterBrushPinTracker();
    const pinned = createPinnedRasterStroke(regEntry, regEntry.preset);
    expect(pinned.presetId).toBe(brushId);
    expect(pinned.revision).toBe(regEntry.revision);
    expect(pinned.assetHashes).toEqual([v1.hashes.pencil]);
    expect(pinned.presetBody).toEqual(regEntry.preset);
    expect(pinned.presetBody).not.toBe(regEntry.preset); // independent snapshot

    const releaseLive = tracker.pin(pinned);
    let deferredGcRuns = 0;

    // Remove the pack WHILE the stroke is still active
    const removed = await removeCatalogBrushPack('sketch', {
      registry,
      pinnedAssetHashes: () => tracker.pinnedAssetHashes(),
    });
    expect(removed.removedPresetIds).toEqual([brushId]);
    expect(removed.gcDeleted).toBe(0);
    expect(registry.get(brushId)).toBeUndefined();
    // Binary asset MUST survive while pinned by the live stroke
    expect(await readBrushAsset(v1.hashes.pencil)).toBeDefined();

    // Hand off from live stroke to queued commit before releasing live pin
    const releaseQueued = tracker.pin(pinned);
    tracker.scheduleDeferredGc(() => {
      deferredGcRuns += 1;
    });
    releaseLive();
    expect(deferredGcRuns).toBe(0); // still pinned by queued commit
    expect(tracker.pinnedAssetHashes().has(v1.hashes.pencil)).toBe(true);

    // Release queued commit pin -> deferred GC fires after shared per-asset lock settles & sweeps unreferenced asset under navigator.locks
    releaseQueued();
    await new Promise((r) => setTimeout(r, 0));
    expect(deferredGcRuns).toBe(1);
    const swept = await collectUnusedBrushAssets(() => tracker.pinnedAssetHashes());
    expect(swept).toEqual({ collected: true, deleted: 1 });
    expect(await readBrushAsset(v1.hashes.pencil)).toBeUndefined();
    expect(lockRequests).toContain('toonop:brushes-storage');
  });

  it('validates updates before activation, keeps working v1 on bad update, and preserves source:user copies across valid v2 update', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const registry = createDefaultRasterBrushRegistry();

    // Install v1 with two brushes: `pen` (pixel 100) and `legacy` (pixel 150)
    const v1 = await makePackArchive('inking', [
      { id: 'pen', name: 'Ink Pen v1', pixel: 100, size: 14 },
      { id: 'legacy', name: 'Legacy Nib', pixel: 150, size: 22 },
    ]);
    const entryV1 = makeEntry('inking', '1.0.0', v1.sha256);
    const prepV1 = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v1.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV1.ok) throw new Error('expected v1 ok');
    const resV1 = await installCatalogBrushPack(entryV1, prepV1.analysis, undefined, { registry });
    expect(resV1.ok).toBe(true);

    const penId = namespacedBrushId('catalog', 'inking', 'pen');
    const legacyId = namespacedBrushId('catalog', 'inking', 'legacy');

    // User creates an independent modified copy (`source: 'user'`) of `legacy`
    const userCopy = await duplicateRasterBrushAsUser(legacyId, {
      registry,
      name: 'My Custom Nib',
    });
    expect(userCopy.source).toBe('user');

    // Attempt an INVALID v2 update (future unsupported engine in preset) -> rejected BEFORE activation
    const badEntryV2 = makeEntry('inking', '2.0.0');
    const badAnalysis = {
      items: [
        {
          ...prepV1.analysis.items[0],
          preset: {
            ...prepV1.analysis.items[0].preset!,
            engine: 'future-engine' as unknown as 'dab',
          },
        },
      ],
      assets: prepV1.analysis.assets,
      errors: [],
    };
    const badRes = await installCatalogBrushPack(badEntryV2, badAnalysis, undefined, { registry });
    expect(badRes.ok).toBe(false);

    // v1 remains completely intact in both registry and storage
    expect((await listInstalledBrushPacks())[0]?.version).toBe('1.0.0');
    expect(registry.get(penId)?.label).toBe('Ink Pen v1');
    expect(registry.get(legacyId)?.label).toBe('Legacy Nib');

    // Apply a VALID v2 update: updates `pen` (new size 26, new tip pixel 210), drops `legacy`
    const v2 = await makePackArchive('inking', [
      { id: 'pen', name: 'Ink Pen v2', pixel: 210, size: 26 },
    ]);
    const entryV2 = makeEntry('inking', '2.0.0', v2.sha256);
    const prepV2 = await analyzeCatalogBrushPack(entryV2, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v2.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV2.ok) throw new Error('expected v2 ok');

    const resV2 = await installCatalogBrushPack(entryV2, prepV2.analysis, undefined, { registry });
    expect(resV2.ok).toBe(true);
    if (!resV2.ok) throw new Error('expected v2 commit ok');

    // Catalog entries updated: `pen` is v2, `legacy` catalog entry removed
    expect((await listInstalledBrushPacks())[0]?.version).toBe('2.0.0');
    const updatedPen = registry.get(penId);
    expect(updatedPen?.hostOp).toBe('dab');
    if (updatedPen?.hostOp === 'dab') {
      expect(updatedPen.preset.name).toBe('Ink Pen v2');
      expect(updatedPen.preset.size.default).toBe(26);
    }
    expect(registry.get(legacyId)).toBeUndefined();

    // User's copy (`source: 'user'`) and its tip asset (v1.hashes.legacy) MUST survive untouched!
    expect(registry.get(userCopy.id)?.source).toBe('user');
    const storedAfter = await loadBrushPresets();
    expect(storedAfter.some((p) => p.id === userCopy.id && p.source === 'user')).toBe(true);
    expect(await readBrushAsset(v1.hashes.legacy)).toBeDefined();
    // Old unused v1 `pen` asset (no longer referenced by any preset) was collected by GC
    expect(await readBrushAsset(v1.hashes.pen)).toBeUndefined();
    expect(await readBrushAsset(v2.hashes.pen)).toBeDefined();
  });

  it('keeps baked raster layers intact and safely falls back missing rasterBrushId on project/draft reopen', async () => {
    const doc = createDocument();
    const rasterIdx = addLayer(doc, doc.layers.length, false, 'raster');
    const celBytes = await encodeLosslessWebp(4, 4, new Uint8ClampedArray(4 * 4 * 4).fill(180));
    const celHash = await hashBrushAssetBytes(celBytes);
    replaceRasterCel(doc, rasterIdx, 0, { hash: celHash, x: 0, y: 0, width: 4, height: 4 });

    // Round-trip through portable .toonop container without any brush pack embedded
    const celBlob = new Blob([celBytes.slice()], { type: 'image/webp' });
    const encoded = await encodeProject(doc, async (h) => (h === celHash ? celBlob : undefined));
    const decoded = await decodeProject(encoded);
    expect(decoded.doc.layers[rasterIdx]?.kind).toBe('raster');
    expect(decoded.doc.layers[rasterIdx]?.frames[0]?.raster?.hash).toBe(celHash);
    expect([...new Uint8Array(await decoded.assets.get(celHash)!.arrayBuffer())]).toEqual([...celBytes]);

    // Draft reopen with a rasterBrushId from a removed pack/plugin falls back safely to default brush
    const parsed = parseDraft(structuredClone(decoded.doc));
    expect(parsed?.layers[rasterIdx]?.frames[0]?.raster?.hash).toBe(celHash);

    const registry = createDefaultRasterBrushRegistry();
    const missingPackBrushId = 'catalog:deleted-pack/ink-pen';
    const restoredAfterHydration = resolveRestoredRasterBrushId(missingPackBrushId, registry, true, DEFAULT_RASTER_BRUSH_ID);
    expect(restoredAfterHydration.brushId).toBe(DEFAULT_RASTER_BRUSH_ID);
    expect(restoredAfterHydration.pendingHydrationId).toBeNull();

    const plan = planRestoredRasterBrush(
      'pencil',
      'plugin:removed.plugin/chalk',
      true,
      registry,
      true,
      () => true,
      DEFAULT_RASTER_BRUSH_ID,
    );
    expect(plan.brushId).toBe(DEFAULT_RASTER_BRUSH_ID);
    expect(plan.activateTool).toBe('pencil');
  });

  it('wires pointerDown stroke pinning and EditorState pack/pin lifecycle cleanly', async () => {
    const canvasSrc = await Bun.file(new URL('../ui/CanvasView.svelte', import.meta.url)).text();
    const stateSrc = await Bun.file(new URL('../ui/editor-state.svelte.ts', import.meta.url)).text();

    expect(canvasSrc).toContain('createPinnedRasterStroke(');
    expect(canvasSrc).toContain('editor.pinRasterStroke(');
    expect(stateSrc).toContain('RasterBrushPinTracker');
    expect(stateSrc).toContain('pinnedBrushAssetHashes()');
    expect(stateSrc).toContain('installCatalogBrushPack(');
    expect(stateSrc).toContain('removeCatalogBrushPack(');
    expect(stateSrc).toContain('duplicateRasterBrushAsUser(');
  });

  it('rejects stale/downgrade pack commits under the exclusive lock (F4)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const registry = createDefaultRasterBrushRegistry();
    const v3 = await makePackArchive('inking', [{ id: 'pen', name: 'Ink Pen v3', pixel: 200, size: 30 }]);
    const entryV3 = makeEntry('inking', '3.0.0', v3.sha256);
    const prepV3 = await analyzeCatalogBrushPack(entryV3, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v3.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV3.ok) throw new Error('expected v3 ok');
    expect((await installCatalogBrushPack(entryV3, prepV3.analysis, undefined, { registry })).ok).toBe(true);

    // Stale v2.0.0 commit arriving later MUST be rejected, leaving v3.0.0 intact
    const v2 = await makePackArchive('inking', [{ id: 'pen', name: 'Ink Pen v2', pixel: 100, size: 12 }]);
    const entryV2 = makeEntry('inking', '2.0.0', v2.sha256);
    const prepV2 = await analyzeCatalogBrushPack(entryV2, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v2.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV2.ok) throw new Error('expected v2 ok');

    const staleRes = await installCatalogBrushPack(entryV2, prepV2.analysis, undefined, { registry });
    expect(staleRes.ok).toBe(false);
    expect((await listInstalledBrushPacks())[0]?.version).toBe('3.0.0');
    expect(registry.get(namespacedBrushId('catalog', 'inking', 'pen'))?.label).toBe('Ink Pen v3');
  });

  it('collects replaced tip binaries on in-place update without dropping brush IDs (F7)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const registry = createDefaultRasterBrushRegistry();
    const v1 = await makePackArchive('solo', [{ id: 'pen', name: 'Solo Pen v1', pixel: 80, size: 14 }]);
    const entryV1 = makeEntry('solo', '1.0.0', v1.sha256);
    const prepV1 = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v1.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV1.ok) throw new Error('expected v1 ok');
    expect((await installCatalogBrushPack(entryV1, prepV1.analysis, undefined, { registry })).ok).toBe(true);
    expect(await readBrushAsset(v1.hashes.pen)).toBeDefined();

    // Update the SAME brush ID in place with a brand-new tip asset (zero dropped preset IDs!)
    const v2 = await makePackArchive('solo', [{ id: 'pen', name: 'Solo Pen v2', pixel: 220, size: 24 }]);
    const entryV2 = makeEntry('solo', '2.0.0', v2.sha256);
    const prepV2 = await analyzeCatalogBrushPack(entryV2, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v2.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV2.ok) throw new Error('expected v2 ok');

    const resV2 = await installCatalogBrushPack(entryV2, prepV2.analysis, undefined, { registry });
    expect(resV2.ok).toBe(true);
    if (!resV2.ok) throw new Error('expected v2 ok');
    expect(resV2.removedPresetIds).toEqual([]);
    expect(resV2.replacedAssetHashes).toEqual([v1.hashes.pen]);
    // Old tip binary MUST be garbage-collected even though no preset ID was dropped
    expect(await readBrushAsset(v1.hashes.pen)).toBeUndefined();
    expect(await readBrushAsset(v2.hashes.pen)).toBeDefined();
  });

  it('protects cross-tab pinned assets via per-asset shared navigator.locks and reconciles registry on re-hydration (F5)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    // Track real shared/exclusive lock state with FIFO queuing across simulated tabs
    const sharedCounts = new Map<string, number>();
    const exclusiveHeld = new Set<string>();
    const waiters = new Map<string, Array<() => void>>();
    const notifyWaiters = (name: string) => {
      const queue = waiters.get(name);
      if (!queue || queue.length === 0) return;
      if (!exclusiveHeld.has(name) && (sharedCounts.get(name) ?? 0) === 0) {
        const next = queue.shift();
        if (queue.length === 0) waiters.delete(name);
        next?.();
      }
    };
    Object.defineProperty(globalThis.navigator, 'locks', {
      configurable: true,
      writable: true,
      value: {
        request: async (
          name: string,
          opts: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
          cb: (lock: unknown) => Promise<unknown> | unknown,
        ) => {
          const mode = opts?.mode ?? 'exclusive';
          if (mode === 'exclusive') {
            if (exclusiveHeld.has(name) || (sharedCounts.get(name) ?? 0) > 0) {
              if (opts?.ifAvailable) return cb(null);
              await new Promise<void>((resolve) => {
                const queue = waiters.get(name) ?? [];
                queue.push(resolve);
                waiters.set(name, queue);
              });
            }
            exclusiveHeld.add(name);
            try {
              return await cb({ name, mode });
            } finally {
              exclusiveHeld.delete(name);
              notifyWaiters(name);
            }
          }
          sharedCounts.set(name, (sharedCounts.get(name) ?? 0) + 1);
          try {
            return await cb({ name, mode });
          } finally {
            const next = (sharedCounts.get(name) ?? 1) - 1;
            if (next <= 0) sharedCounts.delete(name);
            else sharedCounts.set(name, next);
            notifyWaiters(name);
          }
        },
      },
    });

    const tab1Registry = createDefaultRasterBrushRegistry();
    const tab2Registry = createDefaultRasterBrushRegistry();

    const v1 = await makePackArchive('cross', [{ id: 'pen', name: 'Cross Pen v1', pixel: 170 }]);
    const entryV1 = makeEntry('cross', '1.0.0', v1.sha256);
    const prep = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v1.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prep.ok) throw new Error('expected ok');
    expect((await installCatalogBrushPack(entryV1, prep.analysis, undefined, { registry: tab1Registry })).ok).toBe(true);

    // Tab 2 hydrates and starts a live stroke pinning the v1 brush asset (acquires shared per-asset lock)
    const tab2Resolver = new RasterTipResolver();
    await tab2Resolver.hydrateRegistry(tab2Registry);
    const penId = namespacedBrushId('catalog', 'cross', 'pen');
    const tab2Entry = tab2Registry.get(penId);
    expect(tab2Entry?.hostOp).toBe('dab');
    if (tab2Entry?.hostOp !== 'dab') throw new Error('expected dab');

    const tab2Tracker = new RasterBrushPinTracker();
    const releaseTab2Stroke = tab2Tracker.pin(createPinnedRasterStroke(tab2Entry, tab2Entry.preset));

    // Tab 1 updates the pack in-place with a brand-new tip binary (knowing NOTHING about Tab 2's local pin tracker!)
    const v2 = await makePackArchive('cross', [{ id: 'pen', name: 'Cross Pen v2', pixel: 230, size: 22 }]);
    const entryV2 = makeEntry('cross', '2.0.0', v2.sha256);
    const prepV2 = await analyzeCatalogBrushPack(entryV2, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v2.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV2.ok) throw new Error('expected v2 ok');
    expect((await installCatalogBrushPack(entryV2, prepV2.analysis, undefined, { registry: tab1Registry })).ok).toBe(true);

    // v1 tip binary MUST still exist while Tab 2 holds its shared per-asset lock
    expect(await readBrushAsset(v1.hashes.pen)).toBeDefined();
    expect(await readBrushAsset(v2.hashes.pen)).toBeDefined();

    // Once Tab 2 finishes its stroke, automatic lock-release retry MUST delete the obsolete v1 tip
    // WITHOUT any manual call to collectUnusedBrushAssets() (F7)!
    releaseTab2Stroke();
    for (let i = 0; i < 20; i++) {
      if ((await readBrushAsset(v1.hashes.pen)) === undefined) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await readBrushAsset(v1.hashes.pen)).toBeUndefined();
    expect(await readBrushAsset(v2.hashes.pen)).toBeDefined();

    // Removing the pack in Tab 1 also reconciles Tab 2's registry cleanly
    const removed = await removeCatalogBrushPack('cross', { registry: tab1Registry });
    expect(removed.gcDeleted).toBe(1);
    await tab2Resolver.hydrateRegistry(tab2Registry);
    expect(tab2Registry.get(penId)).toBeUndefined();
    expect(await readBrushAsset(v2.hashes.pen)).toBeUndefined();
  });

  it('coalesces GC retry when STORAGE_LOCK is busy across initial and pin-release sweeps (F7)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const sharedCounts = new Map<string, number>();
    const exclusiveHeld = new Set<string>();
    const waiters = new Map<string, Array<() => void>>();
    const notifyWaiters = (name: string) => {
      const queue = waiters.get(name);
      if (!queue || queue.length === 0) return;
      if (!exclusiveHeld.has(name) && (sharedCounts.get(name) ?? 0) === 0) {
        const next = queue.shift();
        if (queue.length === 0) waiters.delete(name);
        next?.();
      }
    };
    Object.defineProperty(globalThis.navigator, 'locks', {
      configurable: true,
      writable: true,
      value: {
        request: async (
          name: string,
          opts: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
          cb: (lock: unknown) => Promise<unknown> | unknown,
        ) => {
          const mode = opts?.mode ?? 'exclusive';
          if (mode === 'exclusive') {
            if (exclusiveHeld.has(name) || (sharedCounts.get(name) ?? 0) > 0) {
              if (opts?.ifAvailable) return cb(null);
              await new Promise<void>((resolve) => {
                const queue = waiters.get(name) ?? [];
                queue.push(resolve);
                waiters.set(name, queue);
              });
            }
            exclusiveHeld.add(name);
            try {
              return await cb({ name, mode });
            } finally {
              exclusiveHeld.delete(name);
              notifyWaiters(name);
            }
          }
          sharedCounts.set(name, (sharedCounts.get(name) ?? 0) + 1);
          try {
            return await cb({ name, mode });
          } finally {
            const next = (sharedCounts.get(name) ?? 1) - 1;
            if (next <= 0) sharedCounts.delete(name);
            else sharedCounts.set(name, next);
            notifyWaiters(name);
          }
        },
      },
    });

    const registry = createDefaultRasterBrushRegistry();
    const v1 = await makePackArchive('busy', [{ id: 'nib', name: 'Busy Nib v1', pixel: 145 }]);
    const entryV1 = makeEntry('busy', '1.0.0', v1.sha256);
    const prepV1 = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v1.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV1.ok) throw new Error('expected v1 ok');
    expect((await installCatalogBrushPack(entryV1, prepV1.analysis, undefined, { registry })).ok).toBe(true);

    const nibId = namespacedBrushId('catalog', 'busy', 'nib');
    const entry = registry.get(nibId);
    if (entry?.hostOp !== 'dab') throw new Error('expected dab');

    // Tab 2 pins the v1 asset, then Tab 1 updates to v2 replacing the tip binary
    const remoteTracker = new RasterBrushPinTracker();
    const releaseRemotePin = remoteTracker.pin(createPinnedRasterStroke(entry, entry.preset));

    const v2 = await makePackArchive('busy', [{ id: 'nib', name: 'Busy Nib v2', pixel: 215, size: 24 }]);
    const entryV2 = makeEntry('busy', '2.0.0', v2.sha256);
    const prepV2 = await analyzeCatalogBrushPack(entryV2, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v2.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV2.ok) throw new Error('expected v2 ok');
    expect((await installCatalogBrushPack(entryV2, prepV2.analysis, undefined, { registry })).ok).toBe(true);

    // Hold a simulated shared reader on STORAGE_LOCK across BOTH an explicit retryIfBusy sweep AND pin release!
    let releaseStorageReader!: () => void;
    const readerPromise = globalThis.navigator.locks.request(
      'toonop:brushes-storage',
      { mode: 'shared' },
      () =>
        new Promise<void>((resolve) => {
          releaseStorageReader = resolve;
        }),
    );

    const missedInitial = await collectUnusedBrushAssets(undefined, { retryIfBusy: true });
    expect(missedInitial).toEqual({ collected: false, deleted: 0 });

    // Schedule deferred GC on remoteTracker that also hits busy STORAGE_LOCK on release
    remoteTracker.scheduleDeferredGc(() => {
      void collectUnusedBrushAssets(() => remoteTracker.pinnedAssetHashes(), { retryIfBusy: true });
    });

    // Release remote pin while STORAGE_LOCK is STILL held by the shared reader
    releaseRemotePin();
    await new Promise((r) => setTimeout(r, 10));
    // Still blocked behind STORAGE_LOCK reader
    expect(await readBrushAsset(v1.hashes.nib)).toBeDefined();

    // Release STORAGE_LOCK reader -> coalesced retry runs automatically and deletes v1 tip binary!
    releaseStorageReader();
    await readerPromise;
    for (let i = 0; i < 20; i++) {
      if ((await readBrushAsset(v1.hashes.nib)) === undefined) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await readBrushAsset(v1.hashes.nib)).toBeUndefined();
    expect(await readBrushAsset(v2.hashes.nib)).toBeDefined();
  });
});
