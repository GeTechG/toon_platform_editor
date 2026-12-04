import { DAB_ANGLE, DAB_ASPECT, DAB_HARDNESS, DAB_MIRROR_FLAGS, DAB_PIPE_FRAME, DAB_SHARPNESS, DAB_SIZE, DAB_SOFTNESS, DAB_STRIDE } from '../raster-brushes/interpolator';
import {
  applySharpnessThreshold, bitmapDabCoverage, dabFootprintBounds, liveProceduralDabUsesPixels, minDabHeightPx,
  needsKritaMaskSupersampling, sampleKritaPixelMaskAlpha, usesExtendedProceduralMask, type DabTipPixels,
} from '../raster-brushes/renderer';
import type { BitmapBrushTipV1, PipeBrushTipV1, ProceduralBrushTipV1, RasterBrushPresetBodyV1 } from '../raster-brushes/schema';

const ROUND_PATH = 'M0 0.5A0.5 0.5 0 1 0 1 0.5A0.5 0.5 0 1 0 0 0.5Z';
const SQUARE_PATH = 'M0 0H1V1H0Z';
const OUTLINE_SIDE = 48;
const OUTLINE_COORDINATES = Array.from({ length: OUTLINE_SIDE + 1 }, (_, i) => Number((i / OUTLINE_SIDE).toFixed(4)));
const CACHED_PATHS = 32;
const proceduralPaths = new WeakMap<ProceduralBrushTipV1, Map<string, string>>();
const bitmapOutlines = new WeakMap<Uint8ClampedArray, {
  masks: Map<string, Float32Array>;
  paths: Map<string, string>;
}>();

export function rasterBrushCursorPose(
  preset: RasterBrushPresetBodyV1, dabs: Float32Array,
  { hasTexture = false, hasMasking = false, scale = 1 } = {},
) {
  const { tip } = preset;
  const last = dabs.length - DAB_STRIDE;
  const width = dabs[last + DAB_SIZE] ?? preset.size.default;
  const aspect = dabs[last + DAB_ASPECT] || tip.aspect || 1;
  const spiked = tip.kind === 'procedural' && (tip.spikes ?? 2) > 2;
  const height = spiked ? width : Math.max(minDabHeightPx(preset), width * aspect);
  const mirror = last >= 0 ? dabs[last + DAB_MIRROR_FLAGS] : Number(tip.mirrorX ?? false) + 2 * Number(tip.mirrorY ?? false);
  const rawSharpness = dabs[last + DAB_SHARPNESS];
  const angle = dabs[last + DAB_ANGLE] ?? tip.angleDeg * Math.PI / 180;
  const flipX = mirror & 1 ? -1 : 1;
  const flipY = mirror & 2 ? -1 : 1;
  let procedural: ProceduralCursorMask | undefined;
  if (tip.kind === 'procedural' && (spiked || rawSharpness >= 1 || preset.sharpness)) {
    const usePixels = liveProceduralDabUsesPixels(preset, dabs, last, width, aspect, hasTexture, hasMasking, scale);
    const softness = dabs[last + DAB_SOFTNESS] || 1;
    const sampleW = width * scale;
    const sampleH = usePixels ? Math.max(minDabHeightPx(preset), width * aspect) * scale : height * scale;
    const basicPixel = usePixels && !usesExtendedProceduralMask(tip, softness);
    procedural = {
      width: sampleW, height: sampleH, softness,
      hardness: basicPixel ? dabs[last + DAB_HARDNESS] : undefined,
      supersample: !basicPixel && needsKritaMaskSupersampling(tip, sampleW, sampleH),
      pixel: usePixels && spiked ? { angle, flipX, flipY } : undefined,
    };
  }
  return {
    width,
    height,
    angle: angle * 180 / Math.PI,
    frame: dabs[last + DAB_PIPE_FRAME] ?? 0,
    sharpThreshold: rawSharpness >= 1 ? rawSharpness - 1 : undefined,
    flipX,
    flipY,
    procedural,
  };
}

type ProceduralCursorMask = {
  width: number;
  height: number;
  softness: number;
  hardness?: number;
  supersample?: boolean;
  pixel?: { angle: number; flipX: number; flipY: number };
};
type CursorMask = { frame: number; sharpThreshold?: number; procedural?: ProceduralCursorMask };

/** A normalized tip outline. Spiked pixel paths already include the dab's transform. */
export function rasterBrushCursorPath(
  preset: RasterBrushPresetBodyV1, { frame, sharpThreshold, procedural }: CursorMask, pixels?: DabTipPixels,
): string | null {
  const { tip } = preset;
  const threshold = sharpThreshold ?? (preset.sharpness && (preset.sharpness.threshold ?? 1));
  const softness = preset.sharpness?.softness ?? 0;
  const clipAlpha = threshold === undefined
    ? undefined
    : (alpha: number) => applySharpnessThreshold(alpha, threshold, softness);
  if (tip.kind === 'procedural') {
    if ((tip.spikes ?? 2) <= 2 && threshold === undefined) return tip.shape === 'square' ? SQUARE_PATH : ROUND_PATH;
    let paths = proceduralPaths.get(tip);
    if (!paths) {
      paths = new Map();
      proceduralPaths.set(tip, paths);
    }
    const mask = procedural ?? { width: OUTLINE_SIDE, height: OUTLINE_SIDE, softness: 1 };
    return cached(paths, JSON.stringify([mask, threshold, softness]), () => proceduralOutline(tip, mask, clipAlpha));
  }
  if (!pixels) return null;

  let cache = bitmapOutlines.get(pixels.rgba);
  if (!cache) {
    cache = { masks: new Map(), paths: new Map() };
    bitmapOutlines.set(pixels.rgba, cache);
  }
  const { masks, paths } = cache;
  const maskKey = JSON.stringify([
    pixels.width, pixels.height, tip.kind === 'pipe' ? tip.frameCount : 1, frame, tip.colorMode,
    tip.lightnessMap, tip.colorAsMask, tip.brightness, tip.contrast,
  ]);
  const pathKey = JSON.stringify([maskKey, threshold, softness]);
  return cached(paths, pathKey, () => {
    const mask = cached(masks, maskKey, () => bitmapMask(tip, frame, pixels));
    return traceOutline(mask, clipAlpha);
  });
}

function cached<Value>(entries: Map<string, Value>, key: string, create: () => Value): Value {
  let value = entries.get(key);
  if (value === undefined) {
    value = create();
    if (entries.size >= CACHED_PATHS) entries.delete(entries.keys().next().value!);
    entries.set(key, value);
  }
  return value;
}

function proceduralOutline(
  tip: ProceduralBrushTipV1, { width, height, softness, hardness, supersample = false, pixel }: ProceduralCursorMask,
  clipAlpha?: (alpha: number) => number,
): string {
  const side = OUTLINE_SIDE;
  const alpha = new Float32Array(side * side);
  const [ax, ay] = tip.anchor;
  const { angle, flipX, flipY } = pixel ?? { angle: 0, flipX: 1, flipY: 1 };
  // The pixel renderer clips to the canvas-aligned bounds of the rotated
  // square. A clip in tip-local axes would cut off the outer spikes.
  const bounds = pixel
    ? dabFootprintBounds(0, 0, width, angle, 1, flipX < 0 ? 1 - ax : ax, flipY < 0 ? 1 - ay : ay, 1, 1)
    : { left: 0, top: 0, right: width, bottom: height };
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const shiftX = ((pixel ? ax : 0) - 0.5) * width;
  const shiftY = ((pixel ? ay : 0) - 0.5) * height;
  const stepX = (bounds.right - bounds.left) / side;
  const stepY = (bounds.bottom - bounds.top) / side;
  const sampleTip = hardness === undefined ? tip : { ...tip, hardness };
  for (let y = 0; y < side; y++) {
    const py = bounds.top + (y + 0.5) * stepY;
    for (let x = 0; x < side; x++) {
      const px = bounds.left + (x + 0.5) * stepX;
      const rx = (px * cos + py * sin) * flipX + shiftX;
      const ry = (-px * sin + py * cos) * flipY + shiftY;
      alpha[y * side + x] = sampleKritaPixelMaskAlpha(rx, ry, width, height, sampleTip, softness, supersample);
    }
  }
  const coords = pixel ? {
    xs: outlineCoordinates(bounds.left / width, bounds.right / width),
    ys: outlineCoordinates(bounds.top / width, bounds.bottom / width),
  } : undefined;
  return traceOutline(alpha, clipAlpha, coords);
}

function bitmapMask(tip: BitmapBrushTipV1 | PipeBrushTipV1, frame: number, pixels: DabTipPixels): Float32Array {
  const side = OUTLINE_SIDE;
  const alpha = new Float32Array(side * side);
  const frameCount = tip.kind === 'pipe' ? tip.frameCount : 1;
  const frameWidth = Math.max(1, Math.floor(pixels.width / frameCount));
  const offset = Math.min(frameCount - 1, Math.max(0, frame)) * frameWidth;
  const coverage = bitmapDabCoverage(tip);
  const { rgba } = pixels;
  // Include every texel that overlaps an outline cell so narrow marks survive
  // downsampling. Keeping the peak also avoids averaging them into the paper.
  for (let y = 0; y < side; y++) {
    const top = Math.floor(y * pixels.height / side);
    const bottom = Math.ceil((y + 1) * pixels.height / side);
    for (let x = 0; x < side; x++) {
      const left = Math.floor(x * frameWidth / side);
      const right = Math.ceil((x + 1) * frameWidth / side);
      let peak = 0;
      for (let row = top; row < bottom; row++) {
        for (let col = left; col < right; col++) {
          const i = (row * pixels.width + offset + col) * 4;
          peak = Math.max(peak, coverage(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3] / 255));
        }
      }
      alpha[y * side + x] = peak;
    }
  }
  return alpha;
}

function outlineCoordinates(min: number, max: number): number[] {
  return Array.from({ length: OUTLINE_SIDE + 1 }, (_, i) => Number((min + (max - min) * i / OUTLINE_SIDE).toFixed(4)));
}

function traceOutline(
  mask: Float32Array, clipAlpha?: (alpha: number) => number,
  { xs = OUTLINE_COORDINATES, ys = OUTLINE_COORDINATES } = {},
): string {
  const side = OUTLINE_SIDE;
  const alpha = clipAlpha ? mask.map(clipAlpha) : mask;
  let peak = 0;
  for (const value of alpha) peak = Math.max(peak, value);
  if (!peak) return '';
  const cutoff = peak / 8;
  const covered = (x: number, y: number) => x >= 0 && x < side && y >= 0 && y < side
    && alpha[y * side + x] >= cutoff;

  // Join adjacent pixel edges into runs. This also keeps holes and separate
  // marks in the same outline without drawing lines across empty space.
  let path = '';
  for (const horizontal of [true, false]) {
    for (let row = 0; row <= side; row++) {
      let start = -1;
      for (let col = 0; col <= side; col++) {
        const edge = horizontal
          ? covered(col, row - 1) !== covered(col, row)
          : covered(row - 1, col) !== covered(row, col);
        if (edge) {
          if (start < 0) start = col;
        } else if (start >= 0) {
          path += horizontal
            ? `M${xs[start]} ${ys[row]}L${xs[col]} ${ys[row]}`
            : `M${xs[row]} ${ys[start]}L${xs[row]} ${ys[col]}`;
          start = -1;
        }
      }
    }
  }
  return path;
}
