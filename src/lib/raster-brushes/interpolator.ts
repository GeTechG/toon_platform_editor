import { FIXED_POINT_SCALE } from '../format/constants';
import type { PointerSample } from '../tools/profiles';
import type {
  AdditiveDynamicsChannel,
  CurvePoint,
  DynamicsSensor,
  MultiplicativeDynamicsChannel,
  RasterBrushPresetBodyV1,
} from './schema';

/**
 * Packed per-dab stride in `Float32Array`:
 * `[0] x, [1] y, [2] size, [3] opacity, [4] flow, [5] angleRad, [6] pipeFrame, [7] hardness`
 */
export const DAB_STRIDE = 8;
export const DAB_X = 0;
export const DAB_Y = 1;
export const DAB_SIZE = 2;
export const DAB_OPACITY = 3;
export const DAB_FLOW = 4;
export const DAB_ANGLE = 5;
export const DAB_PIPE_FRAME = 6;
export const DAB_HARDNESS = 7;

export const MIN_DAB_SPACING_PX = 0.25;
export const VELOCITY_EMA_TAU_MS = 20;
export const VELOCITY_NORM_PX_PER_MS = 2.0;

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
  /** Paint opacity override in 0.01..1 (defaults to `preset.paint.opacity`). */
  readonly opacity?: number;
  /** Paint flow override in 0.01..1 (defaults to `preset.paint.flow`). */
  readonly flow?: number;
  /** Deterministic PRNG seed for this stroke. */
  readonly seed?: number;
  /** Whether pen/stylus pressure is enabled by user settings. */
  readonly pressureEnabled?: boolean;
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

export function evaluateCurve(curve: readonly CurvePoint[], x: number): number {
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

interface SensorReading {
  readonly pressureActive: boolean;
  readonly pressure: number;
  readonly velocity: number;
  readonly hasTilt: boolean;
  readonly tiltMagnitude: number;
  readonly tiltAngle: number;
  readonly hasTwist: boolean;
  readonly twist: number;
  readonly random: number;
  readonly distanceNorm: number;
}

function readSensor(sensor: DynamicsSensor, s: SensorReading): number | null {
  switch (sensor) {
    case 'pressure':
      return s.pressureActive ? s.pressure : null;
    case 'velocity':
      return s.velocity;
    case 'tiltMagnitude':
      return s.hasTilt ? s.tiltMagnitude : null;
    case 'tiltAngle':
      return s.hasTilt ? s.tiltAngle : null;
    case 'twist':
      return s.hasTwist ? s.twist : null;
    case 'random':
      return s.random;
    case 'distance':
      return s.distanceNorm;
  }
}

function evalMultiplicative(
  channel: MultiplicativeDynamicsChannel | undefined,
  sensors: SensorReading,
): number {
  if (!channel || channel.strength === 0) return 1.0;
  let count = 0;
  let acc = 1.0;
  if (channel.combine === 'min') acc = Infinity;
  else if (channel.combine === 'max') acc = -Infinity;
  else if (channel.combine === 'average') acc = 0;

  for (let i = 0; i < channel.bindings.length; i++) {
    const b = channel.bindings[i];
    const raw = readSensor(b.sensor, sensors);
    if (raw === null) continue;
    const val = evaluateCurve(b.curve, raw);
    count++;
    if (channel.combine === 'multiply') acc *= val;
    else if (channel.combine === 'min') acc = val < acc ? val : acc;
    else if (channel.combine === 'max') acc = val > acc ? val : acc;
    else acc += val;
  }

  if (count === 0) return 1.0;
  const combined = channel.combine === 'average' ? acc / count : acc;
  return 1 + (combined - 1) * channel.strength;
}

function evalAdditive(
  channel: AdditiveDynamicsChannel | undefined,
  sensors: SensorReading,
): number {
  if (!channel || channel.strength === 0) return 0;
  let count = 0;
  let acc = 0;
  if (channel.combine === 'min') acc = Infinity;
  else if (channel.combine === 'max') acc = -Infinity;

  for (let i = 0; i < channel.bindings.length; i++) {
    const b = channel.bindings[i];
    const raw = readSensor(b.sensor, sensors);
    if (raw === null) continue;
    const val = evaluateCurve(b.curve, raw);
    count++;
    if (channel.combine === 'min') acc = val < acc ? val : acc;
    else if (channel.combine === 'max') acc = val > acc ? val : acc;
    else acc += val;
  }

  if (count === 0) return 0;
  const combined = channel.combine === 'average' ? acc / count : acc;
  return combined * channel.strength;
}

/**
 * Deterministic, allocation-free dab stream generator for a single `dab` stroke.
 *
 * Guarantees identical dab output in live preview and queued raster commit
 * regardless of how pointer events are batched, including when an indeterminate
 * pointer starts at `0.5` pressure and later reports real pressure values.
 */
export class StrokeInterpolator {
  readonly preset: RasterBrushPresetBodyV1;
  readonly baseSize: number;
  readonly baseOpacity: number;
  readonly baseFlow: number;
  readonly seed: number;
  readonly #pressureEnabled: boolean;

  #buffer: Float32Array;
  #count = 0;
  #samples: DabInputSample[] = [];
  #pressureActive = false;

  // Incremental simulation state (reset on deterministic replay)
  #rng!: () => number;
  #hasPrev = false;
  #prevX = 0;
  #prevY = 0;
  #prevPressure = 0.5;
  #prevTiltX: number | undefined;
  #prevTiltY: number | undefined;
  #prevTwist: number | undefined;
  #prevTime = 0;
  #distToNextDab = 0;
  #totalDistance = 0;
  #emaSpeed = 0;
  #lastHeading = 0;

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
    this.#buffer = new Float32Array(INITIAL_DAB_CAPACITY * DAB_STRIDE);
    this.#resetSimulation();
  }

  get count(): number {
    return this.#count;
  }

  get pressureActive(): boolean {
    return this.#pressureActive;
  }

  /** Returns the packed `Float32Array` view `[0 .. count * DAB_STRIDE)`. */
  dabs(): Float32Array {
    return this.#buffer.subarray(0, this.#count * DAB_STRIDE);
  }

  /** Returns an immutable copy of all dabs emitted so far (safe for queued commit). */
  snapshot(): Float32Array {
    return new Float32Array(this.#buffer.subarray(0, this.#count * DAB_STRIDE));
  }

  push(sample: DabInputSample): DabPushResult {
    const startIndex = this.#count;
    const prevSamplesLen = this.#samples.length;
    this.#samples.push(sample);

    // Causal pressure availability rule:
    // 1. On first sample: active immediately for `pointerType === 'pen'` (when enabled)
    //    or any finite pressure !== 0.5.
    // 2. On later samples: if previously inactive and a finite pressure !== 0.5 arrives,
    //    flip pressureActive = true and deterministically replay from sample 0 with
    //    the identical strokeSeed so preview and commit always match.
    if (this.#pressureEnabled && sample.pressure !== undefined && Number.isFinite(sample.pressure)) {
      if (prevSamplesLen === 0) {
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
    return { fromIndex: startIndex, toIndex: this.#count, rebuilt: false };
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

  #resetSimulation(): void {
    this.#count = 0;
    this.#rng = createMulberry32(this.seed);
    this.#hasPrev = false;
    this.#prevX = 0;
    this.#prevY = 0;
    this.#prevPressure = 0.5;
    this.#prevTiltX = undefined;
    this.#prevTiltY = undefined;
    this.#prevTwist = undefined;
    this.#prevTime = 0;
    this.#distToNextDab = 0;
    this.#totalDistance = 0;
    this.#emaSpeed = 0;
    this.#lastHeading = 0;
  }

  #replayAll(): void {
    this.#resetSimulation();
    for (let i = 0; i < this.#samples.length; i++) {
      this.#consumeSample(this.#samples[i]);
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
      this.#prevTime = time;
      this.#distToNextDab = this.#emitDab(raw.x, raw.y, pressure, raw.tiltX, raw.tiltY, raw.twist, 0, 0);
      return;
    }

    // Optional EMA position stabilizer
    let targetX = raw.x;
    let targetY = raw.y;
    if (this.preset.stroke.stabilizer === 'ema') {
      const k = clamp(this.preset.stroke.stabilizerStrength ?? 0.35, 0, 0.95);
      targetX = this.#prevX + (1 - k) * (raw.x - this.#prevX);
      targetY = this.#prevY + (1 - k) * (raw.y - this.#prevY);
    }

    const dx = targetX - this.#prevX;
    const dy = targetY - this.#prevY;
    const dist = Math.hypot(dx, dy);
    const dt = Math.max(1, time - this.#prevTime);

    const instSpeed = dist / dt;
    const emaAlpha = 1 - Math.exp(-dt / VELOCITY_EMA_TAU_MS);
    const startSpeed = this.#emaSpeed;
    const endSpeed = startSpeed + emaAlpha * (instSpeed - startSpeed);
    this.#emaSpeed = endSpeed;

    if (dist > 1e-6) {
      this.#lastHeading = Math.atan2(dy, dx);
    }

    const x0 = this.#prevX;
    const y0 = this.#prevY;
    const p0 = this.#prevPressure;
    const tx0 = this.#prevTiltX;
    const ty0 = this.#prevTiltY;
    const tw0 = this.#prevTwist;

    let walked = 0;
    let nextOffset = this.#distToNextDab;
    if (nextOffset < 0) nextOffset = 0;

    while (dist > 1e-6 && nextOffset <= dist) {
      const t = nextOffset / dist;
      const ix = x0 + dx * t;
      const iy = y0 + dy * t;
      const ip = p0 + (pressure - p0) * t;
      const ispeed = startSpeed + (endSpeed - startSpeed) * t;
      const itx = tx0 !== undefined && raw.tiltX !== undefined ? tx0 + (raw.tiltX - tx0) * t : raw.tiltX ?? tx0;
      const ity = ty0 !== undefined && raw.tiltY !== undefined ? ty0 + (raw.tiltY - ty0) * t : raw.tiltY ?? ty0;
      const itw = tw0 !== undefined && raw.twist !== undefined ? tw0 + (raw.twist - tw0) * t : raw.twist ?? tw0;

      this.#totalDistance += nextOffset - walked;
      walked = nextOffset;
      const step = this.#emitDab(ix, iy, ip, itx, ity, itw, ispeed, this.#lastHeading);
      nextOffset += step;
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
    const velocity = clamp(speedPxPerMs / VELOCITY_NORM_PX_PER_MS, 0, 1);
    const distanceNorm = clamp(this.#totalDistance / Math.max(1, this.baseSize * 10), 0, 1);

    return {
      pressureActive: this.#pressureActive,
      pressure: clamp(pressure, 0, 1),
      velocity,
      hasTilt,
      tiltMagnitude,
      tiltAngle,
      hasTwist,
      twist: twistNorm,
      random: randomSensor,
      distanceNorm,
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
  ): number {
    // Fixed Mulberry32 channel draw order per dab:
    // 1. scatterX, 2. scatterY, 3. rotation, 4. pipeFrame, 5. randomSensor
    const rScatterX = this.#rng();
    const rScatterY = this.#rng();
    const rRotation = this.#rng();
    const rPipeFrame = this.#rng();
    const rRandomSensor = this.#rng();

    const sensors = this.#buildSensors(pressure, speedPxPerMs, tiltX, tiltY, twist, rRandomSensor);
    const dyn = this.preset.dynamics;

    const sizeMult = evalMultiplicative(dyn?.size, sensors);
    const dabSize = Math.max(0.5, this.baseSize * sizeMult);

    const flowMult = evalMultiplicative(dyn?.flow, sensors);
    const dabFlow = clamp(this.baseFlow * flowMult, 0, 1);

    // In `wash` mode opacity is constant (`paint.opacity`); in `build-up` it uses `dynamics.opacity`.
    const dabOpacity = this.preset.paint.mode === 'wash'
      ? this.baseOpacity
      : clamp(this.baseOpacity * evalMultiplicative(dyn?.opacity, sensors), 0, 1);

    // Scatter offset
    const scatterDyn = evalAdditive(dyn?.scatter, sensors);
    const scatterScale = (this.preset.stroke.scatterRadius + scatterDyn) * dabSize;
    let dx = 0;
    let dy = 0;
    if (scatterScale > 0) {
      const theta = rScatterX * TWO_PI;
      const rad = Math.sqrt(rScatterY) * scatterScale;
      dx = Math.cos(theta) * rad;
      dy = Math.sin(theta) * rad;
    }

    // Rotation angle
    let angleRad = this.preset.tip.angleDeg * DEG_TO_RAD;
    if (this.preset.stroke.rotationMode === 'follow') {
      angleRad += headingRad;
    } else if (this.preset.stroke.rotationMode === 'random') {
      angleRad += rRotation * TWO_PI;
    }
    if (this.preset.stroke.rotationJitterDeg > 0 && this.preset.stroke.rotationMode !== 'random') {
      angleRad += (rRotation * 2 - 1) * this.preset.stroke.rotationJitterDeg * DEG_TO_RAD;
    }
    const angleDyn = evalAdditive(dyn?.angle, sensors);
    angleRad += angleDyn * Math.PI;

    // 1D Pipe frame index
    let pipeFrame = 0;
    if (this.preset.tip.kind === 'pipe') {
      const n = this.preset.tip.frameCount;
      switch (this.preset.tip.select) {
        case 'constant':
          pipeFrame = 0;
          break;
        case 'incremental':
          pipeFrame = this.#count % n;
          break;
        case 'random':
          pipeFrame = Math.min(n - 1, Math.floor(rPipeFrame * n));
          break;
        case 'pressure':
          pipeFrame = Math.min(n - 1, Math.floor((sensors.pressureActive ? sensors.pressure : 1) * n));
          break;
        case 'velocity':
          pipeFrame = Math.min(n - 1, Math.floor(sensors.velocity * n));
          break;
        case 'angular': {
          const normAngle = (((angleRad % TWO_PI) + TWO_PI) % TWO_PI) / TWO_PI;
          pipeFrame = Math.min(n - 1, Math.floor(normAngle * n));
          break;
        }
      }
    }

    const hardness = this.preset.tip.kind === 'procedural' ? this.preset.tip.hardness : 1;

    this.#ensureCapacity(this.#count + 1);
    const o = this.#count * DAB_STRIDE;
    this.#buffer[o + DAB_X] = x + dx;
    this.#buffer[o + DAB_Y] = y + dy;
    this.#buffer[o + DAB_SIZE] = dabSize;
    this.#buffer[o + DAB_OPACITY] = dabOpacity;
    this.#buffer[o + DAB_FLOW] = dabFlow;
    this.#buffer[o + DAB_ANGLE] = angleRad;
    this.#buffer[o + DAB_PIPE_FRAME] = pipeFrame;
    this.#buffer[o + DAB_HARDNESS] = hardness;
    this.#count += 1;

    const spacingMult = evalMultiplicative(dyn?.spacing, sensors);
    return Math.max(MIN_DAB_SPACING_PX, dabSize * this.preset.stroke.spacing * spacingMult);
  }
}
