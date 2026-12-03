import { hashBrushAssetBytes } from '../store';
import { decodeGbrV2 } from './gbr';
import { decodeGih } from './gih';
import {
  mapKritaPreset,
  type KritaMaskingResolution,
  type KritaTextureResolution,
  type KritaTipResolution,
  type ParsedKritaPreset,
  type ResolvedKritaTip,
} from './krita-mapper';
import { BRUSH_IMPORT_LIMITS, BrushImportError, fileExtensionLower } from './limits';
import { md5Hex } from './md5';
import { decodePngRgba, readPngMetadataAndHeader } from './png';
import { clampNumber, normalizePngTipRgba, orientBitmapTipForAspect, stripFileExtension } from './png-tip';
import type { BrushImportAnalysis, ImportBrushItem, ImportFileError, ImportFileInput, ImportedAsset } from './types';
import { encodeLosslessWebp } from './webp-codec';
import { parseXmlStrict, type XmlElement } from './xml';
import { readZipBounded } from './zip';

const ALLOWED_KPP_VERSIONS = new Set(['2.2', '5.0']);

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function decodeBase64Bounded(raw: string, maxBytes: number): Uint8Array {
  const cleaned = raw.replace(/\s+/g, '');
  const estimated = Math.floor((cleaned.length * 3) / 4);
  if (estimated > maxBytes) {
    throw new BrushImportError('ZIP_BOMB', `Embedded Krita resource exceeds ${maxBytes} bytes`, { limit: maxBytes });
  }
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Parses a single Krita `.kpp` file (v2.2 or v5.0):
 * - Requires PNG text key `version` in `{'2.2', '5.0'}` (no silent fallback to XML)
 * - Rejects duplicate conflicting `version` or `preset` chunks and XML mismatches
 * - Accepts any valid PNG preview dimensions (including `1x1`)
 */
export async function parseKppFile(
  fileName: string,
  bytes: Uint8Array,
  sourceFormat: 'kpp' | 'bundle' = 'kpp',
): Promise<ParsedKritaPreset> {
  // Enforce XML byte ceiling on PNG text metadata before decoding preset payload (F5)
  const kppPngLimits = { maxTextBytes: BRUSH_IMPORT_LIMITS.maxXmlBytes };
  const meta = await readPngMetadataAndHeader(bytes, kppPngLimits);
  // Also ensure preview PNG is decodable (arbitrary valid dimensions including 1x1)
  await decodePngRgba(bytes, kppPngLimits);

  const versionChunks = meta.textChunks.filter((c) => c.keyword === 'version');
  const presetChunks = meta.textChunks.filter((c) => c.keyword === 'preset');

  if (versionChunks.length === 0) {
    throw new BrushImportError(
      'KPP_INVALID_METADATA',
      `Krita .kpp '${fileName}' is missing required PNG 'version' chunk`,
      { file: fileName },
    );
  }
  const normalizedVersions = new Set(versionChunks.map((c) => c.text.trim()));
  if (normalizedVersions.size > 1) {
    throw new BrushImportError(
      'KPP_VERSION_CONFLICT',
      `Conflicting PNG 'version' chunks in '${fileName}': ${[...normalizedVersions].join(', ')}`,
      { file: fileName },
    );
  }
  const pngVersion = versionChunks[0].text.trim();
  if (!ALLOWED_KPP_VERSIONS.has(pngVersion)) {
    throw new BrushImportError(
      'KPP_UNSUPPORTED_VERSION',
      `Unsupported Krita .kpp version '${pngVersion}' (supported: 2.2, 5.0)`,
      { version: pngVersion },
    );
  }

  if (presetChunks.length === 0) {
    throw new BrushImportError(
      'KPP_INVALID_METADATA',
      `Krita .kpp '${fileName}' is missing required PNG 'preset' chunk`,
      { file: fileName },
    );
  }
  const uniquePresets = new Set(presetChunks.map((c) => c.text.trim()));
  if (uniquePresets.size > 1) {
    throw new BrushImportError(
      'KPP_INVALID_METADATA',
      `Conflicting duplicate PNG 'preset' chunks in '${fileName}'`,
      { file: fileName },
    );
  }

  const root = parseXmlStrict(presetChunks[0].text);
  if (root.tag !== 'Preset') {
    throw new BrushImportError('KPP_INVALID_METADATA', `Expected <Preset> root in '${fileName}', got <${root.tag}>`);
  }

  // F8: Compare ANY present XML version attribute against PNG version, including empty/whitespace
  if (Object.prototype.hasOwnProperty.call(root.attrs, 'version')) {
    const xmlVersion = root.attrs.version.trim();
    if (xmlVersion !== pngVersion) {
      throw new BrushImportError(
        'KPP_VERSION_CONFLICT',
        `PNG version '${pngVersion}' conflicts with XML Preset version '${xmlVersion}' in '${fileName}'`,
        { pngVersion, xmlVersion },
      );
    }
  }

  const params = new Map<string, string>();
  const embeddedResources: { type: 'brushes' | 'patterns'; name: string; md5?: string; bytes: Uint8Array }[] = [];

  for (const child of root.children) {
    if (child.tag === 'param' && child.attrs.name) {
      params.set(child.attrs.name, child.text);
    } else if (child.tag === 'resources') {
      for (const resEl of child.children) {
        if (resEl.tag !== 'resource') continue;
        const resTypeRaw = (resEl.attrs.type ?? '').toLowerCase();
        if (resTypeRaw && resTypeRaw !== 'brushes' && resTypeRaw !== 'patterns') continue;
        const resType: 'brushes' | 'patterns' = resTypeRaw === 'patterns' ? 'patterns' : 'brushes';
        const resName = (resEl.attrs.filename ?? resEl.attrs.name ?? '').trim();
        const resMd5 = (resEl.attrs.md5sum ?? resEl.attrs.md5 ?? '').trim().toLowerCase() || undefined;
        if (resEl.text.trim().length > 0 && resName) {
          const decoded = decodeBase64Bounded(resEl.text, BRUSH_IMPORT_LIMITS.maxUncompressedBytes / 4);
          embeddedResources.push({ type: resType, name: resName, md5: resMd5, bytes: decoded });
        }
      }
    }
  }

  let brushXml: XmlElement | null = null;
  const brushDef = params.get('brush_definition');
  if (brushDef && brushDef.trim().startsWith('<')) {
    brushXml = parseXmlStrict(brushDef);
  }

  const name = (root.attrs.name ?? '').trim() || stripFileExtension(fileName);
  const paintOpId = (root.attrs.paintopid ?? '').trim().toLowerCase();

  return {
    fileName,
    sourceFormat,
    version: pngVersion as '2.2' | '5.0',
    name,
    paintOpId,
    root,
    params,
    brushXml,
    previewPng: bytes,
    previewWidth: meta.width,
    previewHeight: meta.height,
    embeddedResources,
  };
}

interface PoolResourceEntry {
  readonly name: string;
  readonly md5: string;
  readonly bytes: Uint8Array;
}

interface ResourcePool {
  readonly byComputedMd5: Map<string, PoolResourceEntry>;
  readonly byDeclaredMd5: Map<string, PoolResourceEntry[]>;
  readonly byName: Map<string, PoolResourceEntry[]>;
  readonly byBaseLower: Map<string, PoolResourceEntry[]>;
}

function createResourcePool(): ResourcePool {
  return {
    byComputedMd5: new Map(),
    byDeclaredMd5: new Map(),
    byName: new Map(),
    byBaseLower: new Map(),
  };
}

function pushUniqueByMd5(list: PoolResourceEntry[], entry: PoolResourceEntry): void {
  if (!list.some((x) => x.md5 === entry.md5 && x.name === entry.name)) {
    list.push(entry);
  }
}

async function decodePatV1ToRgba(bytes: Uint8Array): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> {
  if (bytes.byteLength < 24) {
    throw new BrushImportError('GBR_MALFORMED', 'PAT file too small for v1 header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = view.getUint32(0, false);
  const version = view.getUint32(4, false);
  const width = view.getUint32(8, false);
  const height = view.getUint32(12, false);
  const bpp = view.getUint32(16, false);
  const magic = String.fromCharCode(bytes[20], bytes[21], bytes[22], bytes[23]);

  if (version !== 1 || magic !== 'GPAT') {
    throw new BrushImportError('GBR_MALFORMED', `Invalid GIMP pattern header (version=${version}, magic='${magic}')`);
  }
  if (
    width < BRUSH_IMPORT_LIMITS.minImageDimension || width > BRUSH_IMPORT_LIMITS.maxImageDimension
    || height < BRUSH_IMPORT_LIMITS.minImageDimension || height > BRUSH_IMPORT_LIMITS.maxImageDimension
  ) {
    throw new BrushImportError('PNG_DIMENSIONS_OUT_OF_RANGE', `PAT dimensions ${width}x${height} out of range`);
  }
  if (bpp !== 1 && bpp !== 2 && bpp !== 3 && bpp !== 4) {
    throw new BrushImportError('GBR_MALFORMED', `Unsupported PAT bpp ${bpp}`);
  }
  if (headerSize < 24 || headerSize + width * height * bpp > bytes.byteLength) {
    throw new BrushImportError('GBR_MALFORMED', 'Truncated PAT pattern pixel data');
  }
  if (width * height * 4 > BRUSH_IMPORT_LIMITS.maxGihTotalRgbaBytes) {
    throw new BrushImportError('ZIP_BOMB', 'PAT RGBA size exceeds limit');
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  const pxCount = width * height;
  for (let i = 0; i < pxCount; i++) {
    const s = headerSize + i * bpp;
    const d = i * 4;
    if (bpp === 1) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = bytes[s];
      rgba[d + 3] = 255;
    } else if (bpp === 2) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = bytes[s];
      rgba[d + 3] = bytes[s + 1];
    } else if (bpp === 3) {
      rgba[d] = bytes[s];
      rgba[d + 1] = bytes[s + 1];
      rgba[d + 2] = bytes[s + 2];
      rgba[d + 3] = 255;
    } else {
      rgba[d] = bytes[s];
      rgba[d + 1] = bytes[s + 1];
      rgba[d + 2] = bytes[s + 2];
      rgba[d + 3] = bytes[s + 3];
    }
  }
  return { width, height, rgba };
}

async function decodeKritaPatternBytes(
  resName: string,
  resBytes: Uint8Array,
  assets: Record<string, ImportedAsset>,
): Promise<KritaTextureResolution> {
  const isPng = resBytes.byteLength >= 8 && resBytes[0] === 0x89 && resBytes[1] === 0x50 && resBytes[2] === 0x4e && resBytes[3] === 0x47;
  const isPat = resBytes.byteLength >= 24 && resBytes[20] === 0x47 && resBytes[21] === 0x50 && resBytes[22] === 0x41 && resBytes[23] === 0x54;

  let width: number;
  let height: number;
  let rgba: Uint8ClampedArray;
  try {
    if (isPng) {
      const dec = await decodePngRgba(resBytes);
      width = dec.width;
      height = dec.height;
      rgba = dec.rgba;
    } else if (isPat) {
      const dec = await decodePatV1ToRgba(resBytes);
      width = dec.width;
      height = dec.height;
      rgba = dec.rgba;
    } else {
      return {
        status: 'unsupported-format',
        resourceName: resName,
        reason: `Pattern resource '${resName}' is not a supported PNG or GIMP .pat v1 file`,
      };
    }
  } catch (err) {
    if (err instanceof BrushImportError) {
      return {
        status: 'unsupported-format',
        resourceName: resName,
        reason: `Pattern resource '${resName}' failed validation: ${err.message}`,
      };
    }
    throw err;
  }

  const webp = await encodeLosslessWebp(width, height, rgba);
  const hash = await hashBrushAssetBytes(webp);
  const asset: ImportedAsset = { hash, mime: 'image/webp', bytes: webp, width, height };
  assets[hash] = asset;
  return { status: 'resolved', asset };
}

function base64ToHexMd5(b64: string | undefined): string {
  if (!b64 || !b64.trim()) return '';
  try {
    const raw = decodeBase64Bounded(b64.trim(), 64);
    let hex = '';
    for (let i = 0; i < raw.length; i++) hex += raw[i].toString(16).padStart(2, '0');
    return hex.toLowerCase();
  } catch {
    return '';
  }
}

async function resolveKritaPresetTexture(
  parsed: ParsedKritaPreset,
  patternPool: ResourcePool,
  assets: Record<string, ImportedAsset>,
): Promise<KritaTextureResolution> {
  const enabledStr = parsed.params.get('Texture/Pattern/Enabled')?.trim().toLowerCase();
  if (enabledStr !== 'true' && enabledStr !== '1') {
    return { status: 'none' };
  }

  const fileName = (parsed.params.get('Texture/Pattern/PatternFileName') ?? '').trim();
  const patName = (parsed.params.get('Texture/Pattern/Name') ?? '').trim();
  const md5Sum = (parsed.params.get('Texture/Pattern/PatternMD5Sum') ?? '').trim().toLowerCase()
    || base64ToHexMd5(parsed.params.get('Texture/Pattern/PatternMD5'));
  const label = fileName || patName || md5Sum || '(missing pattern)';

  const embPatterns = parsed.embeddedResources.filter((r) => r.type === 'patterns');

  // 1. Exact computed MD5 across embedded & pool
  if (md5Sum) {
    for (const emb of embPatterns) {
      if (md5Hex(emb.bytes) === md5Sum) {
        return decodeKritaPatternBytes(emb.name, emb.bytes, assets);
      }
    }
    const poolComputed = patternPool.byComputedMd5.get(md5Sum);
    if (poolComputed) {
      return decodeKritaPatternBytes(poolComputed.name, poolComputed.bytes, assets);
    }
    const declaredPool = patternPool.byDeclaredMd5.get(md5Sum) ?? [];
    if (declaredPool.length === 1) {
      return decodeKritaPatternBytes(declaredPool[0].name, declaredPool[0].bytes, assets);
    }
  }

  // 2. Match by filename / basename / stem name in embedded or pool
  const matchNames = [fileName, patName].filter(Boolean);
  for (const candidate of matchNames) {
    const targetBase = baseName(candidate).toLowerCase();
    const targetStem = stripFileExtension(targetBase);

    const embHit = embPatterns.find((e) => {
      const b = baseName(e.name).toLowerCase();
      return e.name === candidate || b === targetBase || stripFileExtension(b) === targetStem;
    });
    if (embHit) {
      return decodeKritaPatternBytes(embHit.name, embHit.bytes, assets);
    }

    const poolExact = patternPool.byName.get(candidate) ?? [];
    const poolBase = poolExact.length > 0 ? poolExact : (patternPool.byBaseLower.get(targetBase) ?? []);
    const uniqueByMd5 = new Map<string, PoolResourceEntry>();
    for (const item of poolBase) uniqueByMd5.set(item.md5, item);
    if (uniqueByMd5.size === 1) {
      const only = uniqueByMd5.values().next().value!;
      return decodeKritaPatternBytes(only.name, only.bytes, assets);
    }
    const stemByMd5 = new Map<string, PoolResourceEntry>();
    for (const [baseKey, entries] of patternPool.byBaseLower) {
      if (stripFileExtension(baseKey) === targetStem) {
        for (const item of entries) stemByMd5.set(item.md5, item);
      }
    }
    if (stemByMd5.size === 1) {
      const only = stemByMd5.values().next().value!;
      return decodeKritaPatternBytes(only.name, only.bytes, assets);
    }
  }

  // 3. Inline base64 Texture/Pattern/Pattern (Krita 5 stores embedded pattern PNG/PAT here;
  // some presets wrap the PNG base64 string inside Qt QByteArray base64).
  const inlineB64 = parsed.params.get('Texture/Pattern/Pattern')?.trim();
  if (inlineB64) {
    let decoded = decodeBase64Bounded(inlineB64, BRUSH_IMPORT_LIMITS.maxUncompressedBytes / 4);
    const isPngOrPat =
      (decoded.byteLength >= 8 && decoded[0] === 0x89 && decoded[1] === 0x50 && decoded[2] === 0x4e && decoded[3] === 0x47)
      || (decoded.byteLength >= 24 && decoded[20] === 0x47 && decoded[21] === 0x50 && decoded[22] === 0x41 && decoded[23] === 0x54);
    if (!isPngOrPat && decoded.byteLength > 16) {
      const asciiPrefix = String.fromCharCode(...decoded.subarray(0, 8));
      if (asciiPrefix.startsWith('iVBORw0K') || /^[A-Za-z0-9+/]{8}$/.test(asciiPrefix)) {
        const innerB64 = new TextDecoder('ascii', { fatal: false }).decode(decoded).trim();
        const inner = decodeBase64Bounded(innerB64, BRUSH_IMPORT_LIMITS.maxUncompressedBytes / 4);
        if (inner.byteLength > 0) decoded = inner;
      }
    }
    if (decoded.byteLength > 0) {
      return decodeKritaPatternBytes(label, decoded, assets);
    }
  }

  return {
    status: 'missing',
    resourceName: label,
    reason: `Referenced texture pattern '${label}' was not found`,
  };
}

async function resolveKritaMaskingBrush(
  parsed: ParsedKritaPreset,
  pool: ResourcePool,
  assets: Record<string, ImportedAsset>,
): Promise<KritaMaskingResolution> {
  const isTrue = (v: string | undefined) => {
    const s = (v ?? '').trim().toLowerCase();
    return s === 'true' || s === '1';
  };
  const enabled =
    isTrue(parsed.params.get('MaskingBrush/Enabled'))
    || isTrue(parsed.params.get('MaskedBrush/Enabled'))
    || isTrue(parsed.params.get('useMaskedBrush'));
  if (!enabled) {
    return { status: 'none' };
  }

  const prefix = 'MaskingBrush/Preset/';
  const subParams = new Map<string, string>();
  for (const [k, v] of parsed.params) {
    if (k.startsWith(prefix)) {
      subParams.set(k.slice(prefix.length), v);
    }
  }
  // Krita masking brushes default to build-up at full opacity unless specified otherwise
  if (!subParams.has('PaintOpAction')) {
    subParams.set('PaintOpAction', '1');
  }

  let subBrushXml: XmlElement | null = null;
  const subBrushDef = subParams.get('brush_definition');
  if (subBrushDef && subBrushDef.trim().startsWith('<')) {
    subBrushXml = parseXmlStrict(subBrushDef);
  }

  const subParsed: ParsedKritaPreset = {
    ...parsed,
    name: `${parsed.name} (Mask)`,
    paintOpId: 'paintbrush',
    params: subParams,
    brushXml: subBrushXml,
  };
  const tipResolution = await resolveKritaPresetTip(subParsed, pool, assets);
  if (tipResolution.status === 'missing' || tipResolution.status === 'unsupported-format') {
    return {
      status: tipResolution.status,
      resourceName: tipResolution.resourceName,
      reason: tipResolution.reason,
    };
  }
  return {
    status: 'resolved',
    preset: subParsed,
    tipResolution,
  };
}

function addResourceToPool(pool: ResourcePool, name: string, bytes: Uint8Array, declaredMd5?: string): void {
  const computedMd5 = md5Hex(bytes);
  const entry: PoolResourceEntry = { name, md5: computedMd5, bytes };
  pool.byComputedMd5.set(computedMd5, entry);
  const normalizedDeclared = declaredMd5?.trim().toLowerCase();
  if (normalizedDeclared) {
    const aliasList = pool.byDeclaredMd5.get(normalizedDeclared) ?? [];
    pushUniqueByMd5(aliasList, entry);
    pool.byDeclaredMd5.set(normalizedDeclared, aliasList);
  }
  const exactList = pool.byName.get(name) ?? [];
  pushUniqueByMd5(exactList, entry);
  pool.byName.set(name, exactList);

  const baseKey = baseName(name).toLowerCase();
  const baseList = pool.byBaseLower.get(baseKey) ?? [];
  pushUniqueByMd5(baseList, entry);
  pool.byBaseLower.set(baseKey, baseList);
}

async function decodeKritaTipResource(
  resName: string,
  resBytes: Uint8Array,
  assets: Record<string, ImportedAsset>,
  preserveRawRgba = false,
): Promise<KritaTipResolution> {
  const ext = fileExtensionLower(resName);

  if (ext === '.gih') {
    try {
      const gih = decodeGih(resBytes);
      const webp = await encodeLosslessWebp(gih.width, gih.height, gih.rgba, { maxWidth: 16384 });
      const hash = await hashBrushAssetBytes(webp);
      const asset: ImportedAsset = {
        hash,
        mime: 'image/webp',
        bytes: webp,
        width: gih.width,
        height: gih.height,
      };
      assets[hash] = asset;
      const tip: ResolvedKritaTip = {
        kind: 'pipe',
        asset,
        frameCount: gih.frameCount,
        select: gih.select,
        axes: gih.axes,
        colorMode: gih.colorMode,
        width: gih.frameWidth,
        height: gih.frameHeight,
        aspect: clampNumber(gih.frameHeight / Math.max(1, gih.frameWidth), 0.05, 1),
        angleOffsetDeg: gih.angleOffsetDeg,
        defaultSpacing: gih.spacing,
      };
      return { status: 'resolved', tip, resourceName: resName };
    } catch (err) {
      if (err instanceof BrushImportError) {
        return {
          status: 'unsupported-format',
          resourceName: resName,
          reason: `Brush tip resource '${resName}' (.gih) failed validation: ${err.message}`,
        };
      }
      throw err;
    }
  }

  if (ext === '.gbr') {
    try {
      const gbr = decodeGbrV2(resBytes);
      const oriented = orientBitmapTipForAspect(gbr.width, gbr.height, gbr.rgba);
      const webp = await encodeLosslessWebp(oriented.width, oriented.height, oriented.rgba);
      const hash = await hashBrushAssetBytes(webp);
      const asset: ImportedAsset = {
        hash,
        mime: 'image/webp',
        bytes: webp,
        width: oriented.width,
        height: oriented.height,
      };
      assets[hash] = asset;
      const tip: ResolvedKritaTip = {
        kind: 'bitmap',
        asset,
        colorMode: gbr.colorMode,
        width: oriented.width,
        height: oriented.height,
        aspect: oriented.aspect,
        angleOffsetDeg: oriented.angleOffsetDeg,
        defaultSpacing: gbr.spacing,
      };
      return { status: 'resolved', tip, resourceName: resName };
    } catch (err) {
      if (err instanceof BrushImportError && err.code === 'GBR_UNSUPPORTED_VERSION') {
        return {
          status: 'unsupported-format',
          resourceName: resName,
          reason: `Brush tip resource '${resName}' uses unsupported .gbr version (only v2 is supported)`,
        };
      }
      throw err;
    }
  }

  if (ext === '.png') {
    const decoded = await decodePngRgba(resBytes);
    const normalized = normalizePngTipRgba(decoded.rgba, preserveRawRgba ? 'rgba' : 'auto');
    const oriented = orientBitmapTipForAspect(decoded.width, decoded.height, normalized.rgba);
    const webp = await encodeLosslessWebp(oriented.width, oriented.height, oriented.rgba);
    const hash = await hashBrushAssetBytes(webp);
    const asset: ImportedAsset = {
      hash,
      mime: 'image/webp',
      bytes: webp,
      width: oriented.width,
      height: oriented.height,
    };
    assets[hash] = asset;
    return {
      status: 'resolved',
      tip: {
        kind: 'bitmap',
        asset,
        colorMode: normalized.colorMode,
        width: oriented.width,
        height: oriented.height,
        aspect: oriented.aspect,
        angleOffsetDeg: oriented.angleOffsetDeg,
      },
      resourceName: resName,
    };
  }

  if (ext === '.svg') {
    return {
      status: 'unsupported-format',
      resourceName: resName,
      reason: `Brush tip resource '${resName}' uses unsupported SVG format`,
    };
  }

  return {
    status: 'unsupported-format',
    resourceName: resName,
    reason: `Brush tip resource '${resName}' uses unsupported format '${ext || '(unknown)'}'`,
  };
}

async function resolveKritaPresetTip(
  parsed: ParsedKritaPreset,
  pool: ResourcePool,
  assets: Record<string, ImportedAsset>,
): Promise<KritaTipResolution> {
  const brushEl = parsed.brushXml;
  if (!brushEl) return { status: 'none' };

  const brushType = (brushEl.attrs.type ?? '').trim().toLowerCase();
  if (brushType === 'auto_brush' || brushType === '') {
    return { status: 'none' };
  }

  const rawBrushApp = (brushEl.attrs.brushApplication ?? brushEl.attrs.BrushApplication ?? '').trim().toLowerCase();
  const hasPreserveLightness =
    brushEl.attrs.preserveLightness === '1'
    || brushEl.attrs.preserveLightness === 'true';
  const preserveRawRgba =
    rawBrushApp === '1' || rawBrushApp === 'imagestamp'
    || rawBrushApp === '2' || rawBrushApp === 'lightnessmap' || rawBrushApp === 'lightness_map'
    || hasPreserveLightness;

  const refFilename = (brushEl.attrs.filename ?? '').trim();
  const refMd5 = (brushEl.attrs.md5sum ?? brushEl.attrs.md5 ?? '').trim().toLowerCase();

  // F10: Resolve EXACT COMPUTED MD5 matches across ALL sources (embedded -> pool) FIRST,
  // so a stale declared MD5 alias can NEVER override a resource whose actual bytes match.
  if (refMd5) {
    for (const emb of parsed.embeddedResources) {
      if (md5Hex(emb.bytes) === refMd5) {
        return decodeKritaTipResource(emb.name, emb.bytes, assets, preserveRawRgba);
      }
    }
    const poolComputed = pool.byComputedMd5.get(refMd5);
    if (poolComputed) {
      return decodeKritaTipResource(poolComputed.name, poolComputed.bytes, assets, preserveRawRgba);
    }

    // Compatibility fallback: declared MD5 aliases across embedded + pool; reject conflicting aliases
    const aliasByContent = new Map<string, { name: string; bytes: Uint8Array }>();
    for (const emb of parsed.embeddedResources) {
      if (emb.md5?.trim().toLowerCase() === refMd5) {
        aliasByContent.set(md5Hex(emb.bytes), { name: emb.name, bytes: emb.bytes });
      }
    }
    for (const entry of pool.byDeclaredMd5.get(refMd5) ?? []) {
      aliasByContent.set(entry.md5, { name: entry.name, bytes: entry.bytes });
    }
    if (aliasByContent.size > 1) {
      return {
        status: 'missing',
        resourceName: refFilename || refMd5,
        reason: `Ambiguous declared MD5 '${refMd5}' matches ${aliasByContent.size} distinct brush resources`,
      };
    }
    if (aliasByContent.size === 1) {
      const only = aliasByContent.values().next().value!;
      return decodeKritaTipResource(only.name, only.bytes, assets, preserveRawRgba);
    }
  }

  // Fallback to name matching ONLY when no exact MD5 match was found; detect ambiguity!
  if (refFilename) {
    const extLower = fileExtensionLower(refFilename);
    if (extLower === '.svg') {
      return {
        status: 'unsupported-format',
        resourceName: refFilename,
        reason: `Brush tip resource '${refFilename}' uses unsupported SVG format`,
      };
    }
    const targetBase = baseName(refFilename).toLowerCase();
    const embMatches = parsed.embeddedResources.filter(
      (emb) => emb.name === refFilename || baseName(emb.name).toLowerCase() === targetBase,
    );
    const uniqueEmbByContent = new Map<string, { name: string; bytes: Uint8Array }>();
    for (const emb of embMatches) {
      uniqueEmbByContent.set(md5Hex(emb.bytes), { name: emb.name, bytes: emb.bytes });
    }
    if (uniqueEmbByContent.size > 1) {
      return {
        status: 'missing',
        resourceName: refFilename,
        reason: `Ambiguous embedded brush tip name '${refFilename}' (${uniqueEmbByContent.size} distinct candidates without matching MD5)`,
      };
    }
    if (uniqueEmbByContent.size === 1) {
      const only = [...uniqueEmbByContent.values()][0];
      return decodeKritaTipResource(only.name, only.bytes, assets, preserveRawRgba);
    }

    const poolExact = pool.byName.get(refFilename) ?? [];
    const poolBase = poolExact.length > 0 ? poolExact : (pool.byBaseLower.get(targetBase) ?? []);
    const uniquePoolByContent = new Map<string, PoolResourceEntry>();
    for (const item of poolBase) {
      uniquePoolByContent.set(item.md5, item);
    }
    if (uniquePoolByContent.size > 1) {
      return {
        status: 'missing',
        resourceName: refFilename,
        reason: `Ambiguous brush tip name '${refFilename}' (${uniquePoolByContent.size} distinct candidates without matching MD5)`,
      };
    }
    if (uniquePoolByContent.size === 1) {
      const only = [...uniquePoolByContent.values()][0];
      return decodeKritaTipResource(only.name, only.bytes, assets, preserveRawRgba);
    }
  }

  return {
    status: 'missing',
    resourceName: refFilename || refMd5 || '(missing tip)',
    reason: `Referenced brush tip '${refFilename || refMd5}' was not found (select it alongside the .kpp file or include it in the .bundle)`,
  };
}

/**
 * Imports one or more Krita `.kpp` files (optionally paired with `.png` /
 * internal `.gbr` v2 tip resources) and/or Krita `.bundle` archives.
 */
export async function importKritaFiles(files: readonly ImportFileInput[]): Promise<BrushImportAnalysis> {
  const items: ImportBrushItem[] = [];
  const assets: Record<string, ImportedAsset> = {};
  const errors: ImportFileError[] = [];

  const companionPool = createResourcePool();
  const companionPatternPool = createResourcePool();
  const standaloneKpps: ImportFileInput[] = [];
  const bundles: ImportFileInput[] = [];

  for (const f of files) {
    const ext = fileExtensionLower(f.name);
    if (ext === '.bundle') {
      bundles.push(f);
    } else if (ext === '.kpp') {
      standaloneKpps.push(f);
    } else if (ext === '.png' || ext === '.gbr' || ext === '.gih') {
      addResourceToPool(companionPool, f.name, f.bytes);
      if (ext === '.png') addResourceToPool(companionPatternPool, f.name, f.bytes);
    } else if (ext === '.pat') {
      addResourceToPool(companionPatternPool, f.name, f.bytes);
    }
  }

const KRITA_BUNDLE_IGNORED_EXTENSIONS = new Set([
  '.svg',
  '.kse',
  '.ggr',
  '.gpl',
  '.kpl',
  '.kws',
  '.kgm',
  '.asl',
  '.icc',
  '.icm',
  '.tag',
]);

function isIgnoredKritaBundlePath(entryPath: string): boolean {
  const lower = entryPath.toLowerCase();
  if (lower === 'mimetype') return true;
  if (KRITA_BUNDLE_IGNORED_EXTENSIONS.has(fileExtensionLower(lower))) {
    return true;
  }
  return (
    lower.startsWith('seexpr_scripts/')
    || lower.startsWith('gradients/')
    || lower.startsWith('palettes/')
    || lower.startsWith('workspaces/')
    || lower.startsWith('gamutmasks/')
    || lower.startsWith('symbols/')
    || lower.startsWith('tasksets/')
    || lower.startsWith('windowlayouts/')
  );
}

  // 1. Process Krita .bundle ZIP archives first so any extracted brush/pattern resources
  // can also satisfy companion lookups for standalone .kpp files imported in the same batch.
  for (const bf of bundles) {
    try {
      const entries = await readZipBounded(bf.bytes, {
        ignorePaths: isIgnoredKritaBundlePath,
      });
      const manifestBytes = entries.get('META-INF/manifest.xml');
      if (!manifestBytes) {
        throw new BrushImportError('KPP_INVALID_METADATA', `Krita bundle '${bf.name}' missing META-INF/manifest.xml`);
      }
      const manifestRoot = parseXmlStrict(manifestBytes);
      const bundlePool = createResourcePool();
      const bundlePatternPool = createResourcePool();
      const presetPaths: string[] = [];

      for (const entry of manifestRoot.children) {
        if (!entry.tag.endsWith('file-entry')) continue;
        const fullPath = (entry.attrs['manifest:full-path'] ?? entry.attrs['full-path'] ?? '').trim();
        const mediaType = (entry.attrs['manifest:media-type'] ?? entry.attrs['media-type'] ?? '').trim().toLowerCase();
        const declaredMd5 = (entry.attrs['manifest:md5sum'] ?? entry.attrs['md5sum'] ?? '').trim().toLowerCase() || undefined;

        if (!fullPath || fullPath === '/') continue;
        const isPresetEntry = mediaType === 'paintoppresets' || fileExtensionLower(fullPath) === '.kpp';
        const data = entries.get(fullPath);
        if (!data) {
          if (isPresetEntry) {
            errors.push({
              fileName: `${bf.name}:${fullPath}`,
              code: 'KPP_INVALID_METADATA',
              message: `Manifest preset entry '${fullPath}' is missing from bundle archive`,
            });
          }
          continue;
        }

        if (isPresetEntry) {
          presetPaths.push(fullPath);
        } else if (
          mediaType === 'patterns'
          || fullPath.startsWith('patterns/')
          || fileExtensionLower(fullPath) === '.pat'
        ) {
          addResourceToPool(bundlePatternPool, fullPath, data, declaredMd5);
          addResourceToPool(companionPatternPool, fullPath, data, declaredMd5);
        } else if (
          mediaType === 'brushes'
          || fullPath.startsWith('brushes/')
          || fileExtensionLower(fullPath) === '.gbr'
          || fileExtensionLower(fullPath) === '.png'
          || fileExtensionLower(fullPath) === '.gih'
        ) {
          addResourceToPool(bundlePool, fullPath, data, declaredMd5);
          addResourceToPool(companionPool, fullPath, data, declaredMd5);
        }
      }

      // Also index any brushes/* or patterns/* entries present in the ZIP not explicitly listed in manifest
      for (const [path, data] of entries) {
        if (path.startsWith('brushes/') && !bundlePool.byName.has(path)) {
          addResourceToPool(bundlePool, path, data);
          addResourceToPool(companionPool, path, data);
        } else if (path.startsWith('patterns/') && !bundlePatternPool.byName.has(path)) {
          addResourceToPool(bundlePatternPool, path, data);
          addResourceToPool(companionPatternPool, path, data);
        }
      }

      for (let i = 0; i < presetPaths.length; i++) {
        const kppPath = presetPaths[i];
        const kppBytes = entries.get(kppPath)!;
        const displayFile = `${bf.name}:${kppPath}`;
        // Preserve exact case-sensitive archive path so distinct files like Nib.kpp and nib.kpp never collide (F12).
        const stableOriginId = kppPath.replace(/^\/+/, '');
        try {
          const parsed = await parseKppFile(displayFile, kppBytes, 'bundle');
          let tipRes = await resolveKritaPresetTip(parsed, bundlePool, assets);
          if (tipRes.status === 'missing') {
            tipRes = await resolveKritaPresetTip(parsed, companionPool, assets);
          }
          let texRes = await resolveKritaPresetTexture(parsed, bundlePatternPool, assets);
          if (texRes.status === 'missing') {
            texRes = await resolveKritaPresetTexture(parsed, companionPatternPool, assets);
          }
          let maskRes = await resolveKritaMaskingBrush(parsed, bundlePool, assets);
          if (maskRes.status === 'missing') {
            maskRes = await resolveKritaMaskingBrush(parsed, companionPool, assets);
          }
          const mapped = mapKritaPreset(parsed, tipRes, i, texRes, maskRes);
          items.push({ ...mapped, stableOriginId });
        } catch (err) {
          if (err instanceof BrushImportError) {
            errors.push({ fileName: displayFile, code: err.code, message: err.message, params: err.params });
          } else {
            errors.push({
              fileName: displayFile,
              code: 'KPP_INVALID_METADATA',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    } catch (err) {
      if (err instanceof BrushImportError) {
        errors.push({ fileName: bf.name, code: err.code, message: err.message, params: err.params });
      } else {
        errors.push({
          fileName: bf.name,
          code: 'ZIP_MALFORMED',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 2. Process standalone .kpp files with companion + bundle-shared resource pools
  for (let i = 0; i < standaloneKpps.length; i++) {
    const kf = standaloneKpps[i];
    try {
      const parsed = await parseKppFile(kf.name, kf.bytes, 'kpp');
      const tipRes = await resolveKritaPresetTip(parsed, companionPool, assets);
      const texRes = await resolveKritaPresetTexture(parsed, companionPatternPool, assets);
      const maskRes = await resolveKritaMaskingBrush(parsed, companionPool, assets);
      items.push(mapKritaPreset(parsed, tipRes, i, texRes, maskRes));
    } catch (err) {
      if (err instanceof BrushImportError) {
        errors.push({ fileName: kf.name, code: err.code, message: err.message, params: err.params });
      } else {
        errors.push({
          fileName: kf.name,
          code: 'KPP_INVALID_METADATA',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { items, assets, errors };
}
