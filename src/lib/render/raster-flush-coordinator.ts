import { hashRasterBytes } from '../format/project';
import type { Cell, Layer, RasterCel, ToonDocument } from '../format/types';
import { resolveCell } from '../model/cells';
import { sameRasterCel } from '../model/operations';
import { encodeRasterPixels } from './raster-encode';
import { runRasterCommitTransaction } from './raster-handoff';
import type { RasterPaint, Rect } from './raster-paint';
import type { TileWorkingSurface } from './raster-tile-surface';

export const FLUSH_DEBOUNCE_MS = 900;

export interface ActiveTileFlushTarget {
  readonly surface: TileWorkingSurface;
  readonly row: Layer;
  readonly frame: number;
  ownedCell: Cell;
  readonly layerIndex?: number;
}

export interface FlushPhaseTimingsMs {
  readonly boundsMs: number;
  readonly encodeMs: number;
  readonly hashMs: number;
  readonly storeMs: number;
}

export interface FlushStats {
  readonly encodeCount: number;
  readonly flushCount: number;
  readonly invalidatedCount: number;
  readonly lastPhasesMs: FlushPhaseTimingsMs;
}

export interface RasterFlushCoordinatorHost {
  readonly target: () => ActiveTileFlushTarget | null;
  readonly doc: () => ToonDocument;
  readonly debounceMs?: number;
  readonly encodeWebp?: (
    rgba: Uint8ClampedArray<ArrayBuffer>,
    width: number,
    height: number,
  ) => Promise<Uint8Array<ArrayBuffer>>;
  readonly keepAsset: (hash: string, blob: Blob) => Promise<boolean>;
  readonly withStorage?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly applyCel: (
    layerIndex: number,
    frameIndex: number,
    cel: RasterCel | undefined,
    durable: boolean,
  ) => void;
  readonly onSessionOnly?: () => void;
  readonly onError?: (err: unknown) => void;
  readonly onFlushed?: (
    cel: RasterCel | undefined,
    revision: number,
    durable: boolean,
    blob?: Blob,
  ) => void;
  readonly onSettled?: () => void;
}

function defaultEncodeWebp(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const imageData = typeof ImageData !== 'undefined'
    ? new ImageData(rgba, width, height)
    : ({ data: rgba, width, height } as ImageData);
  return encodeRasterPixels(imageData);
}

/**
 * Coordinates debounced background WebP (`VP8L exact: 1`) encoding and IDB
 * storage for the active `TileWorkingSurface`, coalescing rapid stroke/Undo
 * bursts into a single encode while providing immediate `settle()` barriers.
 */
export class RasterFlushCoordinator {
  readonly #host: RasterFlushCoordinatorHost;
  readonly #debounceMs: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inFlight: Promise<void> | null = null;
  #flushedSurface: TileWorkingSurface | null = null;
  #flushedRevision = 0;
  #encodeCount = 0;
  #flushCount = 0;
  #invalidatedCount = 0;
  #lastPhasesMs: FlushPhaseTimingsMs = { boundsMs: 0, encodeMs: 0, hashMs: 0, storeMs: 0 };
  #paused = false;
  #idleWaiters: Array<() => void> = [];

  constructor(host: RasterFlushCoordinatorHost) {
    this.#host = host;
    this.#debounceMs = host.debounceMs ?? FLUSH_DEBOUNCE_MS;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /**
   * Pauses/resumes debounced background flushing (e.g., while an interactive
   * `StrokeTileScratch` is mutating live surface tiles before commit/discard).
   */
  setPaused(paused: boolean): void {
    if (this.#paused === paused) return;
    this.#paused = paused;
    if (paused) {
      this.cancelTimer();
    } else if (this.dirty) {
      this.schedule();
    }
  }

  get dirty(): boolean {
    const target = this.#host.target();
    if (!target) return false;
    if (target.surface !== this.#flushedSurface) {
      return target.surface.revision > 0;
    }
    return target.surface.revision !== this.#flushedRevision;
  }

  get flushing(): boolean {
    return this.#inFlight !== null;
  }

  get stats(): FlushStats {
    return {
      encodeCount: this.#encodeCount,
      flushCount: this.#flushCount,
      invalidatedCount: this.#invalidatedCount,
      lastPhasesMs: this.#lastPhasesMs,
    };
  }

  /** Marks a newly mounted surface baseline so revision 0 is not considered dirty. */
  resetBaseline(surface: TileWorkingSurface | null): void {
    this.cancelTimer();
    this.#flushedSurface = surface;
    this.#flushedRevision = surface ? surface.revision : 0;
    this.#resolveIdleIfSettled();
  }

  /** Schedules or shifts the ~900 ms debounced flush timer. */
  schedule(): void {
    this.cancelTimer();
    if (this.#paused) return;
    const target = this.#host.target();
    if (!target || target.surface.disposed) return;
    if (target.surface !== this.#flushedSurface) {
      this.#flushedSurface = target.surface;
      this.#flushedRevision = 0;
    }
    if (target.surface.revision === this.#flushedRevision) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#triggerFlush();
    }, this.#debounceMs);
  }

  cancelTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** Cancels any pending timer (used when unmounting/resetting after discard). */
  cancel(): void {
    this.cancelTimer();
    this.#paused = false;
    this.#flushedSurface = null;
    this.#flushedRevision = 0;
    this.#resolveIdleWaiters();
  }

  /** Resolves once no flush is pending or in flight (without cancelling debounce). */
  waitIdle(): Promise<void> {
    if (!this.dirty && !this.flushing) return Promise.resolve();
    return new Promise((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  #resolveIdleWaiters(): void {
    if (this.#idleWaiters.length === 0) return;
    const waiters = this.#idleWaiters.splice(0, this.#idleWaiters.length);
    for (const resolve of waiters) resolve();
  }

  #resolveIdleIfSettled(): void {
    if (!this.dirty && !this.flushing) {
      this.#resolveIdleWaiters();
    }
  }

  /**
   * Barrier: cancels the debounce timer, flushes immediately if dirty, and
   * waits until all in-flight and follow-up revisions have settled.
   * Returns `true` when settled cleanly (no dirty changes remain), `false` if a
   * hard failure or pause left uncommitted changes on the active surface.
   */
  async settle(): Promise<boolean> {
    this.cancelTimer();
    while (true) {
      if (this.#inFlight) {
        await this.#inFlight;
      }
      if (!this.dirty) {
        this.#resolveIdleWaiters();
        return true;
      }
      if (this.#paused) {
        return false;
      }
      const beforeRevision = this.#host.target()?.surface.revision;
      await this.#triggerFlush();
      // If a flush failed cleanly or left no further changes without advancing,
      // stop looping instead of spinning endlessly on a hard error.
      const target = this.#host.target();
      if (!target || !this.dirty) {
        this.#resolveIdleWaiters();
        return true;
      }
      if (target.surface.revision === beforeRevision || this.#paused) {
        this.#resolveIdleWaiters();
        return false;
      }
    }
  }

  #triggerFlush(): Promise<void> {
    if (this.#inFlight) return this.#inFlight;
    const promise = this.#runFlush().finally(() => {
      if (this.#inFlight === promise) {
        this.#inFlight = null;
      }
      this.#resolveIdleIfSettled();
      this.#host.onSettled?.();
    });
    this.#inFlight = promise;
    return promise;
  }

  async #runFlush(): Promise<void> {
    if (this.#paused) return;
    const target = this.#host.target();
    if (!target || target.surface.disposed) return;
    const { surface, row } = target;
    if (surface !== this.#flushedSurface) {
      this.#flushedSurface = surface;
      this.#flushedRevision = 0;
    }
    const flushRevision = surface.revision;
    if (flushRevision === this.#flushedRevision) return;

    const locateTargetSync = (): { layerIndex: number; frameIndex: number; currentCel: RasterCel | undefined } | null => {
      const current = this.#host.target();
      if (!current || current.surface !== surface || current.row !== row || surface.disposed) return null;
      if (surface.revision !== flushRevision) return null;
      const doc = this.#host.doc();
      const layerIndex = doc.layers.indexOf(row);
      if (layerIndex < 0) return null;
      const expectedCell = current.ownedCell;
      const frameIndex = current.frame >= 0 && current.frame < row.frames.length && row.frames[current.frame] === expectedCell
        ? current.frame
        : (expectedCell !== null ? row.frames.indexOf(expectedCell) : -1);
      if (frameIndex < 0) return null;
      return {
        layerIndex,
        frameIndex,
        currentCel: resolveCell(row, frameIndex).raster,
      };
    };

    const initialLoc = locateTargetSync();
    if (!initialLoc) {
      this.#invalidatedCount += 1;
      return;
    }

    const tBounds0 = performance.now();
      let exported: { readonly bounds: Rect; readonly rgba: Uint8ClampedArray<ArrayBuffer> } | null;
    try {
      exported = surface.exportForEncode();
    } catch (err) {
      this.#lastPhasesMs = { boundsMs: performance.now() - tBounds0, encodeMs: 0, hashMs: 0, storeMs: 0 };
      this.#host.onError?.(err);
      return;
    }
    const boundsMs = performance.now() - tBounds0;

    let encodeMs = 0;
    let hashMs = 0;
    let paint: RasterPaint = { changed: false };

    if (!exported) {
      if (initialLoc.currentCel !== undefined) {
        paint = { changed: true, cel: undefined };
      }
    } else {
      const encodeFn = this.#host.encodeWebp ?? defaultEncodeWebp;
      const tEnc0 = performance.now();
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await encodeFn(exported.rgba, exported.bounds.width, exported.bounds.height);
      } catch (err) {
        this.#lastPhasesMs = { boundsMs, encodeMs: performance.now() - tEnc0, hashMs: 0, storeMs: 0 };
        this.#host.onError?.(err);
        return;
      }
      encodeMs = performance.now() - tEnc0;
      this.#encodeCount += 1;

      if (!locateTargetSync()) {
        this.#invalidatedCount += 1;
        this.#lastPhasesMs = { boundsMs, encodeMs, hashMs: 0, storeMs: 0 };
        if (this.dirty) this.schedule();
        return;
      }

      const tHash0 = performance.now();
      const hashBuffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.slice().buffer;
      const hash = await hashRasterBytes(hashBuffer);
      hashMs = performance.now() - tHash0;

      const cel: RasterCel = { ...exported.bounds, hash };
      if (!sameRasterCel(cel, initialLoc.currentCel)) {
        paint = { changed: true, cel, blob: new Blob([bytes], { type: 'image/webp' }) };
      }
    }

    if (!paint.changed) {
      if (locateTargetSync()) {
        this.#flushedRevision = flushRevision;
      }
      this.#lastPhasesMs = { boundsMs, encodeMs, hashMs, storeMs: 0 };
      return;
    }

    const runWithStorage = <T>(fn: () => Promise<T>): Promise<T> =>
      this.#host.withStorage ? this.#host.withStorage(fn) : fn();

    const tStore0 = performance.now();
    let appliedDurable = true;
    const outcome = await runWithStorage(() =>
      runRasterCommitTransaction({
        paint,
        keepAsset: this.#host.keepAsset,
        revalidateSync: () => locateTargetSync() !== null,
        applySync: (durable) => {
          appliedDurable = durable;
          const loc = locateTargetSync()!;
          this.#host.applyCel(loc.layerIndex, loc.frameIndex, paint.cel, durable);
          target.ownedCell = row.frames[loc.frameIndex];
          surface.setMountedCel(paint.cel);
          this.#flushedRevision = flushRevision;
          this.#flushCount += 1;
          if (!durable) {
            this.#host.onSessionOnly?.();
          }
          this.#host.onFlushed?.(paint.cel, flushRevision, durable, paint.blob);
        },
      }),
    );
    const storeMs = performance.now() - tStore0;
    this.#lastPhasesMs = { boundsMs, encodeMs, hashMs, storeMs };

    if (outcome.outcome === 'hard-failure') {
      this.#host.onError?.(outcome.error);
      return;
    }

    if (outcome.outcome === 'invalidated') {
      this.#invalidatedCount += 1;
      if (this.dirty) this.schedule();
      return;
    }

    if (!appliedDurable) {
      // already notified inside applySync
    }
  }
}
