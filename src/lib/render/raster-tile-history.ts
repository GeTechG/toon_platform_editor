import decodeWebp from '@jsquash/webp/decode';
import { readRasterAsset } from '../draft/raster-store';
import type { RasterCel } from '../format/types';
import { rasterMemoryBudgets } from '../raster-brushes/memory-tier';
import type { Rect } from './raster-paint';
import { TILE_BYTES, TileGrid } from './raster-tile-grid';
import type { TileWorkingSurface } from './raster-tile-surface';

export interface TileDiffUndoEntry {
  readonly kind: 'tiles';
  readonly before: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer> | null>;
  readonly after: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer> | null>;
  readonly prevBounds: Rect | undefined;
  readonly nextBounds: Rect | undefined;
  readonly bytes: number;
}

export interface WebpCompactedUndoEntry {
  readonly kind: 'webp';
  readonly beforeCel: RasterCel | undefined;
  readonly afterCel: RasterCel | undefined;
  readonly prevBounds: Rect | undefined;
  readonly nextBounds: Rect | undefined;
  readonly bytes: 0;
}

export type TileUndoEntry = TileDiffUndoEntry | WebpCompactedUndoEntry;

export type TileHistorySyncResult = 'empty' | 'needs-async' | 'applied';

export type EncodeCompactedSnapshot = (
  rgba: Uint8ClampedArray<ArrayBuffer>,
  bounds: Rect,
) => Promise<RasterCel>;

function countDiffBytes(
  before: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer> | null>,
  after: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer> | null>,
): number {
  let tiles = 0;
  for (const tile of before.values()) {
    if (tile !== null) tiles += 1;
  }
  for (const tile of after.values()) {
    if (tile !== null) tiles += 1;
  }
  return tiles * TILE_BYTES;
}

async function decodeCelIntoGrid(
  surface: TileWorkingSurface,
  cel: RasterCel | undefined,
  readAsset: (hash: string) => Promise<Blob | undefined>,
): Promise<TileGrid> {
  const nextGrid = new TileGrid(surface.width, surface.height);
  if (cel) {
    const blob = await readAsset(cel.hash);
    if (!blob) {
      throw new Error('Raster drawing is unavailable');
    }
    const decoded = await decodeWebp(await blob.arrayBuffer());
    if (decoded.width !== cel.width || decoded.height !== cel.height) {
      throw new Error('Raster drawing dimensions do not match the cel');
    }
    nextGrid.writeRect({ x: cel.x, y: cel.y, width: cel.width, height: cel.height }, decoded.data);
    nextGrid.snapshot();
  }
  return nextGrid;
}

function applyDecodedGridToSurface(
  surface: TileWorkingSurface,
  nextGrid: TileGrid,
  bounds: Rect | undefined,
): void {
  const diff = new Map<number, Uint8ClampedArray<ArrayBuffer> | null>();
  for (const key of surface.grid.tiles.keys()) {
    if (!nextGrid.getTileByKey(key)) {
      diff.set(key, null);
    }
  }
  for (const [key, tile] of nextGrid.tiles) {
    if (surface.grid.getTileByKey(key) !== tile) {
      diff.set(key, tile);
    }
  }
  surface.applyTileDiff(diff, bounds ?? nextGrid.computeAlphaBounds() ?? null);
}

/**
 * Tile-level Undo/Redo history for the active `TileWorkingSurface`.
 *
 * - Normal Undo/Redo applies O(affected tiles) CoW tile diffs synchronously.
 * - When raw tile bytes exceed `budgetBytes` (16 MiB low-tier / 64 MiB standard),
 *   the oldest entries are compacted into WebP cel references without
 *   truncating Undo/Redo stack depth.
 */
export class TileHistory {
  readonly budgetBytes: number;
  #undoStack: TileUndoEntry[] = [];
  #redoStack: TileUndoEntry[] = [];
  #totalTileBytes = 0;
  #baseGrid: TileGrid;
  #lastCompactedCel: RasterCel | undefined;
  #compacting = false;
  #stackVersion = 0;
  #cleared = false;
  #opChain: Promise<void> = Promise.resolve();

  constructor(
    initialGrid: TileGrid,
    budgetBytes: number = rasterMemoryBudgets().tileHistoryBytes,
    initialCel?: RasterCel,
  ) {
    this.budgetBytes = budgetBytes;
    this.#baseGrid = initialGrid.fork();
    this.#lastCompactedCel = initialCel;
  }

  get depth(): number {
    return this.#undoStack.length;
  }

  get redoDepth(): number {
    return this.#redoStack.length;
  }

  get canUndo(): boolean {
    return this.#undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.#redoStack.length > 0;
  }

  get totalTileBytes(): number {
    return this.#totalTileBytes;
  }

  get needsCompaction(): boolean {
    return this.#totalTileBytes > this.budgetBytes;
  }

  get hasCompactedEntries(): boolean {
    return this.#undoStack.some((e) => e.kind === 'webp')
      || this.#redoStack.some((e) => e.kind === 'webp');
  }

  peekUndo(): TileUndoEntry | undefined {
    return this.#undoStack.at(-1);
  }

  peekRedo(): TileUndoEntry | undefined {
    return this.#redoStack.at(-1);
  }

  clearRedo(): void {
    if (this.#redoStack.length === 0) return;
    this.#redoStack = [];
    this.#recomputeTileBytes();
  }

  clear(initialGrid?: TileGrid, initialCel?: RasterCel): void {
    this.#cleared = true;
    this.#stackVersion += 1;
    this.#undoStack = [];
    this.#redoStack = [];
    this.#totalTileBytes = 0;
    if (initialGrid) {
      this.#baseGrid = initialGrid.fork();
      this.#cleared = false;
    }
    this.#lastCompactedCel = initialCel;
  }

  /**
   * Commits a tile diff (`key -> newTile | null`) against `surface`, captures
   * `before`/`after` CoW references, pushes a `TileDiffUndoEntry`, and clears Redo.
   */
  commitDiff(
    surface: TileWorkingSurface,
    diff: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer> | null>,
    nextBounds?: Rect | null,
  ): TileDiffUndoEntry {
    const prevBounds = surface.alphaBounds;
    const before = new Map<number, Uint8ClampedArray<ArrayBuffer> | null>();
    const after = new Map<number, Uint8ClampedArray<ArrayBuffer> | null>();

    // Seal surface CoW ownership so `before` and `after` tiles remain immutable.
    surface.grid.snapshot();
    for (const [key, tile] of diff) {
      const prevTile = surface.grid.getTileByKey(key) ?? null;
      const nextTile = tile ? new Uint8ClampedArray(tile) : null;
      if (prevTile === null && nextTile === null) continue;
      before.set(key, prevTile);
      after.set(key, nextTile);
    }

    surface.applyTileDiff(after, nextBounds);
    // Seal newly applied tiles in surface so future mutations CoW-clone instead of mutating `after`.
    surface.grid.snapshot();

    const entry: TileDiffUndoEntry = {
      kind: 'tiles',
      before,
      after,
      prevBounds,
      nextBounds: surface.alphaBounds,
      bytes: countDiffBytes(before, after),
    };
    this.pushEntry(entry);
    return entry;
  }

  /**
   * Pushes a pre-built `TileDiffUndoEntry` (already applied or ready to be
   * tracked; caller must have sealed CoW snapshots on `before`/`after` tiles).
   */
  pushEntry(entry: TileDiffUndoEntry): void {
    this.#cleared = false;
    this.#stackVersion += 1;
    this.#undoStack = [...this.#undoStack, entry];
    this.#redoStack = [];
    this.#recomputeTileBytes();
  }

  /** Fast synchronous Undo when the top entry is a tile diff. */
  undoSync(surface: TileWorkingSurface): TileHistorySyncResult {
    const entry = this.#undoStack.at(-1);
    if (!entry) return 'empty';
    if (entry.kind !== 'tiles') return 'needs-async';
    this.#stackVersion += 1;
    this.#undoStack = this.#undoStack.slice(0, -1);
    surface.applyTileDiff(entry.before, entry.prevBounds ?? null);
    surface.grid.snapshot();
    this.#redoStack = [...this.#redoStack, entry];
    return 'applied';
  }

  /** Fast synchronous Redo when the top redo entry is a tile diff. */
  redoSync(surface: TileWorkingSurface): TileHistorySyncResult {
    const entry = this.#redoStack.at(-1);
    if (!entry) return 'empty';
    if (entry.kind !== 'tiles') return 'needs-async';
    this.#stackVersion += 1;
    this.#redoStack = this.#redoStack.slice(0, -1);
    surface.applyTileDiff(entry.after, entry.nextBounds ?? null);
    surface.grid.snapshot();
    this.#undoStack = [...this.#undoStack, entry];
    return 'applied';
  }

  #enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#opChain.then(fn, fn);
    this.#opChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Undoes either synchronously (`tiles`) or by decoding compacted `webp`. */
  undo(
    surface: TileWorkingSurface,
    readAsset: (hash: string) => Promise<Blob | undefined> = readRasterAsset,
  ): Promise<boolean> {
    return this.#enqueueOp(async () => {
      if (this.#cleared || surface.disposed) return false;
      const sync = this.undoSync(surface);
      if (sync === 'empty') return false;
      if (sync === 'applied') return true;
      const entry = this.#undoStack.at(-1);
      if (!entry || entry.kind !== 'webp') return false;
      const version = this.#stackVersion;
      const nextGrid = await decodeCelIntoGrid(surface, entry.beforeCel, readAsset);
      if (this.#cleared || surface.disposed || this.#stackVersion !== version || this.#undoStack.at(-1) !== entry) {
        return false;
      }
      applyDecodedGridToSurface(surface, nextGrid, entry.prevBounds);
      surface.grid.snapshot();
      this.#stackVersion += 1;
      this.#undoStack = this.#undoStack.slice(0, -1);
      this.#redoStack = [...this.#redoStack, entry];
      this.#baseGrid = surface.grid.fork();
      this.#lastCompactedCel = entry.beforeCel;
      return true;
    });
  }

  /** Redoes either synchronously (`tiles`) or by decoding compacted `webp`. */
  redo(
    surface: TileWorkingSurface,
    readAsset: (hash: string) => Promise<Blob | undefined> = readRasterAsset,
  ): Promise<boolean> {
    return this.#enqueueOp(async () => {
      if (this.#cleared || surface.disposed) return false;
      const sync = this.redoSync(surface);
      if (sync === 'empty') return false;
      if (sync === 'applied') return true;
      const entry = this.#redoStack.at(-1);
      if (!entry || entry.kind !== 'webp') return false;
      const version = this.#stackVersion;
      const nextGrid = await decodeCelIntoGrid(surface, entry.afterCel, readAsset);
      if (this.#cleared || surface.disposed || this.#stackVersion !== version || this.#redoStack.at(-1) !== entry) {
        return false;
      }
      applyDecodedGridToSurface(surface, nextGrid, entry.nextBounds);
      surface.grid.snapshot();
      this.#stackVersion += 1;
      this.#redoStack = this.#redoStack.slice(0, -1);
      this.#undoStack = [...this.#undoStack, entry];
      this.#baseGrid = surface.grid.fork();
      this.#lastCompactedCel = entry.afterCel;
      return true;
    });
  }

  /**
   * Compacts the oldest `tiles` entries into WebP references until total
   * raw tile bytes fit within `budgetBytes` (without truncating stack depth).
   */
  async compact(encodeAndKeep: EncodeCompactedSnapshot): Promise<number> {
    if (this.#compacting || !this.needsCompaction || this.#cleared) return 0;
    this.#compacting = true;
    let compacted = 0;
    try {
      const workBase = this.#baseGrid.fork();
      let workLastCel = this.#lastCompactedCel;
      for (let i = 0; i < this.#undoStack.length && this.#totalTileBytes > this.budgetBytes; i++) {
        if (this.#cleared) break;
        const entry = this.#undoStack[i];
        if (entry.kind !== 'tiles') continue;

        let beforeCel: RasterCel | undefined;
        if (entry.prevBounds) {
          beforeCel = workLastCel;
          if (!beforeCel) {
            const rgba = workBase.exportRgba(entry.prevBounds);
            beforeCel = await encodeAndKeep(rgba, entry.prevBounds);
          }
        }
        if (this.#cleared || this.#undoStack[i] !== entry) break;

        // Apply `entry.after` onto isolated `workBase`; only commit `#baseGrid` once encoding succeeds.
        for (const [key, tile] of entry.after) {
          workBase.setTileByKey(key, tile);
        }
        workBase.snapshot();
        const nextBounds = entry.nextBounds ?? workBase.computeAlphaBounds();
        let afterCel: RasterCel | undefined;
        if (nextBounds) {
          const rgba = workBase.exportRgba(nextBounds);
          afterCel = await encodeAndKeep(rgba, nextBounds);
        }

        // Only mutate `#baseGrid` and the stack slot if the entry is still intact at `i`.
        if (this.#cleared || this.#undoStack[i] !== entry) break;

        this.#undoStack[i] = {
          kind: 'webp',
          beforeCel,
          afterCel,
          prevBounds: entry.prevBounds,
          nextBounds: entry.nextBounds,
          bytes: 0,
        };
        workLastCel = afterCel;
        this.#baseGrid = workBase.fork();
        this.#lastCompactedCel = afterCel;
        this.#recomputeTileBytes();
        compacted += 1;
      }
    } finally {
      this.#compacting = false;
    }
    return compacted;
  }

  /** All asset hashes referenced by compacted WebP undo/redo steps. */
  referencedHashes(): Set<string> {
    const hashes = new Set<string>();
    for (const entry of this.#undoStack) {
      if (entry.kind !== 'webp') continue;
      if (entry.beforeCel) hashes.add(entry.beforeCel.hash);
      if (entry.afterCel) hashes.add(entry.afterCel.hash);
    }
    for (const entry of this.#redoStack) {
      if (entry.kind !== 'webp') continue;
      if (entry.beforeCel) hashes.add(entry.beforeCel.hash);
      if (entry.afterCel) hashes.add(entry.afterCel.hash);
    }
    return hashes;
  }

  #recomputeTileBytes(): void {
    let total = 0;
    for (const entry of this.#undoStack) total += entry.bytes;
    for (const entry of this.#redoStack) total += entry.bytes;
    this.#totalTileBytes = total;
  }
}
