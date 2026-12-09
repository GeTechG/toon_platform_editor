import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { compileModule } from 'svelte/compiler';
import { MAX_LAYERS } from '../format/constants';
import { BASIC_RASTER_BRUSH_IDS, DEFAULT_RASTER_BRUSH_ID, DEFAULT_SMUDGE_BRUSH_ID } from '../raster-brushes/builtins';
import { DEFAULT_DRAWING_UI_CONFIG, parseUiConfig } from './presets';

const transpiler = new Bun.Transpiler({ loader: 'ts' });
Bun.plugin({
  name: 'svelte-runes-test-loader-layer-kind',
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
}

const UI_STORAGE_KEY = 'toon-editor:ui';

describe('default layer kind persistence', () => {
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

  test('parseUiConfig round-trips defaultLayerKind === "raster" and omits vector/invalid values', () => {
    expect(parseUiConfig(JSON.stringify({ preset: 'toonop' }))?.drawing).toEqual(DEFAULT_DRAWING_UI_CONFIG);
    expect(parseUiConfig(JSON.stringify({ preset: 'toonop', drawing: { defaultLayerKind: 'raster' } }))?.drawing.defaultLayerKind).toBe('raster');
    expect(parseUiConfig(JSON.stringify({ preset: 'toonop', drawing: { defaultLayerKind: 'vector' } }))?.drawing.defaultLayerKind).toBeUndefined();
    expect(parseUiConfig(JSON.stringify({ preset: 'toonop', drawing: { defaultLayerKind: 'bogus' } }))?.drawing.defaultLayerKind).toBeUndefined();
  });

  test('EditorState persists last chosen layer kind for + Layer, newSheet, and startup canvas', () => {
    const first = new EditorState();
    expect(first.defaultLayerKind).toBe('vector');
    expect(first.activeLayerIsRaster).toBe(false);

    // Explicit raster choice updates defaultLayerKind and persists it
    first.addLayerAtActive(false, 'raster');
    expect(first.defaultLayerKind).toBe('raster');
    expect(first.doc.layers[first.activeLayer].kind).toBe('raster');
    expect(parseUiConfig(storage.getItem(UI_STORAGE_KEY))?.drawing.defaultLayerKind).toBe('raster');

    // Plain addLayerAtActive uses the remembered raster kind
    first.addLayerAtActive(false);
    expect(first.doc.layers[first.activeLayer].kind).toBe('raster');

    // newSheet starts with a raster Layer 1
    first.newSheet();
    expect(first.doc.layers).toHaveLength(1);
    expect(first.doc.layers[0].kind).toBe('raster');

    // A fresh EditorState instance boots with a raster Layer 1 and raster brush ready
    const second = new EditorState();
    expect(second.defaultLayerKind).toBe('raster');
    expect(second.doc.layers[0].kind).toBe('raster');
    expect(second.activeLayerIsRaster).toBe(true);
    second.addLayerAtActive(false);
    expect(second.doc.layers[second.activeLayer].kind).toBe('raster');

    // Blocked addLayerAtActive does not mutate defaultLayerKind
    second.playing = true;
    second.addLayerAtActive(false, 'vector');
    expect(second.defaultLayerKind).toBe('raster');
    second.playing = false;

    while (second.doc.layers.length < MAX_LAYERS) {
      second.addLayerAtActive(false);
    }
    second.addLayerAtActive(false, 'vector');
    expect(second.defaultLayerKind).toBe('raster');

    // Explicit vector choice switches back and persists
    second.removeActiveLayer();
    second.addLayerAtActive(false, 'vector');
    expect(second.defaultLayerKind).toBe('vector');
    expect(second.doc.layers[second.activeLayer].kind).toBeUndefined();
    expect(parseUiConfig(storage.getItem(UI_STORAGE_KEY))?.drawing.defaultLayerKind).toBeUndefined();

    const third = new EditorState();
    expect(third.defaultLayerKind).toBe('vector');
    expect(third.doc.layers[0].kind).toBeUndefined();
  });

  test('startup on raster layer reconciles tool and brushType for saved eraser or blur brushes', () => {
    storage.setItem(UI_STORAGE_KEY, JSON.stringify({
      preset: 'toonop',
      drawing: {
        defaultLayerKind: 'raster',
        rasterBrushId: 'geometry:eraser',
      },
    }));
    const eraserBoot = new EditorState();
    expect(eraserBoot.activeLayerIsRaster).toBe(true);
    expect(eraserBoot.tool).toBe('eraser');
    expect(eraserBoot.rasterBrushId).toBe('geometry:eraser');
    eraserBoot.setRasterStabilizer(37);
    expect(eraserBoot.rasterStabilizerPct).toBe(37);
    expect(parseUiConfig(storage.getItem(UI_STORAGE_KEY))?.drawing.geometryStabilizers?.['geometry:eraser']).toBe(37);
    expect(parseUiConfig(storage.getItem(UI_STORAGE_KEY))?.drawing.geometryStabilizers?.[DEFAULT_RASTER_BRUSH_ID]).toBeUndefined();
    eraserBoot.selectTool('pencil');
    expect(eraserBoot.tool).toBe('pencil');
    expect(eraserBoot.rasterBrushId).toBe(DEFAULT_RASTER_BRUSH_ID);
    expect(eraserBoot.rasterStabilizerPct).toBe(0);

    storage.setItem(UI_STORAGE_KEY, JSON.stringify({
      preset: 'toonop',
      drawing: {
        defaultLayerKind: 'raster',
        rasterBrushId: BASIC_RASTER_BRUSH_IDS.blur,
      },
    }));
    const blurBoot = new EditorState();
    expect(blurBoot.activeLayerIsRaster).toBe(true);
    expect(blurBoot.tool).toBe('blur');
    expect(blurBoot.rasterBrushId).toBe(DEFAULT_SMUDGE_BRUSH_ID);

    storage.setItem(UI_STORAGE_KEY, JSON.stringify({
      preset: 'toonop',
      drawing: {
        defaultLayerKind: 'raster',
        rasterBrushId: 'geometry:oldschool',
      },
    }));
    const oldBoot = new EditorState();
    expect(oldBoot.tool).toBe('pencil');
    expect(oldBoot.brushType).toBe('old');
    expect(oldBoot.rasterBrushId).toBe('geometry:oldschool');
  });
});
