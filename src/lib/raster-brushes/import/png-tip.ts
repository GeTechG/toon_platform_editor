import {
  MAX_RASTER_BRUSH_SIZE_LOGICAL,
  MIN_RASTER_BRUSH_SIZE_LOGICAL,
  type RasterBrushPresetBodyV1,
  type TipColorMode,
} from '../schema';
import { hashBrushAssetBytes } from '../store';
import { decodePngRgba, encodePngRgba } from './png';
import type { BrushImportAnalysis, ImportedAsset, PngImportMode } from './types';
import { encodeLosslessWebp } from './webp-codec';

export function stripFileExtension(fileName: string): string {
  const base = fileName.slice(fileName.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).trim() || 'Brush';
}

export function makeBrushId(prefix: string, name: string, suffix?: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'brush';
  const tail = suffix ? `-${suffix.slice(0, 12)}` : '';
  return `${prefix}-${slug}${tail}`.slice(0, 120);
}

export function clampNumber(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

export function normalizeAngleDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const m = ((deg % 360) + 360) % 360;
  return m === 360 ? 0 : m;
}

export interface OrientedBitmapTip {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  /** Natural height/width ratio clamped to schema v1 `[0.05, 1]`. */
  readonly aspect: number;
  /** Clockwise rotation offset (0 or 90 deg) to add to preset `tip.angleDeg` so the dab renders upright. */
  readonly angleOffsetDeg: number;
}

/**
 * Preserves exact aspect ratio for portrait (`height > width`) bitmap tips:
 * schema v1 requires `tip.aspect <= 1`, so portrait pixels are rotated 90 deg CCW
 * (`newW = height`, `newH = width`, `aspect = width / height <= 1`) and
 * compensated with `angleOffsetDeg = 90`.
 */
export function orientBitmapTipForAspect(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
): OrientedBitmapTip {
  if (height <= width) {
    return {
      width,
      height,
      rgba,
      aspect: clampNumber(height / Math.max(1, width), 0.05, 1),
      angleOffsetDeg: 0,
    };
  }
  const newW = height;
  const newH = width;
  const rotated = new Uint8ClampedArray(newW * newH * 4);
  for (let sy = 0; sy < height; sy++) {
    for (let sx = 0; sx < width; sx++) {
      const dx = sy;
      const dy = width - 1 - sx;
      const si = (sy * width + sx) * 4;
      const di = (dy * newW + dx) * 4;
      rotated[di] = rgba[si];
      rotated[di + 1] = rgba[si + 1];
      rotated[di + 2] = rgba[si + 2];
      rotated[di + 3] = rgba[si + 3];
    }
  }
  return {
    width: newW,
    height: newH,
    rgba: rotated,
    aspect: clampNumber(newH / Math.max(1, newW), 0.05, 1),
    angleOffsetDeg: 90,
  };
}

export function normalizePngTipRgba(
  rgba: Uint8ClampedArray,
  mode: PngImportMode = 'auto',
): { readonly rgba: Uint8ClampedArray; readonly colorMode: TipColorMode } {
  const pixelCount = rgba.length / 4;
  let resolved: Exclude<PngImportMode, 'auto'>;

  if (mode === 'auto') {
    let minAlpha = 255;
    let maxChroma = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const a = rgba[i + 3];
      if (a < minAlpha) minAlpha = a;
      if (a > 8) {
        const diff = Math.max(
          Math.abs(rgba[i] - rgba[i + 1]),
          Math.abs(rgba[i + 1] - rgba[i + 2]),
          Math.abs(rgba[i] - rgba[i + 2]),
        );
        if (diff > maxChroma) maxChroma = diff;
      }
    }
    const hasTransparency = minAlpha < 250;
    const isGrayscale = maxChroma <= 8;
    if (isGrayscale) {
      resolved = hasTransparency ? 'alpha' : 'luminance';
    } else {
      resolved = 'rgba';
    }
  } else {
    resolved = mode;
  }

  if (resolved === 'rgba') {
    return { rgba: new Uint8ClampedArray(rgba), colorMode: 'rgba' };
  }

  const out = new Uint8ClampedArray(pixelCount * 4);
  if (resolved === 'alpha') {
    for (let i = 0; i < rgba.length; i += 4) {
      out[i] = 255;
      out[i + 1] = 255;
      out[i + 2] = 255;
      out[i + 3] = rgba[i + 3];
    }
    return { rgba: out, colorMode: 'alpha' };
  }

  // Luminance mask: dark ink on white background -> white with inverted luminance alpha
  for (let i = 0; i < rgba.length; i += 4) {
    const luma = (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) / 255;
    const mask = Math.round((1 - luma) * (rgba[i + 3] / 255) * 255);
    out[i] = 255;
    out[i + 1] = 255;
    out[i + 2] = 255;
    out[i + 3] = Math.max(0, Math.min(255, mask));
  }
  return { rgba: out, colorMode: 'alpha' };
}

/**
 * Generates a small RGBA preview PNG (black-on-transparent for alpha tips, or
 * native colors for rgba tips) capped at 64px on the long side.
 */
export async function renderTipPreviewPng(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
  colorMode: TipColorMode,
): Promise<Uint8Array> {
  const maxSide = 64;
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const dstW = Math.max(1, Math.round(width * scale));
  const dstH = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(dstW * dstH * 4);

  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(height - 1, Math.floor((y / dstH) * height));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(width - 1, Math.floor((x / dstW) * width));
      const si = (sy * width + sx) * 4;
      const di = (y * dstW + x) * 4;
      if (colorMode === 'alpha') {
        out[di] = 20;
        out[di + 1] = 20;
        out[di + 2] = 24;
        out[di + 3] = rgba[si + 3];
      } else {
        out[di] = rgba[si];
        out[di + 1] = rgba[si + 1];
        out[di + 2] = rgba[si + 2];
        out[di + 3] = rgba[si + 3];
      }
    }
  }
  return encodePngRgba(dstW, dstH, out);
}

/**
 * Imports a standalone `.png` brush tip (alpha, luminance, rgba, or auto) into
 * a validated `RasterBrushPresetBodyV1` with a content-addressed lossless WebP
 * asset.
 */
export async function importPngTip(
  fileName: string,
  bytes: Uint8Array,
  mode: PngImportMode = 'auto',
): Promise<BrushImportAnalysis> {
  const decoded = await decodePngRgba(bytes);
  const normalized = normalizePngTipRgba(decoded.rgba, mode);
  const oriented = orientBitmapTipForAspect(decoded.width, decoded.height, normalized.rgba);
  const webp = await encodeLosslessWebp(oriented.width, oriented.height, oriented.rgba);
  const hash = await hashBrushAssetBytes(webp);
  const previewPng = await renderTipPreviewPng(decoded.width, decoded.height, normalized.rgba, normalized.colorMode);

  const name = stripFileExtension(fileName);
  const defaultSize = clampNumber(
    Math.min(128, Math.max(oriented.width, oriented.height)),
    MIN_RASTER_BRUSH_SIZE_LOGICAL,
    MAX_RASTER_BRUSH_SIZE_LOGICAL,
  );

  const preset: RasterBrushPresetBodyV1 = {
    schema: 1,
    id: makeBrushId('png', name, hash),
    engine: 'dab',
    engineVersion: 1,
    name: name.slice(0, 128),
    size: {
      default: defaultSize,
      min: 1,
      max: Math.max(300, defaultSize),
    },
    tip: {
      kind: 'bitmap',
      assetHash: hash,
      colorMode: normalized.colorMode,
      aspect: oriented.aspect,
      angleDeg: normalizeAngleDeg(oriented.angleOffsetDeg),
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.15,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 1,
      flow: 1,
    },
  };

  const assets: Record<string, ImportedAsset> = {
    [hash]: {
      hash,
      mime: 'image/webp',
      bytes: webp,
      width: oriented.width,
      height: oriented.height,
    },
  };

  return {
    items: [
      {
        key: `${fileName}#0:${preset.id}`,
        name: preset.name,
        sourceFile: fileName,
        sourceFormat: 'png',
        status: 'supported',
        reasons: [],
        omittedFeatures: [],
        missingResources: [],
        preset,
        previewPng,
        defaultSelected: true,
        requiresOptIn: false,
      },
    ],
    assets,
    errors: [],
  };
}
