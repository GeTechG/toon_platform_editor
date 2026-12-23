import { FIXED_POINT_SCALE } from '../format/constants';
import type { ToonDocument } from '../format/types';
import type { Canvas2DLike } from '../render/canvas2d';
import type { Viewport } from '../render/contract';
import { sheetRaster } from '../ui/viewport';
import type { WarmOrder, WarmReport } from './warm';

export interface WarmRenderer {
  render(doc: ToonDocument, frameIndex: number, target: Canvas2DLike, viewport: Viewport): void;
  dispose(): void;
}

export interface WarmBitmap {
  readonly width: number;
  readonly height: number;
  close(): void;
}

export interface WarmContext {
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: unknown, dx: number, dy: number): void;
  putImageData(imageData: ImageData, dx: number, dy: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
}

export interface WarmCanvas {
  width: number;
  height: number;
  getContext(id: '2d', options?: { willReadFrequently?: boolean }): WarmContext | null;
  convertToBlob?: (options?: { type?: string }) => Promise<Blob>;
}

export interface WarmHandlerDeps {
  readonly renderer: WarmRenderer;
  readonly createCanvas: (width: number, height: number) => WarmCanvas | null;
  readonly createBitmap?: (blob: Blob) => Promise<WarmBitmap>;
  readonly post: (report: WarmReport, transfer?: Transferable[]) => void;
}

/**
 * Stateful per-worker handler that reuses one sheet canvas and one renderer
 * across orders. Render orders never block on PNG encoding; optional encode
 * orders run only when no raw frames are waiting, and decode orders close
 * temporary ImageBitmaps immediately before transferring ImageData.
 */
export function createWarmHandler(deps: WarmHandlerDeps): (order: WarmOrder) => Promise<void> {
  const { renderer, createCanvas, createBitmap, post } = deps;
  let canvas: WarmCanvas | null = null;

  function sheet(width: number, height: number): WarmContext | null {
    if (!canvas || canvas.width !== width || canvas.height !== height) {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        renderer.dispose();
      }
      canvas = createCanvas(width, height);
    }
    if (!canvas) return null;
    // Made for reading back: every frame drawn on it is read once and handed on.
    return canvas.getContext('2d', { willReadFrequently: true });
  }

  return async (order: WarmOrder): Promise<void> => {
    try {
      if ('encode' in order) {
        const { index, frame } = order.encode;
        const ctx = sheet(frame.width, frame.height);
        if (!ctx || !canvas || !createBitmap || typeof canvas.convertToBlob !== 'function') {
          post({ encodeUnavailable: true });
          post({ done: true, ok: true });
          return;
        }
        try {
          ctx.putImageData(frame, 0, 0);
          const blob = await canvas.convertToBlob({ type: 'image/png' });
          if (blob.size > 0) post({ index, blob });
          else post({ encodeFailed: index });
        } catch {
          post({ encodeFailed: index });
        }
        post({ done: true, ok: true });
        return;
      }

      if ('decode' in order) {
        const { index, blob, width, height } = order.decode;
        const ctx = sheet(width, height);
        if (!ctx) {
          post({ done: true, ok: false });
          return;
        }
        if (!createBitmap) {
          post({ decodeFailed: index, unavailable: true });
          post({ done: true, ok: true });
          return;
        }
        let bitmap: WarmBitmap | null = null;
        try {
          bitmap = await createBitmap(blob);
          if (bitmap.width !== width || bitmap.height !== height) {
            post({ decodeFailed: index });
          } else {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, width, height);
            ctx.drawImage(bitmap, 0, 0);
            const frame = ctx.getImageData(0, 0, width, height);
            post({ index, frame }, [frame.data.buffer]);
          }
        } catch {
          post({ decodeFailed: index });
        } finally {
          bitmap?.close();
        }
        post({ done: true, ok: true });
        return;
      }

      const { doc, frames } = order;
      const raster = sheetRaster(doc);
      const ctx = sheet(raster.width, raster.height);
      if (!ctx || !canvas) {
        post({ done: true, ok: false });
        return;
      }
      const viewport: Viewport = { scale: raster.level / FIXED_POINT_SCALE, dpr: 1 };
      for (const index of frames) {
        renderer.render(doc, index, ctx as unknown as Canvas2DLike, viewport);
        const frame = ctx.getImageData(0, 0, raster.width, raster.height);
        post({ index, frame }, [frame.data.buffer]);
      }
      post({ done: true, ok: true });
    } catch {
      // No room for another frame, canvas setup failed, or a stroke threw:
      // signal failure so the crew falls back to on-page rendering instead of stranding the frame.
      post({ done: true, ok: false });
    }
  };
}
