import { FIXED_POINT_SCALE } from '../format/constants';
import { rasterSheetSize } from '../format/studio-document';
import type { Cell, Frame, ToonDocument } from '../format/types';
import { cellHasInk } from '../model/cells';
import { admitsBucketSheet } from '../raster-brushes/memory-tier';
import { Canvas2DFrameRenderer, type Canvas2DLike } from './canvas2d';
import { renderRasterFrame } from './raster-images';
import { paintRasterPixels, RasterMemoryLimitError } from './raster-paint';

/** Bake the pair on transparency at native sheet resolution, one drawing at a time. */
export async function rasterizeLayerMerge(
  doc: ToonDocument,
  upperIndex: number,
  pairs: readonly (readonly [Frame, Frame] | null)[],
  store: (hash: string, blob: Blob) => Promise<void>,
  current: () => boolean,
): Promise<Cell[] | undefined> {
  const { width, height } = rasterSheetSize(doc);
  const memory = admitsBucketSheet(width, height);
  if (!memory.ok) throw new RasterMemoryLimitError('bucket-sheet', memory.bytes, memory.limitBytes);
  const canvas: OffscreenCanvas | HTMLCanvasElement = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height });
  const renderer = new Canvas2DFrameRenderer();
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || !('getImageData' in ctx)) throw new Error('Canvas is unavailable');
    const target = ctx as unknown as Canvas2DLike;
    const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1, background: null };
    const layers = doc.layers.slice(upperIndex - 1, upperIndex + 1).map((layer) => ({ ...layer, frames: [] as Cell[] }));
    const pairDoc = { ...doc, layers };
    const frames: Cell[] = [];
    for (const pair of pairs) {
      if (!current()) return undefined;
      if (!pair) {
        frames.push(null);
        continue;
      }
      if (!pair.some((cell, index) => layers[index].opacity !== 0 && cellHasInk(cell))) {
        frames.push({ strokes: [] });
        continue;
      }
      layers[0].frames[0] = pair[0];
      layers[1].frames[0] = pair[1];
      await renderRasterFrame(renderer, pairDoc, 0, target, viewport);
      if (!current()) return undefined;
      const pixels = ctx.getImageData(0, 0, width, height).data;
      const painted = await paintRasterPixels(pixels, width, height, undefined);
      if (!current()) return undefined;
      if (painted.changed && painted.cel && painted.blob) {
        await store(painted.cel.hash, painted.blob);
        frames.push({ strokes: [], raster: painted.cel });
      } else {
        frames.push({ strokes: [] });
      }
    }
    return frames;
  } finally {
    renderer.dispose();
    canvas.width = canvas.height = 0;
  }
}
