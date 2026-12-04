import { DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y, StrokeInterpolator, type DabInputSample } from '../raster-brushes/interpolator';
import { parseHexColor, renderBlurDabsToRgba, renderDabsToRgba, type DabTipPixels } from '../raster-brushes/renderer';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import type { ResolvedExtraAssets } from '../raster-brushes/tip-resolver';

export type DabPreviewVariant = 'ink' | 'inverse';

export const DAB_PREVIEW_WIDTH = 220;
export const DAB_PREVIEW_HEIGHT = 34;

const VARIANT_COLORS: Record<DabPreviewVariant, string> = {
  ink: '#0b0c10',
  inverse: '#ffffff',
};

export class DabPreviewCache<V> {
  #limit: number;
  readonly #maxLimit: number;
  readonly #map = new Map<string, V>();
  readonly #touchedAt = new Map<string, number>();
  #tick = 0;

  constructor(limit = 256, maxAdaptiveLimit = limit) {
    this.#limit = Math.max(1, limit);
    this.#maxLimit = Math.max(this.#limit, maxAdaptiveLimit);
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: string): V | undefined {
    const hit = this.#map.get(key);
    if (hit === undefined) return undefined;
    this.#map.delete(key);
    this.#map.set(key, hit);
    this.#touchedAt.set(key, ++this.#tick);
    return hit;
  }

  set(key: string, value: V): void {
    const now = ++this.#tick;
    if (this.#map.has(key)) {
      this.#map.delete(key);
    } else if (this.#map.size >= this.#limit) {
      const oldest = this.#map.keys().next().value;
      const oldestTick = oldest !== undefined ? (this.#touchedAt.get(oldest) ?? 0) : 0;
      if (this.#limit < this.#maxLimit && now - oldestTick <= this.#limit * 2) {
        this.#limit = Math.min(this.#maxLimit, this.#limit * 2);
      } else if (oldest !== undefined) {
        this.#map.delete(oldest);
        this.#touchedAt.delete(oldest);
      }
    }
    this.#map.set(key, value);
    this.#touchedAt.set(key, now);
  }

  clear(): void {
    this.#map.clear();
    this.#touchedAt.clear();
    this.#tick = 0;
  }
}

const dataUrlCache = new DabPreviewCache<string>(256);

function previewScaleFactor(): number {
  return typeof window !== 'undefined' ? Math.max(2, Math.min(3, window.devicePixelRatio || 2)) : 2;
}

/**
 * Deterministic key covering all effective rendering inputs (dimensions, paint,
 * stroke, stabilizer, tip, dynamics, and decoded tip state) so preset updates
 * never reuse stale stroke previews.
 */
export function dabPreviewCacheKey(
  preset: RasterBrushPresetBodyV1,
  variant: DabPreviewVariant,
  tipPixels?: DabTipPixels,
  extraAssets?: ResolvedExtraAssets,
): string {
  const texKey = preset.texture
    ? (extraAssets?.texturePixels ? `tex:${extraAssets.texturePixels.width}x${extraAssets.texturePixels.height}` : 'tex:pending')
    : 'tex:none';
  const maskNeedsPixels = Boolean(preset.maskingBrush && preset.maskingBrush.preset.tip.kind !== 'procedural');
  const maskKey = maskNeedsPixels
    ? (extraAssets?.maskingTipPixels ? `mask:${extraAssets.maskingTipPixels.width}x${extraAssets.maskingTipPixels.height}` : 'mask:pending')
    : 'mask:none';
  return [
    dabPreviewResolvedKey(preset, variant),
    tipPixels ? `${tipPixels.width}x${tipPixels.height}` : 'pending',
    texKey,
    maskKey,
  ].join('|');
}

/** Cache key independent of transient `TipBitmapCache` residency. */
export function dabPreviewResolvedKey(
  preset: RasterBrushPresetBodyV1,
  variant: DabPreviewVariant,
): string {
  return JSON.stringify({
    variant,
    scale: previewScaleFactor(),
    id: preset.id,
    size: preset.size,
    paint: {
      op: preset.paint.op === 'erase' ? 'normal' : preset.paint.op,
      mode: preset.paint.mode,
      opacity: preset.paint.opacity,
      flow: preset.paint.flow,
      blendOp: preset.paint.blendOp ?? null,
      washAccumulation: preset.paint.washAccumulation ?? null,
      blurColor: preset.paint.blurColor ?? null,
    },
    stroke: preset.stroke,
    tip: preset.tip,
    sharpness: preset.sharpness ?? null,
    texture: preset.texture ?? null,
    maskingBrush: preset.maskingBrush ?? null,
    dynamics: preset.dynamics ?? null,
  });
}

function normalizedPreviewDiameter(defaultSize: number, height: number): number {
  const minPx = Math.max(4, height * 0.14);
  const maxPx = Math.max(minPx + 4, height * 0.44);
  const scaled = 5 + Math.sqrt(Math.max(1, defaultSize)) * 2.1;
  return Math.min(maxPx, Math.max(minPx, scaled));
}

function buildPreviewSamples(width: number, height: number, blur: boolean): DabInputSample[] {
  const samples: DabInputSample[] = [];
  const startX = width * (blur ? 0.37 : 0.08);
  const spanX = width * (blur ? 0.55 : 0.84);
  const midY = height * 0.5;
  const ampY = blur ? 0 : height * 0.22;
  const steps = 32;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    // Tapered pressure envelope: thin entry, fuller body, tapered tail
    const taper = Math.sin(t * Math.PI);
    const pressure = 0.2 + 0.8 * Math.pow(taper, 0.7);
    samples.push({
      x: startX + spanX * t,
      y: midY - Math.sin(t * Math.PI * 2) * ampY,
      pressure,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      timeStamp: i * 12,
      pointerType: 'pen',
    });
  }
  return samples;
}

/** Fit the actual scattered blur footprints inside a one-pixel thumbnail margin. */
function fitBlurPreview(dabs: Float32Array, width: number, height: number) {
  if (dabs.length === 0 || width <= 2 || height <= 2) return {};
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (let i = 0; i < dabs.length; i += DAB_STRIDE) {
    const radius = dabs[i + DAB_SIZE] * 0.5;
    const x = dabs[i + DAB_X], y = dabs[i + DAB_Y];
    left = Math.min(left, x - radius);
    top = Math.min(top, y - radius);
    right = Math.max(right, x + radius);
    bottom = Math.max(bottom, y + radius);
  }
  const scale = Math.min(1, (width - 2) / (right - left), (height - 2) / (bottom - top));
  const offset = (start: number, end: number, extent: number): number => {
    const centered = (1 / scale - 1) * extent * 0.5;
    return Math.max(1 / scale - start, Math.min(centered, (extent - 1) / scale - end));
  };
  return { scale, offsetX: offset(left, right, width), offsetY: offset(top, bottom, height) };
}

/**
 * Renders a representative stroke into an RGBA buffer using the
 * real `StrokeInterpolator` and `renderDabsToRgba` engine. Erase-op presets
 * are previewed in `normal` op so they remain visible in the picker.
 */
export function renderDabStrokePreviewRgba(
  preset: RasterBrushPresetBodyV1,
  width: number,
  height: number,
  color: string,
  tipPixels?: DabTipPixels,
  extraAssets?: { readonly texturePixels?: DabTipPixels; readonly maskingTipPixels?: DabTipPixels },
): Uint8ClampedArray {
  const previewPreset: RasterBrushPresetBodyV1 = preset.paint.op === 'erase'
    ? { ...preset, paint: { ...preset.paint, op: 'normal' } }
    : preset;

  const blur = previewPreset.paint.op === 'blur';
  const normalizedSize = normalizedPreviewDiameter(previewPreset.size.default, height);
  const sizeCurveScale = Math.max(1, ...(previewPreset.dynamics?.size?.bindings.map((binding) => binding.outputScale ?? 1) ?? []));
  const targetDiameter = normalizedSize * (blur ? 2 : 1);
  const interpolator = new StrokeInterpolator(previewPreset, {
    size: targetDiameter / sizeCurveScale,
    maxDabSize: sizeCurveScale > 1 ? targetDiameter : undefined,
    opacity: previewPreset.paint.opacity,
    flow: previewPreset.paint.flow,
    seed: 1337,
    pressureEnabled: true,
  });

  const samples = buildPreviewSamples(width, height, blur);
  for (const sample of samples) {
    interpolator.pushBatch([sample]);
    if (previewPreset.stroke.airbrush && sample.timeStamp !== undefined) {
      interpolator.tick(sample.timeStamp);
    }
  }
  interpolator.finish();

  const rgba = new Uint8ClampedArray(width * height * 4);
  if (blur) {
    // Leave a sharp edge on the left so the softened part is easy to see.
    const [r, g, b] = parseHexColor(color);
    for (let y = Math.floor(height * 0.39); y < Math.ceil(height * 0.61); y++) {
      for (let x = Math.floor(width * 0.08); x < Math.ceil(width * 0.92); x++) {
        const i = (y * width + x) * 4;
        rgba[i] = r;
        rgba[i + 1] = g;
        rgba[i + 2] = b;
        rgba[i + 3] = 255;
      }
    }
    const dabs = interpolator.dabs();
    renderBlurDabsToRgba(rgba, width, height, dabs, 0, interpolator.count, previewPreset, color,
      fitBlurPreview(dabs, width, height));
    return rgba;
  }
  if (interpolator.count > 0) {
    renderDabsToRgba(
      rgba,
      width,
      height,
      interpolator.dabs(),
      0,
      interpolator.count,
      previewPreset,
      color,
      tipPixels,
      undefined,
      {
        texturePixels: extraAssets?.texturePixels,
        maskingTipPixels: extraAssets?.maskingTipPixels,
        maskingDabs: interpolator.maskingDabs(),
        maskingCount: interpolator.maskingCount,
        strokeSeed: 1337,
      },
    );
  }
  return rgba;
}

/**
 * Renders and caches a PNG data URL of a dab preset's S-wave stroke preview.
 * Returns `null` when DOM canvas APIs are unavailable (e.g. SSR/non-browser tests).
 */
export function renderDabStrokePreviewDataUrl(
  preset: RasterBrushPresetBodyV1,
  variant: DabPreviewVariant,
  tipPixels?: DabTipPixels,
  extraAssets?: ResolvedExtraAssets,
): string | null {
  if (typeof document === 'undefined') return null;
  const key = dabPreviewCacheKey(preset, variant, tipPixels, extraAssets);
  const cached = dataUrlCache.get(key);
  if (cached) return cached;

  const scale = previewScaleFactor();
  const w = Math.round(DAB_PREVIEW_WIDTH * scale);
  const h = Math.round(DAB_PREVIEW_HEIGHT * scale);
  const rgba = renderDabStrokePreviewRgba(preset, w, h, VARIANT_COLORS[variant], tipPixels, extraAssets);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const img = new ImageData(new Uint8ClampedArray(rgba), w, h);
  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL('image/png');
  dataUrlCache.set(key, url);
  return url;
}

export interface DabPreviewQueueDeps {
  readonly peekCachedTipPixels: (preset: RasterBrushPresetBodyV1) => DabTipPixels | undefined;
  readonly peekCachedExtraAssets?: (preset: RasterBrushPresetBodyV1) => ResolvedExtraAssets;
  readonly ensureTipReady: (preset: RasterBrushPresetBodyV1) => Promise<boolean>;
  readonly renderWithTip?: (
    preset: RasterBrushPresetBodyV1,
    variant: DabPreviewVariant,
    tipPixels?: DabTipPixels,
    extraAssets?: ResolvedExtraAssets,
  ) => string | null;
}

function hasRequiredPreviewAssets(
  preset: RasterBrushPresetBodyV1,
  tip: DabTipPixels | undefined,
  extra: ResolvedExtraAssets | undefined,
): boolean {
  if (preset.tip.kind !== 'procedural' && !tip) return false;
  if (preset.texture && !extra?.texturePixels) return false;
  if (preset.maskingBrush && preset.maskingBrush.preset.tip.kind !== 'procedural' && !extra?.maskingTipPixels) {
    return false;
  }
  return true;
}

interface QueuedPreviewJob {
  readonly key: string;
  readonly preset: RasterBrushPresetBodyV1;
  readonly variant: DabPreviewVariant;
  readonly deps: DabPreviewQueueDeps;
}

/**
 * Bounded-concurrency thumbnail renderer & eviction-proof PNG cache.
 * Rendered thumbnails survive `TipBitmapCache` LRU eviction so picker cards
 * never re-decode the same tip repeatedly across render passes.
 */
export class DabPreviewQueue {
  readonly cache = new DabPreviewCache<string>(256, 4096);
  readonly #maxConcurrent: number;
  readonly #queue: QueuedPreviewJob[] = [];
  readonly #queuedKeys = new Set<string>();
  readonly #inFlightKeys = new Set<string>();
  readonly #failedKeys = new Set<string>();
  readonly #waiters: Array<() => void> = [];
  #activeWorkers = 0;

  constructor(maxConcurrent = 2) {
    this.#maxConcurrent = Math.max(1, maxConcurrent);
  }

  getOrEnqueue(
    preset: RasterBrushPresetBodyV1,
    variant: DabPreviewVariant,
    deps: DabPreviewQueueDeps,
  ): { readonly dataUrl: string | null; readonly resolved: boolean } {
    const resolvedKey = dabPreviewResolvedKey(preset, variant);
    const cached = this.cache.get(resolvedKey);
    if (cached !== undefined) {
      return { dataUrl: cached, resolved: true };
    }

    const render = deps.renderWithTip ?? renderDabStrokePreviewDataUrl;
    const cachedTip = preset.tip.kind === 'procedural' ? undefined : deps.peekCachedTipPixels(preset);
    const cachedExtra = (preset.texture || preset.maskingBrush)
      ? deps.peekCachedExtraAssets?.(preset)
      : undefined;

    if (hasRequiredPreviewAssets(preset, cachedTip, cachedExtra)) {
      const url = render(preset, variant, cachedTip, cachedExtra);
      if (url !== null) {
        this.cache.set(resolvedKey, url);
        return { dataUrl: url, resolved: true };
      }
      return { dataUrl: null, resolved: false };
    }

    if (!this.#failedKeys.has(resolvedKey) && !this.#inFlightKeys.has(resolvedKey) && !this.#queuedKeys.has(resolvedKey)) {
      this.#queuedKeys.add(resolvedKey);
      this.#queue.push({ key: resolvedKey, preset, variant, deps });
      this.#pump();
    }
    return { dataUrl: null, resolved: false };
  }

  async drainForTest(): Promise<void> {
    if (this.#activeWorkers === 0 && this.#queue.length === 0) return;
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  #pump(): void {
    while (this.#activeWorkers < this.#maxConcurrent && this.#queue.length > 0) {
      const job = this.#queue.shift()!;
      this.#queuedKeys.delete(job.key);
      this.#inFlightKeys.add(job.key);
      this.#activeWorkers += 1;
      void this.#runJob(job);
    }
    if (this.#activeWorkers === 0 && this.#queue.length === 0) {
      while (this.#waiters.length > 0) {
        this.#waiters.shift()!();
      }
    }
  }

  async #runJob(job: QueuedPreviewJob): Promise<void> {
    try {
      const ready = await job.deps.ensureTipReady(job.preset);
      if (!ready) {
        this.#failedKeys.add(job.key);
        return;
      }
      const tip = job.preset.tip.kind === 'procedural' ? undefined : job.deps.peekCachedTipPixels(job.preset);
      const extra = (job.preset.texture || job.preset.maskingBrush)
        ? job.deps.peekCachedExtraAssets?.(job.preset)
        : undefined;
      if (hasRequiredPreviewAssets(job.preset, tip, extra) && this.cache.get(job.key) === undefined) {
        const render = job.deps.renderWithTip ?? renderDabStrokePreviewDataUrl;
        const url = render(job.preset, job.variant, tip, extra);
        if (url !== null) {
          this.cache.set(job.key, url);
        }
      }
    } finally {
      this.#inFlightKeys.delete(job.key);
      this.#activeWorkers -= 1;
      this.#pump();
    }
  }
}

export const dabPreviewQueue = new DabPreviewQueue(2);
