import { describe, expect, it } from 'bun:test';
import corePlugin from '../../core-plugin';
import { BUILTIN_PLUGIN } from '../plugins/builtins';
import { brushOfType } from '../plugins/brush-types';
import { plugins } from '../plugins';
import { PluginRegistry } from '../plugins/registry';
import { PLUGIN_API } from '../plugins/contract';
import { BUILTIN_DAB_PRESETS, DEFAULT_RASTER_BRUSH_ID, createDefaultRasterBrushRegistry } from './builtins';
import type { RasterBrushPresetBodyV1, StoredRasterBrushPreset } from './schema';
import {
  isDabEntryCompatibleWithTool,
  mapGeometryToolSelection,
  planRasterBrushActivation,
  planRestoredRasterBrush,
  rememberRasterBrushSelection,
  resolveLayerSwitchRasterBrush,
  resolveRestoredRasterBrushId,
  shouldActivateHydratedRasterBrush,
  syncRasterBrushForBrushType,
  syncRasterBrushForToolChange,
  type RasterBrushToolMemory,
} from './selection';
import { isRasterTool } from '../ui/panels';
import { RasterTipResolver } from './tip-resolver';

function makeBitmapPreset(id: string, assetHash: string): RasterBrushPresetBodyV1 {
  return {
    ...BUILTIN_DAB_PRESETS[0],
    id,
    name: id,
    tip: {
      kind: 'bitmap',
      assetHash,
      colorMode: 'alpha',
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
  };
}

describe('raster brush selection synchronization (F1)', () => {
  it('maps Multator, Oldschool (`old`), core tools, and plugin primitives from picker to real brushOfType twins', () => {
    expect(mapGeometryToolSelection('pencil')).toEqual({ tool: 'pencil', brushType: 'normal' });
    expect(mapGeometryToolSelection('eraser')).toEqual({ tool: 'eraser', brushType: 'normal' });
    expect(mapGeometryToolSelection('multator-pencil')).toEqual({ tool: 'pencil', brushType: 'multator' });
    expect(mapGeometryToolSelection('multator-eraser')).toEqual({ tool: 'eraser', brushType: 'multator' });
    expect(mapGeometryToolSelection('oldschool')).toEqual({ tool: 'pencil', brushType: 'old' });
    expect(mapGeometryToolSelection('oldschool-eraser')).toEqual({ tool: 'eraser', brushType: 'old' });
    expect(mapGeometryToolSelection('feather')).toEqual({ tool: 'feather' });
    expect(mapGeometryToolSelection('pixel')).toEqual({ tool: 'pixel' });
    expect(mapGeometryToolSelection('custom-ink')).toEqual({ tool: 'custom-ink' as never });

    // Verify against the REAL studio plugin registry (`corePlugin` registers `old` and `multator`)
    const hadCore = plugins.tool('oldschool') !== undefined;
    if (!hadCore) plugins.register(corePlugin, { builtin: true });
    try {
      for (const toolId of ['pencil', 'eraser', 'multator-pencil', 'multator-eraser', 'oldschool', 'oldschool-eraser', 'feather', 'pixel'] as const) {
        const mapped = mapGeometryToolSelection(toolId);
        const resolved = mapped.brushType ? brushOfType(mapped.tool, mapped.brushType) : mapped.tool;
        expect(resolved).toBe(toolId);
      }
    } finally {
      if (!hadCore) plugins.remove(corePlugin.id);
    }
  });

  it('prevents toolbar eraser or pen-eraser flip from painting with a non-erase dab preset', () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    pluginReg.register({
      id: 'ext.custom',
      api: PLUGIN_API,
      tools: {
        pixel: {
          label: 'Pixel',
          title: 'Pixel',
          key: '',
          icon: 'pixel',
          stroke: {
            kind: 'pencil',
            descriptor: ({ width, color }: { width: number; color: string }) => ({ kind: 'pencil', geometry: 'pixel', width, color }),
          },
        },
        'multator-pencil': {
          label: 'Multator Pencil',
          title: 'Multator Pencil',
          key: '',
          icon: 'pencil',
          stroke: {
            kind: 'pencil',
            descriptor: ({ width, color }: { width: number; color: string }) => ({ kind: 'pencil', geometry: 'multator', width, color }),
          },
        },
        'oldschool-eraser': {
          label: 'Oldschool Eraser',
          title: 'Oldschool Eraser',
          key: '',
          icon: 'eraser',
          stroke: {
            kind: 'eraser',
            descriptor: ({ width }: { width: number }) => ({ kind: 'eraser', geometry: 'contour', width }),
          },
        },
        'custom-ink': {
          label: 'Custom Ink',
          title: 'Custom Ink',
          key: '',
          icon: 'pencil',
          stroke: {
            kind: 'pencil',
            descriptor: ({ width, color }: { width: number; color: string }) => ({ kind: 'pencil', geometry: 'smooth', width, color }),
          },
        },
      },
    });
    const registry = createDefaultRasterBrushRegistry(pluginReg);
    const memory: RasterBrushToolMemory = {
      lastPaintId: DEFAULT_RASTER_BRUSH_ID,
      lastEraseId: 'geometry:eraser',
    };

    // Soft Round active, then toolbar Eraser selected -> MUST switch to eraser brush, never keep dab-soft-round
    const afterEraser = syncRasterBrushForToolChange('eraser', 'dab-soft-round', 'normal', memory, registry);
    expect(afterEraser).toBe('geometry:eraser');
    expect(isDabEntryCompatibleWithTool(registry.get('dab-soft-round'), 'eraser')).toBe(false);
    expect(isDabEntryCompatibleWithTool(registry.get('dab-soft-eraser'), 'eraser')).toBe(true);
    expect(isDabEntryCompatibleWithTool(registry.get('dab-soft-eraser'), 'pencil')).toBe(false);

    // User explicitly selects dab-soft-eraser -> remembered for next eraser switch
    rememberRasterBrushSelection(registry.get('dab-soft-eraser')!, memory);
    const backToPencil = syncRasterBrushForToolChange('pencil', 'dab-soft-eraser', 'normal', memory, registry);
    expect(backToPencil).toBe('dab-soft-round');
    const backToEraser = syncRasterBrushForToolChange('eraser', backToPencil, 'normal', memory, registry);
    expect(backToEraser).toBe('dab-soft-eraser');

    // Selecting feather, pixel, or a plugin primitive updates rasterBrushId to geometry:<tool>
    expect(syncRasterBrushForToolChange('feather', 'dab-soft-round', 'normal', memory, registry)).toBe('geometry:feather');
    expect(syncRasterBrushForToolChange('pixel', 'dab-soft-round', 'normal', memory, registry)).toBe('geometry:pixel');
    expect(syncRasterBrushForToolChange('custom-ink' as never, 'dab-soft-round', 'normal', memory, registry)).toBe('geometry:custom-ink');

    // Help tool (`pipette`) preserves current raster brush
    expect(syncRasterBrushForToolChange('pipette', 'dab-wash-marker', 'normal', memory, registry)).toBe('dab-wash-marker');

    // BrushType sync updates geometry pencil/eraser variants cleanly
    expect(syncRasterBrushForBrushType('multator', 'geometry:pencil', registry)).toBe('geometry:multator-pencil');
    expect(syncRasterBrushForBrushType('old', 'geometry:eraser', registry)).toBe('geometry:oldschool-eraser');
    expect(syncRasterBrushForBrushType('multator', 'dab-soft-round', registry)).toBe('dab-soft-round');
  });

  it('preserves a saved custom rasterBrushId across delayed brush hydration and only falls back if still missing after hydration (F2)', async () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    const registry = createDefaultRasterBrushRegistry(pluginReg);

    // Draft opens BEFORE async IndexedDB hydration completes
    const beforeHydration = resolveRestoredRasterBrushId('user-custom-watercolor', registry, false);
    expect(beforeHydration.brushId).toBe('user-custom-watercolor');
    expect(beforeHydration.pendingHydrationId).toBe('user-custom-watercolor');

    // Hydration finishes and registers `user-custom-watercolor`
    const customPreset: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[0],
      id: 'user-custom-watercolor',
      name: 'Watercolor',
    };
    const resolver = new RasterTipResolver({
      loadPresets: async () => [{
        id: customPreset.id,
        revision: 'rev-wc',
        source: 'user',
        createdAt: 1000,
        updatedAt: 1000,
        preset: customPreset,
      }],
    });
    await resolver.hydrateRegistry(registry);
    expect(resolver.hydrated).toBe(true);

    // Re-resolving after hydration keeps the custom brush!
    const afterHydrationFound = resolveRestoredRasterBrushId(beforeHydration.pendingHydrationId!, registry, resolver.hydrated);
    expect(afterHydrationFound).toEqual({ brushId: 'user-custom-watercolor', pendingHydrationId: null });

    // An actually deleted preset falls back ONLY once hydration is complete
    const afterHydrationMissing = resolveRestoredRasterBrushId('deleted-custom-brush', registry, resolver.hydrated);
    expect(afterHydrationMissing).toEqual({ brushId: DEFAULT_RASTER_BRUSH_ID, pendingHydrationId: null });
  });

  it('activates shelf-hidden raster tools like Pixel atomically via planRasterBrushActivation (F1)', () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    pluginReg.register(corePlugin, { builtin: true });
    const registry = createDefaultRasterBrushRegistry(pluginReg);

    // Pixel is hidden on the default desktop Toonop shelf, yet isRasterTool('pixel') is true -> picker activates it cleanly!
    const pixelEntry = registry.get('geometry:pixel')!;
    expect(pixelEntry).toBeDefined();
    expect(planRasterBrushActivation(pixelEntry, isRasterTool)).toEqual({ ok: true, tool: 'pixel', brushType: undefined });

    const oldEntry = registry.get('geometry:oldschool')!;
    expect(planRasterBrushActivation(oldEntry, isRasterTool)).toEqual({ ok: true, tool: 'pencil', brushType: 'old' });

    // An ineligible tool returns { ok: false } so caller leaves both tool and rasterBrushId untouched
    expect(planRasterBrushActivation(pixelEntry, () => false)).toEqual({ ok: false });

    // Draft round-trip restoration: reopening a draft with `geometry:pixel` on a raster layer
    // activates `pixel` atomically even though Pixel sits on the hidden shelf in default desktop layout!
    expect(planRestoredRasterBrush('pixel', 'geometry:pixel', true, registry, true, isRasterTool)).toEqual({
      brushId: 'geometry:pixel',
      pendingHydrationId: null,
      activateTool: 'pixel',
      brushType: undefined,
    });
    // Non-brush tool like `bucket` stays preserved while restoring `rasterBrushId`
    expect(planRestoredRasterBrush('bucket', 'geometry:pixel', true, registry, true, isRasterTool)).toEqual({
      brushId: 'geometry:pixel',
      pendingHydrationId: null,
    });

    // F17: returning to a raster layer after switching through a vector layer restores
    // `dab-soft-eraser` (even if Eraser is hidden on the shelf) and `geometry:pixel` atomically
    expect(planRestoredRasterBrush('eraser', 'dab-soft-eraser', true, registry, true, isRasterTool)).toEqual({
      brushId: 'dab-soft-eraser',
      pendingHydrationId: null,
      activateTool: 'eraser',
      brushType: undefined,
    });

    const memory: RasterBrushToolMemory = { lastPaintId: DEFAULT_RASTER_BRUSH_ID, lastEraseId: 'dab-soft-eraser' };
    // F17a: raster -> raster switch retains shelf-hidden Pixel and Soft Eraser
    expect(resolveLayerSwitchRasterBrush({
      wasRaster: true,
      isRaster: true,
      currentTool: 'pixel',
      fallbackTool: 'pencil',
      prevLastRasterTool: 'pixel',
      currentBrushId: 'geometry:pixel',
      currentBrushType: 'normal',
      memory,
      registry,
      hydrated: true,
      isEligibleRasterTool: isRasterTool,
    })).toEqual({
      tool: 'pixel',
      brushId: 'geometry:pixel',
      preserveBrushId: true,
      pendingHydrationFallbackTool: null,
    });

    // F17b: first raster visit (prevLastRasterTool === null) after reopening a draft saved on
    // a vector layer with `dab-soft-eraser` selected activates `eraser` so `isDabBrushActive` is true!
    const firstVisit = resolveLayerSwitchRasterBrush({
      wasRaster: false,
      isRaster: true,
      currentTool: 'pencil',
      fallbackTool: 'pencil',
      prevLastRasterTool: null,
      currentBrushId: 'dab-soft-eraser',
      currentBrushType: 'normal',
      memory,
      registry,
      hydrated: true,
      isEligibleRasterTool: isRasterTool,
    });
    expect(firstVisit).toEqual({
      tool: 'eraser',
      brushType: undefined,
      brushId: 'dab-soft-eraser',
      preserveBrushId: true,
      pendingHydrationFallbackTool: null,
    });
    expect(isDabEntryCompatibleWithTool(registry.get(firstVisit.brushId), firstVisit.tool)).toBe(true);

    // F17c: first raster visit with default brush keeps shared vector drawing tool (`feather`) and syncs brushId
    expect(resolveLayerSwitchRasterBrush({
      wasRaster: false,
      isRaster: true,
      currentTool: 'feather',
      fallbackTool: 'feather',
      prevLastRasterTool: null,
      currentBrushId: DEFAULT_RASTER_BRUSH_ID,
      currentBrushType: 'normal',
      memory,
      registry,
      hydrated: true,
      isEligibleRasterTool: isRasterTool,
    })).toEqual({
      tool: 'feather',
      brushId: 'geometry:feather',
      preserveBrushId: true,
      pendingHydrationFallbackTool: null,
    });

    // F17d: draft saved on vector layer with Feather + custom IndexedDB eraser enters raster BEFORE hydration,
    // then switches to a second raster layer BEFORE hydration finishes: pending fallback tool MUST survive!
    const deferredEnter = resolveLayerSwitchRasterBrush({
      wasRaster: false,
      isRaster: true,
      currentTool: 'feather',
      fallbackTool: 'feather',
      prevLastRasterTool: null,
      currentBrushId: 'custom-soft-eraser',
      currentBrushType: 'normal',
      memory,
      registry,
      hydrated: false,
      isEligibleRasterTool: isRasterTool,
    });
    expect(deferredEnter).toEqual({
      tool: 'feather',
      brushId: 'custom-soft-eraser',
      preserveBrushId: true,
      pendingHydrationFallbackTool: 'feather',
    });
    const afterSecondRasterLayer = resolveLayerSwitchRasterBrush({
      wasRaster: true,
      isRaster: true,
      currentTool: deferredEnter.tool,
      fallbackTool: 'feather',
      prevLastRasterTool: 'feather',
      currentBrushId: deferredEnter.brushId,
      currentBrushType: 'normal',
      pendingHydrationFallbackTool: deferredEnter.pendingHydrationFallbackTool,
      memory,
      registry,
      hydrated: false,
      isEligibleRasterTool: isRasterTool,
    });
    expect(afterSecondRasterLayer.pendingHydrationFallbackTool).toBe('feather');
    expect(shouldActivateHydratedRasterBrush(true, 'feather', afterSecondRasterLayer.pendingHydrationFallbackTool)).toBe(true);
    // Deliberate switch to `bucket` while waiting for hydration is NOT overridden
    expect(shouldActivateHydratedRasterBrush(true, 'bucket', afterSecondRasterLayer.pendingHydrationFallbackTool)).toBe(false);
  });

  it('preserves valid preset IDs with surrounding whitespace during restoration and deferred hydration (F15)', () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    const registry = createDefaultRasterBrushRegistry(pluginReg);
    const spacedId = ' custom-brush ';
    const spacedPreset: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[0],
      id: spacedId,
      name: 'Spaced Custom',
    };

    // Before hydration: preserves exact ID including surrounding whitespace
    const before = resolveRestoredRasterBrushId(spacedId, registry, false);
    expect(before).toEqual({ brushId: spacedId, pendingHydrationId: spacedId });

    // Register valid spaced preset, then restore after hydration -> exact match!
    expect(registry.registerDab(spacedPreset, { source: 'user' }).ok).toBe(true);
    const after = resolveRestoredRasterBrushId(spacedId, registry, true);
    expect(after).toEqual({ brushId: spacedId, pendingHydrationId: null });

    // Whitespace-only ID still falls back safely
    expect(resolveRestoredRasterBrushId('   ', registry, true)).toEqual({
      brushId: DEFAULT_RASTER_BRUSH_ID,
      pendingHydrationId: null,
    });
  });
});

describe('RasterTipResolver hydration and bounded tip resolution (F2)', () => {
  it('hydrates stored IndexedDB presets into registry and resolves bitmap tips through TipBitmapCache', async () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    const registry = createDefaultRasterBrushRegistry(pluginReg);
    const hash = 'a'.repeat(64);
    const bitmapPreset = makeBitmapPreset('saved-leaf', hash);
    const stored: StoredRasterBrushPreset = {
      id: bitmapPreset.id,
      revision: 'rev-1',
      source: 'user',
      createdAt: 1000,
      updatedAt: 1000,
      preset: bitmapPreset,
    };

    const rawBytes = new Uint8Array([1, 2, 3, 4]);
    const decodedPixels = new Uint8ClampedArray(4 * 4 * 4).fill(200);
    let changeCount = 0;

    const resolver = new RasterTipResolver({
      deviceMemory: 2,
      loadPresets: async () => [stored],
      readAsset: async (h) => h === hash ? { id: hash, hash, mime: 'image/png', bytes: rawBytes, width: 4, height: 4, byteLength: 4, createdAt: 1000 } : undefined,
      decode: async () => ({ width: 4, height: 4, rgba: decodedPixels }),
      onChange: () => { changeCount++; },
    });

    const loaded = await resolver.hydrateRegistry(registry);
    expect(loaded).toBe(1);
    expect(registry.get('saved-leaf')?.hostOp).toBe('dab');

    // Initial synchronous resolve kicks off async decode
    const first = resolver.resolve(bitmapPreset);
    expect(first.status).toBe('loading');

    const ready = await resolver.ensureReady(bitmapPreset);
    expect(ready.ok).toBe(true);
    if (ready.ok) {
      expect(ready.tipPixels?.width).toBe(4);
      expect(ready.tipPixels?.rgba[3]).toBe(200);
    }

    // Subsequent synchronous resolve hits cache directly
    const second = resolver.resolve(bitmapPreset);
    expect(second.status).toBe('ready');
    expect(changeCount).toBeGreaterThanOrEqual(2);
  });

  it('surfaces missing or corrupt tip assets explicitly instead of silently returning ready', async () => {
    const missingHash = 'b'.repeat(64);
    const missingPreset = makeBitmapPreset('broken-tip', missingHash);
    const resolver = new RasterTipResolver({
      readAsset: async () => undefined,
      loadPresets: async () => [],
    });

    const res = await resolver.ensureReady(missingPreset);
    expect(res).toEqual({ ok: false, reason: 'missing' });
    expect(resolver.resolve(missingPreset)).toEqual({ status: 'missing', assetHash: missingHash });
  });

  it('downsamples each pipe strip frame independently without bleeding neighboring frame colors on low-tier cache (F13)', async () => {
    const hash = 'c'.repeat(64);
    const pipePreset: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[0],
      id: 'pipe-3-colors',
      name: 'Pipe 3 Colors',
      tip: {
        kind: 'pipe',
        assetHash: hash,
        frameCount: 3,
        select: 'incremental',
        colorMode: 'rgba',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    };
    // 900x300 horizontal pipe strip: frame 0 = pure red, frame 1 = pure green, frame 2 = pure blue
    const srcW = 900;
    const srcH = 300;
    const strip = new Uint8ClampedArray(srcW * srcH * 4);
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const i = (y * srcW + x) * 4;
        if (x < 300) {
          strip[i] = 255; strip[i + 1] = 0; strip[i + 2] = 0; strip[i + 3] = 255;
        } else if (x < 600) {
          strip[i] = 0; strip[i + 1] = 255; strip[i + 2] = 0; strip[i + 3] = 255;
        } else {
          strip[i] = 0; strip[i + 1] = 0; strip[i + 2] = 255; strip[i + 3] = 255;
        }
      }
    }

    const resolver = new RasterTipResolver({
      deviceMemory: 2, // 512px maxDimension cap forces downsampling of 900x300 strip
      readAsset: async () => ({ id: hash, hash, mime: 'image/png', bytes: new Uint8Array([1]), width: srcW, height: srcH, byteLength: 1, createdAt: 1000 }),
      decode: async () => ({ width: srcW, height: srcH, rgba: strip }),
      loadPresets: async () => [],
    });

    const ready = await resolver.ensureReady(pipePreset);
    expect(ready.ok).toBe(true);
    if (!ready.ok || !ready.tipPixels) throw new Error('expected pipe tipPixels');
    const { width, height, rgba } = ready.tipPixels;
    // Output width MUST be an exact multiple of 3 and <= 512
    expect(width % 3).toBe(0);
    expect(width).toBeLessThanOrEqual(512);
    const frameW = width / 3;
    // Check EVERY pixel in every frame — zero cross-frame color bleed!
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < frameW; x++) {
        const rIdx = (y * width + x) * 4;
        const gIdx = (y * width + (frameW + x)) * 4;
        const bIdx = (y * width + (frameW * 2 + x)) * 4;
        expect([rgba[rIdx], rgba[rIdx + 1], rgba[rIdx + 2], rgba[rIdx + 3]]).toEqual([255, 0, 0, 255]);
        expect([rgba[gIdx], rgba[gIdx + 1], rgba[gIdx + 2], rgba[gIdx + 3]]).toEqual([0, 255, 0, 255]);
        expect([rgba[bIdx], rgba[bIdx + 1], rgba[bIdx + 2], rgba[bIdx + 3]]).toEqual([0, 0, 255, 255]);
      }
    }
  });
});
