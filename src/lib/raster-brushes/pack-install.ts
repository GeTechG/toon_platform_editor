/**
 * Data-only raster brush pack installation, updates, and removal.
 *
 * Strictly zero JS execution: archives are fetched as `ArrayBuffer`, checked
 * for optional size and SHA-256 integrity, analyzed exclusively inside the
 * Import Web Worker (`BrushImportWorkerClient`), and persisted transactionally
 * into `toonop-brushes` with source-namespaced IDs.
 */

import { seconds, timedOut, withDeadline } from '../plugins/deadline';
import { t } from '../i18n';
import {
  BRUSH_PACK_DOWNLOAD_TIMEOUT_MS,
  readResponseBytesBounded,
  ResponseTooLargeError,
  type BoundedResponseLike,
  type BrushPackCatalogEntry,
} from './catalog';
import { BRUSH_IMPORT_LIMITS } from './import/limits';
import type {
  BrushImportAnalysis,
  BrushImportOptions,
  ImportBrushItem,
  ImportFileInput,
} from './import/types';
import type { DabRasterBrushEntry, RasterBrushEntry, RasterBrushRegistry } from './registry';
import {
  namespacedBrushId,
  referencedAssetHashes,
  validateRasterBrushPresetBodyV1,
  type RasterBrushPresetBodyV1,
  type StoredRasterBrushPreset,
} from './schema';
import {
  collectUnusedBrushAssets,
  commitCatalogBrushPack,
  deleteCatalogBrushPack,
  deleteStoredBrushPreset,
  hashBrushAssetBytes,
  listInstalledBrushPacks,
  loadBrushPresets,
  readBrushAsset,
  renameStoredBrushPreset,
  saveBrushPreset,
  type BrushAssetInput,
  type CatalogPackPresetWrite,
  type StoredBrushPack,
} from './store';

export { namespacedBrushId };

export interface BrushPackInstallPorts {
  readonly fetch: (
    url: string,
    init?: { signal?: AbortSignal },
  ) => Promise<BoundedResponseLike>;
  readonly analyzeFiles: (
    files: readonly ImportFileInput[],
    options?: BrushImportOptions & { readonly transfer?: boolean },
  ) => Promise<BrushImportAnalysis>;
  readonly timeout?: number;
}

export type BrushPackAnalyzeResult =
  | {
    readonly ok: true;
    readonly analysis: BrushImportAnalysis;
    readonly requiresPreview: boolean;
  }
  | {
    readonly ok: false;
    readonly error: string;
    readonly aborted?: true;
  };

export type BrushPackCommitResult =
  | {
    readonly ok: true;
    readonly pack: StoredBrushPack;
    readonly presets: readonly StoredRasterBrushPreset[];
    readonly removedPresetIds: readonly string[];
    readonly replacedAssetHashes: readonly string[];
  }
  | {
    readonly ok: false;
    readonly error: string;
  };

export interface InstallCatalogBrushPackOptions {
  readonly registry?: RasterBrushRegistry;
  readonly pinnedAssetHashes?: () => Iterable<string>;
  /** Expected installed pack version for optimistic cross-tab concurrency checks (F4). */
  readonly expectedPrevVersion?: string;
}

function fileNameFromUrl(url: string, fallbackId: string): string {
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.slice(pathname.lastIndexOf('/') + 1);
    if (base) return decodeURIComponent(base);
  } catch {
    // ignore
  }
  return `${fallbackId}.toonbrush`;
}

/**
 * Downloads a catalog brush pack strictly as binary `ArrayBuffer`, enforcing
 * deadline, byte-size ceiling, and optional `size` / `sha256` checks.
 */
export async function downloadBrushPack(
  entry: BrushPackCatalogEntry,
  ports: Pick<BrushPackInstallPorts, 'fetch' | 'timeout'>,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array; readonly fileName: string } | { readonly ok: false; readonly error: string; readonly aborted?: true }> {
  const timeout = ports.timeout ?? BRUSH_PACK_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = entry.size !== undefined
    ? Math.min(entry.size, BRUSH_IMPORT_LIMITS.maxUncompressedBytes)
    : BRUSH_IMPORT_LIMITS.maxUncompressedBytes;
  let bytes: Uint8Array;
  try {
    bytes = await withDeadline(timeout, signal, async (deadline) => {
      const response = await ports.fetch(entry.url, { signal: deadline });
      if (response.ok === false) {
        throw new Error(`HTTP ${response.status ?? ''}`);
      }
      return await readResponseBytesBounded(response, maxBytes);
    });
  } catch (error) {
    if (signal?.aborted) {
      return { ok: false, error: t('brush.pack_not_downloaded'), aborted: true };
    }
    if (error instanceof ResponseTooLargeError) {
      return {
        ok: false,
        error: entry.size !== undefined && entry.size < BRUSH_IMPORT_LIMITS.maxUncompressedBytes
          ? t('brush.pack_size_mismatch')
          : t('brush.pack_too_large'),
      };
    }
    if (timedOut(error)) {
      return { ok: false, error: t('brush.pack_download_timeout', { count: seconds(timeout) }) };
    }
    return { ok: false, error: t('brush.pack_not_downloaded') };
  }

  if (bytes.byteLength === 0) {
    return { ok: false, error: t('brush.pack_invalid') };
  }
  if (bytes.byteLength > BRUSH_IMPORT_LIMITS.maxUncompressedBytes) {
    return { ok: false, error: t('brush.pack_too_large') };
  }
  if (entry.size !== undefined && bytes.byteLength !== entry.size) {
    return { ok: false, error: t('brush.pack_size_mismatch') };
  }

  if (entry.sha256) {
    const actual = await hashBrushAssetBytes(bytes);
    if (actual !== entry.sha256) {
      return { ok: false, error: t('brush.pack_hash_mismatch') };
    }
  }

  return { ok: true, bytes, fileName: fileNameFromUrl(entry.url, entry.id) };
}

/**
 * Downloads a catalog brush pack and analyzes it inside the Import Web Worker.
 * Mutates nothing in IndexedDB or `RasterBrushRegistry`.
 */
export async function analyzeCatalogBrushPack(
  entry: BrushPackCatalogEntry,
  ports: BrushPackInstallPorts,
  signal?: AbortSignal,
): Promise<BrushPackAnalyzeResult> {
  const downloaded = await downloadBrushPack(entry, ports, signal);
  if (!downloaded.ok) {
    return downloaded;
  }

  let analysis: BrushImportAnalysis;
  try {
    analysis = await ports.analyzeFiles(
      [{ name: downloaded.fileName, bytes: downloaded.bytes }],
      { transfer: true },
    );
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : t('brush.pack_invalid'),
    };
  }

  const installable = analysis.items.filter(
    (item) => item.preset && item.status !== 'missing-resources' && item.status !== 'unsupported-engine',
  );
  if (installable.length === 0) {
    const firstErr = analysis.errors[0]?.message;
    return {
      ok: false,
      error: firstErr || t('brush.pack_no_usable_brushes'),
    };
  }

  const requiresPreview = analysis.errors.length > 0
    || analysis.items.some((item) => item.requiresOptIn || item.status !== 'supported');

  return { ok: true, analysis, requiresPreview };
}

/**
 * Validates all selected brushes from an analyzed catalog pack BEFORE activation
 * and commits them transactionally into `toonop-brushes` + `RasterBrushRegistry`.
 *
 * On updates, only unmodified catalog entries of `entry.id` are replaced/pruned;
 * `source: 'user'` copies are never overwritten or deleted.
 */
export async function installCatalogBrushPack(
  entry: BrushPackCatalogEntry,
  analysis: BrushImportAnalysis,
  selectedKeys?: ReadonlySet<string>,
  options: InstallCatalogBrushPackOptions = {},
): Promise<BrushPackCommitResult> {
  const hasIncompleteAnalysis =
    analysis.errors.length > 0
    || analysis.items.some(
      (item) => !item.preset || item.status === 'missing-resources' || item.status === 'unsupported-engine',
    );
  // Check whether this pack is already installed so broken/incomplete updates
  // are rejected atomically before pruning any working brushes (F1).
  const installedPacks = await listInstalledBrushPacks().catch(() => []);
  const existingPack = installedPacks.find((p) => p.id === entry.id);
  if (existingPack && hasIncompleteAnalysis) {
    return { ok: false, error: t('brush.pack_incomplete_update') };
  }

  const chosen: ImportBrushItem[] = [];
  for (const item of analysis.items) {
    if (selectedKeys) {
      if (!selectedKeys.has(item.key)) continue;
    } else if (item.status !== 'supported') {
      continue;
    }
    if (!item.preset || item.status === 'missing-resources' || item.status === 'unsupported-engine') {
      continue;
    }
    chosen.push(item);
  }

  if (chosen.length === 0) {
    return { ok: false, error: t('brush.pack_no_usable_brushes') };
  }

  const writes: CatalogPackPresetWrite[] = [];
  const usedIds = new Set<string>();

  for (const item of chosen) {
    const checked = validateRasterBrushPresetBodyV1(item.preset);
    if (!checked.ok) {
      return {
        ok: false,
        error: checked.issues.map((i) => `${i.path}: ${i.message}`).join('; '),
      };
    }

    // F6 & F12: Prefer exact stable pack-internal origin key (e.g. `.bundle` `.kpp` path)
    // and reject duplicate origins rather than assigning input-order numeric suffixes.
    const originId = item.stableOriginId || checked.value.id;
    const namespacedId = namespacedBrushId('catalog', entry.id, originId);
    if (usedIds.has(namespacedId)) {
      return { ok: false, error: t('brush.pack_duplicate_brush_id', { id: originId }) };
    }
    usedIds.add(namespacedId);

    if (options.registry?.get(namespacedId)?.builtin) {
      return { ok: false, error: t('brush.pack_builtin_conflict') };
    }

    const body = { ...checked.value, id: namespacedId };
    const needed = referencedAssetHashes(body);
    const assetMap = new Map<string, BrushAssetInput>();

    for (const hash of needed) {
      const payload = analysis.assets[hash];
      if (!payload) {
        return { ok: false, error: t('brush.pack_missing_asset', { hash }) };
      }
      const actual = await hashBrushAssetBytes(payload.bytes);
      if (actual !== hash) {
        return { ok: false, error: t('brush.pack_hash_mismatch') };
      }
      assetMap.set(hash, {
        bytes: payload.bytes,
        mime: payload.mime,
        width: payload.width,
        height: payload.height,
      });
    }

    writes.push({
      preset: body,
      originId,
      assets: assetMap,
    });
  }

  let committed: Awaited<ReturnType<typeof commitCatalogBrushPack>>;
  try {
    committed = await commitCatalogBrushPack(
      {
        id: entry.id,
        version: entry.version,
        name: entry.name,
        description: entry.description,
        catalogUrl: entry.catalog,
        entryUrl: entry.url,
        ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
      },
      writes,
      {
        ...(options.expectedPrevVersion !== undefined ? { expectedPrevVersion: options.expectedPrevVersion } : {}),
        ...(hasIncompleteAnalysis ? { rejectIfAlreadyInstalled: true } : {}),
      },
    );
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : t('brush.pack_commit_failed'),
    };
  }

  if (options.registry) {
    for (const staleId of committed.removedPresetIds) {
      options.registry.unregister(staleId);
    }
    for (const stored of committed.presets) {
      options.registry.registerDab(stored.preset, {
        source: stored.source,
        packId: stored.packId,
        originId: stored.originId,
        revision: stored.revision,
      });
    }
  }

  // F7: Trigger pin-aware GC whenever an update drops presets OR replaces tip assets in place.
  if (committed.removedPresetIds.length > 0 || committed.replacedAssetHashes.length > 0) {
    await collectUnusedBrushAssets(options.pinnedAssetHashes, { retryIfBusy: true }).catch(() => {});
  }

  return {
    ok: true,
    pack: committed.pack,
    presets: committed.presets,
    removedPresetIds: committed.removedPresetIds,
    replacedAssetHashes: committed.replacedAssetHashes,
  };
}

/**
 * Removes an installed catalog brush pack and its unmodified catalog presets,
 * preserving all `source: 'user'` copies, and runs locked asset GC.
 */
export async function removeCatalogBrushPack(
  packId: string,
  options: InstallCatalogBrushPackOptions = {},
): Promise<{ readonly removedPresetIds: readonly string[]; readonly gcDeleted: number }> {
  const { removedPresetIds } = await deleteCatalogBrushPack(packId);
  if (options.registry) {
    options.registry.removeByPack(packId);
  }
  const gc = await collectUnusedBrushAssets(options.pinnedAssetHashes, { retryIfBusy: true }).catch(() => ({
    collected: false,
    deleted: 0,
  }));
  return { removedPresetIds, gcDeleted: gc.deleted };
}

export interface DuplicateUserBrushOptions {
  readonly registry: RasterBrushRegistry;
  readonly readPluginAsset?: (hash: string) => Uint8Array | undefined;
  readonly name?: string;
  readonly overridePreset?: RasterBrushPresetBodyV1;
}

function makeUniqueUserBrushId(baseName: string, usedIds: ReadonlySet<string>): string {
  const slug = baseName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'brush';
  const base = `user:${slug}`;
  if (!usedIds.has(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}-${n}`.slice(0, 128);
    if (!usedIds.has(candidate)) return candidate;
  }
  return `${base.slice(0, 100)}-${Date.now()}`.slice(0, 128);
}

/**
 * Duplicates any existing `dab` brush (catalog, plugin, builtin, or user) as an
 * independent `source: 'user'` preset in `toonop-brushes`, persisting its tip
 * assets so subsequent pack updates or plugin removals never affect the copy.
 */
export async function duplicateRasterBrushAsUser(
  sourceId: string,
  options: DuplicateUserBrushOptions,
): Promise<StoredRasterBrushPreset> {
  const sourceEntry = options.registry.get(sourceId);
  if (!sourceEntry || sourceEntry.hostOp !== 'dab') {
    throw new Error(`Raster dab brush not found: ${sourceId}`);
  }

  const basePreset = options.overridePreset ?? sourceEntry.preset;
  const usedIds = new Set<string>(options.registry.list().map((e) => e.id));
  const storedExisting = await loadBrushPresets().catch(() => []);
  for (const rec of storedExisting) {
    usedIds.add(rec.id);
  }

  const nextName = (options.name?.trim() || `${sourceEntry.label} (copy)`).slice(0, 128);
  const nextId = makeUniqueUserBrushId(nextName, usedIds);
  const nextBody: RasterBrushPresetBodyV1 = {
    ...basePreset,
    id: nextId,
    name: nextName,
  };

  const needed = referencedAssetHashes(nextBody);
  const assetMap = new Map<string, BrushAssetInput>();
  for (const hash of needed) {
    const storedAsset = await readBrushAsset(hash).catch(() => undefined);
    if (storedAsset && storedAsset.bytes.byteLength > 0) {
      assetMap.set(hash, {
        bytes: storedAsset.bytes,
        mime: storedAsset.mime,
        width: storedAsset.width,
        height: storedAsset.height,
      });
      continue;
    }
    const pluginBytes = options.readPluginAsset?.(hash);
    if (pluginBytes && pluginBytes.byteLength > 0) {
      assetMap.set(hash, {
        bytes: pluginBytes,
        mime: 'image/webp',
      });
      continue;
    }
    throw new Error(t('brush.pack_missing_asset', { hash }));
  }

  const saved = await saveBrushPreset(nextBody, {
    source: 'user',
    assets: assetMap,
    insertOnly: true,
  });

  options.registry.registerDab(saved.preset, {
    source: 'user',
    revision: saved.revision,
    recordToken: saved.recordToken,
    label: saved.preset.name,
  });

  return saved;
}

/** Whether a raster brush entry is user-owned (duplicated or imported) and eligible for rename/delete. */
export function isCustomRasterBrushEntry(
  entry: RasterBrushEntry | null | undefined,
): entry is DabRasterBrushEntry {
  return Boolean(
    entry
    && entry.hostOp === 'dab'
    && !entry.builtin
    && (entry.source === 'user' || entry.source === 'import'),
  );
}

function syncRegistryFromStoredPreset(registry: RasterBrushRegistry, stored: StoredRasterBrushPreset): void {
  const existing = registry.get(stored.preset.id);
  if (existing?.builtin && stored.source !== 'builtin') return;
  registry.registerDab(stored.preset, {
    source: stored.source,
    packId: stored.packId,
    originId: stored.originId,
    tags: stored.tags,
    pluginId: stored.pluginId,
    revision: stored.revision,
    recordToken: stored.recordToken,
    label: stored.preset.name,
  });
}

/** Renames a custom user/imported dab brush in place, preserving its ID and bitmap tip assets. */
export async function renameUserRasterBrush(
  id: string,
  name: string,
  options: {
    readonly registry: RasterBrushRegistry;
    readonly expectedRevision?: string;
    readonly expectedRecordToken?: string | null;
  },
): Promise<StoredRasterBrushPreset | null> {
  const entry = options.registry.get(id);
  if (!isCustomRasterBrushEntry(entry)) {
    throw new Error(`Custom raster brush not found: ${id}`);
  }
  const nextName = name.trim().slice(0, 128);
  if (!nextName) return null;

  const expectedRevision = options.expectedRevision ?? (entry.revision || undefined);
  const expectedRecordToken = options.expectedRecordToken !== undefined
    ? options.expectedRecordToken
    : (entry.recordToken ?? null);
  const res = await renameStoredBrushPreset(id, nextName, { expectedRevision, expectedRecordToken });
  if (res.status === 'missing') {
    options.registry.unregister(id);
    return null;
  }
  if (res.status === 'conflict' || res.status === 'forbidden') {
    syncRegistryFromStoredPreset(options.registry, res.current);
    return null;
  }
  syncRegistryFromStoredPreset(options.registry, res.record);
  return res.record;
}

/** Deletes a custom user/imported dab brush from storage and registry, running pin-aware asset GC. */
export async function deleteUserRasterBrush(
  id: string,
  options: {
    readonly registry: RasterBrushRegistry;
    readonly pinnedAssetHashes?: () => ReadonlySet<string>;
    readonly expectedRevision?: string;
    readonly expectedRecordToken?: string | null;
  },
): Promise<{ readonly deleted: boolean; readonly gcDeleted: number; readonly refreshed?: boolean }> {
  const entry = options.registry.get(id);
  if (!isCustomRasterBrushEntry(entry)) {
    return { deleted: false, gcDeleted: 0 };
  }
  const expectedRevision = options.expectedRevision ?? (entry.revision || undefined);
  const expectedRecordToken = options.expectedRecordToken !== undefined
    ? options.expectedRecordToken
    : (entry.recordToken ?? null);
  const res = await deleteStoredBrushPreset(id, { expectedRevision, expectedRecordToken });
  if (res.status === 'missing') {
    options.registry.unregister(id);
    return { deleted: false, gcDeleted: 0, refreshed: true };
  }
  if (res.status === 'conflict' || res.status === 'forbidden') {
    syncRegistryFromStoredPreset(options.registry, res.current);
    return { deleted: false, gcDeleted: 0, refreshed: true };
  }
  options.registry.unregister(id);
  const gc = await collectUnusedBrushAssets(options.pinnedAssetHashes, { retryIfBusy: true }).catch(() => ({
    collected: false,
    deleted: 0,
  }));
  return { deleted: true, gcDeleted: gc.deleted };
}
