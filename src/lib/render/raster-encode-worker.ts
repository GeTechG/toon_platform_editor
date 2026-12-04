import { webpStill } from '../export/webp';
import { prepareBlurPixels, type BlurPixelJob } from './raster-blur-pixels';

interface Request {
  id: number;
  kind?: undefined;
  buffer: ArrayBuffer;
  width: number;
  height: number;
}

self.onmessage = async ({ data: request }: MessageEvent<Request | { id: number; kind: 'blur'; job: BlurPixelJob }>) => {
  const { id } = request;
  try {
    if (request.kind === 'blur') {
      const pixels = await prepareBlurPixels(request.job);
      self.postMessage({ id, blurPixels: pixels?.buffer ?? null }, { transfer: pixels ? [pixels.buffer] : [] });
      return;
    }
    const { buffer, width, height } = request;
    const data = new Uint8ClampedArray(buffer);
    const pixels = typeof ImageData !== 'undefined'
      ? new ImageData(data, width, height)
      : ({ data, width, height } as ImageData);
    const bytes = new Uint8Array(await webpStill(null, () => pixels, 1));
    self.postMessage({ id, bytes }, { transfer: [bytes.buffer] });
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : undefined });
  }
};
