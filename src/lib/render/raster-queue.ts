import type { Cell, Frame, Layer, RasterCel, ToonDocument } from '../format/types';
import { resolveCell } from '../model/cells';
import type { ResolvedStroke } from '../model/operations';
import {
  admitsFillPreviewSurface,
  admitsPendingRasterQueueJob,
  isQueuedFillPreviewValid,
  rasterReferenceStackKey,
  runRasterCommitTransaction,
} from './raster-handoff';
import {
  paintRasterDabs,
  paintRasterPixels,
  paintRasterStroke,
  type DabStrokeCommitPayload,
  type RasterPaint,
} from './raster-paint';
import type { PendingRasterOp } from './raster-pending-ops';

export interface RasterFillTarget {
  readonly layerIndex: number;
  readonly frameIndex: number;
  readonly cel: RasterCel | undefined;
}

export interface RasterFillResolvedOutput {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly changed: boolean;
  /** Content-sensitive reference stack fingerprint captured when this fill was computed. */
  readonly referenceKey?: string;
}

export interface RasterFillJobPayload {
  resolve: (locateTarget: () => RasterFillTarget | null) => Promise<RasterFillResolvedOutput | null>;
  preview?: HTMLCanvasElement | null;
  sampledCel?: RasterCel | undefined;
  referenceKey?: string;
  wholeCanvas?: boolean;
}

export interface RasterQueueJob {
  readonly id: number;
  readonly row: Layer;
  readonly frame: number;
  readonly original: Cell;
  stroke?: ResolvedStroke;
  dab?: DabStrokeCommitPayload;
  fill?: RasterFillJobPayload;
  invalidated?: true;
  result?: { frame: number; cell: Cell };
}

export type RasterQueuePayload = Pick<RasterQueueJob, 'stroke' | 'dab' | 'fill'>;

export interface RasterWriteQueueHost {
  readonly doc: () => ToonDocument;
  readonly deviceMemory?: number;
  readonly readAsset?: (hash: string) => Promise<Blob | undefined>;
  readonly keepAsset: (hash: string, blob: Blob) => Promise<boolean>;
  readonly withStorage?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Synchronous document mutation (`replaceRasterCel` + undo push) executed
   * directly after `revalidateSync()` passes with zero intervening awaits.
   */
  readonly applyCel: (
    layerIndex: number,
    frameIndex: number,
    cel: RasterCel | undefined,
    durable: boolean,
  ) => void;
  readonly onCommitted?: (
    row: Layer,
    frame: number,
    newCel: RasterCel | undefined,
    op: PendingRasterOp,
  ) => void;
  readonly onJobsChange?: (jobs: readonly RasterQueueJob[]) => void;
  readonly onRejected?: () => void;
  readonly onError?: (err: unknown) => void;
}

function disposePreviewCanvas(canvas: HTMLCanvasElement | OffscreenCanvas | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function buildCommittedFillCanvas(
  output: RasterFillResolvedOutput,
  reuse?: HTMLCanvasElement | null,
): HTMLCanvasElement | OffscreenCanvas | null {
  const canvas = reuse
    ?? (typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(output.width, output.height)
      : typeof document !== 'undefined'
        ? document.createElement('canvas')
        : null);
  if (!canvas) return null;
  canvas.width = output.width;
  canvas.height = output.height;
  const fctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!fctx || typeof ImageData === 'undefined') return null;
  fctx.putImageData(
    new ImageData(new Uint8ClampedArray(output.pixels), output.width, output.height),
    0,
    0,
  );
  return canvas;
}

/**
 * Shared serialized raster write queue used by both `EditorState` and the
 * `raster-dab` benchmark harness.
 *
 * Enforces:
 * - Uniform low-tier queue admission across `dab`, `geometry`, and `fill`
 *   (compact queue + deduplicated `tipPixels` separate from fill preview surfaces),
 * - Synchronous final revalidation (`revalidateSync`) with zero awaits before
 *   document write, including whole-canvas `rasterReferenceStackKey` verification
 *   with safe in-slot retry if reference layers changed during encode/storage,
 * - Explicit committed fill canvas ownership transfer with distinct render keys.
 */
export class RasterWriteQueue {
  readonly #host: RasterWriteQueueHost;
  #jobs: RasterQueueJob[] = [];
  #revisions = new WeakMap<Frame, Frame>();
  #tail: Promise<void> = Promise.resolve();
  #nextId = 1;

  constructor(host: RasterWriteQueueHost) {
    this.#host = host;
  }

  get jobs(): readonly RasterQueueJob[] {
    return this.#jobs;
  }

  get pending(): boolean {
    return this.#jobs.length > 0;
  }

  settle(): Promise<void> {
    return this.#tail;
  }

  /** Chains a follow-up action onto the serialized write tail after queued jobs finish. */
  after(action: () => void, onError?: (err: unknown) => void): void {
    this.#tail = this.#tail.then(() => {
      action();
    }).catch((err) => {
      onError?.(err);
    });
  }

  reset(): void {
    for (const job of this.#jobs) {
      job.invalidated = true;
    }
    this.#revisions = new WeakMap<Frame, Frame>();
  }

  #removeJob(target: RasterQueueJob): boolean {
    if (!this.#jobs.includes(target)) return false;
    this.#jobs = this.#jobs.filter((pending) => pending !== target);
    this.#host.onJobsChange?.(this.#jobs);
    return true;
  }

  invalidate(predicate?: (job: RasterQueueJob) => boolean): void {
    for (const job of this.#jobs) {
      if (!predicate || predicate(job)) {
        job.invalidated = true;
      }
    }
  }

  hasPendingFor(row: Layer | undefined, frame: number): boolean {
    if (row?.kind !== 'raster' || frame < 0 || frame >= row.frames.length || this.#jobs.length === 0) {
      return false;
    }
    return this.#jobs.some((job) => job.row === row && this.jobFrame(job) === frame);
  }

  /**
   * Cancels the newest queued/in-flight job on `(row, frame)` in LIFO order
   * so an instant Undo removes it before WebP encoding or storage finishes.
   */
  cancelLastFor(row: Layer | undefined, frame: number): RasterQueueJob | null {
    if (row?.kind !== 'raster' || frame < 0 || frame >= row.frames.length || this.#jobs.length === 0) {
      return null;
    }
    for (let i = this.#jobs.length - 1; i >= 0; i--) {
      const job = this.#jobs[i];
      if (job.row !== row || this.jobFrame(job) !== frame) continue;
      job.invalidated = true;
      if (job.fill?.preview) {
        disposePreviewCanvas(job.fill.preview);
        job.fill.preview = null;
      }
      this.#removeJob(job);
      return job;
    }
    return null;
  }

  cellIndex(frames: readonly Cell[], cell: Cell, preferred: number): number {
    if (cell === null) return preferred >= 0 && preferred < frames.length && frames[preferred] === null ? preferred : -1;
    let current: Cell | undefined = cell;
    while (current) {
      if (preferred >= 0 && preferred < frames.length && frames[preferred] === current) return preferred;
      const moved = frames.indexOf(current);
      if (moved >= 0) return moved;
      current = this.#revisions.get(current);
    }
    return -1;
  }

  jobFrame(job: RasterQueueJob): number {
    const doc = this.#host.doc();
    if (job.invalidated || !doc.layers.includes(job.row)) return -1;
    const target = job.result ?? { frame: job.frame, cell: job.original };
    return this.cellIndex(job.row.frames, target.cell, target.frame);
  }

  jobToPendingOp(
    job: RasterQueueJob,
    indexInCell: number,
    frameIndex: number,
    liveCel: RasterCel | undefined,
  ): PendingRasterOp | null {
    if (job.dab) {
      return {
        kind: 'dab',
        id: job.id,
        smudge: job.dab.smudge,
        preset: job.dab.preset,
        color: job.dab.color,
        dabs: job.dab.dabs,
        count: job.dab.count,
        opacity: job.dab.opacity,
        tipPixels: job.dab.tipPixels,
        texturePixels: job.dab.texturePixels,
        maskingTipPixels: job.dab.maskingTipPixels,
        maskingDabs: job.dab.maskingDabs,
        maskingCount: job.dab.maskingCount,
        strokeSeed: job.dab.strokeSeed,
        livePreview: job.dab.livePreview,
      };
    }
    if (job.stroke) {
      return { kind: 'geometry', id: job.id, stroke: job.stroke };
    }
    if (job.fill) {
      const preview = job.fill.preview ?? null;
      const valid = preview !== null
        && preview.width > 0
        && preview.height > 0
        && job.fill.referenceKey !== undefined
        && isQueuedFillPreviewValid(
          this.#host.doc(),
          frameIndex,
          job.fill.wholeCanvas ?? false,
          liveCel,
          job.fill.sampledCel,
          job.fill.referenceKey,
          indexInCell,
        );
      return {
        kind: 'fill',
        id: job.id,
        preview,
        width: preview?.width ?? 0,
        height: preview?.height ?? 0,
        valid,
        committed: false,
        revision: 1,
      };
    }
    return null;
  }

  pendingOpsFor(row: Layer | undefined, frame: number): PendingRasterOp[] {
    if (row?.kind !== 'raster' || frame < 0 || frame >= row.frames.length || this.#jobs.length === 0) {
      return [];
    }
    const liveCel = resolveCell(row, frame).raster;
    const ops: PendingRasterOp[] = [];
    for (const job of this.#jobs) {
      if (job.row !== row || this.jobFrame(job) !== frame) continue;
      const op = this.jobToPendingOp(job, ops.length, frame, liveCel);
      if (op) ops.push(op);
    }
    return ops;
  }

  /**
   * Enqueues a raster `dab`, `geometry`, or `fill` job onto the serialized
   * write chain after checking shared low-tier queue admission.
   */
  enqueue(row: Layer, frame: number, payload: RasterQueuePayload): boolean {
    if (!admitsPendingRasterQueueJob(this.#jobs, payload, this.#host.deviceMemory).ok) {
      disposePreviewCanvas(payload.fill?.preview);
      if (payload.fill) payload.fill.preview = null;
      this.#host.onRejected?.();
      return false;
    }

    // Separate surface cap for fill preview canvases so a 1920x1920 fill is
    // admitted identically regardless of whether its async preview finished.
    if (payload.fill?.preview && !admitsFillPreviewSurface(this.#jobs, payload.fill.preview, this.#host.deviceMemory)) {
      disposePreviewCanvas(payload.fill.preview);
      payload.fill.preview = null;
    }

    const before = this.#jobs.filter((job) => job.row === row && this.jobFrame(job) === frame).at(-1);
    const job: RasterQueueJob = {
      id: this.#nextId++,
      row,
      frame,
      ...payload,
      original: row.frames[frame],
    };
    this.#jobs = [...this.#jobs, job];
    this.#host.onJobsChange?.(this.#jobs);

    let committedFillCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
    let committedFillSize: { width: number; height: number } | null = null;
    let fillCanvasHandedOff = false;

    const runWithStorage = <T>(fn: () => Promise<T>): Promise<T> =>
      this.#host.withStorage ? this.#host.withStorage(fn) : fn();

    this.#tail = this.#tail.then(async () => {
      if (job.invalidated) return;
      if (before?.result && !before.invalidated) job.result = before.result;
      let at = this.jobFrame(job);
      if (at < 0) return;
      const docNow = this.#host.doc();
      let layer = docNow.layers.indexOf(row);
      const shown = resolveCell(row, at);
      job.result = { frame: at, cell: row.frames[at] };
      const { width, height } = docNow;

      const locateTarget = (): RasterFillTarget | null => {
        if (job.invalidated) return null;
        const liveDoc = this.#host.doc();
        const liveLayer = liveDoc.layers.indexOf(row);
        if (liveLayer < 0) return null;
        const liveFrame = this.jobFrame(job);
        if (liveFrame < 0) return null;
        const liveBase = job.result?.cell;
        if (liveBase !== undefined && row.frames[liveFrame] !== liveBase) return null;
        const liveShown = resolveCell(row, liveFrame);
        if (liveBase === null && liveShown !== shown) return null;
        return { layerIndex: liveLayer, frameIndex: liveFrame, cel: liveShown.raster };
      };

      const maxAttempts = job.fill?.wholeCanvas ? 2 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let paint: RasterPaint = { changed: false };
        let acceptedFillRefKey: string | undefined;
        if (committedFillCanvas && committedFillCanvas !== job.fill?.preview) {
          disposePreviewCanvas(committedFillCanvas);
          committedFillCanvas = null;
          committedFillSize = null;
        }

        if (job.dab) {
          paint = await paintRasterDabs({ width, height }, shown.raster, job.dab, this.#host.deviceMemory, this.#host.readAsset);
        } else if (job.stroke) {
          paint = await paintRasterStroke({ width, height }, shown.raster, job.stroke, this.#host.deviceMemory, this.#host.readAsset);
        } else if (job.fill) {
          const output = await job.fill.resolve(locateTarget);
          if (job.invalidated) return;
          if (output?.changed) {
            const current = locateTarget();
            if (!current) return;
            acceptedFillRefKey = output.referenceKey;
            paint = await paintRasterPixels(output.pixels, output.width, output.height, current.cel);
            if (paint.changed) {
              committedFillCanvas = buildCommittedFillCanvas(output, job.fill.preview);
              if (committedFillCanvas) {
                committedFillSize = { width: output.width, height: output.height };
              }
            }
          }
        }
        if (job.invalidated || !paint.changed) return;

        const base = job.result.cell;
        let refStackDrifted = false;
        const outcome = await runWithStorage(async () => {
          return runRasterCommitTransaction({
            paint,
            keepAsset: this.#host.keepAsset,
            revalidateSync: () => {
              refStackDrifted = false;
              if (job.invalidated) return false;
              const liveDoc = this.#host.doc();
              layer = liveDoc.layers.indexOf(row);
              if (base && row.frames[at] !== base) at = row.frames.indexOf(base);
              if (layer < 0 || at < 0 || row.frames[at] !== base) return false;
              if (base === null && resolveCell(row, at) !== shown) return false;
              if (job.fill?.wholeCanvas && acceptedFillRefKey !== undefined) {
                if (rasterReferenceStackKey(liveDoc, at, true) !== acceptedFillRefKey) {
                  refStackDrifted = true;
                  return false;
                }
              }
              return true;
            },
            applySync: (durable) => {
              this.#host.applyCel(layer, at, paint.cel, durable);
              job.result = { frame: at, cell: row.frames[at] };
              if (base && job.result.cell !== base && job.result.cell) {
                this.#revisions.set(base, job.result.cell);
              }
              let committedOp: PendingRasterOp | null = null;
              if (job.fill && committedFillCanvas && committedFillSize) {
                committedOp = {
                  kind: 'fill',
                  id: job.id,
                  preview: committedFillCanvas as unknown as CanvasImageSource,
                  width: committedFillSize.width,
                  height: committedFillSize.height,
                  valid: true,
                  committed: true,
                  revision: 2 + attempt,
                };
              } else {
                committedOp = this.jobToPendingOp(job, 0, at, shown.raster);
              }
              if (committedOp && this.#host.onCommitted) {
                if (job.fill && committedFillCanvas) {
                  fillCanvasHandedOff = true;
                  if (job.fill.preview === committedFillCanvas) {
                    job.fill.preview = null;
                  }
                }
                this.#removeJob(job);
                this.#host.onCommitted(row, at, paint.cel, committedOp);
              } else {
                this.#removeJob(job);
              }
            },
          });
        });

        if (outcome.outcome === 'hard-failure') {
          throw outcome.error;
        }
        // If whole-canvas reference stack mutated during WebP encode or IDB storage,
        // retry once inside the same queue slot against the live reference stack.
        if (outcome.outcome === 'invalidated' && refStackDrifted && attempt + 1 < maxAttempts) {
          continue;
        }
        return;
      }
    }).catch((err) => {
      this.#host.onError?.(err);
    }).finally(() => {
      if (!fillCanvasHandedOff && committedFillCanvas && committedFillCanvas !== job.fill?.preview) {
        disposePreviewCanvas(committedFillCanvas);
      }
      if (job.fill?.preview) {
        disposePreviewCanvas(job.fill.preview);
        job.fill.preview = null;
      }
      this.#removeJob(job);
    });

    return true;
  }
}
