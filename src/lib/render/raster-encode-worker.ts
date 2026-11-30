import { webpStill } from '../export/webp';

interface Request {
  id: number;
  buffer: ArrayBuffer;
  width: number;
  height: number;
}

self.onmessage = async ({ data: { id, buffer, width, height } }: MessageEvent<Request>) => {
  try {
    const data = new Uint8ClampedArray(buffer);
    const pixels = typeof ImageData !== 'undefined'
      ? new ImageData(data, width, height)
      : ({ data, width, height } as ImageData);
    const bytes = new Uint8Array(await webpStill(null, () => pixels, 1));
    self.postMessage({ id, bytes }, { transfer: [bytes.buffer] });
  } catch {
    self.postMessage({ id });
  }
};
