import { describe, expect, it } from 'bun:test';
import corePlugin from '../../core-plugin';
import { BUILTIN_PLUGIN } from '../plugins/builtins';
import { PLUGIN_API } from '../plugins/contract';
import { PluginRegistry } from '../plugins/registry';
import { t } from '../i18n';
import { setLanguageSource } from '../i18n-core';
import { BASIC_RASTER_BRUSH_IDS, BUILTIN_DAB_PRESETS, createDefaultRasterBrushRegistry } from '../raster-brushes/builtins';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { RasterTipResolver } from '../raster-brushes/tip-resolver';
import { isDabEntryCompatibleWithTool, planRasterBrushFormActivation, planRestoredRasterBrush, syncRasterBrushForToolChange } from '../raster-brushes/selection';
import {
  buildRasterBrushCategories,
  buildRasterBrushForms,
  filterRasterBrushForms,
  isRasterBrushCategoryId,
  loadRecentBrushIds,
  loadSelectedBrushCategory,
  pushRecentBrushId,
  removeRecentBrushId,
  resolveActiveFormId,
  saveSelectedBrushCategory,
} from './raster-brush-library';

function makeCustomDab(id: string, name: string): RasterBrushPresetBodyV1 {
  return {
    ...BUILTIN_DAB_PRESETS[0],
    id,
    name,
  };
}

function createFullRegistry() {
  const pluginReg = new PluginRegistry();
  pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
  pluginReg.register(corePlugin, { builtin: true });
  return { pluginReg, registry: createDefaultRasterBrushRegistry(pluginReg) };
}

describe('raster-brush-library model', () => {
  it('shows the starter brush names in the editor language', () => {
    const { registry } = createFullRegistry();
    const starterIds = ['dab-soft-round', 'dab-hard-round', 'dab-wash-marker'];
    const starterLabels = () => buildRasterBrushForms(registry.list(), 'pencil')
      .filter((form) => starterIds.includes(form.id))
      .map((form) => form.label);

    try {
      setLanguageSource(() => 'ru');
      expect(starterLabels()).toEqual(['Мягкая круглая кисть', 'Жёсткая круглая кисть', 'Полупрозрачный маркер']);
      setLanguageSource(() => 'en');
      expect(starterLabels()).toEqual(['Soft Round', 'Hard Round', 'Wash Marker']);
    } finally {
      setLanguageSource(() => undefined);
    }
  });

  it('finds a starter brush by its Russian and English names in the Russian editor', () => {
    const { registry } = createFullRegistry();
    try {
      setLanguageSource(() => 'ru');
      const forms = buildRasterBrushForms(registry.list(), 'pencil');
      for (const query of ['мягкая круглая', 'soft round']) {
        const matches = filterRasterBrushForms(forms, { category: 'all', query, recentIds: [] });
        expect(matches.map((form) => form.id)).toEqual(['dab-soft-round']);
      }
    } finally {
      setLanguageSource(() => undefined);
    }
  });

  it('offers four additional basic paint brushes without installing a pack', () => {
    const { registry } = createFullRegistry();
    const forms = filterRasterBrushForms(buildRasterBrushForms(registry.list(), 'pencil'), {
      category: 'basic', query: '', recentIds: [],
    });
    expect(forms.map((form) => form.id)).toEqual(expect.arrayContaining([
      BASIC_RASTER_BRUSH_IDS.airbrush, BASIC_RASTER_BRUSH_IDS.graphite,
      BASIC_RASTER_BRUSH_IDS.inkPen, BASIC_RASTER_BRUSH_IDS.chalk,
    ]));
  });

  it('offers ordinary dab brushes in Blur and remembers the paint and smudge choices independently', () => {
    const { registry } = createFullRegistry();
    const entries = registry.list();
    const forms = buildRasterBrushForms(entries, 'blur');
    const paintForms = buildRasterBrushForms(entries, 'pencil').filter((form) => form.hostOp === 'dab');
    expect(forms.map((form) => form.id)).toEqual(paintForms.map((form) => form.id));
    expect(forms.some((form) => form.id === BASIC_RASTER_BRUSH_IDS.blur)).toBe(false);
    const chalk = forms.find((form) => form.id === BASIC_RASTER_BRUSH_IDS.chalk)!;
    expect(isDabEntryCompatibleWithTool(chalk.entry, 'blur')).toBe(true);
    expect(planRasterBrushFormActivation(chalk.entry, 'blur', () => true)).toEqual({ ok: true, tool: 'blur' });
    const memory = { lastPaintId: 'dab-hard-round', lastEraseId: 'geometry:eraser' };
    const selectedBlur = syncRasterBrushForToolChange('blur', 'dab-hard-round', 'normal', memory, registry, 'pencil');
    expect(selectedBlur).toBe('dab-soft-round');
    const paint = syncRasterBrushForToolChange('pencil', chalk.id, 'normal', memory, registry, 'blur');
    expect(paint).toBe('dab-hard-round');
    expect(syncRasterBrushForToolChange('blur', paint, 'normal', memory, registry, 'pencil')).toBe(chalk.id);
  });

  it('opens a draft saved with the old Blur preset in Blur with the ordinary soft round brush', () => {
    const { registry } = createFullRegistry();
    expect(planRestoredRasterBrush('pencil', BASIC_RASTER_BRUSH_IDS.blur, true, registry, true, () => true))
      .toMatchObject({ brushId: 'dab-soft-round', activateTool: 'blur' });
  });

  it('retains a saved custom blur preset and offers it in Blur', () => {
    const { registry } = createFullRegistry();
    const builtin = BUILTIN_DAB_PRESETS.find((brush) => brush.id === BASIC_RASTER_BRUSH_IDS.blur)!;
    const custom = { ...builtin, id: 'my-blur', name: 'My Blur', stroke: { ...builtin.stroke, spacing: 0.3 } };
    registry.registerDab(custom, { source: 'user' });
    expect(planRestoredRasterBrush('pencil', custom.id, true, registry, true, () => true))
      .toMatchObject({ brushId: custom.id, activateTool: 'blur' });
    expect(buildRasterBrushForms(registry.list(), 'blur').some((form) => form.id === custom.id)).toBe(true);
  });

  it('keeps an older imported dab-blur preset available under its saved selection', async () => {
    const { registry } = createFullRegistry();
    const legacy = makeCustomDab('dab-blur', 'My soft pencil');
    const resolver = new RasterTipResolver({
      loadPresets: async () => [{ id: legacy.id, source: 'import', preset: legacy, revision: 'legacy' }],
    });
    await resolver.hydrateRegistry(registry);
    const forms = buildRasterBrushForms(registry.list(), 'pencil');
    expect(forms.find((form) => form.id === resolveActiveFormId('dab-blur', forms))?.label).toBe('My soft pencil');
    expect(buildRasterBrushForms(registry.list(), 'blur').find((form) => form.id === 'dab-blur')?.label).toBe('My soft pencil');
  });

  it('deduplicates paint/erase pairs and exposes unified brush forms for pencil and eraser', () => {
    const { registry } = createFullRegistry();
    const entries = registry.list();

    const pencilForms = buildRasterBrushForms(entries, 'pencil');
    const eraserForms = buildRasterBrushForms(entries, 'eraser');

    // Built-in dab forms appear once (no duplicate dab-soft-eraser)
    const pencilIds = pencilForms.map((f) => f.id);
    const eraserIds = eraserForms.map((f) => f.id);
    expect(pencilIds).toContain('dab-soft-round');
    expect(pencilIds).toContain('dab-hard-round');
    expect(pencilIds).toContain('dab-wash-marker');
    expect(pencilIds).not.toContain('dab-soft-eraser');

    expect(eraserIds).toContain('dab-soft-round');
    expect(eraserIds).toContain('dab-hard-round');
    expect(eraserIds).toContain('dab-wash-marker');
    expect(eraserIds).not.toContain('dab-soft-eraser');

    // Classic geometry forms map to the active tool's twin with unified labels
    expect(pencilIds).toContain('geometry:pencil');
    expect(pencilIds).toContain('geometry:multator-pencil');
    expect(pencilIds).toContain('geometry:oldschool');
    expect(pencilIds).not.toContain('geometry:eraser');
    expect(pencilIds).not.toContain('geometry:multator-eraser');
    expect(pencilIds).not.toContain('geometry:oldschool-eraser');

    expect(eraserIds).toContain('geometry:eraser');
    expect(eraserIds).toContain('geometry:multator-eraser');
    expect(eraserIds).toContain('geometry:oldschool-eraser');
    expect(eraserIds).not.toContain('geometry:pencil');
    expect(eraserIds).not.toContain('geometry:multator-pencil');
    expect(eraserIds).not.toContain('geometry:oldschool');

    // Non-brush tools (feather, pixel) are excluded from the brush form list
    expect(pencilIds).not.toContain('geometry:feather');
    expect(pencilIds).not.toContain('geometry:pixel');
    expect(eraserIds).not.toContain('geometry:feather');
    expect(eraserIds).not.toContain('geometry:pixel');

    // Unified labels match brush_type i18n
    expect(pencilForms.find((f) => f.id === 'geometry:pencil')?.label).toBe(t('brush_type.normal.label'));
    expect(eraserForms.find((f) => f.id === 'geometry:eraser')?.label).toBe(t('brush_type.normal.label'));
    expect(eraserForms.find((f) => f.id === 'geometry:multator-eraser')?.label).toBe(t('brush_type.multator.label'));
    expect(eraserForms.find((f) => f.id === 'geometry:oldschool-eraser')?.label).toBe(t('brush_type.oldschool.label'));

    // Preview tool IDs on eraser classic forms point to the paint twin so strokes draw visibly
    expect(eraserForms.find((f) => f.id === 'geometry:eraser')?.previewToolId).toBe('pencil');
    expect(eraserForms.find((f) => f.id === 'geometry:multator-eraser')?.previewToolId).toBe('multator-pencil');
    expect(eraserForms.find((f) => f.id === 'geometry:oldschool-eraser')?.previewToolId).toBe('oldschool');

    // Resolves legacy dab-soft-eraser to dab-soft-round
    expect(resolveActiveFormId('dab-soft-eraser', eraserForms)).toBe('dab-soft-round');
    expect(resolveActiveFormId('dab-wash-marker', eraserForms)).toBe('dab-wash-marker');
  });

  it('includes user, imported, catalog pack, and plugin brushes and builds dynamic categories', () => {
    const { pluginReg, registry } = createFullRegistry();
    pluginReg.register({
      id: 'ext.ink',
      api: PLUGIN_API,
      tools: {
        'ink-pen': {
          label: 'Ink Pen',
          title: 'Ink Pen',
          key: '',
          icon: '<path />',
          stroke: {
            kind: 'pencil',
            descriptor: ({ width, color }: { width: number; color: string }) => ({ kind: 'pencil', geometry: 'smooth', width, color }),
          },
        },
      },
      rasterBrushes: {
        'plugin-chalk': {
          label: 'Plugin Chalk',
          preset: makeCustomDab('plugin:ext.ink/plugin-chalk', 'Plugin Chalk'),
        },
      },
    });
    registry.syncPluginPrimitives(pluginReg.tools());
    registry.syncPluginRasterBrushes(pluginReg.rasterBrushes());
    registry.registerDab(makeCustomDab('user-sketch', 'My Sketch'), { source: 'user' });
    registry.registerDab(makeCustomDab('imp-charcoal', 'Charcoal'), { source: 'import', tags: ['grain', 'sketch'] });
    registry.registerDab(makeCustomDab('cat-watercolor', 'Watercolor'), {
      source: 'catalog',
      packId: 'pack-wet',
    });

    const forms = buildRasterBrushForms(registry.list(), 'pencil');
    const cats = buildRasterBrushCategories(forms, ['user-sketch'], new Map([['pack-wet', 'Wet Media']]));

    expect(cats.slice(0, 5).map((c) => c.id)).toEqual(['recent', 'all', 'basic', 'classic', 'custom']);
    expect(cats.slice(0, 5).map((c) => c.icon)).toEqual(['clock', 'gallery', 'brush', 'pencil', 'bookmark']);
    expect(cats.some((c) => c.id === 'pack:pack-wet' && c.label === 'Wet Media' && c.icon === 'archive')).toBe(true);
    expect(cats.some((c) => c.id === 'plugin' && c.icon === 'tools')).toBe(true);

    // Search ignores category and matches label, id, or tags case-insensitively
    expect(filterRasterBrushForms(forms, { category: 'classic', query: 'grain', recentIds: [] }).map((f) => f.id)).toEqual(['imp-charcoal']);
    expect(filterRasterBrushForms(forms, { category: 'basic', query: 'chalk', recentIds: [] }).map((f) => f.id)).toEqual([BASIC_RASTER_BRUSH_IDS.chalk, 'plugin:ext.ink/plugin-chalk']);

    // Category filtering without query
    expect(filterRasterBrushForms(forms, { category: 'basic', query: '', recentIds: [] }).map((f) => f.id)).toEqual([
      'dab-soft-round',
      'dab-hard-round',
      'dab-wash-marker',
      BASIC_RASTER_BRUSH_IDS.airbrush,
      BASIC_RASTER_BRUSH_IDS.graphite,
      BASIC_RASTER_BRUSH_IDS.inkPen,
      BASIC_RASTER_BRUSH_IDS.chalk,
    ]);
    expect(filterRasterBrushForms(forms, { category: 'custom', query: '', recentIds: [] }).map((f) => f.id)).toEqual([
      'user-sketch',
      'imp-charcoal',
    ]);
    expect(filterRasterBrushForms(forms, { category: 'pack:pack-wet', query: '', recentIds: [] }).map((f) => f.id)).toEqual([
      'cat-watercolor',
    ]);
    expect(filterRasterBrushForms(forms, { category: 'plugin', query: '', recentIds: [] }).map((f) => f.id)).toEqual([
      'geometry:ink-pen',
      'plugin:ext.ink/plugin-chalk',
    ]);

    // Recent preserves MRU order and drops missing/deleted IDs
    expect(
      filterRasterBrushForms(forms, {
        category: 'recent',
        query: '',
        recentIds: ['deleted-id', 'imp-charcoal', 'dab-soft-round'],
      }).map((f) => f.id),
    ).toEqual(['imp-charcoal', 'dab-soft-round']);
  });

  it('persists recent brush IDs capped at 8, MRU deduped, and tolerates broken storage', () => {
    const store = new Map<string, string>();
    const memoryStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };

    let recent: string[] = [];
    for (let i = 1; i <= 10; i++) {
      recent = pushRecentBrushId(`b-${i}`, recent, memoryStorage);
    }
    expect(recent).toHaveLength(8);
    expect(recent[0]).toBe('b-10');
    expect(recent[7]).toBe('b-3');

    // Re-pushing existing item moves it to front without growing length
    recent = pushRecentBrushId('b-5', recent, memoryStorage);
    expect(recent).toHaveLength(8);
    expect(recent[0]).toBe('b-5');
    expect(loadRecentBrushIds(memoryStorage)).toEqual(recent);

    // Corrupt or throwing storage degrades safely
    expect(loadRecentBrushIds({ getItem: () => '{bad json' })).toEqual([]);
    expect(loadRecentBrushIds({ getItem: () => { throw new Error('blocked'); } })).toEqual([]);
    expect(
      pushRecentBrushId('x', ['y'], {
        setItem: () => { throw new Error('quota'); },
      }),
    ).toEqual(['x', 'y']);
  });

  it('removes a deleted brush id from recent list and persists to storage', () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => { bag.set(k, v); },
    };
    const next = removeRecentBrushId('user:copy-1', ['dab-soft-round', 'user:copy-1', 'dab-pencil'], storage);
    expect(next).toEqual(['dab-soft-round', 'dab-pencil']);
    expect(loadRecentBrushIds(storage)).toEqual(['dab-soft-round', 'dab-pencil']);

    // Removing a non-existent id preserves array contents cleanly
    expect(removeRecentBrushId('missing-id', next, storage)).toEqual(['dab-soft-round', 'dab-pencil']);
  });

  it('persists selected brush category including pack categories and rejects malformed storage', async () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => { bag.set(k, v); },
    };

    expect(loadSelectedBrushCategory(storage)).toBe('all');

    for (const id of ['recent', 'all', 'basic', 'classic', 'custom', 'plugin', 'pack:wet-media'] as const) {
      expect(isRasterBrushCategoryId(id)).toBe(true);
      saveSelectedBrushCategory(id, storage);
      expect(loadSelectedBrushCategory(storage)).toBe(id);
    }

    for (const bad of ['', 'pack:', 'unknown', null]) {
      expect(isRasterBrushCategoryId(bad)).toBe(false);
    }

    bag.set('toon-editor:selected-raster-brush-category', 'pack:');
    expect(loadSelectedBrushCategory(storage)).toBe('all');
    bag.set('toon-editor:selected-raster-brush-category', 'bogus');
    expect(loadSelectedBrushCategory(storage)).toBe('all');

    expect(loadSelectedBrushCategory({ getItem: () => { throw new Error('blocked'); } })).toBe('all');
    expect(() => saveSelectedBrushCategory('pack:wet-media', { setItem: () => { throw new Error('quota'); } })).not.toThrow();

    const pickerSrc = await Bun.file(new URL('./RasterBrushPicker.svelte', import.meta.url)).text();
    expect(pickerSrc).toContain('loadSelectedBrushCategory()');
    expect(pickerSrc).toContain('saveSelectedBrushCategory(cat.id)');
  });
});
