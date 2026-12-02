import { afterEach, describe, expect, it } from 'bun:test';
import { fakeIndexedDB, setIndexedDB, type Stores } from '../test-support/fake-idb';
import { createDefaultRasterBrushRegistry } from './builtins';
import { BRUSH_PACK_CATALOG_SCHEMA, type BrushPackCatalogEntry } from './catalog';
import { encodeLosslessWebp } from './import/webp-codec';
import { encodePngRgba } from './import/png';
import { exportToonbrushPack } from './import/toonbrush';
import { analyzeBrushImportFiles } from './import/worker-core';
import { writeZip } from './import/zip';
import {
  analyzeCatalogBrushPack,
  installCatalogBrushPack,
  namespacedBrushId,
  removeCatalogBrushPack,
} from './pack-install';
import type { RasterBrushPresetBodyV1 } from './schema';
import {
  BRUSH_DB_VERSION,
  hashBrushAssetBytes,
  listInstalledBrushPacks,
  loadBrushPresets,
  readBrushAsset,
  resetBrushStoreConnection,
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
