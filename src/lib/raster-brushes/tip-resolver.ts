import type { DabTipPixels } from './renderer';
import type { RasterBrushRegistry } from './registry';
import type { RasterBrushPresetBodyV1, StoredRasterBrushPreset } from './schema';
import { hashBrushAssetBytes, loadBrushPresets, readBrushAsset, type StoredBrushAsset } from './store';
import { TipBitmapCache, type TipBytesDecoder } from './tip-cache';

export type ResolvedTipState =
  | { readonly status: 'procedural' }
  | { readonly status: 'ready'; readonly tipPixels: DabTipPixels }
  | { readonly status: 'loading'; readonly assetHash: string }
  | { readonly status: 'missing'; readonly assetHash: string };

export interface RasterTipResolverOptions {
  readonly cache?: TipBitmapCache;
  readonly deviceMemory?: number;
  readonly decode?: TipBytesDecoder;
  readonly readAsset?: (hash: string) => Promise<StoredBrushAsset | undefined>;
  readonly readPluginAsset?: (hash: string) => Uint8Array | undefined;
  readonly loadPresets?: () => Promise<StoredRasterBrushPreset[]>;
  readonly onChange?: () => void;
}

function tipCacheKey(preset: RasterBrushPresetBodyV1): { hash: string; cacheKey: string; frameCount: number } | null {
  if (preset.tip.kind === 'procedural') return null;
  const hash = preset.tip.assetHash;
  const frameCount = preset.tip.kind === 'pipe' ? preset.tip.frameCount : 1;
  const cacheKey = preset.tip.kind === 'pipe' ? `${hash}:pipe:${frameCount}` : `${hash}:bitmap`;
  return { hash, cacheKey, frameCount };
}

/**
 * Connects IndexedDB `toonop-brushes` storage and the bounded `TipBitmapCache`
 * to the studio registry, live stroke preview, and commit pipeline.
 */
export class RasterTipResolver {
  readonly cache: TipBitmapCache;
  readonly #readAsset: (hash: string) => Promise<StoredBrushAsset | undefined>;
  readonly #readPluginAsset?: (hash: string) => Uint8Array | undefined;
  readonly #loadPresets: () => Promise<StoredRasterBrushPreset[]>;
  readonly #onChange?: () => void;
  readonly #inFlight = new Map<string, Promise<DabTipPixels | null>>();
  readonly #failed = new Set<string>();
  #hydrated = false;

  constructor(options: RasterTipResolverOptions = {}) {
    this.cache = options.cache ?? new TipBitmapCache({
      deviceMemory: options.deviceMemory,
      decode: options.decode,
    });
    this.#readAsset = options.readAsset ?? readBrushAsset;
    this.#readPluginAsset = options.readPluginAsset;
    this.#loadPresets = options.loadPresets ?? loadBrushPresets;
    this.#onChange = options.onChange;
  }

  get hydrated(): boolean {
    return this.#hydrated;
  }

  /** Loads persisted presets from IndexedDB and registers them into `registry`. */
  async hydrateRegistry(registry: RasterBrushRegistry): Promise<number> {
    let presets: StoredRasterBrushPreset[];
    try {
      presets = await this.#loadPresets();
    } catch {
      this.#hydrated = true;
      this.#onChange?.();
      return 0;
    }
    const liveStoredIds = new Set<string>();
    let registered = 0;
    for (const stored of presets) {
      // Never allow a persisted user/pack preset to shadow a built-in brush ID (F1)
      const existing = registry.get(stored.preset.id);
      if (existing?.builtin && stored.source !== 'builtin') continue;
      const res = registry.registerDab(stored.preset, {
        source: stored.source,
        packId: stored.packId,
        originId: stored.originId,
        tags: stored.tags,
        pluginId: stored.pluginId,
        revision: stored.revision,
        recordToken: stored.recordToken,
      });
      if (res.ok) {
        liveStoredIds.add(stored.preset.id);
        registered++;
      }
    }
    // Cross-tab reconciliation (F5): drop persisted-source entries removed in another tab.
    for (const entry of registry.list({ hostOp: 'dab' })) {
      if (entry.builtin || entry.source === 'plugin') continue;
      if (!liveStoredIds.has(entry.id)) {
        registry.unregister(entry.id);
      }
    }
    this.#hydrated = true;
    this.#onChange?.();
    return registered;
  }

  /** Reads decoded tip pixels from the bounded cache without starting a decode on miss. */
  peekCached(preset: RasterBrushPresetBodyV1): DabTipPixels | undefined {
    const info = tipCacheKey(preset);
    if (!info) return undefined;
    const hit = this.cache.get(info.cacheKey);
    return hit ? { width: hit.width, height: hit.height, rgba: hit.rgba } : undefined;
  }

  /** Synchronous lookup for pointer-down / preview; kicks off async decode on miss. */
  resolve(preset: RasterBrushPresetBodyV1): ResolvedTipState {
    const info = tipCacheKey(preset);
    if (!info) {
      return { status: 'procedural' };
    }
    const hit = this.cache.get(info.cacheKey);
    if (hit) {
      return {
        status: 'ready',
        tipPixels: { width: hit.width, height: hit.height, rgba: hit.rgba },
      };
    }
    if (this.#failed.has(info.cacheKey)) {
      return { status: 'missing', assetHash: info.hash };
    }
    void this.ensureReady(preset);
    return { status: 'loading', assetHash: info.hash };
  }

  /** Ensures a bitmap/pipe tip asset is decoded into the bounded cache (preserving pipe frame boundaries). */
  async ensureReady(
    preset: RasterBrushPresetBodyV1,
  ): Promise<{ ok: true; tipPixels?: DabTipPixels } | { ok: false; reason: 'missing' | 'decode-failed' }> {
    const info = tipCacheKey(preset);
    if (!info) {
      return { ok: true };
    }
    const { hash, cacheKey, frameCount } = info;
    const hit = this.cache.get(cacheKey);
    if (hit) {
      return {
        ok: true,
        tipPixels: { width: hit.width, height: hit.height, rgba: hit.rgba },
      };
    }

    let pending = this.#inFlight.get(cacheKey);
    let reason: 'missing' | 'decode-failed' = 'missing';
    if (!pending) {
      pending = (async () => {
        try {
          let asset = await this.#readAsset(hash);
          if ((!asset || asset.bytes.byteLength === 0) && this.#readPluginAsset) {
            const pluginBytes = this.#readPluginAsset(hash);
            if (pluginBytes && pluginBytes.byteLength > 0) {
              const actual = await hashBrushAssetBytes(pluginBytes);
              if (actual === hash) {
                asset = { id: hash, mime: 'image/webp', bytes: pluginBytes };
              }
            }
          }
          if (!asset || asset.bytes.byteLength === 0) {
            reason = 'missing';
            this.#failed.add(cacheKey);
            return null;
          }
          try {
            const decoded = await this.cache.getOrDecode(cacheKey, asset.bytes, asset.mime, { frameCount });
            this.#failed.delete(cacheKey);
            return { width: decoded.width, height: decoded.height, rgba: decoded.rgba };
          } catch {
            reason = 'decode-failed';
            this.#failed.add(cacheKey);
            return null;
          }
        } catch {
          reason = 'missing';
          this.#failed.add(cacheKey);
          return null;
        } finally {
          this.#inFlight.delete(cacheKey);
          this.#onChange?.();
        }
      })();
      this.#inFlight.set(cacheKey, pending);
    }

    const pixels = await pending;
    if (!pixels) {
      return { ok: false, reason };
    }
    return { ok: true, tipPixels: pixels };
  }

  clearFailure(hash?: string): void {
    if (hash) {
      this.#failed.delete(hash);
    } else {
      this.#failed.clear();
    }
  }

  dispose(): void {
    this.cache.clear();
    this.#failed.clear();
    this.#inFlight.clear();
  }
}
