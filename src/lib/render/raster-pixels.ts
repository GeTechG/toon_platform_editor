import decodeWebp from '@jsquash/webp/decode';
import encodeWebp from '@jsquash/webp/encode';
import { dabStreamBounds, minDabHeightPx, renderBlurDabsToRgba, renderDabsToRgba, renderSmudgeDabsToRgba } from '../raster-brushes/renderer';
import type { DabStrokeCommitPayload, Rect } from './raster-paint';

export interface RasterDabPixelJob {
  readonly area: Rect;
  readonly source?: { readonly rect: Rect; readonly blob: Blob };
  readonly stroke: Omit<DabStrokeCommitPayload, 'pinned' | 'livePreview'>;
}

export function alphaBounds(data: { readonly data: Uint8ClampedArray; readonly width: number; readonly height: number }): Rect | undefined {
  const { width, height } = data;
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data.data[(y * width + x) * 4 + 3] === 0) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = y;
    }
  }
  if (right < 0) return undefined;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/** Copy RGBA rows without color conversion or premultiplication. */
function pasteRasterPixels(
  pixels: Uint8ClampedArray, width: number, patch: Uint8ClampedArray, rect: Rect,
): void {
  const rowBytes = rect.width * 4;
  for (let row = 0; row < rect.height; row += 1) {
    const start = row * rowBytes;
    pixels.set(patch.subarray(start, start + rowBytes), ((rect.y + row) * width + rect.x) * 4);
  }
}

export function cropRgba<Buffer extends ArrayBufferLike>(
  pixels: Uint8ClampedArray<Buffer>, width: number, height: number, rect: Rect,
): Uint8ClampedArray<Buffer | ArrayBuffer> {
  if (rect.x === 0 && rect.y === 0 && rect.width === width && rect.height === height) return pixels;
  const crop = new Uint8ClampedArray(rect.width * rect.height * 4);
  const rowBytes = rect.width * 4;
  for (let row = 0; row < rect.height; row += 1) {
    const start = ((rect.y + row) * width + rect.x) * 4;
    crop.set(pixels.subarray(start, start + rowBytes), row * rowBytes);
  }
  return crop;
}

export async function readRasterPixelArea(
  area: Rect, source?: RasterDabPixelJob['source'],
): Promise<Uint8ClampedArray<ArrayBuffer>> {
  if (!source) return new Uint8ClampedArray(area.width * area.height * 4);
  const { rect, blob } = source;
  const image = await decodeWebp(await blob.arrayBuffer());
  if (image.width !== rect.width || image.height !== rect.height) {
    throw new Error('Raster drawing dimensions do not match the cel');
  }
  if (rect.x === area.x && rect.y === area.y && rect.width === area.width && rect.height === area.height) {
    return image.data;
  }
  const pixels = new Uint8ClampedArray(area.width * area.height * 4);
  pasteRasterPixels(pixels, area.width, image.data, { ...rect, x: rect.x - area.x, y: rect.y - area.y });
  return pixels;
}

/** Stored WebP pixels are authoritative. Canvas readback can perturb both the
 * new paint and unrelated pixels already on the cel. */
async function prepareRasterDabPixels(job: RasterDabPixelJob): Promise<Uint8ClampedArray<ArrayBuffer> | null> {
  const { area, source, stroke } = job;
  const { dabs, count, preset, color, tipPixels, opacity } = stroke;
  const transform = { offsetX: -area.x, offsetY: -area.y };
  if (stroke.smudge) {
    const pixels = await readRasterPixelArea(area, source);
    const changed = renderSmudgeDabsToRgba(pixels, area.width, area.height, dabs, 0, count, preset, {
      ...transform,
      tipPixels,
      texturePixels: stroke.texturePixels,
      maskingTipPixels: stroke.maskingTipPixels,
      maskingDabs: stroke.maskingDabs,
      maskingCount: stroke.maskingCount,
      strokeSeed: stroke.strokeSeed,
    });
    return changed ? pixels : null;
  }
  if (preset.paint.op === 'blur') {
    const pixels = await readRasterPixelArea(area, source);
    return renderBlurDabsToRgba(pixels, area.width, area.height, dabs, 0, count, preset, color, transform) ? pixels : null;
  }

  // A new dab can need a full-size output WebP while only touching a small part
  // of it. Keep wash and masking scratch constrained to that part.
  const rect = dabStreamBounds(dabs, count, area, preset.tip, { ...transform, minHeightPx: minDabHeightPx(preset) });
  if (!rect) return null;
  const pixels = await readRasterPixelArea(area, source);
  const patch = cropRgba(pixels, area.width, area.height, rect);
  renderDabsToRgba(patch, rect.width, rect.height, dabs, 0, count, preset, color, tipPixels, opacity, {
    offsetX: transform.offsetX - rect.x,
    offsetY: transform.offsetY - rect.y,
    texturePixels: stroke.texturePixels,
    maskingTipPixels: stroke.maskingTipPixels,
    maskingDabs: stroke.maskingDabs,
    maskingCount: stroke.maskingCount,
    strokeSeed: stroke.strokeSeed,
  });
  if (patch !== pixels) pasteRasterPixels(pixels, area.width, patch, rect);
  return pixels;
}

export type EncodedRasterDab =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'cel'; readonly bounds: Rect; readonly bytes: Uint8Array<ArrayBuffer> };

/** Keep uncompressed pixels in the same worker from source decode to lossless encode. */
export async function encodeRasterDab(job: RasterDabPixelJob): Promise<EncodedRasterDab> {
  const pixels = await prepareRasterDabPixels(job);
  if (!pixels) return { kind: 'unchanged' };
  const { x, y, width, height } = job.area;
  const crop = alphaBounds({ data: pixels, width, height });
  if (!crop) return { kind: 'empty' };
  const data = cropRgba(pixels, width, height, crop);
  const image = { data, width: crop.width, height: crop.height } as ImageData;
  const bytes = await encodeRasterEditWebp(image);
  return { kind: 'cel', bounds: { ...crop, x: x + crop.x, y: y + crop.y }, bytes };
}

/** Store authoritative RGBA, including hidden RGB under fully transparent pixels. */
export async function encodeRasterEditWebp(pixels: ImageData): Promise<Uint8Array<ArrayBuffer>> {
  // Method 0 made some full-size airbrush cels more than 20 times larger.
  return new Uint8Array(await encodeWebp(pixels, { lossless: 1, method: 2, quality: 30, exact: 1 }));
}
