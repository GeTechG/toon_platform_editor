import type { Layer, RasterCel, ToonDocument } from '../format/types';
import { resolveCell } from '../model/cells';
import { sameRasterCel, type ResolvedStroke } from '../model/operations';
import { rasterMemoryBudgets } from '../raster-brushes/memory-tier';
import type { Viewport } from './contract';
import type { DabStrokeCommitPayload, RasterPaint } from './raster-paint';
import type { PendingRasterOp } from './raster-pending-ops';

export type DisplayBaseState =
  | { readonly kind: 'empty' }
  | { readonly kind: 'cel'; readonly cel: RasterCel };

export interface RetainedViewport {
  readonly viewport: Viewport;
  readonly release: () => void;
}

export interface DisplayHandoffSyncInput {
  readonly layer: Layer | undefined;
  readonly frame: number;
  readonly liveCel: RasterCel | undefined;
  readonly imagesReady: boolean;
  readonly imagesFailed?: boolean;
  readonly viewport: Viewport;
  readonly retainViewport?: () => RetainedViewport;
  readonly activePendingOps: readonly PendingRasterOp[];
}

export interface DisplayHandoffView {
  readonly displayBase: DisplayBaseState;
  readonly viewport: Viewport;
  readonly pendingOps: readonly PendingRasterOp[];
  readonly fallback: boolean;
  readonly retainedMatchesLive: boolean;
}

interface CommittedEntry {
  readonly layer: Layer;
  readonly frame: number;
  readonly targetCel: RasterCel | undefined;
  readonly op: PendingRasterOp;
}

/**
 * Separates display readiness (`displayBase` + committed-but-not-yet-decoded
 * prefix) from commit authority (`queueRasterJob`).
 *
 * - While a newly committed `RasterCel` bitmap (or the current frame's visible
 *   layers) is still decoding in `rasterImages`, display continues showing
 *   the last ready `displayBase` with its ready `viewport`, plus the ordered
 *   prefix of committed-unloaded ops followed by still-queued ops.
 * - Once `imagesReady` turns true, `displayBase` atomically advances to the
 *   ready cel (or explicit `{ kind: 'empty' }` for erase-to-empty) and drops
 *   the matched prefix with zero flicker.
 * - On decode error, enters controlled fallback without hanging the frame.
 */
function releaseFillPreview(op: PendingRasterOp): void {
  if (op.kind !== 'fill' || !op.preview) return;
  const candidate = op.preview as { width?: number; height?: number };
  if (typeof candidate.width === 'number' && typeof candidate.height === 'number') {
    try {
      candidate.width = 0;
      candidate.height = 0;
    } catch {
      // Read-only ImageBitmap or mock source.
    }
  }
}

export class RasterDisplayHandoff {
  #layer: Layer | undefined;
  #frame = -1;
  #displayBase: DisplayBaseState = { kind: 'empty' };
  #readyViewport: Viewport | undefined;
  #retained: RetainedViewport | undefined;
  #committed: CommittedEntry[] = [];
  #decodeError = false;

  #clearCommitted(): void {
    for (const entry of this.#committed) {
      releaseFillPreview(entry.op);
    }
    this.#committed = [];
  }

  #releaseRetained(): void {
    if (this.#retained) {
      this.#retained.release();
      this.#retained = undefined;
    }
  }

  recordCommitted(
    layer: Layer,
    frame: number,
    newCel: RasterCel | undefined,
    op: PendingRasterOp,
  ): void {
    if (this.#layer !== layer || this.#frame !== frame) {
      releaseFillPreview(op);
      return;
    }
    // A committed whole-layer fill replaces every earlier committed-unloaded op
    // so it stays at index 0 and subsequent pending ops (e.g. erasers) compose over it.
    if (op.kind === 'fill' && op.valid && op.preview) {
      this.#clearCommitted();
    }
    this.#committed.push({ layer, frame, targetCel: newCel, op });
  }

  markDecodeError(): void {
    this.#decodeError = true;
    this.#clearCommitted();
  }

  reset(): void {
    this.#layer = undefined;
    this.#frame = -1;
    this.#displayBase = { kind: 'empty' };
    this.#readyViewport = undefined;
    this.#releaseRetained();
    this.#clearCommitted();
    this.#decodeError = false;
  }

  sync(input: DisplayHandoffSyncInput): DisplayHandoffView {
    const targetChanged = input.layer !== this.#layer || input.frame !== this.#frame;
    if (targetChanged) {
      this.#layer = input.layer;
      this.#frame = input.frame;
      this.#clearCommitted();
      this.#decodeError = false;
      this.#displayBase = input.liveCel ? { kind: 'cel', cel: input.liveCel } : { kind: 'empty' };
      if (!input.imagesReady) {
        this.#releaseRetained();
        this.#readyViewport = undefined;
      }
    }

    if (input.imagesReady) {
      this.#decodeError = false;
      this.#displayBase = input.liveCel ? { kind: 'cel', cel: input.liveCel } : { kind: 'empty' };
      // Retain the new ready scene BEFORE releasing the old pin so shared bitmaps
      // never close across the transition.
      const nextRetained = input.retainViewport?.();
      this.#releaseRetained();
      this.#retained = nextRetained;
      this.#readyViewport = nextRetained?.viewport ?? input.viewport;
      // Visible set including liveCel is now decoded and ready: drop committed-unloaded prefix
      // and release any owned committed fill handoff canvases.
      this.#clearCommitted();
      return {
        displayBase: this.#displayBase,
        viewport: input.viewport,
        pendingOps: input.activePendingOps,
        fallback: false,
        retainedMatchesLive: true,
      };
    }

    if (input.imagesFailed || this.#decodeError) {
      this.#clearCommitted();
      return {
        displayBase: this.#displayBase,
        viewport: this.#readyViewport ?? input.viewport,
        pendingOps: input.activePendingOps,
        fallback: true,
        retainedMatchesLive: false,
      };
    }

    const baseCel = this.#displayBase.kind === 'cel' ? this.#displayBase.cel : undefined;
    const matchesBase = sameRasterCel(input.liveCel, baseCel);
    const retainedMatchesLive = this.#readyViewport !== undefined && matchesBase;

    if (this.#committed.length > 0) {
      if (matchesBase) {
        this.#clearCommitted();
      } else {
        let match = -1;
        for (let i = this.#committed.length - 1; i >= 0; i--) {
          if (sameRasterCel(this.#committed[i].targetCel, input.liveCel)) {
            match = i;
            break;
          }
        }
        if (match < 0) {
          this.#clearCommitted();
        } else if (match < this.#committed.length - 1) {
          for (const entry of this.#committed.slice(match + 1)) {
            releaseFillPreview(entry.op);
          }
          this.#committed = this.#committed.slice(0, match + 1);
        }
      }
    }

    const prefix = this.#committed.map((c) => c.op);
    return {
      displayBase: this.#displayBase,
      viewport: this.#readyViewport ?? input.viewport,
      pendingOps: prefix.length > 0 ? [...prefix, ...input.activePendingOps] : input.activePendingOps,
      fallback: false,
      retainedMatchesLive,
    };
  }
}

/**
 * Tracks in-flight and permanently failed raster visible-set decode keys so a
 * missing or corrupt asset fails once into fallback instead of re-triggering
 * decode attempts on every redraw while idle.
 */
export class RasterDecodeGate {
  #pendingKey = '';
  #failedKey = '';

  get pendingKey(): string {
    return this.#pendingKey;
  }

  get failedKey(): string {
    return this.#failedKey;
  }

  shouldLoad(key: string, ready: boolean): boolean {
    if (key !== this.#failedKey) {
      this.#failedKey = '';
    }
    if (ready || !key) {
      return false;
    }
    if (key === this.#pendingKey || key === this.#failedKey) {
      return false;
    }
    return true;
  }

  beginLoad(key: string): void {
    this.#pendingKey = key;
  }

  markSucceeded(key: string): void {
    if (this.#pendingKey === key) this.#pendingKey = '';
    if (this.#failedKey === key) this.#failedKey = '';
  }

  markFailed(key: string): void {
    if (this.#pendingKey === key) this.#pendingKey = '';
    this.#failedKey = key;
  }

  abortPending(): void {
    this.#pendingKey = '';
  }

  reset(): void {
    this.#pendingKey = '';
    this.#failedKey = '';
  }
}

function hashNumberList(values: readonly number[] | undefined): number {
  if (!values || values.length === 0) return 0;
  let h = 2166136261 >>> 0;
  h = Math.imul(h ^ values.length, 16777619) >>> 0;
  for (let i = 0; i < values.length; i++) {
    const v = Math.round((values[i] ?? 0) * 100);
    h = Math.imul(h ^ (v & 0xffffffff), 16777619) >>> 0;
  }
  return h;
}

function toolFingerprint(tool: ToonDocument['tools'][number] | undefined): string {
  if (!tool) return 'none';
  const fill = 'fill' in tool ? String(tool.fill ?? '') : '';
  const color = 'color' in tool ? String(tool.color ?? '') : '';
  const opacity = 'opacity' in tool ? String(tool.opacity ?? '') : '';
  const width = 'width' in tool ? String(tool.width ?? '') : '';
  return `${tool.kind}:${tool.geometry}:${width}:${color}:${fill}:${opacity}`;
}

/**
 * Computes a deterministic, content-sensitive signature of the reference layer
 * stack at `frame` (raster cels, layer visibility/opacity/blend, and vector
 * stroke coordinates/tools/placements) so queued and live `fill` validation
 * detects any rendering change, including mirrored or edited strokes of equal count.
 */
export function rasterReferenceStackKey(
  doc: ToonDocument,
  frame: number,
  wholeCanvas: boolean,
): string {
  if (!wholeCanvas) return 'target-only';
  const parts: string[] = [];
  for (let i = 0; i < doc.layers.length; i++) {
    const layer = doc.layers[i];
    if (layer.hidden || layer.opacity === 0) continue;
    const cell = resolveCell(layer, frame);
    const rasterKey = cell.raster
      ? `${cell.raster.hash}@${cell.raster.x},${cell.raster.y},${cell.raster.width}x${cell.raster.height}`
      : 'none';
    let strokeHash = 2166136261 >>> 0;
    strokeHash = Math.imul(strokeHash ^ cell.strokes.length, 16777619) >>> 0;
    for (let s = 0; s < cell.strokes.length; s++) {
      const stroke = cell.strokes[s] as typeof cell.strokes[number] & { place?: readonly number[] };
      const toolKey = toolFingerprint(doc.tools[stroke.tool_id]);
      strokeHash = Math.imul(strokeHash ^ stroke.tool_id, 16777619) >>> 0;
      for (let c = 0; c < toolKey.length; c++) {
        strokeHash = Math.imul(strokeHash ^ toolKey.charCodeAt(c), 16777619) >>> 0;
      }
      strokeHash = Math.imul(strokeHash ^ hashNumberList(stroke.points), 16777619) >>> 0;
      strokeHash = Math.imul(strokeHash ^ hashNumberList(stroke.pressure), 16777619) >>> 0;
      strokeHash = Math.imul(strokeHash ^ hashNumberList(stroke.place), 16777619) >>> 0;
    }
    parts.push(`${i}:${layer.kind ?? 'vector'}:${layer.opacity ?? 100}:${layer.blend ?? 'normal'}:${rasterKey}:${cell.strokes.length}:${strokeHash.toString(16)}`);
  }
  return parts.join('|');
}

/**
 * A queued fill preview is valid ONLY when:
 * 1. No earlier pending operations precede it (`precedingPendingOps === 0`),
 * 2. The target cel still matches the sampled cel, AND
 * 3. The visible reference stack matches the snapshot taken at sample time.
 */
export function isQueuedFillPreviewValid(
  doc: ToonDocument,
  frame: number,
  wholeCanvas: boolean,
  liveCel: RasterCel | undefined,
  sampledCel: RasterCel | undefined,
  sampledReferenceKey: string,
  precedingPendingOps: number,
): boolean {
  if (precedingPendingOps > 0) return false;
  if (!sameRasterCel(liveCel, sampledCel)) return false;
  return rasterReferenceStackKey(doc, frame, wholeCanvas) === sampledReferenceKey;
}

export type RasterCommitOutcome =
  | { readonly outcome: 'noop' }
  | { readonly outcome: 'invalidated' }
  | { readonly outcome: 'durable' }
  | { readonly outcome: 'session-only' }
  | { readonly outcome: 'hard-failure'; readonly error: unknown };

export interface RasterCommitTransactionParams {
  readonly paint: RasterPaint;
  readonly keepAsset: (hash: string, blob: Blob) => Promise<boolean>;
  /**
   * Synchronous final check (`!job.invalidated`, layer present, frame/cell/hold
   * intact) executed IMMEDIATELY before `applySync` with ZERO `await` between them.
   */
  readonly revalidateSync: () => boolean;
  /** Synchronous document write + undo push (`replaceRasterCel` + `pushEdit`). */
  readonly applySync: (durable: boolean) => void;
}

/**
 * Executes the final storage + synchronous revalidation + commit transaction,
 * preserving all three outcomes of `keepRasterAsset`:
 * 1. `durable`: asset persisted to IDB -> cel & undo updated.
 * 2. `session-only`: IDB failed within `UNSAVED_BUDGET` -> blob held in memory,
 *    cel & undo updated, caller warns without claiming disk durability.
 * 3. `hard-failure`: throw / abort -> cel & undo left untouched.
 */
export async function runRasterCommitTransaction(
  params: RasterCommitTransactionParams,
): Promise<RasterCommitOutcome> {
  if (!params.paint.changed) {
    return { outcome: 'noop' };
  }
  if (!params.revalidateSync()) {
    return { outcome: 'invalidated' };
  }

  let durable = true;
  if (params.paint.cel && params.paint.blob) {
    try {
      durable = await params.keepAsset(params.paint.cel.hash, params.paint.blob);
    } catch (error) {
      return { outcome: 'hard-failure', error };
    }
  }

  // Synchronous final revalidation with ZERO awaits before document mutation & undo push!
  if (!params.revalidateSync()) {
    return { outcome: 'invalidated' };
  }
  params.applySync(durable);
  return { outcome: durable ? 'durable' : 'session-only' };
}

export interface PendingRasterJobPayloadLike {
  readonly dab?: Pick<DabStrokeCommitPayload, 'dabs' | 'tipPixels' | 'texturePixels' | 'maskingTipPixels' | 'maskingDabs'>;
  readonly stroke?: Pick<ResolvedStroke, 'points' | 'pressure'>;
  readonly fill?: { readonly preview?: { readonly width: number; readonly height: number } | null };
}

/**
 * Estimates compact operation payload bytes for a single job (excluding large
 * full-sheet fill preview canvases, which are budgeted separately so fill
 * admission never depends on worker preview timing).
 */
export function estimateRasterJobBytes(
  payload: PendingRasterJobPayloadLike,
  seenTipBuffers?: Set<Uint8ClampedArray>,
): number {
  let bytes = 0;
  if (payload.dab) {
    bytes += payload.dab.dabs.byteLength;
    if (payload.dab.maskingDabs) {
      bytes += payload.dab.maskingDabs.byteLength;
    }
    for (const buf of [payload.dab.tipPixels?.rgba, payload.dab.texturePixels?.rgba, payload.dab.maskingTipPixels?.rgba]) {
      if (buf && (!seenTipBuffers || !seenTipBuffers.has(buf))) {
        seenTipBuffers?.add(buf);
        bytes += buf.byteLength;
      }
    }
  }
  if (payload.stroke) {
    bytes += payload.stroke.points.length * 8 + (payload.stroke.pressure?.length ?? 0) * 8 + 128;
  }
  if (payload.fill) {
    // Compact metadata footprint only; optional preview canvas uses its own surface budget.
    bytes += 256;
  }
  return bytes;
}

/**
 * Computes total compact queue bytes across `queued` jobs plus `incoming`,
 * deduplicating shared `tipPixels.rgba` allocations so multiple queued strokes
 * sharing the same cached tip bitmap are never charged repeatedly.
 */
export function estimatePendingQueueBytes(
  queued: readonly PendingRasterJobPayloadLike[],
  incoming?: PendingRasterJobPayloadLike,
): { currentBytes: number; totalBytes: number } {
  const seen = new Set<Uint8ClampedArray>();
  let currentBytes = 0;
  for (const job of queued) {
    currentBytes += estimateRasterJobBytes(job, seen);
  }
  const incomingBytes = incoming ? estimateRasterJobBytes(incoming, seen) : 0;
  return { currentBytes, totalBytes: currentBytes + incomingBytes };
}

/** Computes retained fill preview surface bytes across queued jobs. */
export function estimateFillPreviewBytes(
  payload: PendingRasterJobPayloadLike,
): number {
  const preview = payload.fill?.preview;
  if (!preview || preview.width <= 0 || preview.height <= 0) return 0;
  return preview.width * preview.height * 4;
}

/**
 * Checks whether an incoming fill's optional preview canvas fits inside the
 * separate preview surface budget (`workRectMaxBytes`, 16 MiB on low-tier).
 * If false, the caller disposes ONLY the preview canvas while still admitting
 * the fill job itself.
 */
export function admitsFillPreviewSurface(
  queued: readonly PendingRasterJobPayloadLike[],
  incomingPreview: { readonly width: number; readonly height: number } | null | undefined,
  deviceMemory?: number,
): boolean {
  if (!incomingPreview || incomingPreview.width <= 0 || incomingPreview.height <= 0) {
    return true;
  }
  const budgets = rasterMemoryBudgets(deviceMemory);
  let retainedBytes = 0;
  for (const job of queued) {
    retainedBytes += estimateFillPreviewBytes(job);
  }
  const incomingBytes = incomingPreview.width * incomingPreview.height * 4;
  return retainedBytes + incomingBytes <= budgets.workRectMaxBytes;
}

/**
 * Shared queue admission gate applied uniformly to `dab`, `geometry`, and
 * `fill` jobs so low-tier devices never exceed `pendingQueueMaxOps` or
 * `pendingQueueMaxBytes` (with deduplicated retained tip pixels).
 */
export function admitsPendingRasterJob(
  currentOps: number,
  currentBytes: number,
  incomingBytes: number,
  deviceMemory?: number,
): { ok: true } | { ok: false; maxOps: number; maxBytes: number } {
  const budgets = rasterMemoryBudgets(deviceMemory);
  if (currentOps >= budgets.pendingQueueMaxOps) {
    return { ok: false, maxOps: budgets.pendingQueueMaxOps, maxBytes: budgets.pendingQueueMaxBytes };
  }
  if (currentOps === 0) {
    // Allow at least one stroke on an empty queue so a retained 1024x1024 texture
    // or compound tip commits cleanly on low-tier (<= 2 GiB) devices.
    return incomingBytes <= budgets.workRectMaxBytes
      ? { ok: true }
      : { ok: false, maxOps: budgets.pendingQueueMaxOps, maxBytes: budgets.pendingQueueMaxBytes };
  }
  if (currentBytes + incomingBytes > budgets.pendingQueueMaxBytes) {
    return { ok: false, maxOps: budgets.pendingQueueMaxOps, maxBytes: budgets.pendingQueueMaxBytes };
  }
  return { ok: true };
}

/** Convenience wrapper checking `queued` + `incoming` with tip deduplication. */
export function admitsPendingRasterQueueJob(
  queued: readonly PendingRasterJobPayloadLike[],
  incoming: PendingRasterJobPayloadLike,
  deviceMemory?: number,
): { ok: true; totalBytes: number } | { ok: false; maxOps: number; maxBytes: number } {
  const { currentBytes, totalBytes } = estimatePendingQueueBytes(queued, incoming);
  const res = admitsPendingRasterJob(queued.length, currentBytes, totalBytes - currentBytes, deviceMemory);
  if (!res.ok) return res;
  return { ok: true, totalBytes };
}
