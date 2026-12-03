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

export interface ResolvedExtraAssets {
  readonly texturePixels?: DabTipPixels;
  readonly maskingTipPixels?: DabTipPixels;
}

export interface RasterTipResolverOptions {
  readonly cache?: TipBitmapCache;
  readonly deviceMemory?: number;
  readonly decode?: TipBytesDecoder;
  readonly readAsset?: (hash: string) => Promise<StoredBrushAsset | undefined>;
  readonly readPluginAsset?: (hash: string) => Uint8Array | undefined;
  readonly loadPresets?: () => Promise<StoredRasterBrushPreset[]>;
  readonly onChange?: () => void;
}

function tipCacheKeyForTip(tip: RasterBrushPresetBodyV1['tip']): { hash: string; cacheKey: string; frameCount: number } | null {
  if (tip.kind === 'procedural') return null;
  const hash = tip.assetHash;
  const frameCount = tip.kind === 'pipe' ? tip.frameCount : 1;
  const cacheKey = tip.kind === 'pipe' ? `${hash}:pipe:${frameCount}` : `${hash}:bitmap`;
  return { hash, cacheKey, frameCount };
}

function textureCacheKey(preset: RasterBrushPresetBodyV1): { hash: string; cacheKey: string } | null {
  if (!preset.texture) return null;
  return { hash: preset.texture.assetHash, cacheKey: `${preset.texture.assetHash}:texture` };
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
    const info = tipCacheKeyForTip(preset.tip);
    if (!info) return undefined;
    const hit = this.cache.get(info.cacheKey);
    return hit ? { width: hit.width, height: hit.height, rgba: hit.rgba } : undefined;
  }

  /** Reads decoded texture and masking-tip pixels from the bounded cache without starting decode. */
  peekExtraAssets(preset: RasterBrushPresetBodyV1): ResolvedExtraAssets {
    const texInfo = textureCacheKey(preset);
    const texHit = texInfo ? this.cache.get(texInfo.cacheKey) : undefined;
    const maskInfo = preset.maskingBrush ? tipCacheKeyForTip(preset.maskingBrush.preset.tip) : null;
    const maskHit = maskInfo ? this.cache.get(maskInfo.cacheKey) : undefined;
    return {
      ...(texHit ? { texturePixels: { width: texHit.width, height: texHit.height, rgba: texHit.rgba } } : {}),
      ...(maskHit ? { maskingTipPixels: { width: maskHit.width, height: maskHit.height, rgba: maskHit.rgba } } : {}),
    };
  }

  /** Synchronous lookup for pointer-down / preview; kicks off async decode on miss for all compound assets. */
  resolve(preset: RasterBrushPresetBodyV1): ResolvedTipState {
    const info = tipCacheKeyForTip(preset.tip);
    const texInfo = textureCacheKey(preset);
    const maskInfo = preset.maskingBrush ? tipCacheKeyForTip(preset.maskingBrush.preset.tip) : null;

    if (info && this.#failed.has(info.cacheKey)) {
      return { status: 'missing', assetHash: info.hash };
    }
    if (texInfo && this.#failed.has(texInfo.cacheKey)) {
      return { status: 'missing', assetHash: texInfo.hash };
    }
    if (maskInfo && this.#failed.has(maskInfo.cacheKey)) {
      return { status: 'missing', assetHash: maskInfo.hash };
    }

    const hit = info ? this.cache.get(info.cacheKey) : undefined;
    const missingHash =
      (info && !hit ? info.hash : undefined)
      ?? (texInfo && !this.cache.get(texInfo.cacheKey) ? texInfo.hash : undefined)
      ?? (maskInfo && !this.cache.get(maskInfo.cacheKey) ? maskInfo.hash : undefined);

    if (missingHash) {
      void this.ensureReady(preset);
      return { status: 'loading', assetHash: missingHash };
    }
    if (!info) {
      return { status: 'procedural' };
    }
    return {
      status: 'ready',
      tipPixels: { width: hit!.width, height: hit!.height, rgba: hit!.rgba },
    };
  }

  async #ensureAssetCached(
    hash: string,
    cacheKey: string,
    frameCount: number,
    maxDimensionOverride?: number,
  ): Promise<{ ok: true; pixels: DabTipPixels } | { ok: false; reason: 'missing' | 'decode-failed' }> {
    const hit = this.cache.get(cacheKey);
    if (hit) {
      return {
        ok: true,
        pixels: { width: hit.width, height: hit.height, rgba: hit.rgba },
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
            const decoded = await this.cache.getOrDecode(cacheKey, asset.bytes, asset.mime, {
              frameCount,
              ...(maxDimensionOverride !== undefined ? { maxDimension: maxDimensionOverride } : {}),
            });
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
    return { ok: true, pixels };
  }

  /** Ensures primary tip, texture pattern, and masking brush tip are decoded into the bounded cache. */
  async ensureReady(
    preset: RasterBrushPresetBodyV1,
  ): Promise<
    | { ok: true; tipPixels?: DabTipPixels; texturePixels?: DabTipPixels; maskingTipPixels?: DabTipPixels }
    | { ok: false; reason: 'missing' | 'decode-failed' }
  > {
    const tipInfo = tipCacheKeyForTip(preset.tip);
    const texInfo = textureCacheKey(preset);
    const maskInfo = preset.maskingBrush ? tipCacheKeyForTip(preset.maskingBrush.preset.tip) : null;

    const [tipRes, texRes, maskRes] = await Promise.all([
      tipInfo ? this.#ensureAssetCached(tipInfo.hash, tipInfo.cacheKey, tipInfo.frameCount) : null,
      texInfo ? this.#ensureAssetCached(texInfo.hash, texInfo.cacheKey, 1, 1024) : null,
      maskInfo ? this.#ensureAssetCached(maskInfo.hash, maskInfo.cacheKey, maskInfo.frameCount) : null,
    ]);

    if (tipRes && !tipRes.ok) return tipRes;
    if (texRes && !texRes.ok) return texRes;
    if (maskRes && !maskRes.ok) return maskRes;

    return {
      ok: true,
      ...(tipRes ? { tipPixels: tipRes.pixels } : {}),
      ...(texRes ? { texturePixels: texRes.pixels } : {}),
      ...(maskRes ? { maskingTipPixels: maskRes.pixels } : {}),
    };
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
