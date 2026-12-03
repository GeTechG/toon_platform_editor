import { rasterMemoryBudgets } from './memory-tier';

export interface RawDecodedTip {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

export interface DecodedTipImage extends RawDecodedTip {
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly frameCount: number;
  readonly bytes: number;
  readonly downsampled: boolean;
}

export interface TipDecodeOptions {
  /** Number of horizontal frames in a 1D pipe strip (defaults to 1 for plain bitmap tips). */
  readonly frameCount?: number;
  /** Optional override for cache maxDimension (e.g., 1024 for tileable textures). */
  readonly maxDimension?: number;
}

export type TipBytesDecoder = (bytes: Uint8Array, mime?: string) => Promise<RawDecodedTip>;

export interface TipBitmapCacheOptions {
  readonly maxBytes?: number;
  readonly maxDimension?: number;
  readonly deviceMemory?: number;
  readonly decode?: TipBytesDecoder;
}

export function tipCacheBudget(deviceMemory?: number): number {
  return rasterMemoryBudgets(deviceMemory).tipCacheBytes;
}

export function tipMaxCacheDimension(deviceMemory?: number): number {
  return rasterMemoryBudgets(deviceMemory).tipMaxDimension;
}

/**
 * Pure bilinear/box downsampler for cache-only tip resizing so stored raw
 * assets in IndexedDB are never mutated.
 */
export function downsampleRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const y0 = Math.floor(y * scaleY);
    const y1 = Math.min(srcH, Math.max(y0 + 1, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x++) {
      const x0 = Math.floor(x * scaleX);
      const x1 = Math.min(srcW, Math.max(x0 + 1, Math.ceil((x + 1) * scaleX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * srcW + sx) * 4;
          r += src[i];
          g += src[i + 1];
          b += src[i + 2];
          a += src[i + 3];
          count++;
        }
      }
      const o = (y * dstW + x) * 4;
      dst[o] = Math.round(r / count);
      dst[o + 1] = Math.round(g / count);
      dst[o + 2] = Math.round(b / count);
      dst[o + 3] = Math.round(a / count);
    }
  }
  return dst;
}

/**
 * Downsamples a horizontal 1D pipe strip by slicing and downsampling EACH frame
 * independently so neighboring frames can NEVER bleed pixels across boundaries
 * and the output width stays an exact integer multiple of `frameCount`.
 */
export function downsamplePipeRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  frameCount: number,
  dstFrameW: number,
  dstFrameH: number,
): Uint8ClampedArray {
  if (frameCount < 1 || srcW < frameCount || srcW % frameCount !== 0) {
    throw new Error(`Invalid pipe strip dimensions ${srcW}x${srcH} for ${frameCount} frames`);
  }
  const srcFrameW = srcW / frameCount;
  const dstW = dstFrameW * frameCount;
  const dst = new Uint8ClampedArray(dstW * dstFrameH * 4);
  const frameBuf = new Uint8ClampedArray(srcFrameW * srcH * 4);

  for (let f = 0; f < frameCount; f++) {
    const srcX0 = f * srcFrameW;
    for (let y = 0; y < srcH; y++) {
      const rowSrc = (y * srcW + srcX0) * 4;
      const rowDst = y * srcFrameW * 4;
      frameBuf.set(src.subarray(rowSrc, rowSrc + srcFrameW * 4), rowDst);
    }
    const resized = dstFrameW === srcFrameW && dstFrameH === srcH
      ? frameBuf
      : downsampleRgba(frameBuf, srcFrameW, srcH, dstFrameW, dstFrameH);
    const dstX0 = f * dstFrameW;
    for (let y = 0; y < dstFrameH; y++) {
      const rowSrc = y * dstFrameW * 4;
      const rowDst = (y * dstW + dstX0) * 4;
      dst.set(resized.subarray(rowSrc, rowSrc + dstFrameW * 4), rowDst);
    }
  }
  return dst;
}

async function defaultBrowserDecode(bytes: Uint8Array, mime = 'image/png'): Promise<RawDecodedTip> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mime });
  const bitmap = await createImageBitmap(blob);
  try {
    const { width, height } = bitmap;
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null;
      if (!ctx) throw new Error('2D context unavailable for tip decoding');
      ctx.drawImage(bitmap, 0, 0);
      const data = ctx.getImageData(0, 0, width, height);
      return { width, height, rgba: new Uint8ClampedArray(data.data) };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    bitmap.close();
  }
}

/**
 * RGBA-byte-budgeted LRU cache of decoded brush tips with cache-only
 * downsampling. Stored bytes in IndexedDB are never altered.
 */
export class TipBitmapCache {
  readonly maxBytes: number;
  readonly maxDimension: number;
  readonly #decode: TipBytesDecoder;
  readonly #entries = new Map<string, DecodedTipImage>();
  #bytes = 0;

  constructor(options: TipBitmapCacheOptions = {}) {
    const budgets = rasterMemoryBudgets(options.deviceMemory);
    this.maxBytes = options.maxBytes ?? budgets.tipCacheBytes;
    this.maxDimension = options.maxDimension ?? budgets.tipMaxDimension;
    this.#decode = options.decode ?? defaultBrowserDecode;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  get(key: string): DecodedTipImage | undefined {
    const hit = this.#entries.get(key);
    if (!hit) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, hit);
    return hit;
  }

  put(key: string, raw: RawDecodedTip, options: TipDecodeOptions = {}): DecodedTipImage {
    const frameCount = options.frameCount ?? 1;
    const effectiveMaxDim = options.maxDimension ?? this.maxDimension;
    let { width, height, rgba } = raw;
    const naturalWidth = width;
    const naturalHeight = height;
    let downsampled = false;

    if (frameCount > 1) {
      if (width < frameCount || width % frameCount !== 0 || height < 1) {
        throw new Error(`Invalid pipe strip dimensions ${width}x${height} for ${frameCount} frames`);
      }
      const srcFrameW = width / frameCount;
      let dstFrameW = srcFrameW;
      let dstFrameH = height;

      // Cap strip total width/height under effectiveMaxDim while keeping exact integer per-frame width
      const maxFrameWByStrip = Math.max(1, Math.floor(effectiveMaxDim / frameCount));
      const scaleDim = Math.min(
        1,
        maxFrameWByStrip / dstFrameW,
        effectiveMaxDim / dstFrameH,
      );
      if (scaleDim < 1) {
        dstFrameW = Math.max(1, Math.floor(dstFrameW * scaleDim));
        dstFrameH = Math.max(1, Math.round(dstFrameH * scaleDim));
      }

      // Enforce total cache byte budget while preserving exact integer per-frame width
      if (dstFrameW * frameCount * dstFrameH * 4 > this.maxBytes && this.maxBytes >= frameCount * 4) {
        const scaleBytes = Math.sqrt(this.maxBytes / (dstFrameW * frameCount * dstFrameH * 4));
        dstFrameW = Math.max(1, Math.floor(dstFrameW * scaleBytes));
        dstFrameH = Math.max(1, Math.floor(dstFrameH * scaleBytes));
      }

      if (dstFrameW !== srcFrameW || dstFrameH !== height) {
        rgba = downsamplePipeRgba(rgba, width, height, frameCount, dstFrameW, dstFrameH);
        width = dstFrameW * frameCount;
        height = dstFrameH;
        downsampled = true;
      }
    } else {
      const maxSide = Math.max(width, height);
      if (maxSide > effectiveMaxDim) {
        const scale = effectiveMaxDim / maxSide;
        const dstW = Math.max(1, Math.round(width * scale));
        const dstH = Math.max(1, Math.round(height * scale));
        rgba = downsampleRgba(rgba, width, height, dstW, dstH);
        width = dstW;
        height = dstH;
        downsampled = true;
      }

      // If a single tip still exceeds the entire cache byte budget, downsample further for cache fit.
      if (width * height * 4 > this.maxBytes && this.maxBytes >= 4) {
        const scale = Math.sqrt(this.maxBytes / (width * height * 4));
        const dstW = Math.max(1, Math.floor(width * scale));
        const dstH = Math.max(1, Math.floor(height * scale));
        rgba = downsampleRgba(rgba, width, height, dstW, dstH);
        width = dstW;
        height = dstH;
        downsampled = true;
      }
    }

    const bytes = width * height * 4;
    const entry: DecodedTipImage = {
      width,
      height,
      naturalWidth,
      naturalHeight,
      frameCount,
      rgba,
      bytes,
      downsampled,
    };

    const existing = this.#entries.get(key);
    if (existing) {
      this.#entries.delete(key);
      this.#bytes -= existing.bytes;
    }

    if (bytes <= this.maxBytes) {
      while (this.#bytes + bytes > this.maxBytes && this.#entries.size > 0) {
        const oldestKey = this.#entries.keys().next().value!;
        const oldest = this.#entries.get(oldestKey)!;
        this.#entries.delete(oldestKey);
        this.#bytes -= oldest.bytes;
      }
      this.#entries.set(key, entry);
      this.#bytes += bytes;
    }

    return entry;
  }

  async getOrDecode(key: string, bytes: Uint8Array, mime?: string, options?: TipDecodeOptions): Promise<DecodedTipImage> {
    const hit = this.get(key);
    if (hit) return hit;
    const decoded = await this.#decode(bytes, mime);
    return this.put(key, decoded, options);
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}
