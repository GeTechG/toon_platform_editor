import decodeWebp from '@jsquash/webp/decode';
import { renderBlurDabsToRgba } from '../raster-brushes/renderer';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import type { Rect } from './raster-paint';

export interface BlurPixelJob {
  readonly area: Rect;
  readonly source?: { readonly rect: Rect; readonly blob: Blob };
  readonly dabs: Float32Array;
  readonly count: number;
  readonly preset: RasterBrushPresetBodyV1;
  readonly color: string;
}

/** Preserve stored RGBA outside the dabs by bypassing Canvas readback on commit. */
export async function prepareBlurPixels(job: BlurPixelJob): Promise<Uint8ClampedArray<ArrayBuffer> | null> {
  const { area, source } = job;
  const pixels = new Uint8ClampedArray(area.width * area.height * 4);
  if (source) {
    const image = await decodeWebp(await source.blob.arrayBuffer());
    if (image.width !== source.rect.width || image.height !== source.rect.height) {
      throw new Error('Raster drawing dimensions do not match the cel');
    }
    const left = source.rect.x - area.x;
    const top = source.rect.y - area.y;
    const rowBytes = image.width * 4;
    for (let row = 0; row < image.height; row++) {
      const start = row * rowBytes;
      pixels.set(image.data.subarray(start, start + rowBytes), ((top + row) * area.width + left) * 4);
    }
  }
  const changed = renderBlurDabsToRgba(pixels, area.width, area.height, job.dabs, 0, job.count,
    job.preset, job.color, { offsetX: -area.x, offsetY: -area.y });
  return changed ? pixels : null;
}
