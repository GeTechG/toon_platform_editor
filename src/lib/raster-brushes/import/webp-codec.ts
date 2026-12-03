import decodeWebp from '@jsquash/webp/decode';
import encodeWebp from '@jsquash/webp/encode';
import { BRUSH_IMPORT_LIMITS, BrushImportError } from './limits';

export interface WebpHeaderInfo {
  readonly width: number;
  readonly height: number;
  readonly lossless: boolean;
}

export interface WebpDimensionOptions {
  readonly maxWidth?: number;
  readonly maxHeight?: number;
}

/**
 * Parses a RIFF/WEBP container header without decoding pixels to verify:
 * 1) valid RIFF/WEBP magic,
 * 2) presence of VP8L (lossless) chunk,
 * 3) dimensions within bounds BEFORE allocating any pixel buffer.
 */
export function parseLosslessWebpHeader(bytes: Uint8Array, options: WebpDimensionOptions = {}): WebpHeaderInfo {
  const maxWidth = options.maxWidth ?? BRUSH_IMPORT_LIMITS.maxImageDimension;
  const maxHeight = options.maxHeight ?? BRUSH_IMPORT_LIMITS.maxImageDimension;
  if (bytes.byteLength < 21) {
    throw new BrushImportError('TOONBRUSH_INVALID', 'Asset is too small to be a valid WebP image');
  }
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== 'RIFF' || webp !== 'WEBP') {
    throw new BrushImportError('TOONBRUSH_INVALID', 'Brush asset is not a RIFF/WEBP container');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let lossless = false;

  let at = 12;
  while (at + 8 <= bytes.byteLength) {
    const tag = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    const size = view.getUint32(at + 4, true);
    const payloadStart = at + 8;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > bytes.byteLength) {
      throw new BrushImportError('TOONBRUSH_INVALID', `Truncated WebP chunk ${tag}`);
    }

    if (tag === 'VP8X' && size >= 10) {
      width = 1 + (bytes[payloadStart + 4] | (bytes[payloadStart + 5] << 8) | (bytes[payloadStart + 6] << 16));
      height = 1 + (bytes[payloadStart + 7] | (bytes[payloadStart + 8] << 8) | (bytes[payloadStart + 9] << 16));
    } else if (tag === 'VP8L' && size >= 5) {
      if (bytes[payloadStart] !== 0x2f) {
        throw new BrushImportError('TOONBRUSH_INVALID', 'Invalid VP8L lossless signature byte');
      }
      const bits = view.getUint32(payloadStart + 1, true);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      lossless = true;
      break;
    } else if (tag === 'VP8 ') {
      throw new BrushImportError('TOONBRUSH_INVALID', 'Brush assets must be lossless WebP (VP8L), not lossy VP8');
    }

    at = payloadEnd + (size & 1);
  }

  if (!lossless) {
    throw new BrushImportError('TOONBRUSH_INVALID', 'Brush WebP asset missing VP8L lossless chunk');
  }
  if (
    width < BRUSH_IMPORT_LIMITS.minImageDimension
    || width > maxWidth
    || height < BRUSH_IMPORT_LIMITS.minImageDimension
    || height > maxHeight
  ) {
    throw new BrushImportError(
      'PNG_DIMENSIONS_OUT_OF_RANGE',
      `WebP tip dimensions ${width}x${height} outside ${BRUSH_IMPORT_LIMITS.minImageDimension}..${maxWidth}x${maxHeight}`,
      { width, height, min: BRUSH_IMPORT_LIMITS.minImageDimension, max: Math.max(maxWidth, maxHeight) },
    );
  }
  return { width, height, lossless: true };
}

/**
 * Validates the RIFF/VP8L header and dimension bounds FIRST,
 * then performs a real bounded WebP decode so truncated or corrupt lossless
 * payloads are rejected at import time rather than failing after install (F6).
 */
export async function verifyLosslessWebpDecodable(
  bytes: Uint8Array,
  options: WebpDimensionOptions = {},
): Promise<WebpHeaderInfo> {
  const info = parseLosslessWebpHeader(bytes, options);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  let decoded: ImageData;
  try {
    decoded = await decodeWebp(copy.buffer);
  } catch (err) {
    throw new BrushImportError(
      'TOONBRUSH_INVALID',
      `WebP brush asset failed to decode: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    !decoded
    || decoded.width !== info.width
    || decoded.height !== info.height
    || decoded.data.byteLength !== info.width * info.height * 4
  ) {
    throw new BrushImportError('TOONBRUSH_INVALID', 'Decoded WebP dimensions do not match VP8L header');
  }
  return info;
}

/**
 * Encodes an RGBA pixel buffer as lossless WebP using `@jsquash/webp/encode`
 * (DOM-free, worker-safe, deterministic).
 */
export async function encodeLosslessWebp(
  width: number,
  height: number,
  rgba: Uint8ClampedArray,
  options: WebpDimensionOptions = {},
): Promise<Uint8Array> {
  const maxWidth = options.maxWidth ?? BRUSH_IMPORT_LIMITS.maxImageDimension;
  const maxHeight = options.maxHeight ?? BRUSH_IMPORT_LIMITS.maxImageDimension;
  if (
    width < BRUSH_IMPORT_LIMITS.minImageDimension
    || width > maxWidth
    || height < BRUSH_IMPORT_LIMITS.minImageDimension
    || height > maxHeight
  ) {
    throw new BrushImportError(
      'PNG_DIMENSIONS_OUT_OF_RANGE',
      `Tip dimensions ${width}x${height} outside ${BRUSH_IMPORT_LIMITS.minImageDimension}..${maxWidth}x${maxHeight}`,
      { width, height },
    );
  }
  const encoded = await encodeWebp({ data: rgba, width, height } as ImageData, { lossless: 1 });
  return new Uint8Array(encoded);
}
