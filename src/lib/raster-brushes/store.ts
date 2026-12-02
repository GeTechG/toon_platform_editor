import { compareVersions } from '../plugins/catalog';
import { t } from '../i18n';
import {
  computePresetRevision,
  referencedAssetHashes,
  validateRasterBrushPresetBodyV1,
  type RasterBrushPresetBodyV1,
  type RasterBrushSource,
  type StoredRasterBrushPreset,
} from './schema';

export const BRUSH_DB_NAME = 'toonop-brushes';
export const BRUSH_DB_VERSION = 2;
export const BRUSH_SYNC_CHANNEL = 'toonop:brushes';

const PRESETS_STORE = 'presets';
const ASSETS_STORE = 'assets';
const PACKS_STORE = 'packs';
const STORAGE_LOCK = 'toonop:brushes-storage';

export function brushAssetLockName(hash: string): string {
  return `toonop:brush-asset:${hash}`;
}

export function notifyBrushStoreChanged(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const ch = new BroadcastChannel(BRUSH_SYNC_CHANNEL);
    ch.postMessage({ type: 'brushes-changed' });
    ch.close();
  } catch {
    // Best-effort cross-tab notification
  }
}

export function subscribeBrushStoreChanges(onChange: () => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  try {
    const ch = new BroadcastChannel(BRUSH_SYNC_CHANNEL);
    ch.onmessage = (event) => {
      if (event.data && typeof event.data === 'object' && (event.data as { type?: unknown }).type === 'brushes-changed') {
        onChange();
      }
    };
    return () => ch.close();
  } catch {
    return () => {};
  }
}

export interface StoredBrushPack {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly description: string;
  readonly catalogUrl: string;
  readonly entryUrl: string;
  readonly sha256?: string;
  readonly installedAt: number;
  readonly updatedAt: number;
}

export interface StoredBrushAsset {
  readonly id: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
  readonly width?: number;
  readonly height?: number;
}

export interface BrushAssetInput {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly width?: number;
  readonly height?: number;
}

export interface SaveBrushPresetOptions {
  readonly source: RasterBrushSource;
  readonly assets?: ReadonlyMap<string, BrushAssetInput>;
  readonly packId?: string;
  readonly originId?: string;
  readonly tags?: readonly string[];
  /** When true, uses IndexedDB `add()` so an existing ID fails with `ConstraintError` instead of overwriting. */
  readonly insertOnly?: boolean;
}

let shared: { factory: IDBFactory; db: Promise<IDBDatabase> } | undefined;

/** Drops the cached DB handle (used in tests to simulate an offline reload). */
export function resetBrushStoreConnection(): void {
  const prev = shared;
  shared = undefined;
  pendingAssetGcWatchers.clear();
  storageLockGcPending = false;
  storageLockGcPinnedSources.clear();
  if (prev) {
    void prev.db.then((db) => db.close(), () => {});
  }
}

export async function hashBrushAssetBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function withBrushStorage<T>(
  work: () => Promise<T>,
  mode: 'shared' | 'exclusive' = 'shared',
): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? await locks.request(STORAGE_LOCK, { mode }, work) : work();
}

function connection(): Promise<IDBDatabase> {
  const factory = globalThis.indexedDB;
  if (!factory) {
    return Promise.reject(new DOMException('IndexedDB unavailable', 'StorageUnavailable'));
  }
  if (shared?.factory === factory) return shared.db;
  const db = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(BRUSH_DB_NAME, BRUSH_DB_VERSION);
    request.onupgradeneeded = () => {
      const opened = request.result;
      if (!opened.objectStoreNames.contains(PRESETS_STORE)) {
        opened.createObjectStore(PRESETS_STORE, { keyPath: 'id' });
      }
      if (!opened.objectStoreNames.contains(ASSETS_STORE)) {
        opened.createObjectStore(ASSETS_STORE, { keyPath: 'id' });
      }
      if (!opened.objectStoreNames.contains(PACKS_STORE)) {
        opened.createObjectStore(PACKS_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new DOMException('Brush storage is blocked', 'UpgradeBlocked'));
  });
  shared = { factory, db };
  const reset = () => {
    if (shared?.db === db) shared = undefined;
  };
  void db.then((opened) => {
    opened.onclose = reset;
    opened.onversionchange = () => {
      opened.close();
      reset();
    };
  }, reset);
  return db;
}

async function writeSingleAsset(db: IDBDatabase, asset: StoredBrushAsset): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(ASSETS_STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new DOMException('Brush asset write failed', 'AbortError'));
    tx.onabort = () => reject(tx.error ?? new DOMException('Brush asset write aborted', 'AbortError'));
    const store = tx.objectStore(ASSETS_STORE);
    // Store raw Uint8Array (never Blob) to avoid WebKit/iOS IndexedDB Blob bugs.
    const plainBytes = new Uint8Array(asset.bytes.byteLength);
    plainBytes.set(asset.bytes);
    const record: StoredBrushAsset = {
      id: asset.id,
      mime: asset.mime,
      bytes: plainBytes,
      ...(asset.width !== undefined ? { width: asset.width } : {}),
      ...(asset.height !== undefined ? { height: asset.height } : {}),
    };
    try {
      store.put(record);
    } catch (err) {
      reject(err);
      tx.abort?.();
    }
  });
}

async function assertAssetsExist(db: IDBDatabase, hashes: readonly string[]): Promise<void> {
  for (const hash of hashes) {
    const found = await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(ASSETS_STORE, 'readonly');
      const req = tx.objectStore(ASSETS_STORE).getKey(hash);
      req.onsuccess = () => resolve(req.result === hash);
      req.onerror = () => reject(req.error);
    });
    if (!found) {
      throw new DOMException(`Referenced brush asset missing: ${hash}`, 'NotFoundError');
    }
  }
}

let nextFallbackTokenSeq = 0;

function newRecordToken(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  nextFallbackTokenSeq += 1;
  return `rec-${Date.now()}-${nextFallbackTokenSeq}`;
}

function matchesStoredExpectation(
  existing: StoredRasterBrushPreset,
  expectedRevision?: string,
  expectedRecordToken?: string | null,
): boolean {
  if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
    return false;
  }
  if (expectedRecordToken === null) {
    return existing.recordToken === undefined;
  }
  if (expectedRecordToken !== undefined) {
    return existing.recordToken === expectedRecordToken;
  }
  if (expectedRevision !== undefined && existing.recordToken !== undefined) {
    return false;
  }
  return true;
}

/**
 * Validates and persists a raster brush preset and its content-addressed
 * assets. Assets are ALWAYS committed transactionally before the preset record
 * so a write failure can never leave a dangling preset reference.
 */
export async function saveBrushPreset(
  presetBody: RasterBrushPresetBodyV1,
  options: SaveBrushPresetOptions,
): Promise<StoredRasterBrushPreset> {
  const checked = validateRasterBrushPresetBodyV1(presetBody);
  if (!checked.ok) {
    throw new Error(`Invalid raster brush preset: ${checked.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  }
  const body = checked.value;
  const requiredHashes = referencedAssetHashes(body);
  const assetsToWrite: StoredBrushAsset[] = [];

  if (options.assets) {
    for (const [hash, input] of options.assets) {
      const actual = await hashBrushAssetBytes(input.bytes);
      if (actual !== hash) {
        throw new Error(`Brush asset hash mismatch: expected ${hash}, got ${actual}`);
      }
      assetsToWrite.push({
        id: hash,
        mime: input.mime,
        bytes: input.bytes,
        width: input.width,
        height: input.height,
      });
    }
  }

  const allHashes = [...new Set([...requiredHashes, ...assetsToWrite.map((a) => a.id)])].sort();
  const revision = await computePresetRevision(body, allHashes);
  const now = Date.now();
  const stored: StoredRasterBrushPreset = {
    id: body.id,
    revision,
    recordToken: newRecordToken(),
    source: options.source,
    ...(options.packId ? { packId: options.packId } : {}),
    ...(options.originId ? { originId: options.originId } : {}),
    ...(options.tags ? { tags: [...options.tags] } : {}),
    createdAt: now,
    updatedAt: now,
    preset: body,
  };

  await withBrushStorage(async () => {
    const db = await connection();
    // 1. Commit assets FIRST in their own transaction(s).
    for (const asset of assetsToWrite) {
      await writeSingleAsset(db, asset);
    }
    // 2. Verify every asset referenced by the preset is present.
    await assertAssetsExist(db, requiredHashes);
    // 3. Commit the preset record ONLY after assets are durable.
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readwrite');
      let reqError: DOMException | null = null;
      const attachReqError = (req: IDBRequest | undefined): void => {
        if (!req) return;
        req.onerror = () => {
          reqError = req.error ?? reqError;
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = (ev) => {
        const targetErr = (ev?.target as { error?: DOMException | null } | null)?.error ?? null;
        reject(reqError ?? targetErr ?? tx.error ?? new DOMException('Brush preset write failed', 'AbortError'));
      };
      tx.onabort = () => reject(reqError ?? tx.error ?? new DOMException('Brush preset write aborted', 'AbortError'));
      try {
        const store = tx.objectStore(PRESETS_STORE);
        if (options.insertOnly) {
          if (typeof store.add === 'function') {
            attachReqError(store.add(stored));
          } else {
            const check = store.getKey(stored.id);
            check.onsuccess = () => {
              if (check.result !== undefined) {
                reject(new DOMException(`Brush preset already exists: ${stored.id}`, 'ConstraintError'));
                tx.abort?.();
                return;
              }
              try {
                attachReqError(store.put(stored));
              } catch (putErr) {
                reject(putErr);
                tx.abort?.();
              }
            };
            check.onerror = () => {
              reqError = check.error ?? reqError;
              reject(reqError ?? new DOMException('Brush preset check failed', 'AbortError'));
            };
          }
        } else {
          attachReqError(store.put(stored));
        }
      } catch (err) {
        reject(err);
        tx.abort?.();
      }
    });
  });

  notifyBrushStoreChanged();
  return stored;
}

export async function loadBrushPresets(): Promise<StoredRasterBrushPreset[]> {
  return withBrushStorage(async () => {
    const db = await connection();
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readonly');
      const req = tx.objectStore(PRESETS_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
    const valid: StoredRasterBrushPreset[] = [];
    for (const item of records) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Partial<StoredRasterBrushPreset>;
      const checked = validateRasterBrushPresetBodyV1(rec.preset);
      if (!checked.ok || typeof rec.id !== 'string' || typeof rec.revision !== 'string') continue;
      valid.push({
        ...(rec as StoredRasterBrushPreset),
        preset: checked.value,
      });
    }
    return valid;
  });
}

export async function readBrushAsset(hash: string): Promise<StoredBrushAsset | undefined> {
  return withBrushStorage(async () => {
    const db = await connection();
    const record = await new Promise<StoredBrushAsset | undefined>((resolve, reject) => {
      const tx = db.transaction(ASSETS_STORE, 'readonly');
      const req = tx.objectStore(ASSETS_STORE).get(hash);
      req.onsuccess = () => resolve(req.result as StoredBrushAsset | undefined);
      req.onerror = () => reject(req.error);
    });
    if (!record) return undefined;
    const bytes = record.bytes instanceof Uint8Array
      ? record.bytes
      : new Uint8Array(record.bytes as unknown as ArrayBuffer);
    return { ...record, bytes };
  });
}

export async function deleteBrushPreset(id: string): Promise<void> {
  await withBrushStorage(async () => {
    const db = await connection();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new DOMException('Brush preset delete aborted', 'AbortError'));
      tx.objectStore(PRESETS_STORE).delete(id);
    });
  });
  notifyBrushStoreChanged();
}

/** Reads and validates a single stored brush preset record by ID. */
export async function readBrushPreset(id: string): Promise<StoredRasterBrushPreset | undefined> {
  return withBrushStorage(async () => {
    const db = await connection();
    const record = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readonly');
      const req = tx.objectStore(PRESETS_STORE).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (typeof record !== 'object' || record === null) return undefined;
    const rec = record as Partial<StoredRasterBrushPreset>;
    const checked = validateRasterBrushPresetBodyV1(rec.preset);
    if (!checked.ok || typeof rec.id !== 'string' || typeof rec.revision !== 'string') return undefined;
    return {
      ...(rec as StoredRasterBrushPreset),
      preset: checked.value,
    };
  });
}

export type RenameStoredBrushResult =
  | { readonly status: 'renamed'; readonly record: StoredRasterBrushPreset }
  | { readonly status: 'missing' }
  | { readonly status: 'forbidden'; readonly current: StoredRasterBrushPreset }
  | { readonly status: 'conflict'; readonly current: StoredRasterBrushPreset };

export type DeleteStoredBrushResult =
  | { readonly status: 'deleted' }
  | { readonly status: 'missing' }
  | { readonly status: 'forbidden'; readonly current: StoredRasterBrushPreset }
  | { readonly status: 'conflict'; readonly current: StoredRasterBrushPreset };

export interface ExpectedStoredBrushIdentity {
  readonly expectedRevision?: string;
  /** `string` expects a matching token; `null` explicitly requires an absent legacy token; `undefined` leaves token unchecked. */
  readonly expectedRecordToken?: string | null;
}

/**
 * Deletes an existing custom (`user` / `import`) brush preset only if it
 * still exists and matches both `expectedRevision` and `expectedRecordToken`,
 * preventing stale tab confirmations from deleting replacement brushes that reused the ID.
 */
export async function deleteStoredBrushPreset(
  id: string,
  expected: ExpectedStoredBrushIdentity = {},
): Promise<DeleteStoredBrushResult> {
  const { expectedRevision, expectedRecordToken } = expected;
  const result = await withBrushStorage(async () => {
    const db = await connection();
    return await new Promise<DeleteStoredBrushResult>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readwrite');
      const store = tx.objectStore(PRESETS_STORE);
      let reqError: DOMException | null = null;
      let outcome: DeleteStoredBrushResult = { status: 'missing' };
      tx.oncomplete = () => resolve(outcome);
      tx.onerror = () => reject(tx.error ?? reqError);
      tx.onabort = () => reject(tx.error ?? reqError ?? new DOMException('Brush preset delete aborted', 'AbortError'));

      const readReq = store.get(id);
      readReq.onerror = () => {
        reqError = readReq.error ?? reqError;
        reject(reqError ?? new DOMException('Brush preset read failed', 'AbortError'));
      };
      readReq.onsuccess = () => {
        const existing = readReq.result as StoredRasterBrushPreset | undefined;
        if (!existing) {
          outcome = { status: 'missing' };
          return;
        }
        if (existing.source !== 'user' && existing.source !== 'import') {
          outcome = { status: 'forbidden', current: existing };
          return;
        }
        if (!matchesStoredExpectation(existing, expectedRevision, expectedRecordToken)) {
          outcome = { status: 'conflict', current: existing };
          return;
        }
        outcome = { status: 'deleted' };
        const delReq = store.delete(id);
        delReq.onerror = () => {
          outcome = { status: 'missing' };
          reqError = delReq.error ?? reqError;
        };
      };
    });
  });

  if (result.status === 'deleted') {
    notifyBrushStoreChanged();
  }
  return result;
}

/**
 * Updates an existing custom (`user` / `import`) brush preset's name from the
 * confirmed stored preset inside an atomic identity+revision-checked transaction,
 * preserving `createdAt`, `recordToken`, and metadata while refusing replacements.
 */
export async function renameStoredBrushPreset(
  id: string,
  nextName: string,
  expected: ExpectedStoredBrushIdentity = {},
): Promise<RenameStoredBrushResult> {
  const { expectedRevision, expectedRecordToken } = expected;
  const current = await readBrushPreset(id);
  if (!current) {
    return { status: 'missing' };
  }
  if (current.source !== 'user' && current.source !== 'import') {
    return { status: 'forbidden', current };
  }
  if (!matchesStoredExpectation(current, expectedRevision, expectedRecordToken)) {
    return { status: 'conflict', current };
  }

  const candidateBody: RasterBrushPresetBodyV1 = {
    ...current.preset,
    name: nextName,
  };
  const checked = validateRasterBrushPresetBodyV1(candidateBody);
  if (!checked.ok) {
    throw new Error(`Invalid raster brush preset: ${checked.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  }
  const body = checked.value;
  const revision = await computePresetRevision(body, referencedAssetHashes(body).sort());

  const result = await withBrushStorage(async () => {
    const db = await connection();
    return await new Promise<RenameStoredBrushResult>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readwrite');
      const store = tx.objectStore(PRESETS_STORE);
      let reqError: DOMException | null = null;
      let outcome: RenameStoredBrushResult = { status: 'missing' };
      tx.oncomplete = () => resolve(outcome);
      tx.onerror = () => reject(tx.error ?? reqError);
      tx.onabort = () => reject(tx.error ?? reqError ?? new DOMException('Brush preset rename aborted', 'AbortError'));

      const readReq = store.get(id);
      readReq.onerror = () => {
        reqError = readReq.error ?? reqError;
        reject(reqError ?? new DOMException('Brush preset read failed', 'AbortError'));
      };
      readReq.onsuccess = () => {
        const existing = readReq.result as StoredRasterBrushPreset | undefined;
        if (!existing) {
          outcome = { status: 'missing' };
          return;
        }
        if (existing.source !== 'user' && existing.source !== 'import') {
          outcome = { status: 'forbidden', current: existing };
          return;
        }
        if (
          existing.revision !== current.revision
          || existing.recordToken !== current.recordToken
          || !matchesStoredExpectation(existing, expectedRevision, expectedRecordToken)
        ) {
          outcome = { status: 'conflict', current: existing };
          return;
        }
        const nextRecord: StoredRasterBrushPreset = {
          ...existing,
          revision,
          updatedAt: Date.now(),
          preset: body,
        };
        outcome = { status: 'renamed', record: nextRecord };
        const putReq = store.put(nextRecord);
        putReq.onerror = () => {
          outcome = { status: 'conflict', current: existing };
          reqError = putReq.error ?? reqError;
        };
      };
    });
  });

  if (result.status === 'renamed') {
    notifyBrushStoreChanged();
  }
  return result;
}

export async function listInstalledBrushPacks(): Promise<StoredBrushPack[]> {
  return withBrushStorage(async () => {
    const db = await connection();
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(PACKS_STORE, 'readonly');
      const req = tx.objectStore(PACKS_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
    const valid: StoredBrushPack[] = [];
    for (const item of records) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Partial<StoredBrushPack>;
      if (typeof rec.id !== 'string' || typeof rec.version !== 'string' || typeof rec.name !== 'string') {
        continue;
      }
      valid.push({
        id: rec.id,
        version: rec.version,
        name: rec.name,
        description: typeof rec.description === 'string' ? rec.description : '',
        catalogUrl: typeof rec.catalogUrl === 'string' ? rec.catalogUrl : '',
        entryUrl: typeof rec.entryUrl === 'string' ? rec.entryUrl : '',
        ...(typeof rec.sha256 === 'string' ? { sha256: rec.sha256 } : {}),
        installedAt: typeof rec.installedAt === 'number' ? rec.installedAt : 0,
        updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
      });
    }
    return valid.sort((a, b) => a.name.localeCompare(b.name));
  });
}

export interface CatalogPackPresetWrite {
  readonly preset: RasterBrushPresetBodyV1;
  readonly originId: string;
  readonly assets?: ReadonlyMap<string, BrushAssetInput>;
  readonly tags?: readonly string[];
}

export interface CommitCatalogBrushPackOptions {
  /** Rejects the write if the currently installed pack version differs (cross-tab optimistic check). */
  readonly expectedPrevVersion?: string;
  /** Unless true, rejects writing an older version over a newer installed pack. */
  readonly allowDowngrade?: boolean;
  /** Rejects the write under the lock if this pack is already installed (protects updates with partial/broken items). */
  readonly rejectIfAlreadyInstalled?: boolean;
}

/**
 * Validates and commits an entire data-only catalog brush pack transactionally:
 * 1. Validates every preset body and asset SHA-256 BEFORE touching IndexedDB.
 * 2. Commits all binary assets first and asserts they exist.
 * 3. Rejects stale/downgrade commits under the exclusive storage lock.
 * 4. In one `[presets, packs]` readwrite transaction, writes the pack's catalog
 *    presets, removes stale catalog presets dropped by an update (NEVER touching
 *    `source: 'user'` or `'builtin'`), and writes the pack metadata record.
 */
export async function commitCatalogBrushPack(
  pack: Omit<StoredBrushPack, 'installedAt' | 'updatedAt'> & {
    readonly installedAt?: number;
    readonly updatedAt?: number;
  },
  entries: readonly CatalogPackPresetWrite[],
  options: CommitCatalogBrushPackOptions = {},
): Promise<{
  readonly pack: StoredBrushPack;
  readonly presets: readonly StoredRasterBrushPreset[];
  readonly removedPresetIds: readonly string[];
  readonly replacedAssetHashes: readonly string[];
}> {
  if (entries.length === 0) {
    throw new Error('Cannot commit an empty brush pack');
  }

  const assetsByHash = new Map<string, StoredBrushAsset>();
  const requiredHashes = new Set<string>();
  const now = Date.now();
  const preparedPresets: StoredRasterBrushPreset[] = [];
  const nextIds = new Set<string>();

  for (const item of entries) {
    const checked = validateRasterBrushPresetBodyV1(item.preset);
    if (!checked.ok) {
      throw new Error(
        `Invalid raster brush preset in pack '${pack.id}': ${checked.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      );
    }
    const body = checked.value;
    if (nextIds.has(body.id)) {
      throw new Error(`Duplicate preset id '${body.id}' in pack '${pack.id}'`);
    }
    nextIds.add(body.id);

    const needed = referencedAssetHashes(body);
    for (const hash of needed) {
      requiredHashes.add(hash);
    }

    const itemAssetHashes: string[] = [...needed];
    if (item.assets) {
      for (const [hash, input] of item.assets) {
        const actual = await hashBrushAssetBytes(input.bytes);
        if (actual !== hash) {
          throw new Error(`Brush asset hash mismatch: expected ${hash}, got ${actual}`);
        }
        itemAssetHashes.push(hash);
        if (!assetsByHash.has(hash)) {
          assetsByHash.set(hash, {
            id: hash,
            mime: input.mime,
            bytes: input.bytes,
            width: input.width,
            height: input.height,
          });
        }
      }
    }

    const revision = await computePresetRevision(body, [...new Set(itemAssetHashes)].sort());
    preparedPresets.push({
      id: body.id,
      revision,
      source: 'catalog',
      packId: pack.id,
      originId: item.originId,
      ...(item.tags ? { tags: [...item.tags] } : {}),
      createdAt: now,
      updatedAt: now,
      preset: body,
    });
  }

  let savedPack!: StoredBrushPack;
  let removedPresetIds: string[] = [];
  let replacedAssetHashes: string[] = [];

  await withBrushStorage(async () => {
    const db = await connection();

    // 1. Check installed version under the exclusive lock BEFORE writing anything (F4).
    const existingPacks = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(PACKS_STORE, 'readonly');
      const req = tx.objectStore(PACKS_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
    const prevPack = existingPacks.find(
      (p) => typeof p === 'object' && p !== null && (p as { id?: unknown }).id === pack.id,
    ) as Partial<StoredBrushPack> | undefined;

    if (prevPack && options.rejectIfAlreadyInstalled) {
      throw new Error(t('brush.pack_incomplete_update'));
    }
    if (
      options.expectedPrevVersion !== undefined
      && prevPack?.version !== options.expectedPrevVersion
    ) {
      throw new Error(t('brush.pack_stale_update'));
    }
    if (
      prevPack
      && typeof prevPack.version === 'string'
      && !options.allowDowngrade
      && compareVersions(pack.version, prevPack.version) < 0
    ) {
      throw new Error(t('brush.pack_stale_update'));
    }

    // 2. Commit assets FIRST in their own transaction(s).
    for (const asset of assetsByHash.values()) {
      await writeSingleAsset(db, asset);
    }
    // 3. Verify every referenced asset is durable.
    await assertAssetsExist(db, [...requiredHashes]);

    // 4. Read existing presets to identify stale catalog entries and replaced asset hashes.
    const existingPresets = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readonly');
      const req = tx.objectStore(PRESETS_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });

    const staleIds: string[] = [];
    const oldPackAssetHashes = new Set<string>();
    const protectedUserIds = new Set<string>();
    const existingCreatedAt = new Map<string, number>();

    for (const raw of existingPresets) {
      if (typeof raw !== 'object' || raw === null) continue;
      const rec = raw as Partial<StoredRasterBrushPreset>;
      if (typeof rec.id !== 'string') continue;
      if (rec.source === 'user' || rec.source === 'builtin') {
        protectedUserIds.add(rec.id);
        continue;
      }
      if (rec.packId === pack.id && (rec.source === 'catalog' || rec.source === 'pack')) {
        if (rec.preset) {
          for (const h of referencedAssetHashes(rec.preset)) {
            oldPackAssetHashes.add(h);
          }
        }
        if (!nextIds.has(rec.id)) {
          staleIds.push(rec.id);
        } else if (typeof rec.createdAt === 'number') {
          existingCreatedAt.set(rec.id, rec.createdAt);
        }
      }
    }

    const replaced: string[] = [];
    for (const h of oldPackAssetHashes) {
      if (!requiredHashes.has(h)) {
        replaced.push(h);
      }
    }

    for (const rec of preparedPresets) {
      if (protectedUserIds.has(rec.id)) {
        throw new Error(`Refusing to overwrite protected brush preset '${rec.id}'`);
      }
    }

    savedPack = {
      id: pack.id,
      version: pack.version,
      name: pack.name,
      description: pack.description,
      catalogUrl: pack.catalogUrl,
      entryUrl: pack.entryUrl,
      ...(pack.sha256 ? { sha256: pack.sha256 } : {}),
      installedAt: pack.installedAt ?? (typeof prevPack?.installedAt === 'number' ? prevPack.installedAt : now),
      updatedAt: pack.updatedAt ?? now,
    };

    const recordsToPut = preparedPresets.map((rec) => {
      const createdAt = existingCreatedAt.get(rec.id);
      return createdAt !== undefined ? { ...rec, createdAt } : rec;
    });

    // 5. Commit all presets + stale removals + pack metadata in ONE atomic transaction.
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([PRESETS_STORE, PACKS_STORE], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new DOMException('Brush pack commit failed', 'AbortError'));
      tx.onabort = () => reject(tx.error ?? new DOMException('Brush pack commit aborted', 'AbortError'));
      const presetStore = tx.objectStore(PRESETS_STORE);
      const packStore = tx.objectStore(PACKS_STORE);
      try {
        for (const staleId of staleIds) {
          presetStore.delete(staleId);
        }
        for (const rec of recordsToPut) {
          presetStore.put(rec);
        }
        packStore.put(savedPack);
      } catch (err) {
        reject(err);
        tx.abort?.();
      }
    });

    removedPresetIds = staleIds;
    replacedAssetHashes = replaced;
  }, 'exclusive');

  notifyBrushStoreChanged();

  return {
    pack: savedPack,
    presets: preparedPresets,
    removedPresetIds,
    replacedAssetHashes,
  };
}

/**
 * Deletes an installed catalog brush pack and its unmodified catalog presets
 * in one transaction, strictly preserving any `source: 'user'` copies.
 */
export async function deleteCatalogBrushPack(
  packId: string,
): Promise<{ readonly removedPresetIds: readonly string[] }> {
  let removedPresetIds: string[] = [];

  await withBrushStorage(async () => {
    const db = await connection();
    const existingPresets = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readonly');
      const req = tx.objectStore(PRESETS_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });

    const idsToDelete: string[] = [];
    for (const raw of existingPresets) {
      if (typeof raw !== 'object' || raw === null) continue;
      const rec = raw as Partial<StoredRasterBrushPreset>;
      if (
        typeof rec.id === 'string'
        && rec.packId === packId
        && (rec.source === 'catalog' || rec.source === 'pack')
      ) {
        idsToDelete.push(rec.id);
      }
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([PRESETS_STORE, PACKS_STORE], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new DOMException('Brush pack delete failed', 'AbortError'));
      tx.onabort = () => reject(tx.error ?? new DOMException('Brush pack delete aborted', 'AbortError'));
      const presetStore = tx.objectStore(PRESETS_STORE);
      const packStore = tx.objectStore(PACKS_STORE);
      try {
        for (const id of idsToDelete) {
          presetStore.delete(id);
        }
        packStore.delete(packId);
      } catch (err) {
        reject(err);
        tx.abort?.();
      }
    });

    removedPresetIds = idsToDelete;
  }, 'exclusive');

  notifyBrushStoreChanged();
  return { removedPresetIds };
}

/**
 * Deletes unreferenced brush assets under an exclusive `navigator.locks` lock
 * (`ifAvailable: true`), preserving any hashes referenced by stored presets or
 * actively pinned by in-flight strokes.
 */
export async function collectUnusedBrushAssets(
  pinnedHashes?: () => Iterable<string>,
  options: { readonly waitForStorageLock?: boolean; readonly retryIfBusy?: boolean } = {},
): Promise<{ readonly collected: boolean; readonly deleted: number }> {
  const sweep = async (): Promise<{ readonly collected: boolean; readonly deleted: number; readonly lockedHashes: string[] }> => {
    const db = await connection();
    const presets = await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction(PRESETS_STORE, 'readonly');
      const req = tx.objectStore(PRESETS_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
    const keep = new Set<string>();
    for (const item of presets) {
      const preset = (item as { preset?: RasterBrushPresetBodyV1 } | null)?.preset;
      if (preset) {
        for (const hash of referencedAssetHashes(preset)) keep.add(hash);
      }
    }
    if (pinnedHashes) {
      for (const hash of pinnedHashes()) keep.add(hash);
    }

    const allAssets = await new Promise<StoredBrushAsset[]>((resolve, reject) => {
      const tx = db.transaction(ASSETS_STORE, 'readonly');
      const req = tx.objectStore(ASSETS_STORE).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as StoredBrushAsset[]) : []);
      req.onerror = () => reject(req.error);
    });

    const stale = allAssets.map((a) => a.id).filter((id) => !keep.has(id));
    const locksApi = globalThis.navigator?.locks;
    const lockedHashes: string[] = [];
    let deletedCount = 0;
    for (const id of stale) {
      if (locksApi) {
        // Cross-tab asset retention (F5): skip any asset pinned by a live/queued stroke in another tab
        const canDelete = await locksApi.request(
          brushAssetLockName(id),
          { mode: 'exclusive', ifAvailable: true },
          async (assetLock) => {
            if (!assetLock) return false;
            await new Promise<void>((resolve, reject) => {
              const tx = db.transaction(ASSETS_STORE, 'readwrite');
              tx.oncomplete = () => resolve();
              tx.onerror = () => reject(tx.error);
              tx.onabort = () => reject(tx.error ?? new DOMException('Brush GC aborted', 'AbortError'));
              tx.objectStore(ASSETS_STORE).delete(id);
            });
            return true;
          },
        );
        if (canDelete) deletedCount += 1;
        else lockedHashes.push(id);
      } else {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(ASSETS_STORE, 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new DOMException('Brush GC aborted', 'AbortError'));
          tx.objectStore(ASSETS_STORE).delete(id);
        });
        deletedCount += 1;
      }
    }
    return { collected: true, deleted: deletedCount, lockedHashes };
  };

  const locks = globalThis.navigator?.locks;
  if (!locks) {
    const res = await sweep();
    return { collected: res.collected, deleted: res.deleted };
  }
  const lockOpts = options.waitForStorageLock
    ? ({ mode: 'exclusive' } as const)
    : ({ ifAvailable: true } as const);
  const result = await locks.request(STORAGE_LOCK, lockOpts, async (lock) => {
    if (!lock) return { collected: false, deleted: 0, lockedHashes: [] as string[] };
    return sweep();
  });

  // F7: If STORAGE_LOCK was busy (e.g. another tab reading presets/assets),
  // coalesce one background retry queued on STORAGE_LOCK so obsolete binaries
  // are never stranded when the initial or pin-release sweep misses the lock.
  if (!result.collected && options.retryIfBusy) {
    scheduleStorageLockRetryGc(pinnedHashes);
  }

  // F7: If any stale asset was skipped only because another tab holds a shared
  // stroke pin on it, wait outside STORAGE_LOCK for that shared lock to release
  // and automatically retry GC so obsolete tip binaries never leak.
  for (const hash of result.lockedHashes) {
    scheduleAssetReleaseGc(hash, pinnedHashes);
  }

  return { collected: result.collected, deleted: result.deleted };
}

const pendingAssetGcWatchers = new Set<string>();
let storageLockGcPending = false;
const storageLockGcPinnedSources = new Set<() => Iterable<string>>();

function scheduleStorageLockRetryGc(pinnedHashes?: () => Iterable<string>): void {
  const locks = globalThis.navigator?.locks;
  if (!locks) return;
  if (pinnedHashes) storageLockGcPinnedSources.add(pinnedHashes);
  if (storageLockGcPending) return;
  storageLockGcPending = true;
  void locks
    .request(STORAGE_LOCK, { mode: 'exclusive' }, () => {})
    .then(
      () => {
        const sources = [...storageLockGcPinnedSources];
        storageLockGcPinnedSources.clear();
        storageLockGcPending = false;
        const combined =
          sources.length > 0
            ? () => {
                const out = new Set<string>();
                for (const fn of sources) {
                  for (const h of fn()) out.add(h);
                }
                return out;
              }
            : undefined;
        void collectUnusedBrushAssets(combined, { waitForStorageLock: true, retryIfBusy: true }).catch(() => {});
      },
      () => {
        storageLockGcPinnedSources.clear();
        storageLockGcPending = false;
      },
    );
}

function scheduleAssetReleaseGc(
  hash: string,
  pinnedHashes?: () => Iterable<string>,
): void {
  const locks = globalThis.navigator?.locks;
  if (!locks || pendingAssetGcWatchers.has(hash)) return;
  pendingAssetGcWatchers.add(hash);
  void locks
    .request(brushAssetLockName(hash), { mode: 'exclusive' }, () => {})
    .then(
      () => {
        pendingAssetGcWatchers.delete(hash);
        void collectUnusedBrushAssets(pinnedHashes, { waitForStorageLock: true, retryIfBusy: true }).catch(() => {});
      },
      () => {
        pendingAssetGcWatchers.delete(hash);
      },
    );
}
