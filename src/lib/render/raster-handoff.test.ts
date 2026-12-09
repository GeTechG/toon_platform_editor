import { describe, expect, it } from 'bun:test';
import { createDocument } from '../model/operations';
import type { RasterCel } from '../format/types';
import { DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from '../raster-brushes/interpolator';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import {
  admitsFillPreviewSurface,
  admitsPendingRasterJob,
  admitsPendingRasterQueueJob,
  estimatePendingQueueBytes,
  estimateRasterJobBytes,
  RasterDecodeGate,
  RasterDisplayHandoff,
  isQueuedFillPreviewValid,
  rasterReferenceStackKey,
  runRasterCommitTransaction,
} from './raster-handoff';
import { RasterCache } from './raster-images';
import { RasterWriteQueue } from './raster-queue';
import type { PendingRasterOp } from './raster-pending-ops';
import type { Viewport } from './contract';

function makeDabOp(id: number, op: 'normal' | 'erase'): PendingRasterOp {
  const preset: RasterBrushPresetBodyV1 = {
    schema: 1,
    id: `op-${id}`,
    engine: 'dab',
    engineVersion: 1,
    name: `Op ${id}`,
    size: { default: 10, min: 1, max: 100 },
    tip: { kind: 'procedural', shape: 'circle', hardness: 0.8, aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
    stroke: { spacing: 0.1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
    paint: { mode: 'build-up', op, opacity: 1, flow: 1 },
  };
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = 10;
  dabs[DAB_Y] = 10;
  dabs[DAB_SIZE] = 10;
  dabs[DAB_OPACITY] = 1;
  dabs[DAB_FLOW] = 1;
  dabs[DAB_HARDNESS] = 0.8;
  return { kind: 'dab', id, preset, color: '#000000', dabs, count: 1 };
}

describe('RasterDisplayHandoff (displayBase separated from commit authority)', () => {
  it('keeps failed-key fallback available across exposures that share the missing drawing', () => {
    const layer = createDocument().layers[0];
    const liveCel: RasterCel = { hash: 'a'.repeat(64), x: 0, y: 0, width: 10, height: 10 };
    const viewport: Viewport = { scale: 1 / 8, dpr: 1 };
    const handoff = new RasterDisplayHandoff();
    const request = { layer, liveCel, viewport, activePendingOps: [], imagesReady: false, imagesFailed: true };
    expect(handoff.sync({ ...request, frame: 0 }).fallback).toBe(true);
    expect(handoff.sync({ ...request, frame: 1 }).fallback).toBe(true);
    expect(handoff.sync({ ...request, frame: 2, imagesFailed: false }).fallback).toBe(false);
  });

  it('holds displayBase C0 and committed-unloaded prefix across paint -> erase -> paint until new bitmap is ready', () => {
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    const row = doc.layers[0];
    const cel0: RasterCel = { hash: '0'.repeat(64), x: 0, y: 0, width: 10, height: 10 };
    const celA: RasterCel = { hash: 'a'.repeat(64), x: 0, y: 0, width: 12, height: 12 };
    const vp0: Viewport = { scale: 1 / 8, dpr: 1, raster: () => ({ id: 'bmp0' } as unknown as CanvasImageSource) };
    const vpA: Viewport = { scale: 1 / 8, dpr: 1, raster: () => ({ id: 'bmpA' } as unknown as CanvasImageSource) };

    const handoff = new RasterDisplayHandoff();
    const opA = makeDabOp(1, 'normal');
    const opB = makeDabOp(2, 'erase');
    const opC = makeDabOp(3, 'normal');

    // Initial frame ready with cel0 and queued [A, B, C]
    const s0 = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: cel0,
      imagesReady: true,
      viewport: vp0,
      activePendingOps: [opA, opB, opC],
    });
    expect(s0.displayBase).toEqual({ kind: 'cel', cel: cel0 });
    expect(s0.pendingOps.map((o) => o.id)).toEqual([1, 2, 3]);

    // A commits synchronously to doc (liveCel becomes celA, activePendingOps is now [B, C]),
    // while rasterImages is still asynchronously decoding celA (imagesReady: false)
    handoff.recordCommitted(row, 0, celA, opA);
    const s1 = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: celA,
      imagesReady: false,
      viewport: vpA,
      activePendingOps: [opB, opC],
    });
    // Still shows ready displayBase cel0 + ordered [A, B, C] with zero flicker!
    expect(s1.displayBase).toEqual({ kind: 'cel', cel: cel0 });
    expect(s1.viewport).toBe(vp0);
    expect(s1.pendingOps.map((o) => o.id)).toEqual([1, 2, 3]);

    // celA finishes decoding (imagesReady: true): switches atomically to celA and drops A
    const s2 = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: celA,
      imagesReady: true,
      viewport: vpA,
      activePendingOps: [opB, opC],
    });
    expect(s2.displayBase).toEqual({ kind: 'cel', cel: celA });
    expect(s2.viewport).toBe(vpA);
    expect(s2.pendingOps.map((o) => o.id)).toEqual([2, 3]);
  });

  it('transitions cleanly to explicit empty state on erase-to-empty and degrades safely on decode error', () => {
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    const row = doc.layers[0];
    const cel0: RasterCel = { hash: '0'.repeat(64), x: 0, y: 0, width: 10, height: 10 };
    const vp0: Viewport = { scale: 1 / 8, dpr: 1 };
    const handoff = new RasterDisplayHandoff();

    handoff.sync({ layer: row, frame: 0, liveCel: cel0, imagesReady: true, viewport: vp0, activePendingOps: [] });

    // Erase-to-empty commits (liveCel becomes undefined, imagesReady is true immediately)
    const eraseAll = makeDabOp(10, 'erase');
    handoff.recordCommitted(row, 0, undefined, eraseAll);
    const emptyState = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: undefined,
      imagesReady: true,
      viewport: vp0,
      activePendingOps: [],
    });
    expect(emptyState.displayBase).toEqual({ kind: 'empty' });
    expect(emptyState.pendingOps).toEqual([]);
    expect(emptyState.fallback).toBe(false);

    // Decode error transitions to controlled fallback instead of hanging
    const celBroken: RasterCel = { hash: 'f'.repeat(64), x: 0, y: 0, width: 10, height: 10 };
    handoff.markDecodeError();
    const fallbackState = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: celBroken,
      imagesReady: false,
      viewport: vp0,
      activePendingOps: [],
    });
    expect(fallbackState.fallback).toBe(true);
    expect(fallbackState.pendingOps).toEqual([]);
  });

  it('validates queued fill preview against both target cel and full reference stack (paint -> fill -> erase)', () => {
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    doc.layers.push({ kind: 'raster', hidden: false, frames: [{ strokes: [] }] });
    const celA: RasterCel = { hash: 'a'.repeat(64), x: 0, y: 0, width: 8, height: 8 };
    const celRef: RasterCel = { hash: '1'.repeat(64), x: 0, y: 0, width: 8, height: 8 };
    doc.layers[0].frames[0] = { strokes: [], raster: celA };
    doc.layers[1].frames[0] = { strokes: [], raster: celRef };

    const refKey = rasterReferenceStackKey(doc, 0, true);
    // Valid when first in queue (precedingOps = 0), same cel, same reference stack
    expect(isQueuedFillPreviewValid(doc, 0, true, celA, celA, refKey, 0)).toBe(true);
    // Invalid when preceded by pending paint A (precedingOps > 0)
    expect(isQueuedFillPreviewValid(doc, 0, true, celA, celA, refKey, 1)).toBe(false);
    // Invalid when target cel changed
    const celB: RasterCel = { hash: 'b'.repeat(64), x: 0, y: 0, width: 8, height: 8 };
    expect(isQueuedFillPreviewValid(doc, 0, true, celB, celA, refKey, 0)).toBe(false);
    // Invalid when reference layer changed (hidden / different cel) while wholeCanvas === true
    doc.layers[1].hidden = true;
    expect(isQueuedFillPreviewValid(doc, 0, true, celA, celA, refKey, 0)).toBe(false);
    // Still valid when wholeCanvas === false (target-only fill ignores other layers)
    const targetOnlyKey = rasterReferenceStackKey(doc, 0, false);
    doc.layers[1].hidden = false;
    expect(isQueuedFillPreviewValid(doc, 0, false, celA, celA, targetOnlyKey, 0)).toBe(true);
  });
});

describe('runRasterCommitTransaction (synchronous revalidation and 3 keepRasterAsset outcomes)', () => {
  it('supports durable, session-only, and hard-failure outcomes and rejects commits after layer deletion or hold break', async () => {
    const cel1: RasterCel = { hash: '1'.repeat(64), x: 0, y: 0, width: 4, height: 4 };
    const blob1 = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' });

    // 1. Durable success
    let applied = 0;
    let undoPushed = 0;
    const resDurable = await runRasterCommitTransaction({
      paint: { changed: true, cel: cel1, blob: blob1 },
      keepAsset: async () => true,
      revalidateSync: () => true,
      applySync: () => { applied++; undoPushed++; },
    });
    expect(resDurable).toEqual({ outcome: 'durable' });
    expect(applied).toBe(1);
    expect(undoPushed).toBe(1);

    // 2. Session-only success (IDB write failed inside UNSAVED_BUDGET -> keepAsset returns false)
    const resSession = await runRasterCommitTransaction({
      paint: { changed: true, cel: cel1, blob: blob1 },
      keepAsset: async () => false,
      revalidateSync: () => true,
      applySync: () => { applied++; undoPushed++; },
    });
    expect(resSession).toEqual({ outcome: 'session-only' });
    expect(applied).toBe(2);
    expect(undoPushed).toBe(2);

    // 3. Hard failure (keepAsset throws e.g. UNSAVED_BUDGET exceeded or storage hard error)
    const resFail = await runRasterCommitTransaction({
      paint: { changed: true, cel: cel1, blob: blob1 },
      keepAsset: async () => { throw new Error('QuotaExceeded'); },
      revalidateSync: () => true,
      applySync: () => { applied++; undoPushed++; },
    });
    expect(resFail.outcome).toBe('hard-failure');
    expect(applied).toBe(2); // cel NOT updated
    expect(undoPushed).toBe(2); // undo NOT written

    // 4. Layer deleted or hold broken during keepAsset await -> synchronous final revalidation aborts commit
    let targetStillValid = true;
    const resStale = await runRasterCommitTransaction({
      paint: { changed: true, cel: cel1, blob: blob1 },
      keepAsset: async () => {
        // Simulates user deleting layer or breaking hold while encoding/storing
        targetStillValid = false;
        return true;
      },
      revalidateSync: () => targetStillValid,
      applySync: () => { applied++; undoPushed++; },
    });
    expect(resStale).toEqual({ outcome: 'invalidated' });
    expect(applied).toBe(2);
    expect(undoPushed).toBe(2);

    // 5. Erase-to-empty (changed: true, cel: undefined) skips keepAsset and commits synchronously
    const resEmpty = await runRasterCommitTransaction({
      paint: { changed: true, cel: undefined, blob: undefined },
      keepAsset: async () => { throw new Error('must not be called for empty cel'); },
      revalidateSync: () => true,
      applySync: () => { applied++; undoPushed++; },
    });
    expect(resEmpty).toEqual({ outcome: 'durable' });
    expect(applied).toBe(3);
  });
});

describe('raster handoff edge cases (F3, F4, F5, F6)', () => {
  it('retains a committed recomputed fill canvas at index 0 before pending erasers until replacement bitmap decodes, then disposes it (F3)', () => {
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    const row = doc.layers[0];
    const handoff = new RasterDisplayHandoff();
    const cel0: RasterCel = { hash: '0'.repeat(64), x: 0, y: 0, width: 16, height: 16 };
    const cel1: RasterCel = { hash: '1'.repeat(64), x: 0, y: 0, width: 16, height: 16 };
    const cel2: RasterCel = { hash: '2'.repeat(64), x: 0, y: 0, width: 16, height: 16 };
    const vp = { scale: 1, dpr: 1 };

    handoff.sync({ layer: row, frame: 0, liveCel: cel0, imagesReady: true, viewport: vp, activePendingOps: [] });

    // Stroke 1 committed, then recomputed fill 2 committed while decode is delayed, and erase 3 is still queued
    const paintOp = makeDabOp(1, 'normal');
    const fillCanvas = { width: 16, height: 16 };
    const fillOp: PendingRasterOp = {
      kind: 'fill',
      id: 2,
      preview: fillCanvas as unknown as CanvasImageSource,
      width: 16,
      height: 16,
      valid: true,
    };
    const eraseOp = makeDabOp(3, 'erase');

    handoff.recordCommitted(row, 0, cel1, paintOp);
    handoff.recordCommitted(row, 0, cel2, fillOp);

    // While replacement bitmap decodes, fillOp MUST sit at index 0 with intact non-zero dimensions, followed by eraseOp
    const mid = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: cel2,
      imagesReady: false,
      viewport: vp,
      activePendingOps: [eraseOp],
    });
    expect(mid.pendingOps.map((o) => o.id)).toEqual([2, 3]);
    expect(fillCanvas.width).toBe(16);
    expect(fillCanvas.height).toBe(16);

    // Once replacement bitmap is ready, handoff drops committed prefix and disposes the owned fill canvas to 0x0
    const done = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: cel2,
      imagesReady: true,
      viewport: vp,
      activePendingOps: [eraseOp],
    });
    expect(done.pendingOps.map((o) => o.id)).toEqual([3]);
    expect(fillCanvas.width).toBe(0);
    expect(fillCanvas.height).toBe(0);
  });

  it('detects mirrored vector reference strokes of identical stroke count and layer mutations on the same object (F4)', () => {
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    doc.layers.push({
      hidden: false,
      opacity: 100,
      frames: [{ strokes: [{ points: [10, 10, 100, 10], tool_id: 0 }] }],
    });

    const keyBefore = rasterReferenceStackKey(doc, 0, true);
    // Mirror the stroke in-place (same layer object, same strokes.length === 1, different points!)
    doc.layers[1].frames[0] = { strokes: [{ points: [100, 10, 10, 10], tool_id: 0 }] };
    const keyMirrored = rasterReferenceStackKey(doc, 0, true);
    expect(keyMirrored).not.toBe(keyBefore);

    // Change opacity on the same layer object
    doc.layers[1].opacity = 50;
    const keyOpacity = rasterReferenceStackKey(doc, 0, true);
    expect(keyOpacity).not.toBe(keyMirrored);
  });

  it('stops scheduling decode attempts after a permanent failure until the visible-set key changes (F5)', () => {
    const gate = new RasterDecodeGate();
    const brokenKey = 'missinghash:64x64';
    expect(gate.shouldLoad(brokenKey, false)).toBe(true);
    gate.beginLoad(brokenKey);
    // Already in-flight -> no duplicate load
    expect(gate.shouldLoad(brokenKey, false)).toBe(false);
    // Permanent decode rejection
    gate.markFailed(brokenKey);
    // Subsequent redraws with the same key MUST NOT trigger another decode!
    expect(gate.shouldLoad(brokenKey, false)).toBe(false);
    expect(gate.shouldLoad(brokenKey, false)).toBe(false);
    // Changing to a different visible-set key resets the latch and allows loading again
    expect(gate.shouldLoad('otherhash:64x64', false)).toBe(true);
  });

  it('keeps pinned displayBase bitmap alive across 16 MiB LRU eviction while replacement scene decodes, then closes on ready (F6)', () => {
    const MB = 1024 * 1024;
    const closed: string[] = [];
    const cache = new RasterCache<{ id: string; closed: boolean }>(16 * MB, (bmp) => {
      bmp.closed = true;
      closed.push(bmp.id);
    });
    const bmpOld = { id: 'old-14mb', closed: false };
    const bmpNew = { id: 'new-14mb', closed: false };
    cache.add('old', bmpOld, 14 * MB);

    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    const row = doc.layers[0];
    const celOld: RasterCel = { hash: 'old', x: 0, y: 0, width: 1920, height: 1920 };
    const celNew: RasterCel = { hash: 'new', x: 0, y: 0, width: 1920, height: 1920 };

    const retainOld = () => {
      const snap = cache.get('old');
      const release = snap ? cache.pin(snap) : () => {};
      return {
        viewport: {
          scale: 1,
          dpr: 1,
          raster: (cel: RasterCel) => (cel.hash === 'old' ? (snap as unknown as CanvasImageSource) : undefined),
        },
        release,
      };
    };

    const handoff = new RasterDisplayHandoff();
    // 1. Old scene is ready -> handoff pins bmpOld
    handoff.sync({
      layer: row,
      frame: 0,
      liveCel: celOld,
      imagesReady: true,
      viewport: { scale: 1, dpr: 1 },
      retainViewport: retainOld,
      activePendingOps: [],
    });

    // 2. Decoding new 14 MiB cel evicts old 14 MiB cel from 16 MiB LRU while a ghost is still decoding!
    cache.add('new', bmpNew, 14 * MB);
    expect(cache.get('old')).toBeUndefined();
    // bmpOld MUST NOT be closed yet because handoff still pins it!
    expect(bmpOld.closed).toBe(false);

    // 3. Redraw while imagesReady is still false: retained handoff viewport still returns open bmpOld!
    const pendingView = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: celNew,
      imagesReady: false,
      viewport: { scale: 1, dpr: 1 },
      activePendingOps: [makeDabOp(9, 'normal')],
    });
    expect(pendingView.viewport.raster?.(celOld)).toBe(bmpOld as unknown as CanvasImageSource);
    expect(bmpOld.closed).toBe(false);

    // 4. Replacement scene finishes decoding -> handoff swaps atomically and closes evicted bmpOld!
    const retainNew = () => {
      const snap = cache.get('new');
      const release = snap ? cache.pin(snap) : () => {};
      return {
        viewport: {
          scale: 1,
          dpr: 1,
          raster: (cel: RasterCel) => (cel.hash === 'new' ? (snap as unknown as CanvasImageSource) : undefined),
        },
        release,
      };
    };
    handoff.sync({
      layer: row,
      frame: 0,
      liveCel: celNew,
      imagesReady: true,
      viewport: { scale: 1, dpr: 1 },
      retainViewport: retainNew,
      activePendingOps: [],
    });
    expect(bmpOld.closed).toBe(true);
    expect(closed).toEqual(['old-14mb']);
    expect(bmpNew.closed).toBe(false);
    handoff.reset();
  });

  it('enforces shared low-tier queue limits without rejecting 1920x1920 fills on preview timing and deduplicates retained tipPixels (F11)', () => {
    const geomBytes = estimateRasterJobBytes({
      stroke: { points: new Array(200).fill(0), pressure: new Array(100).fill(0.5) },
    });
    expect(geomBytes).toBeGreaterThan(2000);

    // 1920x1920 fill (~14.74 MiB preview) MUST be admitted identically on low-tier (2 GiB)
    // whether preview is null OR ready!
    const fillNoPreview = { fill: { preview: null } };
    const fillReadyPreview = { fill: { preview: { width: 1920, height: 1920 } } };
    expect(admitsPendingRasterQueueJob([], fillNoPreview, 2).ok).toBe(true);
    expect(admitsPendingRasterQueueJob([], fillReadyPreview, 2).ok).toBe(true);

    // Separate preview surface budget admits ONE 1920x1920 fill preview (14.74 <= 16 MiB)
    // and rejects a SECOND 1920x1920 preview surface (29.49 > 16 MiB) without rejecting the fill job itself
    expect(admitsFillPreviewSurface([], { width: 1920, height: 1920 }, 2)).toBe(true);
    expect(admitsFillPreviewSurface([fillReadyPreview], { width: 1920, height: 1920 }, 2)).toBe(false);

    // Deduplicated tipPixels accounting: 10 queued dab jobs sharing ONE 512x512 (1 MiB) tip buffer
    // count that 1 MiB once, NOT 10 MiB!
    const sharedTip = { width: 512, height: 512, rgba: new Uint8ClampedArray(512 * 512 * 4) };
    const dabJobs = Array.from({ length: 10 }, () => ({
      dab: { dabs: new Float32Array(32), tipPixels: sharedTip },
    }));
    const { totalBytes } = estimatePendingQueueBytes(dabJobs);
    expect(totalBytes).toBe(512 * 512 * 4 + 10 * 32 * 4);
    expect(admitsPendingRasterQueueJob(dabJobs, { dab: { dabs: new Float32Array(32), tipPixels: sharedTip } }, 2).ok).toBe(true);

    // Low-tier op cap (16 ops) still applies across all job kinds
    expect(admitsPendingRasterJob(15, 1024, geomBytes, 2).ok).toBe(true);
    expect(admitsPendingRasterJob(16, 1024, geomBytes, 2).ok).toBe(false);

    // Largest 1024x1024 texture (4 MiB) + compound tip + dabs MUST be admitted on an empty queue at 2 GiB (F2)
    const maxTex = { width: 1024, height: 1024, rgba: new Uint8ClampedArray(1024 * 1024 * 4) };
    const compoundTip = { width: 512, height: 512, rgba: new Uint8ClampedArray(512 * 512 * 4) };
    expect(
      admitsPendingRasterQueueJob([], {
        dab: { dabs: new Float32Array(72), tipPixels: compoundTip, texturePixels: maxTex },
      }, 2).ok,
    ).toBe(true);
  });

  it('rejects a stale whole-canvas fill at final synchronous revalidation when a reference layer changes during encode/storage (F4)', async () => {
    const doc = createDocument();
    doc.width = 4 * 8;
    doc.height = 4 * 8;
    doc.layers[0].kind = 'raster';
    doc.layers.push({
      hidden: false,
      opacity: 100,
      frames: [{ strokes: [{ points: [0, 0, 16, 16], tool_id: 0 }] }],
    });

    const applied: Array<{ layer: number; frame: number; cel: RasterCel | undefined }> = [];
    let resolveCalls = 0;
    const queue = new RasterWriteQueue({
      doc: () => doc,
      deviceMemory: 2,
      keepAsset: async () => {
        // Mutate the reference layer DURING storage await on every attempt!
        doc.layers[1].hidden = !doc.layers[1].hidden;
        return true;
      },
      applyCel: (layer, frame, cel) => {
        applied.push({ layer, frame, cel });
      },
    });

    const pixels = new Uint8ClampedArray(4 * 4 * 4).fill(255);
    queue.enqueue(doc.layers[0], 0, {
      fill: {
        wholeCanvas: true,
        resolve: async () => {
          resolveCalls++;
          return {
            pixels,
            width: 4,
            height: 4,
            changed: true,
            referenceKey: rasterReferenceStackKey(doc, 0, true),
          };
        },
      },
    });
    await queue.settle();

    // Tried initial + 1 in-slot retry, both drifted during keepAsset await -> ZERO stale pixels committed!
    expect(resolveCalls).toBe(2);
    expect(applied).toHaveLength(0);
  });
});

describe('RasterWriteQueue synchronous commit removal & LIFO cancellation', () => {
  it('removes committed job synchronously before onCommitted even when withStorage awaits after work()', async () => {
    const doc = createDocument();
    doc.width = 4 * 8;
    doc.height = 4 * 8;
    doc.layers[0].kind = 'raster';
    const row = doc.layers[0];

    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    let jobsInsideOnCommitted = -1;
    let pendingInsideOnCommitted = -1;
    let committedSignal!: () => void;
    const onCommittedCalled = new Promise<void>((resolve) => {
      committedSignal = resolve;
    });

    const queue = new RasterWriteQueue({
      doc: () => doc,
      deviceMemory: 2,
      keepAsset: async () => true,
      withStorage: async (fn) => {
        const res = await fn();
        // Simulate navigator.locks.request cleanup/delay after applySync already ran
        await lockReleased;
        return res;
      },
      applyCel: (layer, frame, cel) => {
        doc.layers[layer].frames[frame] = { strokes: [], ...(cel ? { raster: cel } : {}) };
      },
      onCommitted: () => {
        jobsInsideOnCommitted = queue.jobs.length;
        pendingInsideOnCommitted = queue.pendingOpsFor(row, 0).length;
        committedSignal();
      },
    });

    const pixels = new Uint8ClampedArray(4 * 4 * 4).fill(255);
    queue.enqueue(row, 0, {
      fill: {
        wholeCanvas: false,
        resolve: async () => ({ pixels, width: 4, height: 4, changed: true }),
      },
    });

    await onCommittedCalled;
    // Before withStorage finishes releasing the lock, job must already be removed
    expect(jobsInsideOnCommitted).toBe(0);
    expect(pendingInsideOnCommitted).toBe(0);
    expect(queue.jobs).toHaveLength(0);
    expect(queue.pendingOpsFor(row, 0)).toHaveLength(0);

    releaseLock();
    await queue.settle();
  });

  it('hasPendingFor and cancelLastFor cancel the newest pending job on (row, frame) in LIFO order', async () => {
    const doc = createDocument();
    doc.width = 4 * 8;
    doc.height = 4 * 8;
    doc.layers[0].kind = 'raster';
    doc.layers[0].frames.push({ strokes: [] });
    const row = doc.layers[0];

    let releaseFirst!: () => void;
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const applied: Array<{ layer: number; frame: number; cel: RasterCel | undefined }> = [];
    const errors: unknown[] = [];
    let keepCalls = 0;

    const queue = new RasterWriteQueue({
      doc: () => doc,
      deviceMemory: 2,
      keepAsset: async () => {
        keepCalls++;
        return true;
      },
      applyCel: (layer, frame, cel) => {
        doc.layers[layer].frames[frame] = { strokes: [], ...(cel ? { raster: cel } : {}) };
        applied.push({ layer, frame, cel });
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    const pixels = new Uint8ClampedArray(4 * 4 * 4).fill(255);
    const makeMockPreview = () => ({ width: 4, height: 4, getContext: () => null }) as unknown as HTMLCanvasElement;
    const preview1 = makeMockPreview();
    const preview2 = makeMockPreview();

    queue.enqueue(row, 0, {
      fill: {
        preview: preview1,
        wholeCanvas: false,
        resolve: async () => {
          await firstPaused;
          return { pixels, width: 4, height: 4, changed: true };
        },
      },
    });

    queue.enqueue(row, 0, {
      fill: {
        preview: preview2,
        wholeCanvas: false,
        resolve: async () => ({ pixels, width: 4, height: 4, changed: true }),
      },
    });

    expect(queue.hasPendingFor(row, 0)).toBe(true);
    expect(queue.hasPendingFor(row, 1)).toBe(false);
    expect(queue.pendingOpsFor(row, 0)).toHaveLength(2);

    // Cancelling another frame touches nothing
    expect(queue.cancelLastFor(row, 1)).toBeNull();
    expect(queue.jobs).toHaveLength(2);

    // Cancel newest job (job 2) while job 1 is still running
    const cancelled2 = queue.cancelLastFor(row, 0);
    expect(cancelled2).not.toBeNull();
    expect(cancelled2!.invalidated).toBe(true);
    expect(preview2.width).toBe(0);
    expect(preview2.height).toBe(0);
    expect(queue.jobs).toHaveLength(1);
    expect(queue.pendingOpsFor(row, 0)).toHaveLength(1);
    expect(queue.hasPendingFor(row, 0)).toBe(true);

    // Let job 1 complete -> only job 1 commits, job 2 never runs keepAsset/applyCel
    releaseFirst();
    await queue.settle();

    expect(errors).toEqual([]);
    expect(applied).toHaveLength(1);
    expect(keepCalls).toBe(1);
    expect(queue.hasPendingFor(row, 0)).toBe(false);

    // Now test cancelling the sole in-flight job before keepAsset
    let releaseSlow!: () => void;
    const slowPaused = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const preview3 = makeMockPreview();
    queue.enqueue(row, 1, {
      fill: {
        preview: preview3,
        wholeCanvas: false,
        resolve: async () => {
          await slowPaused;
          return { pixels, width: 4, height: 4, changed: true };
        },
      },
    });

    expect(queue.hasPendingFor(row, 1)).toBe(true);
    const cancelled3 = queue.cancelLastFor(row, 1);
    expect(cancelled3).not.toBeNull();
    expect(queue.hasPendingFor(row, 1)).toBe(false);
    expect(queue.jobs).toHaveLength(0);
    expect(preview3.width).toBe(0);

    releaseSlow();
    await queue.settle();
    expect(applied).toHaveLength(1);
    expect(keepCalls).toBe(1);
  });
});

describe('RasterDisplayHandoff reconciliation on undo/redo', () => {
  it('truncates #committed prefix on partial undo, clears on undo to base, and reports retainedMatchesLive', () => {
    const doc = createDocument();
    doc.layers[0].kind = 'raster';
    const row = doc.layers[0];
    const cel0: RasterCel = { hash: '0'.repeat(64), x: 0, y: 0, width: 10, height: 10 };
    const cel1: RasterCel = { hash: '1'.repeat(64), x: 0, y: 0, width: 12, height: 12 };
    const cel2: RasterCel = { hash: '2'.repeat(64), x: 0, y: 0, width: 14, height: 14 };
    const celOther: RasterCel = { hash: '9'.repeat(64), x: 0, y: 0, width: 8, height: 8 };
    const vp0: Viewport = { scale: 1 / 8, dpr: 1 };
    const retain0 = () => ({ viewport: vp0, release: () => {} });

    const handoff = new RasterDisplayHandoff();
    const s0 = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: cel0,
      imagesReady: true,
      viewport: vp0,
      retainViewport: retain0,
      activePendingOps: [],
    });
    expect(s0.retainedMatchesLive).toBe(true);

    // Commit op1 -> cel1 and op2 (fill with preview) -> cel2 while imagesReady === false
    const op1 = makeDabOp(1, 'normal');
    const preview2 = { width: 14, height: 14 };
    const op2: PendingRasterOp = {
      kind: 'fill',
      id: 2,
      preview: preview2 as unknown as CanvasImageSource,
      width: 14,
      height: 14,
      valid: true,
      committed: true,
    };
    // Note: use a non-fill op2 or fill? Remember recordCommitted clears earlier committed ops when op2 is a valid fill!
    // Use op2 as dab/erase so both op1 and op2 stay in #committed, and test fill disposal on another op or separate test.
    const op2Dab = makeDabOp(2, 'erase');
    handoff.recordCommitted(row, 0, cel1, op1);
    handoff.recordCommitted(row, 0, cel2, op2Dab);

    // Undo cel2 -> liveCel is cel1 while imagesReady === false: should truncate #committed to [op1]
    const afterUndoOne = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: cel1,
      imagesReady: false,
      viewport: vp0,
      activePendingOps: [],
    });
    expect(afterUndoOne.displayBase).toEqual({ kind: 'cel', cel: cel0 });
    expect(afterUndoOne.pendingOps.map((o) => o.id)).toEqual([1]);
    expect(afterUndoOne.retainedMatchesLive).toBe(false);

    // Undo cel1 -> liveCel is cel0 (matches displayBase!) while imagesReady === false:
    // clears #committed and sets retainedMatchesLive: true
    const afterUndoAll = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: cel0,
      imagesReady: false,
      viewport: vp0,
      activePendingOps: [],
    });
    expect(afterUndoAll.displayBase).toEqual({ kind: 'cel', cel: cel0 });
    expect(afterUndoAll.pendingOps).toEqual([]);
    expect(afterUndoAll.retainedMatchesLive).toBe(true);

    // Re-commit op2 (fill with preview), then jump liveCel to unrelated celOther -> clears #committed & disposes preview2
    handoff.recordCommitted(row, 0, cel2, op2);
    const afterJump = handoff.sync({
      layer: row,
      frame: 0,
      liveCel: celOther,
      imagesReady: false,
      viewport: vp0,
      activePendingOps: [],
    });
    expect(afterJump.pendingOps).toEqual([]);
    expect(afterJump.retainedMatchesLive).toBe(false);
    expect(preview2.width).toBe(0);
    expect(preview2.height).toBe(0);
  });
});
