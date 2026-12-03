import { afterEach, describe, expect, it } from 'bun:test';
import { fakeIndexedDB, setIndexedDB, type Stores } from '../test-support/fake-idb';
import { createErrorLog } from '../ui/error-log';
import { PLUGIN_API, type Plugin, type PluginRasterBrush } from './contract';
import { installFromFile, updateInstalled } from './install';
import { PluginRegistry } from './registry';
import { exportToonbrushPack, importToonbrushPack } from '../raster-brushes/import/toonbrush';
import { createDefaultRasterBrushRegistry } from '../raster-brushes/builtins';
import { addLayer, createDocument, replaceRasterCel } from '../model/operations';
import { parseDraft } from '../draft/restore';
import { encodeLosslessWebp } from '../raster-brushes/import/webp-codec';
import { duplicateRasterBrushAsUser, namespacedBrushId } from '../raster-brushes/pack-install';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import {
  BRUSH_DB_VERSION,
  hashBrushAssetBytes,
  loadBrushPresets,
  readBrushAsset,
  resetBrushStoreConnection,
} from '../raster-brushes/store';
import { RasterTipResolver } from '../raster-brushes/tip-resolver';

function makeProceduralPreset(id: string, name: string): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id,
    engine: 'dab',
    engineVersion: 1,
    name,
    size: { default: 16, min: 1, max: 200 },
    tip: {
      kind: 'procedural',
      shape: 'circle',
      hardness: 0.7,
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.12,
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

async function makeBitmapBrushAsset(): Promise<{ bytes: Uint8Array; hash: string }> {
  const rgba = new Uint8ClampedArray(4 * 4 * 4);
  rgba.fill(255);
  const bytes = await encodeLosslessWebp(4, 4, rgba);
  const hash = await hashBrushAssetBytes(bytes);
  return { bytes, hash };
}

afterEach(() => {
  resetBrushStoreConnection();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

describe('Declarative Plugin.rasterBrushes (Seam 3, Tasks 2.1 & 2.2)', () => {
  it('registers a plugin bringing ONLY rasterBrushes without bumping api: 1, namespaces IDs, and resolves plugin tip assets', async () => {
    expect(PLUGIN_API).toBe(1);

    const { bytes, hash } = await makeBitmapBrushAsset();
    const bitmapPreset: RasterBrushPresetBodyV1 = {
      ...makeProceduralPreset('dab-soft-round', 'Plugin Chalk'),
      tip: {
        kind: 'bitmap',
        assetHash: hash,
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };

    const plugin: Plugin = {
      id: 'studio.ink',
      api: 1,
      rasterBrushes: {
        chalk: {
          label: { ru: 'Мел плагина', en: 'Plugin Chalk' },
          category: { ru: 'Текстуры', en: 'Textures' },
          preset: bitmapPreset,
          assets: { [hash]: bytes },
        },
      },
    };

    const pluginRegistry = new PluginRegistry();
    expect(pluginRegistry.register(plugin)).toBeNull();
    expect(pluginRegistry.holds('studio.ink')).toBe(true);
    expect(pluginRegistry.rasterBrushes()).toHaveLength(1);

    const expectedId = namespacedBrushId('plugin', 'studio.ink', 'chalk');
    expect(expectedId).toBe('plugin:studio.ink/chalk');

    const rasterRegistry = createDefaultRasterBrushRegistry(pluginRegistry);
    rasterRegistry.syncPluginRasterBrushes(pluginRegistry.rasterBrushes());

    // Built-in `dab-soft-round` stays untouched; plugin brush is registered under its namespaced ID
    expect(rasterRegistry.get('dab-soft-round')?.builtin).toBe(true);
    const entry = rasterRegistry.get(expectedId);
    expect(entry?.hostOp).toBe('dab');
    expect(entry?.source).toBe('plugin');
    expect(entry?.pluginId).toBe('studio.ink');
    expect(entry?.label).toBe('Мел плагина');

    // RasterTipResolver resolves the plugin's embedded Uint8Array asset
    const resolver = new RasterTipResolver({
      readAsset: async () => undefined,
      readPluginAsset: (h) => pluginRegistry.rasterBrushAsset(h),
      decode: async () => ({ width: 4, height: 4, rgba: new Uint8ClampedArray(4 * 4 * 4).fill(255) }),
    });
    if (entry?.hostOp !== 'dab') throw new Error('expected dab');
    const ready = await resolver.ensureReady(entry.preset);
    expect(ready.ok).toBe(true);

    // Contract `api: 1` MUST NOT declare `rasterEngines`
    const contractSrc = await Bun.file(new URL('./contract.ts', import.meta.url)).text();
    expect(contractSrc).not.toContain('rasterEngines');
  });

  it('accepts valid wash + dynamics.opacity and rejects invalid rasterBrushes (unknown engine, invalid size) to failures & Alt+L log', () => {
    const log = createErrorLog();
    const warnings: unknown[][] = [];
    const fakeConsole = {
      error: () => {},
      warn: (...args: unknown[]) => warnings.push(args),
    };
    const fakeWin = { addEventListener: () => {} };
    log.watch(fakeWin, fakeConsole);

    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => fakeConsole.warn(...args);
    try {
      const validPreset = makeProceduralPreset('good', 'Good Brush');
      const unknownEngine = { ...makeProceduralPreset('bad-eng', 'Bad'), engine: 'watercolor' } as unknown as RasterBrushPresetBodyV1;
      const washWithOpacity: RasterBrushPresetBodyV1 = {
        ...makeProceduralPreset('good-wash', 'Wash Dyn Opacity'),
        paint: { mode: 'wash', op: 'normal', opacity: 0.6, flow: 0.5 },
        dynamics: {
          opacity: {
            combine: 'multiply',
            strength: 1,
            bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
          },
        },
      };
      const badSizePreset = {
        ...makeProceduralPreset('bad-size', 'Bad Size'),
        size: { default: 0, min: 10, max: 5 },
      } as unknown as RasterBrushPresetBodyV1;

      const plugin: Plugin = {
        id: 'studio.mixed',
        api: 1,
        rasterBrushes: {
          good: { label: 'Хорошая кисть', preset: validPreset },
          goodWash: { label: 'Wash с opacity', preset: washWithOpacity },
          badEng: { label: 'Чужой движок', preset: unknownEngine },
          badSize: { label: 'Битый размер', preset: badSizePreset },
        } as Record<string, PluginRasterBrush>,
      };

      const pluginRegistry = new PluginRegistry();
      expect(pluginRegistry.register(plugin)).toBeNull();
      expect(pluginRegistry.rasterBrushes().map((b) => b.originId)).toEqual(['good', 'goodWash']);
      expect(pluginRegistry.failures.filter((f) => f.id === 'studio.mixed')).toHaveLength(2);
      expect(log.lines.some((line) => line.includes('studio.mixed') && line.includes('badEng'))).toBe(true);
      expect(log.lines.some((line) => line.includes('studio.mixed') && line.includes('badSize'))).toBe(true);
    } finally {
      console.warn = origWarn;
    }
  });

  it('removing a plugin removes its picker entries while keeping independent source:user copies and their tip assets intact', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const { bytes, hash } = await makeBitmapBrushAsset();
    const bitmapPreset: RasterBrushPresetBodyV1 = {
      ...makeProceduralPreset('marker', 'Plugin Marker'),
      tip: {
        kind: 'bitmap',
        assetHash: hash,
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };

    const pluginRegistry = new PluginRegistry();
    expect(
      pluginRegistry.register({
        id: 'studio.markers',
        api: 1,
        rasterBrushes: {
          marker: {
            label: 'Маркер плагина',
            preset: bitmapPreset,
            assets: { [hash]: bytes },
          },
        },
      }),
    ).toBeNull();

    const rasterRegistry = createDefaultRasterBrushRegistry(pluginRegistry);
    rasterRegistry.syncPluginRasterBrushes(pluginRegistry.rasterBrushes());
    const pluginBrushId = namespacedBrushId('plugin', 'studio.markers', 'marker');
    expect(rasterRegistry.get(pluginBrushId)).toBeDefined();

    // User saves an independent copy (`source: 'user'`) of the plugin brush
    const userCopy = await duplicateRasterBrushAsUser(pluginBrushId, {
      registry: rasterRegistry,
      readPluginAsset: (h) => pluginRegistry.rasterBrushAsset(h),
      name: 'Мой маркер',
    });
    expect(userCopy.source).toBe('user');
    expect(userCopy.id).not.toBe(pluginBrushId);
    expect(rasterRegistry.get(userCopy.id)?.source).toBe('user');

    // Now remove the plugin
    pluginRegistry.remove('studio.markers');
    rasterRegistry.syncPluginRasterBrushes(pluginRegistry.rasterBrushes());

    // Plugin entry is gone, plugin asset memory is gone, user copy & persisted tip remain intact
    expect(rasterRegistry.get(pluginBrushId)).toBeUndefined();
    expect(pluginRegistry.rasterBrushAsset(hash)).toBeUndefined();
    expect(rasterRegistry.get(userCopy.id)?.source).toBe('user');

    // Reload offline from toonop-brushes: user copy and its tip bytes are still durable
    resetBrushStoreConnection();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));
    const stored = await loadBrushPresets();
    expect(stored.map((p) => p.id)).toContain(userCopy.id);
    expect((await readBrushAsset(hash))?.bytes).toEqual(bytes);

    // Baked raster drawings stay completely intact and independent of the removed plugin
    const doc = createDocument();
    const bakedHash = 'c'.repeat(64);
    const rasterLayerIdx = addLayer(doc, doc.layers.length, false, 'raster');
    replaceRasterCel(doc, rasterLayerIdx, 0, { hash: bakedHash, x: 0, y: 0, width: 640, height: 360 });
    const reopened = parseDraft(structuredClone(doc));
    expect(reopened?.layers[rasterLayerIdx]?.frames[0]?.raster?.hash).toBe(bakedHash);
  });

  it('rejects plugin update with mismatched SHA-256 or invalid raster brush while keeping working v1 plugin intact (F2)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const { bytes, hash } = await makeBitmapBrushAsset();
    const goodBitmapPreset: RasterBrushPresetBodyV1 = {
      ...makeProceduralPreset('ink', 'Plugin Ink v1'),
      tip: {
        kind: 'bitmap',
        assetHash: hash,
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };
    const wrongHash = 'e'.repeat(64);
    const badHashPreset: RasterBrushPresetBodyV1 = {
      ...goodBitmapPreset,
      name: 'Plugin Ink v2 Bad Hash',
      tip: {
        kind: 'bitmap',
        assetHash: wrongHash,
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };

    const manifests: Record<string, Plugin> = {
      v1: {
        id: 'studio.upd',
        api: 1,
        name: 'Studio Upd',
        version: '1.0.0',
        tools: {
          'upd-tool': { label: 'Tool', title: 'Tool', key: '', icon: '<path d="M0 0"/>' },
        },
        rasterBrushes: {
          ink: { label: 'Ink v1', preset: goodBitmapPreset, assets: { [hash]: bytes } },
        },
      },
      v2BadHash: {
        id: 'studio.upd',
        api: 1,
        name: 'Studio Upd',
        version: '2.0.0',
        tools: {
          'upd-tool': { label: 'Tool v2', title: 'Tool v2', key: '', icon: '<path d="M0 0"/>' },
        },
        rasterBrushes: {
          ink: { label: 'Ink v2', preset: badHashPreset, assets: { [wrongHash]: bytes } },
        },
      },
    };

    const pluginRegistry = new PluginRegistry();
    const ports = {
      fetch: async () => ({ ok: true, status: 200, text: async () => 'v2BadHash' }),
      evaluate: async (code: string) => ({ default: manifests[code] }),
    };

    // Install valid v1
    expect(await installFromFile('v1', pluginRegistry, ports)).toBeNull();
    expect(pluginRegistry.rasterBrushes()[0]?.label).toBe('Ink v1');

    // Attempt update with mismatched SHA-256 (even though v2 has a valid tool!) -> MUST abort swap
    const err = await installFromFile('v2BadHash', pluginRegistry, ports);
    expect(err).not.toBeNull();
    expect(pluginRegistry.rasterBrushes()[0]?.label).toBe('Ink v1');
    expect(pluginRegistry.tool('upd-tool')?.label).toBe('Tool');
    expect(typeof updateInstalled).toBe('function');
  });

  it('rejects plugin updates with empty-object label, unresolved locale key, or malformed rasterBrushes map while accepting valid localized labels (F2)', async () => {
    const stores: Stores = new Map();
    setIndexedDB(fakeIndexedDB(stores, BRUSH_DB_VERSION));

    const brushA = makeProceduralPreset('brush-a', 'Brush A');
    const brushB = makeProceduralPreset('brush-b', 'Brush B');

    const manifests: Record<string, unknown> = {
      v1: {
        id: 'studio.labels',
        api: 1,
        name: 'Studio Labels',
        version: '1.0.0',
        rasterBrushes: {
          a: { label: 'Brush A v1', preset: brushA },
          b: { label: 'Brush B v1', preset: brushB },
        },
      },
      v2EmptyLabelObj: {
        id: 'studio.labels',
        api: 1,
        name: 'Studio Labels',
        version: '2.0.0',
        rasterBrushes: {
          a: { label: {}, preset: brushA },
          b: { label: 'Brush B v2', preset: brushB },
        },
      },
      v2MissingLocaleKey: {
        id: 'studio.labels',
        api: 1,
        name: 'Studio Labels',
        version: '2.0.0',
        locales: { en: { brushes: { b: 'Brush B Localized' } } },
        rasterBrushes: {
          a: { label: { t: 'brushes.missing' }, preset: brushA },
          b: { label: { t: 'brushes.b' }, preset: brushB },
        },
      },
      v2MalformedMap: {
        id: 'studio.labels',
        api: 1,
        name: 'Studio Labels',
        version: '2.0.0',
        tools: {
          'fallback-tool': { label: 'Tool', title: 'Tool', key: '', icon: '<path d="M0 0"/>' },
        },
        rasterBrushes: ['not-a-map'],
      },
      v2ValidLocalized: {
        id: 'studio.labels',
        api: 1,
        name: 'Studio Labels',
        version: '2.0.0',
        locales: { en: { brushes: { a: 'Brush A Localized', b: 'Brush B Localized' } } },
        rasterBrushes: {
          a: { label: { t: 'brushes.a' }, preset: brushA },
          b: { label: { t: 'brushes.b' }, preset: brushB },
        },
      },
      v3ColonKey: {
        id: 'studio.labels',
        api: 1,
        name: 'Studio Labels',
        version: '3.0.0',
        locales: { en: { 'brush:ink': 'Colon Ink', 'brush:wash': 'Colon Wash' } },
        rasterBrushes: {
          a: { label: { t: 'brush:ink' }, preset: brushA },
          b: { label: { t: 'brush:wash' }, preset: brushB },
        },
      },
      v4CrossNsAttempt: {
        id: 'studio.labels',
        api: 1,
        name: 'Studio Labels',
        version: '4.0.0',
        locales: { en: { ok: 'Ok Brush' } },
        rasterBrushes: {
          a: { label: { t: 'translation:editor.save' }, preset: brushA },
          b: { label: { t: 'ok' }, preset: brushB },
        },
      },
    };

    const pluginRegistry = new PluginRegistry();
    const ports = {
      fetch: async () => ({ ok: true, status: 200, text: async () => '' }),
      evaluate: async (code: string) => ({ default: manifests[code] }),
    };

    expect(await installFromFile('v1', pluginRegistry, ports)).toBeNull();
    expect(pluginRegistry.rasterBrushes().map((b) => b.label)).toEqual(['Brush A v1', 'Brush B v1']);

    // Empty `{}` label on one brush must abort the entire update and keep BOTH v1 brushes
    expect(await installFromFile('v2EmptyLabelObj', pluginRegistry, ports)).not.toBeNull();
    expect(pluginRegistry.rasterBrushes().map((b) => b.label)).toEqual(['Brush A v1', 'Brush B v1']);

    // Missing `{ t: 'brushes.missing' }` key must abort the update and keep BOTH v1 brushes
    expect(await installFromFile('v2MissingLocaleKey', pluginRegistry, ports)).not.toBeNull();
    expect(pluginRegistry.rasterBrushes().map((b) => b.label)).toEqual(['Brush A v1', 'Brush B v1']);

    // Malformed `rasterBrushes` array must abort the update in strict mode
    expect(await installFromFile('v2MalformedMap', pluginRegistry, ports)).not.toBeNull();
    expect(pluginRegistry.rasterBrushes().map((b) => b.label)).toEqual(['Brush A v1', 'Brush B v1']);

    // Valid `{ t: ... }` labels backed by candidate manifest.locales succeed cleanly
    expect(await installFromFile('v2ValidLocalized', pluginRegistry, ports)).toBeNull();
    expect(pluginRegistry.rasterBrushes().map((b) => b.label)).toEqual(['Brush A Localized', 'Brush B Localized']);

    // Colon separator-bearing keys in plugin's own locale bundle resolve identically in staging & registration
    expect(await installFromFile('v3ColonKey', pluginRegistry, ports)).toBeNull();
    expect(pluginRegistry.rasterBrushes().map((b) => b.label)).toEqual(['Colon Ink', 'Colon Wash']);

    // Cross-namespace key attempt fails in staging & preserves BOTH v3 brushes intact
    expect(await installFromFile('v4CrossNsAttempt', pluginRegistry, ports)).not.toBeNull();
    expect(pluginRegistry.rasterBrushes().map((b) => b.label)).toEqual(['Colon Ink', 'Colon Wash']);
  });

  it('exports a mixed batch containing a plugin bitmap brush whose asset lives only in PluginRegistry (F8)', async () => {
    const { bytes, hash } = await makeBitmapBrushAsset();
    const bitmapPreset: RasterBrushPresetBodyV1 = {
      ...makeProceduralPreset('plg-tip', 'Plugin Export Brush'),
      tip: {
        kind: 'bitmap',
        assetHash: hash,
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };

    const pluginRegistry = new PluginRegistry();
    expect(
      pluginRegistry.register({
        id: 'studio.exp',
        api: 1,
        rasterBrushes: {
          tip: { label: 'Plugin Export Brush', preset: bitmapPreset, assets: { [hash]: bytes } },
        },
      }),
    ).toBeNull();

    const rasterRegistry = createDefaultRasterBrushRegistry(pluginRegistry);
    const entry = rasterRegistry.get(namespacedBrushId('plugin', 'studio.exp', 'tip'));
    expect(entry?.hostOp).toBe('dab');
    if (entry?.hostOp !== 'dab') throw new Error('expected dab');

    const exported = await exportToonbrushPack(
      [entry.preset],
      async (h) => {
        const pluginBytes = pluginRegistry.rasterBrushAsset(h);
        if (pluginBytes && (await hashBrushAssetBytes(pluginBytes)) === h) {
          return { id: h, mime: 'image/webp', bytes: pluginBytes };
        }
        return undefined;
      },
      { packName: 'mixed-export' },
    );
    const reimported = await importToonbrushPack('mixed-export.toonbrush', exported);
    expect(reimported.items).toHaveLength(1);
    expect(reimported.items[0]?.status).toBe('supported');
    expect(reimported.assets[hash]?.bytes).toEqual(bytes);
  });

  it('keeps saved plugin:* rasterBrushId pending until installed plugins finish loading (F9)', async () => {
    const stateSrc = await Bun.file(new URL('../ui/editor-state.svelte.ts', import.meta.url)).text();
    expect(stateSrc).toContain('private pluginsLoaded = false;');
    expect(stateSrc).toContain("if (requested.startsWith('plugin:') && !this.pluginsLoaded");
    expect(stateSrc).toContain('this.pluginsLoaded = true;');
    expect(stateSrc).toContain('this.resolvePendingHydratedBrush();');
  });
});
