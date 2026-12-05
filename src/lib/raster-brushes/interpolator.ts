import { FIXED_POINT_SCALE } from '../format/constants';
import type { PointerSample } from '../tools/profiles';
import { DEFAULT_STABILIZER_STRENGTH, MAX_STABILIZER_PERCENT, stabilizeCoordinate } from '../tools/stabilizer';
import { MAX_RASTER_BRUSH_SIZE_LOGICAL } from './schema';
import type {
  AdditiveDynamicsChannel,
  CurveInterpolation,
  CurvePoint,
  DynamicsSensor,
  MultiplicativeDynamicsChannel,
  PipeSelector,
  RasterBrushPresetBodyV1,
} from './schema';

/**
 * Packed per-dab stride in `Float32Array`:
 * `[0] x, [1] y, [2] size, [3] opacity, [4] flow, [5] angleRad, [6] pipeFrame, [7] hardness,`
 * `[8] aspect, [9] softness, [10] sharpness, [11] mirrorFlags, [12] texStrength,`
 * `[13] hueDelta, [14] satDelta, [15] valDelta, [16] darken, [17] noiseSeed, [18] blurColorFactor`
 */
export const DAB_STRIDE = 19;
export const DAB_X = 0;
export const DAB_Y = 1;
export const DAB_SIZE = 2;
export const DAB_OPACITY = 3;
export const DAB_FLOW = 4;
export const DAB_ANGLE = 5;
export const DAB_PIPE_FRAME = 6;
export const DAB_HARDNESS = 7;
export const DAB_ASPECT = 8;
export const DAB_SOFTNESS = 9;
export const DAB_SHARPNESS = 10;
export const DAB_MIRROR_FLAGS = 11;
export const DAB_TEX_STRENGTH = 12;
export const DAB_HUE_DELTA = 13;
export const DAB_SAT_DELTA = 14;
export const DAB_VAL_DELTA = 15;
export const DAB_DARKEN = 16;
export const DAB_NOISE_SEED = 17;
export const DAB_BLUR_COLOR_FACTOR = 18;

export const MIN_DAB_SPACING_PX = 0.25;
export const KRITA_MIN_DAB_SPACING_PX = 0.5;
export const VELOCITY_EMA_TAU_MS = 20;
export const VELOCITY_NORM_PX_PER_MS = 2.0;
export const KRITA_VELOCITY_NORM_PX_PER_MS = 30.0;
const KRITA_SPEED_MIN_DISTANCE = 5.0;
const KRITA_SPEED_SMOOTH_SAMPLES = 3;
const KRITA_SPEED_MAX_HISTORY = 512;

const DEG_TO_RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const INITIAL_DAB_CAPACITY = 128;

export interface DabInputSample {
  /** Logical sheet X coordinate in pixels. */
  readonly x: number;
  /** Logical sheet Y coordinate in pixels. */
  readonly y: number;
  readonly pressure?: number;
  readonly tiltX?: number;
  readonly tiltY?: number;
  readonly twist?: number;
  readonly timeStamp?: number;
  readonly pointerType?: string;
}

export interface InterpolatorOptions {
  /** Logical diameter override (defaults to `preset.size.default`). */
  readonly size?: number;
  /** Maximum diameter emitted by this stroke, for constrained preview surfaces. */
  readonly maxDabSize?: number;
  /** Paint opacity override in 0.01..1 (defaults to `preset.paint.opacity`). */
  readonly opacity?: number;
  /** Paint flow override in 0.01..1 (defaults to `preset.paint.flow`). */
  readonly flow?: number;
  /** Deterministic PRNG seed for this stroke. */
  readonly seed?: number;
  /** Whether pen/stylus pressure is enabled by user settings. */
  readonly pressureEnabled?: boolean;
  /** View pixels per logical sheet pixel (for Krita screen-space speed smoothing). */
  readonly viewScale?: number;
  /** Sheet rotation in degrees when converting screen-relative pen direction. */
  readonly viewAngle?: number;
}

export interface DabPushResult {
  /** Index of first newly available dab (0 when `rebuilt` is true). */
  readonly fromIndex: number;
  /** Exclusive upper bound dab index. */
  readonly toIndex: number;
  /** True when causal pressure activation deterministically rebuilt early dabs. */
  readonly rebuilt: boolean;
}

export function docSampleToDabSample(sample: PointerSample): DabInputSample {
  return {
    x: sample.x / FIXED_POINT_SCALE,
    y: sample.y / FIXED_POINT_SCALE,
    pressure: sample.pressure,
    tiltX: sample.tiltX,
    tiltY: sample.tiltY,
    twist: sample.twist,
    timeStamp: sample.timeStamp,
    pointerType: sample.pointerType,
  };
}

/** Mulberry32 deterministic 32-bit PRNG returning floats in [0, 1). */
export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function shortestAngleDiff(fromRad: number, toRad: number): number {
  let d = (toRad - fromRad) % TWO_PI;
  if (d > Math.PI) d -= TWO_PI;
  if (d < -Math.PI) d += TWO_PI;
  return d;
}

function calcKritaAutoSpacing(val: number, coeff: number): number {
  return coeff * (val < 1.0 ? val : Math.sqrt(val));
}

function evaluateLinearCurve(curve: readonly CurvePoint[], x: number): number {
  const cx = clamp(x, 0, 1);
  if (cx <= curve[0][0]) return curve[0][1];
  const last = curve[curve.length - 1];
  if (cx >= last[0]) return last[1];
  for (let i = 1; i < curve.length; i++) {
    const [x1, y1] = curve[i];
    if (cx <= x1) {
      const [x0, y0] = curve[i - 1];
      const span = x1 - x0;
      if (span <= 0) return y1;
      const t = (cx - x0) / span;
      return y0 + (y1 - y0) * t;
    }
  }
  return last[1];
}

interface CubicSegmentCoeff {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
}

function solveDenseLinearSystem(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(A[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(A[row * n + col]);
      if (v > pivotAbs) {
        pivotAbs = v;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-12) return null;
    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = A[col * n + k];
        A[col * n + k] = A[pivotRow * n + k];
        A[pivotRow * n + k] = tmp;
      }
      const bt = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = bt;
    }
    const diag = A[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = A[row * n + col] / diag;
      if (factor === 0) continue;
      for (let k = col; k < n; k++) {
        A[row * n + k] -= factor * A[col * n + k];
      }
      b[row] -= factor * b[col];
    }
  }

  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) {
      sum -= A[row * n + k] * x[k];
    }
    x[row] = sum / A[row * n + row];
  }
  return x;
}

function buildCubicSplineCoeffs(points: readonly CurvePoint[]): { coeffs: CubicSegmentCoeff[]; clean: CurvePoint[] } | null {
  // Collapse exact duplicate-X knots while preserving sorted knots
  const clean: CurvePoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (clean.length === 0 || pt[0] > clean[clean.length - 1][0] + 1e-7) {
      clean.push(pt);
    } else {
      clean[clean.length - 1] = pt;
    }
  }
  if (clean.length < 3) return null;

  const intervals = clean.length - 1;
  const dim = intervals * 4;
  const A = new Float64Array(dim * dim);
  const b = new Float64Array(dim);
  let row = 0;

  for (let i = 0; i < intervals; i++) {
    const base = i * 4;
    const xL = clean[i][0];
    const yL = clean[i][1];
    A[row * dim + base + 0] = xL * xL * xL;
    A[row * dim + base + 1] = xL * xL;
    A[row * dim + base + 2] = xL;
    A[row * dim + base + 3] = 1;
    b[row++] = yL;

    const xR = clean[i + 1][0];
    const yR = clean[i + 1][1];
    A[row * dim + base + 0] = xR * xR * xR;
    A[row * dim + base + 1] = xR * xR;
    A[row * dim + base + 2] = xR;
    A[row * dim + base + 3] = 1;
    b[row++] = yR;
  }

  // Natural boundary conditions: s''(x_0) = 0, s''(x_{n-1}) = 0
  A[row * dim + 0] = 6 * clean[0][0];
  A[row * dim + 1] = 2;
  b[row++] = 0;

  A[row * dim + dim - 4] = 6 * clean[clean.length - 1][0];
  A[row * dim + dim - 3] = 2;
  b[row++] = 0;

  // Interior knot C1/C2 continuity or corner second-derivative zeroing (Krita KisCubicSpline)
  for (let i = 1; i < clean.length - 1; i++) {
    const px = clean[i][0];
    const px2 = px * px;
    const base = i * 4;
    const isCorner = clean[i][2] === true;
    if (isCorner) {
      A[row * dim + base - 4] = 6 * px;
      A[row * dim + base - 3] = 2;
      b[row++] = 0;
      A[row * dim + base + 0] = 6 * px;
      A[row * dim + base + 1] = 2;
      b[row++] = 0;
    } else {
      A[row * dim + base - 4] = 3 * px2;
      A[row * dim + base - 3] = 2 * px;
      A[row * dim + base - 2] = 1;
      A[row * dim + base + 0] = -3 * px2;
      A[row * dim + base + 1] = -2 * px;
      A[row * dim + base + 2] = -1;
      b[row++] = 0;

      A[row * dim + base - 4] = 6 * px;
      A[row * dim + base - 3] = 2;
      A[row * dim + base + 0] = -6 * px;
      A[row * dim + base + 1] = -2;
      b[row++] = 0;
    }
  }

  const sol = solveDenseLinearSystem(A, b, dim);
  if (!sol) return null;

  const out: CubicSegmentCoeff[] = new Array(intervals);
  for (let i = 0; i < intervals; i++) {
    const base = i * 4;
    out[i] = { a: sol[base], b: sol[base + 1], c: sol[base + 2], d: sol[base + 3] };
  }
  return { coeffs: out, clean };
}

const cubicSplineCache = new WeakMap<readonly CurvePoint[], { coeffs: CubicSegmentCoeff[]; clean: CurvePoint[] } | null>();

function getCubicSpline(curve: readonly CurvePoint[]): { coeffs: CubicSegmentCoeff[]; clean: CurvePoint[] } | null {
  if (cubicSplineCache.has(curve)) {
    return cubicSplineCache.get(curve) ?? null;
  }
  const solved = buildCubicSplineCoeffs(curve);
  cubicSplineCache.set(curve, solved);
  return solved;
}

export function evaluateCurve(
  curve: readonly CurvePoint[],
  x: number,
  mode: CurveInterpolation = 'linear',
): number {
  if (mode !== 'cubic' || curve.length < 3) {
    return evaluateLinearCurve(curve, x);
  }
  const solved = getCubicSpline(curve);
  if (!solved) {
    return evaluateLinearCurve(curve, x);
  }
  const { coeffs, clean } = solved;
  const cx = clamp(x, clean[0][0], clean[clean.length - 1][0]);
  const intervals = coeffs.length;
  let idx = 0;
  for (; idx < intervals - 1; idx++) {
    if (cx < clean[idx + 1][0]) break;
  }
  const c = coeffs[idx];
  const y = ((c.a * cx + c.b) * cx + c.c) * cx + c.d;
  return clamp(y, 0, 1);
}

interface SensorReading {
  readonly pressureActive: boolean;
  readonly pressure: number;
  readonly inactivePressure: number | null;
  readonly velocity: number;
  readonly hasTilt: boolean;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly tiltMagnitude: number;
  readonly tiltAngle: number;
  readonly hasTwist: boolean;
  readonly twist: number;
  readonly random: number;
  readonly randomStroke: number;
  readonly totalDistance: number;
  readonly distanceNormDefault: number;
  readonly dabSeqNo: number;
  readonly elapsedTimeMs: number;
}

function readSensor(
  sensor: DynamicsSensor,
  s: SensorReading,
  length?: number,
  periodic?: boolean,
): number | null {
  switch (sensor) {
    case 'pressure':
      return s.pressureActive ? s.pressure : s.inactivePressure;
    case 'velocity':
      return s.velocity;
    case 'tiltMagnitude':
      return s.hasTilt ? s.tiltMagnitude : null;
    case 'tiltAngle':
      return s.hasTilt ? s.tiltAngle : null;
    case 'tiltX':
      return s.hasTilt ? clamp(1 - Math.abs(s.tiltX) / 60, 0, 1) : null;
    case 'tiltY':
      return s.hasTilt ? clamp(1 - Math.abs(s.tiltY) / 60, 0, 1) : null;
    case 'twist':
      return s.hasTwist ? s.twist : null;
    case 'random':
      return s.random;
    case 'randomStroke':
      return s.randomStroke;
    case 'distance': {
      if (length !== undefined && length > 0) {
        const d = periodic ? (s.totalDistance % length) : Math.min(s.totalDistance, length);
        return clamp(d / length, 0, 1);
      }
      return s.distanceNormDefault;
    }
    case 'fade': {
      const len = length && length > 0 ? length : 100;
      const n = periodic ? (s.dabSeqNo % len) : Math.min(s.dabSeqNo, len);
      return clamp(n / len, 0, 1);
    }
    case 'time': {
      const len = length && length > 0 ? length : 1000;
      const t = periodic ? (s.elapsedTimeMs % len) : Math.min(s.elapsedTimeMs, len);
      return clamp(t / len, 0, 1);
    }
  }
}

function combineValues(values: readonly number[], combine: MultiplicativeDynamicsChannel['combine']): number {
  const n = values.length;
  if (n === 1) return values[0];
  switch (combine) {
    case 'add': {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += values[i];
      return sum;
    }
    case 'max': {
      let m = -Infinity;
      for (let i = 0; i < n; i++) if (values[i] > m) m = values[i];
      return m;
    }
    case 'min': {
      let m = Infinity;
      for (let i = 0; i < n; i++) if (values[i] < m) m = values[i];
      return m;
    }
    case 'difference': {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < n; i++) {
        if (values[i] < lo) lo = values[i];
        if (values[i] > hi) hi = values[i];
      }
      return hi - lo;
    }
    case 'average': {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += values[i];
      return sum / n;
    }
    case 'multiply':
    default: {
      let prod = 1;
      for (let i = 0; i < n; i++) prod *= values[i];
      return prod;
    }
  }
}

function evalMultiplicative(
  channel: MultiplicativeDynamicsChannel | undefined,
  sensors: SensorReading,
  curveMode: CurveInterpolation,
  strengthMode: 'blend' | 'scale',
  minVal = 0,
  maxVal = 1,
): number {
  if (!channel) return 1.0;
  if (channel.strength === 0) return strengthMode === 'scale' ? clamp(0, minVal, maxVal) : 1.0;

  const scalingVals: number[] = [];
  let additiveAcc = 0;
  let hasAdditive = false;

  for (let i = 0; i < channel.bindings.length; i++) {
    const b = channel.bindings[i];
    const raw = readSensor(b.sensor, sensors, b.length, b.periodic);
    if (raw === null) continue;
    const val = evaluateCurve(b.curve, raw, curveMode);
    if (b.additiveMode) {
      additiveAcc += -1 + 2 * val;
      hasAdditive = true;
    } else {
      scalingVals.push(val * (b.outputScale ?? 1));
    }
  }

  if (scalingVals.length === 0 && !hasAdditive) return 1.0;
  const combinedScaling = scalingVals.length > 0 ? combineValues(scalingVals, channel.combine) : 1.0;
  const additiveScaling = hasAdditive ? 0.5 * (1 + additiveAcc) : 1.0;
  if (strengthMode === 'scale') {
    return clamp(channel.strength * combinedScaling * additiveScaling, minVal, maxVal);
  }
  const combined = combinedScaling * additiveScaling;
  return 1 + (combined - 1) * channel.strength;
}

function evalAdditive(
  channel: AdditiveDynamicsChannel | undefined,
  sensors: SensorReading,
  curveMode: CurveInterpolation,
): number {
  if (!channel || channel.strength === 0) return 0;
  const vals: number[] = [];
  for (let i = 0; i < channel.bindings.length; i++) {
    const b = channel.bindings[i];
    const raw = readSensor(b.sensor, sensors, b.length, b.periodic);
    if (raw === null) continue;
    vals.push(evaluateCurve(b.curve, raw, curveMode));
  }
  if (vals.length === 0) return 0;
  const combined = combineValues(vals, channel.combine);
  return combined * channel.strength;
}

/**
 * Deterministic, allocation-free dab stream generator for a single `dab` stroke.
 *
 * Guarantees identical dab output in live preview and queued raster commit
 * regardless of how pointer events are batched, including when an indeterminate
 * pointer starts at `0.5` pressure and later reports real pressure values.
 */
type ReplayEvent =
  | { readonly kind: 'sample'; readonly sample: DabInputSample }
  | { readonly kind: 'tick'; readonly timeStamp: number };

export class StrokeInterpolator {
  readonly preset: RasterBrushPresetBodyV1;
  readonly baseSize: number;
  readonly baseOpacity: number;
  readonly baseFlow: number;
  readonly seed: number;
  readonly #pressureEnabled: boolean;
  readonly #curveMode: CurveInterpolation;
  readonly #maxDabSize: number;
  readonly #strengthMode: 'blend' | 'scale';
  readonly #velocityNorm: number;
  readonly #useKritaSpeedSmoother: boolean;
  readonly #viewScale: number;
  readonly #viewAngle: number;
  readonly #maskingInterp: StrokeInterpolator | null;

  #buffer: Float32Array;
  #count = 0;
  #events: ReplayEvent[] = [];
  #hasSampleEvent = false;
  #pressureActive = false;

  // Incremental simulation state (reset on deterministic replay)
  #rng!: () => number;
  #strokeRandom = 0;
  #hasPrev = false;
  #prevX = 0;
  #prevY = 0;
  #prevPressure = 0.5;
  #prevTiltX: number | undefined;
  #prevTiltY: number | undefined;
  #prevTwist: number | undefined;
  #firstTime = 0;
  #prevTime = 0;
  #lastAirbrushTime = 0;
  #finished = false;
  #distToNextDab = 0;
  #totalDistance = 0;
  #emaSpeed = 0;
  #lastHeading = 0;
  #hasLockedHeading = false;
  #lockedHeading = 0;
  #hasLastFanHeading = false;
  #lastFanHeading = 0;
  #kritaSpeedDistances: { dist: number }[] = [];
  #kritaDtHistory: number[] = [];
  #kritaLastSpeed = 0;
  #kritaPendingZeroDtDist = 0;

  constructor(preset: RasterBrushPresetBodyV1, options: InterpolatorOptions = {}) {
    this.preset = preset;
    this.baseSize = clamp(
      options.size ?? preset.size.default,
      preset.size.min,
      preset.size.max,
    );
    this.baseOpacity = clamp(options.opacity ?? preset.paint.opacity, 0.01, 1);
    this.baseFlow = clamp(options.flow ?? preset.paint.flow, 0.01, 1);
    this.seed = (options.seed ?? 1) >>> 0;
    this.#pressureEnabled = options.pressureEnabled ?? true;
    this.#curveMode = preset.curveInterpolation ?? 'linear';
    const engineMaxDabSize = preset.paint.op === 'blur' || preset.dynamics?.size?.bindings.some((binding) => binding.outputScale !== undefined)
      ? MAX_RASTER_BRUSH_SIZE_LOGICAL
      : Infinity;
    this.#maxDabSize = Math.min(engineMaxDabSize, options.maxDabSize ?? Infinity);
    this.#strengthMode = preset.strengthMode ?? 'blend';
    this.#velocityNorm = preset.velocityNormPxPerMs ?? VELOCITY_NORM_PX_PER_MS;
    this.#useKritaSpeedSmoother = preset.velocityNormPxPerMs !== undefined;
    this.#viewScale = options.viewScale !== undefined && Number.isFinite(options.viewScale) && options.viewScale > 0
      ? options.viewScale
      : 1;
    this.#viewAngle = Number.isFinite(options.viewAngle) ? options.viewAngle ?? 0 : 0;
    this.#buffer = new Float32Array(INITIAL_DAB_CAPACITY * DAB_STRIDE);
    if (preset.maskingBrush) {
      const mCfg = preset.maskingBrush;
      const mSize = mCfg.useMasterSize
        ? clamp(this.baseSize * mCfg.masterSizeCoeff, mCfg.preset.size.min, mCfg.preset.size.max)
        : mCfg.preset.size.default;
      this.#maskingInterp = new StrokeInterpolator(mCfg.preset as RasterBrushPresetBodyV1, {
        size: mSize,
        opacity: mCfg.preset.paint.opacity,
        flow: mCfg.preset.paint.flow,
        seed: (this.seed ^ 0x9e3779b9) >>> 0,
        pressureEnabled: this.#pressureEnabled,
        viewScale: this.#viewScale,
        viewAngle: this.#viewAngle,
      });
    } else {
      this.#maskingInterp = null;
    }
    this.#resetSimulation();
  }

  get count(): number {
    return this.#count;
  }

  get pressureActive(): boolean {
    return this.#pressureActive;
  }

  get maskingCount(): number {
    return this.#maskingInterp ? this.#maskingInterp.count : 0;
  }

  /** Returns the packed `Float32Array` view `[0 .. count * DAB_STRIDE)`. */
  dabs(): Float32Array {
    return this.#buffer.subarray(0, this.#count * DAB_STRIDE);
  }

  /** Returns an immutable copy of all dabs emitted so far (safe for queued commit). */
  snapshot(): Float32Array {
    return new Float32Array(this.#buffer.subarray(0, this.#count * DAB_STRIDE));
  }

  /** Returns secondary masking brush dabs if `preset.maskingBrush` is active. */
  maskingDabs(): Float32Array | undefined {
    return this.#maskingInterp ? this.#maskingInterp.dabs() : undefined;
  }

  /** Returns an immutable copy of secondary masking brush dabs for queued commit. */
  maskingSnapshot(): Float32Array | undefined {
    return this.#maskingInterp ? this.#maskingInterp.snapshot() : undefined;
  }

  push(sample: DabInputSample): DabPushResult {
    const startIndex = this.#count;
    const hadSampleBefore = this.#hasSampleEvent;
    this.#events.push({ kind: 'sample', sample });
    this.#hasSampleEvent = true;
    const maskRes = this.#maskingInterp ? this.#maskingInterp.push(sample) : undefined;

    // Causal pressure availability rule:
    // 1. On first sample: active immediately for `pointerType === 'pen'` (when enabled)
    //    or any finite pressure !== 0.5.
    // 2. On later samples: if previously inactive and a finite pressure !== 0.5 arrives,
    //    flip pressureActive = true and deterministically replay from sample 0 with
    //    the identical strokeSeed so preview and commit always match.
    if (this.#pressureEnabled && sample.pressure !== undefined && Number.isFinite(sample.pressure)) {
      if (!hadSampleBefore) {
        if (sample.pointerType === 'pen' || sample.pressure !== 0.5) {
          this.#pressureActive = true;
        }
      } else if (!this.#pressureActive && sample.pressure !== 0.5) {
        this.#pressureActive = true;
        this.#replayAll();
        return { fromIndex: 0, toIndex: this.#count, rebuilt: true };
      }
    }

    this.#consumeSample(sample);
    return { fromIndex: maskRes?.rebuilt ? 0 : startIndex, toIndex: this.#count, rebuilt: Boolean(maskRes?.rebuilt) };
  }

  pushBatch(samples: readonly DabInputSample[]): DabPushResult {
    const startIndex = this.#count;
    let rebuilt = false;
    for (let i = 0; i < samples.length; i++) {
      const res = this.push(samples[i]);
      if (res.rebuilt) rebuilt = true;
    }
    return {
      fromIndex: rebuilt ? 0 : startIndex,
      toIndex: this.#count,
      rebuilt,
    };
  }

  tick(timeStamp: number): DabPushResult {
    const startIndex = this.#count;
    const maskRes = this.#maskingInterp ? this.#maskingInterp.tick(timeStamp) : undefined;
    if (!this.preset.stroke.airbrush || this.#finished || !this.#hasPrev || !Number.isFinite(timeStamp)) {
      return {
        fromIndex: maskRes?.rebuilt ? 0 : startIndex,
        toIndex: this.#count,
        rebuilt: Boolean(maskRes?.rebuilt),
      };
    }
    this.#events.push({ kind: 'tick', timeStamp });
    this.#consumeTick(timeStamp);
    return {
      fromIndex: maskRes?.rebuilt ? 0 : startIndex,
      toIndex: this.#count,
      rebuilt: Boolean(maskRes?.rebuilt),
    };
  }

  finish(timeStamp?: number): DabPushResult {
    const startIndex = this.#count;
    let rebuilt = false;
    if (!this.#finished && timeStamp !== undefined && Number.isFinite(timeStamp)) {
      const res = this.tick(timeStamp);
      rebuilt = res.rebuilt;
    }
    this.#finished = true;
    const maskRes = this.#maskingInterp ? this.#maskingInterp.finish(timeStamp) : undefined;
    if (maskRes?.rebuilt) rebuilt = true;
    return {
      fromIndex: rebuilt ? 0 : startIndex,
      toIndex: this.#count,
      rebuilt,
    };
  }

  #resetSimulation(): void {
    this.#count = 0;
    this.#rng = createMulberry32(this.seed);
    this.#strokeRandom = this.#useKritaSpeedSmoother || this.#hasAnyStrokeRandom() ? createMulberry32((this.seed ^ 0x9e3779b9) >>> 0)() : 0;
    this.#hasPrev = false;
    this.#prevX = 0;
    this.#prevY = 0;
    this.#prevPressure = 0.5;
    this.#prevTiltX = undefined;
    this.#prevTiltY = undefined;
    this.#prevTwist = undefined;
    this.#firstTime = 0;
    this.#prevTime = 0;
    this.#lastAirbrushTime = 0;
    this.#distToNextDab = 0;
    this.#totalDistance = 0;
    this.#emaSpeed = 0;
    this.#lastHeading = 0;
    this.#hasLockedHeading = false;
    this.#lockedHeading = 0;
    this.#hasLastFanHeading = false;
    this.#lastFanHeading = 0;
    this.#kritaSpeedDistances = [{ dist: 0 }];
    this.#kritaDtHistory = [];
    this.#kritaLastSpeed = 0;
    this.#kritaPendingZeroDtDist = 0;
  }

  #hasAnyStrokeRandom(): boolean {
    const dyn = this.preset.dynamics;
    if (!dyn) return false;
    for (const ch of Object.values(dyn)) {
      if (!ch) continue;
      for (const b of ch.bindings) {
        if (b.sensor === 'randomStroke') return true;
      }
    }
    return false;
  }

  #pushKritaSpeed(viewDist: number, dtMs: number): number {
    if (dtMs <= 0) {
      this.#kritaPendingZeroDtDist += viewDist;
      return this.#kritaLastSpeed;
    }
    const groupDist = viewDist + this.#kritaPendingZeroDtDist;
    this.#kritaPendingZeroDtDist = 0;
    if (groupDist <= 1e-6) return this.#kritaLastSpeed;

    this.#kritaDtHistory.push(dtMs);
    if (this.#kritaDtHistory.length > 200) this.#kritaDtHistory.shift();
    // Filtered mean (80% trimmed mean around central values matching KisFilteredRollingMean(200, 0.8))
    const sorted = [...this.#kritaDtHistory].sort((a, b) => a - b);
    const keep = Math.max(1, Math.round(sorted.length * 0.8));
    const startIdx = Math.floor((sorted.length - keep) / 2);
    let dtSum = 0;
    for (let i = 0; i < keep; i++) dtSum += sorted[startIdx + i];
    const avgDt = dtSum / keep;

    this.#kritaSpeedDistances.push({ dist: groupDist });
    if (this.#kritaSpeedDistances.length > KRITA_SPEED_MAX_HISTORY) {
      this.#kritaSpeedDistances.shift();
    }
    let totalDist = 0;
    let totalTime = 0;
    let items = 0;
    for (let i = this.#kritaSpeedDistances.length - 1; i >= 0; i--) {
      items++;
      totalDist += this.#kritaSpeedDistances[i].dist;
      totalTime += avgDt;
      if (items > KRITA_SPEED_SMOOTH_SAMPLES && totalDist > KRITA_SPEED_MIN_DISTANCE) {
        break;
      }
    }
    if (totalTime > 0 && totalDist > KRITA_SPEED_MIN_DISTANCE) {
      this.#kritaLastSpeed = totalDist / totalTime;
    }
    return this.#kritaLastSpeed;
  }

  #replayAll(): void {
    this.#resetSimulation();
    for (let i = 0; i < this.#events.length; i++) {
      const ev = this.#events[i];
      if (ev.kind === 'sample') {
        this.#consumeSample(ev.sample);
      } else {
        this.#consumeTick(ev.timeStamp);
      }
    }
  }

  #consumeTick(timeStamp: number): void {
    const air = this.preset.stroke.airbrush;
    if (!air || !this.#hasPrev) return;
    const sensors = this.#buildSensors(
      this.#prevPressure,
      this.#emaSpeed,
      this.#prevTiltX,
      this.#prevTiltY,
      this.#prevTwist,
      0.5,
      Math.max(0, timeStamp - this.#firstTime),
    );
    const rateMult = this.preset.dynamics?.rate
      ? evalMultiplicative(this.preset.dynamics.rate, sensors, this.#curveMode, this.#strengthMode, 0.05, 5)
      : 1;
    const intervalMs = Math.max(4, (1000 / Math.max(0.1, air.rateHz)) / Math.max(0.05, rateMult));
    const maxStep = 128;
    if (timeStamp - this.#lastAirbrushTime > maxStep * intervalMs) {
      this.#lastAirbrushTime = timeStamp - maxStep * intervalMs;
    }
    let emitted = 0;
    while (emitted < maxStep && (timeStamp - this.#lastAirbrushTime) >= intervalMs - 1e-6) {
      this.#lastAirbrushTime += intervalMs;
      this.#emitDab(
        this.#prevX,
        this.#prevY,
        this.#prevPressure,
        this.#prevTiltX,
        this.#prevTiltY,
        this.#prevTwist,
        this.#emaSpeed,
        this.#lastHeading,
        Math.max(0, this.#lastAirbrushTime - this.#firstTime),
      );
      emitted++;
    }
  }

  #ensureCapacity(neededDabs: number): void {
    const neededFloats = neededDabs * DAB_STRIDE;
    if (neededFloats <= this.#buffer.length) return;
    let nextLen = this.#buffer.length;
    while (nextLen < neededFloats) nextLen *= 2;
    const grown = new Float32Array(nextLen);
    grown.set(this.#buffer.subarray(0, this.#count * DAB_STRIDE));
    this.#buffer = grown;
  }

  #consumeSample(raw: DabInputSample): void {
    const pressure = raw.pressure !== undefined && Number.isFinite(raw.pressure)
      ? clamp(raw.pressure, 0, 1)
      : this.#prevPressure;
    const time = raw.timeStamp !== undefined && Number.isFinite(raw.timeStamp)
      ? raw.timeStamp
      : this.#hasPrev ? this.#prevTime + 16 : 0;

    if (!this.#hasPrev) {
      this.#hasPrev = true;
      this.#prevX = raw.x;
      this.#prevY = raw.y;
      this.#prevPressure = pressure;
      this.#prevTiltX = raw.tiltX;
      this.#prevTiltY = raw.tiltY;
      this.#prevTwist = raw.twist;
      this.#firstTime = time;
      this.#prevTime = time;
      this.#lastAirbrushTime = time;
      this.#distToNextDab = this.#emitDab(raw.x, raw.y, pressure, raw.tiltX, raw.tiltY, raw.twist, 0, 0, 0);
      return;
    }

    // Optional EMA position stabilizer
    let targetX = raw.x;
    let targetY = raw.y;
    if (this.preset.stroke.stabilizer === 'ema') {
      const strength = clamp(this.preset.stroke.stabilizerStrength ?? DEFAULT_STABILIZER_STRENGTH, 0, MAX_STABILIZER_PERCENT / 100);
      targetX = stabilizeCoordinate(this.#prevX, raw.x, strength);
      targetY = stabilizeCoordinate(this.#prevY, raw.y, strength);
    }

    const dx = targetX - this.#prevX;
    const dy = targetY - this.#prevY;
    const dist = Math.hypot(dx, dy);
    const rawDt = Math.max(0, time - this.#prevTime);

    let startSpeed: number;
    let endSpeed: number;
    if (this.#useKritaSpeedSmoother) {
      startSpeed = this.#kritaLastSpeed;
      endSpeed = this.#pushKritaSpeed(dist * this.#viewScale, rawDt);
      this.#emaSpeed = endSpeed;
    } else {
      const dt = Math.max(1, rawDt);
      const instSpeed = dist / dt;
      const emaAlpha = 1 - Math.exp(-dt / VELOCITY_EMA_TAU_MS);
      startSpeed = this.#emaSpeed;
      endSpeed = startSpeed + emaAlpha * (instSpeed - startSpeed);
      this.#emaSpeed = endSpeed;
    }

    if (dist > 1e-6) {
      this.#lastHeading = Math.atan2(dy, dx);
      if (!this.#hasLockedHeading) {
        this.#hasLockedHeading = true;
        this.#lockedHeading = this.#lastHeading;
      }
    }

    const drawingCfg = this.preset.stroke.drawingAngle;
    const effectiveHeading = (drawingCfg?.locked && this.#hasLockedHeading)
      ? this.#lockedHeading
      : this.#lastHeading;
    const fanEnabled = Boolean(drawingCfg?.fanCorners && !drawingCfg?.locked && this.preset.stroke.rotationMode === 'follow');
    const fanStepRad = Math.max(1, drawingCfg?.fanCornersStepDeg ?? 30) * DEG_TO_RAD;

    const x0 = this.#prevX;
    const y0 = this.#prevY;
    const p0 = this.#prevPressure;
    const tx0 = this.#prevTiltX;
    const ty0 = this.#prevTiltY;
    const tw0 = this.#prevTwist;
    const t0Elapsed = this.#prevTime - this.#firstTime;
    const t1Elapsed = time - this.#firstTime;

    let walked = 0;
    let nextOffset = this.#distToNextDab;
    if (nextOffset < 0) nextOffset = 0;

    if (!this.preset.stroke.airbrush?.ignoreSpacing) {
      while (dist > 1e-6 && nextOffset <= dist) {
        const t = nextOffset / dist;
        const ix = x0 + dx * t;
        const iy = y0 + dy * t;
        const ip = p0 + (pressure - p0) * t;
        const ispeed = startSpeed + (endSpeed - startSpeed) * t;
        const ielapsed = t0Elapsed + (t1Elapsed - t0Elapsed) * t;
        const itx = tx0 !== undefined && raw.tiltX !== undefined ? tx0 + (raw.tiltX - tx0) * t : raw.tiltX ?? tx0;
        const ity = ty0 !== undefined && raw.tiltY !== undefined ? ty0 + (raw.tiltY - ty0) * t : raw.tiltY ?? ty0;
        let itw = raw.twist ?? tw0;
        if (tw0 !== undefined && raw.twist !== undefined) {
          const delta = raw.twist - tw0;
          const turn = this.preset.stroke.penTwistRotation ? ((delta + 180) % 360 + 360) % 360 - 180 : delta;
          itw = tw0 + turn * t;
        }

        if (fanEnabled) {
          if (this.#hasLastFanHeading) {
            let curFan = this.#lastFanHeading;
            const totalAngleDiff = shortestAngleDiff(curFan, effectiveHeading);
            if (Math.abs(totalAngleDiff) > fanStepRad) {
              const dir = totalAngleDiff > 0 ? 1 : -1;
              const steps = Math.floor((Math.abs(totalAngleDiff) - 1e-6) / fanStepRad);
              for (let f = 1; f <= steps; f++) {
                curFan += dir * fanStepRad;
                this.#emitDab(ix, iy, ip, itx, ity, itw, ispeed, curFan, ielapsed);
              }
            }
          }
          this.#hasLastFanHeading = true;
          this.#lastFanHeading = effectiveHeading;
        }

        this.#totalDistance += nextOffset - walked;
        walked = nextOffset;
        const step = this.#emitDab(ix, iy, ip, itx, ity, itw, ispeed, effectiveHeading, ielapsed);
        nextOffset += step;
      }
    }

    if (dist > 1e-6) {
      this.#totalDistance += dist - walked;
      this.#distToNextDab = Math.max(0, nextOffset - dist);
    }

    this.#prevX = targetX;
    this.#prevY = targetY;
    this.#prevPressure = pressure;
    this.#prevTiltX = raw.tiltX;
    this.#prevTiltY = raw.tiltY;
    this.#prevTwist = raw.twist;
    this.#prevTime = time;
  }

  #buildSensors(
    pressure: number,
    speedPxPerMs: number,
    tiltX: number | undefined,
    tiltY: number | undefined,
    twist: number | undefined,
    randomSensor: number,
    elapsedTimeMs: number,
  ): SensorReading {
    const hasTilt = tiltX !== undefined || tiltY !== undefined;
    const tx = tiltX ?? 0;
    const ty = tiltY ?? 0;
    const tiltMagnitude = hasTilt ? clamp(Math.hypot(tx, ty) / 90, 0, 1) : 0;
    const tiltAngle = hasTilt
      ? ((Math.atan2(ty, tx) + TWO_PI) % TWO_PI) / TWO_PI
      : 0;
    const hasTwist = twist !== undefined && Number.isFinite(twist);
    const twistNorm = hasTwist ? (((twist! % 360) + 360) % 360) / 360 : 0;
    const velocity = clamp(speedPxPerMs / this.#velocityNorm, 0, 1);
    const distanceNormDefault = clamp(this.#totalDistance / Math.max(1, this.baseSize * 10), 0, 1);

    return {
      pressureActive: this.#pressureActive,
      pressure: clamp(pressure, 0, 1),
      inactivePressure: this.#useKritaSpeedSmoother ? 1.0 : null,
      velocity,
      hasTilt,
      tiltX: tx,
      tiltY: ty,
      tiltMagnitude,
      tiltAngle,
      hasTwist,
      twist: twistNorm,
      random: randomSensor,
      randomStroke: this.#strokeRandom,
      totalDistance: this.#totalDistance,
      distanceNormDefault,
      dabSeqNo: this.#count,
      elapsedTimeMs,
    };
  }

  #emitDab(
    x: number,
    y: number,
    pressure: number,
    tiltX: number | undefined,
    tiltY: number | undefined,
    twist: number | undefined,
    speedPxPerMs: number,
    headingRad: number,
    elapsedTimeMs: number,
  ): number {
    // Fixed Mulberry32 channel draw order per dab:
    // 1. scatterX, 2. scatterY, 3. rotation, 4. pipeFrame, 5. randomSensor
    const rScatterX = this.#rng();
    const rScatterY = this.#rng();
    const rRotation = this.#rng();
    const rPipeFrame = this.#rng();
    const rRandomSensor = this.#rng();

    const sensors = this.#buildSensors(pressure, speedPxPerMs, tiltX, tiltY, twist, rRandomSensor, elapsedTimeMs);
    const dyn = this.preset.dynamics;
    const curveMode = this.#curveMode;
    const strengthMode = this.#strengthMode;

    const baseAspect = this.preset.tip.kind === 'pipe' ? (this.preset.tip.aspect ?? 1) : this.preset.tip.aspect;
    const ratioMult = dyn?.ratio ? evalMultiplicative(dyn.ratio, sensors, curveMode, strengthMode, 0.05, 1) : 1;
    const effectiveAspect = clamp(baseAspect * ratioMult, 0.05, 1);

    const sizeMult = evalMultiplicative(dyn?.size, sensors, curveMode, strengthMode, 0, 8);
    const rawSize = Math.min(this.baseSize * sizeMult, this.#maxDabSize);
    if (this.#useKritaSpeedSmoother && (rawSize < 0.01 || rawSize * effectiveAspect < 0.01)) {
      return Math.max(KRITA_MIN_DAB_SPACING_PX, this.preset.stroke.minSpacingPx ?? 0);
    }
    const dabSize = this.#useKritaSpeedSmoother ? rawSize : Math.max(0.5, rawSize);

    const flowMult = evalMultiplicative(dyn?.flow, sensors, curveMode, strengthMode, 0, 1);
    const dabFlow = clamp(this.baseFlow * flowMult, 0, 1);

    // In `wash` mode: if `dynamics.opacity` is present, evaluate per-dab ceiling for ALPHA_DARKEN;
    // otherwise keep constant `baseOpacity` for the fast flat-opacity path.
    const dabOpacity = (this.preset.paint.mode === 'wash' && !dyn?.opacity)
      ? this.baseOpacity
      : clamp(this.baseOpacity * evalMultiplicative(dyn?.opacity, sensors, curveMode, strengthMode, 0, 1), 0, 1);

    const dabSoftness = dyn?.softness
      ? evalMultiplicative(dyn.softness, sensors, curveMode, strengthMode, 0.1, 1)
      : 0;

    let sharpThreshold = -1;
    if (dyn?.sharpness) {
      sharpThreshold = evalMultiplicative(dyn.sharpness, sensors, curveMode, strengthMode, 0, 1);
    } else if (this.preset.sharpness) {
      sharpThreshold = this.preset.sharpness.threshold ?? 1;
    }

    // Mirror option (KisMirrorOption): gates tip mirrorX/mirrorY when dynamics.mirror is present
    const mirrorActive = (this.preset.tip.mirrorX || this.preset.tip.mirrorY)
      && (!dyn?.mirror || evalMultiplicative(dyn.mirror, sensors, curveMode, strengthMode, 0, 1) >= 0.5);
    const mirrorFlags = mirrorActive
      ? ((this.preset.tip.mirrorX ? 1 : 0) | (this.preset.tip.mirrorY ? 2 : 0))
      : 0;

    // Scatter offset (circular disk in legacy v1, independent/directional X/Y when scatterAxisX/Y is specified)
    const scatterDyn = evalAdditive(dyn?.scatter, sensors, curveMode);
    const scatterScale = (
      this.#strengthMode === 'scale' && this.preset.stroke.scatterRadius > 0 && dyn?.scatter
        ? this.preset.stroke.scatterRadius * scatterDyn
        : this.preset.stroke.scatterRadius + scatterDyn
    ) * dabSize;
    let dx = 0;
    let dy = 0;
    if (scatterScale > 0) {
      const hasAxisSpec = this.preset.stroke.scatterAxisX !== undefined || this.preset.stroke.scatterAxisY !== undefined;
      if (!hasAxisSpec) {
        const theta = rScatterX * TWO_PI;
        const rad = Math.sqrt(rScatterY) * scatterScale;
        dx = Math.cos(theta) * rad;
        dy = Math.sin(theta) * rad;
      } else {
        const ax = this.preset.stroke.scatterAxisX ?? true;
        const ay = this.preset.stroke.scatterAxisY ?? true;
        if (ax && ay) {
          dx = (rScatterX * 2 - 1) * scatterScale;
          dy = (rScatterY * 2 - 1) * scatterScale;
        } else if (ax) {
          const j = (rScatterX * 2 - 1) * scatterScale;
          dx = Math.cos(headingRad) * j;
          dy = Math.sin(headingRad) * j;
        } else if (ay) {
          const j = (rScatterX * 2 - 1) * scatterScale;
          dx = -Math.sin(headingRad) * j;
          dy = Math.cos(headingRad) * j;
        }
      }
    }

    // Rotation angle
    let angleRad = this.preset.tip.angleDeg * DEG_TO_RAD;
    const drawingOffsetRad = (this.preset.stroke.drawingAngle?.offsetDeg ?? 0) * DEG_TO_RAD;
    if (this.preset.stroke.rotationMode === 'follow') {
      angleRad += headingRad + drawingOffsetRad;
    } else if (this.preset.stroke.rotationMode === 'random') {
      angleRad += rRotation * TWO_PI;
    }
    if (this.preset.stroke.rotationJitterDeg > 0 && this.preset.stroke.rotationMode !== 'random') {
      angleRad += (rRotation * 2 - 1) * this.preset.stroke.rotationJitterDeg * DEG_TO_RAD;
    }
    if (dyn?.rotation) {
      const rotCombined = evalMultiplicative(
        { ...dyn.rotation, strength: 1 },
        sensors,
        curveMode,
        'scale',
        0,
        1,
      );
      // Krita KisCurveOption::rotationLikeValue maps scaling output [0..1] via -1 + 2*val with sign inversion
      angleRad += dyn.rotation.strength * (1 - 2 * rotCombined) * Math.PI;
    }
    const angleDyn = evalAdditive(dyn?.angle, sensors, curveMode);
    angleRad += angleDyn * Math.PI;
    if (this.preset.stroke.penTiltRotation && sensors.tiltMagnitude > 0) {
      angleRad += sensors.tiltAngle * TWO_PI - this.#viewAngle * DEG_TO_RAD;
    }
    if (this.preset.stroke.penTwistRotation) angleRad += sensors.twist * TWO_PI;

    // Sharpness alignOutline blends center toward nearest integer pixel
    let finalX = x + dx;
    let finalY = y + dy;
    if (this.preset.sharpness?.alignOutline && sharpThreshold > 0) {
      finalX = sharpThreshold * Math.round(finalX) + (1 - sharpThreshold) * finalX;
      finalY = sharpThreshold * Math.round(finalY) + (1 - sharpThreshold) * finalY;
    }

    // 1D / Multi-dim Pipe frame index
    let pipeFrame = 0;
    if (this.preset.tip.kind === 'pipe') {
      const pipeTip = this.preset.tip;
      const n = pipeTip.frameCount;
      const useKritaPipeVelocity = this.#useKritaSpeedSmoother || Boolean(pipeTip.axes && pipeTip.axes.length > 0);
      const evalAxisIndex = (sel: PipeSelector, rank: number): number => {
        if (rank <= 1) return 0;
        switch (sel) {
          case 'constant':
            return 0;
          case 'incremental':
            return this.#count % rank;
          case 'random':
            return Math.min(rank - 1, Math.floor(rPipeFrame * rank));
          case 'pressure':
            return Math.min(rank - 1, Math.floor((sensors.pressureActive ? sensors.pressure : 1) * rank));
          case 'velocity': {
            const vNorm = useKritaPipeVelocity
              ? clamp(Math.log(speedPxPerMs + 1) / 3, 0, 1)
              : sensors.velocity;
            return Math.min(rank - 1, Math.floor(vNorm * rank));
          }
          case 'angular': {
            const normAngle = (((angleRad % TWO_PI) + TWO_PI) % TWO_PI) / TWO_PI;
            return Math.min(rank - 1, Math.floor(normAngle * rank));
          }
          case 'tiltX':
            return Math.min(rank - 1, Math.floor(clamp((sensors.tiltX + 60) / 120, 0, 1) * rank));
          case 'tiltY':
            return Math.min(rank - 1, Math.floor(clamp((sensors.tiltY + 60) / 120, 0, 1) * rank));
        }
      };

      const axes = this.preset.tip.axes;
      if (axes && axes.length > 0) {
        let idxSum = 0;
        let stride = 1;
        for (let a = axes.length - 1; a >= 0; a--) {
          const ax = axes[a];
          const axIdx = evalAxisIndex(ax.select, ax.rank);
          idxSum += axIdx * stride;
          stride *= ax.rank;
        }
        pipeFrame = idxSum % n;
      } else {
        pipeFrame = evalAxisIndex(this.preset.tip.select, n);
      }
    }

    const hardness = this.preset.tip.kind === 'procedural' ? this.preset.tip.hardness : 1;

    const texStrength = this.preset.texture
      ? (dyn?.textureStrength ? evalMultiplicative(dyn.textureStrength, sensors, curveMode, strengthMode, 0, 1) : 1)
      : 0;

    let hueDelta = 0;
    if (dyn?.hue) {
      const hVal = evalMultiplicative({ ...dyn.hue, strength: 1 }, sensors, curveMode, 'scale', 0, 1);
      hueDelta = dyn.hue.strength * (1 - 2 * hVal);
      if (hueDelta < -1 || hueDelta > 1) {
        hueDelta = (((hueDelta + 1) % 2) + 2) % 2 - 1;
      }
    }
    const evalSignedHsv = (ch: typeof dyn extends undefined ? never : NonNullable<typeof dyn>['saturation']): number => {
      if (!ch) return 0;
      const v = evalMultiplicative({ ...ch, strength: 1 }, sensors, curveMode, 'scale', 0, 1);
      return clamp(((v * ch.strength) + (0.5 - ch.strength * 0.5)) * 2 - 1, -1, 1);
    };
    const satDelta = evalSignedHsv(dyn?.saturation);
    const valDelta = evalSignedHsv(dyn?.value);
    const darkenVal = dyn?.darken
      ? clamp(evalMultiplicative(dyn.darken, sensors, curveMode, strengthMode, 0, 1), 0, 1)
      : 0;

    this.#ensureCapacity(this.#count + 1);
    const o = this.#count * DAB_STRIDE;
    this.#buffer[o + DAB_X] = finalX;
    this.#buffer[o + DAB_Y] = finalY;
    this.#buffer[o + DAB_SIZE] = dabSize;
    this.#buffer[o + DAB_OPACITY] = dabOpacity;
    this.#buffer[o + DAB_FLOW] = dabFlow;
    this.#buffer[o + DAB_ANGLE] = angleRad;
    this.#buffer[o + DAB_PIPE_FRAME] = pipeFrame;
    this.#buffer[o + DAB_HARDNESS] = hardness;
    this.#buffer[o + DAB_ASPECT] = dyn?.ratio ? effectiveAspect : 0;
    this.#buffer[o + DAB_SOFTNESS] = dabSoftness;
    this.#buffer[o + DAB_SHARPNESS] = sharpThreshold >= 0 ? 1 + sharpThreshold : 0;
    this.#buffer[o + DAB_MIRROR_FLAGS] = mirrorFlags;
    this.#buffer[o + DAB_TEX_STRENGTH] = texStrength;
    this.#buffer[o + DAB_HUE_DELTA] = hueDelta;
    this.#buffer[o + DAB_SAT_DELTA] = satDelta;
    this.#buffer[o + DAB_VAL_DELTA] = valDelta;
    this.#buffer[o + DAB_DARKEN] = darkenVal;
    this.#buffer[o + DAB_NOISE_SEED] = Math.floor(rRandomSensor * 16777215);
    this.#buffer[o + DAB_BLUR_COLOR_FACTOR] = dyn?.blurColor
      ? evalMultiplicative(dyn.blurColor, sensors, curveMode, strengthMode)
      : 1;
    this.#count += 1;

    const spacingMult = evalMultiplicative(dyn?.spacing, sensors, curveMode, strengthMode, 0.01, 10);
    const engineMinSpacing = (this.preset.stroke.autoSpacing?.enabled || this.#useKritaSpeedSmoother)
      ? KRITA_MIN_DAB_SPACING_PX
      : MIN_DAB_SPACING_PX;
    const minSpacing = Math.max(engineMinSpacing, this.preset.stroke.minSpacingPx ?? 0);
    const autoCfg = this.preset.stroke.autoSpacing;
    if (autoCfg?.enabled) {
      const dabW = dabSize;
      const minDabH = (this.#useKritaSpeedSmoother && this.preset.tip.kind === 'procedural') ? 0.01 : 0.5;
      const dabH = Math.max(minDabH, dabSize * effectiveAspect);
      if (autoCfg.isotropic) {
        const s = calcKritaAutoSpacing(Math.max(dabW, dabH), autoCfg.coeff) * spacingMult;
        return Math.max(minSpacing, s);
      }
      const sx = Math.max(minSpacing, calcKritaAutoSpacing(dabW, autoCfg.coeff) * spacingMult);
      const sy = Math.max(minSpacing, calcKritaAutoSpacing(dabH, autoCfg.coeff) * spacingMult);
      const rel = headingRad - angleRad;
      const ca = Math.cos(rel);
      const sa = Math.sin(rel);
      const denom = Math.hypot(ca / sx, sa / sy);
      const step = denom > 1e-6 ? 1 / denom : Math.max(sx, sy);
      return Math.max(minSpacing, step);
    }
    const spacing = this.preset.stroke.spacing * spacingMult;
    const { tip, paint, maskingBrush, sharpness, texture } = this.preset;
    const smoothFlatWash = tip.kind === 'procedural' && tip.shape === 'square' && tip.antiAlias && hardness >= 0.95
      && paint.washAccumulation === 'max' && paint.op === 'normal'
      && spacing <= 0.1 && scatterScale <= 0 && !maskingBrush && !sharpness && !texture;
    // For a close-spaced flat tip, the short side limits how far the tip can
    // move before its corners leave visible steps. Cap the density increase
    // at fourfold. Max-coverage wash can overlap more without building opacity.
    const spacingScale = smoothFlatWash ? Math.max(0.25, effectiveAspect) : 1;
    return Math.max(minSpacing, dabSize * spacing * spacingScale);
  }
}
