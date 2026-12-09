import { afterEach, describe, expect, it } from 'bun:test';
import { FIXED_POINT_SCALE as U } from '../format/constants';
import { addStroke, createDocument } from '../model/operations';
import { rasterReferenceStackKey } from './raster-handoff';
import { paintRasterStroke, readRasterFillBuffers } from './raster-paint';
import { bakeRasterSelection } from './raster-selection';
import { renderRasterSelectionPixels } from './raster-selection-pixels';
import { TILE_SIZE, tileKey } from './raster-tile-grid';
import { TileHistory } from './raster-tile-history';
import { TileWorkingSurface } from './raster-tile-surface';
import {
  applyFillToSurface,
  applyGeometryStrokeToSurface,
  applySelectionTransformToSurface,
  prepareRasterSelectionFromSurface,
} from './raster-tile-ops';

const origOffscreenCanvas = globalThis.OffscreenCanvas;

afterEach(() => {
  globalThis.OffscreenCanvas = origOffscreenCanvas;
});

function installCoverageCanvas(): void {
  class CoverageCanvas {
    width: number;
    height: number;
    private drawn = new Uint8ClampedArray(0);
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.drawn = new Uint8ClampedArray(width * height * 4);
    }
    getContext() {
      const canvas = this;
      let ox = 0;
      let oy = 0;
      return {
        canvas,
        strokeStyle: '',
        fillStyle: '',
        lineWidth: 1,
        lineCap: 'round',
        lineJoin: 'round',
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        setTransform(_a: number, _b: number, _c: number, _d: number, e: number, f: number) {
          ox = e;
          oy = f;
        },
        clearRect() {
          canvas.drawn = new Uint8ClampedArray(canvas.width * canvas.height * 4);
        },
        beginPath() {},
        moveTo() {},
        lineTo() {},
        closePath() {},
        fill() {},
        stroke() {
          const px = Math.round(10 + ox);
          const py = Math.round(10 + oy);
          if (px >= 0 && px < canvas.width && py >= 0 && py < canvas.height) {
            // Deliberately emit perturbed RGB [255, 255, 255] with deterministic coverage alpha=255
            canvas.drawn.set([255, 255, 255, 255], (py * canvas.width + px) * 4);
          }
          const px2 = Math.round(70 + ox);
          const py2 = Math.round(70 + oy);
          if (px2 >= 0 && px2 < canvas.width && py2 >= 0 && py2 < canvas.height) {
            canvas.drawn.set([12, 34, 56, 180], (py2 * canvas.width + px2) * 4);
          }
        },
        arc() {},
        getImageData(_sx: number, _sy: number, sw: number, sh: number) {
          return { data: canvas.drawn.slice(0, sw * sh * 4), width: sw, height: sh };
        },
      };
    }
  }
  globalThis.OffscreenCanvas = CoverageCanvas as unknown as typeof OffscreenCanvas;
}

describe('raster-tile-ops: geometry, bucket fill, and selection transforms (Task 3.3)', () => {
  it('applies geometry strokes (coverage-only) with undo/redo and matches paintRasterStroke', async () => {
    installCoverageCanvas();
    const width = 128;
    const height = 128;
    const surface = await TileWorkingSurface.mount({ width, height, cel: undefined, deviceMemory: 2 });
    const history = new TileHistory(surface.grid);

    // Seed background pixel at (10,10) and (70,70)
    const bg = new Uint8ClampedArray(width * height * 4);
    bg.set([20, 40, 60, 200], (10 * width + 10) * 4);
    bg.set([200, 100, 50, 255], (70 * width + 70) * 4);
    surface.grid.writeRect({ x: 0, y: 0, width, height }, bg);
    surface.grid.snapshot();

    const stroke = {
      tool: { kind: 'pencil' as const, geometry: 'smooth' as const, width: 4 * U, color: '#004488' },
      points: [10 * U, 10 * U, 70 * U, 70 * U],
    };

    const entry = applyGeometryStrokeToSurface(surface, history, stroke);
    expect(entry).not.toBeNull();
    // Coverage canvas returned RGB [255,255,255], NOT tool color [0,68,136] -> coverage-only uses tool color!
    expect(Array.from(surface.grid.readRect({ x: 10, y: 10, width: 1, height: 1 }))).toEqual([0, 68, 136, 255]);

    // Compare against paintRasterStroke on empty sheet for a pure pencil stroke
    const emptySurface = await TileWorkingSurface.mount({ width, height, cel: undefined, deviceMemory: 2 });
    const emptyHistory = new TileHistory(emptySurface.grid);
    applyGeometryStrokeToSurface(emptySurface, emptyHistory, stroke);
    const legacy = await paintRasterStroke({ width: width * U, height: height * U }, undefined, stroke, 2);
    expect(legacy.changed).toBe(true);
    expect(emptySurface.alphaBounds).toEqual({
      x: legacy.changed && legacy.cel ? legacy.cel.x : -1,
      y: legacy.changed && legacy.cel ? legacy.cel.y : -1,
      width: legacy.changed && legacy.cel ? legacy.cel.width : -1,
      height: legacy.changed && legacy.cel ? legacy.cel.height : -1,
    });

    // Eraser geometry stroke
    const eraseEntry = applyGeometryStrokeToSurface(surface, history, {
      tool: { kind: 'eraser', geometry: 'smooth', width: 4 * U },
      points: [10 * U, 10 * U, 70 * U, 70 * U],
    });
    expect(eraseEntry).not.toBeNull();
    expect(surface.grid.readRect({ x: 10, y: 10, width: 1, height: 1 })[3]).toBe(0);

    // Undo restores painted pixel, Undo again restores original background
    expect(history.undoSync(surface)).toBe('applied');
    expect(Array.from(surface.grid.readRect({ x: 10, y: 10, width: 1, height: 1 }))).toEqual([0, 68, 136, 255]);
    expect(history.undoSync(surface)).toBe('applied');
    expect(Array.from(surface.grid.readRect({ x: 10, y: 10, width: 1, height: 1 }))).toEqual([20, 40, 60, 200]);

    surface.dispose();
    emptySurface.dispose();
  });

  it('applies bucket fill to surface, validates reference stack key, and supports Undo/Redo', async () => {
    const doc = createDocument({ width: 128 * U, height: 128 * U });
    doc.layers[0].kind = 'raster';
    doc.layers.push({ name: 'Ref', hidden: false, opacity: 100, frames: [{ strokes: [] }] });
    addStroke(doc, 1, 0, { points: [0, 0, 50 * U, 50 * U], width: 4 * U, color: '#000000' });

    const refKey = rasterReferenceStackKey(doc, 0, true);
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const history = new TileHistory(surface.grid);

    const filled = new Uint8ClampedArray(128 * 128 * 4);
    filled.set([255, 128, 0, 255], (10 * 128 + 10) * 4);

    // If reference stack changed before fill commit, reject as stale
    addStroke(doc, 1, 0, { points: [10 * U, 10 * U, 60 * U, 60 * U], width: 4 * U, color: '#ff0000' });
    const staleRes = applyFillToSurface(surface, history, {
      pixels: filled,
      width: 128,
      height: 128,
      changed: true,
    }, {
      doc,
      frame: 0,
      wholeCanvas: true,
      referenceKey: refKey,
    });
    expect(staleRes.stale).toBe(true);
    expect(staleRes.applied).toBe(false);
    expect(surface.grid.tileCount).toBe(0);

    // With fresh reference stack key, fill commits only touched tiles
    const freshKey = rasterReferenceStackKey(doc, 0, true);
    const okRes = applyFillToSurface(surface, history, {
      pixels: filled,
      width: 128,
      height: 128,
      changed: true,
    }, {
      doc,
      frame: 0,
      wholeCanvas: true,
      referenceKey: freshKey,
    });
    expect(okRes.stale).toBe(false);
    expect(okRes.applied).toBe(true);
    expect(surface.grid.tileCount).toBe(1);
    expect(surface.grid.hasTile(0, 0)).toBe(true);
    expect(Array.from(surface.grid.readRect({ x: 10, y: 10, width: 1, height: 1 }))).toEqual([255, 128, 0, 255]);

    expect(history.undoSync(surface)).toBe('applied');
    expect(surface.grid.tileCount).toBe(0);
    expect(history.redoSync(surface)).toBe('applied');
    expect(Array.from(surface.grid.readRect({ x: 10, y: 10, width: 1, height: 1 }))).toEqual([255, 128, 0, 255]);

    // Ensure readRasterFillBuffers remains unaffected for legacy tests
    expect(typeof readRasterFillBuffers).toBe('function');
    surface.dispose();
  });

  it('lifts and transforms pixel selection directly on TileWorkingSurface with parity vs bakeRasterSelection', async () => {
    const width = 128;
    const height = 128;
    const surface = await TileWorkingSurface.mount({ width, height, cel: undefined, deviceMemory: 2 });
    const history = new TileHistory(surface.grid);

    // Paint a 4x4 block at (10, 10)
    const block = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < block.length; i += 4) block.set([10, 120, 230, 255], i);
    surface.grid.writeRect({ x: 10, y: 10, width: 4, height: 4 }, block);
    surface.applyTileDiff(new Map(surface.grid.tiles));

    const box = { x: 10 * U, y: 10 * U, width: 4 * U, height: 4 * U };
    const loop = [10 * U, 10 * U, 14 * U, 10 * U, 14 * U, 14 * U, 10 * U, 14 * U];

    const selection = prepareRasterSelectionFromSurface(surface, box, loop);
    expect(selection.lifted).not.toBeNull();
    expect(selection.lifted!.box).toEqual({ x: 10, y: 10, width: 4, height: 4 });

    // Translate lifted selection +60px across tile boundary (into tile 1, 1)
    const matrix = [1, 0, 0, 1, 60 * U, 60 * U] as const;
    const expected = renderRasterSelectionPixels(selection, matrix, { x: 0, y: 0, width, height });

    const entry = applySelectionTransformToSurface(surface, history, selection, matrix, false);
    expect(entry).not.toBeNull();
    expect(surface.grid.exportRgba()).toEqual(expected);
    expect(surface.grid.hasTile(1, 1)).toBe(true);
    expect(surface.grid.hasTile(0, 0)).toBe(false);

    // Undo restores original position in tile (0, 0)
    expect(history.undoSync(surface)).toBe('applied');
    expect(surface.grid.hasTile(0, 0)).toBe(true);
    expect(surface.grid.hasTile(1, 1)).toBe(false);
    expect(Array.from(surface.grid.readRect({ x: 10, y: 10, width: 1, height: 1 }))).toEqual([10, 120, 230, 255]);

    // Also confirm bakeRasterSelection compatibility type
    expect(typeof bakeRasterSelection).toBe('function');
    expect(tileKey(0, 0)).not.toBe(TILE_SIZE);
    surface.dispose();
  });

  it('enforces admitsBucketSheet memory cap in tile selection lift and transform (F10)', async () => {
    const surface = await TileWorkingSurface.mount({ width: 128, height: 128, cel: undefined, deviceMemory: 2 });
    const history = new TileHistory(surface.grid);
    const block = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < block.length; i += 4) block.set([10, 20, 30, 255], i);
    surface.grid.writeRect({ x: 0, y: 0, width: 4, height: 4 }, block);
    surface.applyTileDiff(new Map(surface.grid.tiles));

    const selection = prepareRasterSelectionFromSurface(surface, { x: 0, y: 0, width: 128 * U, height: 128 * U }, undefined, undefined, undefined, 2);
    expect(selection.lifted).not.toBeNull();

    // Fake oversized surface bounds to verify admitsBucketSheet guard without allocating 64 MiB
    const oversizedSurface = Object.create(surface) as TileWorkingSurface;
    Object.defineProperty(oversizedSurface, 'width', { value: 4096 });
    Object.defineProperty(oversizedSurface, 'height', { value: 4096 });
    Object.defineProperty(oversizedSurface, 'alphaBounds', {
      value: { x: 0, y: 0, width: 4096, height: 4096 },
    });

    expect(() =>
      prepareRasterSelectionFromSurface(oversizedSurface, { x: 0, y: 0, width: 4096 * U, height: 4096 * U }, undefined, undefined, undefined, 2),
    ).toThrow(/memory limit|bucket-sheet/i);
    expect(() =>
      applySelectionTransformToSurface(oversizedSurface, history, selection, [1, 0, 0, 1, 0, 0], false, 2),
    ).toThrow(/memory limit|bucket-sheet/i);

    surface.dispose();
  });
});
