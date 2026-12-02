import {
  MAX_RASTER_BRUSH_SIZE_LOGICAL,
  MIN_RASTER_BRUSH_SIZE_LOGICAL,
  type CurvePoint,
  type DabPaintMode,
  type DabPaintOp,
  type DynamicsBinding,
  type DynamicsSensor,
  type MultiplicativeCombine,
  type MultiplicativeDynamicsChannel,
  type ProceduralTipShape,
  type RasterBrushDynamicsV1,
  type RasterBrushPresetBodyV1,
  type RasterBrushTipV1,
  type RotationMode,
  type TipColorMode,
} from '../schema';
import { BrushImportError } from './limits';
import { clampNumber, makeBrushId, normalizeAngleDeg } from './png-tip';
import type { BrushImportStatus, ImportBrushItem, ImportedAsset } from './types';
import { parseXmlStrict, type XmlElement } from './xml';

export interface ResolvedKritaTip {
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

export interface KritaTipResolution {
  readonly status: 'none' | 'resolved' | 'missing' | 'unsupported-format';
  readonly tip?: ResolvedKritaTip;
  readonly resourceName?: string;
  readonly reason?: string;
}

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
  readonly embeddedResources: readonly { readonly name: string; readonly md5?: string; readonly bytes: Uint8Array }[];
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
    const [xs, ys] = p.split(',');
    const x = Number(xs);
    const y = Number(ys);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      pts.push([clampNumber(x, 0, 1), clampNumber(y, 0, 1)]);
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
  tiltdirection: 'tiltAngle',
  rotation: 'twist',
  fuzzy: 'random',
  fuzzydab: 'random',
  distance: 'distance',
};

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
function parseKritaDynamicChannel(
  params: ReadonlyMap<string, string>,
  optionName: 'Size' | 'Opacity' | 'Flow',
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
      hasActiveSensor = true;
      const mapped = KRITA_SENSOR_MAP[rawId.toLowerCase()];
      if (!mapped) {
        unsupportedSensors.push(`${optionName}:${rawId}`);
        continue;
      }
      bindings.push({ sensor: mapped, curve: parseKritaCurve(resolveCurve(node)) });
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
  if (rawCurveMode === '2') {
    combine = 'max';
  } else if (rawCurveMode === '3') {
    combine = 'min';
  } else if (rawCurveMode && rawCurveMode !== '0' && bindings.length > 1) {
    const modeLabel = rawCurveMode === '1' ? 'add' : rawCurveMode === '4' ? 'difference' : rawCurveMode;
    unsupportedSensors.push(`${optionName}:curveMode(${modeLabel})`);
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
function parseKritaRotation(params: ReadonlyMap<string, string>): {
  readonly rotationMode: RotationMode;
  readonly rotationJitterDeg: number;
  readonly omittedFeatures: readonly string[];
  readonly approximatedReasons: readonly string[];
} {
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
      omittedFeatures.push('Rotation:static-value');
      approximatedReasons.push('Static RotationValue offset is omitted in v1');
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

  if (sensorNodes.length > 1) {
    omittedFeatures.push('Rotation:multi-sensor');
    approximatedReasons.push('Multi-sensor rotation combination is approximated in v1');
  }

  const drawingNode = sensorNodes.find((n) => (n.attrs.id ?? '').trim().toLowerCase() === 'drawingangle');
  const fuzzyNode = sensorNodes.find((n) => {
    const id = (n.attrs.id ?? '').trim().toLowerCase();
    return id === 'fuzzy' || id === 'fuzzydab';
  });
  const activeNode = drawingNode ?? fuzzyNode;

  if (!activeNode) {
    for (const node of sensorNodes) {
      const rawId = (node.attrs.id ?? '').trim() || 'unrecognized-sensor';
      omittedFeatures.push(`Rotation:${rawId}`);
    }
    approximatedReasons.push('Unsupported rotation sensor is omitted in v1');
    return { rotationMode: 'fixed', rotationJitterDeg: 0, omittedFeatures, approximatedReasons };
  }

  const activeId = (activeNode.attrs.id ?? '').trim().toLowerCase();
  const effectiveCurve = resolveCurve(activeNode);
  if (!isIdentityKritaCurve(effectiveCurve)) {
    omittedFeatures.push('Rotation:curve');
    approximatedReasons.push('Custom rotation sensor curve is approximated in v1');
  }

  if (activeId === 'drawingangle') {
    const hasCustomDrawingAngle = parseBoolParam(activeNode.attrs.lockedAngleMode)
      || parseBoolParam(activeNode.attrs.fanCornersEnabled)
      || Math.abs(parseNumParam(activeNode.attrs.angleOffset, 0)) > 1e-4
      || Math.abs(parseNumParam(params.get('RotationValue'), 1) - 1) > 1e-4;
    if (hasCustomDrawingAngle) {
      omittedFeatures.push('Rotation:drawingangle-settings');
      approximatedReasons.push('Custom drawingangle rotation settings (offset/lock/fan corners) are approximated in v1');
    }
    return { rotationMode: 'follow', rotationJitterDeg: 0, omittedFeatures, approximatedReasons };
  }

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
export function mapKritaPreset(
  parsed: ParsedKritaPreset,
  tipResolution: KritaTipResolution,
  index: number,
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

  // Core unsupported features that drop a bitmap brush to Tip recovered only
  const coreUnsupported: string[] = [];
  if (
    parseBoolParam(params.get('MaskedBrush/Enabled'))
    || parseBoolParam(params.get('MaskingBrush/Enabled'))
    || parseBoolParam(params.get('useMaskedBrush'))
  ) {
    coreUnsupported.push('MaskedBrush');
  }
  const brushApp = (brushEl?.attrs.BrushApplication ?? '').toLowerCase();
  if (brushApp === 'lightnessmap' || brushApp === 'lightness_map' || brushApp === '2') {
    coreUnsupported.push('LightnessMap');
  }

  // Optional features that downgrade Supported -> Approximated (opt-in)
  const approximatedReasons: string[] = [];
  const omittedFeatures: string[] = [];

  if (parseBoolParam(params.get('Texture/Pattern/Enabled'))) {
    omittedFeatures.push('Texture Pattern');
    approximatedReasons.push('Texture Pattern is omitted in v1');
  }
  if (
    parseBoolParam(params.get('AutoSpacing'))
    || parseBoolParam(brushEl?.attrs.auto_spacing)
    || parseBoolParam(brushEl?.attrs.useAutoSpacing)
  ) {
    omittedFeatures.push('AutoSpacing');
    approximatedReasons.push('AutoSpacing converted to fixed spacing');
  }
  const colorSourceType = (params.get('ColorSource/Type') ?? '').trim().toLowerCase();
  if (
    parseBoolParam(params.get('PressureHue'))
    || parseBoolParam(params.get('PressureSaturation'))
    || parseBoolParam(params.get('PressureValue'))
    || (colorSourceType.length > 0 && colorSourceType !== 'plain')
  ) {
    omittedFeatures.push('HSV/Color Dynamics');
    approximatedReasons.push('Color/HSV jitter is omitted in v1');
  }
  if (parseBoolParam(params.get('Airbrush'))) {
    omittedFeatures.push('Airbrush');
    approximatedReasons.push('Airbrush timed spray is omitted in v1');
  }
  if (parseBoolParam(params.get('Mirror/Horizontal')) || parseBoolParam(params.get('Mirror/Vertical'))) {
    omittedFeatures.push('Tip Mirroring');
    approximatedReasons.push('Dynamic tip mirroring is omitted in v1');
  }

  // Paint op: real Krita KisPaintOpSettings semantics (J1-O6)
  // EraserMode === true takes precedence even when CompositeOp="normal"
  const compositeOp = (params.get('CompositeOp') ?? params.get('compositeop') ?? 'normal').trim().toLowerCase();
  const eraserMode = parseBoolParam(params.get('EraserMode'));
  let paintOp: DabPaintOp = 'normal';
  if (eraserMode || compositeOp === 'erase') {
    paintOp = 'erase';
  } else if (compositeOp !== 'normal' && compositeOp !== 'alphadarken' && compositeOp !== '') {
    omittedFeatures.push(`CompositeOp:${compositeOp}`);
    approximatedReasons.push(`Unsupported composite op '${compositeOp}' mapped to normal`);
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
  const scatterRadius = scatterEnabled
    ? clampNumber(parseNumParam(params.get('ScatterValue') ?? params.get('Scatter/Amount'), 0), 0, 10)
    : 0;

  // Build tip: either MaskGenerator procedural or resolved bitmap
  let tip: RasterBrushTipV1;
  let rawSizeDefault = 24;

  if (tipResolution.status === 'resolved' && tipResolution.tip) {
    const resolved = tipResolution.tip;
    const scale = parseNumParam(brushEl?.attrs.scale, 1);
    rawSizeDefault = Math.max(resolved.width, resolved.height) * scale;
    tip = {
      kind: 'bitmap',
      assetHash: resolved.asset.hash,
      colorMode: resolved.colorMode,
      aspect: resolved.aspect,
      angleDeg: normalizeAngleDeg(angleDeg + resolved.angleOffsetDeg),
      anchor: [0.5, 0.5],
      antiAlias: true,
    };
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
    const ratio = clampNumber(parseNumParam(maskEl.attrs.ratio, 1), 0.05, 1);
    const hfade = clampNumber(parseNumParam(maskEl.attrs.hfade, 1), 0, 1);
    const vfade = clampNumber(parseNumParam(maskEl.attrs.vfade, hfade), 0, 1);
    const spikes = Math.round(parseNumParam(maskEl.attrs.spikes, 2));
    const antiAlias = maskEl.attrs.antialiasEdges === undefined ? true : parseBoolParam(maskEl.attrs.antialiasEdges);

    rawSizeDefault = diameter;

    // MaskGenerator shape & symmetry checks (J1-O6)
    let shape: ProceduralTipShape = 'circle';
    if (maskShape === 'rect' || maskShape === 'square' || maskShape === 'rectangle') {
      shape = 'square';
    } else if (maskShape === 'circle' || maskShape === 'ellipse') {
      shape = ratio < 0.99 ? 'ellipse' : 'circle';
    } else {
      omittedFeatures.push(`MaskShape:${maskShape}`);
      approximatedReasons.push(`Unsupported MaskGenerator shape '${maskShape}' approximated as circle`);
    }

    if (maskId !== 'default' && maskId !== 'gaussian') {
      omittedFeatures.push(`MaskId:${maskId}`);
      approximatedReasons.push(`MaskGenerator falloff '${maskId}' approximated by smooth hardness falloff`);
    }
    if (
      rawType
      && rawType !== 'default'
      && rawType !== 'circle'
      && rawType !== 'ellipse'
      && rawType !== 'rect'
      && rawType !== 'square'
      && rawType !== 'rectangle'
      && rawType !== 'gaussian'
    ) {
      omittedFeatures.push(`MaskType:${rawType}`);
      approximatedReasons.push(`MaskGenerator type '${rawType}' approximated by smooth hardness falloff`);
    }
    if (spikes > 2) {
      omittedFeatures.push(`Spikes:${spikes}`);
      approximatedReasons.push(`Multi-spike (${spikes}) MaskGenerator approximated without spikes`);
    }

    // J1-O6: Asymmetric fade (hfade !== vfade) MUST NOT be classified as Supported
    if (Math.abs(hfade - vfade) > 1e-4) {
      omittedFeatures.push(`AsymmetricFade(${hfade.toFixed(2)},${vfade.toFixed(2)})`);
      approximatedReasons.push('Asymmetric MaskGenerator fade (hfade != vfade) approximated to symmetric hardness');
    }

    const hardness = clampNumber((hfade + vfade) / 2, 0, 1);
    tip = {
      kind: 'procedural',
      shape,
      hardness,
      aspect: ratio,
      angleDeg,
      anchor: [0.5, 0.5],
      antiAlias,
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

  // Dynamics: Size, Opacity, Flow (never silently substitute 1.0 for unsupported sensors!)
  const sizeDyn = parseKritaDynamicChannel(params, 'Size');
  const opacityDyn = parseKritaDynamicChannel(params, 'Opacity');
  const flowDyn = parseKritaDynamicChannel(params, 'Flow');

  const unsupportedSensors = [
    ...sizeDyn.unsupportedSensors,
    ...opacityDyn.unsupportedSensors,
    ...flowDyn.unsupportedSensors,
  ];
  if (unsupportedSensors.length > 0) {
    omittedFeatures.push(...unsupportedSensors);
    approximatedReasons.push(`Unsupported dynamic sensors omitted (not substituted with 1.0): ${unsupportedSensors.join(', ')}`);
  }

  const dynamics: {
    size?: MultiplicativeDynamicsChannel;
    opacity?: MultiplicativeDynamicsChannel;
    flow?: MultiplicativeDynamicsChannel;
  } = {};

  if (sizeDyn.channel) dynamics.size = sizeDyn.channel;
  if (flowDyn.channel) dynamics.flow = flowDyn.channel;

  if (opacityDyn.active) {
    if (paintMode === 'wash') {
      // Schema v1 forbids dynamics.opacity in wash mode -> opt-in Approximated
      omittedFeatures.push('Wash dynamic opacity');
      approximatedReasons.push('Dynamic Opacity in Wash mode is not supported in v1 and is omitted (opt-in Approximated)');
    } else if (opacityDyn.channel) {
      dynamics.opacity = opacityDyn.channel;
    }
  }

  const hasDynamics = Object.keys(dynamics).length > 0;
  const rotationRes = parseKritaRotation(params);
  if (rotationRes.omittedFeatures.length > 0) {
    omittedFeatures.push(...rotationRes.omittedFeatures);
    approximatedReasons.push(...rotationRes.approximatedReasons);
  }
  const { rotationMode, rotationJitterDeg } = rotationRes;
  const idSuffix = tip.kind === 'bitmap' ? tip.assetHash.slice(0, 8) : `p-${index}`;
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
    },
    paint: {
      mode: paintMode,
      op: paintOp,
      opacity,
      flow,
    },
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
