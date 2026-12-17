import { describe, expect, it } from 'bun:test';
import type { Layer } from '../format/types';
import { placeCells, resizeExposure, setFilmLength } from './exposure';
import { applyMatrix } from './geom';
import { planLayerMerge } from './layer-merge';
import { addFrame, addLayer, copyFrames, createDocument, documentWeight, insertFrameBefore, moveFrames, removeFrame } from './operations';
import { restoreStructure, structureIntact, takeStructure } from '../ui/structure-undo';
import {
  clearLayerKeyframes,
  compensatePivotMove,
  EASE_PRESETS,
  easePresetName,
  evaluateLayerKeyframes,
  hasKeyframe,
  layerTransformMatrix,
  moveLayerKeyframe,
  nextKeyframeTick,
  normalizeKeyframe,
  previewMovedKeyframes,
  prevKeyframeTick,
  removeLayerKeyframe,
  resolveLayerRenderState,
  setKeyframeEase,
  setLayerKeyframe,
  shiftKeyframesOnCopy,
  shiftKeyframesOnInsert,
  shiftKeyframesOnMove,
  shiftKeyframesOnRemove,
  solveCubicBezier,
  truncateKeyframes,
} from './keyframes';

function makeLayer(frames = 10, keyframes?: Layer['keyframes'], opacity?: number): Layer {
  return {
    hidden: false,
    ...(opacity !== undefined ? { opacity } : {}),
    ...(keyframes ? { keyframes } : {}),
    frames: Array.from({ length: frames }, (_, i) => (i === 0 ? { strokes: [] } : null)),
  };
}

describe('solveCubicBezier', () => {
  it('returns endpoints and monotonic smooth curve for ease-in-out', () => {
    expect(solveCubicBezier(EASE_PRESETS['ease-in-out'], 0)).toBe(0);
    expect(solveCubicBezier(EASE_PRESETS['ease-in-out'], 1)).toBe(1);
    expect(solveCubicBezier(EASE_PRESETS['ease-in-out'], 0.5)).toBeCloseTo(0.5, 4);
    expect(solveCubicBezier(EASE_PRESETS['ease-in-out'], 0.2)).toBeLessThan(0.2);
    expect(solveCubicBezier(EASE_PRESETS['ease-in-out'], 0.8)).toBeGreaterThan(0.8);
  });

  it('starts slow for ease-in and fast for ease-out', () => {
    expect(solveCubicBezier(EASE_PRESETS['ease-in'], 0.25)).toBeLessThan(0.15);
    expect(solveCubicBezier(EASE_PRESETS['ease-out'], 0.25)).toBeGreaterThan(0.35);
  });
});

describe('evaluateLayerKeyframes & resolveLayerRenderState', () => {
  it('returns identity defaults when layer has no keyframes', () => {
    const layer = makeLayer(5);
    expect(evaluateLayerKeyframes(layer, 2)).toEqual({
      x: 0, y: 0, sx: 10000, sy: 10000, r: 0, px: 0, py: 0, o: 100,
    });
    expect(resolveLayerRenderState(layer, 2, 4800, 2400)).toEqual({
      opacity: 100, blend: undefined, matrix: undefined, zeroScale: false,
    });
  });

  it('linearly interpolates position, scale, rotation, pivot, and opacity', () => {
    const layer = makeLayer(6, [
      { f: 0, o: 20 },
      { f: 4, x: 800, y: -400, sx: 20000, sy: 5000, r: 9000, px: 200, py: -100, o: 80 },
    ]);
    const mid = evaluateLayerKeyframes(layer, 2);
    expect(mid.x).toBeCloseTo(400, 5);
    expect(mid.y).toBeCloseTo(-200, 5);
    expect(mid.sx).toBeCloseTo(15000, 5);
    expect(mid.sy).toBeCloseTo(7500, 5);
    expect(mid.r).toBeCloseTo(4500, 5);
    expect(mid.px).toBeCloseTo(100, 5);
    expect(mid.py).toBeCloseTo(-50, 5);
    expect(mid.o).toBeCloseTo(50, 5);
  });

  it('holds left keyframe on hold easing and clamps outside range', () => {
    const layer = makeLayer(12, [
      { f: 2, x: 160, ease: 'hold' },
      { f: 6, x: 800 },
    ]);
    expect(evaluateLayerKeyframes(layer, 0).x).toBe(160);
    expect(evaluateLayerKeyframes(layer, 5).x).toBe(160);
    expect(evaluateLayerKeyframes(layer, 6).x).toBe(800);
    expect(evaluateLayerKeyframes(layer, 11).x).toBe(800);
  });

  it('applies cubic-bezier easing between keyframes', () => {
    const layer = makeLayer(11, [
      { f: 0, ease: [420, 0, 580, 1000] },
      { f: 10, x: 1000 },
    ]);
    expect(evaluateLayerKeyframes(layer, 2).x).toBeLessThan(200);
    expect(evaluateLayerKeyframes(layer, 5).x).toBeCloseTo(500, 2);
    expect(evaluateLayerKeyframes(layer, 8).x).toBeGreaterThan(800);
  });

  it('multiplies static layer.opacity with keyframe opacity and respects applyKeyframes=false', () => {
    const layer = makeLayer(4, [{ f: 0, x: 400, o: 50 }], 50);
    const animated = resolveLayerRenderState(layer, 0, 4800, 2400, true);
    expect(animated.opacity).toBeCloseTo(25, 5);
    expect(animated.matrix).toBeDefined();

    const drawMode = resolveLayerRenderState(layer, 0, 4800, 2400, false);
    expect(drawMode.opacity).toBe(50);
    expect(drawMode.matrix).toBeUndefined();
  });

  it('flags zeroScale when sx or sy is 0', () => {
    const layer = makeLayer(4, [{ f: 0, sx: 0 }]);
    const state = resolveLayerRenderState(layer, 0, 4800, 2400);
    expect(state.zeroScale).toBe(true);
    expect(state.matrix).toBeUndefined();
  });

  it('compensates translation when moving pivot on a rotated/scaled layer', () => {
    const before = { x: 80, y: -40, sx: 15000, sy: 8000, r: 4500, px: 0, py: 0, o: 100 };
    const mBefore = layerTransformMatrix(before, 4800, 2400)!;
    const after = compensatePivotMove(before, 240, -160);
    const mAfter = layerTransformMatrix({ ...before, ...after }, 4800, 2400)!;

    for (const [px, py] of [[0, 0], [2400, 1200], [1000, 500]]) {
      const a = applyMatrix(mBefore, px, py);
      const b = applyMatrix(mAfter, px, py);
      expect(b[0]).toBeCloseTo(a[0], 0);
      expect(b[1]).toBeCloseTo(a[1], 0);
    }
  });
});

describe('keyframe CRUD & canonical normalization', () => {
  it('omits canonical defaults and normalizes linear cubic bezier', () => {
    expect(normalizeKeyframe({ f: 2, x: 0, y: 0, sx: 10000, sy: 10000, r: 0, px: 0, py: 0, o: 100, ease: [0, 0, 1000, 1000] }))
      .toEqual({ f: 2 });
    expect(easePresetName(undefined)).toBe('linear');
    expect(easePresetName('hold')).toBe('hold');
    expect(easePresetName([420, 0, 580, 1000])).toBe('ease-in-out');
    expect(easePresetName([100, 200, 300, 400])).toBe('custom');
  });

  it('inserts, updates, moves, removes, navigates, and clears keyframes in sorted order', () => {
    const layer = makeLayer(10);
    setLayerKeyframe(layer, { f: 5, x: 100 });
    setLayerKeyframe(layer, { f: 1, y: 50 });
    setLayerKeyframe(layer, { f: 5, x: 200 });
    expect(layer.keyframes).toEqual([{ f: 1, y: 50 }, { f: 5, x: 200 }]);
    expect(hasKeyframe(layer, 5)).toBe(true);
    expect(prevKeyframeTick(layer, 5)).toBe(1);
    expect(nextKeyframeTick(layer, 1)).toBe(5);
    expect(nextKeyframeTick(layer, 5)).toBeUndefined();

    setKeyframeEase(layer, 1, 'hold');
    expect(layer.keyframes?.[0].ease).toBe('hold');
    moveLayerKeyframe(layer, 5, 8);
    expect(layer.keyframes?.map((k) => k.f)).toEqual([1, 8]);

    removeLayerKeyframe(layer, 1);
    removeLayerKeyframe(layer, 8);
    expect(layer.keyframes).toBeUndefined();

    setLayerKeyframe(layer, { f: 0, r: 100 });
    clearLayerKeyframes(layer);
    expect(layer.keyframes).toBeUndefined();
  });
});

describe('column synchronization', () => {
  it('shifts keyframes on insert, remove, move, copy, and truncate', () => {
    const layer = makeLayer(10, [{ f: 1, x: 10 }, { f: 4, x: 40 }, { f: 7, x: 70 }]);
    shiftKeyframesOnInsert(layer, 3, 2);
    expect(layer.keyframes?.map((k) => k.f)).toEqual([1, 6, 9]);

    shiftKeyframesOnRemove(layer, 5, 2, 12);
    expect(layer.keyframes?.map((k) => k.f)).toEqual([1, 7]);

    shiftKeyframesOnCopy(layer, 0, 2, 4);
    expect(layer.keyframes).toEqual([{ f: 1, x: 10 }, { f: 5, x: 10 }, { f: 9, x: 70 }]);

    shiftKeyframesOnMove(layer, 4, 2, 0);
    expect(layer.keyframes?.map((k) => k.f)).toEqual([1, 3, 9]);

    truncateKeyframes(layer, 5);
    expect(layer.keyframes?.map((k) => k.f)).toEqual([1, 3]);

    shiftKeyframesOnRemove(layer, 0, 5, 5);
    expect(layer.keyframes).toBeUndefined();
  });

  it('keeps keyframes synced across document column operations and structure undo', () => {
    const doc = createDocument();
    setFilmLength(doc, 6);
    setLayerKeyframe(doc.layers[0], { f: 1, x: 80 });
    setLayerKeyframe(doc.layers[0], { f: 4, x: 320 });
    expect(documentWeight(doc)).toBe(10 + 4);

    const beforeInsert = takeStructure(doc);
    insertFrameBefore(doc, 2);
    beforeInsert.seal(doc);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([1, 5]);
    expect(structureIntact(doc, beforeInsert)).toBe(true);

    restoreStructure(doc, beforeInsert);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([1, 4]);

    addFrame(doc, 0);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([2, 5]);

    removeFrame(doc, 0, 1);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([1, 4]);

    copyFrames(doc, 1, 1, 5);
    expect(doc.layers[0].keyframes).toEqual([{ f: 1, x: 80 }, { f: 4, x: 320 }, { f: 5, x: 80 }]);

    moveFrames(doc, 5, 1, 0);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([0, 2, 5]);

    placeCells(doc, [0], 0, 1, 3, false);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([2, 3, 5]);

    // Exposure resize on a single layer does not shift transform keyframes.
    resizeExposure(doc, 0, 0, 3);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([2, 3, 5]);

    setFilmLength(doc, 3);
    expect(doc.layers[0].keyframes?.map((k) => k.f)).toEqual([2]);
  });

  it('plans raster merge across interpolated ticks when merging animated layers', () => {
    const doc = createDocument();
    setFilmLength(doc, 4);
    addLayer(doc, 1, true);
    setLayerKeyframe(doc.layers[1], { f: 0, x: 0 });
    setLayerKeyframe(doc.layers[1], { f: 3, x: 240 });
    const plan = planLayerMerge(doc, 1);
    expect(plan.kind).toBe('raster');
    expect(plan.frames.every((p) => p !== null)).toBe(true);
  });

  it('previews dragging a keyframe across intermediate ticks without destroying passed-over keyframes', () => {
    const kfs = [
      { f: 1, x: 80 },
      { f: 4, x: 160 },
      { f: 7, x: 320 },
    ];
    const passOver = previewMovedKeyframes(kfs, 1, 4);
    expect(passOver.map((k) => [k.f, k.x])).toEqual([[4, 80], [7, 320]]);
    // Continuing past tick 4 to tick 6 keeps the original tick 4 keyframe intact.
    const beyond = previewMovedKeyframes(kfs, 1, 6);
    expect(beyond.map((k) => [k.f, k.x])).toEqual([[4, 160], [6, 80], [7, 320]]);
    // Input array is never mutated.
    expect(kfs.map((k) => k.f)).toEqual([1, 4, 7]);
  });
});
