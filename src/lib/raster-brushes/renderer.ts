import type { Rect } from '../render/raster-paint';
import { blurCanvasDabs, blurCanvasSamples, blurKernelRadius, blurRgbaDabs, blurRgbaSamples, type BlurColorDeposit, type MaskedBlurDab } from './blur';
import { rasterMemoryBudgets } from './memory-tier';
import {
  DAB_ANGLE,
  DAB_ASPECT,
  DAB_DARKEN,
  DAB_FLOW,
  DAB_HARDNESS,
  DAB_HUE_DELTA,
  DAB_MIRROR_FLAGS,
  DAB_NOISE_SEED,
  DAB_OPACITY,
  DAB_PIPE_FRAME,
  DAB_SAT_DELTA,
  DAB_SHARPNESS,
  DAB_SIZE,
  DAB_SOFTNESS,
  DAB_STRIDE,
  DAB_TEX_STRENGTH,
  DAB_VAL_DELTA,
  DAB_X,
  DAB_Y,
  evaluateCurve,
} from './interpolator';
import type { BitmapBrushTipV1, BrushPaintBlendOp, CurvePoint, PipeBrushTipV1, ProceduralBrushTipV1, ProceduralTipShape, RasterBrushPresetBodyV1 } from './schema';
import {
  applyKritaTextureBlend,
  applyMaskingCompositeOp,
  preprocessKritaTextureMask,
  resolveTextureStrokeOffset,
} from './texture';

const LEGACY_MIN_DAB_HEIGHT_PX = 0.5;
const SUBPIXEL_MIN_DAB_HEIGHT_PX = 0.01;
const MAX_PROCEDURAL_STAMP_SIDE = 512;

export function minDabHeightPx(preset: Pick<RasterBrushPresetBodyV1, 'tip' | 'velocityNormPxPerMs'>): number {
  return preset.velocityNormPxPerMs !== undefined && preset.tip.kind === 'procedural'
    ? SUBPIXEL_MIN_DAB_HEIGHT_PX
    : LEGACY_MIN_DAB_HEIGHT_PX;
}

function isNonZeroAngle(angle: number): boolean {
  return Math.abs(Math.sin(angle)) > 1e-6 || Math.cos(angle) < 1 - 1e-6;
}

function rotatedStampSize(width: number, height: number, angle: number) {
  const cos = Math.abs(Math.cos(angle));
  const sin = Math.abs(Math.sin(angle));
  return {
    width: Math.ceil(width * cos + height * sin),
    height: Math.ceil(width * sin + height * cos),
  };
}

function isRotationallySymmetricTip(tip: RasterBrushPresetBodyV1['tip'], dabAspect: number): boolean {
  if (tip.kind !== 'procedural') return false;
  if (tip.shape !== 'circle' && tip.shape !== 'ellipse') return false;
  if ((tip.spikes ?? 2) > 2) return false;
  if (Math.abs(dabAspect - 1) > 1e-6) return false;
  const fadeX = tip.fadeX ?? tip.hardness;
  const fadeY = tip.fadeY ?? tip.hardness;
  if (Math.abs(fadeX - fadeY) > 1e-6) return false;
  if (Math.abs(tip.anchor[0] - 0.5) > 1e-6 || Math.abs(tip.anchor[1] - 0.5) > 1e-6) return false;
  const hasMaskNoise = (tip.density !== undefined && tip.density < 1) || (tip.randomness !== undefined && tip.randomness > 0);
  return !hasMaskNoise;
}

export interface DabTipPixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

export function hasDynamicWashOpacity(preset: RasterBrushPresetBodyV1): boolean {
  return preset.paint.mode === 'wash' && preset.dynamics?.opacity !== undefined;
}

export interface DabCanvasTarget {
  readonly canvas?: { readonly width: number; readonly height: number };
  globalAlpha: number;
  globalCompositeOperation: GlobalCompositeOperation;
  imageSmoothingEnabled?: boolean;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;
  clip?(path: Path2D): void;
  drawImage(
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  drawImage(
    image: CanvasImageSource,
    sx: number, sy: number, sw: number, sh: number,
    dx: number, dy: number, dw: number, dh: number,
  ): void;
  getImageData?(sx: number, sy: number, sw: number, sh: number): ImageData;
  putImageData?(imagedata: ImageData, dx: number, dy: number): void;
}

export interface DabRenderExtraAssets {
  readonly smudge?: boolean;
  readonly texturePixels?: DabTipPixels;
  readonly maskingTipPixels?: DabTipPixels;
  readonly maskingDabs?: Float32Array;
  readonly maskingCount?: number;
  readonly strokeSeed?: number;
}

export interface Canvas2DDabRenderOptions {
  /** Sample the active cel through the brush tip instead of depositing color. */
  readonly smudge?: boolean;
  /** Decoded pixel data for `bitmap` or `pipe` tips (optional for `procedural`). */
  readonly tipPixels?: DabTipPixels;
  /** Decoded tiled texture pattern pixels for `preset.texture`. */
  readonly texturePixels?: DabTipPixels;
  /** Decoded tip pixels for `preset.maskingBrush`. */
  readonly maskingTipPixels?: DabTipPixels;
  /** Secondary dab stream emitted for `preset.maskingBrush`. */
  readonly maskingDabs?: Float32Array;
  /** Valid dab count in `maskingDabs`. */
  readonly maskingCount?: number;
  /** Inclusive start index in `maskingDabs` for incremental masked rendering. */
  readonly fromMaskingIndex?: number;
  /** Runtime stroke opacity override (for flat or dynamic wash strokes). */
  readonly washOpacityOverride?: number;
  /** Deterministic per-stroke seed for texture random offsets. */
  readonly strokeSeed?: number;
  /** Optional custom stamp resolver (used in tests or external caches). */
  readonly resolveStamp?: (pipeFrame: number) => CanvasImageSource | null;
  /**
   * Scratch buffer mode for live/pending Canvas 2D compositing:
   * - `'wash-scratch'`: unmasked wash scratch (`dabFlow` only)
   * - `'erase-mask'`: unmasked erase scratch (`dabFlow * dabOpacity` positive mask)
   * - `'stroke-scratch'`: isolated masked scratch (`#liveMask` / `sctx`) with flat wash opacity baked prior to masking
   */
  readonly maskMode?: 'none' | 'wash-scratch' | 'erase-mask' | 'stroke-scratch';
  /** Offset subtracted from dab logical coords (e.g. `-workRect.x`, `-workRect.y`). */
  readonly offsetX?: number;
  readonly offsetY?: number;
  /** Uniform logical-to-canvas scale factor (defaults to 1). */
  readonly scale?: number;
  /** Keep fractional blur pixels for the following live range on this context. */
  readonly retainBlurWork?: boolean;
  /** Carry the pressure wash average between consecutive live ranges on this context. */
  readonly retainWashOpacity?: boolean;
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
  return proceduralAlphaAtDistance(proceduralDistance(nx, ny, shape), hardness);
}

function proceduralDistance(nx: number, ny: number, shape: ProceduralTipShape): number {
  return shape === 'square'
    ? Math.max(Math.abs(nx), Math.abs(ny))
    : Math.sqrt(nx * nx + ny * ny);
}

function proceduralAlphaAtDistance(d: number, hardness: number): number {
  if (d >= 1) return 0;
  if (hardness >= 0.999 || d <= hardness) return 1;
  const t = (d - hardness) / (1 - hardness);
  return 1 - t * t * (3 - 2 * t);
}

const PROCEDURAL_FINE_OFFSETS = [-0.375, -0.125, 0.125, 0.375];
const PROCEDURAL_COARSE_OFFSETS = [-0.25, 0.25];

function sampleProceduralPixelAlpha(
  nx: number,
  ny: number,
  shape: ProceduralTipShape,
  hardness: number,
  sampleOffsets: Float64Array,
  sampleCount: number,
  pixelReach: number,
): number {
  const d = proceduralDistance(nx, ny, shape);
  if (d - pixelReach >= 1) return 0;
  if (d + pixelReach <= hardness) return 1;

  let alpha = 0;
  for (let i = 0; i < sampleCount * 2; i += 2) {
    alpha += sampleProceduralAlpha(nx + sampleOffsets[i], ny + sampleOffsets[i + 1], shape, hardness);
  }
  return alpha / sampleCount;
}

function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax);
  return sign * y;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Krita KisSharpnessOption::applyThreshold piecewise cutoff. */
export function applySharpnessThreshold(alpha01: number, threshold: number, softnessPct: number): number {
  const tol = sharpnessCutoff(threshold);
  return applySharpnessCutoffs(alpha01, tol, sharpnessLowCutoff(tol, softnessPct));
}

function sharpnessCutoff(threshold: number): number {
  return Math.floor(255 - clamp01(threshold) * 255);
}

function sharpnessLowCutoff(tol: number, softnessPct: number): number {
  return Math.floor(((100 - Math.min(100, Math.max(0, softnessPct))) * tol) / 100);
}

function applySharpnessCutoffs(alpha01: number, tol: number, lowTol: number): number {
  const aU8 = Math.round(clamp01(alpha01) * 255);
  if (aU8 > tol) return 1;
  if (aU8 <= lowTol) return 0;
  return alpha01;
}

const softCurveCache = new WeakMap<ProceduralBrushTipV1, Map<number, readonly CurvePoint[]>>();

function getSoftnessAdjustedCurve(tip: ProceduralBrushTipV1, softness: number): readonly CurvePoint[] {
  const pts = tip.softnessCurve && tip.softnessCurve.length >= 2
    ? tip.softnessCurve
    : ([[0, 1], [1, 0]] as const);
  const softKey = Math.round(clamp01(softness) * 100);
  if (softKey >= 100) return pts;

  let map = softCurveCache.get(tip);
  if (!map) {
    map = new Map();
    softCurveCache.set(tip, map);
  }
  const hit = map.get(softKey);
  if (hit) return hit;

  const s = softKey / 100;
  let adjusted: CurvePoint[];
  if (pts.length === 2) {
    const midX = (pts[0][0] + pts[1][0]) * 0.5;
    const midY = clamp01(((pts[0][1] + pts[1][1]) * 0.5) * s);
    adjusted = [pts[0], [midX, midY], pts[1]];
  } else {
    adjusted = pts.map((pt, idx) => {
      if (idx === 0 || idx === pts.length - 1) return pt;
      const y = clamp01(pt[1] * s);
      return pt.length === 3 ? ([pt[0], y, pt[2]] as CurvePoint) : ([pt[0], y] as CurvePoint);
    });
  }
  map.set(softKey, adjusted);
  return adjusted;
}

export function sampleKritaMaskAlpha(
  rx: number,
  ry: number,
  width: number,
  height: number,
  tip: ProceduralBrushTipV1,
  softness: number,
): number {
  const spikes = Math.max(2, Math.round(tip.spikes ?? 2));
  let xr = tip.shape === 'square' ? Math.abs(rx) : rx;
  let yr = Math.abs(ry);
  if (spikes > 2) {
    const spikeAngle = Math.PI / spikes;
    const cs = Math.cos(-2 * spikeAngle);
    const ss = Math.sin(-2 * spikeAngle);
    let ang = Math.atan2(yr, xr);
    while (ang > spikeAngle) {
      const sx = xr;
      const sy = yr;
      xr = cs * sx - ss * sy;
      yr = ss * sx + cs * sy;
      ang -= 2 * spikeAngle;
    }
    if (tip.shape === 'square') {
      xr = Math.abs(xr);
      yr = Math.abs(yr);
    }
  }

  const falloff = tip.falloff ?? 'smoothstep';
  if (falloff === 'smoothstep') {
    const nx = width > 0 ? (xr * 2) / width : 1;
    const ny = height > 0 ? (yr * 2) / height : 1;
    return sampleProceduralAlpha(nx, ny, tip.shape, tip.hardness);
  }

  const hfade = tip.fadeX ?? tip.hardness;
  const vfade = tip.fadeY ?? tip.hardness;
  const xcoef = 2 / Math.max(1e-4, width);
  const ycoef = 2 / Math.max(1e-4, height);
  const aa = tip.antiAlias;

  if (tip.shape === 'square') {
    if (falloff === 'default') {
      const nxr = Math.abs(xr) * xcoef;
      const nyr = Math.abs(yr) * ycoef;
      if (nxr > 1 || nyr > 1) return 0;
      const fxC = (hfade === 0 ? 1 : 2 / (hfade * Math.max(1e-4, width))) / Math.max(0.01, softness);
      const fyC = (vfade === 0 ? 1 : 2 / (vfade * Math.max(1e-4, height))) / Math.max(0.01, softness);
      const ax = Math.abs(xr) + (aa ? 1 : 0);
      const ay = Math.abs(yr) + (aa ? 1 : 0);
      const fxr = ax * fxC;
      const fyr = ay * fyC;
      let val = 0;
      if (fxr > 1 && Math.abs(fxr - nxr) > 1e-6) {
        val = (nxr * (fxr - 1)) / (fxr - nxr);
      }
      if (fyr > 1 && Math.abs(fyr - nyr) > 1e-6) {
        const fynorm = (nyr * (fyr - 1)) / (fyr - nyr);
        if (fynorm > val) val = fynorm;
      }
      return clamp01(1 - val);
    }

    const halfW = 0.5 * Math.max(1e-4, width);
    const halfH = 0.5 * Math.max(1e-4, height);
    const ax = Math.abs(xr);
    const ay = Math.abs(yr);
    if (ax > halfW || ay > halfH) return 0;

    const evalRectCore = (px: number, py: number): number => {
      if (falloff === 'gauss') {
        const xf = Math.max(1e-4, (1 - hfade / 2) * width * 0.1);
        const yf = Math.max(1e-4, (1 - vfade / 2) * height * 0.1);
        const xfInv = 1 / (Math.SQRT2 * xf);
        const yfInv = 1 / (Math.SQRT2 * yf);
        const hw = halfW - 2.5 * xf;
        const hh = halfH - 2.5 * yf;
        const denom = 4 * erfApprox(hw * xfInv) * erfApprox(hh * yfInv);
        if (Math.abs(denom) < 1e-9) return 0;
        const val = (erfApprox((hw + px) * xfInv) + erfApprox((hw - px) * xfInv))
          * (erfApprox((hh + py) * yfInv) + erfApprox((hh - py) * yfInv));
        return clamp01(val / denom);
      }
      // soft (curve rect)
      const curve = getSoftnessAdjustedCurve(tip, softness);
      const s = clamp01(px * xcoef);
      const t = clamp01(py * ycoef);
      return clamp01(
        evaluateCurve(curve, s, 'cubic') * (1 - evaluateCurve(curve, 1 - s, 'cubic'))
        * evaluateCurve(curve, t, 'cubic') * (1 - evaluateCurve(curve, 1 - t, 'cubic')),
      );
    };

    const baseVal = evalRectCore(ax, ay);
    if (!aa) return baseVal;
    let faded = baseVal;
    const xStart = Math.max(0, halfW - 1);
    const yStart = Math.max(0, halfH - 1);
    if (ax > xStart && halfW > xStart) {
      faded *= 1 - clamp01((ax - xStart) / (halfW - xStart));
    }
    if (ay > yStart && halfH > yStart) {
      faded *= 1 - clamp01((ay - yStart) / (halfH - yStart));
    }
    return clamp01(faded);
  }

  // Circle / Ellipse generators
  if (falloff === 'default') {
    const n = (xr * xcoef) ** 2 + (yr * ycoef) ** 2;
    if (n > 1) return 0;
    const safeSoft = 1 / Math.max(0.01, softness);
    const fx = (hfade <= 1e-6 ? 1 : 2 / (hfade * Math.max(1e-4, width))) * safeSoft;
    const fy = (vfade <= 1e-6 ? 1 : 2 / (vfade * Math.max(1e-4, height))) * safeSoft;
    const ax = Math.abs(xr) + (aa ? 1 : 0);
    const ay = Math.abs(yr) + (aa ? 1 : 0);
    const nf = (ax * fx) ** 2 + (ay * fy) ** 2;
    if (nf < 1) return 1;
    const denom = nf - n;
    if (denom <= 1e-9) return 0;
    return clamp01(1 - (n * (nf - 1)) / denom);
  }

  if (falloff === 'gauss') {
    const halfW = 0.5 * Math.max(1e-4, width);
    const yRatioScale = width / Math.max(1e-4, height);
    const dist = Math.hypot(xr, yr * yRatioScale);
    if (dist > halfW) return 0;
    const fade = clamp01(1 - (hfade + vfade) * 0.5);
    const clampedFade = Math.min(1 - 1e-6, Math.max(1e-6, fade));
    const center = (2.5 * (6761 * clampedFade - 10000)) / (Math.SQRT2 * 6761 * clampedFade);
    const erfCenter = erfApprox(center);
    if (Math.abs(erfCenter) < 1e-9) return 0;
    const distfactor = (Math.SQRT2 * 12500) / (6761 * clampedFade * halfW);
    const evalGauss = (d: number) => clamp01((erfApprox(d * distfactor + center) - erfApprox(d * distfactor - center)) / (2 * erfCenter));
    const aaStart = Math.max(0, halfW - 1);
    if (aa && dist > aaStart && halfW > aaStart) {
      return evalGauss(aaStart) * (1 - clamp01((dist - aaStart) / (halfW - aaStart)));
    }
    return evalGauss(dist);
  }

  // falloff === 'soft' (KisCurveCircleMaskGenerator)
  const sqDist = (xr * xcoef) ** 2 + (yr * ycoef) ** 2;
  if (sqDist > 1) return 0;
  const curve = getSoftnessAdjustedCurve(tip, softness);
  if (aa) {
    const xf = Math.max(0, (1 / xcoef - 1) * xcoef);
    const yf = Math.max(0, (1 / ycoef - 1) * ycoef);
    const aaStart = (0.5 * (xf + yf)) ** 2;
    if (sqDist > aaStart && 1 > aaStart) {
      const startAlpha = clamp01(evaluateCurve(curve, aaStart, 'cubic'));
      return startAlpha * (1 - clamp01((sqDist - aaStart) / (1 - aaStart)));
    }
  }
  return clamp01(evaluateCurve(curve, sqDist, 'cubic'));
}

export function usesExtendedProceduralMask(tip: ProceduralBrushTipV1, softness: number): boolean {
  return (
    (tip.falloff !== undefined && tip.falloff !== 'smoothstep')
    || (tip.spikes !== undefined && tip.spikes > 2)
    || (tip.density !== undefined && tip.density < 1)
    || (tip.randomness !== undefined && tip.randomness > 0)
    || Math.abs(softness - 1) > 1e-3
  );
}

export function needsKritaMaskSupersampling(tip: ProceduralBrushTipV1, width: number, height: number): boolean {
  return tip.antiAlias && (width < 10 || height < 10);
}

/** Coverage of a small extended mask on the pixel path, before sharpness. */
export function sampleKritaPixelMaskAlpha(
  x: number, y: number, width: number, height: number, tip: ProceduralBrushTipV1, softness: number, supersample: boolean,
): number {
  if (!supersample) return sampleKritaMaskAlpha(x, y, width, height, tip, softness);
  let alpha = 0;
  for (let sy = -1; sy <= 1; sy++) {
    for (let sx = -1; sx <= 1; sx++) {
      alpha += sampleKritaMaskAlpha(x + sx / 3, y + sy / 3, width, height, tip, softness);
    }
  }
  return alpha / 9;
}

/** Tip geometry parameters needed for exact transformed dab footprint bounds. */
export type DabTipBoundsSpec = Pick<RasterBrushPresetBodyV1['tip'], 'anchor'> & {
  readonly aspect?: number;
  readonly spikes?: number;
};

export interface DabRangeBoundsOptions {
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly scale?: number;
  readonly margin?: number;
  readonly minHeightPx?: number;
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
  minHeightPx = LEGACY_MIN_DAB_HEIGHT_PX,
): { left: number; top: number; right: number; bottom: number } {
  const w = size * scale;
  const h = Math.max(minHeightPx * scale, w * aspect);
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
  const minHeightPx = options.minHeightPx ?? LEGACY_MIN_DAB_HEIGHT_PX;
  const defaultAspect = tip?.spikes && tip.spikes > 2 ? 1 : (tip?.aspect ?? 1);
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
    const dabAspect = dabs[o + DAB_ASPECT] > 0 && !(tip?.spikes && tip.spikes > 2) ? dabs[o + DAB_ASPECT] : defaultAspect;
    const mirrorFlags = Math.round(dabs[o + DAB_MIRROR_FLAGS]);
    const effAnchorX = (mirrorFlags & 1) ? 1 - anchorX : anchorX;
    const effAnchorY = (mirrorFlags & 2) ? 1 - anchorY : anchorY;
    const b = dabFootprintBounds(cx, cy, size, angle, dabAspect, effAnchorX, effAnchorY, scale, margin, minHeightPx);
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
  options?: DabRangeBoundsOptions,
): Rect | null {
  const raw = dabRangeBounds(dabs, 0, count, tip, options);
  return clipDabBounds(raw, sheet);
}

export function clipDabBounds(raw: Rect | null, sheet: Pick<Rect, 'width' | 'height'>): Rect | null {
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
  premultiplyColor: boolean,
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

  let w00 = (1 - tx) * (1 - ty);
  let w10 = tx * (1 - ty);
  let w01 = (1 - tx) * ty;
  let w11 = tx * ty;
  const a00 = tip.rgba[i00 + 3] * w00;
  const a10 = tip.rgba[i10 + 3] * w10;
  const a01 = tip.rgba[i01 + 3] * w01;
  const a11 = tip.rgba[i11 + 3] * w11;
  const alpha = a00 + a10 + a01 + a11;

  // RGBA pigments interpolate like a scaled Canvas stamp. Luminance and mask
  // tips use straight texels as brush parameters.
  if (premultiplyColor) {
    if (alpha === 0) return [0, 0, 0, 0];
    w00 = a00 / alpha;
    w10 = a10 / alpha;
    w01 = a01 / alpha;
    w11 = a11 / alpha;
  }
  const r = tip.rgba[i00] * w00 + tip.rgba[i10] * w10 + tip.rgba[i01] * w01 + tip.rgba[i11] * w11;
  const g = tip.rgba[i00 + 1] * w00 + tip.rgba[i10 + 1] * w10 + tip.rgba[i01 + 1] * w01 + tip.rgba[i11 + 1] * w11;
  const b = tip.rgba[i00 + 2] * w00 + tip.rgba[i10 + 2] * w10 + tip.rgba[i01 + 2] * w01 + tip.rgba[i11 + 2] * w11;
  return [r, g, b, alpha / 255];
}

export function compositeSourceOver(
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

export function compositeDestinationOut(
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

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  const s = max > 1e-6 ? d / max : 0;
  return [h, s, max];
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const hh = ((h % 1) + 1) % 1;
  const i = Math.floor(hh * 6);
  const f = hh * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (i % 6) {
    case 0: return [v, t, p];
    case 1: return [q, v, p];
    case 2: return [p, v, t];
    case 3: return [p, q, v];
    case 4: return [t, p, v];
    default: return [v, p, q];
  }
}

function applyDabColorAdjust(
  r: number,
  g: number,
  b: number,
  hueDelta: number,
  satDelta: number,
  valDelta: number,
  darken: number,
): [number, number, number] {
  let rr = r;
  let gg = g;
  let bb = b;
  if (hueDelta !== 0 || satDelta !== 0 || valDelta !== 0) {
    const [h, s, v] = rgbToHsv(rr, gg, bb);
    // Krita KisHSVAdjustment parameter `h` in [-1, 1] shifts hue by h * 180 deg (= h * 0.5 turn).
    const nh = h + hueDelta * 0.5;
    const ns = clamp01(s + satDelta);
    const nv = clamp01(v + valDelta);
    [rr, gg, bb] = hsvToRgb(nh, ns, nv);
  }
  if (darken > 0) {
    const factor = clamp01(1 - darken);
    rr *= factor;
    gg *= factor;
    bb *= factor;
  }
  return [rr, gg, bb];
}

/** Krita `KisColorfulBrush::brushTipImage()` piecewise-linear tonal adjustment (`midX = 127`). */
function adjustTipLuma(v255: number, brightness: number, contrast: number): number {
  if (Math.abs(brightness) < 1e-6 && Math.abs(contrast) < 1e-6) return v255;
  const unit = 255;
  const half = 127;
  const midX = 127;
  const midY = brightness > 0
    ? unit * brightness + half * (1 - brightness)
    : half * (1 + brightness);
  let loA = 0;
  let hiA = 0;
  let loB = 0;
  let hiB = 255;
  if (Math.abs(contrast - 1.0) > 1e-6) {
    if (contrast > 0) {
      loA = midY / (1 - contrast) / midX;
      hiA = (unit - midY) / (1 - contrast) / (unit - midX);
    } else {
      loA = (midY * (1 + contrast)) / midX;
      hiA = ((unit - midY) * (1 + contrast)) / (unit - midX);
    }
    loB = midY - midX * loA;
    hiB = midY - midX * hiA;
  }
  const res = v255 >= midX ? Math.round(hiA * v255 + hiB) : Math.round(loA * v255 + loB);
  return Math.max(0, Math.min(unit, res));
}

/** Coverage of a decoded tip pixel before per-dab sharpness and texture. */
export function bitmapDabCoverage(tip: BitmapBrushTipV1 | PipeBrushTipV1): (r: number, g: number, b: number, alpha: number) => number {
  const brightness = tip.brightness ?? 0;
  const contrast = tip.contrast ?? 0;
  if (!tip.lightnessMap && tip.colorAsMask) {
    return (r, g, b, alpha) => {
      const gray = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      return ((255 - adjustTipLuma(gray, brightness, contrast)) / 255) * alpha;
    };
  }
  if (!tip.lightnessMap && tip.colorMode === 'alpha' && (Math.abs(brightness) > 1e-6 || Math.abs(contrast) > 1e-6)) {
    return (_r, _g, _b, alpha) => (255 - adjustTipLuma(Math.round(255 * (1 - alpha)), brightness, contrast)) / 255;
  }
  return (_r, _g, _b, alpha) => alpha;
}

function blendChannel(cb: number, cs: number, mode: BrushPaintBlendOp): number {
  switch (mode) {
    case 'multiply': return cb * cs;
    case 'screen': return cb + cs - cb * cs;
    case 'overlay': return cb <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
    case 'darken': return Math.min(cb, cs);
    case 'lighten': return Math.max(cb, cs);
    case 'color-dodge': return cb === 0 ? 0 : cs >= 1 ? 1 : Math.min(1, cb / (1 - cs));
    case 'color-burn': return cb >= 1 ? 1 : cs === 0 ? 0 : 1 - Math.min(1, (1 - cb) / cs);
    case 'hard-light': return cs <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
    case 'soft-light': {
      if (cs <= 0.5) return cb - (1 - 2 * cs) * cb * (1 - cb);
      const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
      return cb + (2 * cs - 1) * (d - cb);
    }
    case 'difference': return Math.abs(cb - cs);
    case 'exclusion': return cb + cs - 2 * cb * cs;
    default: return cs;
  }
}

function lum(r: number, g: number, b: number): number {
  return 0.3 * r + 0.59 * g + 0.11 * b;
}

function clipColor(r: number, g: number, b: number): [number, number, number] {
  const l = lum(r, g, b);
  const n = Math.min(r, g, b);
  const x = Math.max(r, g, b);
  let rr = r;
  let gg = g;
  let bb = b;
  if (n < 0 && l > n) {
    rr = l + ((rr - l) * l) / (l - n);
    gg = l + ((gg - l) * l) / (l - n);
    bb = l + ((bb - l) * l) / (l - n);
  }
  if (x > 1 && x > l) {
    rr = l + ((rr - l) * (1 - l)) / (x - l);
    gg = l + ((gg - l) * (1 - l)) / (x - l);
    bb = l + ((bb - l) * (1 - l)) / (x - l);
  }
  return [clamp01(rr), clamp01(gg), clamp01(bb)];
}

function setLum(r: number, g: number, b: number, l: number): [number, number, number] {
  const d = l - lum(r, g, b);
  return clipColor(r + d, g + d, b + d);
}

function satOf(r: number, g: number, b: number): number {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function setSat(r: number, g: number, b: number, s: number): [number, number, number] {
  const arr: [number, number][] = [[0, r], [1, g], [2, b]];
  arr.sort((a, b2) => a[1] - b2[1]);
  const cmin = arr[0][1];
  const cmid = arr[1][1];
  const cmax = arr[2][1];
  const out = [0, 0, 0];
  if (cmax > cmin) {
    out[arr[1][0]] = ((cmid - cmin) * s) / (cmax - cmin);
    out[arr[2][0]] = s;
  } else {
    out[arr[1][0]] = 0;
    out[arr[2][0]] = 0;
  }
  out[arr[0][0]] = 0;
  return [out[0], out[1], out[2]];
}

function blendNonSeparable(
  cbR: number, cbG: number, cbB: number,
  csR: number, csG: number, csB: number,
  mode: BrushPaintBlendOp,
): [number, number, number] {
  switch (mode) {
    case 'hue': {
      const [r, g, b] = setSat(csR, csG, csB, satOf(cbR, cbG, cbB));
      return setLum(r, g, b, lum(cbR, cbG, cbB));
    }
    case 'saturation': {
      const [r, g, b] = setSat(cbR, cbG, cbB, satOf(csR, csG, csB));
      return setLum(r, g, b, lum(cbR, cbG, cbB));
    }
    case 'color':
      return setLum(csR, csG, csB, lum(cbR, cbG, cbB));
    case 'luminosity':
      return setLum(cbR, cbG, cbB, lum(csR, csG, csB));
    default:
      return [
        blendChannel(cbR, csR, mode),
        blendChannel(cbG, csG, mode),
        blendChannel(cbB, csB, mode),
      ];
  }
}

export function compositeBlendOp(
  dst: Uint8ClampedArray,
  idx: number,
  srcR: number,
  srcG: number,
  srcB: number,
  srcA: number,
  blendOp: BrushPaintBlendOp | undefined,
): void {
  if (!blendOp || blendOp === 'source-over') {
    compositeSourceOver(dst, idx, srcR, srcG, srcB, srcA);
    return;
  }
  if (blendOp === 'destination-out') {
    compositeDestinationOut(dst, idx, srcA);
    return;
  }
  if (blendOp === 'copy') {
    dst[idx] = Math.round(clamp01(srcR) * 255);
    dst[idx + 1] = Math.round(clamp01(srcG) * 255);
    dst[idx + 2] = Math.round(clamp01(srcB) * 255);
    dst[idx + 3] = Math.round(clamp01(srcA) * 255);
    return;
  }
  if (srcA <= 0) return;
  const dstA = dst[idx + 3] / 255;
  if (blendOp === 'lighter') {
    const outA = Math.min(1, srcA + dstA);
    if (outA <= 0) return;
    const dr = dst[idx] / 255;
    const dg = dst[idx + 1] / 255;
    const db = dst[idx + 2] / 255;
    dst[idx] = Math.round(clamp01((srcR * srcA + dr * dstA) / outA) * 255);
    dst[idx + 1] = Math.round(clamp01((srcG * srcA + dg * dstA) / outA) * 255);
    dst[idx + 2] = Math.round(clamp01((srcB * srcA + db * dstA) / outA) * 255);
    dst[idx + 3] = Math.round(outA * 255);
    return;
  }
  if (dstA <= 0) {
    compositeSourceOver(dst, idx, srcR, srcG, srcB, srcA);
    return;
  }
  const dr = dst[idx] / 255;
  const dg = dst[idx + 1] / 255;
  const db = dst[idx + 2] / 255;
  const [br, bg, bb] = blendNonSeparable(dr, dg, db, srcR, srcG, srcB, blendOp);
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  const wSrc = srcA * (1 - dstA);
  const wDst = dstA * (1 - srcA);
  const wMix = srcA * dstA;
  dst[idx] = Math.round(clamp01((wSrc * srcR + wDst * dr + wMix * br) / outA) * 255);
  dst[idx + 1] = Math.round(clamp01((wSrc * srcG + wDst * dg + wMix * bg) / outA) * 255);
  dst[idx + 2] = Math.round(clamp01((wSrc * srcB + wDst * db + wMix * bb) / outA) * 255);
  dst[idx + 3] = Math.round(outA * 255);
}

/**
 * Krita KoCompositeOpAlphaDarken (Creamy wrapper): accumulates dynamic per-dab
 * opacity & flow onto a wash stroke buffer without lowering already darker alpha
 * or exceeding averageOpacity/opacity ceilings.
 */
function compositeAlphaDarken(
  dst: Uint8ClampedArray,
  idx: number,
  srcR: number,
  srcG: number,
  srcB: number,
  mskAlpha: number,
  opacity: number,
  flow: number,
  averageOpacity: number,
): void {
  if (mskAlpha <= 0 || flow <= 0) return;
  const dstA = dst[idx + 3] / 255;
  const srcAlpha = mskAlpha * opacity;

  if (dstA > 0) {
    const dr = dst[idx] / 255;
    const dg = dst[idx + 1] / 255;
    const db = dst[idx + 2] / 255;
    dst[idx] = Math.round((dr + (srcR - dr) * srcAlpha) * 255);
    dst[idx + 1] = Math.round((dg + (srcG - dg) * srcAlpha) * 255);
    dst[idx + 2] = Math.round((db + (srcB - db) * srcAlpha) * 255);
  } else {
    dst[idx] = Math.round(srcR * 255);
    dst[idx + 1] = Math.round(srcG * 255);
    dst[idx + 2] = Math.round(srcB * 255);
  }

  let fullFlowAlpha: number;
  if (averageOpacity > opacity) {
    const reverseBlend = averageOpacity > 1e-6 ? Math.min(1, dstA / averageOpacity) : 1;
    fullFlowAlpha = averageOpacity > dstA
      ? srcAlpha + (averageOpacity - srcAlpha) * reverseBlend
      : dstA;
  } else {
    fullFlowAlpha = opacity > dstA
      ? dstA + (opacity - dstA) * mskAlpha
      : dstA;
  }

  const outA = flow >= 1 ? fullFlowAlpha : dstA + (fullFlowAlpha - dstA) * flow;
  dst[idx + 3] = Math.round(clamp01(outA) * 255);
}

export interface StampDabTransform {
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly scale?: number;
  readonly washOpacityScale?: number;
  readonly initialAvgOpacity?: number;
  readonly texturePixels?: DabTipPixels;
  readonly strokeSeed?: number;
  readonly blendOp?: BrushPaintBlendOp;
  readonly coverage?: Float32Array;
}

export function* smudgeFootprints(
  dabs: Float32Array, from: number, to: number, sheet: Pick<Rect, 'width' | 'height'>,
  preset: RasterBrushPresetBodyV1, options: DabRangeBoundsOptions,
): Generator<Omit<MaskedBlurDab, 'coverage'> & { index: number }> {
  const range = { ...options, minHeightPx: minDabHeightPx(preset) };
  for (let index = from; index < to; index++) {
    const at = index * DAB_STRIDE;
    if (!(dabs[at + DAB_OPACITY] * dabs[at + DAB_FLOW] > 0)) continue;
    const mask = clipDabBounds(dabRangeBounds(dabs, index, index + 1, preset.tip, range), sheet);
    if (!mask) continue;
    const kernelRadius = blurKernelRadius(dabs[at + DAB_SIZE], options.scale ?? 1);
    yield {
      index, mask, kernelRadius,
      left: Math.max(0, mask.x - kernelRadius),
      top: Math.max(0, mask.y - kernelRadius),
      right: Math.min(sheet.width, mask.x + mask.width + kernelRadius),
      bottom: Math.min(sheet.height, mask.y + mask.height + kernelRadius),
    };
  }
}

/** Include the filter's sampling halo around each tip. */
export function smudgeDabBounds(
  dabs: Float32Array, from: number, to: number, sheet: Pick<Rect, 'width' | 'height'>,
  preset: RasterBrushPresetBodyV1, options: DabRangeBoundsOptions = {},
): Rect | null {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const dab of smudgeFootprints(dabs, from, to, sheet, preset, options)) {
    left = Math.min(left, dab.left);
    top = Math.min(top, dab.top);
    right = Math.max(right, dab.right);
    bottom = Math.max(bottom, dab.bottom);
  }
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

function* smudgeDabs(
  dabs: Float32Array, from: number, to: number, sheet: Pick<Rect, 'width' | 'height'>,
  preset: RasterBrushPresetBodyV1, options: Canvas2DDabRenderOptions,
): Generator<MaskedBlurDab> {
  const { scale = 1, offsetX = 0, offsetY = 0 } = options;
  const maskBrush = preset.maskingBrush;
  const strokeMask = smudgeStrokeMask(sheet, preset, options);
  const unusedPixels = new Uint8ClampedArray(0);
  let coverage = new Float32Array(0);
  for (const { index, mask, ...sample } of smudgeFootprints(dabs, from, to, sheet, preset, options)) {
    yield {
      ...sample, mask,
      coverage() {
        const pixels = mask.width * mask.height;
        if (coverage.length < pixels) coverage = new Float32Array(pixels);
        else coverage.fill(0, 0, pixels);
        stampDabsIntoRgba(unusedPixels, mask.width, mask.height, dabs, index, index + 1, preset, [0, 0, 0], options.tipPixels,
          'build-up', false, {
            ...options, offsetX: offsetX - mask.x / scale, offsetY: offsetY - mask.y / scale, coverage,
          });
        if (maskBrush) {
          for (let y = 0; y < mask.height; y++) {
            for (let x = 0; x < mask.width; x++) {
              const index = y * mask.width + x;
              if (coverage[index] <= 0) continue;
              coverage[index] = applyMaskingCompositeOp(
                coverage[index], maskingAlphaAt(strokeMask, mask.x + x, mask.y + y), maskBrush.compositeOp,
              );
            }
          }
        }
        return coverage;
      },
    };
  }
}

interface StrokeMask {
  readonly rect: Rect;
  readonly pixels: Uint8ClampedArray;
}

function smudgeStrokeMask(
  sheet: Pick<Rect, 'width' | 'height'>, preset: RasterBrushPresetBodyV1, options: Canvas2DDabRenderOptions,
): StrokeMask | undefined {
  const maskPreset = preset.maskingBrush?.preset as RasterBrushPresetBodyV1 | undefined;
  const { maskingDabs, maskingCount = 0, maskingTipPixels, scale = 1, offsetX = 0, offsetY = 0 } = options;
  if (!maskPreset || !maskingDabs || maskingCount === 0) return;
  const rect = dabStreamBounds(maskingDabs, maskingCount, sheet, maskPreset.tip, {
    scale, offsetX, offsetY, minHeightPx: minDabHeightPx(maskPreset),
  });
  if (!rect) return;
  const pixels = new Uint8ClampedArray(rect.width * rect.height * 4);
  stampMaskingDabs(pixels, rect.width, rect.height, maskingDabs, maskingCount, maskPreset, maskingTipPixels, {
    scale, offsetX: offsetX - rect.x / scale, offsetY: offsetY - rect.y / scale,
  });
  return { rect, pixels };
}

function maskingAlphaAt(mask: StrokeMask | undefined, x: number, y: number): number {
  if (!mask) return 0;
  const { rect, pixels } = mask;
  const col = x - rect.x;
  const row = y - rect.y;
  if (col < 0 || row < 0 || col >= rect.width || row >= rect.height) return 0;
  return pixels[(row * rect.width + col) * 4 + 3] / 255;
}

export function stampDabsIntoRgba(
  dst: Uint8ClampedArray,
  width: number,
  height: number,
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  fgRgb: readonly [number, number, number],
  tipPixels: DabTipPixels | undefined,
  mode: 'build-up' | 'wash-accumulate' | 'wash-alpha-darken',
  erase: boolean,
  transform?: StampDabTransform,
): number {
  const fgR = fgRgb[0] / 255;
  const fgG = fgRgb[1] / 255;
  const fgB = fgRgb[2] / 255;
  const tip = preset.tip;
  const baseAspect = tip.kind === 'pipe' ? (tip.aspect ?? 1) : tip.aspect;
  const [anchorX, anchorY] = tip.anchor;
  const isLightnessMap = (tip.kind === 'bitmap' || tip.kind === 'pipe') && Boolean(tip.lightnessMap);
  const lightnessStr = (tip.kind === 'bitmap' || tip.kind === 'pipe') ? (tip.lightnessStrength ?? 1) : 1;
  const isColorAsMask = (tip.kind === 'bitmap' || tip.kind === 'pipe') && Boolean(tip.colorAsMask) && !isLightnessMap;
  const isRgbaColorMode = (tip.kind === 'bitmap' || tip.kind === 'pipe') && tip.colorMode === 'rgba' && !isColorAsMask && !isLightnessMap;
  const bitmapCoverage = tip.kind === 'procedural' ? undefined : bitmapDabCoverage(tip);
  const tipBrightness = (tip.kind === 'bitmap' || tip.kind === 'pipe') ? (tip.brightness ?? 0) : 0;
  const tipContrast = (tip.kind === 'bitmap' || tip.kind === 'pipe') ? (tip.contrast ?? 0) : 0;
  const hasTipAdjustment = Math.abs(tipBrightness) > 1e-6 || Math.abs(tipContrast) > 1e-6;
  const blendOp = transform?.blendOp;
  const frameCount = tip.kind === 'pipe' ? tip.frameCount : 1;
  const offsetX = transform?.offsetX ?? 0;
  const offsetY = transform?.offsetY ?? 0;
  const scale = transform?.scale ?? 1;
  const invScale = scale > 0 ? 1 / scale : 1;
  const minHeight = minDabHeightPx(preset);
  const washOpScale = transform?.washOpacityScale ?? 1;
  const maxCoverage = mode !== 'build-up' && preset.paint.washAccumulation === 'max';
  let avgOpacity = transform?.initialAvgOpacity ?? -1;

  const texCfg = preset.texture;
  const texMask = texCfg && texCfg.strength !== 0 && transform?.texturePixels
    ? preprocessKritaTextureMask(transform.texturePixels, texCfg)
    : null;
  const [texOffX, texOffY] = texCfg && texMask
    ? resolveTextureStrokeOffset(texCfg, texMask.width, texMask.height, transform?.strokeSeed ?? 0)
    : [0, 0];
  let sampleOffsets: Float64Array | undefined;
  const coverage = transform?.coverage;

  for (let i = fromIndex; i < toIndex; i++) {
    const o = i * DAB_STRIDE;
    const cx = (dabs[o + DAB_X] + offsetX) * scale;
    const cy = (dabs[o + DAB_Y] + offsetY) * scale;
    const size = dabs[o + DAB_SIZE] * scale;
    const dabOpacity = clamp01(dabs[o + DAB_OPACITY] * washOpScale);
    const dabFlow = dabs[o + DAB_FLOW];
    const texDynamics = dabs[o + DAB_TEX_STRENGTH] > 0 || preset.dynamics?.textureStrength
      ? dabs[o + DAB_TEX_STRENGTH]
      : 1;
    const texStrength = (texCfg?.strength ?? 1) * texDynamics;
    const angle = dabs[o + DAB_ANGLE];
    const pipeFrame = Math.round(dabs[o + DAB_PIPE_FRAME]);
    const hardness = dabs[o + DAB_HARDNESS];
    const aspect = dabs[o + DAB_ASPECT] > 0 ? dabs[o + DAB_ASPECT] : baseAspect;
    const softness = dabs[o + DAB_SOFTNESS] > 0 ? dabs[o + DAB_SOFTNESS] : 1;
    const rawSharp = dabs[o + DAB_SHARPNESS];
    const sharpActive = rawSharp >= 1 || preset.sharpness !== undefined;
    const sharpThreshold = rawSharp >= 1 ? rawSharp - 1 : (preset.sharpness?.threshold ?? 1);
    const sharpSoftness = preset.sharpness?.softness ?? 0;
    const mirrorFlags = Math.round(dabs[o + DAB_MIRROR_FLAGS]);
    const effAnchorX = (mirrorFlags & 1) ? 1 - anchorX : anchorX;
    const effAnchorY = (mirrorFlags & 2) ? 1 - anchorY : anchorY;
    const noiseSeed = dabs[o + DAB_NOISE_SEED];
    const hueDelta = dabs[o + DAB_HUE_DELTA];
    const satDelta = dabs[o + DAB_SAT_DELTA];
    const valDelta = dabs[o + DAB_VAL_DELTA];
    const darkenDelta = dabs[o + DAB_DARKEN];
    const hasDabColorAdj = hueDelta !== 0 || satDelta !== 0 || valDelta !== 0 || darkenDelta !== 0;
    const [dabR, dabG, dabB] = hasDabColorAdj
      ? applyDabColorAdjust(fgR, fgG, fgB, hueDelta, satDelta, valDelta, darkenDelta)
      : [fgR, fgG, fgB];

    if (mode === 'wash-alpha-darken') {
      avgOpacity = avgOpacity < 0 ? dabOpacity : avgOpacity + 0.5 * (dabOpacity - avgOpacity);
    }

    // Exact build-up vs wash equations:
    // - build-up uses `dabFlow * dabOpacity`
    // - flat-opacity wash accumulates in stroke buffer using `dabFlow` only (constant `paint.opacity` applied once later)
    // - dynamic-opacity wash uses Krita ALPHA_DARKEN with per-dab `dabOpacity`, `averageOpacity`, `dabFlow`
    const alphaScale = mode === 'wash-accumulate' ? dabFlow : dabFlow * dabOpacity;
    if ((mode === 'wash-alpha-darken' ? (dabFlow <= 0 || dabOpacity <= 0) : alphaScale <= 0) || size <= 0) continue;

    const widthPx = size;
    const heightPx = Math.max(minHeight * scale, size * aspect);
    const halfW = widthPx * 0.5;
    const halfH = heightPx * 0.5;
    const cos = Math.cos(-angle);
    const sin = Math.sin(-angle);
    const effectiveSpikes = tip.kind === 'procedural' && (tip.spikes ?? 2) > 2 ? 1 : aspect;
    const footprint = dabFootprintBounds(cx, cy, size, angle, effectiveSpikes, effAnchorX, effAnchorY, 1, 1, minHeight * scale);

    const minX = Math.max(0, Math.floor(footprint.left));
    const maxX = Math.min(width - 1, Math.ceil(footprint.right));
    const minY = Math.max(0, Math.floor(footprint.top));
    const maxY = Math.min(height - 1, Math.ceil(footprint.bottom));

    const noiseOriginX = Math.round(cx);
    const noiseOriginY = Math.round(cy);
    const hasMaskNoise = tip.kind === 'procedural' && ((tip.density !== undefined && tip.density < 1) || (tip.randomness !== undefined && tip.randomness > 0));
    const extProc = tip.kind === 'procedural' && usesExtendedProceduralMask(tip, softness);
    const supersample = tip.kind === 'procedural' && extProc && needsKritaMaskSupersampling(tip, widthPx, heightPx);
    // A hard edge or a narrow falloff needs pixel coverage. A wide gradient
    // already changes smoothly between pixel centers.
    const falloffWidth = Math.min(halfW, halfH) * (1 - hardness);
    const sampleBasicMask = tip.kind === 'procedural' && tip.antiAlias && !extProc && !sharpActive && falloffWidth < 6;
    const pixelSamples = sampleBasicMask ? (sampleOffsets ??= new Float64Array(PROCEDURAL_FINE_OFFSETS.length ** 2 * 2)) : undefined;
    let pixelReach = 0;
    let sampleCount = 0;
    if (pixelSamples && tip.kind === 'procedural') {
      const offsets = falloffWidth < 2 ? PROCEDURAL_FINE_OFFSETS : PROCEDURAL_COARSE_OFFSETS;
      const sx = (mirrorFlags & 1 ? -1 : 1) / halfW;
      const sy = (mirrorFlags & 2 ? -1 : 1) / halfH;
      let index = 0;
      for (const y of offsets) {
        for (const x of offsets) {
          pixelSamples[index++] = (x * cos - y * sin) * sx;
          pixelSamples[index++] = (x * sin + y * cos) * sy;
        }
      }
      sampleCount = index / 2;
      const halfPixel = (Math.abs(cos) + Math.abs(sin)) * 0.5;
      pixelReach = proceduralDistance(halfPixel / halfW, halfPixel / halfH, tip.shape);
    }
    const skipOutsideTip = !pixelSamples && !(tip.kind === 'procedural' && (tip.spikes ?? 2) > 2);

    for (let py = minY; py <= maxY; py++) {
      const dy = py + 0.5 - cy;
      for (let px = minX; px <= maxX; px++) {
        const dx = px + 0.5 - cx;
        let rx = dx * cos - dy * sin;
        let ry = dx * sin + dy * cos;
        if (mirrorFlags & 1) rx = -rx;
        if (mirrorFlags & 2) ry = -ry;

        const u = rx / (halfW * 2) + anchorX;
        const v = ry / (halfH * 2) + anchorY;
        if (skipOutsideTip && (u < 0 || u > 1 || v < 0 || v > 1)) continue;

        let sr = dabR;
        let sg = dabG;
        let sb = dabB;
        let tipAlpha = 0;

        if (tip.kind === 'procedural') {
          if (extProc) {
            const locX = (u - 0.5) * widthPx;
            const locY = (v - 0.5) * heightPx;
            tipAlpha = sampleKritaPixelMaskAlpha(locX, locY, widthPx, heightPx, tip, softness, supersample);
          } else {
            const nx = u * 2 - 1;
            const ny = v * 2 - 1;
            tipAlpha = pixelSamples
              ? sampleProceduralPixelAlpha(nx, ny, tip.shape, hardness, pixelSamples, sampleCount, pixelReach)
              : sampleProceduralAlpha(nx, ny, tip.shape, hardness);
          }
          if (hasMaskNoise && tipAlpha > 0) {
            const nxNoise = Math.round(px) - noiseOriginX;
            const nyNoise = Math.round(py) - noiseOriginY;
            const randCoeff = tip.randomness ?? 0;
            if (randCoeff > 0) {
              tipAlpha *= (1 - randCoeff) + randCoeff * hashDabNoise01(noiseSeed, nxNoise, nyNoise, 0);
            }
            const density = tip.density ?? 1;
            if (density < 1 && hashDabNoise01(noiseSeed, nxNoise, nyNoise, 1) > density) {
              tipAlpha = 0;
            }
          }
        } else if (tipPixels) {
          const [tr, tg, tb, ta] = sampleTipPixel(tipPixels, u, v, pipeFrame, frameCount, tip.antiAlias, isRgbaColorMode);
          tipAlpha = bitmapCoverage!(tr, tg, tb, ta);
          if (isLightnessMap) {
            const rawGray = Math.round(0.299 * tr + 0.587 * tg + 0.114 * tb);
            const adjGray = hasTipAdjustment ? adjustTipLuma(rawGray, tipBrightness, tipContrast) : rawGray;
            const luma = adjGray / 255;
            const mod = (baseC: number): number => (luma <= 0.5 ? baseC * (2 * luma) : baseC + (1 - baseC) * (2 * (luma - 0.5)));
            sr = dabR * (1 - lightnessStr) + mod(dabR) * lightnessStr;
            sg = dabG * (1 - lightnessStr) + mod(dabG) * lightnessStr;
            sb = dabB * (1 - lightnessStr) + mod(dabB) * lightnessStr;
          } else if (isRgbaColorMode) {
            let rr = tr / 255;
            let gg = tg / 255;
            let bb = tb / 255;
            if (hasDabColorAdj) {
              [rr, gg, bb] = applyDabColorAdjust(rr, gg, bb, hueDelta, satDelta, valDelta, darkenDelta);
            }
            sr = rr;
            sg = gg;
            sb = bb;
          }
        } else {
          // Fallback soft circle if bitmap tip asset is unavailable
          const nx = u * 2 - 1;
          const ny = v * 2 - 1;
          tipAlpha = sampleProceduralAlpha(nx, ny, 'circle', 0.5);
        }

        if (sharpActive) {
          tipAlpha = applySharpnessThreshold(tipAlpha, sharpThreshold, sharpSoftness);
        }

        if (texCfg && texMask && tipAlpha > 0 && (texCfg.strength === undefined || texStrength > 0)) {
          const sheetX = Math.floor(px * invScale - offsetX) + texOffX;
          const sheetY = Math.floor(py * invScale - offsetY) + texOffY;
          const tx = ((sheetX % texMask.width) + texMask.width) % texMask.width;
          const ty = ((sheetY % texMask.height) + texMask.height) % texMask.height;
          const texV = texMask.alpha[ty * texMask.width + tx];
          if (texCfg.mode === 'lightness') {
            const lightFactor = 1 - texStrength + texStrength * texV;
            sr = clamp01(sr * lightFactor);
            sg = clamp01(sg * lightFactor);
            sb = clamp01(sb * lightFactor);
          } else {
            tipAlpha = applyKritaTextureBlend(tipAlpha, texV, texCfg.mode, texStrength, Boolean(texCfg.softTexturing));
          }
        }

        const idx = (py * width + px) * 4;
        if (maxCoverage) {
          const coverage = Math.round(255 * clamp01(tipAlpha * alphaScale));
          if (coverage > dst[idx + 3]) {
            dst[idx] = sr * 255;
            dst[idx + 1] = sg * 255;
            dst[idx + 2] = sb * 255;
            dst[idx + 3] = coverage;
          }
          continue;
        }
        if (mode === 'wash-alpha-darken') {
          compositeAlphaDarken(dst, idx, sr, sg, sb, tipAlpha, dabOpacity, dabFlow, avgOpacity);
          continue;
        }

        const effectiveAlpha = tipAlpha * alphaScale;
        if (effectiveAlpha <= 0) continue;

        if (coverage) {
          coverage[idx / 4] = clamp01(effectiveAlpha);
        } else if (erase) {
          compositeDestinationOut(dst, idx, effectiveAlpha);
        } else {
          compositeBlendOp(dst, idx, sr, sg, sb, effectiveAlpha, blendOp);
        }
      }
    }
  }
  return avgOpacity;
}

function stampMaskingDabs(
  pixels: Uint8ClampedArray, width: number, height: number, dabs: Float32Array, count: number,
  preset: RasterBrushPresetBodyV1, tipPixels: DabTipPixels | undefined,
  transform: Pick<StampDabTransform, 'offsetX' | 'offsetY' | 'scale'>,
): void {
  const mode = preset.paint.mode === 'wash'
    ? (hasDynamicWashOpacity(preset) ? 'wash-alpha-darken' : 'wash-accumulate')
    : 'build-up';
  stampDabsIntoRgba(pixels, width, height, dabs, 0, count, preset, [0, 0, 0], tipPixels, mode, false, transform);
}

function renderMaskedStrokePass(
  target: Uint8ClampedArray,
  width: number,
  height: number,
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  fgRgb: readonly [number, number, number],
  tipPixels: DabTipPixels | undefined,
  erase: boolean,
  mainTransform: StampDabTransform,
  extra: DabRenderExtraAssets,
  maskOpts?: { readonly washOpacityOverride?: number },
): void {
  const maskCfg = preset.maskingBrush!;
  const dynWash = hasDynamicWashOpacity(preset);
  const mainScratch = new Uint8ClampedArray(width * height * 4);
  if (preset.paint.mode === 'wash') {
    if (dynWash) {
      const washOpacityScale = maskOpts?.washOpacityOverride !== undefined
        ? maskOpts.washOpacityOverride / Math.max(1e-4, preset.paint.opacity)
        : 1;
      stampDabsIntoRgba(mainScratch, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'wash-alpha-darken', false, {
        ...mainTransform,
        blendOp: undefined,
        washOpacityScale,
      });
    } else {
      stampDabsIntoRgba(mainScratch, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'wash-accumulate', false, {
        ...mainTransform,
        blendOp: undefined,
      });
    }
  } else {
    stampDabsIntoRgba(mainScratch, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'build-up', false, {
      ...mainTransform,
      blendOp: undefined,
    });
  }

  const maskScratch = new Uint8ClampedArray(width * height * 4);
  const maskPreset = maskCfg.preset as RasterBrushPresetBodyV1;
  stampMaskingDabs(
    maskScratch,
    width,
    height,
    extra.maskingDabs!,
    extra.maskingCount!,
    maskPreset,
    extra.maskingTipPixels,
    {
      offsetX: mainTransform.offsetX,
      offsetY: mainTransform.offsetY,
      scale: mainTransform.scale,
    },
  );

  const strokeOpacity = preset.paint.mode === 'wash' && !dynWash
    ? (maskOpts?.washOpacityOverride ?? preset.paint.opacity)
    : 1;
  const len = width * height * 4;
  for (let idx = 0; idx < len; idx += 4) {
    const baseA = (mainScratch[idx + 3] / 255) * strokeOpacity;
    if (baseA <= 0) continue;
    const maskA = maskScratch[idx + 3] / 255;
    const finalA = applyMaskingCompositeOp(baseA, maskA, maskCfg.compositeOp);
    if (finalA <= 0) continue;
    if (erase) {
      compositeDestinationOut(target, idx, finalA);
    } else {
      compositeBlendOp(target, idx, mainScratch[idx] / 255, mainScratch[idx + 1] / 255, mainScratch[idx + 2] / 255, finalA, mainTransform.blendOp);
    }
  }
}

function renderWashStrokePass(
  target: Uint8ClampedArray,
  width: number,
  height: number,
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  fgRgb: readonly [number, number, number],
  tipPixels: DabTipPixels | undefined,
  erase: boolean,
  transform?: StampDabTransform,
  washOpacityOverride?: number,
): void {
  const dynWash = hasDynamicWashOpacity(preset);
  const scratch = new Uint8ClampedArray(width * height * 4);
  if (dynWash) {
    const washOpacityScale = washOpacityOverride !== undefined
      ? washOpacityOverride / Math.max(1e-4, preset.paint.opacity)
      : 1;
    stampDabsIntoRgba(scratch, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'wash-alpha-darken', false, {
      ...transform,
      blendOp: undefined,
      washOpacityScale,
    });
  } else {
    stampDabsIntoRgba(scratch, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'wash-accumulate', false, {
      ...transform,
      blendOp: undefined,
    });
  }

  const strokeOpacity = dynWash ? 1 : (washOpacityOverride ?? preset.paint.opacity);
  const len = width * height * 4;
  for (let idx = 0; idx < len; idx += 4) {
    const a = (scratch[idx + 3] / 255) * strokeOpacity;
    if (a <= 0) continue;
    if (erase) {
      compositeDestinationOut(target, idx, a);
    } else {
      compositeBlendOp(target, idx, scratch[idx] / 255, scratch[idx + 1] / 255, scratch[idx + 2] / 255, a, transform?.blendOp);
    }
  }
}

export function blurColorDeposit(preset: RasterBrushPresetBodyV1, color: string): BlurColorDeposit | undefined {
  const amount = preset.paint.blurColor ?? 0;
  return amount > 0 ? { rgb: parseHexColor(color), amount, dynamic: Boolean(preset.dynamics?.blurColor) } : undefined;
}

export function renderBlurDabsToRgba(
  target: Uint8ClampedArray, width: number, height: number, dabs: Float32Array, fromIndex: number, toIndex: number,
  preset: RasterBrushPresetBodyV1, color: string, options?: Canvas2DDabRenderOptions,
): boolean {
  return blurRgbaDabs(target, width, height, dabs, fromIndex, toIndex, blurColorDeposit(preset, color), options);
}

export function renderSmudgeDabsToRgba(
  target: Uint8ClampedArray, width: number, height: number, dabs: Float32Array, fromIndex: number, toIndex: number,
  preset: RasterBrushPresetBodyV1, options: Canvas2DDabRenderOptions = {},
): boolean {
  return blurRgbaSamples(target, width, height, smudgeDabs(dabs, fromIndex, toIndex, { width, height }, preset, options));
}

/**
 * Pixel-exact software RGBA dab renderer implementing the canonical equations
 * for `build-up`, `wash`, `normal` (`paint.blendOp` / `source-over`),
 * `erase` (`destination-out`), and `blur` (local filtering of target pixels).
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
  extra?: DabRenderExtraAssets & Pick<Canvas2DDabRenderOptions, 'offsetX' | 'offsetY'>,
): void {
  if (extra?.smudge) {
    renderSmudgeDabsToRgba(target, width, height, dabs, fromIndex, toIndex, preset, { ...extra, tipPixels });
    return;
  }
  if (preset.paint.op === 'blur') {
    renderBlurDabsToRgba(target, width, height, dabs, fromIndex, toIndex, preset, color, extra);
    return;
  }
  const fgRgb = parseHexColor(color);
  const erase = preset.paint.op === 'erase';
  const blendOp = erase ? 'destination-out' : preset.paint.blendOp;
  const transform = { offsetX: extra?.offsetX, offsetY: extra?.offsetY,
    texturePixels: extra?.texturePixels, strokeSeed: extra?.strokeSeed, blendOp };

  if (preset.maskingBrush && extra?.maskingDabs && (extra.maskingCount ?? 0) > 0) {
    renderMaskedStrokePass(
      target,
      width,
      height,
      dabs,
      fromIndex,
      toIndex,
      preset,
      fgRgb,
      tipPixels,
      erase,
      transform,
      extra,
      { washOpacityOverride },
    );
    return;
  }

  if (preset.paint.mode === 'build-up') {
    stampDabsIntoRgba(target, width, height, dabs, fromIndex, toIndex, preset, fgRgb, tipPixels, 'build-up', erase, transform);
    return;
  }

  renderWashStrokePass(
    target,
    width,
    height,
    dabs,
    fromIndex,
    toIndex,
    preset,
    fgRgb,
    tipPixels,
    erase,
    transform,
    washOpacityOverride,
  );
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
  sharpThreshold?: number,
  sharpSoftness?: number,
): HTMLCanvasElement | OffscreenCanvas {
  const sharpKey = sharpThreshold !== undefined
    ? `:s${Math.round(clamp01(sharpThreshold) * 255)}:${Math.round(sharpSoftness ?? 0)}`
    : '';
  const key = `bmp:${assetHash}:${frameIndex}/${frameCount}:${colorMode}:${eraseMask ? 'mask' : color}${sharpKey}`;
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
      let a = src[si + 3];
      if (sharpThreshold !== undefined) {
        a = Math.round(applySharpnessThreshold(a / 255, sharpThreshold, sharpSoftness ?? 0) * 255);
      }
      if (colorMode === 'rgba' && !eraseMask) {
        dst[di] = src[si];
        dst[di + 1] = src[si + 1];
        dst[di + 2] = src[si + 2];
        dst[di + 3] = a;
      } else {
        dst[di] = fgR;
        dst[di + 1] = fgG;
        dst[di + 2] = fgB;
        dst[di + 3] = a;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return cacheStamp(key, canvas);
}

function buildKritaProceduralStamp(
  tip: ProceduralBrushTipV1,
  targetW: number,
  targetH: number,
  softness: number,
  color: string,
  eraseMask: boolean,
  noiseSeed: number,
  sharpThreshold?: number,
  sharpSoftness?: number,
  angleRad = 0,
): HTMLCanvasElement | OffscreenCanvas {
  const rotated = isNonZeroAngle(angleRad);
  const roundedW = Math.max(1, Math.round(targetW));
  const roundedH = Math.max(1, Math.round(targetH));
  const angleKey = Math.round(angleRad * 1000);
  const stampAngle = angleKey / 1000;
  const rotatedSize = rotated ? rotatedStampSize(roundedW, roundedH, stampAngle) : null;
  const fullW = rotatedSize?.width ?? roundedW;
  const fullH = rotatedSize?.height ?? roundedH;
  const stampScale = rotated ? Math.min(1, MAX_PROCEDURAL_STAMP_SIDE / Math.max(fullW, fullH)) : 1;
  const cos = rotated ? Math.cos(-stampAngle) : 1;
  const sin = rotated ? Math.sin(-stampAngle) : 0;
  const w = Math.max(1, Math.min(MAX_PROCEDURAL_STAMP_SIDE, Math.round(fullW * stampScale)));
  const h = Math.max(1, Math.min(MAX_PROCEDURAL_STAMP_SIDE, Math.round(fullH * stampScale)));
  const sampleStepX = rotated ? fullW / w : 1;
  const sampleStepY = rotated ? fullH / h : 1;
  const sampleW = rotated ? roundedW : w;
  const sampleH = rotated ? roundedH : h;
  const hasNoise = (tip.density !== undefined && tip.density < 1) || (tip.randomness !== undefined && tip.randomness > 0);
  const softKey = Math.round(clamp01(softness) * 100);
  const tol = sharpThreshold === undefined ? undefined : sharpnessCutoff(sharpThreshold);
  const lowTol = tol === undefined ? 0 : sharpnessLowCutoff(tol, sharpSoftness ?? 0);
  const sharpKey = tol === undefined ? '' : `:s${tol}:${lowTol}`;
  // Baked masks must sample the same quantized parameters used to identify them.
  const maskSoftness = rotated ? softKey / 100 : softness;
  const softCurveKey = tip.softnessCurve
    ? `:sc${tip.softnessCurve.map((p) => p.join(',')).join(';')}`
    : '';
  const rotKey = rotated ? `:r${roundedW}x${roundedH}:a${angleKey}` : '';
  const key = hasNoise
    ? `krita:${tip.shape}:${tip.falloff ?? 'default'}:${w}x${h}:${softKey}:${softCurveKey}:${noiseSeed}:${eraseMask ? 'mask' : color}${sharpKey}${rotKey}`
    : `krita:${tip.shape}:${tip.falloff ?? 'default'}:${w}x${h}:${softKey}:${softCurveKey}:${tip.fadeX ?? tip.hardness}:${tip.fadeY ?? tip.hardness}:${tip.spikes ?? 2}:${tip.antiAlias}:${eraseMask ? 'mask' : color}${sharpKey}${rotKey}`;
  const hit = stampCache.get(key);
  if (hit) {
    stampCache.delete(key);
    stampCache.set(key, hit);
    return hit;
  }

  const canvas = createStampCanvas(w, h);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return canvas;
  const img = ctx.createImageData(w, h);
  const [r, g, b] = eraseMask ? [0, 0, 0] : parseHexColor(color);
  const data = img.data;
  const supersample = needsKritaMaskSupersampling(tip, sampleW, sampleH) ? 3 : 1;
  const invSS = 1 / supersample;
  const stampNoiseOriginX = Math.round(w * 0.5);
  const stampNoiseOriginY = Math.round(h * 0.5);

  for (let y = 0; y < h; y++) {
    const dy = (y + 0.5 - h * 0.5) * sampleStepY;
    for (let x = 0; x < w; x++) {
      const dx = (x + 0.5 - w * 0.5) * sampleStepX;
      let a = 0;
      if (supersample === 1) {
        const locX = rotated ? dx * cos - dy * sin : dx;
        const locY = rotated ? dx * sin + dy * cos : dy;
        a = sampleKritaMaskAlpha(locX, locY, sampleW, sampleH, tip, maskSoftness);
      } else {
        for (let sy = 0; sy < supersample; sy++) {
          for (let sx = 0; sx < supersample; sx++) {
            const sdx = dx + (sx - 1) * invSS * sampleStepX;
            const sdy = dy + (sy - 1) * invSS * sampleStepY;
            const locX = rotated ? sdx * cos - sdy * sin : sdx;
            const locY = rotated ? sdx * sin + sdy * cos : sdy;
            a += sampleKritaMaskAlpha(locX, locY, sampleW, sampleH, tip, maskSoftness);
          }
        }
        a /= supersample * supersample;
      }
      if (hasNoise && a > 0) {
        const nxNoise = x - stampNoiseOriginX;
        const nyNoise = y - stampNoiseOriginY;
        const randCoeff = tip.randomness ?? 0;
        if (randCoeff > 0) a *= (1 - randCoeff) + randCoeff * hashDabNoise01(noiseSeed, nxNoise, nyNoise, 0);
        const density = tip.density ?? 1;
        if (density < 1 && hashDabNoise01(noiseSeed, nxNoise, nyNoise, 1) > density) a = 0;
      }
      if (tol !== undefined) {
        a = applySharpnessCutoffs(a, tol, lowTol);
      }
      if (a <= 0) continue;
      const idx = (y * w + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return hasNoise ? canvas : cacheStamp(key, canvas);
}

function hashDabNoise01(seed: number, ix: number, iy: number, channel: number): number {
  let h = (seed | 0) ^ Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iy | 0, 0x165667b1) ^ Math.imul(channel | 0, 0x9e3779b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const MASKED_TILE_SIZE = 128;

interface MaskedTileEntry {
  main: Uint8ClampedArray | null;
  mask: Uint8ClampedArray | null;
}

interface MaskedLiveState {
  width: number;
  height: number;
  tileCols: number;
  presetRef: RasterBrushPresetBodyV1;
  color: string;
  offsetX: number;
  offsetY: number;
  scale: number;
  strokeSeed: number;
  washOpacityOverride: number | undefined;
  tiles: Map<number, MaskedTileEntry>;
  evictedTiles: Set<number>;
  totalBytes: number;
  mainCount: number;
  maskCount: number;
  mainAvgOpacity: number;
  maskAvgOpacity: number;
}

const maskedLiveStates = new WeakMap<object, MaskedLiveState>();

/** Releases any retained tiled masked-live scratch buffers associated with `ctx`. */
export function releaseMaskedLiveScratch(ctx: object | undefined): void {
  if (!ctx) return;
  const state = maskedLiveStates.get(ctx);
  if (state) {
    state.tiles.clear();
    state.evictedTiles.clear();
    state.totalBytes = 0;
    maskedLiveStates.delete(ctx);
  }
}

/** Returns total retained sparse-tile bytes held for `ctx` (for diagnostics/tests). */
export function getMaskedLiveScratchBytes(ctx: object | undefined): number {
  if (!ctx) return 0;
  return maskedLiveStates.get(ctx)?.totalBytes ?? 0;
}

function tileMapBounds(
  tiles: Map<number, MaskedTileEntry>,
  evicted: Set<number>,
  tileCols: number,
  canvasW: number,
  canvasH: number,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  let minTx = Infinity;
  let minTy = Infinity;
  let maxTx = -Infinity;
  let maxTy = -Infinity;
  const scan = (keys: Iterable<number>) => {
    for (const key of keys) {
      const tx = key % tileCols;
      const ty = Math.floor(key / tileCols);
      if (tx < minTx) minTx = tx;
      if (tx > maxTx) maxTx = tx;
      if (ty < minTy) minTy = ty;
      if (ty > maxTy) maxTy = ty;
    }
  };
  scan(tiles.keys());
  scan(evicted);
  if (!Number.isFinite(minTx)) return null;
  const x = minTx * MASKED_TILE_SIZE;
  const y = minTy * MASKED_TILE_SIZE;
  const right = Math.min(canvasW, (maxTx + 1) * MASKED_TILE_SIZE);
  const bottom = Math.min(canvasH, (maxTy + 1) * MASKED_TILE_SIZE);
  return { x, y, width: right - x, height: bottom - y };
}

function unionRects(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null,
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  if (!a) return b;
  if (!b) return a;
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function advanceAvgOpacity(
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  prevAvg: number,
  washOpScale: number,
): number {
  let avg = prevAvg;
  for (let i = fromIndex; i < toIndex; i++) {
    const op = clamp01(dabs[i * DAB_STRIDE + DAB_OPACITY] * washOpScale);
    avg = avg < 0 ? op : avg + 0.5 * (op - avg);
  }
  return avg;
}

function evictLruTiles(state: MaskedLiveState, needBytes: number, maxBytes: number, keepKey?: number): void {
  if (state.totalBytes + needBytes <= maxBytes) return;
  for (const [oldKey, oldEntry] of state.tiles) {
    if (oldKey === keepKey) continue;
    if (oldEntry.main) state.totalBytes -= oldEntry.main.byteLength;
    if (oldEntry.mask) state.totalBytes -= oldEntry.mask.byteLength;
    state.tiles.delete(oldKey);
    state.evictedTiles.add(oldKey);
    if (state.totalBytes + needBytes <= maxBytes) return;
  }
}

function replayTileHistory(
  tileBuf: Uint8ClampedArray,
  tileX: number,
  tileY: number,
  tileW: number,
  tileH: number,
  dabs: Float32Array,
  dabCount: number,
  dabPreset: RasterBrushPresetBodyV1,
  fgRgb: readonly [number, number, number],
  tipPixels: DabTipPixels | undefined,
  stampMode: 'build-up' | 'wash-accumulate' | 'wash-alpha-darken',
  washOpacityScale: number,
  texturePixels: DabTipPixels | undefined,
  offsetX: number,
  offsetY: number,
  scale: number,
  strokeSeed: number,
): void {
  const invScale = scale > 0 ? 1 / scale : 1;
  const minHeightPx = minDabHeightPx(dabPreset);
  let runningAvg = -1;
  for (let i = 0; i < dabCount; i++) {
    const bounds = dabRangeBounds(dabs, i, i + 1, dabPreset.tip, { offsetX, offsetY, scale, margin: 2, minHeightPx });
    if (
      bounds
      && bounds.x + bounds.width > tileX
      && bounds.x < tileX + tileW
      && bounds.y + bounds.height > tileY
      && bounds.y < tileY + tileH
    ) {
      stampDabsIntoRgba(
        tileBuf,
        tileW,
        tileH,
        dabs,
        i,
        i + 1,
        dabPreset,
        fgRgb,
        tipPixels,
        stampMode,
        false,
        {
          offsetX: offsetX - tileX * invScale,
          offsetY: offsetY - tileY * invScale,
          scale,
          initialAvgOpacity: runningAvg,
          washOpacityScale,
          texturePixels,
          strokeSeed,
          blendOp: undefined,
        },
      );
    }
    if (stampMode === 'wash-alpha-darken') {
      runningAvg = advanceAvgOpacity(dabs, i, i + 1, runningAvg, washOpacityScale);
    }
  }
}

interface TileRestoreSpec {
  readonly mainDabs: Float32Array;
  readonly mainCount: number;
  readonly mainPreset: RasterBrushPresetBodyV1;
  readonly mainTipPixels: DabTipPixels | undefined;
  readonly mainMode: 'build-up' | 'wash-accumulate' | 'wash-alpha-darken';
  readonly mainWashScale: number;
  readonly mainTexturePixels: DabTipPixels | undefined;
  readonly maskDabs: Float32Array;
  readonly maskCount: number;
  readonly maskPreset: RasterBrushPresetBodyV1;
  readonly maskTipPixels: DabTipPixels | undefined;
  readonly maskMode: 'build-up' | 'wash-accumulate' | 'wash-alpha-darken';
  readonly fgRgb: readonly [number, number, number];
}

function ensureLiveTile(
  state: MaskedLiveState,
  tileKey: number,
  tileX: number,
  tileY: number,
  tileW: number,
  tileH: number,
  channel: 'main' | 'mask',
  activeCount: number,
  restore: TileRestoreSpec,
  maxBytes: number,
): MaskedTileEntry {
  const byteLen = tileW * tileH * 4;
  const existing = state.tiles.get(tileKey);
  if (existing) {
    state.tiles.delete(tileKey);
    state.tiles.set(tileKey, existing);
    if (!existing[channel]) {
      evictLruTiles(state, byteLen, maxBytes, tileKey);
      existing[channel] = new Uint8ClampedArray(byteLen);
      state.totalBytes += byteLen;
    }
    return existing;
  }

  if (state.evictedTiles.has(tileKey)) {
    evictLruTiles(state, byteLen * 2, maxBytes);
    const main = new Uint8ClampedArray(byteLen);
    const mask = new Uint8ClampedArray(byteLen);
    state.evictedTiles.delete(tileKey);
    const mainReplayCount = channel === 'main' ? activeCount : restore.mainCount;
    const maskReplayCount = channel === 'mask' ? activeCount : restore.maskCount;
    replayTileHistory(
      main,
      tileX,
      tileY,
      tileW,
      tileH,
      restore.mainDabs,
      mainReplayCount,
      restore.mainPreset,
      restore.fgRgb,
      restore.mainTipPixels,
      restore.mainMode,
      restore.mainWashScale,
      restore.mainTexturePixels,
      state.offsetX,
      state.offsetY,
      state.scale,
      state.strokeSeed,
    );
    replayTileHistory(
      mask,
      tileX,
      tileY,
      tileW,
      tileH,
      restore.maskDabs,
      maskReplayCount,
      restore.maskPreset,
      restore.fgRgb,
      restore.maskTipPixels,
      restore.maskMode,
      1,
      undefined,
      state.offsetX,
      state.offsetY,
      state.scale,
      state.strokeSeed,
    );
    const restored: MaskedTileEntry = { main, mask };
    state.tiles.set(tileKey, restored);
    state.totalBytes += byteLen * 2;
    return restored;
  }

  evictLruTiles(state, byteLen, maxBytes);
  const created: MaskedTileEntry = {
    main: channel === 'main' ? new Uint8ClampedArray(byteLen) : null,
    mask: channel === 'mask' ? new Uint8ClampedArray(byteLen) : null,
  };
  state.tiles.set(tileKey, created);
  state.totalBytes += byteLen;
  return created;
}

function stampRangeIntoTiles(
  state: MaskedLiveState,
  channel: 'main' | 'mask',
  dabs: Float32Array,
  rangeStart: number,
  rangeEnd: number,
  dabPreset: RasterBrushPresetBodyV1,
  tipPixels: DabTipPixels | undefined,
  stampMode: 'build-up' | 'wash-accumulate' | 'wash-alpha-darken',
  initialAvgOpacity: number,
  washOpacityScale: number,
  texturePixels: DabTipPixels | undefined,
  restore: TileRestoreSpec,
  maxBytes: number,
): number {
  const { width: canvasW, height: canvasH, tileCols, offsetX, offsetY, scale, strokeSeed } = state;
  const invScale = scale > 0 ? 1 / scale : 1;
  const minHeightPx = minDabHeightPx(dabPreset);
  let runningAvg = initialAvgOpacity;
  for (let i = rangeStart; i < rangeEnd; i++) {
    const bounds = dabRangeBounds(dabs, i, i + 1, dabPreset.tip, { offsetX, offsetY, scale, margin: 2, minHeightPx });
    if (bounds) {
      const bx0 = Math.max(0, Math.floor(bounds.x));
      const by0 = Math.max(0, Math.floor(bounds.y));
      const bx1 = Math.min(canvasW, Math.ceil(bounds.x + bounds.width));
      const by1 = Math.min(canvasH, Math.ceil(bounds.y + bounds.height));
      if (bx1 > bx0 && by1 > by0) {
        const tx0 = Math.floor(bx0 / MASKED_TILE_SIZE);
        const tx1 = Math.floor((bx1 - 1) / MASKED_TILE_SIZE);
        const ty0 = Math.floor(by0 / MASKED_TILE_SIZE);
        const ty1 = Math.floor((by1 - 1) / MASKED_TILE_SIZE);
        for (let ty = ty0; ty <= ty1; ty++) {
          const tileY = ty * MASKED_TILE_SIZE;
          const tileH = Math.min(MASKED_TILE_SIZE, canvasH - tileY);
          for (let tx = tx0; tx <= tx1; tx++) {
            const tileX = tx * MASKED_TILE_SIZE;
            const tileW = Math.min(MASKED_TILE_SIZE, canvasW - tileX);
            const tileKey = ty * tileCols + tx;
            const entry = ensureLiveTile(state, tileKey, tileX, tileY, tileW, tileH, channel, i, restore, maxBytes);
            stampDabsIntoRgba(
              entry[channel]!,
              tileW,
              tileH,
              dabs,
              i,
              i + 1,
              dabPreset,
              restore.fgRgb,
              tipPixels,
              stampMode,
              false,
              {
                offsetX: offsetX - tileX * invScale,
                offsetY: offsetY - tileY * invScale,
                scale,
                initialAvgOpacity: runningAvg,
                washOpacityScale,
                texturePixels,
                strokeSeed,
                blendOp: undefined,
              },
            );
          }
        }
      }
    }
    if (stampMode === 'wash-alpha-darken') {
      runningAvg = advanceAvgOpacity(dabs, i, i + 1, runningAvg, washOpacityScale);
    }
  }
  return runningAvg;
}

function writeMaskedTileRegion(
  mTile: Uint8ClampedArray | null,
  kTile: Uint8ClampedArray | null,
  tileX: number,
  tileY: number,
  tileW: number,
  ix0: number,
  iy0: number,
  ix1: number,
  iy1: number,
  out: Uint8ClampedArray,
  outX0: number,
  outY0: number,
  outW: number,
  strokeOpacity: number,
  compositeOp: NonNullable<RasterBrushPresetBodyV1['maskingBrush']>['compositeOp'],
  isErase: boolean,
): void {
  if (!mTile) return;
  for (let py = iy0; py < iy1; py++) {
    const localY = py - tileY;
    const rowBaseS = localY * tileW + (ix0 - tileX);
    const rowBaseD = (py - outY0) * outW + (ix0 - outX0);
    for (let px = ix0; px < ix1; px++) {
      const cOff = px - ix0;
      const sIdx = (rowBaseS + cOff) * 4;
      const baseA = (mTile[sIdx + 3] / 255) * strokeOpacity;
      if (baseA <= 0) continue;
      const maskA = kTile ? (kTile[sIdx + 3] / 255) : 0;
      const finalA = applyMaskingCompositeOp(baseA, maskA, compositeOp);
      if (finalA <= 0) continue;
      const dIdx = (rowBaseD + cOff) * 4;
      if (isErase) {
        out[dIdx + 3] = Math.round(clamp01(finalA) * 255);
      } else {
        out[dIdx] = mTile[sIdx];
        out[dIdx + 1] = mTile[sIdx + 1];
        out[dIdx + 2] = mTile[sIdx + 2];
        out[dIdx + 3] = Math.round(clamp01(finalA) * 255);
      }
    }
  }
}

/**
 * Sparse-tile LRU incremental compositor for masked strokes on scratch buffers (`maskMode === 'stroke-scratch'`).
 * Allocates only touched `128×128` stroke tiles within the active memory-tier budget, evicting oldest
 * tiles (and restoring on demand only when re-entered) so long strokes stay O(1) per move within budget.
 */
function renderMaskedLiveIncremental(
  ctx: DabCanvasTarget & {
    readonly canvas: { readonly width: number; readonly height: number };
    getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
    putImageData(imagedata: ImageData, dx: number, dy: number): void;
  },
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  color: string,
  options: Canvas2DDabRenderOptions,
): boolean {
  const canvasW = ctx.canvas.width;
  const canvasH = ctx.canvas.height;
  if (canvasW <= 0 || canvasH <= 0) return false;

  const budget = rasterMemoryBudgets();
  const maxScratchBytes = Math.min(16 * 1024 * 1024, Math.max(512 * 1024, Math.floor(budget.pendingQueueMaxBytes)));
  const tileCols = Math.ceil(canvasW / MASKED_TILE_SIZE);
  const maskCfg = preset.maskingBrush!;
  const maskPreset = maskCfg.preset as RasterBrushPresetBodyV1;
  const maskingDabs = options.maskingDabs!;
  const maskingCount = options.maskingCount ?? 0;
  const fromMaskingIndex = options.fromMaskingIndex ?? 0;
  const offsetX = options.offsetX ?? 0;
  const offsetY = options.offsetY ?? 0;
  const scale = options.scale ?? 1;
  const strokeSeed = options.strokeSeed ?? 0;
  const prevState = maskedLiveStates.get(ctx);

  const sameKey = prevState !== undefined
    && prevState.width === canvasW
    && prevState.height === canvasH
    && prevState.presetRef === preset
    && prevState.color === color
    && prevState.offsetX === offsetX
    && prevState.offsetY === offsetY
    && prevState.scale === scale
    && prevState.strokeSeed === strokeSeed
    && prevState.washOpacityOverride === options.washOpacityOverride;

  const isAppend = sameKey
    && fromIndex === prevState.mainCount
    && fromMaskingIndex === prevState.maskCount
    && toIndex >= fromIndex
    && maskingCount >= fromMaskingIndex;

  let prevDirty: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null = null;
  let state: MaskedLiveState;
  if (isAppend && prevState) {
    state = prevState;
  } else {
    if (prevState) {
      prevDirty = tileMapBounds(prevState.tiles, prevState.evictedTiles, prevState.tileCols, prevState.width, prevState.height);
      prevState.tiles.clear();
      prevState.evictedTiles.clear();
      prevState.totalBytes = 0;
    }
    state = {
      width: canvasW,
      height: canvasH,
      tileCols,
      presetRef: preset,
      color,
      offsetX,
      offsetY,
      scale,
      strokeSeed,
      washOpacityOverride: options.washOpacityOverride,
      tiles: prevState ? prevState.tiles : new Map(),
      evictedTiles: prevState ? prevState.evictedTiles : new Set(),
      totalBytes: 0,
      mainCount: 0,
      maskCount: 0,
      mainAvgOpacity: -1,
      maskAvgOpacity: -1,
    };
    maskedLiveStates.set(ctx, state);
  }

  const mainStart = isAppend ? fromIndex : 0;
  const maskStart = isAppend ? fromMaskingIndex : 0;
  const fgRgb = parseHexColor(color);
  const dynWash = hasDynamicWashOpacity(preset);
  const washOpacityScale = dynWash && options.washOpacityOverride !== undefined
    ? options.washOpacityOverride / Math.max(1e-4, preset.paint.opacity)
    : 1;
  const mainStampMode = preset.paint.mode === 'wash'
    ? (dynWash ? 'wash-alpha-darken' : 'wash-accumulate')
    : 'build-up';
  const maskDynWash = hasDynamicWashOpacity(maskPreset);
  const maskStampMode = maskPreset.paint.mode === 'wash'
    ? (maskDynWash ? 'wash-alpha-darken' : 'wash-accumulate')
    : 'build-up';

  const restoreMain: TileRestoreSpec = {
    mainDabs: dabs,
    mainCount: mainStart,
    mainPreset: preset,
    mainTipPixels: options.tipPixels,
    mainMode: mainStampMode,
    mainWashScale: dynWash ? washOpacityScale : 1,
    mainTexturePixels: options.texturePixels,
    maskDabs: maskingDabs,
    maskCount: maskStart,
    maskPreset,
    maskTipPixels: options.maskingTipPixels,
    maskMode: maskStampMode,
    fgRgb,
  };

  if (toIndex > mainStart) {
    state.mainAvgOpacity = stampRangeIntoTiles(
      state,
      'main',
      dabs,
      mainStart,
      toIndex,
      preset,
      options.tipPixels,
      mainStampMode,
      state.mainAvgOpacity,
      dynWash ? washOpacityScale : 1,
      options.texturePixels,
      restoreMain,
      maxScratchBytes,
    );
  }
  state.mainCount = toIndex;

  if (maskingCount > maskStart) {
    const restoreMask: TileRestoreSpec = {
      ...restoreMain,
      mainCount: toIndex,
    };
    state.maskAvgOpacity = stampRangeIntoTiles(
      state,
      'mask',
      maskingDabs,
      maskStart,
      maskingCount,
      maskPreset,
      options.maskingTipPixels,
      maskStampMode,
      state.maskAvgOpacity,
      1,
      undefined,
      restoreMask,
      maxScratchBytes,
    );
  }
  state.maskCount = maskingCount;

  const newDirty = unionRects(
    dabRangeBounds(dabs, mainStart, toIndex, preset.tip, { offsetX, offsetY, scale, margin: 2, minHeightPx: minDabHeightPx(preset) }),
    dabRangeBounds(maskingDabs, maskStart, maskingCount, maskPreset.tip, { offsetX, offsetY, scale, margin: 2, minHeightPx: minDabHeightPx(maskPreset) }),
  );
  const dirty = prevDirty ? unionRects(prevDirty, newDirty) : newDirty;
  if (!dirty) return true;

  const x0 = Math.max(0, Math.floor(dirty.x));
  const y0 = Math.max(0, Math.floor(dirty.y));
  const x1 = Math.min(canvasW, Math.ceil(dirty.x + dirty.width));
  const y1 = Math.min(canvasH, Math.ceil(dirty.y + dirty.height));
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return true;

  const strokeOpacity = preset.paint.mode === 'wash' && !dynWash
    ? (options.washOpacityOverride ?? preset.paint.opacity)
    : 1;
  const isErase = preset.paint.op === 'erase';

  const ctx0 = Math.floor(x0 / MASKED_TILE_SIZE);
  const ctx1 = Math.floor((x1 - 1) / MASKED_TILE_SIZE);
  const cty0 = Math.floor(y0 / MASKED_TILE_SIZE);
  const cty1 = Math.floor((y1 - 1) / MASKED_TILE_SIZE);

  let anyEvictedInDirty = false;
  if (state.evictedTiles.size > 0) {
    for (let ty = cty0; ty <= cty1 && !anyEvictedInDirty; ty++) {
      for (let tx = ctx0; tx <= ctx1; tx++) {
        if (state.evictedTiles.has(ty * tileCols + tx)) {
          anyEvictedInDirty = true;
          break;
        }
      }
    }
  }

  if (rw * rh * 4 <= 512 * 1024 && !anyEvictedInDirty) {
    const img = ctx.getImageData(x0, y0, rw, rh);
    const out = img.data;
    out.fill(0);
    for (let ty = cty0; ty <= cty1; ty++) {
      const tileY = ty * MASKED_TILE_SIZE;
      const iy0 = Math.max(y0, tileY);
      const iy1 = Math.min(y1, tileY + Math.min(MASKED_TILE_SIZE, canvasH - tileY));
      for (let tx = ctx0; tx <= ctx1; tx++) {
        const entry = state.tiles.get(ty * tileCols + tx);
        if (!entry || !entry.main) continue;
        const tileX = tx * MASKED_TILE_SIZE;
        const tileW = Math.min(MASKED_TILE_SIZE, canvasW - tileX);
        const ix0 = Math.max(x0, tileX);
        const ix1 = Math.min(x1, tileX + tileW);
        writeMaskedTileRegion(
          entry.main,
          entry.mask,
          tileX,
          tileY,
          tileW,
          ix0,
          iy0,
          ix1,
          iy1,
          out,
          x0,
          y0,
          rw,
          strokeOpacity,
          maskCfg.compositeOp,
          isErase,
        );
      }
    }
    ctx.putImageData(img, x0, y0);
    return true;
  }

  // Bounded chunked composite (each chunk <= 64 KiB, never allocating multi-MiB sheet buffers)
  const chunkScratchBytes = MASKED_TILE_SIZE * MASKED_TILE_SIZE * 4;
  let tmpMain: Uint8ClampedArray | null = null;
  let tmpMask: Uint8ClampedArray | null = null;
  for (let ty = cty0; ty <= cty1; ty++) {
    const tileY = ty * MASKED_TILE_SIZE;
    const tileH = Math.min(MASKED_TILE_SIZE, canvasH - tileY);
    const iy0 = Math.max(y0, tileY);
    const iy1 = Math.min(y1, tileY + tileH);
    const irh = iy1 - iy0;
    if (irh <= 0) continue;
    for (let tx = ctx0; tx <= ctx1; tx++) {
      const tileX = tx * MASKED_TILE_SIZE;
      const tileW = Math.min(MASKED_TILE_SIZE, canvasW - tileX);
      const ix0 = Math.max(x0, tileX);
      const ix1 = Math.min(x1, tileX + tileW);
      const irw = ix1 - ix0;
      if (irw <= 0) continue;

      const tileKey = ty * tileCols + tx;
      let mTile: Uint8ClampedArray | null = null;
      let kTile: Uint8ClampedArray | null = null;
      const cached = state.tiles.get(tileKey);
      if (cached) {
        mTile = cached.main;
        kTile = cached.mask;
      } else if (state.evictedTiles.has(tileKey)) {
        tmpMain ??= new Uint8ClampedArray(chunkScratchBytes);
        tmpMask ??= new Uint8ClampedArray(chunkScratchBytes);
        tmpMain.fill(0);
        tmpMask.fill(0);
        replayTileHistory(
          tmpMain,
          tileX,
          tileY,
          tileW,
          tileH,
          dabs,
          toIndex,
          preset,
          fgRgb,
          options.tipPixels,
          mainStampMode,
          dynWash ? washOpacityScale : 1,
          options.texturePixels,
          offsetX,
          offsetY,
          scale,
          strokeSeed,
        );
        replayTileHistory(
          tmpMask,
          tileX,
          tileY,
          tileW,
          tileH,
          maskingDabs,
          maskingCount,
          maskPreset,
          fgRgb,
          options.maskingTipPixels,
          maskStampMode,
          1,
          undefined,
          offsetX,
          offsetY,
          scale,
          strokeSeed,
        );
        mTile = tmpMain;
        kTile = tmpMask;
      }
      if (!mTile && !prevDirty) continue;

      const cImg = ctx.getImageData(ix0, iy0, irw, irh);
      cImg.data.fill(0);
      writeMaskedTileRegion(
        mTile,
        kTile,
        tileX,
        tileY,
        tileW,
        ix0,
        iy0,
        ix1,
        iy1,
        cImg.data,
        ix0,
        iy0,
        irw,
        strokeOpacity,
        maskCfg.compositeOp,
        isErase,
      );
      ctx.putImageData(cImg, ix0, iy0);
    }
  }
  return true;
}

export function renderBlurDabsToCanvas2D(
  ctx: DabCanvasTarget,
  dabs: Float32Array,
  fromIndex: number,
  toIndex: number,
  preset: RasterBrushPresetBodyV1,
  color: string,
  options: Canvas2DDabRenderOptions = {},
): boolean {
  return blurCanvasDabs(ctx, dabs, fromIndex, toIndex, options, blurColorDeposit(preset, color), options.retainBlurWork);
}

type DabMaskMode = NonNullable<Canvas2DDabRenderOptions['maskMode']>;

const liveWashOpacity = new WeakMap<DabCanvasTarget, { count: number; average: number }>();

function canvasDabPixelFlags(preset: RasterBrushPresetBodyV1, maskMode: DabMaskMode, hasTexture: boolean, hasMasking: boolean) {
  const needsPixelDynWash = (maskMode === 'wash-scratch' || maskMode === 'stroke-scratch') && hasDynamicWashOpacity(preset);
  const needsPixelMaxWash = maskMode === 'wash-scratch' && preset.paint.washAccumulation === 'max';
  const needsPixelColor = Boolean(preset.dynamics?.hue || preset.dynamics?.saturation || preset.dynamics?.value || preset.dynamics?.darken);
  const needsPixelTipAdj = preset.tip.kind !== 'procedural' && Boolean(
    preset.tip.lightnessMap || preset.tip.colorAsMask || preset.tip.brightness || preset.tip.contrast,
  );
  const needsPixelCopy = maskMode === 'none' && preset.paint.op !== 'erase' && preset.paint.blendOp === 'copy';
  const needsFullPixelRange = needsPixelDynWash || needsPixelMaxWash || hasTexture || hasMasking
    || needsPixelColor || needsPixelTipAdj || needsPixelCopy;
  return { needsPixelDynWash, needsPixelColor, needsPixelCopy, needsFullPixelRange };
}

function hasDynamicDabRotation(preset: RasterBrushPresetBodyV1): boolean {
  return preset.stroke.rotationMode !== 'fixed' || preset.stroke.rotationJitterDeg > 0
    || Boolean(preset.dynamics?.angle || preset.dynamics?.rotation);
}

function hasProceduralMaskNoise(tip: RasterBrushPresetBodyV1['tip']): boolean {
  return tip.kind === 'procedural' && ((tip.density ?? 1) < 1 || (tip.randomness ?? 0) > 0);
}

function hasCenteredDabAnchor(tip: RasterBrushPresetBodyV1['tip']): boolean {
  return Math.abs(tip.anchor[0] - 0.5) <= 1e-6 && Math.abs(tip.anchor[1] - 0.5) <= 1e-6;
}

function sharpDabNeedsPixels(bakeRotation: boolean, dynamicRotation: boolean, maskNoise: boolean, minSize: number): boolean {
  return !bakeRotation || dynamicRotation || maskNoise || minSize < 4;
}

/** Selects the sampling path of the canvas's live procedural dab. */
export function liveProceduralDabUsesPixels(
  preset: RasterBrushPresetBodyV1, dabs: Float32Array, index: number,
  size: number, aspect: number, hasTexture: boolean, hasMasking: boolean, scale: number,
): boolean {
  const erase = preset.paint.op === 'erase';
  const wash = preset.paint.mode === 'wash';
  const copy = !erase && preset.paint.blendOp === 'copy';
  const maskMode = copy ? 'none' : hasMasking ? 'stroke-scratch' : wash ? 'wash-scratch' : erase ? 'erase-mask' : 'none';
  const { needsFullPixelRange } = canvasDabPixelFlags(preset, maskMode, hasTexture, hasMasking);
  const w = size * scale;
  const { tip } = preset;
  const spiked = tip.kind === 'procedural' && (tip.spikes ?? 2) > 2;
  const h = spiked ? w : Math.max(minDabHeightPx(preset) * scale, w * aspect);
  const angle = dabs[index + DAB_ANGLE] ?? preset.tip.angleDeg * Math.PI / 180;
  const sharp = dabs[index + DAB_SHARPNESS] >= 1 || preset.sharpness !== undefined;
  const bakeRotation = hasCenteredDabAnchor(preset.tip) && !dabs[index + DAB_MIRROR_FLAGS];
  const sharpPixels = sharp && isNonZeroAngle(angle) && !isRotationallySymmetricTip(tip, aspect) && sharpDabNeedsPixels(
    bakeRotation, hasDynamicDabRotation(preset), hasProceduralMaskNoise(tip), Math.min(w, h),
  );
  return needsFullPixelRange || sharpPixels;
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
  if (options.smudge) {
    const { canvas } = ctx;
    if (!canvas) return;
    const stream = smudgeDabs(dabs, fromIndex, toIndex, canvas, preset, options);
    blurCanvasSamples(ctx, stream, fromIndex, toIndex, undefined, options.retainBlurWork);
    return;
  }
  if (preset.paint.op === 'blur') {
    renderBlurDabsToCanvas2D(ctx, dabs, fromIndex, toIndex, preset, color, options);
    return;
  }
  const fromMaskingIndex = options.fromMaskingIndex ?? 0;
  const maskingCount = options.maskingCount ?? 0;
  const hasPrimaryDelta = toIndex > fromIndex;
  const hasMaskingDelta = Boolean(preset.maskingBrush && options.maskingDabs && maskingCount > fromMaskingIndex);
  if (!hasPrimaryDelta && !hasMaskingDelta) return;

  const maskMode = options.maskMode ?? 'none';
  const offsetX = options.offsetX ?? 0;
  const offsetY = options.offsetY ?? 0;
  const scale = options.scale ?? 1;

  const needsPixelTex = Boolean(preset.texture && options.texturePixels);
  const needsPixelMasking = Boolean(preset.maskingBrush && options.maskingDabs && maskingCount > 0);
  const { needsPixelDynWash, needsPixelColor, needsPixelCopy, needsFullPixelRange } = canvasDabPixelFlags(preset, maskMode, needsPixelTex, needsPixelMasking);
  const canReadPixels = !options.resolveStamp && typeof ctx.getImageData === 'function' && typeof ctx.putImageData === 'function';

  if (
    needsPixelMasking
    && maskMode === 'stroke-scratch'
    && ctx.canvas
    && typeof ctx.getImageData === 'function'
    && typeof ctx.putImageData === 'function'
    && renderMaskedLiveIncremental(ctx as DabCanvasTarget & {
      readonly canvas: { readonly width: number; readonly height: number };
      getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
      putImageData(imagedata: ImageData, dx: number, dy: number): void;
    }, dabs, fromIndex, toIndex, preset, color, options)
  ) {
    return;
  }

  if (canReadPixels && needsFullPixelRange) {
    renderPixelRange(fromIndex, toIndex);
    return;
  }

  function renderPixelRange(fromIndex: number, toIndex: number): void {
    if (!ctx.getImageData || !ctx.putImageData) return;
    const strokeScratchFallback = needsPixelMasking && maskMode === 'stroke-scratch';
    const effFromIndex = strokeScratchFallback ? 0 : fromIndex;
    const effFromMaskIndex = strokeScratchFallback ? 0 : fromMaskingIndex;
    const dirty = unionRects(
      dabRangeBounds(dabs, effFromIndex, toIndex, preset.tip, { offsetX, offsetY, scale, margin: 2, minHeightPx: minDabHeightPx(preset) }),
      needsPixelMasking && options.maskingDabs
        ? dabRangeBounds(
            options.maskingDabs,
            Math.min(effFromMaskIndex, maskingCount),
            maskingCount,
            (preset.maskingBrush!.preset as RasterBrushPresetBodyV1).tip,
            { offsetX, offsetY, scale, margin: 2, minHeightPx: minDabHeightPx(preset.maskingBrush!.preset as RasterBrushPresetBodyV1) },
          )
        : null,
    );
    if (!dirty) return;
    const maxW = ctx.canvas ? ctx.canvas.width : Math.ceil(dirty.x + dirty.width);
    const maxH = ctx.canvas ? ctx.canvas.height : Math.ceil(dirty.y + dirty.height);
    const x0 = Math.max(0, Math.floor(dirty.x));
    const y0 = Math.max(0, Math.floor(dirty.y));
    const x1 = Math.min(maxW, Math.ceil(dirty.x + dirty.width));
    const y1 = Math.min(maxH, Math.ceil(dirty.y + dirty.height));
    const rw = x1 - x0;
    const rh = y1 - y0;
    let initialAvgOpacity = -1;
    const keepOpacity = options.retainWashOpacity && needsPixelDynWash && maskMode === 'wash-scratch';
    if (needsPixelDynWash) {
      const previous = keepOpacity && effFromIndex > 0 ? liveWashOpacity.get(ctx) : undefined;
      initialAvgOpacity = previous?.count === effFromIndex
        ? previous.average : advanceAvgOpacity(dabs, 0, effFromIndex, -1, 1);
    }
    if (rw <= 0 || rh <= 0) {
      if (keepOpacity) {
        liveWashOpacity.set(ctx, { count: toIndex, average: advanceAvgOpacity(dabs, effFromIndex, toIndex, initialAvgOpacity, 1) });
      }
      return;
    }

    const img = ctx.getImageData(x0, y0, rw, rh);
    if (strokeScratchFallback) img.data.fill(0);
    const fgRgb = parseHexColor(color);
    const invScale = scale > 0 ? 1 / scale : 1;
    const stampErase = maskMode === 'none' && preset.paint.op === 'erase';
    const rectTransform: StampDabTransform = {
      offsetX: offsetX - x0 * invScale,
      offsetY: offsetY - y0 * invScale,
      scale,
      initialAvgOpacity,
      texturePixels: options.texturePixels,
      strokeSeed: options.strokeSeed,
      blendOp: maskMode === 'none' && !stampErase ? preset.paint.blendOp : undefined,
    };

    if (needsPixelMasking) {
      renderMaskedStrokePass(
        img.data,
        rw,
        rh,
        dabs,
        effFromIndex,
        toIndex,
        preset,
        fgRgb,
        options.tipPixels,
        stampErase,
        rectTransform,
        {
          texturePixels: options.texturePixels,
          maskingTipPixels: options.maskingTipPixels,
          maskingDabs: options.maskingDabs,
          maskingCount: options.maskingCount,
          strokeSeed: options.strokeSeed,
        },
        { washOpacityOverride: options.washOpacityOverride },
      );
      ctx.putImageData(img, x0, y0);
      return;
    }

    if (needsPixelCopy && preset.paint.mode === 'wash') {
      renderWashStrokePass(
        img.data,
        rw,
        rh,
        dabs,
        fromIndex,
        toIndex,
        preset,
        fgRgb,
        options.tipPixels,
        stampErase,
        rectTransform,
        options.washOpacityOverride,
      );
      ctx.putImageData(img, x0, y0);
      return;
    }

    const stampMode: 'build-up' | 'wash-accumulate' | 'wash-alpha-darken' =
      maskMode === 'wash-scratch' || (maskMode === 'stroke-scratch' && needsFullPixelRange)
        ? (needsPixelDynWash ? 'wash-alpha-darken' : 'wash-accumulate')
        : 'build-up';

    const average = stampDabsIntoRgba(
      img.data,
      rw,
      rh,
      dabs,
      fromIndex,
      toIndex,
      preset,
      fgRgb,
      options.tipPixels,
      stampMode,
      stampErase,
      rectTransform,
    );
    if (maskMode === 'wash-scratch' && preset.tip.kind === 'procedural' && preset.texture?.mode !== 'lightness' && !needsPixelColor) {
      // Alpha textures change coverage. Rebuild the single pigment from its known
      // color, since Canvas readback can perturb translucent RGB.
      for (let i = 0; i < img.data.length; i += 4) {
        if (img.data[i + 3] === 0) continue;
        img.data[i] = fgRgb[0];
        img.data[i + 1] = fgRgb[1];
        img.data[i + 2] = fgRgb[2];
      }
    }
    ctx.putImageData(img, x0, y0);
    if (keepOpacity) liveWashOpacity.set(ctx, { count: toIndex, average });
  }

  if (!hasPrimaryDelta) return;

  const tip = preset.tip;
  const baseAspect = tip.kind === 'pipe' ? (tip.aspect ?? 1) : tip.aspect;
  const [anchorX, anchorY] = tip.anchor;
  const centeredAnchor = hasCenteredDabAnchor(tip);
  const minHeight = minDabHeightPx(preset) * scale;
  const hasDynamicRotation = hasDynamicDabRotation(preset);
  const hasMaskNoise = hasProceduralMaskNoise(tip);
  const erase = preset.paint.op === 'erase';
  const prevGco = ctx.globalCompositeOperation;
  const prevAlpha = ctx.globalAlpha;
  const hasSmoothingProp = 'imageSmoothingEnabled' in ctx;
  const prevSmoothing = hasSmoothingProp ? ctx.imageSmoothingEnabled : undefined;

  const getStamp = (
    pipeFrame: number,
    hardness: number,
    dabW: number,
    dabH: number,
    softness: number,
    noiseSeed: number,
    sharpThreshold: number | undefined,
    sharpSoftness: number | undefined,
    angleRad = 0,
  ): CanvasImageSource | null => {
    if (options.resolveStamp) return options.resolveStamp(pipeFrame);
    if (tip.kind === 'procedural') {
      if (sharpThreshold !== undefined || usesExtendedProceduralMask(tip, softness)) {
        return buildKritaProceduralStamp(
          tip,
          dabW,
          dabH,
          softness,
          color,
          erase || maskMode === 'erase-mask',
          noiseSeed,
          sharpThreshold,
          sharpSoftness,
          angleRad,
        ) as unknown as CanvasImageSource;
      }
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
        sharpThreshold,
        sharpSoftness,
      ) as unknown as CanvasImageSource;
    }
    return buildProceduralStamp('circle', 0.5, color, erase || maskMode === 'erase-mask') as unknown as CanvasImageSource;
  };

  try {
    const safeBlend = preset.paint.blendOp && preset.paint.blendOp !== 'copy'
      ? preset.paint.blendOp
      : 'source-over';
    ctx.globalCompositeOperation = maskMode === 'none'
      ? (erase ? 'destination-out' : safeBlend)
      : 'source-over';
    if (hasSmoothingProp) {
      ctx.imageSmoothingEnabled = tip.antiAlias;
    }

    let pixelRunStart = -1;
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
      const aspect = dabs[o + DAB_ASPECT] > 0 ? dabs[o + DAB_ASPECT] : baseAspect;
      const softness = dabs[o + DAB_SOFTNESS] > 0 ? dabs[o + DAB_SOFTNESS] : 1;
      const rawSharp = dabs[o + DAB_SHARPNESS];
      const sharpActive = rawSharp >= 1 || preset.sharpness !== undefined;
      const sharpThreshold = sharpActive ? (rawSharp >= 1 ? rawSharp - 1 : (preset.sharpness?.threshold ?? 1)) : undefined;
      const sharpSoftness = sharpActive ? (preset.sharpness?.softness ?? 0) : undefined;
      const mirrorFlags = Math.round(dabs[o + DAB_MIRROR_FLAGS]);
      const noiseSeed = dabs[o + DAB_NOISE_SEED];

      const alpha = maskMode === 'wash-scratch' ? dabFlow : dabFlow * dabOpacity;
      if (alpha <= 0 || size <= 0) continue;

      const w = size;
      const h = (tip.kind === 'procedural' && (tip.spikes ?? 2) > 2) ? w : Math.max(minHeight, size * aspect);
      const symmetric = isRotationallySymmetricTip(tip, aspect);
      const rotatedProceduralSharpness = tip.kind === 'procedural' && sharpActive && isNonZeroAngle(angle) && !symmetric;
      const bakeSharpRotation = rotatedProceduralSharpness && !options.resolveStamp
        && mirrorFlags === 0 && centeredAnchor;
      // Small rotated tips can fall between the sample centers of a cached stamp.
      if (canReadPixels && rotatedProceduralSharpness && sharpDabNeedsPixels(bakeSharpRotation, hasDynamicRotation, hasMaskNoise, Math.min(w, h))) {
        if (pixelRunStart === -1) pixelRunStart = i;
        continue;
      }
      if (pixelRunStart !== -1) {
        renderPixelRange(pixelRunStart, i);
        pixelRunStart = -1;
      }
      const stamp = getStamp(
        pipeFrame,
        hardness,
        w,
        h,
        softness,
        noiseSeed,
        sharpThreshold,
        sharpSoftness,
        bakeSharpRotation ? angle : 0,
      );
      if (!stamp) continue;

      if (hasSmoothingProp) {
        ctx.imageSmoothingEnabled = sharpActive ? false : tip.antiAlias;
      }
      ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
      ctx.save();
      ctx.translate(x, y);
      if (!bakeSharpRotation && angle !== 0 && !symmetric) ctx.rotate(angle);
      if (mirrorFlags !== 0) ctx.scale((mirrorFlags & 1) ? -1 : 1, (mirrorFlags & 2) ? -1 : 1);
      if (bakeSharpRotation) {
        const { width, height } = rotatedStampSize(w, h, angle);
        ctx.drawImage(stamp, -width * 0.5, -height * 0.5, width, height);
      } else {
        ctx.drawImage(stamp, -w * anchorX, -h * anchorY, w, h);
      }
      ctx.restore();
    }
    if (pixelRunStart !== -1) renderPixelRange(pixelRunStart, toIndex);
  } finally {
    ctx.globalCompositeOperation = prevGco;
    ctx.globalAlpha = prevAlpha;
    if (hasSmoothingProp && prevSmoothing !== undefined) {
      ctx.imageSmoothingEnabled = prevSmoothing;
    }
  }
}

export function clearDabStampCache(): void {
  for (const canvas of stampCache.values()) {
    canvas.width = 0;
    canvas.height = 0;
  }
  stampCache.clear();
}
