import { webpStill } from '../export/webp';

type Request = { resolve: (bytes: Uint8Array<ArrayBuffer>) => void; reject: (error: Error) => void };
type Reply = { id: number; bytes?: Uint8Array<ArrayBuffer> };

export interface EncodeRasterOptions {
  /** Override for main-thread encoding when worker is unavailable before transfer. */
  readonly mainThreadEncode?: (pixels: ImageData) => Promise<Uint8Array<ArrayBuffer>>;
}

const requests = new Map<number, Request>();
let worker: Worker | null | undefined;
let sequence = 0;

/** Resets cached encoder worker state (used in tests). */
export function resetRasterEncoder(): void {
  if (worker) {
    worker.terminate();
  }
  worker = undefined;
  requests.clear();
}

function encoder(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') {
    worker = null;
    return null;
  }
  try {
    const created = new Worker(new URL('./raster-encode-worker.ts', import.meta.url), { type: 'module' });
    created.onmessage = ({ data }: MessageEvent<Reply>) => {
      const request = requests.get(data.id);
      requests.delete(data.id);
      if (data.bytes) request?.resolve(data.bytes);
      else request?.reject(new Error('Lossless WebP encoding failed'));
    };
    created.onerror = () => {
      created.terminate();
      worker = null;
      for (const request of requests.values()) request.reject(new Error('Raster encoder is unavailable'));
      requests.clear();
    };
    worker = created;
  } catch {
    worker = null;
  }
  return worker;
}

/**
 * Encodes RGBA pixels to lossless WebP via zero-copy `ArrayBuffer` transfer to
 * the encoder worker.
 *
 * - If the worker is unavailable *before* transfer, falls back cleanly to
 *   main-thread encoding.
 * - If the worker crashes or rejects *after* transfer (buffer is detached),
 *   aborts cleanly as a hard failure without reading the detached buffer.
 */
export async function encodeRasterPixels(
  pixels: ImageData,
  options: EncodeRasterOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const encode = encoder();
  if (encode) {
    const id = ++sequence;
    const buffer = pixels.data.buffer;
    const isExactBuffer = pixels.data.byteOffset === 0 && pixels.data.byteLength === buffer.byteLength;
    const transferBuffer = isExactBuffer
      ? buffer
      : pixels.data.slice().buffer;
    let transferred = false;
    try {
      return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        requests.set(id, { resolve, reject });
        encode.postMessage(
          { id, buffer: transferBuffer, width: pixels.width, height: pixels.height },
          [transferBuffer],
        );
        transferred = true;
      });
    } catch (err) {
      requests.delete(id);
      // Once ownership transferred (buffer detached), NEVER fall back to main
      // thread or touch the detached buffer: surface as hard failure.
      if (transferred || transferBuffer.byteLength === 0) {
        throw err instanceof Error ? err : new Error('Raster encoder failed after buffer transfer');
      }
      // Worker refused postMessage before detaching the buffer: fall back below.
    }
  }
  if (options.mainThreadEncode) {
    return options.mainThreadEncode(pixels);
  }
  return new Uint8Array(await webpStill(null, () => pixels, 1));
}
