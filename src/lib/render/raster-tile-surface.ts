import decodeWebp from '@jsquash/webp/decode';
import { readRasterAsset } from '../draft/raster-store';
import type { RasterCel } from '../format/types';
import { admitsWorkRect } from '../raster-brushes/memory-tier';
import { RasterMemoryLimitError, type Rect } from './raster-paint';
import { TILE_SIZE, TileGrid, tileCoords } from './raster-tile-grid';

export interface TileWorkingSurfaceMountOptions {
  readonly width: number;
  readonly height: number;
  readonly cel: RasterCel | undefined;
  readonly deviceMemory?: number;
  readonly readAsset?: (hash: string) => Promise<Blob | undefined>;
}

export type TileDisplayCanvas = HTMLCanvasElement | OffscreenCanvas;

type TileDisplay2DContext = {
  putImageData(
    imageData: ImageData,
    dx: number,
    dy: number,
    dirtyX?: number,
    dirtyY?: number,
    dirtyWidth?: number,
    dirtyHeight?: number,
  ): void;
  clearRect(x: number, y: number, w: number, h: number): void;
};

function defaultCreateDisplayCanvas(width: number, height: number): TileDisplayCanvas | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return null;
}

/**
 * Single active in-memory working surface for the currently edited raster cel,
 * backed by a sparse 64×64 Copy-on-Write `TileGrid` and an incremental display canvas.
 */
export class TileWorkingSurface {
  readonly width: number;
  readonly height: number;
  readonly grid: TileGrid;
  #revision = 0;
  #alphaBounds: Rect | undefined;
  #mountedCel: RasterCel | undefined;
  readonly #dirtyDisplayTiles = new Set<number>();
  #displayCanvas: TileDisplayCanvas | null = null;
  #displayCtx: TileDisplay2DContext | null = null;
  #displayInitialized = false;
  #disposed = false;
  readonly #deviceMemory?: number;

  private constructor(
    width: number,
    height: number,
    grid: TileGrid,
    alphaBounds: Rect | undefined,
    mountedCel: RasterCel | undefined,
    deviceMemory?: number,
  ) {
    this.width = width;
    this.height = height;
    this.grid = grid;
    this.#alphaBounds = alphaBounds;
    this.#mountedCel = mountedCel;
    this.#deviceMemory = deviceMemory;
    for (const key of grid.tiles.keys()) {
      this.#dirtyDisplayTiles.add(key);
    }
  }

  static async mount(options: TileWorkingSurfaceMountOptions): Promise<TileWorkingSurface> {
    const { width, height, cel, deviceMemory, readAsset = readRasterAsset } = options;
    const admitted = admitsWorkRect(width, height, deviceMemory);
    if (!admitted.ok) {
      throw new RasterMemoryLimitError('work-rect', admitted.bytes, admitted.limitBytes);
    }

    const grid = new TileGrid(width, height);
    if (!cel) {
      return new TileWorkingSurface(width, height, grid, undefined, undefined, deviceMemory);
    }

    const blob = await readAsset(cel.hash);
    if (!blob) {
      throw new Error('Raster drawing is unavailable');
    }
    const decoded = await decodeWebp(await blob.arrayBuffer());
    if (decoded.width !== cel.width || decoded.height !== cel.height) {
      throw new Error('Raster drawing dimensions do not match the cel');
    }

    grid.writeRect({ x: cel.x, y: cel.y, width: cel.width, height: cel.height }, decoded.data);
    // Seal initial CoW ownership so subsequent snapshots/diffs preserve base tiles cleanly.
    grid.snapshot();
    const bounds = grid.computeAlphaBounds();
    return new TileWorkingSurface(width, height, grid, bounds, cel, deviceMemory);
  }

  get revision(): number {
    return this.#revision;
  }

  get alphaBounds(): Rect | undefined {
    return this.#alphaBounds;
  }

  get hasNonZeroAlpha(): boolean {
    return this.#alphaBounds !== undefined;
  }

  get mountedCel(): RasterCel | undefined {
    return this.#mountedCel;
  }

  setMountedCel(cel: RasterCel | undefined): void {
    this.#mountedCel = cel;
  }

  get dirtyDisplayTiles(): ReadonlySet<number> {
    return this.#dirtyDisplayTiles;
  }

  get displayCanvas(): TileDisplayCanvas | null {
    return this.#displayCanvas;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  markDirtyTiles(keys: Iterable<number>): void {
    for (const key of keys) {
      this.#dirtyDisplayTiles.add(key);
    }
  }

  /**
   * Applies a tile diff (`key -> tile | null`) in O(diff.size), marks touched
   * tiles dirty for incremental display sync, updates `alphaBounds`, and bumps
   * `revision`.
   */
  applyTileDiff(
    diff: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer> | null>,
    nextBounds?: Rect | null,
  ): void {
    for (const [key, tile] of diff) {
      this.grid.setTileByKey(key, tile);
      this.#dirtyDisplayTiles.add(key);
    }
    this.#alphaBounds = nextBounds === undefined
      ? this.grid.computeAlphaBounds()
      : (nextBounds ?? undefined);
    this.#revision += 1;
  }

  /** Marks a live mutation (e.g. direct grid write) and recomputes bounds. */
  notifyGridChanged(touchedKeys: Iterable<number>, nextBounds?: Rect | null): void {
    for (const key of touchedKeys) {
      this.#dirtyDisplayTiles.add(key);
    }
    this.#alphaBounds = nextBounds === undefined
      ? this.grid.computeAlphaBounds()
      : (nextBounds ?? undefined);
    this.#revision += 1;
  }

  /**
   * Computes tight `alphaBounds` and extracts a tightly packed RGBA buffer
   * ready for zero-copy transfer to `encodeRasterEditWebp` (`VP8L exact: 1`).
   * Returns `null` when all pixels have `alpha === 0` (erase-to-empty).
   */
  exportForEncode(): { readonly bounds: Rect; readonly rgba: Uint8ClampedArray<ArrayBuffer> } | null {
    const bounds = this.#alphaBounds ?? this.grid.computeAlphaBounds();
    if (!bounds) return null;
    const admitted = admitsWorkRect(bounds.width, bounds.height, this.#deviceMemory);
    if (!admitted.ok) {
      throw new RasterMemoryLimitError('work-rect', admitted.bytes, admitted.limitBytes);
    }
    this.#alphaBounds = bounds;
    return {
      bounds,
      rgba: this.grid.exportRgba(bounds),
    };
  }

  /**
   * Synchronizes only dirty 64×64 tiles into the backing display canvas via
   * `putImageData` / `clearRect`.
   */
  syncDisplaySurface(
    createCanvas: (width: number, height: number) => TileDisplayCanvas | null = defaultCreateDisplayCanvas,
  ): TileDisplayCanvas | null {
    if (this.#disposed || this.width <= 0 || this.height <= 0) return null;
    if (!this.#displayCanvas) {
      const canvas = createCanvas(this.width, this.height);
      if (!canvas) return null;
      canvas.width = this.width;
      canvas.height = this.height;
      const ctx = canvas.getContext('2d') as TileDisplay2DContext | null;
      if (!ctx) return null;
      this.#displayCanvas = canvas;
      this.#displayCtx = ctx;
      if (!this.#displayInitialized) {
        for (const key of this.grid.tiles.keys()) {
          this.#dirtyDisplayTiles.add(key);
        }
        this.#displayInitialized = true;
      }
    } else if (this.#displayCanvas.width !== this.width || this.#displayCanvas.height !== this.height) {
      this.#displayCanvas.width = this.width;
      this.#displayCanvas.height = this.height;
      for (const key of this.grid.tiles.keys()) {
        this.#dirtyDisplayTiles.add(key);
      }
    }

    const ctx = this.#displayCtx;
    if (!ctx || this.#dirtyDisplayTiles.size === 0) {
      return this.#displayCanvas;
    }

    for (const key of this.#dirtyDisplayTiles) {
      const [tx, ty] = tileCoords(key);
      const ox = tx * TILE_SIZE;
      const oy = ty * TILE_SIZE;
      if (ox >= this.width || oy >= this.height) continue;
      const tileW = Math.min(TILE_SIZE, this.width - ox);
      const tileH = Math.min(TILE_SIZE, this.height - oy);
      const tile = this.grid.getTileByKey(key);
      if (!tile) {
        ctx.clearRect(ox, oy, tileW, tileH);
        continue;
      }
      const imageData = typeof ImageData !== 'undefined'
        ? new ImageData(tile, TILE_SIZE, TILE_SIZE)
        : ({ data: tile, width: TILE_SIZE, height: TILE_SIZE } as ImageData);
      ctx.putImageData(imageData, ox, oy, 0, 0, tileW, tileH);
    }

    this.#dirtyDisplayTiles.clear();
    return this.#displayCanvas;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#dirtyDisplayTiles.clear();
    this.grid.replaceAll(new Map());
    if (this.#displayCanvas) {
      this.#displayCanvas.width = 0;
      this.#displayCanvas.height = 0;
      this.#displayCanvas = null;
    }
    this.#displayCtx = null;
  }
}
