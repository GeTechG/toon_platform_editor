import { encodeRasterDab, encodeRasterEditWebp, type EncodedRasterDab, type RasterDabPixelJob } from './raster-pixels';

type Request = { receive: (reply: Reply) => void; reject: (error: Error) => void };
type Reply = { id: number; bytes?: Uint8Array<ArrayBuffer>; dabResult?: EncodedRasterDab; error?: string };

class RasterWorkerUnavailableError extends Error {}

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
    // Bypass responses cached with the old worker CSP while keeping the
    // original URL available to tabs that loaded the previous release.
    const created = new Worker(
      new URL('./raster-encode-worker.ts', import.meta.url).href + (import.meta.env.PROD ? '?wasm-csp=1' : ''),
      { type: 'module' },
    );
    created.onmessage = ({ data }: MessageEvent<Reply>) => {
      const request = requests.get(data.id);
      requests.delete(data.id);
      request?.receive(data);
    };
    created.onerror = () => {
      created.terminate();
      worker = null;
      for (const request of requests.values()) request.reject(new RasterWorkerUnavailableError('Raster encoder is unavailable'));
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
        requests.set(id, {
          receive: ({ bytes }) => {
            if (bytes) resolve(bytes);
            else reject(new Error('Lossless WebP encoding failed'));
          },
          reject,
        });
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
  return await encodeRasterEditWebp(pixels);
}

export async function encodeRasterDabOffThread(job: RasterDabPixelJob): Promise<EncodedRasterDab> {
  const background = encoder();
  if (!background) return encodeRasterDab(job);
  const id = ++sequence;
  let sent = false;
  try {
    return await new Promise<EncodedRasterDab>((resolve, reject) => {
      requests.set(id, {
        receive: ({ dabResult, error }) => {
          if (!dabResult) reject(new Error(error ?? 'Raster brush failed'));
          else resolve(dabResult);
        },
        reject,
      });
      // The pending preview still uses these dabs while the commit writes the cel.
      background.postMessage({ id, kind: 'dab-commit', job });
      sent = true;
    });
  } catch (error) {
    requests.delete(id);
    if (sent && !(error instanceof RasterWorkerUnavailableError)) throw error;
    return encodeRasterDab(job);
  }
}
