/**
 * Layer keyframe animation engine: cubic Bézier easing, per-tick evaluation,
 * 2D affine matrix construction, canonical keyframe CRUD, and timeline column sync.
 *
 * Pure math & data model with zero DOM dependencies, shared by Canvas 2D,
 * WebGL2, Player, export pipelines, timeline UI, and structure undo.
 */

import {
  KEYFRAME_EASE_SCALE,
  KEYFRAME_EASE_X_MAX,
  KEYFRAME_EASE_X_MIN,
  KEYFRAME_EASE_Y_MAX,
  KEYFRAME_EASE_Y_MIN,
  KEYFRAME_POS_MAX,
  KEYFRAME_POS_MIN,
  KEYFRAME_ROT_MAX,
  KEYFRAME_ROT_MIN,
  KEYFRAME_SCALE_DEFAULT,
  KEYFRAME_SCALE_MAX,
  KEYFRAME_SCALE_MIN,
  MAX_KEYFRAMES_PER_LAYER,
} from '../format/constants';
import type { BlendMode, KeyframeEase, Layer, LayerKeyframe } from '../format/types';
import { transformMatrix, type Matrix } from './geom';

/** Evaluated layer transform & opacity values in format units (floats between keyframes). */
export interface EvaluatedKeyframe {
  readonly x: number;
  readonly y: number;
  readonly sx: number;
  readonly sy: number;
  readonly r: number;
  readonly px: number;
  readonly py: number;
  readonly o: number;
}

export interface LayerRenderState {
  /** Effective opacity 0..100 (product of static `layer.opacity` and evaluated keyframe `o`). */
  readonly opacity: number;
  readonly blend?: BlendMode;
  /** Layer 2D affine matrix in document units; `undefined` when identity or `zeroScale`. */
  readonly matrix?: Matrix;
  /** True when either scale axis is effectively 0 (layer draws nothing). */
  readonly zeroScale: boolean;
}

export type EasePresetId = 'linear' | 'hold' | 'ease-in' | 'ease-out' | 'ease-in-out';

export const EASE_PRESETS = {
  linear: undefined,
  hold: 'hold' as const,
  'ease-in': [420, 0, 1000, 1000] as readonly [number, number, number, number],
  'ease-out': [0, 0, 580, 1000] as readonly [number, number, number, number],
  'ease-in-out': [420, 0, 580, 1000] as readonly [number, number, number, number],
} as const;

export const IDENTITY_KEYFRAME: EvaluatedKeyframe = {
  x: 0,
  y: 0,
  sx: KEYFRAME_SCALE_DEFAULT,
  sy: KEYFRAME_SCALE_DEFAULT,
  r: 0,
  px: 0,
  py: 0,
  o: 100,
};

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  return Math.min(max, Math.max(min, rounded === 0 ? 0 : rounded));
}

function sameEaseTuple(a: readonly [number, number, number, number], b: readonly [number, number, number, number]): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

export function easePresetName(ease: KeyframeEase | undefined): EasePresetId | 'custom' {
  if (ease === undefined) return 'linear';
  if (ease === 'hold') return 'hold';
  if (sameEaseTuple(ease, EASE_PRESETS['ease-in'])) return 'ease-in';
  if (sameEaseTuple(ease, EASE_PRESETS['ease-out'])) return 'ease-out';
  if (sameEaseTuple(ease, EASE_PRESETS['ease-in-out'])) return 'ease-in-out';
  return 'custom';
}

function sampleCurve(a: number, b: number, c: number, t: number): number {
  return ((a * t + b) * t + c) * t;
}

function sampleCurveDeriv(a: number, b: number, c: number, t: number): number {
  return (3 * a * t + 2 * b) * t + c;
}

/**
 * Solves cubic-bezier(x1, y1, x2, y2) for progress `u ∈ [0, 1]`.
 * Control points are integer milli-units (`1000 = 1.0`).
 */
export function solveCubicBezier(ease: readonly [number, number, number, number], u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const x1 = ease[0] / KEYFRAME_EASE_SCALE;
  const y1 = ease[1] / KEYFRAME_EASE_SCALE;
  const x2 = ease[2] / KEYFRAME_EASE_SCALE;
  const y2 = ease[3] / KEYFRAME_EASE_SCALE;

  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;

  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  let t = u;
  for (let i = 0; i < 8; i++) {
    const err = sampleCurve(ax, bx, cx, t) - u;
    if (Math.abs(err) < 1e-6) return sampleCurve(ay, by, cy, t);
    const d = sampleCurveDeriv(ax, bx, cx, t);
    if (Math.abs(d) < 1e-6) break;
    t -= err / d;
    if (t < 0 || t > 1) break;
  }

  let lo = 0;
  let hi = 1;
  t = u;
  for (let i = 0; i < 24; i++) {
    const x = sampleCurve(ax, bx, cx, t);
    if (Math.abs(x - u) < 1e-6) break;
    if (x < u) lo = t;
    else hi = t;
    t = 0.5 * (lo + hi);
  }
  return sampleCurve(ay, by, cy, t);
}

function keyframeValues(kf: LayerKeyframe): EvaluatedKeyframe {
  return {
    x: kf.x ?? 0,
    y: kf.y ?? 0,
    sx: kf.sx ?? KEYFRAME_SCALE_DEFAULT,
    sy: kf.sy ?? KEYFRAME_SCALE_DEFAULT,
    r: kf.r ?? 0,
    px: kf.px ?? 0,
    py: kf.py ?? 0,
    o: kf.o ?? 100,
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Evaluates a layer's animated transform and opacity at `frameIndex`. */
export function evaluateLayerKeyframes(layer: Pick<Layer, 'keyframes'>, frameIndex: number): EvaluatedKeyframe {
  const kfs = layer.keyframes;
  if (!kfs || kfs.length === 0) return IDENTITY_KEYFRAME;
  if (frameIndex <= kfs[0].f) return keyframeValues(kfs[0]);
  const last = kfs[kfs.length - 1];
  if (frameIndex >= last.f) return keyframeValues(last);

  let lo = 0;
  let hi = kfs.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (kfs[mid].f <= frameIndex) lo = mid;
    else hi = mid;
  }

  const a = kfs[lo];
  if (a.f === frameIndex || a.ease === 'hold') return keyframeValues(a);
  const b = kfs[hi];
  if (b.f === frameIndex) return keyframeValues(b);

  const u = (frameIndex - a.f) / (b.f - a.f);
  const t = a.ease === undefined ? u : solveCubicBezier(a.ease, u);
  const va = keyframeValues(a);
  const vb = keyframeValues(b);
  return {
    x: lerp(va.x, vb.x, t),
    y: lerp(va.y, vb.y, t),
    sx: lerp(va.sx, vb.sx, t),
    sy: lerp(va.sy, vb.sy, t),
    r: lerp(va.r, vb.r, t),
    px: lerp(va.px, vb.px, t),
    py: lerp(va.py, vb.py, t),
    o: lerp(va.o, vb.o, t),
  };
}

export function sameEvaluatedKeyframe(a: EvaluatedKeyframe, b: EvaluatedKeyframe): boolean {
  return (
    Math.abs(a.x - b.x) < 1e-6 &&
    Math.abs(a.y - b.y) < 1e-6 &&
    Math.abs(a.sx - b.sx) < 1e-6 &&
    Math.abs(a.sy - b.sy) < 1e-6 &&
    Math.abs(a.r - b.r) < 1e-6 &&
    Math.abs(a.px - b.px) < 1e-6 &&
    Math.abs(a.py - b.py) < 1e-6 &&
    Math.abs(a.o - b.o) < 1e-6
  );
}

/**
 * Builds the 2D affine matrix in document units for an evaluated keyframe,
 * or `undefined` when the transform is exact identity.
 */
export function layerTransformMatrix(
  state: Pick<EvaluatedKeyframe, 'x' | 'y' | 'sx' | 'sy' | 'r' | 'px' | 'py'>,
  docWidth: number,
  docHeight: number,
): Matrix | undefined {
  if (
    Math.abs(state.x) < 1e-6 &&
    Math.abs(state.y) < 1e-6 &&
    Math.abs(state.sx - KEYFRAME_SCALE_DEFAULT) < 1e-6 &&
    Math.abs(state.sy - KEYFRAME_SCALE_DEFAULT) < 1e-6 &&
    Math.abs(state.r) < 1e-6
  ) {
    return undefined;
  }
  return transformMatrix(
    {
      dx: state.x,
      dy: state.y,
      rotate: state.r / 100,
      scaleX: state.sx / KEYFRAME_SCALE_DEFAULT,
      scaleY: state.sy / KEYFRAME_SCALE_DEFAULT,
    },
    docWidth / 2 + state.px,
    docHeight / 2 + state.py,
  );
}

/**
 * Single source of truth for resolving a layer's render opacity, blend mode,
 * and affine matrix at `frameIndex`.
 */
export function resolveLayerRenderState(
  layer: Pick<Layer, 'opacity' | 'blend' | 'keyframes'>,
  frameIndex: number,
  docWidth: number,
  docHeight: number,
  applyKeyframes = true,
): LayerRenderState {
  const baseOpacity = layer.opacity ?? 100;
  if (!applyKeyframes || !layer.keyframes || layer.keyframes.length === 0) {
    return {
      opacity: baseOpacity,
      blend: layer.blend,
      matrix: undefined,
      zeroScale: false,
    };
  }
  const ev = evaluateLayerKeyframes(layer, frameIndex);
  const opacity = (baseOpacity * ev.o) / 100;
  const zeroScale = Math.abs(ev.sx) < 1e-4 || Math.abs(ev.sy) < 1e-4;
  const matrix = zeroScale ? undefined : layerTransformMatrix(ev, docWidth, docHeight);
  return {
    opacity,
    blend: layer.blend,
    matrix,
    zeroScale,
  };
}

/** Compact deterministic cache/twin stamp for a layer's evaluated keyframe state at `frameIndex`. */
export function layerKeyframeStamp(layer: Pick<Layer, 'keyframes'>, frameIndex: number): string {
  if (!layer.keyframes || layer.keyframes.length === 0) return '';
  const ev = evaluateLayerKeyframes(layer, frameIndex);
  if (sameEvaluatedKeyframe(ev, IDENTITY_KEYFRAME)) return '';
  const q = (n: number) => Math.round(n * 1000);
  return `${q(ev.x)},${q(ev.y)},${q(ev.sx)},${q(ev.sy)},${q(ev.r)},${q(ev.px)},${q(ev.py)},${q(ev.o)}`;
}

/** True when any layer in the list carries keyframes. */
export function hasAnyKeyframes(layers: readonly Pick<Layer, 'keyframes'>[]): boolean {
  return layers.some((layer) => Boolean(layer.keyframes && layer.keyframes.length > 0));
}

/**
 * Adjusts `(x, y)` when moving the pivot from `(state.px, state.py)` to `(newPx, newPy)`
 * so the transformed layer stays visually fixed in place on the current frame.
 */
export function compensatePivotMove(
  state: Pick<EvaluatedKeyframe, 'x' | 'y' | 'sx' | 'sy' | 'r' | 'px' | 'py'>,
  newPx: number,
  newPy: number,
): { x: number; y: number; px: number; py: number } {
  const clampedPx = clampInt(newPx, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX);
  const clampedPy = clampInt(newPy, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX);
  const dpx = clampedPx - state.px;
  const dpy = clampedPy - state.py;
  const rad = ((state.r / 100) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = state.sx / KEYFRAME_SCALE_DEFAULT;
  const sy = state.sy / KEYFRAME_SCALE_DEFAULT;
  const a = cos * sx;
  const b = sin * sx;
  const c = -sin * sy;
  const d = cos * sy;
  const dx = (a - 1) * dpx + c * dpy;
  const dy = b * dpx + (d - 1) * dpy;
  return {
    x: clampInt(state.x + dx, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX),
    y: clampInt(state.y + dy, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX),
    px: clampedPx,
    py: clampedPy,
  };
}

/** Normalizes a keyframe to canonical integer form (clamped, default fields omitted). */
export function normalizeKeyframe(input: LayerKeyframe): LayerKeyframe {
  const out: LayerKeyframe = { f: Math.max(0, Math.trunc(input.f)) };
  if (input.x !== undefined) {
    const v = clampInt(input.x, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX);
    if (v !== 0) out.x = v;
  }
  if (input.y !== undefined) {
    const v = clampInt(input.y, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX);
    if (v !== 0) out.y = v;
  }
  if (input.sx !== undefined) {
    const v = clampInt(input.sx, KEYFRAME_SCALE_MIN, KEYFRAME_SCALE_MAX);
    if (v !== KEYFRAME_SCALE_DEFAULT) out.sx = v;
  }
  if (input.sy !== undefined) {
    const v = clampInt(input.sy, KEYFRAME_SCALE_MIN, KEYFRAME_SCALE_MAX);
    if (v !== KEYFRAME_SCALE_DEFAULT) out.sy = v;
  }
  if (input.r !== undefined) {
    const v = clampInt(input.r, KEYFRAME_ROT_MIN, KEYFRAME_ROT_MAX);
    if (v !== 0) out.r = v;
  }
  if (input.px !== undefined) {
    const v = clampInt(input.px, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX);
    if (v !== 0) out.px = v;
  }
  if (input.py !== undefined) {
    const v = clampInt(input.py, KEYFRAME_POS_MIN, KEYFRAME_POS_MAX);
    if (v !== 0) out.py = v;
  }
  if (input.o !== undefined) {
    const v = clampInt(input.o, 0, 100);
    if (v < 100) out.o = v;
  }
  if (input.ease === 'hold') {
    out.ease = 'hold';
  } else if (Array.isArray(input.ease) && input.ease.length === 4) {
    const tuple: [number, number, number, number] = [
      clampInt(input.ease[0], KEYFRAME_EASE_X_MIN, KEYFRAME_EASE_X_MAX),
      clampInt(input.ease[1], KEYFRAME_EASE_Y_MIN, KEYFRAME_EASE_Y_MAX),
      clampInt(input.ease[2], KEYFRAME_EASE_X_MIN, KEYFRAME_EASE_X_MAX),
      clampInt(input.ease[3], KEYFRAME_EASE_Y_MIN, KEYFRAME_EASE_Y_MAX),
    ];
    if (!(tuple[0] === 0 && tuple[1] === 0 && tuple[2] === 1000 && tuple[3] === 1000)) {
      out.ease = tuple;
    }
  }
  return out;
}

/** Converts an evaluated state into a canonical keyframe at `tick` (preserving optional `ease`). */
export function keyframeFromEvaluated(
  tick: number,
  ev: EvaluatedKeyframe,
  ease?: KeyframeEase,
): LayerKeyframe {
  return normalizeKeyframe({
    f: tick,
    x: ev.x,
    y: ev.y,
    sx: ev.sx,
    sy: ev.sy,
    r: ev.r,
    px: ev.px,
    py: ev.py,
    o: ev.o,
    ...(ease !== undefined ? { ease } : {}),
  });
}

export function cloneKeyframe(kf: LayerKeyframe): LayerKeyframe {
  return Array.isArray(kf.ease) ? { ...kf, ease: [...kf.ease] as [number, number, number, number] } : { ...kf };
}

export function cloneKeyframes(kfs: readonly LayerKeyframe[] | undefined): LayerKeyframe[] | undefined {
  return kfs && kfs.length > 0 ? kfs.map(cloneKeyframe) : undefined;
}

export function findKeyframe(layer: Pick<Layer, 'keyframes'>, frameIndex: number): LayerKeyframe | undefined {
  return layer.keyframes?.find((k) => k.f === frameIndex);
}

export function hasKeyframe(layer: Pick<Layer, 'keyframes'>, frameIndex: number): boolean {
  return findKeyframe(layer, frameIndex) !== undefined;
}

/** Returns the nearest keyframe tick strictly before `frameIndex`, or `undefined`. */
export function prevKeyframeTick(layer: Pick<Layer, 'keyframes'>, frameIndex: number): number | undefined {
  const kfs = layer.keyframes;
  if (!kfs || kfs.length === 0) return undefined;
  let found: number | undefined;
  for (const kf of kfs) {
    if (kf.f < frameIndex) found = kf.f;
    else break;
  }
  return found;
}

/** Returns the nearest keyframe tick strictly after `frameIndex`, or `undefined`. */
export function nextKeyframeTick(layer: Pick<Layer, 'keyframes'>, frameIndex: number): number | undefined {
  const kfs = layer.keyframes;
  if (!kfs || kfs.length === 0) return undefined;
  for (const kf of kfs) {
    if (kf.f > frameIndex) return kf.f;
  }
  return undefined;
}

/** Returns the active governing keyframe at or before `frameIndex` (or the first keyframe if before all). */
export function governingKeyframeTick(layer: Pick<Layer, 'keyframes'>, frameIndex: number): number | undefined {
  const kfs = layer.keyframes;
  if (!kfs || kfs.length === 0) return undefined;
  if (frameIndex <= kfs[0].f) return kfs[0].f;
  let found = kfs[0].f;
  for (const kf of kfs) {
    if (kf.f <= frameIndex) found = kf.f;
    else break;
  }
  return found;
}

/** Inserts or replaces a keyframe on `layer`, keeping sorted ascending order and canonical fields. */
export function setLayerKeyframe(layer: Layer, keyframe: LayerKeyframe): void {
  const kf = normalizeKeyframe(keyframe);
  if (kf.f >= layer.frames.length) {
    throw new RangeError(`keyframe tick ${kf.f} out of range 0..${layer.frames.length - 1}`);
  }
  const kfs = layer.keyframes ? [...layer.keyframes] : [];
  const idx = kfs.findIndex((item) => item.f === kf.f);
  if (idx !== -1) {
    kfs[idx] = kf;
  } else {
    if (kfs.length >= MAX_KEYFRAMES_PER_LAYER) {
      throw new RangeError(`layer already has the maximum of ${MAX_KEYFRAMES_PER_LAYER} keyframes`);
    }
    let insertAt = kfs.length;
    for (let i = 0; i < kfs.length; i++) {
      if (kfs[i].f > kf.f) {
        insertAt = i;
        break;
      }
    }
    kfs.splice(insertAt, 0, kf);
  }
  layer.keyframes = kfs;
}

/** Removes the keyframe at `frameIndex` if present; deletes `layer.keyframes` when empty. */
export function removeLayerKeyframe(layer: Layer, frameIndex: number): boolean {
  if (!layer.keyframes) return false;
  const idx = layer.keyframes.findIndex((k) => k.f === frameIndex);
  if (idx === -1) return false;
  const next = layer.keyframes.filter((_, i) => i !== idx);
  if (next.length === 0) delete layer.keyframes;
  else layer.keyframes = next;
  return true;
}

/** Moves a keyframe from `fromTick` to `toTick` (replacing any existing keyframe at `toTick`). */
export function moveLayerKeyframe(layer: Layer, fromTick: number, toTick: number): boolean {
  if (fromTick === toTick || !layer.keyframes) return false;
  if (toTick < 0 || toTick >= layer.frames.length) return false;
  const existing = layer.keyframes.find((k) => k.f === fromTick);
  if (!existing) return false;
  const rest = layer.keyframes.filter((k) => k.f !== fromTick && k.f !== toTick);
  const moved = cloneKeyframe({ ...existing, f: toTick });
  let insertAt = rest.length;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].f > toTick) {
      insertAt = i;
      break;
    }
  }
  rest.splice(insertAt, 0, moved);
  layer.keyframes = rest;
  return true;
}

/**
 * Pure preview of moving `fromTick` to `toTick` for UI drag rendering without
 * mutating the document or discarding keyframes passed over mid-drag.
 */
export function previewMovedKeyframes(
  kfs: readonly LayerKeyframe[],
  fromTick: number,
  toTick: number,
): readonly LayerKeyframe[] {
  if (fromTick === toTick) return kfs;
  const existing = kfs.find((k) => k.f === fromTick);
  if (!existing) return kfs;
  const rest = kfs.filter((k) => k.f !== fromTick && k.f !== toTick);
  const moved: LayerKeyframe = { ...existing, f: toTick };
  let insertAt = rest.length;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].f > toTick) {
      insertAt = i;
      break;
    }
  }
  rest.splice(insertAt, 0, moved);
  return rest;
}

/** Updates `ease` on the keyframe at `frameIndex` (omitting `ease` for linear). */
export function setKeyframeEase(layer: Layer, frameIndex: number, ease: KeyframeEase | undefined): boolean {
  const existing = findKeyframe(layer, frameIndex);
  if (!existing) return false;
  const updated = normalizeKeyframe({ ...existing, ease });
  setLayerKeyframe(layer, updated);
  return true;
}

export function clearLayerKeyframes(layer: Layer): void {
  delete layer.keyframes;
}

// --- Column synchronization helpers ----------------------------------------

export function shiftKeyframesOnInsert(layer: Layer, at: number, count: number): void {
  if (!layer.keyframes || count <= 0) return;
  layer.keyframes = layer.keyframes.map((kf) =>
    kf.f >= at ? cloneKeyframe({ ...kf, f: kf.f + count }) : cloneKeyframe(kf),
  );
}

export function shiftKeyframesOnRemove(layer: Layer, from: number, count: number, totalBefore: number): void {
  if (!layer.keyframes || count <= 0) return;
  if (count >= totalBefore) {
    delete layer.keyframes;
    return;
  }
  const end = from + count;
  const next: LayerKeyframe[] = [];
  for (const kf of layer.keyframes) {
    if (kf.f < from) next.push(cloneKeyframe(kf));
    else if (kf.f >= end) next.push(cloneKeyframe({ ...kf, f: kf.f - count }));
  }
  if (next.length === 0) delete layer.keyframes;
  else layer.keyframes = next;
}

export function shiftKeyframesOnMove(layer: Layer, from: number, count: number, to: number): void {
  if (!layer.keyframes || count <= 0 || from === to) return;
  const end = from + count;
  const next = layer.keyframes.map((kf) => {
    let f = kf.f;
    if (f >= from && f < end) {
      f = to + (f - from);
    } else {
      // Simulate splice(from, count) then splice(to, 0, ...taken).
      const afterRemove = f >= end ? f - count : f;
      f = afterRemove >= to ? afterRemove + count : afterRemove;
    }
    return cloneKeyframe({ ...kf, f });
  });
  next.sort((a, b) => a.f - b.f);
  layer.keyframes = next;
}

export function shiftKeyframesOnCopy(layer: Layer, from: number, count: number, to: number): void {
  if (!layer.keyframes || count <= 0) return;
  const end = from + count;
  const copied: LayerKeyframe[] = [];
  const shifted: LayerKeyframe[] = [];
  for (const kf of layer.keyframes) {
    if (kf.f >= from && kf.f < end) {
      copied.push(cloneKeyframe({ ...kf, f: to + (kf.f - from) }));
    }
    shifted.push(cloneKeyframe(kf.f >= to ? { ...kf, f: kf.f + count } : kf));
  }
  const combined = [...shifted, ...copied].sort((a, b) => a.f - b.f);
  // Deduplicate defensively by f (last wins) and cap at MAX_KEYFRAMES_PER_LAYER.
  const deduped: LayerKeyframe[] = [];
  for (const kf of combined) {
    if (deduped.length > 0 && deduped[deduped.length - 1].f === kf.f) {
      deduped[deduped.length - 1] = kf;
    } else if (deduped.length < MAX_KEYFRAMES_PER_LAYER) {
      deduped.push(kf);
    }
  }
  layer.keyframes = deduped.length > 0 ? deduped : undefined;
  if (!layer.keyframes) delete layer.keyframes;
}

/**
 * Mirrors whole-column `placeCells(..., copy = false)` movement:
 * disjoint ranges swap `[from, from+count)` and `[at, at+count)`,
 * while overlapping ranges rotate the combined span.
 */
export function shiftKeyframesOnColumnPlace(
  layer: Layer,
  from: number,
  count: number,
  at: number,
): void {
  if (!layer.keyframes || count <= 0 || from === at) return;
  const disjoint = at + count <= from || at >= from + count;
  const next = layer.keyframes.map((kf) => {
    let f = kf.f;
    if (disjoint) {
      if (f >= from && f < from + count) f = at + (f - from);
      else if (f >= at && f < at + count) f = from + (f - at);
    } else if (f >= from && f < from + count) {
      f = at + (f - from);
    } else if (at < from && f >= at && f < from) {
      f = f + count;
    } else if (at > from && f >= from + count && f < at + count) {
      f = f - count;
    }
    return cloneKeyframe({ ...kf, f });
  });
  next.sort((a, b) => a.f - b.f);
  layer.keyframes = next;
}

export function truncateKeyframes(layer: Layer, length: number): void {
  if (!layer.keyframes) return;
  const next = layer.keyframes.filter((kf) => kf.f < length).map(cloneKeyframe);
  if (next.length === 0) delete layer.keyframes;
  else layer.keyframes = next;
}
