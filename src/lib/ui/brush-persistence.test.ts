import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { compileModule } from 'svelte/compiler';
import { addLayer, createDocument } from '../model/operations';
import { BUILTIN_DAB_PRESETS, DEFAULT_RASTER_BRUSH_ID, rasterBrushes } from '../raster-brushes/builtins';
import { MAX_RASTER_BRUSH_SIZE_LOGICAL } from '../raster-brushes/schema';
import { MAX_STABILIZER_PERCENT } from '../tools/stabilizer';
import { DEFAULT_DRAWING_UI_CONFIG, parseUiConfig } from './presets';

const transpiler = new Bun.Transpiler({ loader: 'ts' });
Bun.plugin({
  name: 'svelte-runes-test-loader-brush-persistence',
  setup(build) {
    build.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const js = transpiler.transformSync(source);
      const compiled = compileModule(js, { filename: path, generate: 'client' });
      return { contents: compiled.js.code, loader: 'js' };
    });
  },
});

const { EditorState } = await import('./editor-state.svelte');

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const UI_STORAGE_KEY = 'toon-editor:ui';

describe('raster brush overrides and stabilizer persistence', () => {
  let prevStorage: unknown;
  let storage: MemoryStorage;

  beforeEach(() => {
    prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    storage = new MemoryStorage();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
  });

  afterEach(() => {
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  });

  test('parseUiConfig round-trips dab overrides and geometry stabilizers while clamping and sanitizing keys', () => {
    const legacy = parseUiConfig(JSON.stringify({ preset: 'toonop' }));
    expect(legacy?.drawing).toEqual(DEFAULT_DRAWING_UI_CONFIG);

    const parsed = parseUiConfig(JSON.stringify({
      preset: 'toonop',
      drawing: {
        paintDabOverrides: {
          'dab-soft-round': {
            size: 99999,
            opacity: 2.5,
            flow: -1,
            hardness: 0.456,
            spacing: 9,
            stabilizerStrength: 1.5,
          },
          ['__proto__']: { size: 40 },
          constructor: { size: 40 },
          prototype: { size: 40 },
          '   ': { size: 12 },
          'empty-override': { size: 'bad', opacity: null },
        },
        smudgeDabOverrides: {
          'dab-soft-round': {
            size: 0,
            stabilizerStrength: 0.25,
          },
        },
        geometryStabilizers: {
          'geometry:pencil': 42.6,
          'geometry:eraser': 999,
          'geometry:oldschool': 0,
          ['__proto__']: 50,
          constructor: 50,
        },
      },
    }));

    expect(parsed?.drawing.paintDabOverrides).toEqual({
      'dab-soft-round': {
        size: MAX_RASTER_BRUSH_SIZE_LOGICAL,
        opacity: 1,
        flow: 0.01,
        hardness: 0.46,
        spacing: 5,
        stabilizerStrength: MAX_STABILIZER_PERCENT / 100,
      },
    });
    expect(Object.prototype.hasOwnProperty.call(parsed?.drawing.paintDabOverrides, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed?.drawing.paintDabOverrides, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed?.drawing.paintDabOverrides, 'prototype')).toBe(false);

    expect(parsed?.drawing.smudgeDabOverrides).toEqual({
      'dab-soft-round': {
        size: 1,
        stabilizerStrength: 0.25,
      },
    });

    expect(parsed?.drawing.geometryStabilizers).toEqual({
      'geometry:pencil': 43,
      'geometry:eraser': MAX_STABILIZER_PERCENT,
    });
    expect(Object.prototype.hasOwnProperty.call(parsed?.drawing.geometryStabilizers, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed?.drawing.geometryStabilizers, 'constructor')).toBe(false);
  });

  test('EditorState persists dab overrides and stabilizer across new canvases and reloads', () => {
    const first = new EditorState();
    const doc = createDocument();
    addLayer(doc, 1, true, 'raster');
    first.openDraft(doc);
    first.selectLayer(1);
    first.setRasterBrush('dab-soft-round');

    first.setDabSize(24);
    first.setDabOpacity(75);
    first.setDabFlow(60);
    first.setDabHardness(35);
    first.setDabSpacing(40);
    first.setRasterStabilizer(55);

    first.selectTool('blur');
    first.setRasterStabilizer(30);

    first.selectTool('pencil');
    first.setRasterBrush(DEFAULT_RASTER_BRUSH_ID);
    first.setRasterStabilizer(65);

    const stored = JSON.parse(storage.getItem(UI_STORAGE_KEY)!) as { drawing: Record<string, unknown> };
    expect(stored.drawing.paintDabOverrides).toBeDefined();
    expect(stored.drawing.smudgeDabOverrides).toBeDefined();
    expect(stored.drawing.geometryStabilizers).toEqual({ [DEFAULT_RASTER_BRUSH_ID]: 65 });

    // Simulate opening a fresh editor session / another canvas
    const second = new EditorState();
    const secondDoc = createDocument();
    addLayer(secondDoc, 1, true, 'raster');
    second.openDraft(secondDoc);
    second.selectLayer(1);
    second.setRasterBrush('dab-soft-round');

    expect(second.dabSize).toBe(24);
    expect(second.dabOpacityPct).toBe(75);
    expect(second.dabFlowPct).toBe(60);
    expect(second.dabHardnessPct).toBe(35);
    expect(second.dabSpacingPct).toBe(40);
    expect(second.rasterStabilizerPct).toBe(55);

    second.selectTool('blur');
    expect(second.rasterStabilizerPct).toBe(30);

    second.selectTool('pencil');
    second.setRasterBrush(DEFAULT_RASTER_BRUSH_ID);
    expect(second.rasterStabilizerPct).toBe(65);

    // Zeroing geometry stabilizer drops it cleanly
    second.setRasterStabilizer(0);
    expect(second.rasterStabilizerPct).toBe(0);
    const afterZero = JSON.parse(storage.getItem(UI_STORAGE_KEY)!) as { drawing: Record<string, unknown> };
    expect(afterZero.drawing.geometryStabilizers).toBeUndefined();

    // Resetting dab overrides persists removal
    second.setRasterBrush('dab-soft-round');
    expect(second.hasDabOverrides).toBe(true);
    second.resetDabOverrides();
    expect(second.hasDabOverrides).toBe(false);

    const third = new EditorState();
    const thirdDoc = createDocument();
    addLayer(thirdDoc, 1, true, 'raster');
    third.openDraft(thirdDoc);
    third.selectLayer(1);
    third.setRasterBrush('dab-soft-round');
    expect(third.hasDabOverrides).toBe(false);
  });

  test('removes persisted dab overrides when a custom brush is deleted or removed', async () => {
    const custom = { ...BUILTIN_DAB_PRESETS[0], id: 'user-temp-persist', name: 'Temp Persist' };
    rasterBrushes.registerDab(custom, { source: 'user' });
    try {
      const editor = new EditorState();
      const doc = createDocument();
      addLayer(doc, 1, true, 'raster');
      editor.openDraft(doc);
      editor.selectLayer(1);
      editor.setRasterBrush(custom.id);
      editor.setRasterStabilizer(45);

      const beforeDelete = parseUiConfig(storage.getItem(UI_STORAGE_KEY));
      expect(beforeDelete?.drawing.paintDabOverrides?.[custom.id]).toEqual({ stabilizerStrength: 0.45 });

      rasterBrushes.unregister(custom.id);
      await editor.refreshRasterBrushPresets();

      const afterDelete = parseUiConfig(storage.getItem(UI_STORAGE_KEY));
      expect(afterDelete?.drawing.paintDabOverrides?.[custom.id]).toBeUndefined();
    } finally {
      rasterBrushes.unregister(custom.id);
    }
  });
});
