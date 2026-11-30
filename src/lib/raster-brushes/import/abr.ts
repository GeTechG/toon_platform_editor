import {
  MAX_RASTER_BRUSH_SIZE_LOGICAL,
  MIN_RASTER_BRUSH_SIZE_LOGICAL,
  type MultiplicativeDynamicsChannel,
  type RasterBrushDynamicsV1,
  type RasterBrushPresetBodyV1,
} from '../schema';
import { hashBrushAssetBytes } from '../store';
import { BRUSH_IMPORT_LIMITS, BrushImportError } from './limits';
import { decodePackBitsRows } from './packbits';
import {
  clampNumber,
  makeBrushId,
  normalizeAngleDeg,
  orientBitmapTipForAspect,
  renderTipPreviewPng,
  stripFileExtension,
} from './png-tip';
import type { BrushImportAnalysis, ImportBrushItem, ImportedAsset } from './types';
import { encodeLosslessWebp } from './webp-codec';

class BinReader {
  readonly view: DataView;
  offset: number;
  readonly end: number;

  constructor(readonly bytes: Uint8Array, start = 0, end = bytes.byteLength) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = start;
    this.end = end;
  }

  get remaining(): number {
    return this.end - this.offset;
  }

  ensure(n: number): void {
    if (n < 0 || this.offset + n > this.end) {
      throw new BrushImportError('ABR_MALFORMED', `Unexpected end of ABR data (needed ${n} bytes at ${this.offset})`);
    }
  }

  u8(): number {
    this.ensure(1);
    return this.bytes[this.offset++];
  }

  u16(): number {
    this.ensure(2);
    const v = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return v;
  }

  i16(): number {
    this.ensure(2);
    const v = this.view.getInt16(this.offset, false);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.ensure(4);
    const v = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return v;
  }

  i32(): number {
    this.ensure(4);
    const v = this.view.getInt32(this.offset, false);
    this.offset += 4;
    return v;
  }

  f64(): number {
    this.ensure(8);
    const v = this.view.getFloat64(this.offset, false);
    this.offset += 8;
    return v;
  }

  skip(n: number): void {
    this.ensure(n);
    this.offset += n;
  }

  ascii(n: number): string {
    this.ensure(n);
    let out = '';
    for (let i = 0; i < n; i++) {
      out += String.fromCharCode(this.bytes[this.offset + i]);
    }
    this.offset += n;
    return out;
  }

  pascalString(): string {
    const len = this.u8();
    return this.ascii(len);
  }

  unicodeString(): string {
    const charCount = this.u32();
    if (charCount > 65536) {
      throw new BrushImportError('ABR_MALFORMED', `ABR Unicode string too long (${charCount})`);
    }
    this.ensure(charCount * 2);
    let out = '';
    for (let i = 0; i < charCount; i++) {
      const code = this.view.getUint16(this.offset + i * 2, false);
      if (code !== 0) out += String.fromCharCode(code);
    }
    this.offset += charCount * 2;
    return out;
  }

  keyString(): string {
    const len = this.u32();
    const actualLen = len === 0 ? 4 : len;
    if (actualLen > 4096) {
      throw new BrushImportError('ABR_MALFORMED', `ABR descriptor key too long (${actualLen})`);
    }
    return this.ascii(actualLen);
  }
}

function grayscaleToAlphaRgba(gray: Uint8Array): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(gray.byteLength * 4);
  for (let i = 0; i < gray.byteLength; i++) {
    const o = i * 4;
    rgba[o] = 255;
    rgba[o + 1] = 255;
    rgba[o + 2] = 255;
    rgba[o + 3] = gray[i];
  }
  return rgba;
}

function validateTipDimensions(width: number, height: number): void {
  if (
    width < BRUSH_IMPORT_LIMITS.minImageDimension
    || width > BRUSH_IMPORT_LIMITS.maxImageDimension
    || height < BRUSH_IMPORT_LIMITS.minImageDimension
    || height > BRUSH_IMPORT_LIMITS.maxImageDimension
  ) {
    throw new BrushImportError(
      'PNG_DIMENSIONS_OUT_OF_RANGE',
      `ABR brush tip dimensions ${width}x${height} outside ${BRUSH_IMPORT_LIMITS.minImageDimension}..${BRUSH_IMPORT_LIMITS.maxImageDimension}`,
      { width, height, min: BRUSH_IMPORT_LIMITS.minImageDimension, max: BRUSH_IMPORT_LIMITS.maxImageDimension },
    );
  }
}

interface AbrBudget {
  remainingBrushes: number;
  remainingDecodedBytes: number;
}

function createAbrBudget(): AbrBudget {
  return {
    remainingBrushes: BRUSH_IMPORT_LIMITS.maxAbrBrushes,
    remainingDecodedBytes: BRUSH_IMPORT_LIMITS.maxUncompressedBytes,
  };
}

function chargeAbrBrush(budget: AbrBudget): void {
  if (budget.remainingBrushes <= 0) {
    throw new BrushImportError(
      'ABR_TOO_MANY_BRUSHES',
      `ABR exceeds maximum of ${BRUSH_IMPORT_LIMITS.maxAbrBrushes} brushes`,
      { limit: BRUSH_IMPORT_LIMITS.maxAbrBrushes },
    );
  }
  budget.remainingBrushes -= 1;
}

function chargeAbrDecodedPixels(budget: AbrBudget, width: number, height: number): void {
  const rgbaBytes = width * height * 4;
  if (rgbaBytes > budget.remainingDecodedBytes) {
    throw new BrushImportError(
      'ZIP_BOMB',
      `ABR decoded pixel volume exceeds ${BRUSH_IMPORT_LIMITS.maxUncompressedBytes} bytes`,
      { limit: BRUSH_IMPORT_LIMITS.maxUncompressedBytes },
    );
  }
  budget.remainingDecodedBytes -= rgbaBytes;
}

async function encodeSampledAsset(
  width: number,
  height: number,
  grayPixels: Uint8Array,
): Promise<{
  readonly asset: ImportedAsset;
  readonly previewPng: Uint8Array;
  readonly aspect: number;
  readonly angleOffsetDeg: number;
}> {
  const rgba = grayscaleToAlphaRgba(grayPixels);
  const oriented = orientBitmapTipForAspect(width, height, rgba);
  const webp = await encodeLosslessWebp(oriented.width, oriented.height, oriented.rgba);
  const hash = await hashBrushAssetBytes(webp);
  const previewPng = await renderTipPreviewPng(width, height, rgba, 'alpha');
  return {
    asset: { hash, mime: 'image/webp', bytes: webp, width: oriented.width, height: oriented.height },
    previewPng,
    aspect: oriented.aspect,
    angleOffsetDeg: oriented.angleOffsetDeg,
  };
}

// ---- ABR v1 / v2 parser ----

async function parseAbrV1OrV2(
  fileName: string,
  version: 1 | 2,
  count: number,
  r: BinReader,
): Promise<BrushImportAnalysis> {
  if (count > BRUSH_IMPORT_LIMITS.maxAbrBrushes) {
    throw new BrushImportError(
      'ABR_TOO_MANY_BRUSHES',
      `ABR contains ${count} brushes (max ${BRUSH_IMPORT_LIMITS.maxAbrBrushes})`,
      { count, limit: BRUSH_IMPORT_LIMITS.maxAbrBrushes },
    );
  }

  const baseName = stripFileExtension(fileName);
  const budget = createAbrBudget();
  const items: ImportBrushItem[] = [];
  const assets: Record<string, ImportedAsset> = {};

  for (let i = 0; i < count; i++) {
    chargeAbrBrush(budget);
    const brushType = r.u16();
    const brushSize = r.u32();
    r.ensure(brushSize);
    const sub = new BinReader(r.bytes, r.offset, r.offset + brushSize);
    r.skip(brushSize);

    if (brushType === 1) {
      // Computed brush
      sub.skip(4); // misc
      const spacingPct = sub.u16();
      const name = (version === 2 ? sub.unicodeString().trim() : '') || `${baseName} #${i + 1}`;
      const diameter = sub.u16();
      const roundness = sub.u16();
      const angle = sub.i16();
      const hardness = sub.u16();

      const sizeDefault = clampNumber(diameter, MIN_RASTER_BRUSH_SIZE_LOGICAL, MAX_RASTER_BRUSH_SIZE_LOGICAL);
      const aspect = clampNumber(roundness / 100, 0.05, 1);
      const preset: RasterBrushPresetBodyV1 = {
        schema: 1,
        id: makeBrushId('abr', name, `v${version}-${i}`),
        engine: 'dab',
        engineVersion: 1,
        name: name.slice(0, 128),
        size: { default: sizeDefault, min: 1, max: Math.max(300, sizeDefault) },
        tip: {
          kind: 'procedural',
          shape: aspect < 0.99 ? 'ellipse' : 'circle',
          hardness: clampNumber(hardness / 100, 0, 1),
          aspect,
          angleDeg: normalizeAngleDeg(angle),
          anchor: [0.5, 0.5],
          antiAlias: true,
        },
        stroke: {
          spacing: clampNumber(spacingPct / 100, 0.02, 5.0),
          scatterRadius: 0,
          rotationMode: 'fixed',
          rotationJitterDeg: 0,
          stabilizer: 'none',
        },
        paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
      };

      items.push({
        key: `${fileName}#${i}:${preset.id}`,
        name: preset.name,
        sourceFile: fileName,
        sourceFormat: 'abr',
        status: 'supported',
        reasons: [],
        omittedFeatures: [],
        missingResources: [],
        preset,
        defaultSelected: true,
        requiresOptIn: false,
      });
    } else if (brushType === 2) {
      // Sampled brush
      sub.skip(4); // misc
      const spacingPct = sub.u16();
      const name = (version === 2 ? sub.unicodeString().trim() : '') || `${baseName} #${i + 1}`;
      const antiAlias = sub.u8() !== 0;
      sub.skip(8); // bounds16 (4 x i16)
      const top = sub.i32();
      const left = sub.i32();
      const bottom = sub.i32();
      const right = sub.i32();
      const depth = sub.u16();
      const compression = sub.u8();

      if (depth !== 8) {
        throw new BrushImportError('ABR_MALFORMED', `Unsupported ABR sampled bit depth ${depth} (expected 8)`);
      }
      const width = right - left;
      const height = bottom - top;
      validateTipDimensions(width, height);
      chargeAbrDecodedPixels(budget, width, height);

      let gray: Uint8Array;
      if (compression === 0) {
        const needed = width * height;
        sub.ensure(needed);
        gray = sub.bytes.subarray(sub.offset, sub.offset + needed);
      } else if (compression === 1) {
        gray = decodePackBitsRows(sub.bytes, sub.offset, width, height, 'u16', sub.end).pixels;
      } else {
        throw new BrushImportError('ABR_MALFORMED', `Unsupported ABR compression mode ${compression}`);
      }

      const { asset, previewPng, aspect, angleOffsetDeg } = await encodeSampledAsset(width, height, gray);
      assets[asset.hash] = asset;

      const sizeDefault = clampNumber(
        Math.max(width, height),
        MIN_RASTER_BRUSH_SIZE_LOGICAL,
        MAX_RASTER_BRUSH_SIZE_LOGICAL,
      );
      const preset: RasterBrushPresetBodyV1 = {
        schema: 1,
        id: makeBrushId('abr', name, asset.hash),
        engine: 'dab',
        engineVersion: 1,
        name: name.slice(0, 128),
        size: { default: sizeDefault, min: 1, max: Math.max(300, sizeDefault) },
        tip: {
          kind: 'bitmap',
          assetHash: asset.hash,
          colorMode: 'alpha',
          aspect,
          angleDeg: normalizeAngleDeg(angleOffsetDeg),
          anchor: [0.5, 0.5],
          antiAlias,
        },
        stroke: {
          spacing: clampNumber(spacingPct / 100, 0.02, 5.0),
          scatterRadius: 0,
          rotationMode: 'fixed',
          rotationJitterDeg: 0,
          stabilizer: 'none',
        },
        paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
      };

      items.push({
        key: `${fileName}#${i}:${preset.id}`,
        name: preset.name,
        sourceFile: fileName,
        sourceFormat: 'abr',
        status: 'supported',
        reasons: [],
        omittedFeatures: [],
        missingResources: [],
        preset,
        previewPng,
        defaultSelected: true,
        requiresOptIn: false,
      });
    } else {
      items.push({
        key: `${fileName}#${i}:unsupported`,
        name: `${baseName} #${i + 1}`,
        sourceFile: fileName,
        sourceFormat: 'abr',
        status: 'unsupported-engine',
        reasons: [`Unsupported ABR v${version} brush type ${brushType}`],
        omittedFeatures: [],
        missingResources: [],
        defaultSelected: false,
        requiresOptIn: false,
      });
    }
  }

  return { items, assets, errors: [] };
}

// ---- ABR v6.1 / v6.2 Action Descriptor parser ----

type DescValue =
  | { readonly kind: 'obj'; readonly classId: string; readonly fields: Readonly<Record<string, DescValue>> }
  | { readonly kind: 'list'; readonly items: readonly DescValue[] }
  | { readonly kind: 'num'; readonly value: number; readonly unit?: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'str'; readonly value: string }
  | { readonly kind: 'enum'; readonly typeId: string; readonly valueId: string }
  | { readonly kind: 'other' };

function readDescriptorObject(r: BinReader, depth: number): Extract<DescValue, { kind: 'obj' }> {
  if (depth > BRUSH_IMPORT_LIMITS.maxAbrDescDepth) {
    throw new BrushImportError(
      'ABR_DESC_TOO_DEEP',
      `ABR descriptor nesting exceeds ${BRUSH_IMPORT_LIMITS.maxAbrDescDepth}`,
      { limit: BRUSH_IMPORT_LIMITS.maxAbrDescDepth },
    );
  }
  r.unicodeString(); // className (unused)
  const classId = r.keyString();
  const count = r.u32();
  if (count > 4096) {
    throw new BrushImportError('ABR_MALFORMED', `ABR descriptor item count too large (${count})`);
  }
  const fields: Record<string, DescValue> = Object.create(null) as Record<string, DescValue>;
  for (let i = 0; i < count; i++) {
    const key = r.keyString();
    fields[key] = readDescriptorValue(r, depth + 1, key);
  }
  return { kind: 'obj', classId, fields };
}

function readDescriptorValue(r: BinReader, depth: number, parentKey?: string): DescValue {
  if (depth > BRUSH_IMPORT_LIMITS.maxAbrDescDepth) {
    throw new BrushImportError(
      'ABR_DESC_TOO_DEEP',
      `ABR descriptor nesting exceeds ${BRUSH_IMPORT_LIMITS.maxAbrDescDepth}`,
      { limit: BRUSH_IMPORT_LIMITS.maxAbrDescDepth },
    );
  }
  const type = r.ascii(4);
  switch (type) {
    case 'Objc':
    case 'GlbO':
      return readDescriptorObject(r, depth);
    case 'VlLs': {
      const n = r.u32();
      // F3: Enforce maxAbrBrushes (512) BEFORE allocating top-level `Brsh` brush list entries
      const maxListLen = depth === 1 && parentKey === 'Brsh'
        ? BRUSH_IMPORT_LIMITS.maxAbrBrushes
        : BRUSH_IMPORT_LIMITS.maxAbrBrushes * 4;
      if (n > maxListLen) {
        throw new BrushImportError('ABR_TOO_MANY_BRUSHES', `ABR descriptor list too large (${n})`, {
          count: n,
          limit: maxListLen,
        });
      }
      const list: DescValue[] = [];
      for (let i = 0; i < n; i++) {
        list.push(readDescriptorValue(r, depth + 1));
      }
      return { kind: 'list', items: list };
    }
    case 'doub':
      return { kind: 'num', value: r.f64() };
    case 'UntF': {
      const unit = r.ascii(4);
      const value = r.f64();
      return { kind: 'num', value, unit };
    }
    case 'TEXT':
      return { kind: 'str', value: r.unicodeString() };
    case 'enum': {
      const typeId = r.keyString();
      const valueId = r.keyString();
      return { kind: 'enum', typeId, valueId };
    }
    case 'long':
      return { kind: 'num', value: r.i32() };
    case 'comp':
      r.skip(8);
      return { kind: 'other' };
    case 'bool':
      return { kind: 'bool', value: r.u8() !== 0 };
    case 'type':
    case 'GlbC':
      r.unicodeString();
      r.keyString();
      return { kind: 'other' };
    case 'tdta':
    case 'alis': {
      const len = r.u32();
      r.skip(len);
      return { kind: 'other' };
    }
    case 'obj ': {
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        const subType = r.ascii(4);
        if (subType === 'prop') {
          r.unicodeString();
          r.keyString();
          r.keyString();
        } else if (subType === 'Clss') {
          r.unicodeString();
          r.keyString();
        } else if (subType === 'Enmr') {
          r.unicodeString();
          r.keyString();
          r.keyString();
          r.keyString();
        } else if (subType === 'rele') {
          r.unicodeString();
          r.keyString();
          r.skip(4);
        } else if (subType === 'Idnt' || subType === 'indx') {
          r.skip(4);
        } else if (subType === 'name') {
          r.unicodeString();
          r.keyString();
          r.unicodeString();
        } else {
          throw new BrushImportError('ABR_MALFORMED', `Unsupported ABR reference subtype ${subType}`);
        }
      }
      return { kind: 'other' };
    }
    default:
      throw new BrushImportError('ABR_MALFORMED', `Unsupported ABR descriptor OS type ${type}`);
  }
}

function getNum(fields: Readonly<Record<string, DescValue>>, key: string): number | undefined {
  const v = fields[key];
  return v?.kind === 'num' && Number.isFinite(v.value) ? v.value : undefined;
}
function getBool(fields: Readonly<Record<string, DescValue>>, key: string): boolean {
  const v = fields[key];
  return v?.kind === 'bool' ? v.value : false;
}
function getStr(fields: Readonly<Record<string, DescValue>>, key: string): string | undefined {
  const v = fields[key];
  return v?.kind === 'str' ? v.value : undefined;
}
function getObj(fields: Readonly<Record<string, DescValue>>, key: string): Extract<DescValue, { kind: 'obj' }> | undefined {
  const v = fields[key];
  return v?.kind === 'obj' ? v : undefined;
}

interface DecodedSampledTip {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly aspect: number;
  readonly angleOffsetDeg: number;
  readonly asset: ImportedAsset;
  readonly previewPng: Uint8Array;
}

async function parseAbrV6Samp(
  r: BinReader,
  subVersion: 1 | 2,
  budget: AbrBudget,
): Promise<DecodedSampledTip[]> {
  const tips: DecodedSampledTip[] = [];
  const headerSkip = subVersion === 1 ? 9 : 263;

  while (r.remaining >= 4) {
    chargeAbrBrush(budget);
    const brushLen = r.u32();
    r.ensure(brushLen);
    const sub = new BinReader(r.bytes, r.offset, r.offset + brushLen);
    const pad = (4 - (brushLen % 4)) % 4;
    r.skip(brushLen);
    if (r.remaining >= pad) r.skip(pad);

    const sampleId = sub.pascalString();
    sub.skip(headerSkip);
    const top = sub.i32();
    const left = sub.i32();
    const bottom = sub.i32();
    const right = sub.i32();
    const depth = sub.u16();
    const compression = sub.u8();

    if (depth !== 8) {
      throw new BrushImportError('ABR_MALFORMED', `Unsupported ABR v6.${subVersion} bit depth ${depth} (expected 8)`);
    }
    const width = right - left;
    const height = bottom - top;
    validateTipDimensions(width, height);
    chargeAbrDecodedPixels(budget, width, height);

    let gray: Uint8Array;
    if (compression === 0) {
      const needed = width * height;
      sub.ensure(needed);
      gray = sub.bytes.subarray(sub.offset, sub.offset + needed);
    } else if (compression === 1) {
      gray = decodePackBitsRows(sub.bytes, sub.offset, width, height, 'u16', sub.end).pixels;
    } else {
      throw new BrushImportError('ABR_MALFORMED', `Unsupported ABR compression ${compression}`);
    }

    const { asset, previewPng, aspect, angleOffsetDeg } = await encodeSampledAsset(width, height, gray);
    tips.push({ id: sampleId, width, height, aspect, angleOffsetDeg, asset, previewPng });
  }

  return tips;
}

function buildPressureChannel(
  dynObj: Extract<DescValue, { kind: 'obj' }> | undefined,
  minPct: number,
  omitted: string[],
  label: string,
): MultiplicativeDynamicsChannel | undefined {
  if (!dynObj) return undefined;
  const control = getNum(dynObj.fields, 'bVTy') ?? 0;
  const jitterPct = getNum(dynObj.fields, 'jitter') ?? 0;
  if (control === 0 && jitterPct <= 0) return undefined;

  // Photoshop bVTy: 0=Off, 1=Fade, 2=Pen Pressure, 3=Pen Tilt, 4=Stylus Wheel
  const minVal = clampNumber(minPct / 100, 0, 1);
  if (control === 2) {
    if (jitterPct > 0) omitted.push(`${label} jitter`);
    return {
      combine: 'multiply',
      strength: 1,
      bindings: [{ sensor: 'pressure', curve: [[0, minVal], [1, 1]] }],
    };
  }
  if (control === 3) {
    if (jitterPct > 0) omitted.push(`${label} jitter`);
    return {
      combine: 'multiply',
      strength: 1,
      bindings: [{ sensor: 'tiltMagnitude', curve: [[0, minVal], [1, 1]] }],
    };
  }
  if (control === 0 && jitterPct > 0) {
    const strength = clampNumber(jitterPct / 100, 0, 1);
    return {
      combine: 'multiply',
      strength,
      bindings: [{ sensor: 'random', curve: [[0, minVal], [1, 1]] }],
    };
  }
  omitted.push(`${label} control (${control})`);
  return undefined;
}

async function parseAbrV6(
  fileName: string,
  subVersion: 1 | 2,
  r: BinReader,
): Promise<BrushImportAnalysis> {
  const baseName = stripFileExtension(fileName);
  const budget = createAbrBudget();
  const assets: Record<string, ImportedAsset> = {};
  let sampledTips: DecodedSampledTip[] = [];
  let descRoot: Extract<DescValue, { kind: 'obj' }> | null = null;

  while (r.remaining >= 12) {
    const sig = r.ascii(4);
    if (sig !== '8BIM') {
      throw new BrushImportError('ABR_MALFORMED', `Expected '8BIM' section header in ABR v6.${subVersion}, got '${sig}'`);
    }
    const tag = r.ascii(4);
    const secLen = r.u32();
    r.ensure(secLen);
    const secReader = new BinReader(r.bytes, r.offset, r.offset + secLen);
    r.skip(secLen);
    // Optional 4-byte section padding if next bytes aren't '8BIM'
    if (r.remaining >= 1 && r.remaining < 4) {
      r.skip(r.remaining);
    } else if (r.remaining >= 4 && r.bytes[r.offset] !== 0x38 /* '8' */) {
      const pad = (4 - (secLen % 4)) % 4;
      if (pad > 0 && r.remaining >= pad) r.skip(pad);
    }

    if (tag === 'samp') {
      const parsed = await parseAbrV6Samp(secReader, subVersion, budget);
      sampledTips = sampledTips.concat(parsed);
      for (const t of parsed) {
        assets[t.asset.hash] = t.asset;
      }
    } else if (tag === 'desc') {
      if (secReader.remaining >= 4) {
        secReader.u32(); // descriptor version (16)
        descRoot = readDescriptorObject(secReader, 0);
      }
    }
  }

  const tipById = new Map<string, DecodedSampledTip>();
  for (const tip of sampledTips) {
    tipById.set(tip.id, tip);
  }
  const usedTipIds = new Set<string>();
  const items: ImportBrushItem[] = [];

  const descList = descRoot?.fields.Brsh;
  if (descList?.kind === 'list' && descList.items.length > 0) {
    if (descList.items.length > BRUSH_IMPORT_LIMITS.maxAbrBrushes) {
      throw new BrushImportError(
        'ABR_TOO_MANY_BRUSHES',
        `ABR descriptor contains ${descList.items.length} presets (max ${BRUSH_IMPORT_LIMITS.maxAbrBrushes})`,
        { count: descList.items.length, limit: BRUSH_IMPORT_LIMITS.maxAbrBrushes },
      );
    }

    for (let i = 0; i < descList.items.length; i++) {
      const entry = descList.items[i];
      if (entry.kind !== 'obj') continue;
      const fields = entry.fields;
      const name = (getStr(fields, 'Nm  ') ?? `${baseName} #${i + 1}`).trim() || `${baseName} #${i + 1}`;
      const brsh = getObj(fields, 'Brsh');
      if (!brsh) continue;

      const omitted: string[] = [];
      if (getBool(fields, 'useTexture')) omitted.push('Texture');
      if (getBool(fields, 'useDualBrush')) omitted.push('Dual Brush');
      if (getBool(fields, 'useColorDynamics')) omitted.push('Color Dynamics');
      if (getBool(fields, 'Wtdg')) omitted.push('Wet Edges');
      if (getBool(fields, 'Nose')) omitted.push('Noise');

      const bf = brsh.fields;
      if (getBool(bf, 'flipX') || getBool(bf, 'flipY')) omitted.push('Tip Flip');

      const diameter = getNum(bf, 'Dmtr');
      const spacingPct = getNum(bf, 'Spcn') ?? 25;
      const angleDeg = normalizeAngleDeg(getNum(bf, 'Angl') ?? 0);
      const roundnessPct = getNum(bf, 'Rndn') ?? 100;

      const dynamics: {
        size?: MultiplicativeDynamicsChannel;
        opacity?: MultiplicativeDynamicsChannel;
        flow?: MultiplicativeDynamicsChannel;
      } = {};

      if (getBool(fields, 'useTipDynamics')) {
        const minDiam = getNum(fields, 'minimumDiameter') ?? 0;
        const sizeCh = buildPressureChannel(getObj(fields, 'szVr'), minDiam, omitted, 'Size');
        if (sizeCh) dynamics.size = sizeCh;
      }
      if (getBool(fields, 'usePaintDynamics') || getBool(fields, 'useOpacityDynamics')) {
        const opCh = buildPressureChannel(getObj(fields, 'opVr'), 0, omitted, 'Opacity');
        if (opCh) dynamics.opacity = opCh;
        const flCh = buildPressureChannel(getObj(fields, 'prVr'), 0, omitted, 'Flow');
        if (flCh) dynamics.flow = flCh;
      }

      let scatterRadius = 0;
      if (getBool(fields, 'useScatter')) {
        const sctr = getNum(fields, 'Sctr') ?? getNum(getObj(fields, 'scatterDynamics')?.fields ?? {}, 'jitter') ?? 0;
        scatterRadius = clampNumber(sctr / 100, 0, 10);
      }

      const hasDynamics = Object.keys(dynamics).length > 0;

      if (brsh.classId === 'computedBrush') {
        const hardnessPct = getNum(bf, 'Hrdn') ?? 100;
        const sizeDefault = clampNumber(diameter ?? 24, MIN_RASTER_BRUSH_SIZE_LOGICAL, MAX_RASTER_BRUSH_SIZE_LOGICAL);
        const aspect = clampNumber(roundnessPct / 100, 0.05, 1);

        const preset: RasterBrushPresetBodyV1 = {
          schema: 1,
          id: makeBrushId('abr', name, `c-${i}`),
          engine: 'dab',
          engineVersion: 1,
          name: name.slice(0, 128),
          size: { default: sizeDefault, min: 1, max: Math.max(300, sizeDefault) },
          tip: {
            kind: 'procedural',
            shape: aspect < 0.99 ? 'ellipse' : 'circle',
            hardness: clampNumber(hardnessPct / 100, 0, 1),
            aspect,
            angleDeg,
            anchor: [0.5, 0.5],
            antiAlias: true,
          },
          stroke: {
            spacing: clampNumber(spacingPct / 100, 0.02, 5.0),
            scatterRadius,
            rotationMode: 'fixed',
            rotationJitterDeg: 0,
            stabilizer: 'none',
          },
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
          ...(hasDynamics ? { dynamics: dynamics as RasterBrushDynamicsV1 } : {}),
        };

        const isApprox = omitted.length > 0;
        items.push({
          key: `${fileName}#${i}:${preset.id}`,
          name: preset.name,
          sourceFile: fileName,
          sourceFormat: 'abr',
          status: isApprox ? 'approximated' : 'supported',
          reasons: isApprox ? [`Omitted Photoshop options: ${omitted.join(', ')}`] : [],
          omittedFeatures: omitted,
          missingResources: [],
          preset,
          defaultSelected: !isApprox,
          requiresOptIn: isApprox,
        });
      } else if (brsh.classId === 'sampledBrush') {
        const refId = getStr(bf, 'sampledData');
        const tip = refId ? tipById.get(refId) : undefined;
        if (!tip) {
          items.push({
            key: `${fileName}#${i}:missing`,
            name,
            sourceFile: fileName,
            sourceFormat: 'abr',
            status: 'missing-resources',
            reasons: [`Sampled tip ${refId ?? '(unnamed)'} not found in ABR samp section`],
            omittedFeatures: omitted,
            missingResources: [refId ?? 'sampledData'],
            defaultSelected: false,
            requiresOptIn: false,
          });
          continue;
        }
        usedTipIds.add(tip.id);

        const sizeDefault = clampNumber(
          diameter ?? Math.max(tip.width, tip.height),
          MIN_RASTER_BRUSH_SIZE_LOGICAL,
          MAX_RASTER_BRUSH_SIZE_LOGICAL,
        );
        const aspect = clampNumber(tip.aspect * (roundnessPct / 100), 0.05, 1);

        const preset: RasterBrushPresetBodyV1 = {
          schema: 1,
          id: makeBrushId('abr', name, tip.asset.hash),
          engine: 'dab',
          engineVersion: 1,
          name: name.slice(0, 128),
          size: { default: sizeDefault, min: 1, max: Math.max(300, sizeDefault) },
          tip: {
            kind: 'bitmap',
            assetHash: tip.asset.hash,
            colorMode: 'alpha',
            aspect,
            angleDeg: normalizeAngleDeg(angleDeg + tip.angleOffsetDeg),
            anchor: [0.5, 0.5],
            antiAlias: true,
          },
          stroke: {
            spacing: clampNumber(spacingPct / 100, 0.02, 5.0),
            scatterRadius,
            rotationMode: 'fixed',
            rotationJitterDeg: 0,
            stabilizer: 'none',
          },
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
          ...(hasDynamics ? { dynamics: dynamics as RasterBrushDynamicsV1 } : {}),
        };

        const isApprox = omitted.length > 0;
        items.push({
          key: `${fileName}#${i}:${preset.id}`,
          name: preset.name,
          sourceFile: fileName,
          sourceFormat: 'abr',
          status: isApprox ? 'approximated' : 'supported',
          reasons: isApprox ? [`Omitted Photoshop options: ${omitted.join(', ')}`] : [],
          omittedFeatures: omitted,
          missingResources: [],
          preset,
          previewPng: tip.previewPng,
          defaultSelected: !isApprox,
          requiresOptIn: isApprox,
        });
      } else {
        // Unsupported procedural brush (bristleBrush, erodibleTip, airbrushTip, etc.)
        items.push({
          key: `${fileName}#${i}:unsupported`,
          name,
          sourceFile: fileName,
          sourceFormat: 'abr',
          status: 'unsupported-engine',
          reasons: [`Unsupported Photoshop brush type: ${brsh.classId}`],
          omittedFeatures: omitted,
          missingResources: [],
          defaultSelected: false,
          requiresOptIn: false,
        });
      }
    }
  }

  // Any remaining sampled tips without matching desc preset -> Tip recovered only (opt-in)
  // F3: Enforce 512-brush ceiling across combined descriptor brushes + orphan recovered tips
  let orphanIdx = 0;
  for (const tip of sampledTips) {
    if (usedTipIds.has(tip.id)) continue;
    if (items.length >= BRUSH_IMPORT_LIMITS.maxAbrBrushes) {
      throw new BrushImportError(
        'ABR_TOO_MANY_BRUSHES',
        `ABR contains more than ${BRUSH_IMPORT_LIMITS.maxAbrBrushes} brushes across descriptors and recovered tips`,
        { limit: BRUSH_IMPORT_LIMITS.maxAbrBrushes },
      );
    }
    orphanIdx++;
    const name = `${baseName} Tip #${orphanIdx}`;
    const sizeDefault = clampNumber(
      Math.max(tip.width, tip.height),
      MIN_RASTER_BRUSH_SIZE_LOGICAL,
      MAX_RASTER_BRUSH_SIZE_LOGICAL,
    );
    const preset: RasterBrushPresetBodyV1 = {
      schema: 1,
      id: makeBrushId('abr-tip', name, tip.asset.hash),
      engine: 'dab',
      engineVersion: 1,
      name: name.slice(0, 128),
      size: { default: sizeDefault, min: 1, max: Math.max(300, sizeDefault) },
      tip: {
        kind: 'bitmap',
        assetHash: tip.asset.hash,
        colorMode: 'alpha',
        aspect: tip.aspect,
        angleDeg: normalizeAngleDeg(tip.angleOffsetDeg),
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
      stroke: {
        spacing: 0.15,
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    };

    items.push({
      key: `${fileName}#tip-${orphanIdx}:${preset.id}`,
      name: preset.name,
      sourceFile: fileName,
      sourceFormat: 'abr',
      status: 'tip-recovered-only',
      reasons: ['Preset descriptor absent or incomplete; recovered bitmap tip as starter brush'],
      omittedFeatures: ['Preset descriptor'],
      missingResources: [],
      preset,
      previewPng: tip.previewPng,
      defaultSelected: false,
      requiresOptIn: true,
    });
  }

  return { items, assets, errors: [] };
}

/**
 * Parses Photoshop `.abr` files under a strict version allowlist:
 * only `v1`, `v2`, `v6.1`, and `v6.2` are accepted.
 */
export async function parseAbrFile(
  fileName: string,
  bytes: Uint8Array,
): Promise<BrushImportAnalysis> {
  if (bytes.byteLength < 4) {
    throw new BrushImportError('ABR_MALFORMED', 'File too small to be a Photoshop .abr brush pack');
  }
  const r = new BinReader(bytes);
  const major = r.u16();
  const second = r.u16();

  if (major === 1 || major === 2) {
    return parseAbrV1OrV2(fileName, major, second, r);
  }
  if (major === 6 && (second === 1 || second === 2)) {
    return parseAbrV6(fileName, second, r);
  }

  throw new BrushImportError(
    'ABR_UNSUPPORTED_VERSION',
    `Unsupported Photoshop .abr version ${major}.${second} (supported: v1, v2, v6.1, v6.2)`,
    { version: `${major}.${second}` },
  );
}
