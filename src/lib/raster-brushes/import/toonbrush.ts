import type { RasterBrushRegistry } from '../registry';
import {
  computePresetRevision,
  referencedAssetHashes,
  validateRasterBrushPresetBodyV1,
  type RasterBrushPresetBodyV1,
  type RasterBrushSource,
  type StoredRasterBrushPreset,
} from '../schema';
import {
  hashBrushAssetBytes,
  loadBrushPresets,
  saveBrushPreset,
  type BrushAssetInput,
  type StoredBrushAsset,
} from '../store';
import { BRUSH_IMPORT_LIMITS, BrushImportError } from './limits';
import { readPngMetadataAndHeader } from './png';
import type { BrushImportAnalysis, ImportBrushItem, ImportedAsset } from './types';
import { parseLosslessWebpHeader, verifyLosslessWebpDecodable } from './webp-codec';
import { readZipBounded, writeZip, type ZipWriteEntry } from './zip';

export const TOONBRUSH_FORMAT = 'toonbrush' as const;
export const TOONBRUSH_VERSION = 1 as const;

export interface ToonbrushManifestV1 {
  readonly format: typeof TOONBRUSH_FORMAT;
  readonly version: typeof TOONBRUSH_VERSION;
  readonly name?: string;
  readonly presets: readonly RasterBrushPresetBodyV1[];
}

export interface ExportToonbrushOptions {
  readonly packName?: string;
  readonly previews?: ReadonlyMap<string, Uint8Array>;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function sanitizePreviewKey(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_');
}

function addBoundedExportEntry(
  entries: ZipWriteEntry[],
  state: { totalBytes: number },
  entry: ZipWriteEntry,
): void {
  if (entries.length + 1 > BRUSH_IMPORT_LIMITS.maxZipEntries) {
    throw new BrushImportError(
      'ZIP_TOO_MANY_ENTRIES',
      `Export exceeds maximum of ${BRUSH_IMPORT_LIMITS.maxZipEntries} archive entries — select fewer brushes`,
      { count: entries.length + 1, limit: BRUSH_IMPORT_LIMITS.maxZipEntries },
    );
  }
  const nextTotal = state.totalBytes + entry.bytes.byteLength;
  if (nextTotal > BRUSH_IMPORT_LIMITS.maxUncompressedBytes) {
    throw new BrushImportError(
      'ZIP_BOMB',
      `Export exceeds maximum archive size of ${BRUSH_IMPORT_LIMITS.maxUncompressedBytes} bytes — select fewer brushes`,
      { limit: BRUSH_IMPORT_LIMITS.maxUncompressedBytes },
    );
  }
  state.totalBytes = nextTotal;
  entries.push(entry);
}

/**
 * Exports one or more validated `RasterBrushPresetBodyV1` presets along with
 * their content-addressed lossless WebP assets and optional PNG previews into
 * an open `.toonbrush` ZIP container. Enforces the importer's entry count and
 * uncompressed byte ceilings (F7) so every exported pack is importable.
 */
export async function exportToonbrushPack(
  presets: readonly RasterBrushPresetBodyV1[],
  readAsset: (hash: string) => Promise<StoredBrushAsset | undefined>,
  options: ExportToonbrushOptions = {},
): Promise<Uint8Array> {
  if (presets.length === 0) {
    throw new BrushImportError('TOONBRUSH_INVALID', 'At least one preset is required to export .toonbrush');
  }

  const validatedPresets: RasterBrushPresetBodyV1[] = [];
  const neededHashes = new Set<string>();
  const pipeHashes = new Set<string>();

  for (const raw of presets) {
    const checked = validateRasterBrushPresetBodyV1(raw);
    if (!checked.ok) {
      throw new BrushImportError(
        'TOONBRUSH_INVALID',
        `Cannot export invalid preset: ${checked.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      );
    }
    validatedPresets.push(checked.value);
    for (const hash of referencedAssetHashes(checked.value)) {
      neededHashes.add(hash);
    }
    if (checked.value.tip.kind === 'pipe') pipeHashes.add(checked.value.tip.assetHash);
    if (checked.value.maskingBrush?.preset.tip.kind === 'pipe') {
      pipeHashes.add(checked.value.maskingBrush.preset.tip.assetHash);
    }
  }

  const manifest: ToonbrushManifestV1 = {
    format: TOONBRUSH_FORMAT,
    version: TOONBRUSH_VERSION,
    ...(options.packName ? { name: options.packName } : {}),
    presets: validatedPresets,
  };

  const entries: ZipWriteEntry[] = [];
  const budget = { totalBytes: 0 };

  addBoundedExportEntry(entries, budget, {
    path: 'manifest.json',
    bytes: utf8Encoder.encode(JSON.stringify(manifest, null, 2)),
    compress: true,
  });

  let remainingDecodedBytes = BRUSH_IMPORT_LIMITS.maxUncompressedBytes;

  for (const hash of [...neededHashes].sort()) {
    const asset = await readAsset(hash);
    if (!asset || asset.bytes.byteLength === 0) {
      throw new BrushImportError('TOONBRUSH_INVALID', `Referenced brush asset missing from store: ${hash}`);
    }
    const actualHash = await hashBrushAssetBytes(asset.bytes);
    if (actualHash !== hash) {
      throw new BrushImportError('TOONBRUSH_HASH_MISMATCH', `Asset hash mismatch during export: ${hash}`);
    }
    const header = parseLosslessWebpHeader(asset.bytes, pipeHashes.has(hash) ? { maxWidth: 16384 } : undefined);
    const decodedRgbaBytes = header.width * header.height * 4;
    if (decodedRgbaBytes > remainingDecodedBytes) {
      throw new BrushImportError(
        'ZIP_BOMB',
        `Exported brush tip pixel volume exceeds ${BRUSH_IMPORT_LIMITS.maxUncompressedBytes} bytes; select fewer brushes to export`,
        { limit: BRUSH_IMPORT_LIMITS.maxUncompressedBytes },
      );
    }
    remainingDecodedBytes -= decodedRgbaBytes;
    addBoundedExportEntry(entries, budget, {
      path: `assets/${hash}.webp`,
      bytes: asset.bytes,
      compress: false,
    });
  }

  if (options.previews) {
    let firstPreview: Uint8Array | undefined;
    const seenPreviewPaths = new Set<string>();
    for (const preset of validatedPresets) {
      const png = options.previews.get(preset.id);
      if (!png) continue;
      await readPngMetadataAndHeader(png);
      if (!firstPreview) firstPreview = png;
      if (validatedPresets.length > 1) {
        const previewPath = `previews/${sanitizePreviewKey(preset.id)}.png`;
        if (!seenPreviewPaths.has(previewPath)) {
          seenPreviewPaths.add(previewPath);
          addBoundedExportEntry(entries, budget, {
            path: previewPath,
            bytes: png,
            compress: false,
          });
        }
      }
    }
    if (firstPreview) {
      addBoundedExportEntry(entries, budget, {
        path: 'preview.png',
        bytes: firstPreview,
        compress: false,
      });
    }
  }

  return writeZip(entries);
}

/**
 * Parses and validates a `.toonbrush` ZIP container inside the import worker:
 * verifies ZIP ceilings, `manifest.json` against `RasterBrushPresetBodyV1`,
 * SHA-256 integrity AND decodability (F6) of every `assets/<sha256>.webp`,
 * pipe strip frame geometry, and optional PNG previews.
 */
export async function importToonbrushPack(
  fileName: string,
  bytes: Uint8Array,
): Promise<BrushImportAnalysis> {
  const entries = await readZipBounded(bytes);
  const manifestBytes = entries.get('manifest.json');
  if (!manifestBytes) {
    throw new BrushImportError('TOONBRUSH_INVALID', 'Missing manifest.json in .toonbrush archive');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(manifestBytes));
  } catch {
    throw new BrushImportError('TOONBRUSH_INVALID', 'Malformed JSON in manifest.json');
  }

  if (
    typeof parsed !== 'object'
    || parsed === null
    || (parsed as { format?: unknown }).format !== TOONBRUSH_FORMAT
    || (parsed as { version?: unknown }).version !== TOONBRUSH_VERSION
    || !Array.isArray((parsed as { presets?: unknown }).presets)
  ) {
    throw new BrushImportError('TOONBRUSH_INVALID', 'Invalid .toonbrush manifest header or version');
  }

  const rawPresets = (parsed as { presets: unknown[] }).presets;
  if (rawPresets.length === 0) {
    throw new BrushImportError('TOONBRUSH_INVALID', '.toonbrush manifest contains no presets');
  }

  const topPreviewBytes = entries.get('preview.png');
  if (topPreviewBytes) {
    await readPngMetadataAndHeader(topPreviewBytes);
  }

  const items: ImportBrushItem[] = [];
  const assets: Record<string, ImportedAsset> = {};
  let remainingDecodedBytes = BRUSH_IMPORT_LIMITS.maxUncompressedBytes;

  for (let i = 0; i < rawPresets.length; i++) {
    const checked = validateRasterBrushPresetBodyV1(rawPresets[i]);
    if (!checked.ok) {
      throw new BrushImportError(
        'TOONBRUSH_INVALID',
        `Invalid preset #${i + 1} in manifest.json: ${checked.issues.map((x) => `${x.path}: ${x.message}`).join('; ')}`,
      );
    }
    const preset = checked.value;
    const needed = referencedAssetHashes(preset);
    const missing: string[] = [];

    for (const hash of needed) {
      if (!assets[hash]) {
        const assetPath = `assets/${hash}.webp`;
        const assetBytes = entries.get(assetPath);
        if (!assetBytes) {
          missing.push(assetPath);
          continue;
        }
        const actualHash = await hashBrushAssetBytes(assetBytes);
        if (actualHash !== hash) {
          throw new BrushImportError(
            'TOONBRUSH_HASH_MISMATCH',
            `SHA-256 mismatch for ${assetPath} (got ${actualHash})`,
            { expected: hash, actual: actualHash },
          );
        }
        const isPipeAsset =
          (preset.tip.kind === 'pipe' && hash === preset.tip.assetHash)
          || (preset.maskingBrush?.preset.tip.kind === 'pipe' && hash === preset.maskingBrush.preset.tip.assetHash);
        const dimOpts = isPipeAsset ? { maxWidth: 16384 } : undefined;
        const header = parseLosslessWebpHeader(assetBytes, dimOpts);
        const rgbaBytes = header.width * header.height * 4;
        if (rgbaBytes > remainingDecodedBytes) {
          throw new BrushImportError(
            'ZIP_BOMB',
            `Decoded brush assets exceed ${BRUSH_IMPORT_LIMITS.maxUncompressedBytes} bytes`,
            { limit: BRUSH_IMPORT_LIMITS.maxUncompressedBytes },
          );
        }
        remainingDecodedBytes -= rgbaBytes;
        // F6: actually decode the lossless WebP payload to reject truncated/corrupt assets
        const info = await verifyLosslessWebpDecodable(assetBytes, dimOpts);
        assets[hash] = {
          hash,
          mime: 'image/webp',
          bytes: assetBytes,
          width: info.width,
          height: info.height,
        };
      }
      if (preset.tip.kind === 'pipe' && hash === preset.tip.assetHash && assets[hash]) {
        const a = assets[hash];
        if (a.width < preset.tip.frameCount || a.width % preset.tip.frameCount !== 0) {
          throw new BrushImportError(
            'TOONBRUSH_INVALID',
            `Pipe tip asset width ${a.width} is not divisible by frameCount ${preset.tip.frameCount}`,
          );
        }
      }
      const maskTip = preset.maskingBrush?.preset.tip;
      if (maskTip?.kind === 'pipe' && hash === maskTip.assetHash && assets[hash]) {
        const a = assets[hash];
        if (a.width < maskTip.frameCount || a.width % maskTip.frameCount !== 0) {
          throw new BrushImportError(
            'TOONBRUSH_INVALID',
            `Masking pipe tip asset width ${a.width} is not divisible by frameCount ${maskTip.frameCount}`,
          );
        }
      }
    }

    const perPresetPreview = entries.get(`previews/${sanitizePreviewKey(preset.id)}.png`);
    if (perPresetPreview) {
      await readPngMetadataAndHeader(perPresetPreview);
    }
    const previewPng = perPresetPreview ?? (rawPresets.length === 1 ? topPreviewBytes : undefined);

    if (missing.length > 0) {
      items.push({
        key: `${fileName}#${i}:${preset.id}`,
        name: preset.name,
        sourceFile: fileName,
        sourceFormat: 'toonbrush',
        status: 'missing-resources',
        reasons: [`Missing referenced assets: ${missing.join(', ')}`],
        omittedFeatures: [],
        missingResources: missing,
        previewPng,
        defaultSelected: false,
        requiresOptIn: false,
      });
    } else {
      items.push({
        key: `${fileName}#${i}:${preset.id}`,
        name: preset.name,
        sourceFile: fileName,
        sourceFormat: 'toonbrush',
        status: 'supported',
        reasons: [],
        omittedFeatures: [],
        missingResources: [],
        preset,
        previewPng,
        defaultSelected: true,
        requiresOptIn: false,
      });
    }
  }

  return { items, assets, errors: [] };
}

export type BrushIdConflictPolicy = 'rename' | 'skip' | 'replace';

export interface InstallImportedBrushesOptions {
  readonly registry?: RasterBrushRegistry;
  readonly source?: RasterBrushSource;
  readonly packId?: string;
  readonly conflictPolicy?: BrushIdConflictPolicy;
  readonly savePreset?: typeof saveBrushPreset;
  readonly loadPresets?: typeof loadBrushPresets;
}

export interface InstallImportedBrushFailure {
  readonly key: string;
  readonly name: string;
  readonly message: string;
}

export interface InstallImportedBrushesResult {
  readonly installed: readonly StoredRasterBrushPreset[];
  readonly skipped: readonly { readonly key: string; readonly id: string; readonly reason: 'identical' | 'conflict' }[];
  readonly failed: readonly InstallImportedBrushFailure[];
}

function makeUniqueBrushId(baseId: string, usedIds: ReadonlySet<string>): string {
  const trimmed = baseId.slice(0, 110);
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${trimmed}-${n}`.slice(0, 128);
    if (!usedIds.has(candidate)) return candidate;
  }
  return `${trimmed.slice(0, 100)}-${Date.now()}`.slice(0, 128);
}

let installQueueTail: Promise<void> = Promise.resolve();

function isConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object'
    && err !== null
    && 'name' in err
    && (err as { name?: unknown }).name === 'ConstraintError'
  );
}

/**
 * Validates the ENTIRE selection BEFORE writing anything (F13), serializes
 * concurrent installs and uses insert-only writes + retry on conflict so
 * built-ins and distinct user brushes are NEVER silently overwritten (F1),
 * persists assets before presets, and returns per-item outcomes (`installed`,
 * `skipped`, `failed`) so partial storage failures can be reported and retried cleanly.
 */
export async function installImportedBrushes(
  items: readonly ImportBrushItem[],
  assets: Readonly<Record<string, ImportedAsset>>,
  options: InstallImportedBrushesOptions = {},
): Promise<InstallImportedBrushesResult> {
  const prev = installQueueTail;
  let release!: () => void;
  installQueueTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await installImportedBrushesSerialized(items, assets, options);
  } finally {
    release();
  }
}

async function installImportedBrushesSerialized(
  items: readonly ImportBrushItem[],
  assets: Readonly<Record<string, ImportedAsset>>,
  options: InstallImportedBrushesOptions,
): Promise<InstallImportedBrushesResult> {
  const persist = options.savePreset ?? saveBrushPreset;
  const loadExisting = options.loadPresets ?? (options.savePreset ? undefined : loadBrushPresets);
  const source = options.source ?? 'user';
  const conflictPolicy = options.conflictPolicy ?? 'rename';

  const existingById = new Map<string, { readonly revision: string; readonly builtin: boolean }>();
  const usedIds = new Set<string>();

  const refreshExistingIds = async (): Promise<void> => {
    if (options.registry) {
      for (const entry of options.registry.list()) {
        usedIds.add(entry.id);
        existingById.set(entry.id, {
          revision: entry.hostOp === 'dab' ? entry.revision : '',
          builtin: entry.builtin,
        });
      }
    }
    if (loadExisting) {
      // Fail safely if stored IDs cannot be read (F1)
      const storedList = await loadExisting();
      for (const rec of storedList) {
        usedIds.add(rec.id);
        if (!existingById.has(rec.id)) {
          existingById.set(rec.id, { revision: rec.revision, builtin: rec.source === 'builtin' });
        }
      }
    }
  };

  await refreshExistingIds();

  interface PreparedWrite {
    readonly item: ImportBrushItem;
    preset: RasterBrushPresetBodyV1;
    readonly assetMap: Map<string, BrushAssetInput>;
    readonly allowReplace: boolean;
  }

  const prepared: PreparedWrite[] = [];
  const skipped: { key: string; id: string; reason: 'identical' | 'conflict' }[] = [];

  // 1. Pre-validate every selected item & asset BEFORE writing a single record (F1 + F13)
  for (const item of items) {
    if (!item.preset) continue;
    if (item.status === 'missing-resources' || item.status === 'unsupported-engine') continue;

    const checked = validateRasterBrushPresetBodyV1(item.preset);
    if (!checked.ok) {
      throw new BrushImportError(
        'TOONBRUSH_INVALID',
        `Invalid preset '${item.name}': ${checked.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      );
    }

    const needed = referencedAssetHashes(checked.value);
    const assetMap = new Map<string, BrushAssetInput>();
    for (const hash of needed) {
      const found = assets[hash];
      if (!found) {
        throw new BrushImportError('TOONBRUSH_INVALID', `Missing asset payload for ${item.name} (${hash})`);
      }
      const actualHash = await hashBrushAssetBytes(found.bytes);
      if (actualHash !== hash) {
        throw new BrushImportError('TOONBRUSH_HASH_MISMATCH', `Asset hash mismatch for ${item.name} (${hash})`);
      }
      assetMap.set(hash, {
        bytes: found.bytes,
        mime: found.mime,
        width: found.width,
        height: found.height,
      });
    }

    let body = checked.value;
    const incomingRevision = await computePresetRevision(body, needed);
    const conflict = existingById.get(body.id);
    let allowReplace = false;

    if (conflict) {
      if (!conflict.builtin && conflict.revision === incomingRevision) {
        // Idempotent re-import of the exact same revision
        skipped.push({ key: item.key, id: body.id, reason: 'identical' });
        continue;
      }
      if (conflict.builtin || conflictPolicy === 'rename') {
        const renamedId = makeUniqueBrushId(body.id, usedIds);
        body = { ...body, id: renamedId };
      } else if (conflictPolicy === 'skip') {
        skipped.push({ key: item.key, id: body.id, reason: 'conflict' });
        continue;
      } else {
        allowReplace = true;
      }
    } else if (usedIds.has(body.id)) {
      // Same-batch duplicate ID -> rename so earlier item in batch is not overwritten
      const renamedId = makeUniqueBrushId(body.id, usedIds);
      body = { ...body, id: renamedId };
    }

    usedIds.add(body.id);
    existingById.set(body.id, { revision: await computePresetRevision(body, needed), builtin: false });
    prepared.push({ item, preset: body, assetMap, allowReplace });
  }

  // 2. Persist each validated item atomically (insert-only for new/renamed IDs) with cross-tab conflict retry
  const installed: StoredRasterBrushPreset[] = [];
  const failed: InstallImportedBrushFailure[] = [];

  for (const job of prepared) {
    try {
      let stored: StoredRasterBrushPreset | undefined;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          stored = await persist(job.preset, {
            source,
            assets: job.assetMap,
            ...(options.packId ? { packId: options.packId } : {}),
            insertOnly: !job.allowReplace,
          });
          break;
        } catch (writeErr) {
          if (!job.allowReplace && isConstraintError(writeErr) && attempt < 7) {
            usedIds.add(job.preset.id);
            await refreshExistingIds();
            if (conflictPolicy === 'skip') {
              skipped.push({ key: job.item.key, id: job.preset.id, reason: 'conflict' });
              stored = undefined;
              break;
            }
            const nextId = makeUniqueBrushId(job.preset.id, usedIds);
            usedIds.add(nextId);
            job.preset = { ...job.preset, id: nextId };
            continue;
          }
          throw writeErr;
        }
      }
      if (!stored) continue;
      if (options.registry) {
        options.registry.registerDab(stored.preset, {
          source: stored.source,
          revision: stored.revision,
          recordToken: stored.recordToken,
          ...(stored.packId ? { packId: stored.packId } : {}),
        });
      }
      installed.push(stored);
    } catch (err) {
      failed.push({
        key: job.item.key,
        name: job.item.name,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { installed, skipped, failed };
}
