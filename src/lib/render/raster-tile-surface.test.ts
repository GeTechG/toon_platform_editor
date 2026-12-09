import { describe, expect, it } from 'bun:test';
import decodeWebp from '@jsquash/webp/decode';
import encodeWebp from '@jsquash/webp/encode';
import { hashRasterBytes } from '../format/project';
import { encodeRasterEditWebp } from './raster-pixels';
import { RasterMemoryLimitError } from './raster-paint';
import { TILE_SIZE, tileKey } from './raster-tile-grid';
import { TileWorkingSurface } from './raster-tile-surface';

describe('TileWorkingSurface lifecycle, bounds, and VP8L exact export', () => {
  it('mounts an empty cell with 0 allocated tiles and revision 0', async () => {
    const surface = await TileWorkingSurface.mount({
      width: 1920,
      height: 1920,
      cel: undefined,
      deviceMemory: 2,
    });

    expect(surface.revision).toBe(0);
    expect(surface.grid.tileCount).toBe(0);
    expect(surface.hasNonZeroAlpha).toBe(false);
    expect(surface.alphaBounds).toBeUndefined();
    expect(surface.exportForEncode()).toBeNull();
    surface.dispose();
  });

  it('rejects mounting a legacy 4096x4096 cel on low-tier before decoding or allocating', async () => {
    let readCalled = false;
    await expect(TileWorkingSurface.mount({
      width: 4096,
      height: 4096,
      cel: { x: 0, y: 0, width: 4096, height: 4096, hash: 'a'.repeat(64) },
      deviceMemory: 2,
      readAsset: async () => {
        readCalled = true;
        return undefined;
      },
    })).rejects.toBeInstanceOf(RasterMemoryLimitError);

    expect(readCalled).toBe(false);
  });

  it('mounts a lossless WebP cel into sparse tiles, preserves hidden RGB under alpha=0, and exports VP8L exact:1', async () => {
    const celW = 80;
    const celH = 70;
    const celPixels = new Uint8ClampedArray(celW * celH * 4);
    // Visible pixel at local (5, 5) -> sheet (25, 25)
    celPixels.set([12, 34, 56, 200], (5 * celW + 5) * 4);
    // Hidden RGB under alpha=0 at local (12, 10) -> sheet (32, 30), inside bounds
    celPixels.set([231, 17, 181, 0], (10 * celW + 12) * 4);
    // Visible pixel at local (75, 65) -> sheet (95, 85)
    celPixels.set([200, 100, 50, 255], (65 * celW + 75) * 4);

    const bytes = new Uint8Array(
      await encodeWebp({ width: celW, height: celH, data: celPixels } as ImageData, { lossless: 1, exact: 1 }),
    );
    const hash = await hashRasterBytes(bytes.buffer);
    const blob = new Blob([bytes], { type: 'image/webp' });

    const surface = await TileWorkingSurface.mount({
      width: 256,
      height: 256,
      cel: { x: 20, y: 20, width: celW, height: celH, hash },
      deviceMemory: 2,
      readAsset: async (h) => (h === hash ? blob : undefined),
    });

    expect(surface.revision).toBe(0);
    expect(surface.hasNonZeroAlpha).toBe(true);
    expect(surface.alphaBounds).toEqual({ x: 25, y: 25, width: 71, height: 61 });
    // Only tiles covering (25,25), (32,30), and (95,85) are non-zero: (0,0) and (1,1)
    expect(surface.grid.tileCount).toBe(2);

    const exported = surface.exportForEncode();
    expect(exported).not.toBeNull();
    expect(exported!.bounds).toEqual({ x: 25, y: 25, width: 71, height: 61 });

    const encodedBytes = await encodeRasterEditWebp({
      data: exported!.rgba,
      width: exported!.bounds.width,
      height: exported!.bounds.height,
    } as ImageData);
    const decoded = await decodeWebp(encodedBytes.buffer);
    const hiddenOffset = ((30 - 25) * exported!.bounds.width + (32 - 25)) * 4;
    expect(Array.from(decoded.data.subarray(hiddenOffset, hiddenOffset + 4))).toEqual([231, 17, 181, 0]);
    surface.dispose();
  });

  it('returns null from exportForEncode when erased completely to alpha=0 even if hidden RGB remains', async () => {
    const surface = await TileWorkingSurface.mount({
      width: 128,
      height: 128,
      cel: undefined,
      deviceMemory: 2,
    });
    const tile = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
    tile.set([10, 20, 30, 255], 0);
    surface.applyTileDiff(new Map([[tileKey(0, 0), tile]]));
    expect(surface.revision).toBe(1);
    expect(surface.hasNonZeroAlpha).toBe(true);
    expect(surface.exportForEncode()).not.toBeNull();

    // Erase alpha to 0 while leaving hidden RGB
    const erased = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
    erased.set([10, 20, 30, 0], 0);
    surface.applyTileDiff(new Map([[tileKey(0, 0), erased]]));
    expect(surface.revision).toBe(2);
    expect(surface.hasNonZeroAlpha).toBe(false);
    expect(surface.alphaBounds).toBeUndefined();
    expect(surface.exportForEncode()).toBeNull();
    surface.dispose();
  });

  it('syncDisplaySurface updates only dirty 64x64 tiles and clears pruned tiles', async () => {
    const putCalls: Array<{ dx: number; dy: number; dirtyWidth?: number; dirtyHeight?: number }> = [];
    const clearCalls: Array<{ x: number; y: number; w: number; h: number }> = [];
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        putImageData: (_img: ImageData, dx: number, dy: number, _dirtyX = 0, _dirtyY = 0, dirtyWidth?: number, dirtyHeight?: number) => {
          putCalls.push({ dx, dy, dirtyWidth, dirtyHeight });
        },
        clearRect: (x: number, y: number, w: number, h: number) => {
          clearCalls.push({ x, y, w, h });
        },
      }),
    };

    const surface = await TileWorkingSurface.mount({
      width: 100,
      height: 100,
      cel: undefined,
      deviceMemory: 2,
    });

    const t00 = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
    t00.set([255, 0, 0, 255], 0);
    const t11 = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
    t11.set([0, 255, 0, 255], 0);

    surface.applyTileDiff(new Map([
      [tileKey(0, 0), t00],
      [tileKey(1, 1), t11],
    ]));

    surface.syncDisplaySurface(() => fakeCanvas as unknown as OffscreenCanvas);
    expect(putCalls).toHaveLength(2);
    expect(putCalls[0]).toEqual({ dx: 0, dy: 0, dirtyWidth: 64, dirtyHeight: 64 });
    // Edge tile (1, 1) on 100x100 sheet clips to 36x36
    expect(putCalls[1]).toEqual({ dx: 64, dy: 64, dirtyWidth: 36, dirtyHeight: 36 });
    expect(surface.dirtyDisplayTiles.size).toBe(0);

    // Calling syncDisplaySurface again with no new dirtiness does zero putImageData calls
    surface.syncDisplaySurface(() => fakeCanvas as unknown as OffscreenCanvas);
    expect(putCalls).toHaveLength(2);

    // Deleting tile (1, 1) issues a single clearRect for its region
    surface.applyTileDiff(new Map([[tileKey(1, 1), null]]));
    surface.syncDisplaySurface(() => fakeCanvas as unknown as OffscreenCanvas);
    expect(clearCalls).toEqual([{ x: 64, y: 64, w: 36, h: 36 }]);
    surface.dispose();
  });

  it('rejects mounting a legacy 4096x4096 sheet with a small 200x200 cel on low-tier (F10)', async () => {
    let readAssetCalls = 0;
    await expect(
      TileWorkingSurface.mount({
        width: 4096,
        height: 4096,
        cel: { x: 100, y: 100, width: 200, height: 200, hash: 'b'.repeat(64) },
        deviceMemory: 2,
        readAsset: async () => {
          readAssetCalls += 1;
          return undefined;
        },
      }),
    ).rejects.toBeInstanceOf(RasterMemoryLimitError);
    expect(readAssetCalls).toBe(0);
  });
});
