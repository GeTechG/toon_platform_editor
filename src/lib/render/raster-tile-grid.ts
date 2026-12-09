import type { Rect } from './raster-paint';

export const TILE_SIZE = 64;
export const TILE_BYTES = TILE_SIZE * TILE_SIZE * 4;

export function tileKey(tx: number, ty: number): number {
  return (ty << 16) | (tx & 0xffff);
}

export function tileCoords(key: number): readonly [number, number] {
  return [key & 0xffff, key >>> 16];
}

export function isTileAllZero(tile: Uint8ClampedArray): boolean {
  const words = new Uint32Array(tile.buffer, tile.byteOffset, tile.byteLength >> 2);
  for (let i = 0; i < words.length; i++) {
    if (words[i] !== 0) return false;
  }
  return true;
}

/**
 * Sparse Copy-on-Write 64×64 RGBA tile grid backing one editable raster sheet.
 * Empty (all-zero) tiles are never allocated; tiles containing non-zero RGB
 * beneath `alpha = 0` are preserved for lossless WebP (`VP8L exact: 1`).
 */
export class TileGrid {
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
  readonly #tiles: Map<number, Uint8ClampedArray<ArrayBuffer>>;
  readonly #owned: Set<number>;

  constructor(
    width: number,
    height: number,
    initialTiles?: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer>>,
    ownedKeys?: Iterable<number>,
  ) {
    this.width = Math.max(0, width);
    this.height = Math.max(0, height);
    this.cols = Math.ceil(this.width / TILE_SIZE);
    this.rows = Math.ceil(this.height / TILE_SIZE);
    this.#tiles = initialTiles ? new Map(initialTiles) : new Map();
    this.#owned = new Set(ownedKeys);
  }

  get tiles(): ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer>> {
    return this.#tiles;
  }

  get tileCount(): number {
    return this.#tiles.size;
  }

  get byteLength(): number {
    return this.#tiles.size * TILE_BYTES;
  }

  hasTile(tx: number, ty: number): boolean {
    return this.#tiles.has(tileKey(tx, ty));
  }

  getTile(tx: number, ty: number): Uint8ClampedArray<ArrayBuffer> | undefined {
    return this.#tiles.get(tileKey(tx, ty));
  }

  getTileByKey(key: number): Uint8ClampedArray<ArrayBuffer> | undefined {
    return this.#tiles.get(key);
  }

  /**
   * Returns a mutable 64×64 RGBA buffer for `(tx, ty)`, allocating a zeroed
   * tile if absent or Copy-on-Write cloning if shared with another snapshot.
   */
  writableTile(tx: number, ty: number): Uint8ClampedArray<ArrayBuffer> {
    return this.writableTileByKey(tileKey(tx, ty));
  }

  writableTileByKey(key: number): Uint8ClampedArray<ArrayBuffer> {
    const existing = this.#tiles.get(key);
    if (existing) {
      if (this.#owned.has(key)) return existing;
      const copy = new Uint8ClampedArray(existing);
      this.#tiles.set(key, copy);
      this.#owned.add(key);
      return copy;
    }
    const fresh = new Uint8ClampedArray(TILE_BYTES);
    this.#tiles.set(key, fresh);
    this.#owned.add(key);
    return fresh;
  }

  /** Marks an externally provided tile as shared/immutable and stores it. */
  setTileByKey(key: number, tile: Uint8ClampedArray<ArrayBuffer> | null): void {
    this.#owned.delete(key);
    if (!tile || isTileAllZero(tile)) {
      this.#tiles.delete(key);
      return;
    }
    this.#tiles.set(key, tile);
  }

  deleteTile(tx: number, ty: number): boolean {
    return this.deleteTileByKey(tileKey(tx, ty));
  }

  deleteTileByKey(key: number): boolean {
    this.#owned.delete(key);
    return this.#tiles.delete(key);
  }

  /** Removes a tile from the sparse map only if every RGBA byte is 0. */
  pruneTileByKey(key: number): boolean {
    const tile = this.#tiles.get(key);
    if (!tile || !isTileAllZero(tile)) return false;
    this.#owned.delete(key);
    this.#tiles.delete(key);
    return true;
  }

  /**
   * Returns a shallow Copy-on-Write fork sharing all current tile buffers.
   * Both parent and fork mark all existing tiles non-owned so any subsequent
   * write clones only the touched tile(s).
   */
  fork(): TileGrid {
    this.#owned.clear();
    return new TileGrid(this.width, this.height, this.#tiles);
  }

  /** Seals current ownership and returns an immutable tile map snapshot. */
  snapshot(): Map<number, Uint8ClampedArray<ArrayBuffer>> {
    this.#owned.clear();
    return new Map(this.#tiles);
  }

  /** Replaces all tiles with a fresh sparse snapshot (marked shared). */
  replaceAll(tiles: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer>>): void {
    this.#owned.clear();
    this.#tiles.clear();
    for (const [key, tile] of tiles) {
      this.#tiles.set(key, tile);
    }
  }

  /**
   * Reads a sheet-space rectangle into a contiguous RGBA buffer (padding any
   * out-of-bounds or missing tile pixels with 0).
   */
  readRect(rect: Rect, out?: Uint8ClampedArray<ArrayBuffer>): Uint8ClampedArray<ArrayBuffer> {
    const target = out ?? new Uint8ClampedArray(Math.max(0, rect.width) * Math.max(0, rect.height) * 4);
    if (out) target.fill(0);
    if (rect.width <= 0 || rect.height <= 0 || this.#tiles.size === 0) return target;

    const x0 = Math.max(0, rect.x);
    const y0 = Math.max(0, rect.y);
    const x1 = Math.min(this.width, rect.x + rect.width);
    const y1 = Math.min(this.height, rect.y + rect.height);
    if (x0 >= x1 || y0 >= y1) return target;

    const txStart = Math.floor(x0 / TILE_SIZE);
    const tyStart = Math.floor(y0 / TILE_SIZE);
    const txEnd = Math.floor((x1 - 1) / TILE_SIZE);
    const tyEnd = Math.floor((y1 - 1) / TILE_SIZE);

    for (let ty = tyStart; ty <= tyEnd; ty++) {
      const tileTop = ty * TILE_SIZE;
      const copyTop = Math.max(y0, tileTop);
      const copyBottom = Math.min(y1, tileTop + TILE_SIZE);
      for (let tx = txStart; tx <= txEnd; tx++) {
        const tile = this.#tiles.get(tileKey(tx, ty));
        if (!tile) continue;
        const tileLeft = tx * TILE_SIZE;
        const copyLeft = Math.max(x0, tileLeft);
        const copyRight = Math.min(x1, tileLeft + TILE_SIZE);
        const rowBytes = (copyRight - copyLeft) * 4;
        for (let py = copyTop; py < copyBottom; py++) {
          const srcOff = ((py - tileTop) * TILE_SIZE + (copyLeft - tileLeft)) * 4;
          const dstOff = ((py - rect.y) * rect.width + (copyLeft - rect.x)) * 4;
          target.set(tile.subarray(srcOff, srcOff + rowBytes), dstOff);
        }
      }
    }
    return target;
  }

  /**
   * Reads `rect` expanded by `border` pixels (clamped to sheet dimensions),
   * seamlessly crossing 64×64 tile boundaries.
   */
  readRectWithBorder(
    rect: Rect,
    border: number,
  ): { readonly rect: Rect; readonly data: Uint8ClampedArray<ArrayBuffer> } {
    const pad = Math.max(0, Math.ceil(border));
    const x = Math.max(0, rect.x - pad);
    const y = Math.max(0, rect.y - pad);
    const right = Math.min(this.width, rect.x + rect.width + pad);
    const bottom = Math.min(this.height, rect.y + rect.height + pad);
    const clamped: Rect = {
      x,
      y,
      width: Math.max(0, right - x),
      height: Math.max(0, bottom - y),
    };
    return { rect: clamped, data: this.readRect(clamped) };
  }

  /**
   * Writes a contiguous RGBA rectangle into the sparse tiles, returning the
   * keys of tiles whose buffers were actually modified (or pruned).
   */
  writeRect(rect: Rect, rgba: Uint8ClampedArray): number[] {
    const x0 = Math.max(0, rect.x);
    const y0 = Math.max(0, rect.y);
    const x1 = Math.min(this.width, rect.x + rect.width);
    const y1 = Math.min(this.height, rect.y + rect.height);
    if (x0 >= x1 || y0 >= y1) return [];

    const txStart = Math.floor(x0 / TILE_SIZE);
    const tyStart = Math.floor(y0 / TILE_SIZE);
    const txEnd = Math.floor((x1 - 1) / TILE_SIZE);
    const tyEnd = Math.floor((y1 - 1) / TILE_SIZE);
    const touched: number[] = [];

    for (let ty = tyStart; ty <= tyEnd; ty++) {
      const tileTop = ty * TILE_SIZE;
      const copyTop = Math.max(y0, tileTop);
      const copyBottom = Math.min(y1, tileTop + TILE_SIZE);
      for (let tx = txStart; tx <= txEnd; tx++) {
        const key = tileKey(tx, ty);
        const tileLeft = tx * TILE_SIZE;
        const copyLeft = Math.max(x0, tileLeft);
        const copyRight = Math.min(x1, tileLeft + TILE_SIZE);
        const copyWidth = copyRight - copyLeft;
        const rowBytes = copyWidth * 4;

        let existing = this.#tiles.get(key);
        let tileChanged = false;
        for (let py = copyTop; py < copyBottom; py++) {
          const srcOff = ((py - rect.y) * rect.width + (copyLeft - rect.x)) * 4;
          const dstOff = ((py - tileTop) * TILE_SIZE + (copyLeft - tileLeft)) * 4;
          const srcRow = rgba.subarray(srcOff, srcOff + rowBytes);
          if (!existing) {
            let anyNonZero = false;
            for (let i = 0; i < rowBytes; i++) {
              if (srcRow[i] !== 0) {
                anyNonZero = true;
                break;
              }
            }
            if (!anyNonZero) continue;
            existing = this.writableTileByKey(key);
          } else if (!tileChanged) {
            for (let i = 0; i < rowBytes; i++) {
              if (existing[dstOff + i] !== srcRow[i]) {
                existing = this.writableTileByKey(key);
                tileChanged = true;
                break;
              }
            }
            if (!tileChanged) continue;
          }
          existing.set(srcRow, dstOff);
          tileChanged = true;
        }
        if (tileChanged) {
          this.pruneTileByKey(key);
          touched.push(key);
        }
      }
    }
    return touched;
  }

  /** Writes a single horizontal RGBA pixel span `[x, x + width)` at row `y`. */
  writeSpan(
    x: number,
    y: number,
    width: number,
    src: Uint8ClampedArray,
    srcByteOffset = 0,
  ): number[] {
    if (y < 0 || y >= this.height || width <= 0) return [];
    const x0 = Math.max(0, x);
    const x1 = Math.min(this.width, x + width);
    if (x0 >= x1) return [];

    const ty = Math.floor(y / TILE_SIZE);
    const localY = y - ty * TILE_SIZE;
    const txStart = Math.floor(x0 / TILE_SIZE);
    const txEnd = Math.floor((x1 - 1) / TILE_SIZE);
    const touched: number[] = [];

    for (let tx = txStart; tx <= txEnd; tx++) {
      const key = tileKey(tx, ty);
      const tileLeft = tx * TILE_SIZE;
      const copyLeft = Math.max(x0, tileLeft);
      const copyRight = Math.min(x1, tileLeft + TILE_SIZE);
      const rowBytes = (copyRight - copyLeft) * 4;
      const srcOff = srcByteOffset + (copyLeft - x) * 4;
      const dstOff = (localY * TILE_SIZE + (copyLeft - tileLeft)) * 4;
      const srcRow = src.subarray(srcOff, srcOff + rowBytes);

      let tile = this.#tiles.get(key);
      if (!tile) {
        let anyNonZero = false;
        for (let i = 0; i < rowBytes; i++) {
          if (srcRow[i] !== 0) {
            anyNonZero = true;
            break;
          }
        }
        if (!anyNonZero) continue;
        tile = this.writableTileByKey(key);
      } else {
        let differs = false;
        for (let i = 0; i < rowBytes; i++) {
          if (tile[dstOff + i] !== srcRow[i]) {
            differs = true;
            break;
          }
        }
        if (!differs) continue;
        tile = this.writableTileByKey(key);
      }
      tile.set(srcRow, dstOff);
      this.pruneTileByKey(key);
      touched.push(key);
    }
    return touched;
  }

  /**
   * Computes tight bounding box of pixels with `alpha > 0` by scanning only
   * allocated tiles. Ignores hidden RGB under `alpha = 0`.
   */
  computeAlphaBounds(): Rect | undefined {
    if (this.#tiles.size === 0) return undefined;
    let left = this.width;
    let top = this.height;
    let right = -1;
    let bottom = -1;

    for (const [key, tile] of this.#tiles) {
      const [tx, ty] = tileCoords(key);
      const originX = tx * TILE_SIZE;
      const originY = ty * TILE_SIZE;
      const maxCol = Math.min(TILE_SIZE, this.width - originX);
      const maxRow = Math.min(TILE_SIZE, this.height - originY);
      for (let row = 0; row < maxRow; row++) {
        const py = originY + row;
        const rowBase = row * TILE_SIZE * 4;
        for (let col = 0; col < maxCol; col++) {
          if (tile[rowBase + col * 4 + 3] === 0) continue;
          const px = originX + col;
          if (px < left) left = px;
          if (px > right) right = px;
          if (py < top) top = py;
          if (py > bottom) bottom = py;
        }
      }
    }

    if (right < 0) return undefined;
    return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  }

  /** Exports `rect` into a fresh tightly packed `Uint8ClampedArray<ArrayBuffer>`. */
  exportRgba(rect: Rect = { x: 0, y: 0, width: this.width, height: this.height }): Uint8ClampedArray<ArrayBuffer> {
    return this.readRect(rect);
  }
}
