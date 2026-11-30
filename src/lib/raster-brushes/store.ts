import {
  computePresetRevision,
  referencedAssetHashes,
  validateRasterBrushPresetBodyV1,
  type RasterBrushPresetBodyV1,
  type RasterBrushSource,
  type StoredRasterBrushPreset,
} from './schema';

export const BRUSH_DB_NAME = 'toonop-brushes';
export const BRUSH_DB_VERSION = 1;

const PRESETS_STORE = 'presets';
const ASSETS_STORE = 'assets';
const STORAGE_LOCK = 'toonop:brushes-storage';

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

async function withBrushStorage<T>(work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? await locks.request(STORAGE_LOCK, { mode: 'shared' }, work) : work();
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
}

/**
 * Deletes unreferenced brush assets under an exclusive `navigator.locks` lock
 * (`ifAvailable: true`), preserving any hashes referenced by stored presets or
 * actively pinned by in-flight strokes.
 */
export async function collectUnusedBrushAssets(
  pinnedHashes?: () => Iterable<string>,
): Promise<{ readonly collected: boolean; readonly deleted: number }> {
  const sweep = async (): Promise<{ readonly collected: boolean; readonly deleted: number }> => {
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
    for (const id of stale) {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(ASSETS_STORE, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new DOMException('Brush GC aborted', 'AbortError'));
        tx.objectStore(ASSETS_STORE).delete(id);
      });
    }
    return { collected: true, deleted: stale.length };
  };

  const locks = globalThis.navigator?.locks;
  if (!locks) {
    return sweep();
  }
  return locks.request(STORAGE_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) return { collected: false, deleted: 0 };
    return sweep();
  });
}
