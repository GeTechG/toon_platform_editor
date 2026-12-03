import {
  MAX_RASTER_BRUSH_SIZE_LOGICAL,
  MIN_RASTER_BRUSH_SIZE_LOGICAL,
  type AdditiveCombine,
  type AdditiveDynamicsChannel,
  type BrushPaintBlendOp,
  type CurvePoint,
  type DabPaintMode,
  type DabPaintOp,
  type DynamicsBinding,
  type DynamicsSensor,
  type MaskingCompositeOp,
  type MultiplicativeCombine,
  type MultiplicativeDynamicsChannel,
  type PipeAxisV1,
  type PipeSelector,
  type ProceduralTipFalloff,
  type ProceduralTipShape,
  type RasterBrushAirbrushV1,
  type RasterBrushAutoSpacingV1,
  type RasterBrushDrawingAngleV1,
  type RasterBrushDynamicsV1,
  type RasterBrushMaskingV1,
  type RasterBrushPresetBodyV1,
  type RasterBrushSharpnessV1,
  type RasterBrushTextureV1,
  type RasterBrushTipV1,
  type RotationMode,
  type TextureBlendMode,
  type TipColorMode,
} from '../schema';
import { BrushImportError } from './limits';
import { clampNumber, makeBrushId, normalizeAngleDeg } from './png-tip';
import type { BrushImportStatus, ImportBrushItem, ImportedAsset } from './types';
import { parseXmlStrict, type XmlElement } from './xml';

export type ResolvedKritaTip =
  | {
      readonly kind: 'bitmap';
      readonly asset: ImportedAsset;
      readonly colorMode: TipColorMode;
      readonly width: number;
      readonly height: number;
      readonly aspect: number;
      readonly angleOffsetDeg: number;
      readonly defaultSpacing?: number;
      readonly previewPng?: Uint8Array;
    }
  | {
      readonly kind: 'pipe';
      readonly asset: ImportedAsset;
      readonly frameCount: number;
      readonly select: PipeSelector;
      readonly axes?: readonly PipeAxisV1[];
      readonly colorMode: TipColorMode;
      readonly width: number;
      readonly height: number;
      readonly aspect: number;
      readonly angleOffsetDeg: number;
      readonly defaultSpacing?: number;
      readonly previewPng?: Uint8Array;
    };

export interface KritaTipResolution {
  readonly status: 'none' | 'resolved' | 'missing' | 'unsupported-format';
  readonly tip?: ResolvedKritaTip;
  readonly resourceName?: string;
  readonly reason?: string;
}

export type KritaTextureResolution =
  | { readonly status: 'none' }
  | { readonly status: 'resolved'; readonly asset: ImportedAsset }
  | { readonly status: 'missing' | 'unsupported-format'; readonly resourceName?: string; readonly reason?: string };

export type KritaMaskingResolution =
  | { readonly status: 'none' }
  | { readonly status: 'resolved'; readonly preset: ParsedKritaPreset; readonly tipResolution: KritaTipResolution }
  | { readonly status: 'missing' | 'unsupported-format'; readonly resourceName?: string; readonly reason?: string };

export interface ParsedKritaPreset {
  readonly fileName: string;
  readonly sourceFormat: 'kpp' | 'bundle';
  readonly version: '2.2' | '5.0';
  readonly name: string;
  readonly paintOpId: string;
  readonly root: XmlElement;
  readonly params: ReadonlyMap<string, string>;
  readonly brushXml: XmlElement | null;
  readonly previewPng: Uint8Array;
  readonly previewWidth: number;
  readonly previewHeight: number;
  readonly embeddedResources: readonly {
    readonly type: 'brushes' | 'patterns';
    readonly name: string;
    readonly md5?: string;
    readonly bytes: Uint8Array;
  }[];
}

function parseBoolParam(val: string | undefined): boolean {
  if (!val) return false;
  const s = val.trim().toLowerCase();
  return s === 'true' || s === '1';
}

function parseNumParam(val: string | undefined, fallback: number): number {
  if (val === undefined) return fallback;
  const n = Number(val.trim());
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parses a Krita cubic/linear curve string such as `"0,0;0.5,0.6;1,1;"` into
 * validated monotonically non-decreasing `CurvePoint[]`.
 */
export function parseKritaCurve(raw: string | undefined): CurvePoint[] {
  if (!raw || raw.trim().length === 0) {
    return [[0, 0], [1, 1]];
  }
  const parts = raw.split(';').map((s) => s.trim()).filter(Boolean);
  const pts: CurvePoint[] = [];
  for (const p of parts) {
    const [xs, ys, cs] = p.split(',');
    const x = Number(xs);
    const y = Number(ys);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const cNorm = cs?.trim().toLowerCase();
      if (cNorm === 'true' || cNorm === '1') {
        pts.push([clampNumber(x, 0, 1), clampNumber(y, 0, 1), true]);
      } else {
        pts.push([clampNumber(x, 0, 1), clampNumber(y, 0, 1)]);
      }
    }
  }
  if (pts.length < 2) return [[0, 0], [1, 1]];
  pts.sort((a, b) => a[0] - b[0]);
  // Cap at 16 points per schema v1
  if (pts.length > 16) {
    const sampled: CurvePoint[] = [pts[0]];
    for (let i = 1; i < 15; i++) {
      const idx = Math.round((i / 15) * (pts.length - 1));
      sampled.push(pts[idx]);
    }
    sampled.push(pts[pts.length - 1]);
    return sampled;
  }
  return pts;
}

const KRITA_SENSOR_MAP: Readonly<Record<string, DynamicsSensor>> = {
  pressure: 'pressure',
  speed: 'velocity',
  tilt: 'tiltMagnitude',
  tiltelevation: 'tiltMagnitude',
  declination: 'tiltMagnitude',
  tiltdirection: 'tiltAngle',
  ascension: 'tiltAngle',
  rotation: 'twist',
  fuzzy: 'random',
  fuzzydab: 'random',
  fuzzystroke: 'randomStroke',
  distance: 'distance',
  fade: 'fade',
  time: 'time',
  xtilt: 'tiltX',
  ytilt: 'tiltY',
};

function readSensorNodeParam(node: XmlElement, name: string): string | undefined {
  if (node.attrs[name] !== undefined) return node.attrs[name];
  const child = node.children.find((c) => c.tag === name || c.attrs.name === name);
  return child?.text;
}

interface ParsedKritaSensorChannel {
  readonly channel?: MultiplicativeDynamicsChannel;
  readonly unsupportedSensors: readonly string[];
  readonly active: boolean;
}

const XML_SECURITY_ERROR_CODES = new Set([
  'XML_FORBIDDEN_DECLARATION',
  'XML_TOO_LARGE',
  'XML_TOO_DEEP',
  'XML_TOO_MANY_NODES',
  'XML_ATTRIBUTE_TOO_LARGE',
  'XML_UNKNOWN_ENTITY',
]);

/**
 * Parses Krita sensor XML (`<params id="...">` or `<params id="sensorslist">` with
 * `<params>` / `<ChildSensor>` children). Strips only benign bare `<!DOCTYPE params>`
 * markers emitted by Qt QDomDocument and rethrows XML security violations.
 */
function parseKritaSensorXmlNodes(rawSensorXml: string): XmlElement[] | 'parse-error' {
  const sensorXmlForParser = !/<!ENTITY/i.test(rawSensorXml)
    ? rawSensorXml.replace(/^\s*<!DOCTYPE\s+params\s*>\s*(?=<params\b)/i, '')
    : rawSensorXml;
  let doc: XmlElement;
  try {
    doc = parseXmlStrict(sensorXmlForParser);
  } catch (err) {
    if (err instanceof BrushImportError && XML_SECURITY_ERROR_CODES.has(err.code)) {
      throw err;
    }
    return 'parse-error';
  }

  const sensorNodes: XmlElement[] = [];
  if (doc.tag === 'params') {
    const id = doc.attrs.id?.toLowerCase();
    if (id === 'sensorslist') {
      for (const ch of doc.children) {
        if (ch.tag === 'params' || ch.tag.toLowerCase() === 'childsensor') {
          sensorNodes.push(ch);
        }
      }
    } else if (id) {
      sensorNodes.push(doc);
    }
  }
  return sensorNodes;
}

function readNodeCurveText(node: XmlElement | undefined): string | undefined {
  const curveNode = node?.children.find((c) => c.tag === 'curve' || c.attrs.name === 'curve');
  return curveNode?.text.trim() || undefined;
}

function readLegacyCustomCurve(params: ReadonlyMap<string, string>, optionName: string): string | undefined {
  const customKey = `Custom${optionName}`;
  if (params.has(customKey) && !parseBoolParam(params.get(customKey))) {
    return undefined;
  }
  return (params.get(`Curve${optionName}`) ?? params.get(`${optionName}Curve`))?.trim() || undefined;
}

function resolveKritaSensorCurves(
  params: ReadonlyMap<string, string>,
  optionName: string,
  sensorNodes: readonly XmlElement[],
): (node: XmlElement) => string | undefined {
  const commonCurve = params.get(`${optionName}commonCurve`)?.trim() || undefined;
  const useSameKey = `${optionName}UseSameCurve`;
  // Krita defaults UseSameCurve to true when omitted and seeds a missing commonCurve from the final sensor's effective curve.
  const useSameCurve = params.has(useSameKey)
    ? parseBoolParam(params.get(useSameKey))
    : true;

  const hasAnyEmbeddedCurve = sensorNodes.some((n) => readNodeCurveText(n) !== undefined);
  const lastNodeCurve = readNodeCurveText(sensorNodes[sensorNodes.length - 1]);
  const legacyParamCurve = readLegacyCustomCurve(params, optionName);
  const sharedCurveText = commonCurve ?? (hasAnyEmbeddedCurve ? lastNodeCurve : legacyParamCurve);

  return (node: XmlElement) => {
    if (useSameCurve) return sharedCurveText;
    return readNodeCurveText(node) ?? (!hasAnyEmbeddedCurve ? legacyParamCurve : undefined);
  };
}

/**
 * Extracts Krita dynamic option sensors (e.g. `PressureSize`, `PressureOpacity`,
 * `PressureFlow` plus Krita 5 `SizeSensor` / `OpacitySensor` / `FlowSensor` XML).
 * - Honors explicit `Pressure<Opt>=false` and `<Opt>UseCurve=false` (never activates a disabled option via stale XML).
 * - Uses legacy default pressure ONLY when no explicit sensor XML field is present.
 * - Propagates strict XML security errors to reject the file.
 * - NEVER silently substitutes `1.0` or `pressure` for unrecognized/unsupported sensors.
 */
export function parseKritaDynamicChannel(
  params: ReadonlyMap<string, string>,
  optionName: string,
  skipDrawingAngle = false,
): ParsedKritaSensorChannel {
  const unsupportedSensors: string[] = [];
  const enabledKey = `Pressure${optionName}`;
  const useCurveEnabledKey = `${optionName}UseCurve`;
  const sensorKey = `${optionName}Sensor`;

  const hasEnabledFlag = params.has(enabledKey);
  const enabled = hasEnabledFlag ? parseBoolParam(params.get(enabledKey)) : false;
  const hasUseCurveFlag = params.has(useCurveEnabledKey);
  const useCurveEnabled = hasUseCurveFlag ? parseBoolParam(params.get(useCurveEnabledKey)) : true;
  const hasSensorField = params.has(sensorKey);
  const rawSensorXml = params.get(sensorKey)?.trim();

  // Explicit `Pressure<Opt>=false` or `<Opt>UseCurve=false` disables the option even if default/stale `<Opt>Sensor` XML remains
  if ((hasEnabledFlag && !enabled) || (hasUseCurveFlag && !useCurveEnabled)) {
    return { active: false, unsupportedSensors };
  }
  if (!enabled && !hasSensorField) {
    return { active: false, unsupportedSensors };
  }
  // F9: An explicit but empty `<Opt>Sensor` field is NOT absent — report unrecognized, never fall back to pressure
  if (hasSensorField && (!rawSensorXml || rawSensorXml.length === 0)) {
    return { active: true, unsupportedSensors: [`${optionName}:unrecognized-sensor`] };
  }

  const bindings: DynamicsBinding[] = [];
  let hasActiveSensor = false;

  if (rawSensorXml && rawSensorXml.length > 0) {
    const sensorNodes = parseKritaSensorXmlNodes(rawSensorXml);
    if (sensorNodes === 'parse-error') {
      return { active: true, unsupportedSensors: [`${optionName}:unparsed-sensor`] };
    }
    if (sensorNodes.length === 0) {
      // Explicit sensor XML present but unrecognized structure -> omit explicitly, NEVER fall back to pressure
      return { active: true, unsupportedSensors: [`${optionName}:unrecognized-sensor`] };
    }

    const resolveCurve = resolveKritaSensorCurves(params, optionName, sensorNodes);

    for (const node of sensorNodes) {
      const rawId = (node.attrs.id ?? '').trim();
      if (!rawId) {
        unsupportedSensors.push(`${optionName}:unrecognized-sensor`);
        hasActiveSensor = true;
        continue;
      }
      if (skipDrawingAngle && rawId.toLowerCase() === 'drawingangle') {
        hasActiveSensor = true;
        continue;
      }
      hasActiveSensor = true;
      const mapped = KRITA_SENSOR_MAP[rawId.toLowerCase()];
      if (!mapped) {
        unsupportedSensors.push(`${optionName}:${rawId}`);
        continue;
      }
      const rawLen = readSensorNodeParam(node, 'length');
      const lengthNum = rawLen !== undefined ? parseNumParam(rawLen, NaN) : NaN;
      const hasLength = Number.isFinite(lengthNum) && lengthNum > 0 && lengthNum <= 100000;
      const rawPer = readSensorNodeParam(node, 'isPeriodic') ?? readSensorNodeParam(node, 'periodic');
      const hasPeriodic = rawPer !== undefined;
      const rawAdd = readSensorNodeParam(node, 'isAdditiveMode') ?? readSensorNodeParam(node, 'additiveMode');
      const hasAdditiveMode = rawAdd !== undefined;
      bindings.push({
        sensor: mapped,
        curve: parseKritaCurve(resolveCurve(node)),
        ...(hasLength ? { length: lengthNum } : {}),
        ...(hasPeriodic ? { periodic: parseBoolParam(rawPer) } : {}),
        ...(hasAdditiveMode ? { additiveMode: parseBoolParam(rawAdd) } : {}),
      });
    }
  } else if (enabled) {
    // Classic Krita 2.2/5.0 Pressure<Opt>=true with NO explicit sensor XML -> pen pressure
    hasActiveSensor = true;
    const curve = parseKritaCurve(readLegacyCustomCurve(params, optionName));
    bindings.push({ sensor: 'pressure', curve });
  }

  if (!hasActiveSensor) {
    return { active: false, unsupportedSensors };
  }

  const strength = clampNumber(parseNumParam(params.get(`${optionName}Value`), 1), 0, 1);
  if (bindings.length === 0) {
    return { active: true, unsupportedSensors };
  }

  const rawCurveMode = params.get(`${optionName}curveMode`)?.trim();
  let combine: MultiplicativeCombine = 'multiply';
  if (rawCurveMode === '1') {
    combine = 'add';
  } else if (rawCurveMode === '2') {
    combine = 'max';
  } else if (rawCurveMode === '3') {
    combine = 'min';
  } else if (rawCurveMode === '4') {
    combine = 'difference';
  } else if (rawCurveMode && rawCurveMode !== '0' && bindings.length > 1) {
    unsupportedSensors.push(`${optionName}:curveMode(${rawCurveMode})`);
  }

  return {
    active: true,
    unsupportedSensors,
    channel: {
      combine,
      strength,
      bindings,
    },
  };
}

function isIdentityKritaCurve(raw: string | undefined): boolean {
  if (!raw || raw.trim().length === 0) return true;
  const pts = parseKritaCurve(raw);
  return (
    pts[0][0] <= 1e-3
    && pts[pts.length - 1][0] >= 1 - 1e-3
    && pts.every(([x, y]) => Math.abs(x - y) <= 1e-3)
  );
}

/**
 * Maps Krita `PressureRotation` / `RotationUseCurve` / `RotationSensor` into
 * schema v1 `stroke.rotationMode` and `stroke.rotationJitterDeg`, reporting
 * approximations whenever curves, extra sensors, or sensor flags cannot be
 * represented faithfully.
 */
interface ParsedKritaRotation {
  readonly rotationMode: RotationMode;
  readonly rotationJitterDeg: number;
  readonly drawingAngle?: RasterBrushDrawingAngleV1;
  readonly channel?: MultiplicativeDynamicsChannel;
  readonly omittedFeatures: readonly string[];
  readonly approximatedReasons: readonly string[];
}

function parseKritaRotation(params: ReadonlyMap<string, string>): ParsedKritaRotation {
  const omittedFeatures: string[] = [];
  const approximatedReasons: string[] = [];

  const hasEnabledFlag = params.has('PressureRotation');
  const enabled = hasEnabledFlag ? parseBoolParam(params.get('PressureRotation')) : false;
  const hasUseCurveFlag = params.has('RotationUseCurve');
  const useCurveEnabled = hasUseCurveFlag ? parseBoolParam(params.get('RotationUseCurve')) : true;
  if ((hasEnabledFlag && !enabled) || !enabled) {
    return { rotationMode: 'fixed', rotationJitterDeg: 0, omittedFeatures, approximatedReasons };
  }
  if (hasUseCurveFlag && !useCurveEnabled) {
    const staticVal = parseNumParam(params.get('RotationValue'), 1);
    if (Math.abs(staticVal - 1) > 1e-3) {
      return {
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        channel: {
          combine: 'multiply',
          strength: clampNumber(staticVal, 0, 1),
          bindings: [{ sensor: 'pressure', curve: [[0, 1], [1, 1]] }],
        },
        omittedFeatures,
        approximatedReasons,
      };
    }
    return { rotationMode: 'fixed', rotationJitterDeg: 0, omittedFeatures, approximatedReasons };
  }

  const rawSensorXml = params.get('RotationSensor')?.trim();
  if (!rawSensorXml) {
    omittedFeatures.push('Rotation:unrecognized-sensor');
    approximatedReasons.push('Rotation sensor configuration could not be represented and is omitted');
    return { rotationMode: 'fixed', rotationJitterDeg: 0, omittedFeatures, approximatedReasons };
  }

  const sensorNodes = parseKritaSensorXmlNodes(rawSensorXml);
  if (sensorNodes === 'parse-error' || sensorNodes.length === 0) {
    omittedFeatures.push('Rotation:unrecognized-sensor');
    approximatedReasons.push('Rotation sensor configuration could not be represented and is omitted');
    return { rotationMode: 'fixed', rotationJitterDeg: 0, omittedFeatures, approximatedReasons };
  }

  const resolveCurve = resolveKritaSensorCurves(params, 'Rotation', sensorNodes);
  const drawingNode = sensorNodes.find((n) => (n.attrs.id ?? '').trim().toLowerCase() === 'drawingangle');

  let rotationMode: RotationMode = 'fixed';
  let rotationJitterDeg = 0;
  let drawingAngle: RasterBrushDrawingAngleV1 | undefined;

  if (drawingNode) {
    rotationMode = 'follow';
    const rawOffset = parseNumParam(readSensorNodeParam(drawingNode, 'angleOffset'), 0);
    const offsetDeg = clampNumber(rawOffset, -360, 360);
    const locked = parseBoolParam(readSensorNodeParam(drawingNode, 'lockedAngleMode'));
    const fanCorners = parseBoolParam(readSensorNodeParam(drawingNode, 'fanCornersEnabled'));
    const fanCornersStepDeg = clampNumber(parseNumParam(readSensorNodeParam(drawingNode, 'fanCornersStep'), 30), 1, 180);
    if (Math.abs(offsetDeg) > 1e-4 || locked || fanCorners || (drawingNode.attrs.fanCornersStep !== undefined && fanCornersStepDeg !== 30)) {
      drawingAngle = { offsetDeg, locked, fanCorners, fanCornersStepDeg };
    }
    if (sensorNodes.length === 1) {
      return { rotationMode, rotationJitterDeg: 0, drawingAngle, omittedFeatures, approximatedReasons };
    }
  }

  if (sensorNodes.length === 1 && !drawingNode) {
    const onlyNode = sensorNodes[0];
    const id = (onlyNode.attrs.id ?? '').trim().toLowerCase();
    const effectiveCurve = resolveCurve(onlyNode);
    if ((id === 'fuzzy' || id === 'fuzzydab') && isIdentityKritaCurve(effectiveCurve)) {
      const strength = clampNumber(parseNumParam(params.get('RotationValue'), 1), 0, 1);
      if (strength >= 0.99) {
        return { rotationMode: 'random', rotationJitterDeg: 0, omittedFeatures, approximatedReasons };
      }
      return {
        rotationMode: 'fixed',
        rotationJitterDeg: clampNumber(strength * 180, 0, 360),
        omittedFeatures,
        approximatedReasons,
      };
    }
  }

  const rotDyn = parseKritaDynamicChannel(params, 'Rotation', Boolean(drawingNode));
  if (rotDyn.unsupportedSensors.length > 0) {
    omittedFeatures.push(...rotDyn.unsupportedSensors);
    approximatedReasons.push(`Unsupported rotation sensors omitted: ${rotDyn.unsupportedSensors.join(', ')}`);
  }
  return {
    rotationMode,
    rotationJitterDeg,
    ...(drawingAngle ? { drawingAngle } : {}),
    ...(rotDyn.channel ? { channel: rotDyn.channel } : {}),
    omittedFeatures,
    approximatedReasons,
  };
}

function buildStarterTipPreset(
  parsed: ParsedKritaPreset,
  tip: ResolvedKritaTip,
  index: number,
  spacingFallback = 0.15,
): RasterBrushPresetBodyV1 {
  const defaultSize = clampNumber(
    Math.max(tip.width, tip.height),
    MIN_RASTER_BRUSH_SIZE_LOGICAL,
    MAX_RASTER_BRUSH_SIZE_LOGICAL,
  );
  return {
    schema: 1,
    id: makeBrushId('krita-tip', parsed.name, `${tip.asset.hash.slice(0, 8)}-${index}`),
    engine: 'dab',
    engineVersion: 1,
    name: parsed.name.slice(0, 128),
    size: { default: defaultSize, min: 1, max: Math.max(300, defaultSize) },
    tip: {
      kind: 'bitmap',
      assetHash: tip.asset.hash,
      colorMode: tip.colorMode,
      aspect: tip.aspect,
      angleDeg: normalizeAngleDeg(tip.angleOffsetDeg),
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: clampNumber(tip.defaultSpacing ?? spacingFallback, 0.02, 5.0),
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
  };
}

/**
 * Acceptance-gated mapper for Krita `KisPaintOpPreset` XML into
 * `RasterBrushPresetBodyV1` with strict 5-status classification.
 */
const KRITA_TEXTURING_MODE_MAP: Readonly<Record<number, TextureBlendMode>> = {
  0: 'multiply',
  1: 'subtract',
  2: 'lightness',
  4: 'darken',
  5: 'overlay',
  6: 'color-dodge',
  7: 'color-burn',
  8: 'linear-dodge',
  9: 'linear-burn',
  10: 'hard-mix',
  11: 'hard-mix-softer',
  12: 'height',
  13: 'linear-height',
  14: 'height-ps',
  15: 'linear-height-ps',
};

const KRITA_MASKING_OP_MAP: Readonly<Record<string, MaskingCompositeOp>> = {
  multiply: 'multiply',
  mult: 'multiply',
  subtract: 'subtract',
  darken: 'darken',
  overlay: 'overlay',
  dodge: 'color-dodge',
  color_dodge: 'color-dodge',
  'color-dodge': 'color-dodge',
  burn: 'color-burn',
  color_burn: 'color-burn',
  'color-burn': 'color-burn',
  linear_dodge: 'linear-dodge',
  'linear-dodge': 'linear-dodge',
  lineardodge: 'linear-dodge',
  linear_burn: 'linear-burn',
  'linear-burn': 'linear-burn',
  linearburn: 'linear-burn',
  hard_mix_photoshop: 'hard-mix',
  hard_mix: 'hard-mix',
  'hard-mix': 'hard-mix',
  hardmixphotoshop: 'hard-mix',
  hard_mix_softer_photoshop: 'hard-mix-softer',
  hard_mix_softer: 'hard-mix-softer',
  'hard-mix-softer': 'hard-mix-softer',
  hardmixsofterphotoshop: 'hard-mix-softer',
};

const KRITA_COMPOSITE_OP_MAP: Readonly<Record<string, BrushPaintBlendOp>> = {
  normal: 'source-over',
  alphadarken: 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  darken: 'darken',
  lighten: 'lighten',
  dodge: 'color-dodge',
  color_dodge: 'color-dodge',
  'color-dodge': 'color-dodge',
  burn: 'color-burn',
  color_burn: 'color-burn',
  'color-burn': 'color-burn',
  hard_light: 'hard-light',
  'hard-light': 'hard-light',
  soft_light: 'soft-light',
  'soft-light': 'soft-light',
  soft_light_svg: 'soft-light',
  soft_light_ifs_illusions: 'soft-light',
  soft_light_pegtop_delphi: 'soft-light',
  diff: 'difference',
  difference: 'difference',
  exclusion: 'exclusion',
  hue: 'hue',
  hue_hsl: 'hue',
  hue_hsv: 'hue',
  saturation: 'saturation',
  saturation_hsl: 'saturation',
  saturation_hsv: 'saturation',
  color: 'color',
  color_hsl: 'color',
  color_hsv: 'color',
  luminize: 'luminosity',
  luminosity: 'luminosity',
  add: 'lighter',
  linear_dodge: 'lighter',
  lighter: 'lighter',
  copy: 'copy',
};

function parseKritaChannelAliases(
  params: ReadonlyMap<string, string>,
  names: readonly string[],
): ParsedKritaSensorChannel {
  for (const name of names) {
    const res = parseKritaDynamicChannel(params, name);
    if (res.active || res.channel || res.unsupportedSensors.length > 0) {
      return res;
    }
  }
  return { active: false, unsupportedSensors: [] };
}

export function mapKritaPreset(
  parsed: ParsedKritaPreset,
  tipResolution: KritaTipResolution,
  index: number,
  textureResolution: KritaTextureResolution = { status: 'none' },
  maskingResolution: KritaMaskingResolution = { status: 'none' },
): ImportBrushItem {
  const keyPrefix = `${parsed.fileName}#${index}`;

  // Non-paintbrush Krita engines: recover tip if available, else Unsupported engine
  if (parsed.paintOpId !== 'paintbrush') {
    if (tipResolution.status === 'resolved' && tipResolution.tip) {
      const starter = buildStarterTipPreset(parsed, tipResolution.tip, index);
      return {
        key: `${keyPrefix}:${starter.id}`,
        name: parsed.name,
        sourceFile: parsed.fileName,
        sourceFormat: parsed.sourceFormat,
        status: 'tip-recovered-only',
        reasons: [`Krita engine '${parsed.paintOpId}' is not natively supported; bitmap tip recovered as starter brush`],
        omittedFeatures: [`Engine:${parsed.paintOpId}`],
        missingResources: [],
        preset: starter,
        previewPng: parsed.previewPng,
        defaultSelected: false,
        requiresOptIn: true,
      };
    }
    return {
      key: `${keyPrefix}:unsupported-engine`,
      name: parsed.name,
      sourceFile: parsed.fileName,
      sourceFormat: parsed.sourceFormat,
      status: 'unsupported-engine',
      reasons: [`Unsupported Krita engine '${parsed.paintOpId}' (no recoverable bitmap tip)`],
      omittedFeatures: [`Engine:${parsed.paintOpId}`],
      missingResources: [],
      previewPng: parsed.previewPng,
      defaultSelected: false,
      requiresOptIn: false,
    };
  }

  // Handle missing / unsupported tip resources explicitly
  if (tipResolution.status === 'missing' || tipResolution.status === 'unsupported-format') {
    const missingName = tipResolution.resourceName ?? '(unknown brush tip)';
    return {
      key: `${keyPrefix}:missing-resources`,
      name: parsed.name,
      sourceFile: parsed.fileName,
      sourceFormat: parsed.sourceFormat,
      status: 'missing-resources',
      reasons: [tipResolution.reason ?? `Missing brush tip resource: ${missingName}`],
      omittedFeatures: [],
      missingResources: [missingName],
      previewPng: parsed.previewPng,
      defaultSelected: false,
      requiresOptIn: false,
    };
  }

  const params = parsed.params;
  const brushEl = parsed.brushXml;

  if (textureResolution.status === 'missing' || textureResolution.status === 'unsupported-format') {
    const missingPat = textureResolution.resourceName ?? '(unknown texture pattern)';
    return {
      key: `${keyPrefix}:missing-pattern`,
      name: parsed.name,
      sourceFile: parsed.fileName,
      sourceFormat: parsed.sourceFormat,
      status: 'missing-resources',
      reasons: [textureResolution.reason ?? `Missing texture pattern resource: ${missingPat}`],
      omittedFeatures: [],
      missingResources: [missingPat],
      previewPng: parsed.previewPng,
      defaultSelected: false,
      requiresOptIn: false,
    };
  }

  if (maskingResolution.status === 'missing' || maskingResolution.status === 'unsupported-format') {
    const missingMask = maskingResolution.resourceName ?? '(unknown masking brush tip)';
    return {
      key: `${keyPrefix}:missing-masking-tip`,
      name: parsed.name,
      sourceFile: parsed.fileName,
      sourceFormat: parsed.sourceFormat,
      status: 'missing-resources',
      reasons: [maskingResolution.reason ?? `Missing masking brush tip resource: ${missingMask}`],
      omittedFeatures: [],
      missingResources: [missingMask],
      previewPng: parsed.previewPng,
      defaultSelected: false,
      requiresOptIn: false,
    };
  }

  // Core unsupported features that drop a bitmap brush to Tip recovered only
  const coreUnsupported: string[] = [];
  const maskingEnabled =
    parseBoolParam(params.get('MaskedBrush/Enabled'))
    || parseBoolParam(params.get('MaskingBrush/Enabled'))
    || parseBoolParam(params.get('useMaskedBrush'));
  if (maskingEnabled && maskingResolution.status !== 'resolved') {
    coreUnsupported.push('MaskedBrush');
  }

  // Optional features that downgrade Supported -> Approximated (opt-in)
  const approximatedReasons: string[] = [];
  const omittedFeatures: string[] = [];

  let maskingBrush: RasterBrushMaskingV1 | undefined;
  if (maskingEnabled && maskingResolution.status === 'resolved') {
    const rawMaskOp = (
      params.get('MaskingBrush/MaskingCompositeOp')
      ?? params.get('MaskingBrush/CompositeOp')
      ?? 'multiply'
    ).trim().toLowerCase().replace(/\s+/g, '_');
    const compositeOp = KRITA_MASKING_OP_MAP[rawMaskOp];
    if (!compositeOp) {
      omittedFeatures.push(`MaskingBrush:op(${rawMaskOp})`);
      approximatedReasons.push(`Unsupported masking composite op '${rawMaskOp}' mapped to multiply`);
    }
    const subParams = new Map(maskingResolution.preset.params);
    if (
      parseBoolParam(subParams.get('MaskedBrush/Enabled'))
      || parseBoolParam(subParams.get('MaskingBrush/Enabled'))
      || parseBoolParam(subParams.get('useMaskedBrush'))
    ) {
      omittedFeatures.push('MaskedBrush:nested');
      approximatedReasons.push('Nested MaskingBrush inside MaskingBrush/Preset exceeds max depth 1 and is omitted');
      subParams.delete('MaskedBrush/Enabled');
      subParams.delete('MaskingBrush/Enabled');
      subParams.delete('useMaskedBrush');
    }
    const cleanSubParsed: ParsedKritaPreset = {
      ...maskingResolution.preset,
      params: subParams,
    };
    const subItem = mapKritaPreset(cleanSubParsed, maskingResolution.tipResolution, index);
    if (subItem.status === 'missing-resources') {
      return {
        ...subItem,
        key: `${keyPrefix}:missing-masking`,
        name: parsed.name,
      };
    }
    if (subItem.omittedFeatures.length > 0) {
      omittedFeatures.push(...subItem.omittedFeatures.map((f) => `MaskingPreset:${f}`));
      approximatedReasons.push(...subItem.reasons);
    }
    if (subItem.preset) {
      const { sharpness: _s, texture: _t, maskingBrush: _m, ...innerClean } = subItem.preset;
      const useMasterSize = params.has('MaskingBrush/UseMasterSize')
        ? parseBoolParam(params.get('MaskingBrush/UseMasterSize'))
        : true;
      const masterSizeCoeff = clampNumber(
        parseNumParam(params.get('MaskingBrush/MasterSizeCoeff'), 1),
        0.01,
        10,
      );
      maskingBrush = {
        compositeOp: compositeOp ?? 'multiply',
        useMasterSize,
        masterSizeCoeff,
        preset: innerClean,
      };
    }
  }

  let texture: RasterBrushTextureV1 | undefined;
  let texStrengthDyn: ParsedKritaSensorChannel = { active: false, unsupportedSensors: [] };
  if (parseBoolParam(params.get('Texture/Pattern/Enabled')) && textureResolution.status === 'resolved') {
    const rawTexMode = Math.round(parseNumParam(params.get('Texture/Pattern/TexturingMode'), 0));
    let texMode: TextureBlendMode = KRITA_TEXTURING_MODE_MAP[rawTexMode] ?? 'multiply';
    if (rawTexMode === 3) {
      omittedFeatures.push('Texture:gradient');
      approximatedReasons.push('Texture Gradient mode is not supported and falls back to multiply');
      texMode = 'multiply';
    } else if (!(rawTexMode in KRITA_TEXTURING_MODE_MAP)) {
      omittedFeatures.push(`Texture:mode(${rawTexMode})`);
      approximatedReasons.push(`Unsupported texture mode '${rawTexMode}' mapped to multiply`);
    }
    const rawPolicy = Math.round(parseNumParam(params.get('Texture/Pattern/CutoffPolicy'), 0));
    const cutoffPolicy: 0 | 1 | 2 = rawPolicy === 1 ? 1 : rawPolicy === 2 ? 2 : 0;
    texture = {
      assetHash: textureResolution.asset.hash,
      mode: texMode,
      scale: clampNumber(parseNumParam(params.get('Texture/Pattern/Scale'), 1), 0.01, 20),
      brightness: clampNumber(parseNumParam(params.get('Texture/Pattern/Brightness'), 0), -1, 1),
      contrast: clampNumber(parseNumParam(params.get('Texture/Pattern/Contrast'), 1), 0, 5),
      neutralPoint: clampNumber(parseNumParam(params.get('Texture/Pattern/NeutralPoint'), 0.5), 0, 1),
      invert: parseBoolParam(params.get('Texture/Pattern/Invert')),
      cutoffPolicy,
      cutoffLeft: clampNumber(Math.round(parseNumParam(params.get('Texture/Pattern/CutoffLeft'), 0)), 0, 255),
      cutoffRight: clampNumber(Math.round(parseNumParam(params.get('Texture/Pattern/CutoffRight'), 255)), 0, 255),
      offsetX: clampNumber(Math.round(parseNumParam(params.get('Texture/Pattern/OffsetX'), 0)), -10000, 10000),
      offsetY: clampNumber(Math.round(parseNumParam(params.get('Texture/Pattern/OffsetY'), 0)), -10000, 10000),
      randomOffsetX: parseBoolParam(params.get('Texture/Pattern/isRandomOffsetX')),
      randomOffsetY: parseBoolParam(params.get('Texture/Pattern/isRandomOffsetY')),
      ...(parseBoolParam(params.get('Texture/Pattern/UseSoftTexturing')) ? { softTexturing: true } : {}),
    };
    texStrengthDyn = parseKritaDynamicChannel(params, 'Texture/Strength/');
  }
  let autoSpacing: RasterBrushAutoSpacingV1 | undefined;
  if (
    parseBoolParam(params.get('AutoSpacing'))
    || parseBoolParam(brushEl?.attrs.auto_spacing)
    || parseBoolParam(brushEl?.attrs.useAutoSpacing)
  ) {
    autoSpacing = {
      enabled: true,
      coeff: clampNumber(parseNumParam(brushEl?.attrs.autoSpacingCoeff ?? params.get('autoSpacingCoeff'), 1), 0.01, 5),
      isotropic: parseBoolParam(params.get('Spacing/Isotropic')),
    };
  }
  const colorSourceType = (params.get('ColorSource/Type') ?? '').trim().toLowerCase();
  if (colorSourceType.length > 0 && colorSourceType !== 'plain') {
    omittedFeatures.push('HSV/Color Dynamics');
    approximatedReasons.push(`Unsupported ColorSource type '${colorSourceType}' omitted`);
  }
  const hueDyn = parseKritaChannelAliases(params, ['h', 'Hue']);
  const satDyn = parseKritaChannelAliases(params, ['s', 'Saturation']);
  const valDyn = parseKritaChannelAliases(params, ['v', 'Value']);
  const darkenDyn = parseKritaChannelAliases(params, ['Darken']);

  let airbrush: RasterBrushAirbrushV1 | undefined;
  const airbrushEnabled =
    parseBoolParam(params.get('Airbrush'))
    || parseBoolParam(params.get('AirbrushOption/isAirbrushing'));
  if (airbrushEnabled) {
    airbrush = {
      rateHz: clampNumber(parseNumParam(params.get('AirbrushRate') ?? params.get('AirbrushOption/rate'), 20), 0.1, 100),
      ignoreSpacing: parseBoolParam(params.get('AirbrushIgnoreSpacing')) || parseBoolParam(params.get('AirbrushOption/ignoreSpacing')),
    };
  }
  const rateDyn = airbrushEnabled ? parseKritaDynamicChannel(params, 'Rate') : { active: false, unsupportedSensors: [] as string[] };
  const mirrorX = parseBoolParam(params.get('HorizontalMirrorEnabled')) || parseBoolParam(params.get('Mirror/Horizontal'));
  const mirrorY = parseBoolParam(params.get('VerticalMirrorEnabled')) || parseBoolParam(params.get('Mirror/Vertical'));

  // Paint op: real Krita KisPaintOpSettings semantics (J1-O6)
  // EraserMode === true takes precedence even when CompositeOp="normal"
  const compositeOp = (params.get('CompositeOp') ?? params.get('compositeop') ?? 'normal').trim().toLowerCase();
  const eraserMode = parseBoolParam(params.get('EraserMode'));
  let paintOp: DabPaintOp = 'normal';
  let paintBlendOp: BrushPaintBlendOp | undefined;
  if (eraserMode || compositeOp === 'erase') {
    paintOp = 'erase';
  } else if (compositeOp !== '' && compositeOp !== 'normal' && compositeOp !== 'alphadarken') {
    const mappedBlendOp = KRITA_COMPOSITE_OP_MAP[compositeOp];
    if (mappedBlendOp) {
      if (mappedBlendOp !== 'source-over') {
        paintBlendOp = mappedBlendOp;
      }
    } else {
      omittedFeatures.push(`CompositeOp:${compositeOp}`);
      approximatedReasons.push(`Unsupported composite op '${compositeOp}' mapped to normal`);
    }
  }

  // Build-up vs Wash: verified against real Krita 5.2.2 KisPaintOpAction enum:
  // PaintOpAction="1" -> BUILDUP ('build-up'), PaintOpAction="2" -> WASH ('wash')
  const paintModeRaw = (params.get('PaintOpAction') ?? '').trim().toLowerCase();
  const paintMode: DabPaintMode = (paintModeRaw === '2' || paintModeRaw === 'wash' || compositeOp === 'alphadarken')
    ? 'wash'
    : 'build-up';

  const opacity = clampNumber(parseNumParam(params.get('OpacityValue'), 1), 0.01, 1);
  // Verified against Krita 5.2.2 KisBrushOp: Wash mode multiplies dab Flow * stroke Opacity,
  // while Build-up mode ignores FlowValue and paints each dab directly at OpacityValue (flow=1).
  const flow = paintMode === 'wash'
    ? clampNumber(parseNumParam(params.get('FlowValue'), 1), 0.01, 1)
    : 1;

  // Spacing, angle, scatter
  const rawSpacing = parseNumParam(brushEl?.attrs.spacing, tipResolution.tip?.defaultSpacing ?? 0.12);
  const spacing = clampNumber(rawSpacing, 0.02, 5.0);
  const angleDeg = normalizeAngleDeg(parseNumParam(brushEl?.attrs.angle, 0));
  const scatterEnabled = parseBoolParam(params.get('PressureScatter')) || parseBoolParam(params.get('Scatter/Enabled'));
  const scatterAxisX = params.has('Scattering/AxisX') ? parseBoolParam(params.get('Scattering/AxisX')) : undefined;
  const scatterAxisY = params.has('Scattering/AxisY') ? parseBoolParam(params.get('Scattering/AxisY')) : undefined;
  const rawScatterAmount = scatterEnabled
    ? clampNumber(parseNumParam(params.get('ScatterValue') ?? params.get('Scattering/Amount') ?? params.get('Scatter/Amount'), 0), 0, 10)
    : 0;
  const scatterDyn = scatterEnabled ? parseKritaDynamicChannel(params, 'Scatter') : { active: false, unsupportedSensors: [] as string[] };
  const scatterRadius = scatterDyn.channel
    ? (rawScatterAmount > 1 ? rawScatterAmount : 0)
    : rawScatterAmount;

  // Sharpness
  let sharpness: RasterBrushSharpnessV1 | undefined;
  if (parseBoolParam(params.get('PressureSharpness'))) {
    const hasFactor = params.has('Sharpness/factor');
    const softness = params.has('Sharpness/softness')
      ? clampNumber(Math.round(parseNumParam(params.get('Sharpness/softness'), 0)), 0, 100)
      : hasFactor
        ? clampNumber(Math.round(parseNumParam(params.get('Sharpness/factor'), 0) * 100), 0, 100)
        : 0;
    const alignOutline = parseBoolParam(params.get('Sharpness/alignoutline'));
    const threshold = clampNumber(parseNumParam(params.get('SharpnessValue') ?? params.get('Sharpness/factor'), 1), 0, 1);
    sharpness = { softness, alignOutline, threshold };
  }

  // Static ratio adjustment when PressureRatio=true & RatioUseCurve=false
  const staticRatioMult = (
    parseBoolParam(params.get('PressureRatio'))
    && params.has('RatioUseCurve')
    && !parseBoolParam(params.get('RatioUseCurve'))
  )
    ? clampNumber(parseNumParam(params.get('RatioValue'), 1), 0.05, 1)
    : 1;

  // Build tip: either MaskGenerator procedural or resolved bitmap
  let tip: RasterBrushTipV1;
  let rawSizeDefault = 24;

  if (tipResolution.status === 'resolved' && tipResolution.tip) {
    const resolved = tipResolution.tip;
    let scale = parseNumParam(brushEl?.attrs.scale, 1);
    const rawBrushVersion = brushEl?.attrs.BrushVersion ?? brushEl?.attrs.version;
    if (rawBrushVersion !== undefined) {
      const brushVersion = Number.parseInt(rawBrushVersion.trim(), 10);
      if (Number.isFinite(brushVersion) && brushVersion < 2) {
        scale *= 2.0;
      }
    }
    rawSizeDefault = Math.max(resolved.width, resolved.height) * scale;

    const rawBrushApp = (brushEl?.attrs.brushApplication ?? brushEl?.attrs.BrushApplication ?? '').trim().toLowerCase();
    const preserveLightness = parseBoolParam(brushEl?.attrs.preserveLightness);
    const hasColorAsMaskAttr = brushEl !== null && Object.prototype.hasOwnProperty.call(brushEl.attrs, 'ColorAsMask');
    const colorAsMaskAttr = hasColorAsMaskAttr ? parseBoolParam(brushEl?.attrs.ColorAsMask) : false;

    const isLightnessMap =
      preserveLightness
      || rawBrushApp === 'lightnessmap'
      || rawBrushApp === 'lightness_map'
      || rawBrushApp === '2';
    const isImageStamp =
      !isLightnessMap && (rawBrushApp === 'imagestamp' || rawBrushApp === '1' || (hasColorAsMaskAttr && !colorAsMaskAttr && resolved.colorMode === 'rgba'));
    const isColorAsMask =
      !isLightnessMap && !isImageStamp && hasColorAsMaskAttr && colorAsMaskAttr && resolved.colorMode === 'rgba';

    const effColorMode: TipColorMode = isLightnessMap || isImageStamp
      ? 'rgba'
      : isColorAsMask
        ? 'alpha'
        : resolved.colorMode;

    const lightnessStrength = isLightnessMap && params.has('LightnessStrengthValue')
      ? clampNumber(parseNumParam(params.get('LightnessStrengthValue'), 1), 0, 1)
      : undefined;

    let brightnessAdj = parseNumParam(brushEl?.attrs.BrightnessAdjustment, 0);
    let contrastAdj = parseNumParam(brushEl?.attrs.ContrastAdjustment, 0);
    const hasAutoMid = brushEl !== null && Object.prototype.hasOwnProperty.call(brushEl.attrs, 'AutoAdjustMidPoint');
    const adjVer = brushEl?.attrs.AdjustmentVersion !== undefined
      ? Number.parseInt(brushEl.attrs.AdjustmentVersion.trim(), 10)
      : 2;
    if (Number.isFinite(adjVer) && adjVer < 2 && !hasAutoMid) {
      brightnessAdj *= 2.0;
      contrastAdj *= 2.0;
      if (contrastAdj < 0) {
        contrastAdj = 1.0 / (1.0 - contrastAdj) - 1.0;
      }
    }
    brightnessAdj = clampNumber(brightnessAdj, -1, 1);
    contrastAdj = clampNumber(contrastAdj, -1, 1);

    const predefinedExtra = {
      ...(mirrorX ? { mirrorX: true } : {}),
      ...(mirrorY ? { mirrorY: true } : {}),
      ...(isLightnessMap ? { lightnessMap: true } : {}),
      ...(lightnessStrength !== undefined ? { lightnessStrength } : {}),
      ...(Math.abs(brightnessAdj) > 1e-6 ? { brightness: brightnessAdj } : {}),
      ...(Math.abs(contrastAdj) > 1e-6 ? { contrast: contrastAdj } : {}),
      ...(isColorAsMask ? { colorAsMask: true } : {}),
    };

    if (resolved.kind === 'pipe') {
      tip = {
        kind: 'pipe',
        assetHash: resolved.asset.hash,
        frameCount: resolved.frameCount,
        select: resolved.select,
        ...(resolved.axes && resolved.axes.length > 0 ? { axes: resolved.axes } : {}),
        colorMode: effColorMode,
        aspect: clampNumber(resolved.aspect * staticRatioMult, 0.05, 1),
        angleDeg: normalizeAngleDeg(angleDeg + resolved.angleOffsetDeg),
        anchor: [0.5, 0.5],
        antiAlias: true,
        ...predefinedExtra,
      };
    } else {
      tip = {
        kind: 'bitmap',
        assetHash: resolved.asset.hash,
        colorMode: effColorMode,
        aspect: clampNumber(resolved.aspect * staticRatioMult, 0.05, 1),
        angleDeg: normalizeAngleDeg(angleDeg + resolved.angleOffsetDeg),
        anchor: [0.5, 0.5],
        antiAlias: true,
        ...predefinedExtra,
      };
    }
  } else {
    const maskEl = brushEl?.children.find((c) => c.tag === 'MaskGenerator');
    if (!maskEl) {
      return {
        key: `${keyPrefix}:unsupported-tip`,
        name: parsed.name,
        sourceFile: parsed.fileName,
        sourceFormat: parsed.sourceFormat,
        status: 'unsupported-engine',
        reasons: ['Krita paintbrush preset has neither a supported MaskGenerator nor a bitmap tip'],
        omittedFeatures: [],
        missingResources: [],
        previewPng: parsed.previewPng,
        defaultSelected: false,
        requiresOptIn: false,
      };
    }

    const maskId = (maskEl.attrs.id ?? 'default').trim().toLowerCase();
    const rawType = (maskEl.attrs.type ?? '').trim().toLowerCase();
    const rawShape = (maskEl.attrs.shape ?? '').trim().toLowerCase();
    const maskShape = rawShape || (
      rawType === 'rect' || rawType === 'square' || rawType === 'rectangle' || rawType === 'circle' || rawType === 'ellipse'
        ? rawType
        : 'circle'
    );
    const diameter = maskEl.attrs.diameter !== undefined
      ? parseNumParam(maskEl.attrs.diameter, 20)
      : parseNumParam(maskEl.attrs.radius, 10) * 2;
    const ratio = clampNumber(parseNumParam(maskEl.attrs.ratio, 1) * staticRatioMult, 0.05, 1);
    const hfade = clampNumber(parseNumParam(maskEl.attrs.hfade, 1), 0, 1);
    const vfade = clampNumber(parseNumParam(maskEl.attrs.vfade, hfade), 0, 1);
    const spikes = clampNumber(Math.round(parseNumParam(maskEl.attrs.spikes, 2)), 2, 20);
    const antiAlias = maskEl.attrs.antialiasEdges === undefined ? true : parseBoolParam(maskEl.attrs.antialiasEdges);
    const rawDensity = maskEl.attrs.density ?? brushEl?.attrs.density;
    const density = rawDensity !== undefined ? clampNumber(parseNumParam(rawDensity, 1), 0.01, 1) : undefined;
    const rawRandomness = maskEl.attrs.randomness ?? brushEl?.attrs.randomness;
    const randomness = rawRandomness !== undefined ? clampNumber(parseNumParam(rawRandomness, 0), 0, 1) : undefined;
    const rawSoftCurve = maskEl.attrs.softness_curve;
    const softnessCurve = rawSoftCurve ? parseKritaCurve(rawSoftCurve) : undefined;

    rawSizeDefault = diameter;

    let shape: ProceduralTipShape = 'circle';
    if (maskShape === 'rect' || maskShape === 'square' || maskShape === 'rectangle') {
      shape = 'square';
    } else if (maskShape === 'circle' || maskShape === 'ellipse') {
      shape = ratio < 0.99 ? 'ellipse' : 'circle';
    } else {
      omittedFeatures.push(`MaskShape:${maskShape}`);
      approximatedReasons.push(`Unsupported MaskGenerator shape '${maskShape}' approximated as circle`);
    }

    let falloff: ProceduralTipFalloff = 'default';
    if (maskId === 'soft' || rawType === 'soft') {
      falloff = 'soft';
    } else if (maskId === 'gauss' || maskId === 'gaussian' || rawType === 'gauss' || rawType === 'gaussian') {
      falloff = 'gauss';
    } else if (maskId !== 'default') {
      omittedFeatures.push(`MaskId:${maskId}`);
      approximatedReasons.push(`MaskGenerator falloff '${maskId}' approximated by default Krita falloff`);
    }

    if (
      rawType
      && rawType !== 'default'
      && rawType !== 'circle'
      && rawType !== 'ellipse'
      && rawType !== 'rect'
      && rawType !== 'square'
      && rawType !== 'rectangle'
      && rawType !== 'gauss'
      && rawType !== 'gaussian'
      && rawType !== 'soft'
    ) {
      omittedFeatures.push(`MaskType:${rawType}`);
      approximatedReasons.push(`MaskGenerator type '${rawType}' approximated by default Krita falloff`);
    }

    const hardness = clampNumber((hfade + vfade) / 2, 0, 1);
    tip = {
      kind: 'procedural',
      shape,
      hardness,
      falloff,
      fadeX: hfade,
      fadeY: vfade,
      ...(spikes > 2 ? { spikes } : {}),
      ...(softnessCurve ? { softnessCurve } : {}),
      ...(density !== undefined && density < 1 ? { density } : {}),
      ...(randomness !== undefined && randomness > 0 ? { randomness } : {}),
      aspect: ratio,
      angleDeg,
      anchor: [0.5, 0.5],
      antiAlias,
      ...(mirrorX ? { mirrorX: true } : {}),
      ...(mirrorY ? { mirrorY: true } : {}),
    };
  }

  // When PressureSize is enabled with SizeUseCurve=false, Krita skips sensor evaluation
  // while still applying the static SizeValue multiplier to the un-clamped dab diameter (F4, F6).
  if (
    parseBoolParam(params.get('PressureSize'))
    && params.has('SizeUseCurve')
    && !parseBoolParam(params.get('SizeUseCurve'))
  ) {
    const staticSizeMult = clampNumber(parseNumParam(params.get('SizeValue'), 1), 0.01, 1);
    rawSizeDefault *= staticSizeMult;
  }
  const sizeDefault = clampNumber(
    rawSizeDefault,
    MIN_RASTER_BRUSH_SIZE_LOGICAL,
    MAX_RASTER_BRUSH_SIZE_LOGICAL,
  );

  // If a core unsupported feature is present:
  // - with bitmap tip -> Tip recovered only (opt-in starter brush)
  // - with procedural tip -> Approximated (opt-in)
  if (coreUnsupported.length > 0 && tipResolution.status === 'resolved' && tipResolution.tip) {
    const starter = buildStarterTipPreset(parsed, tipResolution.tip, index, spacing);
    return {
      key: `${keyPrefix}:${starter.id}`,
      name: parsed.name,
      sourceFile: parsed.fileName,
      sourceFormat: parsed.sourceFormat,
      status: 'tip-recovered-only',
      reasons: [`Unsupported core Krita features (${coreUnsupported.join(', ')}); bitmap tip recovered as starter brush`],
      omittedFeatures: [...coreUnsupported, ...omittedFeatures],
      missingResources: [],
      preset: starter,
      previewPng: parsed.previewPng,
      defaultSelected: false,
      requiresOptIn: true,
    };
  }
  if (coreUnsupported.length > 0) {
    omittedFeatures.push(...coreUnsupported);
    approximatedReasons.push(`Unsupported Krita features omitted: ${coreUnsupported.join(', ')}`);
  }

  // Dynamics: Size, Opacity, Flow, Sharpness, Ratio, Softness, Spacing, Mirror, Scatter, Rotation
  // In Krita Build-up mode, FlowValue and FlowSensor are both ignored (flow=1).
  const sizeDyn = parseKritaDynamicChannel(params, 'Size');
  const opacityDyn = parseKritaDynamicChannel(params, 'Opacity');
  const flowDyn = paintMode === 'wash'
    ? parseKritaDynamicChannel(params, 'Flow')
    : { active: false, unsupportedSensors: [] as string[] };
  const sharpDyn = parseKritaDynamicChannel(params, 'Sharpness');
  const ratioDyn = parseKritaDynamicChannel(params, 'Ratio');
  const softnessDyn = parseKritaDynamicChannel(params, 'Softness');
  const spacingDyn = parseKritaDynamicChannel(params, 'Spacing');
  const mirrorDyn = parseKritaDynamicChannel(params, 'Mirror');
  const rotationRes = parseKritaRotation(params);

  const unsupportedSensors = [
    ...sizeDyn.unsupportedSensors,
    ...opacityDyn.unsupportedSensors,
    ...flowDyn.unsupportedSensors,
    ...sharpDyn.unsupportedSensors,
    ...ratioDyn.unsupportedSensors,
    ...softnessDyn.unsupportedSensors,
    ...spacingDyn.unsupportedSensors,
    ...mirrorDyn.unsupportedSensors,
    ...scatterDyn.unsupportedSensors,
    ...texStrengthDyn.unsupportedSensors,
    ...rateDyn.unsupportedSensors,
    ...hueDyn.unsupportedSensors,
    ...satDyn.unsupportedSensors,
    ...valDyn.unsupportedSensors,
    ...darkenDyn.unsupportedSensors,
  ];
  if (unsupportedSensors.length > 0) {
    omittedFeatures.push(...unsupportedSensors);
    approximatedReasons.push(`Unsupported dynamic sensors omitted (not substituted with 1.0): ${unsupportedSensors.join(', ')}`);
  }
  if (rotationRes.omittedFeatures.length > 0) {
    omittedFeatures.push(...rotationRes.omittedFeatures);
    approximatedReasons.push(...rotationRes.approximatedReasons);
  }

  const dynamics: {
    size?: MultiplicativeDynamicsChannel;
    opacity?: MultiplicativeDynamicsChannel;
    flow?: MultiplicativeDynamicsChannel;
    sharpness?: MultiplicativeDynamicsChannel;
    ratio?: MultiplicativeDynamicsChannel;
    softness?: MultiplicativeDynamicsChannel;
    spacing?: MultiplicativeDynamicsChannel;
    mirror?: MultiplicativeDynamicsChannel;
    rotation?: MultiplicativeDynamicsChannel;
    textureStrength?: MultiplicativeDynamicsChannel;
    rate?: MultiplicativeDynamicsChannel;
    hue?: MultiplicativeDynamicsChannel;
    saturation?: MultiplicativeDynamicsChannel;
    value?: MultiplicativeDynamicsChannel;
    darken?: MultiplicativeDynamicsChannel;
    scatter?: AdditiveDynamicsChannel;
  } = {};

  if (sizeDyn.channel) dynamics.size = sizeDyn.channel;
  if (opacityDyn.channel) dynamics.opacity = opacityDyn.channel;
  if (flowDyn.channel) dynamics.flow = flowDyn.channel;
  if (sharpDyn.channel) dynamics.sharpness = sharpDyn.channel;
  if (ratioDyn.channel) dynamics.ratio = ratioDyn.channel;
  if (softnessDyn.channel) dynamics.softness = softnessDyn.channel;
  if (spacingDyn.channel) dynamics.spacing = spacingDyn.channel;
  if (mirrorDyn.channel) dynamics.mirror = mirrorDyn.channel;
  if (rotationRes.channel) dynamics.rotation = rotationRes.channel;
  if (texStrengthDyn.channel) dynamics.textureStrength = texStrengthDyn.channel;
  if (rateDyn.channel) dynamics.rate = rateDyn.channel;
  if (hueDyn.channel) dynamics.hue = hueDyn.channel;
  if (satDyn.channel) dynamics.saturation = satDyn.channel;
  if (valDyn.channel) dynamics.value = valDyn.channel;
  if (darkenDyn.channel) dynamics.darken = darkenDyn.channel;
  if (scatterDyn.channel) {
    const ch = scatterDyn.channel;
    const addCombine: AdditiveCombine = ch.combine === 'min' ? 'min' : ch.combine === 'max' ? 'max' : 'average';
    dynamics.scatter = {
      combine: addCombine,
      strength: rawScatterAmount > 1 ? 1 : clampNumber(rawScatterAmount, 0, 1),
      bindings: ch.bindings,
    };
  }

  const hasDynamics = Object.keys(dynamics).length > 0;
  const { rotationMode, rotationJitterDeg, drawingAngle } = rotationRes;
  const idSuffix = (tip.kind === 'bitmap' || tip.kind === 'pipe') ? tip.assetHash.slice(0, 8) : `p-${index}`;
  const preset: RasterBrushPresetBodyV1 = {
    schema: 1,
    id: makeBrushId('krita', parsed.name, idSuffix),
    engine: 'dab',
    engineVersion: 1,
    name: parsed.name.slice(0, 128),
    size: {
      default: sizeDefault,
      min: 1,
      max: Math.max(300, sizeDefault),
    },
    tip,
    stroke: {
      spacing,
      scatterRadius,
      rotationMode,
      rotationJitterDeg,
      stabilizer: 'none',
      ...(autoSpacing ? { autoSpacing } : {}),
      ...(airbrush ? { airbrush } : {}),
      ...(scatterAxisX !== undefined ? { scatterAxisX } : {}),
      ...(scatterAxisY !== undefined ? { scatterAxisY } : {}),
      ...(drawingAngle ? { drawingAngle } : {}),
    },
    paint: {
      mode: paintMode,
      op: paintOp,
      ...(paintBlendOp ? { blendOp: paintBlendOp } : {}),
      opacity,
      flow,
    },
    ...(sharpness ? { sharpness } : {}),
    ...(texture ? { texture } : {}),
    ...(maskingBrush ? { maskingBrush } : {}),
    curveInterpolation: 'cubic',
    strengthMode: 'scale',
    velocityNormPxPerMs: 30,
    ...(hasDynamics ? { dynamics: dynamics as RasterBrushDynamicsV1 } : {}),
  };

  const isApprox = omittedFeatures.length > 0;
  const status: BrushImportStatus = isApprox ? 'approximated' : 'supported';

  return {
    key: `${keyPrefix}:${preset.id}`,
    name: preset.name,
    sourceFile: parsed.fileName,
    sourceFormat: parsed.sourceFormat,
    status,
    reasons: approximatedReasons,
    omittedFeatures,
    missingResources: [],
    preset,
    previewPng: parsed.previewPng,
    defaultSelected: status === 'supported',
    requiresOptIn: status === 'approximated',
  };
}
