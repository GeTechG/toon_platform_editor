import { describe, expect, it } from 'bun:test';
import { BUILTIN_PLUGIN } from '../plugins/builtins';
import CORE_PLUGIN from '../../core-plugin';
import { PLUGIN_API } from '../plugins/contract';
import { PluginRegistry } from '../plugins/registry';
import { BUILTIN_DAB_PRESETS, DEFAULT_RASTER_BRUSH_ID, createDefaultRasterBrushRegistry } from './builtins';
import { RasterBrushRegistry } from './registry';
import { validateRasterBrushPresetBodyV1, type RasterBrushPresetBodyV1 } from './schema';

describe('RasterBrushRegistry', () => {
  it('registers builtin geometry tools and starter dab presets through the same public API', () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    pluginReg.register(CORE_PLUGIN, { bundled: true });

    const registry = createDefaultRasterBrushRegistry(pluginReg);

    // Existing built-in tools stay on hostOp 'geometry'
    for (const toolId of ['pencil', 'eraser', 'feather', 'pixel', 'multator-pencil', 'multator-eraser', 'oldschool', 'oldschool-eraser']) {
      const entry = registry.get(`geometry:${toolId}`);
      expect(entry).toBeDefined();
      expect(entry?.hostOp).toBe('geometry');
      if (entry?.hostOp === 'geometry') {
        expect(entry.toolId).toBe(toolId);
      }
    }

    // Starter dab presets are registered and valid
    expect(BUILTIN_DAB_PRESETS.length).toBeGreaterThanOrEqual(4);
    for (const preset of BUILTIN_DAB_PRESETS) {
      expect(validateRasterBrushPresetBodyV1(preset).ok).toBe(true);
      const entry = registry.get(preset.id);
      expect(entry).toBeDefined();
      expect(entry?.hostOp).toBe('dab');
    }
    expect(registry.list({ hostOp: 'dab' }).some((b) => b.hostOp === 'dab' && b.preset.paint.mode === 'wash')).toBe(true);
    expect(registry.list({ hostOp: 'dab' }).some((b) => b.hostOp === 'dab' && b.preset.paint.op === 'erase')).toBe(true);
  });

  it('keeps third-party vector PluginPrimitive tools on hostOp geometry', () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    pluginReg.register({
      id: 'ext.calligraphy',
      api: PLUGIN_API,
      tools: {
        'ext-nib': {
          label: 'Ext Nib',
          title: 'Ext Nib',
          icon: 'pencil',
          key: '',
          stroke: {
            kind: 'pencil',
            descriptor: ({ width, color }: { width: number; color: string }) => ({ kind: 'pencil', geometry: 'smooth', width, color }),
          },
        },
        'ext-gesture-only': {
          label: 'Gesture',
          title: 'Gesture',
          icon: 'hand',
          key: '',
          press: () => {},
        },
      },
    });

    const registry = createDefaultRasterBrushRegistry(pluginReg);
    const nib = registry.get('geometry:ext-nib');
    expect(nib?.hostOp).toBe('geometry');
    expect(nib?.source).toBe('plugin');
    expect(registry.get('geometry:ext-gesture-only')).toBeUndefined();

    // Removing the plugin cleans up its geometry brush entry
    pluginReg.remove('ext.calligraphy');
    registry.syncPluginPrimitives(pluginReg.tools());
    expect(registry.get('geometry:ext-nib')).toBeUndefined();
  });

  it('rejects invalid dab presets and never inserts them into the registry', () => {
    const registry = new RasterBrushRegistry();
    const bad = {
      ...BUILTIN_DAB_PRESETS[0],
      id: 'bad-wash',
      paint: { mode: 'wash', op: 'normal', opacity: 0.5, flow: 0.5 },
      dynamics: {
        opacity: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }],
        },
      },
    } as unknown as RasterBrushPresetBodyV1;

    const result = registry.registerDab(bad, { source: 'user' });
    expect(result.ok).toBe(false);
    expect(registry.get('bad-wash')).toBeUndefined();
  });

  it('falls back to default brush when requested id is missing or unregistered', () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    const registry = createDefaultRasterBrushRegistry(pluginReg);

    const custom: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[0],
      id: 'user-temp',
      name: 'User Temp',
    };
    expect(registry.registerDab(custom, { source: 'user', revision: 'c'.repeat(64) }).ok).toBe(true);
    expect(registry.resolve('user-temp')?.id).toBe('user-temp');

    expect(registry.unregister('user-temp')).toBe(true);
    expect(registry.resolve('user-temp')?.id).toBe(DEFAULT_RASTER_BRUSH_ID);
    expect(registry.resolve(undefined)?.id).toBe(DEFAULT_RASTER_BRUSH_ID);
  });

  it('refuses unregistering builtin entries and notifies subscribers on mutations', () => {
    const registry = new RasterBrushRegistry();
    let changes = 0;
    const unsub = registry.subscribe(() => { changes++; });
    registry.registerDab(BUILTIN_DAB_PRESETS[0], { source: 'builtin', builtin: true });
    expect(changes).toBe(1);
    expect(registry.unregister(BUILTIN_DAB_PRESETS[0].id)).toBe(false);
    expect(registry.get(BUILTIN_DAB_PRESETS[0].id)).toBeDefined();
    unsub();
  });
});
