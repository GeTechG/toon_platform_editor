import { describe, expect, it } from 'bun:test';
import { hashRasterBytes } from '../format/project';
import type { RasterCel } from '../format/types';
import { encodeRasterEditWebp } from './raster-pixels';
import { TILE_BYTES, TILE_SIZE, tileKey } from './raster-tile-grid';
import { TileWorkingSurface } from './raster-tile-surface';
import { TileHistory, type TileUndoEntry } from './raster-tile-history';

function makeSolidTile(r: number, g: number, b: number, a = 255): Uint8ClampedArray<ArrayBuffer> {
  const tile = new Uint8ClampedArray(TILE_BYTES);
  for (let i = 0; i < TILE_BYTES; i += 4) {
    tile[i] = r;
    tile[i + 1] = g;
    tile[i + 2] = b;
    tile[i + 3] = a;
  }
  return tile;
}

describe('TileHistory instant Undo/Redo and low-tier WebP compaction', () => {
  it('applies before/after tile diffs in O(affected tiles) and preserves CoW snapshots', async () => {
    const surface = await TileWorkingSurface.mount({
      width: 256,
      height: 256,
      cel: undefined,
      deviceMemory: 2,
    });
    const history = new TileHistory(surface.grid, 16 * 1024 * 1024);

    // Step 1: paint tile (0, 0) red
    const t00Red = makeSolidTile(255, 0, 0, 255);
    const entry1 = history.commitDiff(surface, new Map([[tileKey(0, 0), t00Red]]));
    expect(entry1.before.get(tileKey(0, 0))).toBeNull();
    expect(surface.revision).toBe(1);
    expect(Array.from(surface.grid.readRect({ x: 0, y: 0, width: 1, height: 1 }))).toEqual([255, 0, 0, 255]);

    // Step 2: paint tile (0, 0) blue and tile (1, 0) green
    const t00Blue = makeSolidTile(0, 0, 255, 255);
    const t10Green = makeSolidTile(0, 255, 0, 255);
    history.commitDiff(surface, new Map([
      [tileKey(0, 0), t00Blue],
      [tileKey(1, 0), t10Green],
    ]));
    expect(surface.revision).toBe(2);
    expect(surface.grid.tileCount).toBe(2);

    // Undo step 2 synchronously -> tile (0,0) back to red, tile (1,0) deleted
    expect(history.canUndo).toBe(true);
    expect(history.undoSync(surface)).toBe('applied');
    expect(surface.revision).toBe(3);
    expect(surface.grid.tileCount).toBe(1);
    expect(Array.from(surface.grid.readRect({ x: 0, y: 0, width: 1, height: 1 }))).toEqual([255, 0, 0, 255]);
    expect(surface.grid.hasTile(1, 0)).toBe(false);

    // Undo step 1 synchronously -> empty
    expect(history.undoSync(surface)).toBe('applied');
    expect(surface.grid.tileCount).toBe(0);
    expect(surface.hasNonZeroAlpha).toBe(false);
    expect(history.canUndo).toBe(false);

    // Redo step 1 and step 2 synchronously
    expect(history.canRedo).toBe(true);
    expect(history.redoSync(surface)).toBe('applied');
    expect(Array.from(surface.grid.readRect({ x: 0, y: 0, width: 1, height: 1 }))).toEqual([255, 0, 0, 255]);
    expect(history.redoSync(surface)).toBe('applied');
    expect(Array.from(surface.grid.readRect({ x: 0, y: 0, width: 1, height: 1 }))).toEqual([0, 0, 255, 255]);
    expect(Array.from(surface.grid.readRect({ x: 64, y: 0, width: 1, height: 1 }))).toEqual([0, 255, 0, 255]);
    expect(history.canRedo).toBe(false);

    // Drawing after an undo clears redo stack
    expect(history.undoSync(surface)).toBe('applied');
    expect(history.canRedo).toBe(true);
    history.commitDiff(surface, new Map([[tileKey(2, 0), makeSolidTile(9, 9, 9, 255)]]));
    expect(history.canRedo).toBe(false);

    surface.dispose();
  });

  it('compacts oldest tile entries into WebP refs when exceeding memory budget without truncating undo depth', async () => {
    const surface = await TileWorkingSurface.mount({
      width: 256,
      height: 256,
      cel: undefined,
      deviceMemory: 2,
    });
    // Small budget (40 KiB = ~2.5 tiles) to force compaction on a 4-step history
    const history = new TileHistory(surface.grid, 40 * 1024);
    const storedBlobs = new Map<string, Blob>();

    const encodeAndKeep = async (rgba: Uint8ClampedArray<ArrayBuffer>, bounds: { x: number; y: number; width: number; height: number }): Promise<RasterCel> => {
      const bytes = await encodeRasterEditWebp({
        data: rgba,
        width: bounds.width,
        height: bounds.height,
      } as ImageData);
      const hash = await hashRasterBytes(bytes.buffer);
      storedBlobs.set(hash, new Blob([bytes], { type: 'image/webp' }));
      return { ...bounds, hash };
    };

    // Push 4 steps across 4 tiles -> total raw tile bytes = 4 * 16 KiB (plus before/after) > 40 KiB
    const colors: Array<[number, number, number]> = [
      [10, 20, 30],
      [40, 50, 60],
      [70, 80, 90],
      [100, 110, 120],
    ];
    for (let i = 0; i < 4; i++) {
      history.commitDiff(surface, new Map([[tileKey(i, 0), makeSolidTile(...colors[i], 255)]]));
    }
    expect(history.depth).toBe(4);
    expect(history.needsCompaction).toBe(true);

    const compactedCount = await history.compact(encodeAndKeep);
    expect(compactedCount).toBeGreaterThan(0);
    // Stack depth is NEVER truncated!
    expect(history.depth).toBe(4);
    expect(history.totalTileBytes).toBeLessThanOrEqual(40 * 1024);
    expect(history.referencedHashes().size).toBeGreaterThan(0);

    // Undo ALL 4 steps (first recent tiles synchronously, then older compacted WebP entries asynchronously)
    for (let step = 3; step >= 0; step--) {
      const res = await history.undo(surface, async (hash) => storedBlobs.get(hash));
      expect(res).toBe(true);
      if (step > 0) {
        expect(surface.grid.hasTile(step, 0)).toBe(false);
        expect(Array.from(surface.grid.readRect({ x: (step - 1) * TILE_SIZE, y: 0, width: 1, height: 1 }))).toEqual([
          ...colors[step - 1],
          255,
        ]);
      } else {
        expect(surface.grid.tileCount).toBe(0);
      }
    }
    expect(history.canUndo).toBe(false);

    // Redo ALL 4 steps back to the final state
    for (let step = 0; step < 4; step++) {
      const res = await history.redo(surface, async (hash) => storedBlobs.get(hash));
      expect(res).toBe(true);
      expect(Array.from(surface.grid.readRect({ x: step * TILE_SIZE, y: 0, width: 1, height: 1 }))).toEqual([
        ...colors[step],
        255,
      ]);
    }
    expect(history.canRedo).toBe(false);

    // Verify TileUndoEntry shape exports
    const lastEntry: TileUndoEntry | undefined = history.peekUndo();
    expect(lastEntry).toBeDefined();
    surface.dispose();
  });

  it('guards against concurrent undo/redo during async compaction and compacted WebP restores (F6)', async () => {
    const surface = await TileWorkingSurface.mount({
      width: 256,
      height: 256,
      cel: undefined,
      deviceMemory: 2,
    });
    const history = new TileHistory(surface.grid, 36 * 1024);
    const storedBlobs = new Map<string, Blob>();
    const colors: Array<[number, number, number]> = [
      [15, 25, 35],
      [45, 55, 65],
      [75, 85, 95],
    ];
    for (let i = 0; i < 3; i++) {
      history.commitDiff(surface, new Map([[tileKey(i, 0), makeSolidTile(...colors[i], 255)]]));
    }

    // 1. If encodeAndKeep throws partway, #baseGrid is NOT corrupted for a later compact()
    let failOnce = true;
    await expect(
      history.compact(async (rgba, bounds) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('storage down');
        }
        const bytes = await encodeRasterEditWebp({ data: rgba, width: bounds.width, height: bounds.height } as ImageData);
        const hash = await hashRasterBytes(bytes.buffer);
        storedBlobs.set(hash, new Blob([bytes], { type: 'image/webp' }));
        return { ...bounds, hash };
      }),
    ).rejects.toThrow('storage down');

    const compacted = await history.compact(async (rgba, bounds) => {
      const bytes = await encodeRasterEditWebp({ data: rgba, width: bounds.width, height: bounds.height } as ImageData);
      const hash = await hashRasterBytes(bytes.buffer);
      storedBlobs.set(hash, new Blob([bytes], { type: 'image/webp' }));
      return { ...bounds, hash };
    });
    expect(compacted).toBeGreaterThan(0);

    // 2. Two rapid parallel undo() calls serialize cleanly and leave consistent stack/pixels
    const [u1, u2] = await Promise.all([
      history.undo(surface, async (hash) => storedBlobs.get(hash)),
      history.undo(surface, async (hash) => storedBlobs.get(hash)),
    ]);
    expect(u1).toBe(true);
    expect(u2).toBe(true);
    expect(history.depth).toBe(1);
    expect(history.redoDepth).toBe(2);
    expect(Array.from(surface.grid.readRect({ x: 0, y: 0, width: 1, height: 1 }))).toEqual([...colors[0], 255]);
    expect(surface.grid.hasTile(1, 0)).toBe(false);
    expect(surface.grid.hasTile(2, 0)).toBe(false);

    surface.dispose();
  });
});
