import { hashBrushAssetBytes } from '../store';
import { decodeGbrV2 } from './gbr';
import {
  mapKritaPreset,
  type KritaTipResolution,
  type ParsedKritaPreset,
  type ResolvedKritaTip,
} from './krita-mapper';
import { BRUSH_IMPORT_LIMITS, BrushImportError, fileExtensionLower } from './limits';
import { md5Hex } from './md5';
import { decodePngRgba, readPngMetadataAndHeader } from './png';
import { normalizePngTipRgba, orientBitmapTipForAspect, stripFileExtension } from './png-tip';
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
  const embeddedResources: { name: string; md5?: string; bytes: Uint8Array }[] = [];

  for (const child of root.children) {
    if (child.tag === 'param' && child.attrs.name) {
      params.set(child.attrs.name, child.text);
    } else if (child.tag === 'resources') {
      for (const resEl of child.children) {
        if (resEl.tag !== 'resource') continue;
        const resType = (resEl.attrs.type ?? '').toLowerCase();
        if (resType && resType !== 'brushes') continue;
        const resName = (resEl.attrs.filename ?? resEl.attrs.name ?? '').trim();
        const resMd5 = (resEl.attrs.md5sum ?? resEl.attrs.md5 ?? '').trim().toLowerCase() || undefined;
        if (resEl.text.trim().length > 0 && resName) {
          const decoded = decodeBase64Bounded(resEl.text, BRUSH_IMPORT_LIMITS.maxUncompressedBytes / 4);
          embeddedResources.push({ name: resName, md5: resMd5, bytes: decoded });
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
): Promise<KritaTipResolution> {
  const ext = fileExtensionLower(resName);

  if (ext === '.gih') {
    return {
      status: 'unsupported-format',
      resourceName: resName,
      reason: `Brush tip resource '${resName}' uses unsupported .gih pipe format`,
    };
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
    const normalized = normalizePngTipRgba(decoded.rgba, 'auto');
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

  const refFilename = (brushEl.attrs.filename ?? '').trim();
  const refMd5 = (brushEl.attrs.md5sum ?? brushEl.attrs.md5 ?? '').trim().toLowerCase();

  // Explicit .gih rejection (even if file isn't in pool, never silently flatten)
  if (brushType === 'gih_brush' || fileExtensionLower(refFilename) === '.gih') {
    return {
      status: 'unsupported-format',
      resourceName: refFilename || '(gih brush)',
      reason: `Animated pipe resource '${refFilename || '.gih'}' (.gih) is not supported`,
    };
  }

  // F10: Resolve EXACT COMPUTED MD5 matches across ALL sources (embedded -> pool) FIRST,
  // so a stale declared MD5 alias can NEVER override a resource whose actual bytes match.
  if (refMd5) {
    for (const emb of parsed.embeddedResources) {
      if (md5Hex(emb.bytes) === refMd5) {
        return decodeKritaTipResource(emb.name, emb.bytes, assets);
      }
    }
    const poolComputed = pool.byComputedMd5.get(refMd5);
    if (poolComputed) {
      return decodeKritaTipResource(poolComputed.name, poolComputed.bytes, assets);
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
      return decodeKritaTipResource(only.name, only.bytes, assets);
    }
  }

  // Fallback to name matching ONLY when no exact MD5 match was found; detect ambiguity!
  if (refFilename) {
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
      return decodeKritaTipResource(only.name, only.bytes, assets);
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
      return decodeKritaTipResource(only.name, only.bytes, assets);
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
    }
  }

  // 1. Process standalone .kpp files with companion resource pool
  for (let i = 0; i < standaloneKpps.length; i++) {
    const kf = standaloneKpps[i];
    try {
      const parsed = await parseKppFile(kf.name, kf.bytes, 'kpp');
      const tipRes = await resolveKritaPresetTip(parsed, companionPool, assets);
      items.push(mapKritaPreset(parsed, tipRes, i));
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

  // 2. Process Krita .bundle ZIP archives
  for (const bf of bundles) {
    try {
      const entries = await readZipBounded(bf.bytes);
      const manifestBytes = entries.get('META-INF/manifest.xml');
      if (!manifestBytes) {
        throw new BrushImportError('KPP_INVALID_METADATA', `Krita bundle '${bf.name}' missing META-INF/manifest.xml`);
      }
      const manifestRoot = parseXmlStrict(manifestBytes);
      const bundlePool = createResourcePool();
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
          mediaType === 'brushes'
          || fullPath.startsWith('brushes/')
          || fileExtensionLower(fullPath) === '.gbr'
          || fileExtensionLower(fullPath) === '.png'
          || fileExtensionLower(fullPath) === '.gih'
        ) {
          addResourceToPool(bundlePool, fullPath, data, declaredMd5);
        }
      }

      // Also index any brushes/* entries present in the ZIP not explicitly listed in manifest
      for (const [path, data] of entries) {
        if (path.startsWith('brushes/') && !bundlePool.byName.has(path)) {
          addResourceToPool(bundlePool, path, data);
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
          const tipRes = await resolveKritaPresetTip(parsed, bundlePool, assets);
          const mapped = mapKritaPreset(parsed, tipRes, i);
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

  return { items, assets, errors };
}
