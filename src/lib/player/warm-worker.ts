// One of the crew that rasterizes a film for the player (`warm.ts`): draws its
// share of the frames with the renderer everyone draws with, into the bitmap
// of the sheet, and hands the pixels back.

import { Canvas2DFrameRenderer } from '../render/canvas2d';
import type { WarmOrder, WarmReport } from './warm';
import { createWarmHandler, type WarmCanvas } from './warm-worker-handler';

const post = (report: WarmReport, transfer: Transferable[] = []): void => {
  (self as unknown as Worker).postMessage(report, transfer);
};

const handleOrder = createWarmHandler({
  renderer: new Canvas2DFrameRenderer(),
  createCanvas: (width, height) =>
    typeof OffscreenCanvas !== 'undefined'
      ? (new OffscreenCanvas(width, height) as unknown as WarmCanvas)
      : null,
  createBitmap: typeof createImageBitmap === 'function' ? (blob) => createImageBitmap(blob) : undefined,
  post,
});

self.onmessage = (e: MessageEvent<WarmOrder>) => {
  void handleOrder(e.data).catch(() => {
    post({ done: true, ok: false });
  });
};
