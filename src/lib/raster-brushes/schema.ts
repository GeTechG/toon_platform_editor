import { sha256Hex } from '../format/hash';

export const RASTER_BRUSH_SCHEMA_VERSION = 1 as const;
export const RASTER_BRUSH_ENGINE = 'dab' as const;
export const RASTER_BRUSH_ENGINE_VERSION = 2 as const;

export const MAX_RASTER_BRUSH_SIZE_LOGICAL = 1024;
export const MIN_RASTER_BRUSH_SIZE_LOGICAL = 1;
export const MAX_PIPE_FRAME_COUNT = 64;
export const MIN_CURVE_POINTS = 2;
export const MAX_CURVE_POINTS = 16;
export const MAX_BINDINGS_PER_CHANNEL = 8;

const SHA256_RE = /^[0-9a-f]{64}$/;

export type ProceduralTipShape = 'circle' | 'ellipse' | 'square';
export type ProceduralTipFalloff = 'smoothstep' | 'default' | 'gauss' | 'soft';
export type CurveInterpolation = 'linear' | 'cubic';
export type DynamicsStrengthMode = 'blend' | 'scale';
export type TipColorMode = 'alpha' | 'rgba';
export type PipeSelector = 'constant' | 'incremental' | 'random' | 'pressure' | 'velocity' | 'angular' | 'tiltX' | 'tiltY';
export type RotationMode = 'fixed' | 'follow' | 'random';
export type StabilizerMode = 'none' | 'ema';
export type DabPaintMode = 'build-up' | 'wash';
export type DabPaintOp = 'normal' | 'erase' | 'blur';
export type BrushPaintBlendOp =
  | 'source-over'
  | 'destination-out'
  | 'multiply'
  | 'screen'
  | 'overlay'
  | 'darken'
  | 'lighten'
  | 'color-dodge'
  | 'color-burn'
  | 'hard-light'
  | 'soft-light'
  | 'difference'
  | 'exclusion'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity'
  | 'lighter'
  | 'copy';
export type TextureBlendMode =
  | 'multiply'
  | 'subtract'
  | 'lightness'
  | 'darken'
  | 'overlay'
  | 'color-dodge'
  | 'color-burn'
  | 'linear-dodge'
  | 'linear-burn'
  | 'hard-mix'
  | 'hard-mix-softer'
  | 'height'
  | 'linear-height'
  | 'height-ps'
  | 'linear-height-ps';
export type MaskingCompositeOp =
  | 'multiply'
  | 'subtract'
  | 'darken'
  | 'overlay'
  | 'color-dodge'
  | 'color-burn'
  | 'linear-dodge'
  | 'linear-burn'
  | 'hard-mix'
  | 'hard-mix-softer';
export type MultiplicativeCombine = 'multiply' | 'min' | 'max' | 'average' | 'add' | 'difference';
export type AdditiveCombine = 'min' | 'max' | 'average';
export type DynamicsSensor =
  | 'pressure'
  | 'velocity'
  | 'tiltMagnitude'
  | 'tiltAngle'
  | 'twist'
  | 'random'
  | 'distance'
  | 'randomStroke'
  | 'fade'
  | 'time'
  | 'tiltX'
  | 'tiltY';

export type CurvePoint = readonly [number, number] | readonly [number, number, boolean];

export interface DynamicsBinding {
  readonly sensor: DynamicsSensor;
  readonly curve: readonly CurvePoint[];
  /** Multiplies the normalized curve result in the size channel. */
  readonly outputScale?: number;
  readonly length?: number;
  readonly periodic?: boolean;
  readonly additiveMode?: boolean;
}

export interface MultiplicativeDynamicsChannel {
  readonly combine: MultiplicativeCombine;
  readonly strength: number;
  readonly bindings: readonly DynamicsBinding[];
}

export interface AdditiveDynamicsChannel {
  readonly combine: AdditiveCombine;
  readonly strength: number;
  readonly bindings: readonly DynamicsBinding[];
}

export interface RasterBrushDynamicsV1 {
  readonly size?: MultiplicativeDynamicsChannel;
  readonly opacity?: MultiplicativeDynamicsChannel;
  readonly flow?: MultiplicativeDynamicsChannel;
  readonly blurColor?: MultiplicativeDynamicsChannel;
  readonly spacing?: MultiplicativeDynamicsChannel;
  readonly angle?: AdditiveDynamicsChannel;
  readonly scatter?: AdditiveDynamicsChannel;
  readonly sharpness?: MultiplicativeDynamicsChannel;
  readonly ratio?: MultiplicativeDynamicsChannel;
  readonly softness?: MultiplicativeDynamicsChannel;
  readonly mirror?: MultiplicativeDynamicsChannel;
  readonly rotation?: MultiplicativeDynamicsChannel;
  readonly textureStrength?: MultiplicativeDynamicsChannel;
  readonly rate?: MultiplicativeDynamicsChannel;
  readonly hue?: MultiplicativeDynamicsChannel;
  readonly saturation?: MultiplicativeDynamicsChannel;
  readonly value?: MultiplicativeDynamicsChannel;
  readonly darken?: MultiplicativeDynamicsChannel;
}

export interface PipeAxisV1 {
  readonly rank: number;
  readonly select: PipeSelector;
}

export interface ProceduralBrushTipV1 {
  readonly kind: 'procedural';
  readonly shape: ProceduralTipShape;
  readonly hardness: number;
  readonly falloff?: ProceduralTipFalloff;
  readonly fadeX?: number;
  readonly fadeY?: number;
  readonly spikes?: number;
  readonly softnessCurve?: readonly CurvePoint[];
  readonly density?: number;
  readonly randomness?: number;
  readonly aspect: number;
  readonly angleDeg: number;
  readonly anchor: readonly [number, number];
  readonly antiAlias: boolean;
  readonly mirrorX?: boolean;
  readonly mirrorY?: boolean;
  readonly lightnessMap?: boolean;
  readonly lightnessStrength?: number;
  readonly brightness?: number;
  readonly contrast?: number;
  readonly colorAsMask?: boolean;
}

export interface BitmapBrushTipV1 {
  readonly kind: 'bitmap';
  readonly assetHash: string;
  readonly colorMode: TipColorMode;
  readonly aspect: number;
  readonly angleDeg: number;
  readonly anchor: readonly [number, number];
  readonly antiAlias: boolean;
  readonly mirrorX?: boolean;
  readonly mirrorY?: boolean;
  readonly lightnessMap?: boolean;
  readonly lightnessStrength?: number;
  readonly brightness?: number;
  readonly contrast?: number;
  readonly colorAsMask?: boolean;
}

export interface PipeBrushTipV1 {
  readonly kind: 'pipe';
  readonly assetHash: string;
  readonly frameCount: number;
  readonly select: PipeSelector;
  readonly axes?: readonly PipeAxisV1[];
  readonly colorMode: TipColorMode;
  readonly aspect?: number;
  readonly angleDeg: number;
  readonly anchor: readonly [number, number];
  readonly antiAlias: boolean;
  readonly mirrorX?: boolean;
  readonly mirrorY?: boolean;
  readonly lightnessMap?: boolean;
  readonly lightnessStrength?: number;
  readonly brightness?: number;
  readonly contrast?: number;
  readonly colorAsMask?: boolean;
}

export type RasterBrushTipV1 = ProceduralBrushTipV1 | BitmapBrushTipV1 | PipeBrushTipV1;

export interface RasterBrushSizeV1 {
  readonly default: number;
  readonly min: number;
  readonly max: number;
}

export interface RasterBrushAutoSpacingV1 {
  readonly enabled: boolean;
  readonly coeff: number;
  readonly isotropic?: boolean;
}

export interface RasterBrushDrawingAngleV1 {
  readonly offsetDeg?: number;
  readonly locked?: boolean;
  readonly fanCorners?: boolean;
  readonly fanCornersStepDeg?: number;
}

export interface RasterBrushSharpnessV1 {
  readonly softness: number;
  readonly alignOutline: boolean;
  readonly threshold?: number;
}

export interface RasterBrushAirbrushV1 {
  readonly rateHz: number;
  readonly ignoreSpacing?: boolean;
}

export interface RasterBrushTextureV1 {
  readonly assetHash: string;
  readonly mode: TextureBlendMode;
  /** Base texture strength in [0, 1], multiplied by textureStrength dynamics. */
  readonly strength?: number;
  readonly scale: number;
  readonly brightness: number;
  readonly contrast: number;
  readonly neutralPoint: number;
  readonly invert: boolean;
  readonly cutoffPolicy: 0 | 1 | 2;
  readonly cutoffLeft: number;
  readonly cutoffRight: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly randomOffsetX: boolean;
  readonly randomOffsetY: boolean;
  readonly softTexturing?: boolean;
}

export interface RasterBrushMaskingV1 {
  readonly compositeOp: MaskingCompositeOp;
  readonly useMasterSize: boolean;
  readonly masterSizeCoeff: number;
  readonly preset: Omit<RasterBrushPresetBodyV1, 'maskingBrush' | 'sharpness' | 'texture'>;
}

export interface RasterBrushStrokeV1 {
  readonly spacing: number;
  /** Lower bound in logical pixels for the distance between dabs. */
  readonly minSpacingPx?: number;
  readonly scatterRadius: number;
  readonly rotationMode: RotationMode;
  readonly rotationJitterDeg: number;
  readonly penTiltRotation?: boolean;
  readonly penTwistRotation?: boolean;
  readonly stabilizer: StabilizerMode;
  readonly stabilizerStrength?: number;
  readonly autoSpacing?: RasterBrushAutoSpacingV1;
  readonly scatterAxisX?: boolean;
  readonly scatterAxisY?: boolean;
  readonly drawingAngle?: RasterBrushDrawingAngleV1;
  readonly airbrush?: RasterBrushAirbrushV1;
}

export interface RasterBrushPaintV1 {
  readonly mode: DabPaintMode;
  /** Keep the dab with the highest coverage at each pixel of the wash buffer. */
  readonly washAccumulation?: 'max';
  readonly op: DabPaintOp;
  /** Amount of the selected paint color deposited over each blur dab. */
  readonly blurColor?: number;
  readonly opacity: number;
  readonly flow: number;
  readonly blendOp?: BrushPaintBlendOp;
}

export interface RasterBrushPresetBodyV1 {
  readonly schema: typeof RASTER_BRUSH_SCHEMA_VERSION;
  readonly id: string;
  readonly engine: typeof RASTER_BRUSH_ENGINE;
  readonly engineVersion: 1 | typeof RASTER_BRUSH_ENGINE_VERSION;
  readonly name: string;
  readonly size: RasterBrushSizeV1;
  readonly tip: RasterBrushTipV1;
  readonly stroke: RasterBrushStrokeV1;
  readonly paint: RasterBrushPaintV1;
  readonly dynamics?: RasterBrushDynamicsV1;
  readonly sharpness?: RasterBrushSharpnessV1;
  readonly texture?: RasterBrushTextureV1;
  readonly maskingBrush?: RasterBrushMaskingV1;
  readonly curveInterpolation?: CurveInterpolation;
  readonly strengthMode?: DynamicsStrengthMode;
  readonly velocityNormPxPerMs?: number;
}

export type RasterBrushSource = 'builtin' | 'import' | 'catalog' | 'plugin' | 'user' | 'pack';

export interface StoredRasterBrushPreset {
  readonly id: string;
  readonly revision: string;
  /** Unique per-creation storage token preventing stale rename/delete against ID+content reuse. */
  readonly recordToken?: string;
  readonly source: RasterBrushSource;
  readonly packId?: string;
  readonly pluginId?: string;
  readonly originId?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly preset: RasterBrushPresetBodyV1;
}

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

const PROCEDURAL_SHAPES = new Set<string>(['circle', 'ellipse', 'square']);
const PROCEDURAL_FALLOFFS = new Set<string>(['smoothstep', 'default', 'gauss', 'soft']);
const CURVE_INTERPOLATIONS = new Set<string>(['linear', 'cubic']);
const STRENGTH_MODES = new Set<string>(['blend', 'scale']);
const TIP_COLOR_MODES = new Set<string>(['alpha', 'rgba']);
const PIPE_SELECTORS = new Set<string>(['constant', 'incremental', 'random', 'pressure', 'velocity', 'angular', 'tiltX', 'tiltY']);
const ROTATION_MODES = new Set<string>(['fixed', 'follow', 'random']);
const STABILIZER_MODES = new Set<string>(['none', 'ema']);
const PAINT_MODES = new Set<string>(['build-up', 'wash']);
const PAINT_OPS = new Set<string>(['normal', 'erase', 'blur']);
const PAINT_BLEND_OPS = new Set<string>([
  'source-over', 'destination-out', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion',
  'hue', 'saturation', 'color', 'luminosity', 'lighter', 'copy',
]);
const TEXTURE_BLEND_MODES = new Set<string>([
  'multiply', 'subtract', 'lightness', 'darken', 'overlay', 'color-dodge', 'color-burn',
  'linear-dodge', 'linear-burn', 'hard-mix', 'hard-mix-softer', 'height', 'linear-height',
  'height-ps', 'linear-height-ps',
]);
const MASKING_COMPOSITE_OPS = new Set<string>([
  'multiply', 'subtract', 'darken', 'overlay', 'color-dodge', 'color-burn',
  'linear-dodge', 'linear-burn', 'hard-mix', 'hard-mix-softer',
]);
const MULT_COMBINES = new Set<string>(['multiply', 'min', 'max', 'average', 'add', 'difference']);
const ADD_COMBINES = new Set<string>(['min', 'max', 'average']);
const SENSORS = new Set<string>([
  'pressure',
  'velocity',
  'tiltMagnitude',
  'tiltAngle',
  'twist',
  'random',
  'distance',
  'randomStroke',
  'fade',
  'time',
  'tiltX',
  'tiltY',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteInRange(v: unknown, min: number, max: number, maxExclusive = false): v is number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  if (v < min) return false;
  return maxExclusive ? v < max : v <= max;
}

function normZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

function validateAnchor(
  raw: unknown,
  path: string,
  issues: ValidationIssue[],
): readonly [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) {
    issues.push({ path, message: 'anchor must be a [x, y] tuple' });
    return null;
  }
  if (!isFiniteInRange(raw[0], 0, 1) || !isFiniteInRange(raw[1], 0, 1)) {
    issues.push({ path, message: 'anchor coordinates must be finite numbers in [0, 1]' });
    return null;
  }
  return [normZero(raw[0]), normZero(raw[1])];
}

function validateCurve(
  raw: unknown,
  path: string,
  yMin: number,
  yMax: number,
  issues: ValidationIssue[],
): readonly CurvePoint[] | null {
  if (!Array.isArray(raw) || raw.length < MIN_CURVE_POINTS || raw.length > MAX_CURVE_POINTS) {
    issues.push({ path, message: `curve must have ${MIN_CURVE_POINTS}..${MAX_CURVE_POINTS} points` });
    return null;
  }
  const out: CurvePoint[] = [];
  let prevX = -Infinity;
  for (let i = 0; i < raw.length; i++) {
    const pt = raw[i];
    if (!Array.isArray(pt) || (pt.length !== 2 && pt.length !== 3)) {
      issues.push({ path: `${path}[${i}]`, message: 'curve point must be [x, y] or [x, y, isCorner]' });
      return null;
    }
    const [x, y, corner] = pt;
    if (!isFiniteInRange(x, 0, 1) || !isFiniteInRange(y, yMin, yMax)) {
      issues.push({ path: `${path}[${i}]`, message: `curve point out of range x∈[0,1], y∈[${yMin},${yMax}]` });
      return null;
    }
    if (pt.length === 3 && typeof corner !== 'boolean') {
      issues.push({ path: `${path}[${i}][2]`, message: 'curve point corner flag must be boolean' });
      return null;
    }
    if (x < prevX) {
      issues.push({ path: `${path}[${i}]`, message: 'curve x coordinates must be monotonically non-decreasing' });
      return null;
    }
    prevX = x;
    out.push(pt.length === 3 ? [normZero(x), normZero(y), corner] : [normZero(x), normZero(y)]);
  }
  return out;
}

function validateOptionalNumInRange(
  raw: unknown,
  path: string,
  min: number,
  max: number,
  issues: ValidationIssue[],
  minExclusive = false,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || (minExclusive ? raw <= min : raw < min) || raw > max) {
    issues.push({ path, message: `${path} must be in ${minExclusive ? '(' : '['}${min}, ${max}]` });
    return undefined;
  }
  return normZero(raw);
}

function validateOptionalBool(raw: unknown, path: string, issues: ValidationIssue[]): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    issues.push({ path, message: `${path} must be boolean` });
    return undefined;
  }
  return raw;
}

function validateChannel(
  raw: unknown,
  path: string,
  additive: boolean,
  yMin: number,
  issues: ValidationIssue[],
  allowOutputScale = false,
): MultiplicativeDynamicsChannel | AdditiveDynamicsChannel | null {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'dynamics channel must be an object' });
    return null;
  }
  const allowedCombines = additive ? ADD_COMBINES : MULT_COMBINES;
  if (typeof raw.combine !== 'string' || !allowedCombines.has(raw.combine)) {
    issues.push({
      path: `${path}.combine`,
      message: additive
        ? 'additive dynamics channel forbids multiply; allowed: min, max, average'
        : 'combine must be multiply, min, max, average, add, or difference',
    });
  }
  if (!isFiniteInRange(raw.strength, 0, 1)) {
    issues.push({ path: `${path}.strength`, message: 'strength must be a finite number in [0, 1]' });
  }
  if (!Array.isArray(raw.bindings) || raw.bindings.length === 0 || raw.bindings.length > MAX_BINDINGS_PER_CHANNEL) {
    issues.push({ path: `${path}.bindings`, message: `bindings must have 1..${MAX_BINDINGS_PER_CHANNEL} entries` });
    return null;
  }
  const bindings: DynamicsBinding[] = [];
  for (let i = 0; i < raw.bindings.length; i++) {
    const b = raw.bindings[i];
    const bPath = `${path}.bindings[${i}]`;
    if (!isRecord(b)) {
      issues.push({ path: bPath, message: 'binding must be an object' });
      continue;
    }
    if (typeof b.sensor !== 'string' || !SENSORS.has(b.sensor)) {
      issues.push({ path: `${bPath}.sensor`, message: `unknown sensor: ${String(b.sensor)}` });
    }
    const curve = validateCurve(b.curve, `${bPath}.curve`, yMin, 1, issues);
    const length = validateOptionalNumInRange(b.length, `${bPath}.length`, 0, 100000, issues, true);
    const periodic = validateOptionalBool(b.periodic, `${bPath}.periodic`, issues);
    const additiveMode = validateOptionalBool(b.additiveMode, `${bPath}.additiveMode`, issues);
    const outputScale = validateOptionalNumInRange(b.outputScale, `${bPath}.outputScale`, 1, 8, issues);
    if (outputScale !== undefined && (!allowOutputScale || additiveMode)) {
      issues.push({ path: `${bPath}.outputScale`, message: 'outputScale requires a multiplicative size binding' });
    }
    if (
      typeof b.sensor === 'string' && SENSORS.has(b.sensor) && curve
      && (b.length === undefined || length !== undefined)
      && (b.periodic === undefined || periodic !== undefined)
      && (b.additiveMode === undefined || additiveMode !== undefined)
    ) {
      bindings.push({
        sensor: b.sensor as DynamicsSensor,
        curve,
        ...(outputScale !== undefined ? { outputScale } : {}),
        ...(length !== undefined ? { length } : {}),
        ...(periodic !== undefined ? { periodic } : {}),
        ...(additiveMode !== undefined ? { additiveMode } : {}),
      });
    }
  }
  if (
    typeof raw.combine !== 'string'
    || !allowedCombines.has(raw.combine)
    || !isFiniteInRange(raw.strength, 0, 1)
    || bindings.length !== raw.bindings.length
  ) {
    return null;
  }
  return {
    combine: raw.combine as MultiplicativeCombine,
    strength: normZero(raw.strength),
    bindings,
  };
}

export function validateRasterBrushPresetBodyV1(raw: unknown): ValidationResult<RasterBrushPresetBodyV1> {
  return validatePresetBodyInternal(raw, 0);
}

function validatePresetBodyInternal(raw: unknown, depth: number): ValidationResult<RasterBrushPresetBodyV1> {
  const issues: ValidationIssue[] = [];
  if (!isRecord(raw)) {
    return { ok: false, issues: [{ path: '', message: 'preset must be an object' }] };
  }
  if (depth > 0 && (raw.maskingBrush !== undefined || raw.sharpness !== undefined || raw.texture !== undefined)) {
    issues.push({
      path: 'maskingBrush.preset',
      message: 'nested maskingBrush, sharpness, and texture are forbidden inside maskingBrush.preset',
    });
  }

  if (raw.schema !== RASTER_BRUSH_SCHEMA_VERSION) {
    issues.push({ path: 'schema', message: `schema must be ${RASTER_BRUSH_SCHEMA_VERSION}` });
  }
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0 || raw.id.length > 128) {
    issues.push({ path: 'id', message: 'id must be a non-empty string (≤ 128 chars)' });
  }
  if (raw.engine !== RASTER_BRUSH_ENGINE) {
    issues.push({ path: 'engine', message: `unsupported engine: ${String(raw.engine)} (only 'dab' is allowed in v1)` });
  }
  if (raw.engineVersion !== 1 && raw.engineVersion !== RASTER_BRUSH_ENGINE_VERSION) {
    issues.push({ path: 'engineVersion', message: `engineVersion must be 1 or ${RASTER_BRUSH_ENGINE_VERSION}` });
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > 128) {
    issues.push({ path: 'name', message: 'name must be a non-empty string (≤ 128 chars)' });
  }

  // size
  let size: RasterBrushSizeV1 | null = null;
  if (!isRecord(raw.size)) {
    issues.push({ path: 'size', message: 'size must be an object' });
  } else {
    const { min, max, default: def } = raw.size;
    const minOk = isFiniteInRange(min, MIN_RASTER_BRUSH_SIZE_LOGICAL, MAX_RASTER_BRUSH_SIZE_LOGICAL);
    const maxOk = isFiniteInRange(max, MIN_RASTER_BRUSH_SIZE_LOGICAL, MAX_RASTER_BRUSH_SIZE_LOGICAL);
    const defOk = isFiniteInRange(def, MIN_RASTER_BRUSH_SIZE_LOGICAL, MAX_RASTER_BRUSH_SIZE_LOGICAL);
    if (!minOk) issues.push({ path: 'size.min', message: 'size.min out of range' });
    if (!maxOk) issues.push({ path: 'size.max', message: 'size.max out of range' });
    if (!defOk) issues.push({ path: 'size.default', message: 'size.default out of range' });
    if (minOk && maxOk && defOk) {
      if (min > max) issues.push({ path: 'size.min', message: 'size.min must be <= size.max' });
      else if (def < min || def > max) issues.push({ path: 'size.default', message: 'size.default must be within [min, max]' });
      else size = { default: normZero(def), min: normZero(min), max: normZero(max) };
    }
  }

  // tip
  let tip: RasterBrushTipV1 | null = null;
  if (!isRecord(raw.tip)) {
    issues.push({ path: 'tip', message: 'tip must be an object' });
  } else {
    const kind = raw.tip.kind;
    const anchor = validateAnchor(raw.tip.anchor, 'tip.anchor', issues);
    if (!isFiniteInRange(raw.tip.angleDeg, 0, 360, true)) {
      issues.push({ path: 'tip.angleDeg', message: 'tip.angleDeg must be in [0, 360)' });
    }
    if (typeof raw.tip.antiAlias !== 'boolean') {
      issues.push({ path: 'tip.antiAlias', message: 'tip.antiAlias must be boolean' });
    }
    const mirrorX = validateOptionalBool(raw.tip.mirrorX, 'tip.mirrorX', issues);
    const mirrorY = validateOptionalBool(raw.tip.mirrorY, 'tip.mirrorY', issues);
    const lightnessMap = validateOptionalBool(raw.tip.lightnessMap, 'tip.lightnessMap', issues);
    const lightnessStrength = validateOptionalNumInRange(raw.tip.lightnessStrength, 'tip.lightnessStrength', 0, 1, issues);
    const brightness = validateOptionalNumInRange(raw.tip.brightness, 'tip.brightness', -1, 1, issues);
    const contrast = validateOptionalNumInRange(raw.tip.contrast, 'tip.contrast', -1, 1, issues);
    const colorAsMask = validateOptionalBool(raw.tip.colorAsMask, 'tip.colorAsMask', issues);
    const tipExtra = {
      ...(mirrorX !== undefined ? { mirrorX } : {}),
      ...(mirrorY !== undefined ? { mirrorY } : {}),
      ...(lightnessMap !== undefined ? { lightnessMap } : {}),
      ...(lightnessStrength !== undefined ? { lightnessStrength } : {}),
      ...(brightness !== undefined ? { brightness } : {}),
      ...(contrast !== undefined ? { contrast } : {}),
      ...(colorAsMask !== undefined ? { colorAsMask } : {}),
    };
    const tipExtraOk =
      (raw.tip.mirrorX === undefined || mirrorX !== undefined)
      && (raw.tip.mirrorY === undefined || mirrorY !== undefined)
      && (raw.tip.lightnessMap === undefined || lightnessMap !== undefined)
      && (raw.tip.lightnessStrength === undefined || lightnessStrength !== undefined)
      && (raw.tip.brightness === undefined || brightness !== undefined)
      && (raw.tip.contrast === undefined || contrast !== undefined)
      && (raw.tip.colorAsMask === undefined || colorAsMask !== undefined);
    if (kind === 'procedural') {
      if (typeof raw.tip.shape !== 'string' || !PROCEDURAL_SHAPES.has(raw.tip.shape)) {
        issues.push({ path: 'tip.shape', message: 'tip.shape must be circle, ellipse, or square' });
      }
      if (!isFiniteInRange(raw.tip.hardness, 0, 1)) {
        issues.push({ path: 'tip.hardness', message: 'tip.hardness must be in [0, 1]' });
      }
      if (!isFiniteInRange(raw.tip.aspect, 0.05, 1)) {
        issues.push({ path: 'tip.aspect', message: 'tip.aspect must be in [0.05, 1]' });
      }
      let falloffOk = true;
      if (raw.tip.falloff !== undefined && (typeof raw.tip.falloff !== 'string' || !PROCEDURAL_FALLOFFS.has(raw.tip.falloff))) {
        issues.push({ path: 'tip.falloff', message: 'tip.falloff must be smoothstep, default, gauss, or soft' });
        falloffOk = false;
      }
      const fadeX = validateOptionalNumInRange(raw.tip.fadeX, 'tip.fadeX', 0, 1, issues);
      const fadeY = validateOptionalNumInRange(raw.tip.fadeY, 'tip.fadeY', 0, 1, issues);
      let spikesOk = true;
      if (raw.tip.spikes !== undefined && (typeof raw.tip.spikes !== 'number' || !Number.isInteger(raw.tip.spikes) || raw.tip.spikes < 2 || raw.tip.spikes > 20)) {
        issues.push({ path: 'tip.spikes', message: 'tip.spikes must be an integer in [2, 20]' });
        spikesOk = false;
      }
      const softnessCurve = raw.tip.softnessCurve !== undefined
        ? validateCurve(raw.tip.softnessCurve, 'tip.softnessCurve', 0, 1, issues)
        : undefined;
      const density = validateOptionalNumInRange(raw.tip.density, 'tip.density', 0.01, 1, issues);
      const randomness = validateOptionalNumInRange(raw.tip.randomness, 'tip.randomness', 0, 1, issues);

      if (
        anchor
        && tipExtraOk
        && isFiniteInRange(raw.tip.angleDeg, 0, 360, true)
        && typeof raw.tip.antiAlias === 'boolean'
        && typeof raw.tip.shape === 'string' && PROCEDURAL_SHAPES.has(raw.tip.shape)
        && isFiniteInRange(raw.tip.hardness, 0, 1)
        && isFiniteInRange(raw.tip.aspect, 0.05, 1)
        && falloffOk
        && (raw.tip.fadeX === undefined || fadeX !== undefined)
        && (raw.tip.fadeY === undefined || fadeY !== undefined)
        && spikesOk
        && (raw.tip.softnessCurve === undefined || softnessCurve !== null)
        && (raw.tip.density === undefined || density !== undefined)
        && (raw.tip.randomness === undefined || randomness !== undefined)
      ) {
        tip = {
          kind: 'procedural',
          shape: raw.tip.shape as ProceduralTipShape,
          hardness: normZero(raw.tip.hardness),
          ...(raw.tip.falloff !== undefined ? { falloff: raw.tip.falloff as ProceduralTipFalloff } : {}),
          ...(fadeX !== undefined ? { fadeX } : {}),
          ...(fadeY !== undefined ? { fadeY } : {}),
          ...(raw.tip.spikes !== undefined ? { spikes: raw.tip.spikes as number } : {}),
          ...(softnessCurve ? { softnessCurve } : {}),
          ...(density !== undefined ? { density } : {}),
          ...(randomness !== undefined ? { randomness } : {}),
          aspect: normZero(raw.tip.aspect),
          angleDeg: normZero(raw.tip.angleDeg),
          anchor,
          antiAlias: raw.tip.antiAlias,
          ...tipExtra,
        };
      }
    } else if (kind === 'bitmap') {
      if (typeof raw.tip.assetHash !== 'string' || !SHA256_RE.test(raw.tip.assetHash)) {
        issues.push({ path: 'tip.assetHash', message: 'tip.assetHash must be a 64-char lowercase SHA-256 hex string' });
      }
      if (typeof raw.tip.colorMode !== 'string' || !TIP_COLOR_MODES.has(raw.tip.colorMode)) {
        issues.push({ path: 'tip.colorMode', message: 'tip.colorMode must be alpha or rgba' });
      }
      if (!isFiniteInRange(raw.tip.aspect, 0.05, 1)) {
        issues.push({ path: 'tip.aspect', message: 'tip.aspect must be in [0.05, 1]' });
      }
      if (
        anchor
        && tipExtraOk
        && isFiniteInRange(raw.tip.angleDeg, 0, 360, true)
        && typeof raw.tip.antiAlias === 'boolean'
        && typeof raw.tip.assetHash === 'string' && SHA256_RE.test(raw.tip.assetHash)
        && typeof raw.tip.colorMode === 'string' && TIP_COLOR_MODES.has(raw.tip.colorMode)
        && isFiniteInRange(raw.tip.aspect, 0.05, 1)
      ) {
        tip = {
          kind: 'bitmap',
          assetHash: raw.tip.assetHash,
          colorMode: raw.tip.colorMode as TipColorMode,
          aspect: normZero(raw.tip.aspect),
          angleDeg: normZero(raw.tip.angleDeg),
          anchor,
          antiAlias: raw.tip.antiAlias,
          ...tipExtra,
        };
      }
    } else if (kind === 'pipe') {
      if (typeof raw.tip.assetHash !== 'string' || !SHA256_RE.test(raw.tip.assetHash)) {
        issues.push({ path: 'tip.assetHash', message: 'tip.assetHash must be a 64-char lowercase SHA-256 hex string' });
      }
      if (
        typeof raw.tip.frameCount !== 'number'
        || !Number.isInteger(raw.tip.frameCount)
        || raw.tip.frameCount < 1
        || raw.tip.frameCount > MAX_PIPE_FRAME_COUNT
      ) {
        issues.push({ path: 'tip.frameCount', message: `tip.frameCount must be an integer in 1..${MAX_PIPE_FRAME_COUNT}` });
      }
      if (typeof raw.tip.select !== 'string' || !PIPE_SELECTORS.has(raw.tip.select)) {
        issues.push({ path: 'tip.select', message: `unsupported pipe selector: ${String(raw.tip.select)}` });
      }
      if (typeof raw.tip.colorMode !== 'string' || !TIP_COLOR_MODES.has(raw.tip.colorMode)) {
        issues.push({ path: 'tip.colorMode', message: 'tip.colorMode must be alpha or rgba' });
      }
      const hasAspect = raw.tip.aspect !== undefined;
      if (hasAspect && !isFiniteInRange(raw.tip.aspect, 0.05, 1)) {
        issues.push({ path: 'tip.aspect', message: 'tip.aspect must be in [0.05, 1]' });
      }
      let axes: PipeAxisV1[] | undefined;
      let axesOk = true;
      if (raw.tip.axes !== undefined) {
        if (!Array.isArray(raw.tip.axes) || raw.tip.axes.length === 0 || raw.tip.axes.length > 4) {
          issues.push({ path: 'tip.axes', message: 'tip.axes must have 1..4 entries' });
          axesOk = false;
        } else {
          axes = [];
          for (let ai = 0; ai < raw.tip.axes.length; ai++) {
            const ax = raw.tip.axes[ai];
            if (!isRecord(ax) || typeof ax.rank !== 'number' || !Number.isInteger(ax.rank) || ax.rank < 1 || ax.rank > MAX_PIPE_FRAME_COUNT || typeof ax.select !== 'string' || !PIPE_SELECTORS.has(ax.select)) {
              issues.push({ path: `tip.axes[${ai}]`, message: 'invalid pipe axis rank or select' });
              axesOk = false;
            } else {
              axes.push({ rank: ax.rank, select: ax.select as PipeSelector });
            }
          }
        }
      }
      if (
        anchor
        && tipExtraOk
        && axesOk
        && isFiniteInRange(raw.tip.angleDeg, 0, 360, true)
        && typeof raw.tip.antiAlias === 'boolean'
        && typeof raw.tip.assetHash === 'string' && SHA256_RE.test(raw.tip.assetHash)
        && typeof raw.tip.frameCount === 'number' && Number.isInteger(raw.tip.frameCount)
        && raw.tip.frameCount >= 1 && raw.tip.frameCount <= MAX_PIPE_FRAME_COUNT
        && typeof raw.tip.select === 'string' && PIPE_SELECTORS.has(raw.tip.select)
        && typeof raw.tip.colorMode === 'string' && TIP_COLOR_MODES.has(raw.tip.colorMode)
        && (!hasAspect || isFiniteInRange(raw.tip.aspect, 0.05, 1))
      ) {
        tip = {
          kind: 'pipe',
          assetHash: raw.tip.assetHash,
          frameCount: raw.tip.frameCount,
          select: raw.tip.select as PipeSelector,
          ...(axes ? { axes } : {}),
          colorMode: raw.tip.colorMode as TipColorMode,
          ...(hasAspect ? { aspect: normZero(raw.tip.aspect as number) } : {}),
          angleDeg: normZero(raw.tip.angleDeg),
          anchor,
          antiAlias: raw.tip.antiAlias,
          ...tipExtra,
        };
      }
    } else {
      issues.push({ path: 'tip.kind', message: `unknown tip kind: ${String(kind)}` });
    }
  }

  // stroke
  let stroke: RasterBrushStrokeV1 | null = null;
  if (!isRecord(raw.stroke)) {
    issues.push({ path: 'stroke', message: 'stroke must be an object' });
  } else {
    if (!isFiniteInRange(raw.stroke.spacing, 0.02, 5.0)) {
      issues.push({ path: 'stroke.spacing', message: 'stroke.spacing must be in [0.02, 5.0]' });
    }
    const minSpacingPx = validateOptionalNumInRange(raw.stroke.minSpacingPx, 'stroke.minSpacingPx', 0.25, MAX_RASTER_BRUSH_SIZE_LOGICAL, issues);
    if (!isFiniteInRange(raw.stroke.scatterRadius, 0, 10)) {
      issues.push({ path: 'stroke.scatterRadius', message: 'stroke.scatterRadius must be in [0, 10]' });
    }
    if (typeof raw.stroke.rotationMode !== 'string' || !ROTATION_MODES.has(raw.stroke.rotationMode)) {
      issues.push({ path: 'stroke.rotationMode', message: 'stroke.rotationMode must be fixed, follow, or random' });
    }
    if (!isFiniteInRange(raw.stroke.rotationJitterDeg, 0, 360)) {
      issues.push({ path: 'stroke.rotationJitterDeg', message: 'stroke.rotationJitterDeg must be in [0, 360]' });
    }
    if (typeof raw.stroke.stabilizer !== 'string' || !STABILIZER_MODES.has(raw.stroke.stabilizer)) {
      issues.push({ path: 'stroke.stabilizer', message: 'stroke.stabilizer must be none or ema' });
    }
    const hasStabStrength = raw.stroke.stabilizerStrength !== undefined;
    if (hasStabStrength && !isFiniteInRange(raw.stroke.stabilizerStrength, 0, 1)) {
      issues.push({ path: 'stroke.stabilizerStrength', message: 'stroke.stabilizerStrength must be in [0, 1]' });
    }
    const scatterAxisX = validateOptionalBool(raw.stroke.scatterAxisX, 'stroke.scatterAxisX', issues);
    const scatterAxisY = validateOptionalBool(raw.stroke.scatterAxisY, 'stroke.scatterAxisY', issues);
    const penTiltRotation = validateOptionalBool(raw.stroke.penTiltRotation, 'stroke.penTiltRotation', issues);
    const penTwistRotation = validateOptionalBool(raw.stroke.penTwistRotation, 'stroke.penTwistRotation', issues);

    let autoSpacing: RasterBrushAutoSpacingV1 | undefined;
    let autoSpacingOk = true;
    if (raw.stroke.autoSpacing !== undefined) {
      if (!isRecord(raw.stroke.autoSpacing)) {
        issues.push({ path: 'stroke.autoSpacing', message: 'stroke.autoSpacing must be an object' });
        autoSpacingOk = false;
      } else {
        const enabled = validateOptionalBool(raw.stroke.autoSpacing.enabled, 'stroke.autoSpacing.enabled', issues);
        const coeff = validateOptionalNumInRange(raw.stroke.autoSpacing.coeff, 'stroke.autoSpacing.coeff', 0.01, 10, issues);
        const isotropic = validateOptionalBool(raw.stroke.autoSpacing.isotropic, 'stroke.autoSpacing.isotropic', issues);
        if (enabled === undefined || coeff === undefined || (raw.stroke.autoSpacing.isotropic !== undefined && isotropic === undefined)) {
          autoSpacingOk = false;
        } else {
          autoSpacing = { enabled, coeff, ...(isotropic !== undefined ? { isotropic } : {}) };
        }
      }
    }

    let drawingAngle: RasterBrushDrawingAngleV1 | undefined;
    let drawingAngleOk = true;
    if (raw.stroke.drawingAngle !== undefined) {
      if (!isRecord(raw.stroke.drawingAngle)) {
        issues.push({ path: 'stroke.drawingAngle', message: 'stroke.drawingAngle must be an object' });
        drawingAngleOk = false;
      } else {
        const offsetDeg = validateOptionalNumInRange(raw.stroke.drawingAngle.offsetDeg, 'stroke.drawingAngle.offsetDeg', -360, 360, issues);
        const locked = validateOptionalBool(raw.stroke.drawingAngle.locked, 'stroke.drawingAngle.locked', issues);
        const fanCorners = validateOptionalBool(raw.stroke.drawingAngle.fanCorners, 'stroke.drawingAngle.fanCorners', issues);
        const fanCornersStepDeg = validateOptionalNumInRange(raw.stroke.drawingAngle.fanCornersStepDeg, 'stroke.drawingAngle.fanCornersStepDeg', 1, 180, issues);
        if (
          (raw.stroke.drawingAngle.offsetDeg !== undefined && offsetDeg === undefined)
          || (raw.stroke.drawingAngle.locked !== undefined && locked === undefined)
          || (raw.stroke.drawingAngle.fanCorners !== undefined && fanCorners === undefined)
          || (raw.stroke.drawingAngle.fanCornersStepDeg !== undefined && fanCornersStepDeg === undefined)
        ) {
          drawingAngleOk = false;
        } else {
          drawingAngle = {
            ...(offsetDeg !== undefined ? { offsetDeg } : {}),
            ...(locked !== undefined ? { locked } : {}),
            ...(fanCorners !== undefined ? { fanCorners } : {}),
            ...(fanCornersStepDeg !== undefined ? { fanCornersStepDeg } : {}),
          };
        }
      }
    }

    let airbrush: RasterBrushAirbrushV1 | undefined;
    let airbrushOk = true;
    if (raw.stroke.airbrush !== undefined) {
      if (!isRecord(raw.stroke.airbrush)) {
        issues.push({ path: 'stroke.airbrush', message: 'stroke.airbrush must be an object' });
        airbrushOk = false;
      } else {
        const rateHz = validateOptionalNumInRange(raw.stroke.airbrush.rateHz, 'stroke.airbrush.rateHz', 0.1, 100, issues);
        const ignoreSpacing = validateOptionalBool(raw.stroke.airbrush.ignoreSpacing, 'stroke.airbrush.ignoreSpacing', issues);
        if (rateHz === undefined || (raw.stroke.airbrush.ignoreSpacing !== undefined && ignoreSpacing === undefined)) {
          airbrushOk = false;
        } else {
          airbrush = { rateHz, ...(ignoreSpacing !== undefined ? { ignoreSpacing } : {}) };
        }
      }
    }

    if (
      isFiniteInRange(raw.stroke.spacing, 0.02, 5.0)
      && isFiniteInRange(raw.stroke.scatterRadius, 0, 10)
      && typeof raw.stroke.rotationMode === 'string' && ROTATION_MODES.has(raw.stroke.rotationMode)
      && isFiniteInRange(raw.stroke.rotationJitterDeg, 0, 360)
      && typeof raw.stroke.stabilizer === 'string' && STABILIZER_MODES.has(raw.stroke.stabilizer)
      && (!hasStabStrength || isFiniteInRange(raw.stroke.stabilizerStrength, 0, 1))
      && autoSpacingOk
      && drawingAngleOk
      && airbrushOk
      && (raw.stroke.scatterAxisX === undefined || scatterAxisX !== undefined)
      && (raw.stroke.scatterAxisY === undefined || scatterAxisY !== undefined)
    ) {
      stroke = {
        spacing: normZero(raw.stroke.spacing),
        ...(minSpacingPx !== undefined ? { minSpacingPx } : {}),
        scatterRadius: normZero(raw.stroke.scatterRadius),
        rotationMode: raw.stroke.rotationMode as RotationMode,
        rotationJitterDeg: normZero(raw.stroke.rotationJitterDeg),
        ...(penTiltRotation !== undefined ? { penTiltRotation } : {}),
        ...(penTwistRotation !== undefined ? { penTwistRotation } : {}),
        stabilizer: raw.stroke.stabilizer as StabilizerMode,
        ...(hasStabStrength ? { stabilizerStrength: normZero(raw.stroke.stabilizerStrength as number) } : {}),
        ...(autoSpacing ? { autoSpacing } : {}),
        ...(scatterAxisX !== undefined ? { scatterAxisX } : {}),
        ...(scatterAxisY !== undefined ? { scatterAxisY } : {}),
        ...(drawingAngle ? { drawingAngle } : {}),
        ...(airbrush ? { airbrush } : {}),
      };
    }
  }

  // paint
  let paint: RasterBrushPaintV1 | null = null;
  if (!isRecord(raw.paint)) {
    issues.push({ path: 'paint', message: 'paint must be an object' });
  } else {
    if (typeof raw.paint.mode !== 'string' || !PAINT_MODES.has(raw.paint.mode)) {
      issues.push({ path: 'paint.mode', message: 'paint.mode must be build-up or wash' });
    }
    if (typeof raw.paint.op !== 'string' || !PAINT_OPS.has(raw.paint.op)) {
      issues.push({ path: 'paint.op', message: 'paint.op must be normal, erase, or blur' });
    }
    if (!isFiniteInRange(raw.paint.opacity, 0.01, 1)) {
      issues.push({ path: 'paint.opacity', message: 'paint.opacity must be in [0.01, 1]' });
    }
    if (!isFiniteInRange(raw.paint.flow, 0.01, 1)) {
      issues.push({ path: 'paint.flow', message: 'paint.flow must be in [0.01, 1]' });
    }
    const blendOpOk = raw.paint.blendOp === undefined || (typeof raw.paint.blendOp === 'string' && PAINT_BLEND_OPS.has(raw.paint.blendOp));
    if (!blendOpOk) {
      issues.push({ path: 'paint.blendOp', message: `unsupported paint.blendOp: ${String(raw.paint.blendOp)}` });
    }
    if (raw.paint.washAccumulation !== undefined && (raw.paint.mode !== 'wash' || raw.paint.washAccumulation !== 'max')) {
      issues.push({ path: 'paint.washAccumulation', message: 'washAccumulation must be max in wash mode' });
    }
    const blurColor = validateOptionalNumInRange(raw.paint.blurColor, 'paint.blurColor', 0, 1, issues);
    if (blurColor !== undefined && raw.paint.op !== 'blur') {
      issues.push({ path: 'paint.blurColor', message: 'blurColor requires the blur operation' });
    }
    if (
      typeof raw.paint.mode === 'string' && PAINT_MODES.has(raw.paint.mode)
      && typeof raw.paint.op === 'string' && PAINT_OPS.has(raw.paint.op)
      && isFiniteInRange(raw.paint.opacity, 0.01, 1)
      && isFiniteInRange(raw.paint.flow, 0.01, 1)
      && blendOpOk
    ) {
      paint = {
        mode: raw.paint.mode as DabPaintMode,
        op: raw.paint.op as DabPaintOp,
        opacity: normZero(raw.paint.opacity),
        flow: normZero(raw.paint.flow),
        ...(raw.paint.washAccumulation === 'max' ? { washAccumulation: 'max' } : {}),
        ...(blurColor !== undefined ? { blurColor } : {}),
        ...(raw.paint.blendOp !== undefined ? { blendOp: raw.paint.blendOp as BrushPaintBlendOp } : {}),
      };
    }
  }

  // dynamics
  let dynamics: RasterBrushDynamicsV1 | undefined;
  if (raw.dynamics !== undefined) {
    if (!isRecord(raw.dynamics)) {
      issues.push({ path: 'dynamics', message: 'dynamics must be an object' });
    } else {
      const parsed: Record<string, MultiplicativeDynamicsChannel | AdditiveDynamicsChannel> = {};
      const multKeys: readonly [keyof RasterBrushDynamicsV1, number][] = [
        ['size', 0],
        ['opacity', 0],
        ['flow', 0],
        ['blurColor', 0],
        ['spacing', 0],
        ['sharpness', 0],
        ['ratio', 0],
        ['softness', 0],
        ['mirror', 0],
        ['rotation', 0],
        ['textureStrength', 0],
        ['rate', 0],
        ['hue', 0],
        ['saturation', 0],
        ['value', 0],
        ['darken', 0],
      ];
      for (const [key, yMin] of multKeys) {
        if (raw.dynamics[key] !== undefined) {
          const ch = validateChannel(raw.dynamics[key], `dynamics.${key}`, false, yMin, issues, key === 'size');
          if (ch) parsed[key] = ch as MultiplicativeDynamicsChannel;
        }
      }
      if (raw.dynamics.angle !== undefined) {
        const ch = validateChannel(raw.dynamics.angle, 'dynamics.angle', true, -1, issues);
        if (ch) parsed.angle = ch as AdditiveDynamicsChannel;
      }
      if (raw.dynamics.scatter !== undefined) {
        const ch = validateChannel(raw.dynamics.scatter, 'dynamics.scatter', true, 0, issues);
        if (ch) parsed.scatter = ch as AdditiveDynamicsChannel;
      }
      if (Object.keys(parsed).length > 0) {
        dynamics = parsed as RasterBrushDynamicsV1;
      }
    }
  }

  let sharpness: RasterBrushSharpnessV1 | undefined;
  if (raw.sharpness !== undefined) {
    if (!isRecord(raw.sharpness)) {
      issues.push({ path: 'sharpness', message: 'sharpness must be an object' });
    } else {
      const softness = validateOptionalNumInRange(raw.sharpness.softness, 'sharpness.softness', 0, 100, issues);
      const alignOutline = validateOptionalBool(raw.sharpness.alignOutline, 'sharpness.alignOutline', issues);
      const threshold = validateOptionalNumInRange(raw.sharpness.threshold, 'sharpness.threshold', 0, 1, issues);
      if (
        softness !== undefined
        && alignOutline !== undefined
        && (raw.sharpness.threshold === undefined || threshold !== undefined)
      ) {
        sharpness = { softness, alignOutline, ...(threshold !== undefined ? { threshold } : {}) };
      }
    }
  }

  let texture: RasterBrushTextureV1 | undefined;
  if (raw.texture !== undefined && depth === 0) {
    if (!isRecord(raw.texture)) {
      issues.push({ path: 'texture', message: 'texture must be an object' });
    } else {
      const t = raw.texture;
      const hashOk = typeof t.assetHash === 'string' && SHA256_RE.test(t.assetHash);
      if (!hashOk) issues.push({ path: 'texture.assetHash', message: 'texture.assetHash must be a 64-char SHA-256 hex string' });
      const modeOk = typeof t.mode === 'string' && TEXTURE_BLEND_MODES.has(t.mode);
      if (!modeOk) issues.push({ path: 'texture.mode', message: `unsupported texture.mode: ${String(t.mode)}` });
      const scale = validateOptionalNumInRange(t.scale, 'texture.scale', 0.01, 20, issues);
      const strength = validateOptionalNumInRange(t.strength, 'texture.strength', 0, 1, issues);
      const brightness = validateOptionalNumInRange(t.brightness, 'texture.brightness', -1, 1, issues);
      const contrast = validateOptionalNumInRange(t.contrast, 'texture.contrast', 0, 5, issues);
      const neutralPoint = validateOptionalNumInRange(t.neutralPoint, 'texture.neutralPoint', 0, 1, issues);
      const invert = validateOptionalBool(t.invert, 'texture.invert', issues);
      const cutoffPolicyOk = t.cutoffPolicy === 0 || t.cutoffPolicy === 1 || t.cutoffPolicy === 2;
      if (!cutoffPolicyOk) issues.push({ path: 'texture.cutoffPolicy', message: 'texture.cutoffPolicy must be 0, 1, or 2' });
      const cutoffLeft = validateOptionalNumInRange(t.cutoffLeft, 'texture.cutoffLeft', 0, 255, issues);
      const cutoffRight = validateOptionalNumInRange(t.cutoffRight, 'texture.cutoffRight', 0, 255, issues);
      const offsetX = validateOptionalNumInRange(t.offsetX, 'texture.offsetX', -10000, 10000, issues);
      const offsetY = validateOptionalNumInRange(t.offsetY, 'texture.offsetY', -10000, 10000, issues);
      const randomOffsetX = validateOptionalBool(t.randomOffsetX, 'texture.randomOffsetX', issues);
      const randomOffsetY = validateOptionalBool(t.randomOffsetY, 'texture.randomOffsetY', issues);
      const softTexturing = validateOptionalBool(t.softTexturing, 'texture.softTexturing', issues);
      if (
        hashOk && modeOk && scale !== undefined && brightness !== undefined && contrast !== undefined
        && neutralPoint !== undefined && invert !== undefined && cutoffPolicyOk
        && cutoffLeft !== undefined && cutoffRight !== undefined && offsetX !== undefined && offsetY !== undefined
        && randomOffsetX !== undefined && randomOffsetY !== undefined
        && (t.softTexturing === undefined || softTexturing !== undefined)
      ) {
        texture = {
          assetHash: t.assetHash as string,
          mode: t.mode as TextureBlendMode,
          ...(strength !== undefined ? { strength } : {}),
          scale,
          brightness,
          contrast,
          neutralPoint,
          invert,
          cutoffPolicy: t.cutoffPolicy as 0 | 1 | 2,
          cutoffLeft,
          cutoffRight,
          offsetX,
          offsetY,
          randomOffsetX,
          randomOffsetY,
          ...(softTexturing !== undefined ? { softTexturing } : {}),
        };
      }
    }
  }

  let maskingBrush: RasterBrushMaskingV1 | undefined;
  if (raw.maskingBrush !== undefined && depth === 0) {
    if (!isRecord(raw.maskingBrush)) {
      issues.push({ path: 'maskingBrush', message: 'maskingBrush must be an object' });
    } else {
      const m = raw.maskingBrush;
      const compOk = typeof m.compositeOp === 'string' && MASKING_COMPOSITE_OPS.has(m.compositeOp);
      if (!compOk) issues.push({ path: 'maskingBrush.compositeOp', message: `unsupported maskingBrush.compositeOp: ${String(m.compositeOp)}` });
      const useMasterSize = validateOptionalBool(m.useMasterSize, 'maskingBrush.useMasterSize', issues);
      const masterSizeCoeff = validateOptionalNumInRange(m.masterSizeCoeff, 'maskingBrush.masterSizeCoeff', 0.01, 10, issues);
      const innerRes = validatePresetBodyInternal(m.preset, depth + 1);
      if (!innerRes.ok) {
        for (const iss of innerRes.issues) {
          issues.push({
            path: iss.path ? `maskingBrush.preset.${iss.path}` : 'maskingBrush.preset',
            message: iss.message,
          });
        }
      }
      if (compOk && useMasterSize !== undefined && masterSizeCoeff !== undefined && innerRes.ok) {
        maskingBrush = {
          compositeOp: m.compositeOp as MaskingCompositeOp,
          useMasterSize,
          masterSizeCoeff,
          preset: innerRes.value,
        };
      }
    }
  }

  if (raw.curveInterpolation !== undefined && (typeof raw.curveInterpolation !== 'string' || !CURVE_INTERPOLATIONS.has(raw.curveInterpolation))) {
    issues.push({ path: 'curveInterpolation', message: 'curveInterpolation must be linear or cubic' });
  }
  if (raw.strengthMode !== undefined && (typeof raw.strengthMode !== 'string' || !STRENGTH_MODES.has(raw.strengthMode))) {
    issues.push({ path: 'strengthMode', message: 'strengthMode must be blend or scale' });
  }
  const velocityNormPxPerMs = validateOptionalNumInRange(raw.velocityNormPxPerMs, 'velocityNormPxPerMs', 0.1, 200, issues);

  if (paint?.op === 'blur') {
    if (paint.mode !== 'build-up' || paint.blendOp !== undefined) {
      issues.push({ path: 'paint', message: 'blur requires build-up mode without a blend operation' });
    }
    if (tip?.kind !== 'procedural' || tip.shape !== 'circle' || tip.aspect !== 1
      || tip.anchor[0] !== 0.5 || tip.anchor[1] !== 0.5 || (tip.spikes ?? 2) > 2
      || (tip.falloff !== undefined && tip.falloff !== 'smoothstep')
      || tip.fadeX !== undefined || tip.fadeY !== undefined || (tip.density ?? 1) !== 1 || (tip.randomness ?? 0) !== 0) {
      issues.push({ path: 'tip', message: 'blur requires a centered round tip with smoothstep falloff' });
    }
    if (depth > 0 || sharpness || texture || maskingBrush) {
      issues.push({ path: 'paint.op', message: 'blur does not support sharpness, texture, or masking' });
    }
    if (dynamics && Object.keys(dynamics).some((key) => !['size', 'opacity', 'flow', 'blurColor', 'spacing', 'scatter', 'rate'].includes(key))) {
      issues.push({ path: 'dynamics', message: 'blur supports size, opacity, flow, blurColor, spacing, scatter, and rate dynamics' });
    }
  }
  if (dynamics?.blurColor && (paint?.op !== 'blur' || paint.blurColor === undefined)) {
    issues.push({ path: 'dynamics.blurColor', message: 'blurColor dynamics require paint.blurColor' });
  }

  if (issues.length > 0 || !size || !tip || !stroke || !paint) {
    return { ok: false, issues };
  }

  // Older editors reject engine 2 instead of dropping these rendering parameters.
  const needsEngine2 = raw.engineVersion === RASTER_BRUSH_ENGINE_VERSION
    || stroke.minSpacingPx !== undefined || stroke.penTiltRotation || stroke.penTwistRotation
    || paint.washAccumulation !== undefined || paint.blurColor !== undefined
    || texture?.strength !== undefined || dynamics?.blurColor !== undefined
    || dynamics?.size?.bindings.some((binding) => binding.outputScale !== undefined)
    || maskingBrush?.preset.engineVersion === RASTER_BRUSH_ENGINE_VERSION;
  const value: RasterBrushPresetBodyV1 = {
    schema: RASTER_BRUSH_SCHEMA_VERSION,
    id: raw.id as string,
    engine: RASTER_BRUSH_ENGINE,
    engineVersion: needsEngine2 ? RASTER_BRUSH_ENGINE_VERSION : 1,
    name: raw.name as string,
    size,
    tip,
    stroke,
    paint,
    ...(dynamics ? { dynamics } : {}),
    ...(sharpness ? { sharpness } : {}),
    ...(texture ? { texture } : {}),
    ...(maskingBrush ? { maskingBrush } : {}),
    ...(raw.curveInterpolation !== undefined ? { curveInterpolation: raw.curveInterpolation as CurveInterpolation } : {}),
    ...(raw.strengthMode !== undefined ? { strengthMode: raw.strengthMode as DynamicsStrengthMode } : {}),
    ...(velocityNormPxPerMs !== undefined ? { velocityNormPxPerMs } : {}),
  };
  return { ok: true, value };
}

/**
 * Canonical JSON serialization for preset bodies: sorts object keys by UTF-16
 * code units, omits undefined properties, normalizes -0 -> 0, and rejects
 * NaN / Infinity / unsupported types.
 */
export function canonicalizePresetJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`canonical preset JSON forbids non-finite number: ${value}`);
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalizePresetJson(item)).join(',') + ']';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
    const members = keys.map((k) => JSON.stringify(k) + ':' + canonicalizePresetJson(record[k]));
    return '{' + members.join(',') + '}';
  }
  throw new TypeError(`unsupported type in canonical preset JSON: ${typeof value}`);
}

/**
 * Deterministic source-namespaced brush ID (`<source>:<ownerId>/<originId>`).
 * Keeps catalog and plugin presets isolated from built-ins and each other,
 * while staying within the 128-character schema ceiling.
 */
export function namespacedBrushId(
  source: 'catalog' | 'plugin',
  ownerId: string,
  originId: string,
): string {
  const full = `${source}:${ownerId}/${originId}`;
  if (full.length <= 128) return full;
  let h = 2166136261;
  for (let i = 0; i < full.length; i++) {
    h ^= full.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const suffix = (h >>> 0).toString(16).padStart(8, '0');
  return `${full.slice(0, 119)}-${suffix}`;
}

/** Returns the unique SHA-256 asset hashes directly referenced by a preset body, sorted. */
export function referencedAssetHashes(body: RasterBrushPresetBodyV1): string[] {
  const hashes = new Set<string>();
  if (body.tip.kind === 'bitmap' || body.tip.kind === 'pipe') {
    hashes.add(body.tip.assetHash);
  }
  if (body.texture?.assetHash) {
    hashes.add(body.texture.assetHash);
  }
  const maskTip = body.maskingBrush?.preset.tip;
  if (maskTip && (maskTip.kind === 'bitmap' || maskTip.kind === 'pipe')) {
    hashes.add(maskTip.assetHash);
  }
  return [...hashes].sort();
}

/**
 * Non-cyclic content revision: SHA-256 over canonical JSON of the validated
 * preset body (strictly excluding `revision` and any UI/storage metadata)
 * followed by sorted unique SHA-256 asset hashes.
 */
export async function computePresetRevision(
  body: RasterBrushPresetBodyV1,
  assetHashes: readonly string[] = [],
): Promise<string> {
  const checked = validateRasterBrushPresetBodyV1(body);
  if (!checked.ok) {
    throw new Error(`Invalid raster brush preset body: ${checked.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  }
  const uniqueHashes = new Set<string>(referencedAssetHashes(checked.value));
  for (const hash of assetHashes) {
    if (!SHA256_RE.test(hash)) {
      throw new TypeError(`Invalid asset SHA-256 hash: ${hash}`);
    }
    uniqueHashes.add(hash);
  }
  const sortedHashes = [...uniqueHashes].sort();
  const payload = canonicalizePresetJson(checked.value) + '\n' + sortedHashes.join('\n');
  return sha256Hex(payload);
}
