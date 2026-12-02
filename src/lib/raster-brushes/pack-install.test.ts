import { afterEach, describe, expect, it } from 'bun:test';
import { BUILTIN_PLUGIN } from '../plugins/builtins';
import { PluginRegistry } from '../plugins/registry';
import { fakeIndexedDB, setIndexedDB, type Stores } from '../test-support/fake-idb';
import { BUILTIN_DAB_PRESETS, createDefaultRasterBrushRegistry } from './builtins';
import { BRUSH_PACK_CATALOG_SCHEMA, type BrushPackCatalogEntry } from './catalog';
import { encodeLosslessWebp } from './import/webp-codec';
import { encodePngRgba } from './import/png';
import { exportToonbrushPack } from './import/toonbrush';
import { analyzeBrushImportFiles } from './import/worker-core';
import { writeZip } from './import/zip';
import {
  analyzeCatalogBrushPack,
  deleteUserRasterBrush,
  duplicateRasterBrushAsUser,
  installCatalogBrushPack,
  isCustomRasterBrushEntry,
  namespacedBrushId,
  removeCatalogBrushPack,
  renameUserRasterBrush,
} from './pack-install';
import type { RasterBrushPresetBodyV1 } from './schema';
import {
  BRUSH_DB_VERSION,
  deleteBrushPreset,
  hashBrushAssetBytes,
  listInstalledBrushPacks,
  loadBrushPresets,
  readBrushAsset,
  resetBrushStoreConnection,
  saveBrushPreset,
  type StoredBrushAsset,
} from './store';

function makeBitmapPreset(id: string, name: string, assetHash: string): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id,
    engine: 'dab',
    engineVersion: 1,
    name,
    size: { default: 18, min: 1, max: 200 },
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

async function buildSampleToonbrush(
  presets: readonly { id: string; name: string; pixel: number }[],
): Promise<{ bytes: Uint8Array; sha256: string; assetHashes: string[] }> {
  const assetMap = new Map<string, StoredBrushAsset>();
  const bodies: RasterBrushPresetBodyV1[] = [];
  const assetHashes: string[] = [];

  for (const spec of presets) {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = spec.pixel;
      rgba[i + 1] = spec.pixel;
      rgba[i + 2] = spec.pixel;
      rgba[i + 3] = 255;
    }
    const webp = await encodeLosslessWebp(4, 4, rgba);
    const hash = await hashBrushAssetBytes(webp);
    assetMap.set(hash, { id: hash, mime: 'image/webp', bytes: webp, width: 4, height: 4 });
    assetHashes.push(hash);
    bodies.push(makeBitmapPreset(spec.id, spec.name, hash));
  }

  const bytes = await exportToonbrushPack(bodies, async (hash) => assetMap.get(hash), {
    packName: 'ink-pack',
  });
  const sha256 = await hashBrushAssetBytes(bytes);
  return { bytes, sha256, assetHashes };
}

function makeCatalogEntry(overrides: Partial<BrushPackCatalogEntry> = {}): BrushPackCatalogEntry {
  return {
    id: 'ink-pack',
    version: '1.0.0',
    schema: BRUSH_PACK_CATALOG_SCHEMA,
    name: 'Ink Pack',
    description: 'Inking brushes',
    url: 'https://brushes.example/packs/ink-pack.toonbrush',
    catalog: 'https://brushes.example/',
    ...overrides,
  };
}

afterEach(() => {
  resetBrushStoreConnection();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

describe('Data-only brush pack install from catalog (Seam 2, Task 1.2)', () => {
  it('downloads ArrayBuffer, verifies SHA-256, analyzes via Import Worker, and writes transactionally without executing JS', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const pack = await buildSampleToonbrush([
      { id: 'dab-soft-round', name: 'Pack Ink Pen', pixel: 220 },
      { id: 'dry-brush', name: 'Dry Brush', pixel: 140 },
    ]);

    const entry = makeCatalogEntry({ sha256: pack.sha256, size: pack.bytes.byteLength });
    const workerCalls: string[] = [];
    let arrayBufferCalled = false;
    let textCalled = false;

    const prepared = await analyzeCatalogBrushPack(entry, {
      fetch: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => {
          arrayBufferCalled = true;
          const copy = new Uint8Array(pack.bytes.byteLength);
          copy.set(pack.bytes);
          return copy.buffer;
        },
        text: async () => {
          textCalled = true;
          return '';
        },
      }),
      analyzeFiles: async (files, opts) => {
        workerCalls.push(...files.map((f) => f.name));
        return analyzeBrushImportFiles(files, opts);
      },
    });

    expect(arrayBufferCalled).toBe(true);
    expect(textCalled).toBe(false);
    expect(workerCalls).toEqual(['ink-pack.toonbrush']);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error('expected ok');
    expect(prepared.requiresPreview).toBe(false);
    expect(prepared.analysis.items).toHaveLength(2);

    const registry = createDefaultRasterBrushRegistry();
    const installed = await installCatalogBrushPack(entry, prepared.analysis, undefined, { registry });
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error('expected install ok');

    // Presets are namespaced so built-in `dab-soft-round` is never shadowed
    const expectedId1 = namespacedBrushId('catalog', 'ink-pack', 'dab-soft-round');
    const expectedId2 = namespacedBrushId('catalog', 'ink-pack', 'dry-brush');
    expect(expectedId1).toBe('catalog:ink-pack/dab-soft-round');
    expect(registry.get('dab-soft-round')?.builtin).toBe(true);
    expect(registry.get(expectedId1)?.hostOp).toBe('dab');
    expect(registry.get(expectedId1)?.source).toBe('catalog');
    expect(registry.get(expectedId2)?.hostOp).toBe('dab');

    // Stored transactionally in toonop-brushes and survives offline reload
    resetBrushStoreConnection();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const packs = await listInstalledBrushPacks();
    expect(packs).toHaveLength(1);
    expect(packs[0]).toMatchObject({ id: 'ink-pack', version: '1.0.0', name: 'Ink Pack' });

    const storedPresets = await loadBrushPresets();
    expect(storedPresets.map((p) => p.id).sort()).toEqual([expectedId1, expectedId2].sort());
    expect(storedPresets.every((p) => p.source === 'catalog' && p.packId === 'ink-pack')).toBe(true);
    expect(await readBrushAsset(pack.assetHashes[0])).toBeDefined();
    expect(await readBrushAsset(pack.assetHashes[1])).toBeDefined();

    // Source verification: data-only catalog & installer contain zero JS execution primitives
    const catalogSrc = await Bun.file(new URL('./catalog.ts', import.meta.url)).text();
    const installSrc = await Bun.file(new URL('./pack-install.ts', import.meta.url)).text();
    const stripComments = (code: string) =>
      code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const src of [catalogSrc, installSrc].map(stripComments)) {
      expect(src).not.toMatch(/\bimport\s*\(/);
      expect(src).not.toMatch(/\beval\s*\(/);
      expect(src).not.toMatch(/\bnew\s+Function\b/);
    }
  });

  it('rejects SHA-256 mismatch before worker analysis and writes nothing to storage', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const pack = await buildSampleToonbrush([{ id: 'pen', name: 'Pen', pixel: 200 }]);
    const entry = makeCatalogEntry({ sha256: 'f'.repeat(64) });
    let workerCalled = false;

    const prepared = await analyzeCatalogBrushPack(entry, {
      fetch: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => pack.bytes.slice().buffer,
      }),
      analyzeFiles: async (files, opts) => {
        workerCalled = true;
        return analyzeBrushImportFiles(files, opts);
      },
    });

    expect(prepared.ok).toBe(false);
    expect(workerCalled).toBe(false);
    expect(await listInstalledBrushPacks()).toEqual([]);
    expect(await loadBrushPresets()).toEqual([]);
  });

  it('flags requiresPreview for .bundle packs with Approximated / Tip recovered only items and installs only user-confirmed keys', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const bundleBytes = new Uint8Array(
      await Bun.file(new URL('./import/fixtures/krita-v50-mixed.bundle', import.meta.url)).arrayBuffer(),
    );
    const entry = makeCatalogEntry({
      id: 'krita-mixed',
      url: 'https://brushes.example/packs/krita-v50-mixed.bundle',
    });

    const prepared = await analyzeCatalogBrushPack(entry, {
      fetch: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => bundleBytes.slice().buffer,
      }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });

    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error('expected ok');
    expect(prepared.requiresPreview).toBe(true);
    // Nothing written before user confirms 5-status preview
    expect(await listInstalledBrushPacks()).toEqual([]);

    const installable = prepared.analysis.items.filter(
      (item) => item.preset && item.status !== 'missing-resources' && item.status !== 'unsupported-engine',
    );
    expect(installable.length).toBeGreaterThan(0);

    const chosenKeys = new Set([installable[0].key]);
    const registry = createDefaultRasterBrushRegistry();
    const installed = await installCatalogBrushPack(entry, prepared.analysis, chosenKeys, { registry });

    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error('expected ok');
    expect(installed.presets).toHaveLength(1);
    expect(installed.presets[0].packId).toBe('krita-mixed');
    expect(registry.get(installed.presets[0].id)).toBeDefined();

    // Removing the pack cleans up its entries
    const removed = await removeCatalogBrushPack('krita-mixed', { registry });
    expect(removed.removedPresetIds).toEqual([installed.presets[0].id]);
    expect(registry.get(installed.presets[0].id)).toBeUndefined();
    expect(await listInstalledBrushPacks()).toEqual([]);
  });

  it('rejects an incomplete update with missing-resources instead of deleting working v1 brushes (F1)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const v1 = await buildSampleToonbrush([
      { id: 'brush-a', name: 'Brush A', pixel: 120 },
      { id: 'brush-b', name: 'Brush B', pixel: 190 },
    ]);
    const entryV1 = makeCatalogEntry({ version: '1.0.0', sha256: v1.sha256 });
    const registry = createDefaultRasterBrushRegistry();

    const prep1 = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => v1.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prep1.ok) throw new Error('expected v1 ok');
    expect((await installCatalogBrushPack(entryV1, prep1.analysis, undefined, { registry })).ok).toBe(true);

    // Incoming v2 has valid Brush A, but Brush B has missing-resources
    const entryV2 = makeCatalogEntry({ version: '2.0.0' });
    const brokenV2Analysis = {
      items: [
        prep1.analysis.items[0],
        {
          ...prep1.analysis.items[1],
          status: 'missing-resources' as const,
          preset: undefined,
          missingResources: ['assets/missing.webp'],
          defaultSelected: false,
        },
      ],
      assets: prep1.analysis.assets,
      errors: [],
    };
    const resV2 = await installCatalogBrushPack(entryV2, brokenV2Analysis, undefined, { registry });
    expect(resV2.ok).toBe(false);

    // Working v1 version and BOTH Brush A and Brush B must remain intact
    const packs = await listInstalledBrushPacks();
    expect(packs[0]?.version).toBe('1.0.0');
    expect(registry.get(namespacedBrushId('catalog', 'ink-pack', 'brush-a'))).toBeDefined();
    expect(registry.get(namespacedBrushId('catalog', 'ink-pack', 'brush-b'))).toBeDefined();
  });

  it('cancels oversized streaming pack download before buffering entire payload (F3)', async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 100) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const entry = makeCatalogEntry({ size: 128 * 1024 });
    const res = await analyzeCatalogBrushPack(entry, {
      fetch: async () => ({ ok: true, status: 200, body }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    expect(res.ok).toBe(false);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(4);
  });

  it('uses stableOriginId for Krita .bundle entries so tip changes keep catalog identity (F6)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const bundleBytes = new Uint8Array(
      await Bun.file(new URL('./import/fixtures/krita-v50-mixed.bundle', import.meta.url)).arrayBuffer(),
    );
    const entry = makeCatalogEntry({
      id: 'krita-stable',
      url: 'https://brushes.example/packs/krita-v50-mixed.bundle',
    });
    const prepared = await analyzeCatalogBrushPack(entry, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => bundleBytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepared.ok) throw new Error('expected ok');

    const withStable = prepared.analysis.items.filter((i) => i.stableOriginId && i.preset);
    expect(withStable.length).toBeGreaterThan(0);
    // Stable origin ID is derived from bundle internal .kpp path, NOT tip asset hash
    for (const item of withStable) {
      if (item.preset?.tip.kind === 'bitmap') {
        expect(item.stableOriginId).not.toContain(item.preset.tip.assetHash.slice(0, 8));
      }
    }
  });

  it('rejects Krita bundle update when a manifest-listed .kpp payload is missing from the ZIP (F1)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));
    const registry = createDefaultRasterBrushRegistry();

    const enc = (s: string) => new TextEncoder().encode(s);
    const makeKpp = (name: string, diameter: number) =>
      encodePngRgba(2, 2, new Uint8ClampedArray(16).fill(200), {
        textChunks: [
          { kind: 'tEXt', keyword: 'version', text: '5.0' },
          {
            kind: 'iTXt',
            keyword: 'preset',
            text: `<Preset name="${name}" paintopid="paintbrush" version="5.0"><param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="${diameter}" ratio="1" hfade="1" vfade="1"/></Brush>]]></param></Preset>`,
          },
        ],
      });

    const kppA = await makeKpp('Brush A', 12);
    const kppB = await makeKpp('Brush B', 24);
    const manifest = `<?xml version="1.0"?>
      <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/A.kpp"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/B.kpp"/>
      </manifest:manifest>`;

    const bundleV1 = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(manifest), compress: true },
      { path: 'paintoppresets/A.kpp', bytes: kppA, compress: false },
      { path: 'paintoppresets/B.kpp', bytes: kppB, compress: false },
    ]);
    const entryV1 = makeCatalogEntry({
      id: 'krita-manifest',
      version: '1.0.0',
      url: 'https://brushes.example/km-v1.bundle',
      sha256: await hashBrushAssetBytes(bundleV1),
    });
    const prepV1 = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => bundleV1.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    expect(prepV1.ok).toBe(true);
    if (!prepV1.ok) return;
    expect((await installCatalogBrushPack(entryV1, prepV1.analysis, undefined, { registry })).ok).toBe(true);
    expect(await loadBrushPresets()).toHaveLength(2);

    // v2 lists BOTH A.kpp and B.kpp in manifest.xml, but omits B.kpp from the ZIP
    const bundleV2 = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(manifest), compress: true },
      { path: 'paintoppresets/A.kpp', bytes: kppA, compress: false },
    ]);
    const entryV2 = makeCatalogEntry({
      id: 'krita-manifest',
      version: '2.0.0',
      url: 'https://brushes.example/km-v2.bundle',
      sha256: await hashBrushAssetBytes(bundleV2),
    });
    const prepV2 = await analyzeCatalogBrushPack(entryV2, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => bundleV2.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    expect(prepV2.ok).toBe(true);
    if (!prepV2.ok) return;
    expect(prepV2.analysis.errors.length).toBeGreaterThan(0);

    const resV2 = await installCatalogBrushPack(entryV2, prepV2.analysis, undefined, { registry });
    expect(resV2.ok).toBe(false);
    // Both v1 brushes and v1 pack version must remain intact
    expect((await listInstalledBrushPacks())[0]?.version).toBe('1.0.0');
    expect(await loadBrushPresets()).toHaveLength(2);
  });

  it('preserves distinct brush identities for case-differing Krita paths across manifest reorders and rejects duplicate origins (F12)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));
    const registry = createDefaultRasterBrushRegistry();

    const enc = (s: string) => new TextEncoder().encode(s);
    const makeKpp = (name: string, diameter: number) =>
      encodePngRgba(2, 2, new Uint8ClampedArray(16).fill(200), {
        textChunks: [
          { kind: 'tEXt', keyword: 'version', text: '5.0' },
          {
            kind: 'iTXt',
            keyword: 'preset',
            text: `<Preset name="${name}" paintopid="paintbrush" version="5.0"><param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="${diameter}" ratio="1" hfade="1" vfade="1"/></Brush>]]></param></Preset>`,
          },
        ],
      });

    const upperKpp = await makeKpp('Upper Nib', 10);
    const lowerKpp = await makeKpp('Lower Nib', 40);

    const manifestV1 = `<?xml version="1.0"?>
      <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/Nib.kpp"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/nib.kpp"/>
      </manifest:manifest>`;
    const bundleV1 = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(manifestV1), compress: true },
      { path: 'paintoppresets/Nib.kpp', bytes: upperKpp, compress: false },
      { path: 'paintoppresets/nib.kpp', bytes: lowerKpp, compress: false },
    ]);
    const entryV1 = makeCatalogEntry({
      id: 'case-pack',
      version: '1.0.0',
      url: 'https://brushes.example/case-v1.bundle',
      sha256: await hashBrushAssetBytes(bundleV1),
    });
    const prepV1 = await analyzeCatalogBrushPack(entryV1, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => bundleV1.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV1.ok) throw new Error('expected v1 ok');
    expect((await installCatalogBrushPack(entryV1, prepV1.analysis, undefined, { registry })).ok).toBe(true);

    const upperId = namespacedBrushId('catalog', 'case-pack', 'paintoppresets/Nib.kpp');
    const lowerId = namespacedBrushId('catalog', 'case-pack', 'paintoppresets/nib.kpp');
    expect(upperId).not.toBe(lowerId);

    const storedV1 = new Map((await loadBrushPresets()).map((p) => [p.id, p]));
    expect(storedV1.get(upperId)?.preset.name).toBe('Upper Nib');
    expect(storedV1.get(lowerId)?.preset.name).toBe('Lower Nib');

    // v2 lists the SAME two files in REVERSED manifest order
    const manifestV2 = `<?xml version="1.0"?>
      <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/nib.kpp"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/Nib.kpp"/>
      </manifest:manifest>`;
    const bundleV2 = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(manifestV2), compress: true },
      { path: 'paintoppresets/nib.kpp', bytes: lowerKpp, compress: false },
      { path: 'paintoppresets/Nib.kpp', bytes: upperKpp, compress: false },
    ]);
    const entryV2 = makeCatalogEntry({
      id: 'case-pack',
      version: '2.0.0',
      url: 'https://brushes.example/case-v2.bundle',
      sha256: await hashBrushAssetBytes(bundleV2),
    });
    const prepV2 = await analyzeCatalogBrushPack(entryV2, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => bundleV2.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prepV2.ok) throw new Error('expected v2 ok');
    expect((await installCatalogBrushPack(entryV2, prepV2.analysis, undefined, { registry })).ok).toBe(true);

    const storedV2 = new Map((await loadBrushPresets()).map((p) => [p.id, p]));
    expect(storedV2.get(upperId)?.preset.name).toBe('Upper Nib');
    expect(storedV2.get(lowerId)?.preset.name).toBe('Lower Nib');

    // Genuinely duplicate origin IDs in a single pack MUST be rejected rather than suffixed in input order
    const dupManifest = `<?xml version="1.0"?>
      <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/Nib.kpp"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/Nib.kpp"/>
      </manifest:manifest>`;
    const dupBundle = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(dupManifest), compress: true },
      { path: 'paintoppresets/Nib.kpp', bytes: upperKpp, compress: false },
    ]);
    const dupEntry = makeCatalogEntry({
      id: 'dup-pack',
      version: '1.0.0',
      url: 'https://brushes.example/dup.bundle',
      sha256: await hashBrushAssetBytes(dupBundle),
    });
    const dupPrep = await analyzeCatalogBrushPack(dupEntry, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => dupBundle.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!dupPrep.ok) throw new Error('expected dup analysis ok');
    const dupCommit = await installCatalogBrushPack(dupEntry, dupPrep.analysis, undefined, { registry });
    expect(dupCommit.ok).toBe(false);
  });
});

describe('Custom raster brush rename and delete', () => {
  it('identifies only non-builtin user/import dab entries as custom brushes', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    const registry = createDefaultRasterBrushRegistry(pluginReg);

    // Built-in dab & geometry entries are NOT custom
    expect(isCustomRasterBrushEntry(registry.get('dab-soft-round'))).toBe(false);
    expect(isCustomRasterBrushEntry(registry.get('geometry:pencil'))).toBe(false);
    expect(isCustomRasterBrushEntry(undefined)).toBe(false);

    // Duplicated user brush IS custom
    const userCopy = await duplicateRasterBrushAsUser('dab-soft-round', {
      registry,
      name: 'My Soft Round',
    });
    expect(isCustomRasterBrushEntry(registry.get(userCopy.id))).toBe(true);

    // Imported dab brush IS custom
    registry.registerDab(makeBitmapPreset('import:imported-brush', 'Imported', 'a'.repeat(64)), {
      source: 'import',
    });
    expect(isCustomRasterBrushEntry(registry.get('import:imported-brush'))).toBe(true);

    // Catalog pack and plugin dab entries are NOT custom
    registry.registerDab(makeBitmapPreset('catalog:ink:nib', 'Pack Nib', 'b'.repeat(64)), {
      source: 'catalog',
      packId: 'ink',
    });
    registry.registerDab(makeBitmapPreset('plugin:p1:dab1', 'Plugin Brush', 'c'.repeat(64)), {
      source: 'plugin',
      pluginId: 'p1',
    });
    expect(isCustomRasterBrushEntry(registry.get('catalog:ink:nib'))).toBe(false);
    expect(isCustomRasterBrushEntry(registry.get('plugin:p1:dab1'))).toBe(false);
  });

  it('renames a custom user dab brush in place, persists to IndexedDB, and validates input', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const pack = await buildSampleToonbrush([
      { id: 'nib', name: 'Pack Nib', pixel: 210 },
    ]);
    const entry = makeCatalogEntry({ sha256: pack.sha256 });
    const registry = createDefaultRasterBrushRegistry();
    const prep = await analyzeCatalogBrushPack(entry, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => pack.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prep.ok) throw new Error('expected pack analysis ok');
    await installCatalogBrushPack(entry, prep.analysis, undefined, { registry });

    const packBrushId = namespacedBrushId('catalog', 'ink-pack', 'nib');
    const userCopy = await duplicateRasterBrushAsUser(packBrushId, {
      registry,
      name: 'Initial Copy',
    });
    const assetHash = pack.assetHashes[0];

    // Blank / whitespace-only rename is a no-op
    expect(await renameUserRasterBrush(userCopy.id, '   ', { registry })).toBeNull();
    expect(registry.get(userCopy.id)?.label).toBe('Initial Copy');

    // Valid rename trims whitespace and updates both registry and IndexedDB in place
    const renamed = await renameUserRasterBrush(userCopy.id, '  Renamed Ink  ', { registry });
    expect(renamed).not.toBeNull();
    expect(renamed?.id).toBe(userCopy.id);
    expect(renamed?.preset.name).toBe('Renamed Ink');
    expect(registry.get(userCopy.id)?.label).toBe('Renamed Ink');

    const storedAfter = (await loadBrushPresets()).find((p) => p.id === userCopy.id);
    expect(storedAfter?.preset.name).toBe('Renamed Ink');
    expect(await readBrushAsset(assetHash)).toBeDefined();

    // Preserves createdAt on transactional rename and refuses to resurrect a brush deleted in another tab
    const createdAtBefore = storedAfter!.createdAt;
    const renamedAgain = await renameUserRasterBrush(userCopy.id, 'Renamed Twice', { registry });
    expect(renamedAgain?.createdAt).toBe(createdAtBefore);

    await deleteBrushPreset(userCopy.id);
    // Registry is intentionally stale (still holds userCopy.id from this tab)
    expect(await renameUserRasterBrush(userCopy.id, 'Ghost Resurrection', { registry })).toBeNull();
    expect((await loadBrushPresets()).some((p) => p.id === userCopy.id)).toBe(false);
    expect(registry.get(userCopy.id)).toBeUndefined();

    // Non-custom brushes cannot be renamed
    await expect(renameUserRasterBrush('dab-soft-round', 'Hacked', { registry })).rejects.toThrow();
    await expect(renameUserRasterBrush(packBrushId, 'Hacked Pack', { registry })).rejects.toThrow();
    expect(registry.get('dab-soft-round')?.label).not.toBe('Hacked');
    expect(registry.get(packBrushId)?.label).toBe('Pack Nib');
  });

  it('deletes a custom user dab brush and runs pin-aware GC while refusing built-in or pack brushes', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const pack = await buildSampleToonbrush([
      { id: 'nib', name: 'Pack Nib', pixel: 195 },
    ]);
    const entry = makeCatalogEntry({ sha256: pack.sha256 });
    const registry = createDefaultRasterBrushRegistry();
    const prep = await analyzeCatalogBrushPack(entry, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => pack.bytes.slice().buffer }),
      analyzeFiles: (files, opts) => analyzeBrushImportFiles(files, opts),
    });
    if (!prep.ok) throw new Error('expected pack analysis ok');
    await installCatalogBrushPack(entry, prep.analysis, undefined, { registry });

    const packBrushId = namespacedBrushId('catalog', 'ink-pack', 'nib');
    const copyA = await duplicateRasterBrushAsUser(packBrushId, { registry, name: 'Copy A' });
    const copyB = await duplicateRasterBrushAsUser(packBrushId, { registry, name: 'Copy B' });
    const assetHash = pack.assetHashes[0];

    // Remove the catalog pack first so only Copy A and Copy B reference assetHash
    await removeCatalogBrushPack('ink-pack', { registry });
    expect(await readBrushAsset(assetHash)).toBeDefined();

    // Non-custom built-in brush cannot be deleted
    const builtinAttempt = await deleteUserRasterBrush('dab-soft-round', { registry });
    expect(builtinAttempt.deleted).toBe(false);
    expect(registry.get('dab-soft-round')).toBeDefined();

    // Delete Copy A -> assetHash still referenced by Copy B so gcDeleted === 0
    const delA = await deleteUserRasterBrush(copyA.id, { registry });
    expect(delA.deleted).toBe(true);
    expect(delA.gcDeleted).toBe(0);
    expect(registry.get(copyA.id)).toBeUndefined();
    expect((await loadBrushPresets()).some((p) => p.id === copyA.id)).toBe(false);
    expect(await readBrushAsset(assetHash)).toBeDefined();

    // Pin assetHash while deleting Copy B -> asset stays protected by pin
    const delBPinned = await deleteUserRasterBrush(copyB.id, {
      registry,
      pinnedAssetHashes: () => new Set([assetHash]),
    });
    expect(delBPinned.deleted).toBe(true);
    expect(registry.get(copyB.id)).toBeUndefined();
    expect(await readBrushAsset(assetHash)).toBeDefined();

    // Now create and delete another copy with no remaining references or pins -> asset GC removes it
    const standalone = await duplicateRasterBrushAsUser('dab-soft-round', { registry, name: 'Procedural Copy' });
    const delStandalone = await deleteUserRasterBrush(standalone.id, { registry });
    expect(delStandalone.deleted).toBe(true);
  });

  it('rejects stale rename and delete when another tab replaced the same brush ID with a different preset (F4, F9)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const registryA = createDefaultRasterBrushRegistry();
    const registryB = createDefaultRasterBrushRegistry();
    const sharedId = 'user:reused-slot';

    // Tab A & Tab B both see Soft Round copy (hardness 0.2) at sharedId
    const softPreset: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[0],
      id: sharedId,
      name: 'Soft Copy',
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 0.2,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };
    const savedSoft = await saveBrushPreset(softPreset, { source: 'user' });
    registryA.registerDab(savedSoft.preset, { source: 'user', revision: savedSoft.revision, label: savedSoft.preset.name });
    registryB.registerDab(savedSoft.preset, { source: 'user', revision: savedSoft.revision, label: savedSoft.preset.name });

    // Tab B deletes sharedId and creates a Hard Round brush (hardness 0.95) at the same ID
    await deleteBrushPreset(sharedId);
    const hardPreset: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[1],
      id: sharedId,
      name: 'Hard Replacement',
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 0.95,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };
    const savedHard = await saveBrushPreset(hardPreset, { source: 'user' });
    registryB.registerDab(savedHard.preset, { source: 'user', revision: savedHard.revision, label: savedHard.preset.name });
    expect(savedHard.revision).not.toBe(savedSoft.revision);

    // F4: Stale rename from Tab A MUST NOT overwrite Hard Replacement with Soft Copy
    const staleRename = await renameUserRasterBrush(sharedId, 'Stale Soft Rename', {
      registry: registryA,
      expectedRevision: savedSoft.revision,
    });
    expect(staleRename).toBeNull();
    const afterRenameStored = (await loadBrushPresets()).find((p) => p.id === sharedId);
    expect(afterRenameStored?.preset.name).toBe('Hard Replacement');
    expect(afterRenameStored?.preset.tip.kind === 'procedural' && afterRenameStored.preset.tip.hardness).toBe(0.95);
    expect(registryA.get(sharedId)?.label).toBe('Hard Replacement');

    // F9: Stale delete confirmation captured before replacement MUST NOT delete Hard Replacement
    const staleDelete = await deleteUserRasterBrush(sharedId, {
      registry: registryA,
      expectedRevision: savedSoft.revision,
    });
    expect(staleDelete.deleted).toBe(false);
    const afterDeleteStored = (await loadBrushPresets()).find((p) => p.id === sharedId);
    expect(afterDeleteStored?.revision).toBe(savedHard.revision);
    expect(afterDeleteStored?.preset.name).toBe('Hard Replacement');

    // F4 + F9 identical-content replacement (same ID and SAME content revision, new instance/recordToken)
    const copyId = 'user:identical-recreation';
    const copyPreset: RasterBrushPresetBodyV1 = { ...softPreset, id: copyId, name: 'Recreated Copy' };
    const savedCopy1 = await saveBrushPreset(copyPreset, { source: 'user' });
    const staleCopyReg = createDefaultRasterBrushRegistry();
    staleCopyReg.registerDab(savedCopy1.preset, {
      source: 'user',
      revision: savedCopy1.revision,
      recordToken: savedCopy1.recordToken,
      label: savedCopy1.preset.name,
    });

    await deleteBrushPreset(copyId);
    const savedCopy2 = await saveBrushPreset(copyPreset, { source: 'user' });
    expect(savedCopy2.revision).toBe(savedCopy1.revision);
    expect(savedCopy2.recordToken).toBeTruthy();
    expect(savedCopy2.recordToken).not.toBe(savedCopy1.recordToken);

    // Stale rename with same ID & revision MUST NOT rename recreated copy
    const staleIdenticalRename = await renameUserRasterBrush(copyId, 'Renamed By Stale Tab', {
      registry: staleCopyReg,
      expectedRevision: savedCopy1.revision,
      expectedRecordToken: savedCopy1.recordToken,
    });
    expect(staleIdenticalRename).toBeNull();
    expect((await loadBrushPresets()).find((p) => p.id === copyId)?.preset.name).toBe('Recreated Copy');

    // Stale delete with same ID & revision MUST NOT delete recreated copy
    const staleIdenticalDelete = await deleteUserRasterBrush(copyId, {
      registry: staleCopyReg,
      expectedRevision: savedCopy1.revision,
      expectedRecordToken: savedCopy1.recordToken,
    });
    expect(staleIdenticalDelete.deleted).toBe(false);
    expect((await loadBrushPresets()).find((p) => p.id === copyId)?.recordToken).toBe(savedCopy2.recordToken);

    // Legacy tokenless brush (recordToken: undefined): even if registry refreshes while dialog is open,
    // an explicitly captured absent identity (null) rejects replacement that now bears a token
    const legacyId = 'user:legacy-tokenless';
    const legacyPreset: RasterBrushPresetBodyV1 = { ...softPreset, id: legacyId, name: 'Legacy Copy' };
    const savedWithRev = await saveBrushPreset(legacyPreset, { source: 'user' });
    const legacyStored = {
      id: savedWithRev.id,
      revision: savedWithRev.revision,
      source: 'user' as const,
      createdAt: 1234567,
      updatedAt: 1234567,
      preset: legacyPreset,
    };
    const presetsStore = stores.get('presets') ?? new Map<string, unknown>();
    presetsStore.set(legacyId, legacyStored);
    stores.set('presets', presetsStore);

    const legacyStaleReg = createDefaultRasterBrushRegistry();
    legacyStaleReg.registerDab(legacyPreset, {
      source: 'user',
      revision: savedWithRev.revision,
      label: legacyPreset.name,
    });
    const capturedLegacyRevision = legacyStaleReg.get(legacyId)!.hostOp === 'dab'
      ? (legacyStaleReg.get(legacyId) as { revision: string }).revision
      : undefined;
    const capturedLegacyToken = (legacyStaleReg.get(legacyId) as { recordToken?: string }).recordToken ?? null;
    expect(capturedLegacyToken).toBeNull();

    // Another tab deletes legacy record, saves identical replacement (now with recordToken), and first tab refreshes registry
    await deleteBrushPreset(legacyId);
    const savedReplacement = await saveBrushPreset(legacyPreset, { source: 'user' });
    expect(savedReplacement.recordToken).toBeTruthy();
    legacyStaleReg.registerDab(savedReplacement.preset, {
      source: 'user',
      revision: savedReplacement.revision,
      recordToken: savedReplacement.recordToken,
      label: savedReplacement.preset.name,
    });

    const staleLegacyRename = await renameUserRasterBrush(legacyId, 'Renamed Legacy After Refresh', {
      registry: legacyStaleReg,
      expectedRevision: capturedLegacyRevision,
      expectedRecordToken: capturedLegacyToken,
    });
    expect(staleLegacyRename).toBeNull();
    expect((await loadBrushPresets()).find((p) => p.id === legacyId)?.preset.name).toBe('Legacy Copy');

    const staleLegacyDelete = await deleteUserRasterBrush(legacyId, {
      registry: legacyStaleReg,
      expectedRevision: capturedLegacyRevision,
      expectedRecordToken: capturedLegacyToken,
    });
    expect(staleLegacyDelete.deleted).toBe(false);
    expect((await loadBrushPresets()).find((p) => p.id === legacyId)?.recordToken).toBe(savedReplacement.recordToken);
  });
});
