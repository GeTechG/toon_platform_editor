/**
 * Conservative memory-tier policy for low-RAM devices (<= 2 GiB Android) and
 * browsers that omit `navigator.deviceMemory` (Safari, Firefox).
 */

export const LOW_TIER_MAX_DEVICE_MEMORY_GB = 2;

export const LOW_TIER_DECODED_RASTER_BUDGET = 16 * 1024 * 1024;
export const STANDARD_DECODED_RASTER_BUDGET = 64 * 1024 * 1024;

export const LOW_TIER_COMPRESSED_RASTER_BUDGET = 8 * 1024 * 1024;
export const STANDARD_COMPRESSED_RASTER_BUDGET = 32 * 1024 * 1024;

export const LOW_TIER_UNSAVED_RASTER_BUDGET = 16 * 1024 * 1024;
export const STANDARD_UNSAVED_RASTER_BUDGET = 32 * 1024 * 1024;

export const LOW_TIER_TIP_CACHE_BUDGET = 8 * 1024 * 1024;
export const STANDARD_TIP_CACHE_BUDGET = 32 * 1024 * 1024;

export const LOW_TIER_TIP_MAX_DIMENSION = 512;
export const STANDARD_TIP_MAX_DIMENSION = 1024;

export const LOW_TIER_PENDING_QUEUE_BYTES = 4 * 1024 * 1024;
export const LOW_TIER_PENDING_QUEUE_MAX_OPS = 16;

export const LOW_TIER_TILE_HISTORY_BYTES = 16 * 1024 * 1024;
export const STANDARD_TILE_HISTORY_BYTES = 64 * 1024 * 1024;

/**
 * Single-file lossless WebP stroke workRect admission cap on low-tier devices:
 * 16 MiB covers full 1280×720 (~3.5 MiB), 1920×1080 (~7.9 MiB), and
 * 1920×1920 (~14.06 MiB), while rejecting legacy 4096×4096 (~64 MiB/buffer)
 * edits before allocation while preserving playback/viewing.
 */
export const LOW_TIER_WORK_RECT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Separate admission cap for raster flood-fill (`bucket`), which allocates
 * native sheet-sized target/source/distance buffers independently of strokes.
 * 16 MiB per native sheet RGBA buffer covers 1920×1920 (~14.06 MiB) and
 * rejects 4096×4096 (~64 MiB per buffer) on low-tier devices before allocation.
 */
export const LOW_TIER_BUCKET_SHEET_MAX_BYTES = 16 * 1024 * 1024;

export function detectedDeviceMemory(): number | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const mem = (navigator as { deviceMemory?: unknown }).deviceMemory;
  return typeof mem === 'number' && Number.isFinite(mem) ? mem : undefined;
}

/**
 * Returns true when `deviceMemory <= 2` OR when `deviceMemory` is absent
 * (Safari/Firefox), erring conservatively on the side of stability.
 */
export function isLowTierMemory(deviceMemory: number | undefined = detectedDeviceMemory()): boolean {
  if (deviceMemory === undefined || !Number.isFinite(deviceMemory)) return true;
  return deviceMemory <= LOW_TIER_MAX_DEVICE_MEMORY_GB;
}

export interface RasterMemoryBudgets {
  readonly lowTier: boolean;
  readonly decodedRasterBytes: number;
  readonly compressedRasterBytes: number;
  readonly unsavedRasterBytes: number;
  readonly tipCacheBytes: number;
  readonly tipMaxDimension: number;
  readonly pendingQueueMaxBytes: number;
  readonly pendingQueueMaxOps: number;
  readonly workRectMaxBytes: number;
  readonly bucketSheetMaxBytes: number;
  readonly tileHistoryBytes: number;
}

export function rasterMemoryBudgets(deviceMemory: number | undefined = detectedDeviceMemory()): RasterMemoryBudgets {
  const lowTier = isLowTierMemory(deviceMemory);
  return {
    lowTier,
    decodedRasterBytes: lowTier ? LOW_TIER_DECODED_RASTER_BUDGET : STANDARD_DECODED_RASTER_BUDGET,
    compressedRasterBytes: lowTier ? LOW_TIER_COMPRESSED_RASTER_BUDGET : STANDARD_COMPRESSED_RASTER_BUDGET,
    unsavedRasterBytes: lowTier ? LOW_TIER_UNSAVED_RASTER_BUDGET : STANDARD_UNSAVED_RASTER_BUDGET,
    tipCacheBytes: lowTier ? LOW_TIER_TIP_CACHE_BUDGET : STANDARD_TIP_CACHE_BUDGET,
    tipMaxDimension: lowTier ? LOW_TIER_TIP_MAX_DIMENSION : STANDARD_TIP_MAX_DIMENSION,
    pendingQueueMaxBytes: lowTier ? LOW_TIER_PENDING_QUEUE_BYTES : 16 * 1024 * 1024,
    pendingQueueMaxOps: lowTier ? LOW_TIER_PENDING_QUEUE_MAX_OPS : 64,
    workRectMaxBytes: lowTier ? LOW_TIER_WORK_RECT_MAX_BYTES : Infinity,
    bucketSheetMaxBytes: lowTier ? LOW_TIER_BUCKET_SHEET_MAX_BYTES : Infinity,
    tileHistoryBytes: lowTier ? LOW_TIER_TILE_HISTORY_BYTES : STANDARD_TILE_HISTORY_BYTES,
  };
}

export function admitsWorkRect(
  width: number,
  height: number,
  deviceMemory: number | undefined = detectedDeviceMemory(),
): { readonly ok: boolean; readonly bytes: number; readonly limitBytes: number } {
  const bytes = Math.max(0, width) * Math.max(0, height) * 4;
  const limitBytes = rasterMemoryBudgets(deviceMemory).workRectMaxBytes;
  return { ok: bytes <= limitBytes, bytes, limitBytes };
}

export function admitsBucketSheet(
  width: number,
  height: number,
  deviceMemory: number | undefined = detectedDeviceMemory(),
): { readonly ok: boolean; readonly bytes: number; readonly limitBytes: number } {
  const bytes = Math.max(0, width) * Math.max(0, height) * 4;
  const limitBytes = rasterMemoryBudgets(deviceMemory).bucketSheetMaxBytes;
  return { ok: bytes <= limitBytes, bytes, limitBytes };
}
