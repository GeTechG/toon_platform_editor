import { sha256Hex } from '../format/hash';

export const RASTER_BRUSH_SCHEMA_VERSION = 1 as const;
export const RASTER_BRUSH_ENGINE = 'dab' as const;
export const RASTER_BRUSH_ENGINE_VERSION = 1 as const;

export const MAX_RASTER_BRUSH_SIZE_LOGICAL = 1024;
export const MIN_RASTER_BRUSH_SIZE_LOGICAL = 1;
export const MAX_PIPE_FRAME_COUNT = 32;
export const MIN_CURVE_POINTS = 2;
export const MAX_CURVE_POINTS = 16;
export const MAX_BINDINGS_PER_CHANNEL = 8;

const SHA256_RE = /^[0-9a-f]{64}$/;

export type ProceduralTipShape = 'circle' | 'ellipse' | 'square';
export type TipColorMode = 'alpha' | 'rgba';
export type PipeSelector = 'constant' | 'incremental' | 'random' | 'pressure' | 'velocity' | 'angular';
export type RotationMode = 'fixed' | 'follow' | 'random';
export type StabilizerMode = 'none' | 'ema';
export type DabPaintMode = 'build-up' | 'wash';
export type DabPaintOp = 'normal' | 'erase';
export type MultiplicativeCombine = 'multiply' | 'min' | 'max' | 'average';
export type AdditiveCombine = 'min' | 'max' | 'average';
export type DynamicsSensor = 'pressure' | 'velocity' | 'tiltMagnitude' | 'tiltAngle' | 'twist' | 'random' | 'distance';

export type CurvePoint = readonly [number, number];

export interface DynamicsBinding {
  readonly sensor: DynamicsSensor;
  readonly curve: readonly CurvePoint[];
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
  readonly spacing?: MultiplicativeDynamicsChannel;
  readonly angle?: AdditiveDynamicsChannel;
  readonly scatter?: AdditiveDynamicsChannel;
}

export interface ProceduralBrushTipV1 {
  readonly kind: 'procedural';
  readonly shape: ProceduralTipShape;
  readonly hardness: number;
  readonly aspect: number;
  readonly angleDeg: number;
  readonly anchor: readonly [number, number];
  readonly antiAlias: boolean;
}

export interface BitmapBrushTipV1 {
  readonly kind: 'bitmap';
  readonly assetHash: string;
  readonly colorMode: TipColorMode;
  readonly aspect: number;
  readonly angleDeg: number;
  readonly anchor: readonly [number, number];
  readonly antiAlias: boolean;
}

export interface PipeBrushTipV1 {
  readonly kind: 'pipe';
  readonly assetHash: string;
  readonly frameCount: number;
  readonly select: PipeSelector;
  readonly colorMode: TipColorMode;
  readonly aspect?: number;
  readonly angleDeg: number;
  readonly anchor: readonly [number, number];
  readonly antiAlias: boolean;
}

export type RasterBrushTipV1 = ProceduralBrushTipV1 | BitmapBrushTipV1 | PipeBrushTipV1;

export interface RasterBrushSizeV1 {
  readonly default: number;
  readonly min: number;
  readonly max: number;
}

export interface RasterBrushStrokeV1 {
  readonly spacing: number;
  readonly scatterRadius: number;
  readonly rotationMode: RotationMode;
  readonly rotationJitterDeg: number;
  readonly stabilizer: StabilizerMode;
  readonly stabilizerStrength?: number;
}

export interface RasterBrushPaintV1 {
  readonly mode: DabPaintMode;
  readonly op: DabPaintOp;
  readonly opacity: number;
  readonly flow: number;
}

export interface RasterBrushPresetBodyV1 {
  readonly schema: typeof RASTER_BRUSH_SCHEMA_VERSION;
  readonly id: string;
  readonly engine: typeof RASTER_BRUSH_ENGINE;
  readonly engineVersion: typeof RASTER_BRUSH_ENGINE_VERSION;
  readonly name: string;
  readonly size: RasterBrushSizeV1;
  readonly tip: RasterBrushTipV1;
  readonly stroke: RasterBrushStrokeV1;
  readonly paint: RasterBrushPaintV1;
  readonly dynamics?: RasterBrushDynamicsV1;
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
const TIP_COLOR_MODES = new Set<string>(['alpha', 'rgba']);
const PIPE_SELECTORS = new Set<string>(['constant', 'incremental', 'random', 'pressure', 'velocity', 'angular']);
const ROTATION_MODES = new Set<string>(['fixed', 'follow', 'random']);
const STABILIZER_MODES = new Set<string>(['none', 'ema']);
const PAINT_MODES = new Set<string>(['build-up', 'wash']);
const PAINT_OPS = new Set<string>(['normal', 'erase']);
const MULT_COMBINES = new Set<string>(['multiply', 'min', 'max', 'average']);
const ADD_COMBINES = new Set<string>(['min', 'max', 'average']);
const SENSORS = new Set<string>(['pressure', 'velocity', 'tiltMagnitude', 'tiltAngle', 'twist', 'random', 'distance']);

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
    if (!Array.isArray(pt) || pt.length !== 2) {
      issues.push({ path: `${path}[${i}]`, message: 'curve point must be [x, y]' });
      return null;
    }
    const [x, y] = pt;
    if (!isFiniteInRange(x, 0, 1) || !isFiniteInRange(y, yMin, yMax)) {
      issues.push({ path: `${path}[${i}]`, message: `curve point out of range x∈[0,1], y∈[${yMin},${yMax}]` });
      return null;
    }
    if (x < prevX) {
      issues.push({ path: `${path}[${i}]`, message: 'curve x coordinates must be monotonically non-decreasing' });
      return null;
    }
    prevX = x;
    out.push([normZero(x), normZero(y)]);
  }
  return out;
}

function validateChannel(
  raw: unknown,
  path: string,
  additive: boolean,
  yMin: number,
  issues: ValidationIssue[],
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
        : 'combine must be multiply, min, max, or average',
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
    if (typeof b.sensor === 'string' && SENSORS.has(b.sensor) && curve) {
      bindings.push({ sensor: b.sensor as DynamicsSensor, curve });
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
  const issues: ValidationIssue[] = [];
  if (!isRecord(raw)) {
    return { ok: false, issues: [{ path: '', message: 'preset must be an object' }] };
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
  if (raw.engineVersion !== RASTER_BRUSH_ENGINE_VERSION) {
    issues.push({ path: 'engineVersion', message: `engineVersion must be ${RASTER_BRUSH_ENGINE_VERSION}` });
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
      if (
        anchor
        && isFiniteInRange(raw.tip.angleDeg, 0, 360, true)
        && typeof raw.tip.antiAlias === 'boolean'
        && typeof raw.tip.shape === 'string' && PROCEDURAL_SHAPES.has(raw.tip.shape)
        && isFiniteInRange(raw.tip.hardness, 0, 1)
        && isFiniteInRange(raw.tip.aspect, 0.05, 1)
      ) {
        tip = {
          kind: 'procedural',
          shape: raw.tip.shape as ProceduralTipShape,
          hardness: normZero(raw.tip.hardness),
          aspect: normZero(raw.tip.aspect),
          angleDeg: normZero(raw.tip.angleDeg),
          anchor,
          antiAlias: raw.tip.antiAlias,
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
      if (
        anchor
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
          colorMode: raw.tip.colorMode as TipColorMode,
          ...(hasAspect ? { aspect: normZero(raw.tip.aspect as number) } : {}),
          angleDeg: normZero(raw.tip.angleDeg),
          anchor,
          antiAlias: raw.tip.antiAlias,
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
    if (
      isFiniteInRange(raw.stroke.spacing, 0.02, 5.0)
      && isFiniteInRange(raw.stroke.scatterRadius, 0, 10)
      && typeof raw.stroke.rotationMode === 'string' && ROTATION_MODES.has(raw.stroke.rotationMode)
      && isFiniteInRange(raw.stroke.rotationJitterDeg, 0, 360)
      && typeof raw.stroke.stabilizer === 'string' && STABILIZER_MODES.has(raw.stroke.stabilizer)
      && (!hasStabStrength || isFiniteInRange(raw.stroke.stabilizerStrength, 0, 1))
    ) {
      stroke = {
        spacing: normZero(raw.stroke.spacing),
        scatterRadius: normZero(raw.stroke.scatterRadius),
        rotationMode: raw.stroke.rotationMode as RotationMode,
        rotationJitterDeg: normZero(raw.stroke.rotationJitterDeg),
        stabilizer: raw.stroke.stabilizer as StabilizerMode,
        ...(hasStabStrength ? { stabilizerStrength: normZero(raw.stroke.stabilizerStrength as number) } : {}),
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
      issues.push({ path: 'paint.op', message: 'paint.op must be normal or erase' });
    }
    if (!isFiniteInRange(raw.paint.opacity, 0.01, 1)) {
      issues.push({ path: 'paint.opacity', message: 'paint.opacity must be in [0.01, 1]' });
    }
    if (!isFiniteInRange(raw.paint.flow, 0.01, 1)) {
      issues.push({ path: 'paint.flow', message: 'paint.flow must be in [0.01, 1]' });
    }
    if (
      typeof raw.paint.mode === 'string' && PAINT_MODES.has(raw.paint.mode)
      && typeof raw.paint.op === 'string' && PAINT_OPS.has(raw.paint.op)
      && isFiniteInRange(raw.paint.opacity, 0.01, 1)
      && isFiniteInRange(raw.paint.flow, 0.01, 1)
    ) {
      paint = {
        mode: raw.paint.mode as DabPaintMode,
        op: raw.paint.op as DabPaintOp,
        opacity: normZero(raw.paint.opacity),
        flow: normZero(raw.paint.flow),
      };
    }
  }

  // dynamics
  let dynamics: RasterBrushDynamicsV1 | undefined;
  if (raw.dynamics !== undefined) {
    if (!isRecord(raw.dynamics)) {
      issues.push({ path: 'dynamics', message: 'dynamics must be an object' });
    } else {
      const parsed: {
        size?: MultiplicativeDynamicsChannel;
        opacity?: MultiplicativeDynamicsChannel;
        flow?: MultiplicativeDynamicsChannel;
        spacing?: MultiplicativeDynamicsChannel;
        angle?: AdditiveDynamicsChannel;
        scatter?: AdditiveDynamicsChannel;
      } = {};
      if (raw.dynamics.size !== undefined) {
        const ch = validateChannel(raw.dynamics.size, 'dynamics.size', false, 0, issues);
        if (ch) parsed.size = ch as MultiplicativeDynamicsChannel;
      }
      if (raw.dynamics.opacity !== undefined) {
        if (paint?.mode === 'wash' || (isRecord(raw.paint) && raw.paint.mode === 'wash')) {
          issues.push({ path: 'dynamics.opacity', message: 'dynamics.opacity is forbidden when paint.mode is wash' });
        } else {
          const ch = validateChannel(raw.dynamics.opacity, 'dynamics.opacity', false, 0, issues);
          if (ch) parsed.opacity = ch as MultiplicativeDynamicsChannel;
        }
      }
      if (raw.dynamics.flow !== undefined) {
        const ch = validateChannel(raw.dynamics.flow, 'dynamics.flow', false, 0, issues);
        if (ch) parsed.flow = ch as MultiplicativeDynamicsChannel;
      }
      if (raw.dynamics.spacing !== undefined) {
        const ch = validateChannel(raw.dynamics.spacing, 'dynamics.spacing', false, 0, issues);
        if (ch) parsed.spacing = ch as MultiplicativeDynamicsChannel;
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
        dynamics = parsed;
      }
    }
  }

  if (issues.length > 0 || !size || !tip || !stroke || !paint) {
    return { ok: false, issues };
  }

  const value: RasterBrushPresetBodyV1 = {
    schema: RASTER_BRUSH_SCHEMA_VERSION,
    id: raw.id as string,
    engine: RASTER_BRUSH_ENGINE,
    engineVersion: RASTER_BRUSH_ENGINE_VERSION,
    name: raw.name as string,
    size,
    tip,
    stroke,
    paint,
    ...(dynamics ? { dynamics } : {}),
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
  if (body.tip.kind === 'bitmap' || body.tip.kind === 'pipe') {
    return [body.tip.assetHash];
  }
  return [];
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
