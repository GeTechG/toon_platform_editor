import { createMulberry32 } from './interpolator';
import type { DabTipPixels } from './renderer';
import type { MaskingCompositeOp, RasterBrushTextureV1, TextureBlendMode } from './schema';

export interface PreprocessedTextureMask {
  readonly width: number;
  readonly height: number;
  readonly alpha: Float32Array;
}

const texMaskCache = new WeakMap<Uint8ClampedArray, Map<string, PreprocessedTextureMask>>();

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function textureCacheKey(cfg: RasterBrushTextureV1, invertAdditionally: boolean): string {
  return [
    cfg.scale,
    cfg.brightness,
    cfg.contrast,
    cfg.neutralPoint,
    cfg.invert !== invertAdditionally ? 1 : 0,
    cfg.cutoffPolicy,
    cfg.cutoffLeft,
    cfg.cutoffRight,
  ].join(':');
}

/**
 * Scales and maps a raw RGBA texture pattern to a [0..1] float mask matching
 * Krita's `KisTextureMaskInfo::recalculateMask`.
 */
export function preprocessKritaTextureMask(
  pixels: DabTipPixels,
  cfg: RasterBrushTextureV1,
  invertAdditionally = false,
): PreprocessedTextureMask {
  const key = textureCacheKey(cfg, invertAdditionally);
  let byCfg = texMaskCache.get(pixels.rgba);
  if (byCfg) {
    const hit = byCfg.get(key);
    if (hit) return hit;
  } else {
    byCfg = new Map();
    texMaskCache.set(pixels.rgba, byCfg);
  }

  const srcW = Math.max(1, pixels.width);
  const srcH = Math.max(1, pixels.height);
  const scale = Number.isFinite(cfg.scale) && cfg.scale > 0 ? cfg.scale : 1;
  const dstW = scale === 1 ? srcW : Math.max(2, Math.min(1024, Math.round(srcW * scale)));
  const dstH = scale === 1 ? srcH : Math.max(2, Math.min(1024, Math.round(srcH * scale)));

  const out = new Float32Array(dstW * dstH);
  const src = pixels.rgba;
  const effectiveInvert = cfg.invert !== invertAdditionally;
  const np = cfg.neutralPoint;
  const cutoffL = cfg.cutoffLeft / 255;
  const cutoffR = cfg.cutoffRight / 255;

  const sampleBilinear = (fx: number, fy: number): [number, number, number, number] => {
    if (dstW === srcW && dstH === srcH) {
      const ix = Math.min(srcW - 1, Math.max(0, Math.floor(fx)));
      const iy = Math.min(srcH - 1, Math.max(0, Math.floor(fy)));
      const idx = (iy * srcW + ix) * 4;
      return [src[idx], src[idx + 1], src[idx + 2], src[idx + 3]];
    }
    const sx = (fx + 0.5) * (srcW / dstW) - 0.5;
    const sy = (fy + 0.5) * (srcH / dstH) - 0.5;
    const x0 = Math.floor(sx);
    const y0 = Math.floor(sy);
    const tx = sx - x0;
    const ty = sy - y0;
    const cx0 = ((x0 % srcW) + srcW) % srcW;
    const cx1 = (cx0 + 1) % srcW;
    const cy0 = ((y0 % srcH) + srcH) % srcH;
    const cy1 = (cy0 + 1) % srcH;
    const i00 = (cy0 * srcW + cx0) * 4;
    const i10 = (cy0 * srcW + cx1) * 4;
    const i01 = (cy1 * srcW + cx0) * 4;
    const i11 = (cy1 * srcW + cx1) * 4;
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;
    return [
      src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11,
      src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11,
      src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11,
      src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11,
    ];
  };

  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const [r, g, b, aRaw] = sampleBilinear(x, y);
      const a = aRaw / 255;
      const gray = (r * 11 + g * 16 + b * 5) / 32;
      let v = (gray / 255) * a + (1 - a);
      v = ((v - cfg.brightness) - 0.5) * cfg.contrast + 0.5;
      v = clamp01(v);
      if (effectiveInvert) v = 1 - v;
      v = clamp01(v);

      let neutralVal: number;
      if (np === 1 || (np !== 0 && v <= np)) {
        neutralVal = np > 1e-6 ? v / (2 * np) : 0;
      } else {
        const denom = 2 - 2 * np;
        neutralVal = denom > 1e-6 ? 0.5 + (v - np) / denom : 1;
      }
      neutralVal = clamp01(neutralVal);

      if (cfg.cutoffPolicy === 1 && (neutralVal < cutoffL || neutralVal > cutoffR)) {
        neutralVal = 0;
      } else if (cfg.cutoffPolicy === 2 && (neutralVal < cutoffL || neutralVal > cutoffR)) {
        neutralVal = 1;
      }

      out[y * dstW + x] = neutralVal;
    }
  }

  const res: PreprocessedTextureMask = { width: dstW, height: dstH, alpha: out };
  if (byCfg.size >= 8) {
    const first = byCfg.keys().next().value;
    if (first !== undefined) byCfg.delete(first);
  }
  byCfg.set(key, res);
  return res;
}

function applyMaskBlendCore(dst: number, src: number, op: MaskingCompositeOp): number {
  switch (op) {
    case 'multiply':
      return dst * src;
    case 'subtract':
      // Krita subtractive masking reduces dst where texture is dark (1 - src)
      return Math.max(0, dst - (1 - src));
    case 'darken':
      return Math.min(dst, src);
    case 'overlay':
      return dst < 0.5 ? 2 * dst * src : 1 - 2 * (1 - dst) * (1 - src);
    case 'color-dodge':
      if (src >= 1 - 1e-6) return dst > 0 ? 1 : 0;
      return Math.min(1, dst / (1 - src));
    case 'color-burn':
      if (src <= 1e-6) return dst < 1 ? 0 : 1;
      return 1 - Math.min(1, (1 - dst) / src);
    case 'linear-dodge':
      return Math.min(1, dst + src);
    case 'linear-burn':
      return Math.max(0, dst + src - 1);
    case 'hard-mix':
      return dst + src >= 1 ? 1 : 0;
    case 'hard-mix-softer':
      return clamp01(3 * src + 2 * dst - 2);
  }
}

/**
 * Applies any of the 10 shared Krita masking composite ops to modulate `mainA`
 * by secondary masking alpha `maskA` (both in [0..1]).
 */
export function applyMaskingCompositeOp(mainA: number, maskA: number, op: MaskingCompositeOp): number {
  if (mainA <= 0) return 0;
  return clamp01(applyMaskBlendCore(clamp01(mainA), clamp01(maskA), op));
}

/**
 * Applies Krita's `TexturingMode` blend equation between a dab alpha `dabA`
 * and a preprocessed texture mask value `texV` at normalized `strength` [0..1].
 */
export function applyKritaTextureBlend(
  dabA: number,
  texV: number,
  mode: TextureBlendMode,
  strength: number,
  softTexturing: boolean,
): number {
  if (dabA <= 0) return 0;
  const s = clamp01(strength);
  const v = clamp01(texV);
  const d = clamp01(dabA);

  let result: number;
  switch (mode) {
    case 'lightness':
      // Lightness mode preserves mask geometry (modulates RGB luminance instead)
      return d;
    case 'height': {
      // Krita height: d' = clamp01(d - (1 - v) * 2 + 1) or softened height map cutoff
      const eff = s < 1 ? 1 - s + s * v : v;
      if (softTexturing) {
        result = d * (1 - (1 - eff));
      } else {
        const h = d - (1 - eff);
        result = h <= 0 ? 0 : clamp01(h / Math.max(1e-4, d));
        return d * result;
      }
      break;
    }
    case 'linear-height': {
      const eff = 1 - s + s * v;
      result = clamp01(d + eff - 1);
      return result;
    }
    case 'height-ps': {
      const eff = s < 1 ? 1 - s + s * v : v;
      result = clamp01((d - 1 + eff) * 2);
      return softTexturing ? d * result : result;
    }
    case 'linear-height-ps': {
      const eff = s < 1 ? 1 - s + s * v : v;
      return clamp01(2 * d * eff - (1 - eff));
    }
    default: {
      const blended = applyMaskBlendCore(d, v, mode);
      result = d + (blended - d) * s;
      if (softTexturing) {
        result = Math.min(d, result);
      }
      return clamp01(result);
    }
  }
  return clamp01(d + (result - d) * s);
}

/**
 * Computes the deterministic sheet-space pattern origin offset `(ox, oy)` for a stroke.
 */
export function resolveTextureStrokeOffset(
  cfg: RasterBrushTextureV1,
  texW: number,
  texH: number,
  strokeSeed: number,
): readonly [number, number] {
  const rng = createMulberry32((strokeSeed ^ 0x517cc1b7) >>> 0);
  const rx = rng();
  const ry = rng();
  const ox = cfg.randomOffsetX ? Math.floor(rx * Math.max(1, texW)) : Math.round(cfg.offsetX);
  const oy = cfg.randomOffsetY ? Math.floor(ry * Math.max(1, texH)) : Math.round(cfg.offsetY);
  return [ox, oy];
}
