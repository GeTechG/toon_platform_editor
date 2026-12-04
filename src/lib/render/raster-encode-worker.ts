import { webpStill } from '../export/webp';
import { encodeRasterDab, type RasterDabPixelJob } from './raster-pixels';

interface Request {
  id: number;
  kind?: undefined;
  buffer: ArrayBuffer;
  width: number;
  height: number;
}

self.onmessage = async ({ data: request }: MessageEvent<Request | { id: number; kind: 'dab-commit'; job: RasterDabPixelJob }>) => {
  const { id } = request;
  try {
    if (request.kind === 'dab-commit') {
      const dabResult = await encodeRasterDab(request.job);
      const transfer = dabResult.kind === 'cel' ? [dabResult.bytes.buffer] : [];
      self.postMessage({ id, dabResult }, { transfer });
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
