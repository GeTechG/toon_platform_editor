import type { Rect } from '../render/raster-paint';
import {
  DAB_ANGLE,
  DAB_FLOW,
  DAB_HARDNESS,
  DAB_OPACITY,
  DAB_PIPE_FRAME,
  DAB_SIZE,
  DAB_STRIDE,
  DAB_X,
  DAB_Y,
} from './interpolator';
import type { ProceduralTipShape, RasterBrushPresetBodyV1 } from './schema';

export interface DabTipPixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

export interface DabCanvasTarget {
  globalAlpha: number;
  globalCompositeOperation: GlobalCompositeOperation;
  imageSmoothingEnabled?: boolean;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;
  drawImage(
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

export interface Canvas2DDabRenderOptions {
  /** Decoded pixel data for `bitmap` or `pipe` tips (optional for `procedural`). */
  readonly tipPixels?: DabTipPixels;
  /** Optional custom stamp resolver (used in tests or external caches). */
  readonly resolveStamp?: (pipeFrame: number) => CanvasImageSource | null;
  /**
   * When true, always draws with `source-over` using `dabFlow` (for `wash`
   * scratch) or `dabFlow * dabOpacity` (for `build-up` positive erase mask).
   */
  readonly maskMode?: 'none' | 'wash-scratch' | 'erase-mask';
  /** Offset subtracted from dab logical coords (e.g. `-workRect.x`, `-workRect.y`). */
  readonly offsetX?: number;
  readonly offsetY?: number;
  /** Uniform logical-to-canvas scale factor (defaults to 1). */
  readonly scale?: number;
}

export function parseHexColor(color: string): readonly [number, number, number] {
  const s = color.trim();
  if (s.startsWith('#')) {
    if (s.length === 4) {
      const r = parseInt(s[1] + s[1], 16);
      const g = parseInt(s[2] + s[2], 16);
      const b = parseInt(s[3] + s[3], 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
    } else if (s.length >= 7) {
      const r = parseInt(s.slice(1, 3), 16);
      const g = parseInt(s.slice(3, 5), 16);
      const b = parseInt(s.slice(5, 7), 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b];
    }
  }
  return [0, 0, 0];
}

export function sampleProceduralAlpha(
  nx: number,
  ny: number,
  shape: ProceduralTipShape,
  hardness: number,
): number {
  const d = shape === 'square'
    ? Math.max(Math.abs(nx), Math.abs(ny))
    : Math.hypot(nx, ny);
  if (d >= 1) return 0;
  if (hardness >= 0.999 || d <= hardness) return 1;
  const t = (d - hardness) / (1 - hardness);
  return 1 - t * t * (3 - 2 * t);
}

/** Tip geometry parameters needed for exact transformed dab footprint bounds. */
export type DabTipBoundsSpec = Pick<RasterBrushPresetBodyV1['tip'], 'anchor'> & {
  readonly aspect?: number;
};

export interface DabRangeBoundsOptions {
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly scale?: number;
  readonly margin?: number;
}

/**
 * Computes the exact axis-aligned bounding box of a single rotated, anchored
 * dab stamp in target coordinates, expanded by `margin` pixels.
 */
export function dabFootprintBounds(
  cx: number,
  cy: number,
  size: number,
  angle: number,
  aspect: number,
  anchorX: number,
  anchorY: number,
  scale = 1,
  margin = 2,
): { left: number; top: number; right: number; bottom: number } {
  const w = size * scale;
  const h = Math.max(0.5 * scale, w * aspect);
  const lx0 = -w * anchorX;
  const lx1 = w * (1 - anchorX);
  const ly0 = -h * anchorY;
  const ly1 = h * (1 - anchorY);
  if (angle === 0) {
    return {
      left: cx + lx0 - margin,
      top: cy + ly0 - margin,
      right: cx + lx1 + margin,
      bottom: cy + ly1 + margin,
    };
  }
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const x00 = lx0 * cos - ly0 * sin;
  const y00 = lx0 * sin + ly0 * cos;
  const x10 = lx1 * cos - ly0 * sin;
  const y10 = lx1 * sin + ly0 * cos;
  const x01 = lx0 * cos - ly1 * sin;
  const y01 = lx0 * sin + ly1 * cos;
  const x11 = lx1 * cos - ly1 * sin;
  const y11 = lx1 * sin + ly1 * cos;
  return {
    left: cx + Math.min(x00, x10, x01, x11) - margin,
    top: cy + Math.min(y00, y10, y01, y11) - margin,
    right: cx + Math.max(x00, x10, x01, x11) + margin,
    bottom: cy + Math.max(y00, y10, y01, y11) + margin,
  };
}

/**
 * Computes the unclamped bounding box covering dabs in `[fromIndex, toIndex)`
 * using exact transformed stamp corners (anchor, aspect, rotation).
 */
export function dabRangeBounds(
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  tip?: DabTipBoundsSpec,
  options: DabRangeBoundsOptions = {},
): Rect | null {
  if (toIndex <= fromIndex) return null;
  const offsetX = options.offsetX ?? 0;
  const offsetY = options.offsetY ?? 0;
  const scale = options.scale ?? 1;
  const margin = options.margin ?? 2;
  const aspect = tip?.aspect ?? 1;
  const anchorX = tip ? tip.anchor[0] : 0.5;
  const anchorY = tip ? tip.anchor[1] : 0.5;

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (let i = fromIndex; i < toIndex; i++) {
    const o = i * DAB_STRIDE;
    const size = dabs[o + DAB_SIZE];
    if (size <= 0) continue;
    const cx = (dabs[o + DAB_X] + offsetX) * scale;
    const cy = (dabs[o + DAB_Y] + offsetY) * scale;
    const angle = dabs[o + DAB_ANGLE];
    const b = dabFootprintBounds(cx, cy, size, angle, aspect, anchorX, anchorY, scale, margin);
    if (b.left < left) left = b.left;
    if (b.top < top) top = b.top;
    if (b.right > right) right = b.right;
    if (b.bottom > bottom) bottom = b.bottom;
  }
  if (!Number.isFinite(left) || right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Computes the clamped logical-pixel bounding box covering all dabs in
 * `[0, count)` for raster commit `workRect` allocation.
 */
export function dabStreamBounds(
  dabs: Float32Array,
  count: number,
  sheet: Pick<Rect, 'width' | 'height'>,
  tip?: DabTipBoundsSpec,
): Rect | null {
  const raw = dabRangeBounds(dabs, 0, count, tip);
  if (!raw) return null;
  const x = Math.min(sheet.width, Math.max(0, Math.floor(raw.x)));
  const y = Math.min(sheet.height, Math.max(0, Math.floor(raw.y)));
  const w = Math.max(0, Math.min(sheet.width, Math.ceil(raw.x + raw.width)) - x);
  const h = Math.max(0, Math.min(sheet.height, Math.ceil(raw.y + raw.height)) - y);
  if (w === 0 || h === 0) return null;
  return { x, y, width: w, height: h };
}

function sampleTipPixel(
  tip: DabTipPixels,
  u: number,
  v: number,
  frameIndex: number,
  frameCount: number,
  antiAlias: boolean,
): readonly [number, number, number, number] {
  const frameW = Math.max(1, Math.floor(tip.width / Math.max(1, frameCount)));
  const frameH = tip.height;
  const frameOffsetX = Math.min(frameCount - 1, Math.max(0, frameIndex)) * frameW;

  const fx = u * frameW - 0.5;
  const fy = v * frameH - 0.5;

  if (!antiAlias) {
    const ix = Math.min(frameW - 1, Math.max(0, Math.round(fx)));
    const iy = Math.min(frameH - 1, Math.max(0, Math.round(fy)));
    const idx = (iy * tip.width + (frameOffsetX + ix)) * 4;
    return [tip.rgba[idx], tip.rgba[idx + 1], tip.rgba[idx + 2], tip.rgba[idx + 3] / 255];
  }

  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const clampX = (x: number) => Math.min(frameW - 1, Math.max(0, x));
  const clampY = (y: number) => Math.min(frameH - 1, Math.max(0, y));

  const read = (x: number, y: number): number => (clampY(y) * tip.width + (frameOffsetX + clampX(x))) * 4;
  const i00 = read(x0, y0);
  const i10 = read(x0 + 1, y0);
  const i01 = read(x0, y0 + 1);
  const i11 = read(x0 + 1, y0 + 1);

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  const r = tip.rgba[i00] * w00 + tip.rgba[i10] * w10 + tip.rgba[i01] * w01 + tip.rgba[i11] * w11;
  const g = tip.rgba[i00 + 1] * w00 + tip.rgba[i10 + 1] * w10 + tip.rgba[i01 + 1] * w01 + tip.rgba[i11 + 1] * w11;
  const b = tip.rgba[i00 + 2] * w00 + tip.rgba[i10 + 2] * w10 + tip.rgba[i01 + 2] * w01 + tip.rgba[i11 + 2] * w11;
  const a = (tip.rgba[i00 + 3] * w00 + tip.rgba[i10 + 3] * w10 + tip.rgba[i01 + 3] * w01 + tip.rgba[i11 + 3] * w11) / 255;
  return [r, g, b, a];
}

function compositeSourceOver(
  dst: Uint8ClampedArray,
  idx: number,
  srcR: number,
  srcG: number,
  srcB: number,
  srcA: number,
): void {
  if (srcA <= 0) return;
  const dstA = dst[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) {
    dst[idx] = 0;
    dst[idx + 1] = 0;
    dst[idx + 2] = 0;
    dst[idx + 3] = 0;
    return;
  }
  const invDst = dstA * (1 - srcA);
  const pr = srcR * srcA + (dst[idx] / 255) * invDst;
  const pg = srcG * srcA + (dst[idx + 1] / 255) * invDst;
  const pb = srcB * srcA + (dst[idx + 2] / 255) * invDst;
  dst[idx] = Math.round((pr / outA) * 255);
  dst[idx + 1] = Math.round((pg / outA) * 255);
  dst[idx + 2] = Math.round((pb / outA) * 255);
  dst[idx + 3] = Math.round(outA * 255);
}

function compositeDestinationOut(
  dst: Uint8ClampedArray,
  idx: number,
  cutA: number,
): void {
  if (cutA <= 0) return;
  const dstA = dst[idx + 3] / 255;
  const outA = dstA * (1 - cutA);
  if (outA <= 1e-4) {
    dst[idx] = 0;
    dst[idx + 1] = 0;
    dst[idx + 2] = 0;
    dst[idx + 3] = 0;
  } else {
    dst[idx + 3] = Math.round(outA * 255);
  }
}

function stampDabsIntoRgba(
  dst: Uint8ClampedArray,
  width: number,
  height: number,
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  fgRgb: readonly [number, number, number],
  tipPixels: DabTipPixels | undefined,
  mode: 'build-up' | 'wash-accumulate',
  erase: boolean,
): void {
  const fgR = fgRgb[0] / 255;
  const fgG = fgRgb[1] / 255;
  const fgB = fgRgb[2] / 255;
  const tip = preset.tip;
  const aspect = tip.kind === 'pipe' ? (tip.aspect ?? 1) : tip.aspect;
  const [anchorX, anchorY] = tip.anchor;
  const isRgbaColorMode = (tip.kind === 'bitmap' || tip.kind === 'pipe') && tip.colorMode === 'rgba';
  const frameCount = tip.kind === 'pipe' ? tip.frameCount : 1;

  for (let i = fromIndex; i < toIndex; i++) {
    const o = i * DAB_STRIDE;
    const cx = dabs[o + DAB_X];
    const cy = dabs[o + DAB_Y];
    const size = dabs[o + DAB_SIZE];
    const dabOpacity = dabs[o + DAB_OPACITY];
    const dabFlow = dabs[o + DAB_FLOW];
    const angle = dabs[o + DAB_ANGLE];
    const pipeFrame = Math.round(dabs[o + DAB_PIPE_FRAME]);
    const hardness = dabs[o + DAB_HARDNESS];

    // Exact build-up vs wash-accumulate equations:
    // - build-up uses `dabFlow * dabOpacity`
    // - wash accumulates in stroke buffer using `dabFlow` only (constant `paint.opacity` applied once later)
    const alphaScale = mode === 'wash-accumulate' ? dabFlow : dabFlow * dabOpacity;
    if (alphaScale <= 0 || size <= 0) continue;

    const halfW = size * 0.5;
    const halfH = Math.max(0.5, size * aspect) * 0.5;
    const cos = Math.cos(-angle);
    const sin = Math.sin(-angle);
    const footprint = dabFootprintBounds(cx, cy, size, angle, aspect, anchorX, anchorY, 1, 1);

    const minX = Math.max(0, Math.floor(footprint.left));
    const maxX = Math.min(width - 1, Math.ceil(footprint.right));
    const minY = Math.max(0, Math.floor(footprint.top));
    const maxY = Math.min(height - 1, Math.ceil(footprint.bottom));

    for (let py = minY; py <= maxY; py++) {
      const dy = py + 0.5 - cy;
      for (let px = minX; px <= maxX; px++) {
        const dx = px + 0.5 - cx;
        const rx = dx * cos - dy * sin;
        const ry = dx * sin + dy * cos;

        const u = rx / (halfW * 2) + anchorX;
        const v = ry / (halfH * 2) + anchorY;
        if (u < 0 || u > 1 || v < 0 || v > 1) continue;

        let sr = fgR;
        let sg = fgG;
        let sb = fgB;
        let tipAlpha = 0;

        if (tip.kind === 'procedural') {
          const nx = u * 2 - 1;
          const ny = v * 2 - 1;
          tipAlpha = sampleProceduralAlpha(nx, ny, tip.shape, hardness);
        } else if (tipPixels) {
          const [tr, tg, tb, ta] = sampleTipPixel(tipPixels, u, v, pipeFrame, frameCount, tip.antiAlias);
          tipAlpha = ta;
          if (isRgbaColorMode) {
            sr = tr / 255;
            sg = tg / 255;
            sb = tb / 255;
          }
        } else {
          // Fallback soft circle if bitmap tip asset is unavailable
          const nx = u * 2 - 1;
          const ny = v * 2 - 1;
          tipAlpha = sampleProceduralAlpha(nx, ny, 'circle', 0.5);
        }

        const effectiveAlpha = tipAlpha * alphaScale;
        if (effectiveAlpha <= 0) continue;
        const idx = (py * width + px) * 4;

        if (erase) {
          compositeDestinationOut(dst, idx, effectiveAlpha);
        } else {
          compositeSourceOver(dst, idx, sr, sg, sb, effectiveAlpha);
        }
      }
    }
  }
}

/**
 * Pixel-exact software RGBA dab renderer implementing the canonical equations
 * for `build-up` (`dabOpacity`), `wash` (constant `paint.opacity`), `normal`
 * (`source-over`), and `erase` (`destination-out`).
 */
export function renderDabsToRgba(
  target: Uint8ClampedArray,
  width: number,
  height: number,
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  color: string,
  tipPixels?: DabTipPixels,
  washOpacityOverride?: number,
): void {
  const fgRgb = parseHexColor(color);
  const erase = preset.paint.op === 'erase';

  if (preset.paint.mode === 'build-up') {
    stampDabsIntoRgba(target, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'build-up', erase);
    return;
  }

  // Wash mode: accumulate positive stroke buffer with `dabFlow`, then apply ONCE at constant `paint.opacity`.
  const scratch = new Uint8ClampedArray(width * height * 4);
  stampDabsIntoRgba(scratch, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'wash-accumulate', false);

  const strokeOpacity = washOpacityOverride ?? preset.paint.opacity;
  const len = width * height * 4;
  for (let idx = 0; idx < len; idx += 4) {
    const a = (scratch[idx + 3] / 255) * strokeOpacity;
    if (a <= 0) continue;
    if (erase) {
      compositeDestinationOut(target, idx, a);
    } else {
      compositeSourceOver(target, idx, scratch[idx] / 255, scratch[idx + 1] / 255, scratch[idx + 2] / 255, a);
    }
  }
}

// ---------------------------------------------------------------------------
// Canvas 2D incremental stamp cache & renderer
// ---------------------------------------------------------------------------

const STAMP_CACHE_MAX_ENTRIES = 64;
const stampCache = new Map<string, HTMLCanvasElement | OffscreenCanvas>();

function createStampCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function cacheStamp(key: string, canvas: HTMLCanvasElement | OffscreenCanvas): HTMLCanvasElement | OffscreenCanvas {
  if (stampCache.has(key)) {
    stampCache.delete(key);
  } else if (stampCache.size >= STAMP_CACHE_MAX_ENTRIES) {
    const oldestKey = stampCache.keys().next().value!;
    const oldest = stampCache.get(oldestKey)!;
    stampCache.delete(oldestKey);
    oldest.width = 0;
    oldest.height = 0;
  }
  stampCache.set(key, canvas);
  return canvas;
}

function buildProceduralStamp(
  shape: ProceduralTipShape,
  hardness: number,
  color: string,
  eraseMask: boolean,
): HTMLCanvasElement | OffscreenCanvas {
  const dim = 64;
  const key = `proc:${shape}:${Math.round(hardness * 100)}:${eraseMask ? 'mask' : color}`;
  const hit = stampCache.get(key);
  if (hit) {
    stampCache.delete(key);
    stampCache.set(key, hit);
    return hit;
  }
  const canvas = createStampCanvas(dim, dim);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return canvas;
  const img = ctx.createImageData(dim, dim);
  const [r, g, b] = eraseMask ? [0, 0, 0] : parseHexColor(color);
  const data = img.data;
  for (let y = 0; y < dim; y++) {
    const ny = ((y + 0.5) / dim) * 2 - 1;
    for (let x = 0; x < dim; x++) {
      const nx = ((x + 0.5) / dim) * 2 - 1;
      const a = sampleProceduralAlpha(nx, ny, shape, hardness);
      if (a <= 0) continue;
      const idx = (y * dim + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return cacheStamp(key, canvas);
}

function buildBitmapOrPipeStamp(
  tipPixels: DabTipPixels,
  assetHash: string,
  colorMode: 'alpha' | 'rgba',
  color: string,
  frameIndex: number,
  frameCount: number,
  eraseMask: boolean,
): HTMLCanvasElement | OffscreenCanvas {
  const key = `bmp:${assetHash}:${frameIndex}/${frameCount}:${colorMode}:${eraseMask ? 'mask' : color}`;
  const hit = stampCache.get(key);
  if (hit) {
    stampCache.delete(key);
    stampCache.set(key, hit);
    return hit;
  }
  const frameW = Math.max(1, Math.floor(tipPixels.width / Math.max(1, frameCount)));
  const frameH = tipPixels.height;
  const frameOffsetX = Math.min(frameCount - 1, Math.max(0, frameIndex)) * frameW;
  const canvas = createStampCanvas(frameW, frameH);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return canvas;
  const img = ctx.createImageData(frameW, frameH);
  const [fgR, fgG, fgB] = eraseMask ? [0, 0, 0] : parseHexColor(color);
  const dst = img.data;
  const src = tipPixels.rgba;
  for (let y = 0; y < frameH; y++) {
    for (let x = 0; x < frameW; x++) {
      const si = (y * tipPixels.width + (frameOffsetX + x)) * 4;
      const di = (y * frameW + x) * 4;
      if (colorMode === 'rgba' && !eraseMask) {
        dst[di] = src[si];
        dst[di + 1] = src[si + 1];
        dst[di + 2] = src[si + 2];
        dst[di + 3] = src[si + 3];
      } else {
        dst[di] = fgR;
        dst[di + 1] = fgG;
        dst[di + 2] = fgB;
        dst[di + 3] = src[si + 3];
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return cacheStamp(key, canvas);
}

/**
 * Incremental Canvas 2D dab renderer for live stroke preview, pending queue
 * replay, and raster cel baking.
 */
export function renderDabsToCanvas2D(
  ctx: DabCanvasTarget,
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  color: string,
  options: Canvas2DDabRenderOptions = {},
): void {
  if (toIndex <= fromIndex) return;
  const maskMode = options.maskMode ?? 'none';
  const offsetX = options.offsetX ?? 0;
  const offsetY = options.offsetY ?? 0;
  const scale = options.scale ?? 1;
  const tip = preset.tip;
  const aspect = tip.kind === 'pipe' ? (tip.aspect ?? 1) : tip.aspect;
  const [anchorX, anchorY] = tip.anchor;
  const erase = preset.paint.op === 'erase';
  const prevGco = ctx.globalCompositeOperation;
  const prevAlpha = ctx.globalAlpha;

  const getStamp = (pipeFrame: number, hardness: number): CanvasImageSource | null => {
    if (options.resolveStamp) return options.resolveStamp(pipeFrame);
    if (tip.kind === 'procedural') {
      return buildProceduralStamp(tip.shape, hardness, color, erase || maskMode === 'erase-mask') as unknown as CanvasImageSource;
    }
    if (options.tipPixels) {
      const frameCount = tip.kind === 'pipe' ? tip.frameCount : 1;
      return buildBitmapOrPipeStamp(
        options.tipPixels,
        tip.assetHash,
        tip.colorMode,
        color,
        pipeFrame,
        frameCount,
        erase || maskMode === 'erase-mask',
      ) as unknown as CanvasImageSource;
    }
    return buildProceduralStamp('circle', 0.5, color, erase || maskMode === 'erase-mask') as unknown as CanvasImageSource;
  };

  try {
    ctx.globalCompositeOperation = maskMode === 'none' && erase ? 'destination-out' : 'source-over';
    if ('imageSmoothingEnabled' in ctx) {
      ctx.imageSmoothingEnabled = tip.antiAlias;
    }

    for (let i = fromIndex; i < toIndex; i++) {
      const o = i * DAB_STRIDE;
      const x = (dabs[o + DAB_X] + offsetX) * scale;
      const y = (dabs[o + DAB_Y] + offsetY) * scale;
      const size = dabs[o + DAB_SIZE] * scale;
      const dabOpacity = dabs[o + DAB_OPACITY];
      const dabFlow = dabs[o + DAB_FLOW];
      const angle = dabs[o + DAB_ANGLE];
      const pipeFrame = Math.round(dabs[o + DAB_PIPE_FRAME]);
      const hardness = dabs[o + DAB_HARDNESS];

      const alpha = maskMode === 'wash-scratch' ? dabFlow : dabFlow * dabOpacity;
      if (alpha <= 0 || size <= 0) continue;

      const stamp = getStamp(pipeFrame, hardness);
      if (!stamp) continue;

      const w = size;
      const h = Math.max(0.5 * scale, size * aspect);

      ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
      ctx.save();
      ctx.translate(x, y);
      if (angle !== 0) ctx.rotate(angle);
      ctx.drawImage(stamp, -w * anchorX, -h * anchorY, w, h);
      ctx.restore();
    }
  } finally {
    ctx.globalCompositeOperation = prevGco;
    ctx.globalAlpha = prevAlpha;
  }
}

export function clearDabStampCache(): void {
  for (const canvas of stampCache.values()) {
    canvas.width = 0;
    canvas.height = 0;
  }
  stampCache.clear();
}
