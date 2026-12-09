import { describe, expect, it } from 'bun:test';
import {
  TILE_BYTES,
  TILE_SIZE,
  TileGrid,
  tileCoords,
  tileKey,
} from './raster-tile-grid';

describe('TileGrid sparse CoW 64x64 tile core', () => {
  it('computes tile coordinates and keys cleanly', () => {
    expect(TILE_SIZE).toBe(64);
    expect(TILE_BYTES).toBe(64 * 64 * 4);
    const key = tileKey(17, 23);
    expect(key).toBe((23 << 16) | 17);
    expect(tileCoords(key)).toEqual([17, 23]);
  });

  it('allocates zero tiles for empty 1920x1920 grid and only touched non-empty tiles on write', () => {
    const grid = new TileGrid(1920, 1920);
    expect(grid.tileCount).toBe(0);
    expect(grid.byteLength).toBe(0);

    // Write a 4x4 patch strictly inside tile (0, 0)
    const patch = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < patch.length; i += 4) {
      patch.set([10, 20, 30, 255], i);
    }
    const touched = grid.writeRect({ x: 8, y: 12, width: 4, height: 4 }, patch);
    expect(touched).toEqual([tileKey(0, 0)]);
    expect(grid.tileCount).toBe(1);
    expect(grid.byteLength).toBe(TILE_BYTES);

    // Writing an all-zero patch elsewhere does not allocate any new tile
    const zeros = new Uint8ClampedArray(8 * 8 * 4);
    const zeroTouched = grid.writeRect({ x: 128, y: 128, width: 8, height: 8 }, zeros);
    expect(zeroTouched).toEqual([]);
    expect(grid.tileCount).toBe(1);
  });

  it('preserves tiles containing hidden RGB under alpha = 0 while pruning all-zero tiles', () => {
    const grid = new TileGrid(128, 128);
    const hiddenRgb = new Uint8ClampedArray(4);
    hiddenRgb.set([231, 17, 181, 0]);
    grid.writeRect({ x: 70, y: 10, width: 1, height: 1 }, hiddenRgb);
    expect(grid.tileCount).toBe(1);
    expect(grid.hasTile(1, 0)).toBe(true);

    const readBack = grid.readRect({ x: 70, y: 10, width: 1, height: 1 });
    expect(Array.from(readBack)).toEqual([231, 17, 181, 0]);

    // Overwrite that pixel with [0, 0, 0, 0] -> tile becomes all-zero and is pruned
    grid.writeRect({ x: 70, y: 10, width: 1, height: 1 }, new Uint8ClampedArray(4));
    expect(grid.hasTile(1, 0)).toBe(false);
    expect(grid.tileCount).toBe(0);
  });

  it('enforces Copy-on-Write immutability across forked grids and snapshots', () => {
    const base = new TileGrid(128, 128);
    const a = new Uint8ClampedArray(2 * 2 * 4);
    a.set([100, 150, 200, 255, 100, 150, 200, 255, 100, 150, 200, 255, 100, 150, 200, 255]);
    base.writeRect({ x: 4, y: 4, width: 2, height: 2 }, a);
    base.writeRect({ x: 70, y: 4, width: 2, height: 2 }, a);

    const snapTile00 = base.getTile(0, 0)!;
    const snapTile10 = base.getTile(1, 0)!;
    const forked = base.fork();

    // Before writing, both tiles are shared by reference
    expect(forked.getTile(0, 0)).toBe(snapTile00);
    expect(forked.getTile(1, 0)).toBe(snapTile10);

    // Writing to tile (0, 0) in forked allocates a new tile only for (0, 0)
    const edit = new Uint8ClampedArray([1, 2, 3, 255]);
    forked.writeRect({ x: 4, y: 4, width: 1, height: 1 }, edit);

    expect(forked.getTile(0, 0)).not.toBe(snapTile00);
    expect(forked.getTile(1, 0)).toBe(snapTile10);
    expect(Array.from(base.readRect({ x: 4, y: 4, width: 1, height: 1 }))).toEqual([100, 150, 200, 255]);
    expect(Array.from(forked.readRect({ x: 4, y: 4, width: 1, height: 1 }))).toEqual([1, 2, 3, 255]);
  });

  it('reads and writes across 64x64 tile seams and sheet borders identically to a contiguous buffer', () => {
    const width = 160;
    const height = 140;
    const grid = new TileGrid(width, height);
    const expected = new Uint8ClampedArray(width * height * 4);

    // Paint a patch spanning (60..72, 60..72) across 4 tiles: (0,0), (1,0), (0,1), (1,1)
    const patch = new Uint8ClampedArray(12 * 12 * 4);
    for (let row = 0; row < 12; row++) {
      for (let col = 0; col < 12; col++) {
        const px = 60 + col;
        const py = 60 + row;
        const rgba = [(px * 3) & 255, (py * 5) & 255, (px + py) & 255, 200];
        patch.set(rgba, (row * 12 + col) * 4);
        expected.set(rgba, (py * width + px) * 4);
      }
    }

    const touched = grid.writeRect({ x: 60, y: 60, width: 12, height: 12 }, patch);
    expect(new Set(touched)).toEqual(new Set([
      tileKey(0, 0),
      tileKey(1, 0),
      tileKey(0, 1),
      tileKey(1, 1),
    ]));

    // Read across the 4-way seam with a border halo
    const withBorder = grid.readRectWithBorder({ x: 62, y: 62, width: 6, height: 6 }, 4);
    expect(withBorder.rect).toEqual({ x: 58, y: 58, width: 14, height: 14 });
    for (let row = 0; row < withBorder.rect.height; row++) {
      for (let col = 0; col < withBorder.rect.width; col++) {
        const sx = withBorder.rect.x + col;
        const sy = withBorder.rect.y + row;
        const eIdx = (sy * width + sx) * 4;
        const gIdx = (row * withBorder.rect.width + col) * 4;
        expect(Array.from(withBorder.data.subarray(gIdx, gIdx + 4))).toEqual(
          Array.from(expected.subarray(eIdx, eIdx + 4)),
        );
      }
    }

    // writeSpan across tile boundary (62..68 at y = 64)
    const span = new Uint8ClampedArray(6 * 4);
    for (let i = 0; i < 6; i++) span.set([9, 8, 7, 255], i * 4);
    grid.writeSpan(62, 64, 6, span, 0);
    expect(Array.from(grid.readRect({ x: 62, y: 64, width: 6, height: 1 }))).toEqual(Array.from(span));
  });

  it('computes tight alphaBounds from sparse tiles ignoring alpha=0 hidden RGB', () => {
    const grid = new TileGrid(256, 256);
    // Hidden RGB at (10, 10) with alpha = 0 should NOT expand alphaBounds
    grid.writeRect({ x: 10, y: 10, width: 1, height: 1 }, new Uint8ClampedArray([255, 0, 0, 0]));
    expect(grid.computeAlphaBounds()).toBeUndefined();

    // Visible pixels at (70, 80) and (195, 130)
    grid.writeRect({ x: 70, y: 80, width: 1, height: 1 }, new Uint8ClampedArray([1, 2, 3, 1]));
    grid.writeRect({ x: 195, y: 130, width: 1, height: 1 }, new Uint8ClampedArray([4, 5, 6, 255]));
    expect(grid.computeAlphaBounds()).toEqual({ x: 70, y: 80, width: 126, height: 51 });
  });
});
