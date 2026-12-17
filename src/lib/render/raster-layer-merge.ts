import { FIXED_POINT_SCALE } from '../format/constants';
import { rasterSheetSize } from '../format/studio-document';
import type { Cell, Frame, ToonDocument } from '../format/types';
import { cellHasInk } from '../model/cells';
import { evaluateLayerKeyframes, resolveLayerRenderState } from '../model/keyframes';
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
    const sourceLayers = doc.layers.slice(upperIndex - 1, upperIndex + 1);
    const layers = sourceLayers.map((layer) => ({ ...layer, frames: [] as Cell[] }));
    const pairDoc = { ...doc, layers };
    const frames: Cell[] = [];
    for (let tick = 0; tick < pairs.length; tick++) {
      const pair = pairs[tick];
      if (!current()) return undefined;
      if (!pair) {
        frames.push(null);
        continue;
      }
      const states = sourceLayers.map((layer) => resolveLayerRenderState(layer, tick, doc.width, doc.height, true));
      if (!pair.some((cell, index) => !states[index].zeroScale && states[index].opacity > 0 && cellHasInk(cell))) {
        frames.push({ strokes: [] });
        continue;
      }
      for (let i = 0; i < 2; i++) {
        layers[i].frames[0] = pair[i];
        if (sourceLayers[i].keyframes?.length) {
          const ev = evaluateLayerKeyframes(sourceLayers[i], tick);
          layers[i].keyframes = [{
            f: 0,
            x: ev.x,
            y: ev.y,
            sx: ev.sx,
            sy: ev.sy,
            r: ev.r,
            px: ev.px,
            py: ev.py,
            o: ev.o,
          }];
        } else {
          delete layers[i].keyframes;
        }
      }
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
