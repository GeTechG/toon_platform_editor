/**
 * Off-thread coalescing runner for interactive raster fill threshold dragging.
 *
 * Keeps the distance field and target/source bitmaps inside a single worker
 * per fill session, coalesces rapid threshold changes to the latest value so
 * pointermove never stalls, and guarantees `finish()` resolves with the result
 * for the final requested tolerance (or `null` if cancelled).
 */

import type { RasterCel } from '../format/types';
import { sameRasterCel } from '../model/operations';
import { applyRasterFillMask, computeRasterFillMask, prepareRasterFill, toleranceFromDrag, type RasterFillField } from './raster-fill';

export interface RasterFillOutput {
  readonly tolerance: number;
  readonly changed: boolean;
  readonly pixels: Uint8ClampedArray;
}

export interface RasterFillSessionInput {
  readonly width: number;
  readonly height: number;
  readonly seedX: number;
  readonly seedY: number;
  readonly gap: number;
  readonly source: Uint8ClampedArray;
  readonly target: Uint8ClampedArray;
  readonly fillRgba: [number, number, number, number];
}

export type RasterFillExecutor = (tolerance: number) => Promise<RasterFillOutput>;

interface WorkerReply {
  sessionId: number;
  requestId: number;
  tolerance?: number;
  changed?: boolean;
  pixels?: Uint8ClampedArray;
  error?: string;
}

let sharedWorker: Worker | null | undefined;
let nextSessionId = 1;
let nextRequestId = 1;
const pendingWorkerRequests = new Map<number, {
  resolve: (value: RasterFillOutput) => void;
  reject: (reason: Error) => void;
}>();

/** Terminates and clears the cached fill worker so tests can isolate Worker availability. */
export function resetRasterFillWorker(): void {
  if (sharedWorker) {
    sharedWorker.terminate();
  }
  sharedWorker = undefined;
  pendingWorkerRequests.clear();
}

function getFillWorker(): Worker | null {
  if (sharedWorker !== undefined) return sharedWorker;
  if (typeof Worker === 'undefined') {
    sharedWorker = null;
    return null;
  }
  try {
    const created = new Worker(new URL('./raster-fill-worker.ts', import.meta.url), { type: 'module' });
    created.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      const pending = pendingWorkerRequests.get(data.requestId);
      if (!pending) return;
      pendingWorkerRequests.delete(data.requestId);
      if (data.pixels !== undefined && data.tolerance !== undefined && data.changed !== undefined) {
        pending.resolve({ tolerance: data.tolerance, changed: data.changed, pixels: data.pixels });
      } else {
        pending.reject(new Error(data.error ?? 'Raster fill worker failed'));
      }
    };
    created.onerror = () => {
      created.terminate();
      sharedWorker = null;
      for (const pending of pendingWorkerRequests.values()) {
        pending.reject(new Error('Raster fill worker unavailable'));
      }
      pendingWorkerRequests.clear();
    };
    sharedWorker = created;
  } catch {
    sharedWorker = null;
  }
  return sharedWorker;
}

function createLocalExecutor(input: RasterFillSessionInput): RasterFillExecutor {
  const { width, height, seedX, seedY, gap, source, target, fillRgba } = input;
  let field: RasterFillField | null = null;
  return (tolerance: number) => new Promise<RasterFillOutput>((resolve, reject) => {
    // Schedule via macrotask timer (not requestAnimationFrame) so queued fills
    // and draft saves still settle when the tab is hidden and rAF is suspended.
    setTimeout(() => {
      try {
        field ??= prepareRasterFill(source, width, height, seedX, seedY, gap);
        const mask = computeRasterFillMask(field, tolerance);
        const result = applyRasterFillMask(source, target, mask, width, height, fillRgba, field.seedAlpha);
        resolve({ tolerance, changed: result.changed, pixels: result.pixels });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }, 0);
  });
}

function createWorkerExecutor(input: RasterFillSessionInput): {
  run: RasterFillExecutor;
  dispose: () => void;
} {
  const worker = getFillWorker();
  if (!worker) {
    return { run: createLocalExecutor(input), dispose: () => {} };
  }
  const sessionId = nextSessionId++;
  const localFallback = createLocalExecutor(input);
  let active = true;
  let workerFailed = false;
  worker.postMessage({
    type: 'init',
    sessionId,
    width: input.width,
    height: input.height,
    seedX: input.seedX,
    seedY: input.seedY,
    gap: input.gap,
    source: input.source,
    target: input.target,
    fillRgba: input.fillRgba,
  });
  return {
    run: async (tolerance: number) => {
      if (workerFailed || !sharedWorker) {
        return localFallback(tolerance);
      }
      const requestId = nextRequestId++;
      try {
        return await new Promise<RasterFillOutput>((resolve, reject) => {
          pendingWorkerRequests.set(requestId, { resolve, reject });
          sharedWorker!.postMessage({ type: 'compute', sessionId, requestId, tolerance });
        });
      } catch {
        workerFailed = true;
        return localFallback(tolerance);
      }
    },
    dispose: () => {
      if (!active) return;
      active = false;
      sharedWorker?.postMessage({ type: 'dispose', sessionId });
    },
  };
}

/**
 * Runs a single raster flood fill off the UI thread using the shared fill
 * worker (falling back asynchronously when Workers are unavailable) and
 * disposes the temporary worker session immediately on completion.
 */
export async function runRasterFillOffThread(
  input: RasterFillSessionInput,
  tolerance: number,
  executorFactory?: (input: RasterFillSessionInput) => { run: RasterFillExecutor; dispose: () => void },
): Promise<RasterFillOutput> {
  const exec = (executorFactory ?? createWorkerExecutor)(input);
  try {
    return await exec.run(tolerance);
  } finally {
    exec.dispose();
  }
}

/**
 * Coalesces threshold recomputations so only one compute runs at a time,
 * intermediate pointer moves are collapsed to the latest tolerance, and
 * `finish()` waits until the final tolerance has been computed.
 */
export class RasterFillCoalescer {
  readonly #run: RasterFillExecutor;
  readonly #dispose: () => void;
  readonly #onPreview: (output: RasterFillOutput) => void;
  #latestTolerance: number | null = null;
  #queuedTolerance: number | null = null;
  #inFlight = false;
  #cancelled = false;
  #lastResult: RasterFillOutput | null = null;
  #waiters: Array<(result: RasterFillOutput | null) => void> = [];

  constructor(
    inputOrExec: RasterFillSessionInput | { run: RasterFillExecutor; dispose?: () => void },
    onPreview: (output: RasterFillOutput) => void,
  ) {
    if ('run' in inputOrExec) {
      this.#run = inputOrExec.run;
      this.#dispose = inputOrExec.dispose ?? (() => {});
    } else {
      const exec = createWorkerExecutor(inputOrExec);
      this.#run = exec.run;
      this.#dispose = exec.dispose;
    }
    this.#onPreview = onPreview;
  }

  request(tolerance: number): void {
    if (this.#cancelled) return;
    this.#latestTolerance = tolerance;
    if (this.#lastResult && this.#lastResult.tolerance === tolerance && !this.#inFlight) {
      return;
    }
    this.#queuedTolerance = tolerance;
    if (!this.#inFlight) {
      void this.#pump();
    }
  }

  finish(): Promise<RasterFillOutput | null> {
    if (this.#cancelled) return Promise.resolve(null);
    if (!this.#inFlight && this.#queuedTolerance === null) {
      const result = this.#latestTolerance !== null && this.#lastResult?.tolerance === this.#latestTolerance
        ? this.#lastResult
        : null;
      this.#dispose();
      return Promise.resolve(result);
    }
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  cancel(): void {
    if (this.#cancelled) return;
    this.#cancelled = true;
    this.#queuedTolerance = null;
    this.#dispose();
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const resolve of waiters) resolve(null);
  }

  async #pump(): Promise<void> {
    this.#inFlight = true;
    let failed = false;
    try {
      while (!this.#cancelled && this.#queuedTolerance !== null) {
        const tolerance = this.#queuedTolerance;
        this.#queuedTolerance = null;
        const result = await this.#run(tolerance);
        if (this.#cancelled) return;
        this.#lastResult = result;
        this.#onPreview(result);
      }
    } catch {
      failed = true;
    } finally {
      this.#inFlight = false;
      if (!this.#cancelled && this.#waiters.length > 0 && (failed || this.#queuedTolerance === null)) {
        const result = failed ? null : this.#lastResult;
        const waiters = this.#waiters;
        this.#waiters = [];
        this.#dispose();
        for (const resolve of waiters) resolve(result);
      }
    }
  }
}

/**
 * Tracks a raster fill pointer gesture across asynchronous preparation
 * (settling pending raster strokes and decoding native-resolution bitmaps).
 * Preserves threshold drags, release, and cancellation throughout the wait,
 * and ensures commits happen only on a valid, uncancelled release.
 */
export class RasterFillGestureController {
  readonly pointerId: number;
  readonly startX: number;
  readonly baseTolerance: number;
  readonly dragSlop: number;
  tolerance: number;
  dragged = false;
  released = false;
  releasedDismissed = false;
  cancelled = false;
  #coalescer: RasterFillCoalescer | null = null;
  #committed = false;

  constructor(pointerId: number, startX: number, baseTolerance: number, dragSlop = 8) {
    this.pointerId = pointerId;
    this.startX = startX;
    this.baseTolerance = baseTolerance;
    this.tolerance = baseTolerance;
    this.dragSlop = dragSlop;
  }

  move(clientX: number): boolean {
    if (this.cancelled || this.released) return false;
    const dx = clientX - this.startX;
    if (!this.dragged && Math.abs(dx) < this.dragSlop) return false;
    const next = toleranceFromDrag(this.baseTolerance, dx);
    const changed = !this.dragged || next !== this.tolerance;
    this.dragged = true;
    this.tolerance = next;
    if (changed && this.#coalescer) {
      this.#coalescer.request(next);
    }
    return changed;
  }

  /**
   * Attaches the ready coalescer once async preparation finishes.
   * Returns a commit promise if the pointer was already validly released while
   * preparing; otherwise starts live previewing at the current tolerance.
   */
  attach(coalescer: RasterFillCoalescer): Promise<RasterFillOutput | null> | null {
    if (this.cancelled || (this.released && this.releasedDismissed)) {
      coalescer.cancel();
      return null;
    }
    this.#coalescer = coalescer;
    coalescer.request(this.tolerance);
    if (this.released) {
      this.#committed = true;
      return coalescer.finish();
    }
    return null;
  }

  /**
   * Marks the pointer released. Returns a commit promise when preparation is
   * already ready; if still preparing, `attach()` will resolve the release.
   */
  release(dismissed: boolean): Promise<RasterFillOutput | null> | null {
    if (this.cancelled || this.released) return null;
    this.released = true;
    this.releasedDismissed = dismissed;
    if (!this.#coalescer) return null;
    if (dismissed) {
      this.#coalescer.cancel();
      return null;
    }
    if (this.#committed) return null;
    this.#committed = true;
    this.#coalescer.request(this.tolerance);
    return this.#coalescer.finish();
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.#coalescer?.cancel();
    this.#coalescer = null;
  }
}

export interface QueuedRasterFillTarget {
  readonly layerIndex: number;
  readonly frameIndex: number;
  readonly cel: RasterCel | undefined;
}

export interface QueuedRasterFillResult {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly changed: boolean;
  /** Content-sensitive reference stack fingerprint captured when this fill was computed. */
  readonly referenceKey?: string;
}

export interface QueuedRasterFillRecomputeResult extends QueuedRasterFillResult {
  readonly sampledCel?: RasterCel | undefined;
}

/**
 * Resolves a queued raster fill against the target cel located by layer/cell
 * identity at queue execution time. Reuses precomputed worker output only when
 * `precomputedValid` holds and the target cel has not changed since sampling;
 * otherwise locates the live target by identity immediately before recomputing
 * and verifies after recomputation that the sampled target still matches the
 * cel the queue will replace (preventing layer-reorder cross-contamination).
 */
export async function resolveQueuedRasterFill(
  locateTarget: () => QueuedRasterFillTarget | null,
  sampledCel: RasterCel | undefined,
  precomputed: QueuedRasterFillResult | null,
  recompute: (target: QueuedRasterFillTarget) => Promise<QueuedRasterFillRecomputeResult | null>,
  precomputedValid = true,
): Promise<QueuedRasterFillResult | null> {
  const live = locateTarget();
  if (!live) return null;
  if (precomputedValid && precomputed && sameRasterCel(live.cel, sampledCel)) {
    return precomputed;
  }
  const fresh = await recompute(live);
  if (!fresh) return null;
  const after = locateTarget();
  if (!after || !sameRasterCel(after.cel, live.cel)) {
    return null;
  }
  if ('sampledCel' in fresh && !sameRasterCel(fresh.sampledCel, after.cel)) {
    return null;
  }
  return fresh;
}
