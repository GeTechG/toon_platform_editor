import type { TipColorMode } from '../schema';
import { BRUSH_IMPORT_LIMITS, BrushImportError } from './limits';

export interface DecodedGbrV2 {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly spacing: number;
  readonly colorMode: TipColorMode;
  readonly rgba: Uint8ClampedArray;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

/**
 * Internal-only `.gbr` v2 decoder used exclusively for tip resources inside
 * Krita `.bundle` / `.kpp` packages (never exposed as a standalone GIMP import).
 * Supports 1-byte grayscale mask and 4-byte RGBA; rejects v1/v3 and dimensions
 * outside `1..2048` px before pixel allocation.
 */
export function decodeGbrV2(bytes: Uint8Array): DecodedGbrV2 {
  if (bytes.byteLength < 28) {
    throw new BrushImportError('GBR_MALFORMED', 'GBR file too small for v2 header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = view.getUint32(0, false);
  const version = view.getUint32(4, false);
  const width = view.getUint32(8, false);
  const height = view.getUint32(12, false);
  const bpp = view.getUint32(16, false);
  const magic = String.fromCharCode(bytes[20], bytes[21], bytes[22], bytes[23]);
  const spacingPct = view.getUint32(24, false);

  if (version !== 2) {
    throw new BrushImportError(
      'GBR_UNSUPPORTED_VERSION',
      `Unsupported GBR version ${version} (only GBR v2 is supported inside Krita resources)`,
      { version },
    );
  }
  if (magic !== 'GIMP') {
    throw new BrushImportError('GBR_MALFORMED', `Invalid GBR v2 magic '${magic}'`);
  }
  if (headerSize < 28 || headerSize > bytes.byteLength) {
    throw new BrushImportError('GBR_MALFORMED', `Invalid GBR header size ${headerSize}`);
  }
  if (
    width < BRUSH_IMPORT_LIMITS.minImageDimension
    || width > BRUSH_IMPORT_LIMITS.maxImageDimension
    || height < BRUSH_IMPORT_LIMITS.minImageDimension
    || height > BRUSH_IMPORT_LIMITS.maxImageDimension
  ) {
    throw new BrushImportError(
      'PNG_DIMENSIONS_OUT_OF_RANGE',
      `GBR dimensions ${width}x${height} outside ${BRUSH_IMPORT_LIMITS.minImageDimension}..${BRUSH_IMPORT_LIMITS.maxImageDimension}`,
      { width, height, min: BRUSH_IMPORT_LIMITS.minImageDimension, max: BRUSH_IMPORT_LIMITS.maxImageDimension },
    );
  }
  if (bpp !== 1 && bpp !== 4) {
    throw new BrushImportError('GBR_MALFORMED', `Unsupported GBR bytes-per-pixel ${bpp} (expected 1 or 4)`);
  }

  const pixelBytes = width * height * bpp;
  if (headerSize + pixelBytes > bytes.byteLength) {
    throw new BrushImportError('GBR_MALFORMED', 'Truncated GBR pixel data');
  }

  let nameEnd = headerSize;
  const nul = bytes.subarray(28, headerSize).indexOf(0);
  if (nul >= 0) nameEnd = 28 + nul;
  const name = utf8Decoder.decode(bytes.subarray(28, nameEnd)).trim() || 'Brush';

  const rgba = new Uint8ClampedArray(width * height * 4);
  if (bpp === 1) {
    for (let i = 0; i < width * height; i++) {
      const o = i * 4;
      rgba[o] = 255;
      rgba[o + 1] = 255;
      rgba[o + 2] = 255;
      rgba[o + 3] = bytes[headerSize + i];
    }
  } else {
    rgba.set(bytes.subarray(headerSize, headerSize + pixelBytes));
  }

  return {
    name,
    width,
    height,
    spacing: Math.max(0.02, Math.min(5.0, spacingPct / 100)),
    colorMode: bpp === 1 ? 'alpha' : 'rgba',
    rgba,
  };
}

/** Encodes a valid GBR v2 binary buffer (for test fixtures). */
export function encodeGbrV2(opts: {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly bpp: 1 | 4;
  readonly spacing: number;
  readonly pixels: Uint8Array;
}): Uint8Array {
  const nameBytes = utf8Encoder.encode(opts.name);
  const headerSize = 28 + nameBytes.byteLength + 1;
  const out = new Uint8Array(headerSize + opts.pixels.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, headerSize, false);
  view.setUint32(4, 2, false);
  view.setUint32(8, opts.width, false);
  view.setUint32(12, opts.height, false);
  view.setUint32(16, opts.bpp, false);
  out[20] = 0x47; // G
  out[21] = 0x49; // I
  out[22] = 0x4d; // M
  out[23] = 0x50; // P
  view.setUint32(24, opts.spacing, false);
  out.set(nameBytes, 28);
  out[28 + nameBytes.byteLength] = 0;
  out.set(opts.pixels, headerSize);
  return out;
}
