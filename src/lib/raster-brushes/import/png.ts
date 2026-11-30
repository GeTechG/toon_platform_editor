import { compressBytes, crc32, decompressBounded, decompressBoundedChunks } from './deflate';
import { BRUSH_IMPORT_LIMITS, BrushImportError } from './limits';

export const MAX_PNG_CHUNKS = 4096;

export type PngTextChunkKind = 'tEXt' | 'zTXt' | 'iTXt';

export interface PngTextChunk {
  readonly kind: PngTextChunkKind;
  readonly keyword: string;
  readonly text: string;
}

export interface PngEncodeTextChunk extends PngTextChunk {
  readonly compressed?: boolean;
}

export interface PngMetadataAndHeader {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlace: number;
  readonly textChunks: readonly PngTextChunk[];
}

export interface PngReadLimits {
  readonly minDimension?: number;
  readonly maxDimension?: number;
  readonly maxTextBytes?: number;
  readonly maxUncompressedBytes?: number;
}

export interface DecodedPngImage {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bitDepth: number;
  readonly rgba: Uint8ClampedArray;
  readonly textChunks: readonly PngTextChunk[];
}

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const latin1Decoder = new TextDecoder('latin1');
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

function encodeLatin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    out[i] = s.charCodeAt(i) & 0xff;
  }
  return out;
}

function assertPngSignature(bytes: Uint8Array): void {
  if (bytes.byteLength < 33) {
    throw new BrushImportError('PNG_MALFORMED', 'File too small to be a PNG image');
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new BrushImportError('PNG_MALFORMED', 'Invalid PNG signature');
    }
  }
}

interface ParsedIhdr {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlace: number;
}

/**
 * Validates PNG signature and IHDR FIRST (before scanning any further chunks),
 * then streams chunks one by one enforcing `MAX_PNG_CHUNKS` and checking for `IEND`.
 */
async function scanPngWithIhdrFirst(
  bytes: Uint8Array,
  limits: PngReadLimits,
  onChunk: (type: string, data: Uint8Array) => Promise<void> | void,
): Promise<ParsedIhdr> {
  assertPngSignature(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // First chunk MUST be IHDR at offset 8
  if (bytes.byteLength < 8 + 12 + 13) {
    throw new BrushImportError('PNG_MALFORMED', 'Truncated PNG IHDR chunk');
  }
  const ihdrLen = view.getUint32(8, false);
  const ihdrType = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (ihdrType !== 'IHDR' || ihdrLen !== 13) {
    throw new BrushImportError('PNG_MALFORMED', 'PNG must begin with a valid 13-byte IHDR chunk');
  }
  const ihdr = parseIhdr(bytes.subarray(16, 29), limits);

  let pos = 33; // 8 sig + 4 len + 4 type + 13 data + 4 crc
  let chunkCount = 1;
  let sawIend = false;

  while (pos < bytes.byteLength) {
    chunkCount++;
    if (chunkCount > MAX_PNG_CHUNKS) {
      throw new BrushImportError('PNG_DECOMPRESS_LIMIT', `PNG exceeds maximum chunk count (${MAX_PNG_CHUNKS})`);
    }
    if (pos + 12 > bytes.byteLength) {
      throw new BrushImportError('PNG_MALFORMED', 'Truncated PNG chunk header');
    }
    const length = view.getUint32(pos, false);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) {
      throw new BrushImportError('PNG_MALFORMED', `Truncated PNG chunk ${type}`);
    }
    const data = bytes.subarray(dataStart, dataEnd);
    pos = dataEnd + 4;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
    await onChunk(type, data);
  }

  if (!sawIend) {
    throw new BrushImportError('PNG_MALFORMED', 'PNG missing IEND chunk');
  }
  return ihdr;
}

function parseIhdr(
  data: Uint8Array,
  limits: PngReadLimits,
): { width: number; height: number; bitDepth: number; colorType: number; interlace: number } {
  if (data.byteLength !== 13) {
    throw new BrushImportError('PNG_MALFORMED', 'Invalid PNG IHDR chunk length');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = view.getUint32(0, false);
  const height = view.getUint32(4, false);
  const bitDepth = data[8];
  const colorType = data[9];
  const compression = data[10];
  const filter = data[11];
  const interlace = data[12];

  const minDim = limits.minDimension ?? BRUSH_IMPORT_LIMITS.minImageDimension;
  const maxDim = limits.maxDimension ?? BRUSH_IMPORT_LIMITS.maxImageDimension;
  if (width < minDim || width > maxDim || height < minDim || height > maxDim) {
    throw new BrushImportError(
      'PNG_DIMENSIONS_OUT_OF_RANGE',
      `PNG dimensions ${width}x${height} outside allowed range ${minDim}..${maxDim}`,
      { width, height, min: minDim, max: maxDim },
    );
  }
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    throw new BrushImportError('PNG_MALFORMED', 'Unsupported PNG compression/filter/interlace method');
  }
  const validDepths: Record<number, readonly number[]> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  const allowed = validDepths[colorType];
  if (!allowed || !allowed.includes(bitDepth)) {
    throw new BrushImportError('PNG_MALFORMED', `Unsupported PNG colorType=${colorType} bitDepth=${bitDepth}`);
  }
  return { width, height, bitDepth, colorType, interlace };
}

async function parseTextChunk(
  type: string,
  d: Uint8Array,
  remainingTextBudget: number,
): Promise<{ entry: PngTextChunk; bytesUsed: number }> {
  // PNG keywords are at most 79 bytes; bound scan BEFORE decoding
  const maxKeywordScan = Math.min(d.byteLength, 80);
  let nul = -1;
  for (let i = 0; i < maxKeywordScan; i++) {
    if (d[i] === 0) {
      nul = i;
      break;
    }
  }
  if (nul <= 0) {
    throw new BrushImportError('PNG_MALFORMED', `Malformed ${type} chunk: missing or oversized keyword`);
  }
  if (nul + 1 > remainingTextBudget) {
    throw new BrushImportError('PNG_DECOMPRESS_LIMIT', 'PNG text metadata exceeds allowed budget');
  }
  const keyword = latin1Decoder.decode(d.subarray(0, nul));
  const payloadBudget = remainingTextBudget - (nul + 1);

  if (type === 'tEXt') {
    const raw = d.subarray(nul + 1);
    if (raw.byteLength > payloadBudget) {
      throw new BrushImportError('PNG_DECOMPRESS_LIMIT', 'PNG text metadata exceeds allowed budget');
    }
    return {
      entry: { kind: 'tEXt', keyword, text: latin1Decoder.decode(raw) },
      bytesUsed: nul + 1 + raw.byteLength,
    };
  }

  if (type === 'zTXt') {
    if (nul + 2 > d.byteLength) {
      throw new BrushImportError('PNG_MALFORMED', 'Malformed zTXt chunk');
    }
    const compMethod = d[nul + 1];
    if (compMethod !== 0) {
      throw new BrushImportError('PNG_MALFORMED', `Unsupported zTXt compression method ${compMethod}`);
    }
    const inflated = await decompressBounded(
      d.subarray(nul + 2),
      'deflate',
      payloadBudget,
      'PNG_DECOMPRESS_LIMIT',
      'PNG_MALFORMED',
    );
    return {
      entry: { kind: 'zTXt', keyword, text: latin1Decoder.decode(inflated) },
      bytesUsed: nul + 1 + inflated.byteLength,
    };
  }

  // iTXt: keyword \0 compFlag(1) compMethod(1) langTag \0 translatedKeyword \0 text
  if (nul + 3 > d.byteLength) {
    throw new BrushImportError('PNG_MALFORMED', 'Malformed iTXt chunk');
  }
  const compFlag = d[nul + 1];
  const compMethod = d[nul + 2];
  if (compFlag !== 0 && compFlag !== 1) {
    throw new BrushImportError('PNG_MALFORMED', `Invalid iTXt compression flag ${compFlag}`);
  }
  if (compFlag === 1 && compMethod !== 0) {
    throw new BrushImportError('PNG_MALFORMED', `Unsupported iTXt compression method ${compMethod}`);
  }
  const langEnd = d.indexOf(0, nul + 3);
  if (langEnd === -1 || langEnd - (nul + 3) > payloadBudget) {
    throw new BrushImportError('PNG_MALFORMED', 'Malformed iTXt chunk: missing or oversized language tag');
  }
  const transEnd = d.indexOf(0, langEnd + 1);
  if (transEnd === -1 || transEnd - (nul + 3) > payloadBudget) {
    throw new BrushImportError('PNG_MALFORMED', 'Malformed iTXt chunk: missing or oversized translated keyword');
  }
  const headerOverhead = transEnd + 1;
  if (headerOverhead > remainingTextBudget) {
    throw new BrushImportError('PNG_DECOMPRESS_LIMIT', 'PNG iTXt metadata exceeds allowed budget');
  }
  const textBudget = remainingTextBudget - headerOverhead;
  const textPayload = d.subarray(transEnd + 1);
  if (compFlag === 0) {
    if (textPayload.byteLength > textBudget) {
      throw new BrushImportError('PNG_DECOMPRESS_LIMIT', 'PNG iTXt metadata exceeds allowed budget');
    }
    return {
      entry: { kind: 'iTXt', keyword, text: utf8Decoder.decode(textPayload) },
      bytesUsed: headerOverhead + textPayload.byteLength,
    };
  }
  const inflated = await decompressBounded(
    textPayload,
    'deflate',
    textBudget,
    'PNG_DECOMPRESS_LIMIT',
    'PNG_MALFORMED',
  );
  return {
    entry: { kind: 'iTXt', keyword, text: utf8Decoder.decode(inflated) },
    bytesUsed: headerOverhead + inflated.byteLength,
  };
}

/**
 * Reads PNG IHDR (enforcing dimension limits BEFORE scanning remaining chunks
 * or allocating pixel buffers) and extracts all `tEXt`, `zTXt`, and `iTXt`
 * chunks under a bounded byte budget.
 */
export async function readPngMetadataAndHeader(
  bytes: Uint8Array,
  limits: PngReadLimits = {},
): Promise<PngMetadataAndHeader> {
  const maxTextBytes = limits.maxTextBytes ?? BRUSH_IMPORT_LIMITS.maxXmlBytes * 2;
  let usedTextBytes = 0;
  const textChunks: PngTextChunk[] = [];

  const ihdr = await scanPngWithIhdrFirst(bytes, limits, async (type, data) => {
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const remaining = Math.max(0, maxTextBytes - usedTextBytes);
      const parsed = await parseTextChunk(type, data, remaining);
      usedTextBytes += parsed.bytesUsed;
      textChunks.push(parsed.entry);
    }
  });

  return {
    ...ihdr,
    textChunks,
  };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanlines(
  raw: Uint8Array,
  offset: number,
  height: number,
  bpp: number,
  stride: number,
): { pixels: Uint8Array; nextOffset: number } {
  const out = new Uint8Array(height * stride);
  let srcPos = offset;

  for (let y = 0; y < height; y++) {
    if (srcPos + 1 + stride > raw.byteLength) {
      throw new BrushImportError('PNG_MALFORMED', 'Truncated PNG scanline data');
    }
    const filter = raw[srcPos++];
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const byte = raw[srcPos++];
      const a = x >= bpp ? out[rowOff + x - bpp] : 0;
      const b = y > 0 ? out[prevOff + x] : 0;
      const c = x >= bpp && y > 0 ? out[prevOff + x - bpp] : 0;
      let recon: number;
      switch (filter) {
        case 0: recon = byte; break;
        case 1: recon = (byte + a) & 0xff; break;
        case 2: recon = (byte + b) & 0xff; break;
        case 3: recon = (byte + ((a + b) >> 1)) & 0xff; break;
        case 4: recon = (byte + paethPredictor(a, b, c)) & 0xff; break;
        default:
          throw new BrushImportError('PNG_MALFORMED', `Unknown PNG filter type ${filter}`);
      }
      out[rowOff + x] = recon;
    }
  }

  return { pixels: out, nextOffset: srcPos };
}

function sampleSubByte(row: Uint8Array, rowOff: number, x: number, bitDepth: number): number {
  const pixelsPerByte = 8 / bitDepth;
  const byte = row[rowOff + Math.floor(x / pixelsPerByte)];
  const shift = 8 - bitDepth - (x % pixelsPerByte) * bitDepth;
  const mask = (1 << bitDepth) - 1;
  return (byte >> shift) & mask;
}

function expandGrayTo8(val: number, bitDepth: number): number {
  if (bitDepth === 8) return val;
  if (bitDepth === 1) return val ? 255 : 0;
  if (bitDepth === 2) return val * 85;
  if (bitDepth === 4) return val * 17;
  return val;
}

function writePassToRgba(
  unfiltered: Uint8Array,
  passW: number,
  passH: number,
  stride: number,
  colorType: number,
  bitDepth: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
  dst: Uint8ClampedArray,
  fullW: number,
  x0: number,
  y0: number,
  dx: number,
  dy: number,
): void {
  const trnsGray = colorType === 0 && trns && trns.byteLength >= 2
    ? ((trns[0] << 8) | trns[1])
    : -1;
  const trnsRgb = colorType === 2 && trns && trns.byteLength >= 6
    ? [((trns[0] << 8) | trns[1]), ((trns[2] << 8) | trns[3]), ((trns[4] << 8) | trns[5])]
    : null;

  for (let py = 0; py < passH; py++) {
    const rowOff = py * stride;
    const dstY = y0 + py * dy;
    for (let px = 0; px < passW; px++) {
      const dstX = x0 + px * dx;
      const o = (dstY * fullW + dstX) * 4;

      if (colorType === 0) {
        let rawVal: number;
        let g: number;
        if (bitDepth < 8) {
          rawVal = sampleSubByte(unfiltered, rowOff, px, bitDepth);
          g = expandGrayTo8(rawVal, bitDepth);
        } else if (bitDepth === 8) {
          rawVal = unfiltered[rowOff + px];
          g = rawVal;
        } else {
          const idx = rowOff + px * 2;
          rawVal = (unfiltered[idx] << 8) | unfiltered[idx + 1];
          g = unfiltered[idx];
        }
        dst[o] = g;
        dst[o + 1] = g;
        dst[o + 2] = g;
        dst[o + 3] = rawVal === trnsGray ? 0 : 255;
      } else if (colorType === 2) {
        if (bitDepth === 8) {
          const idx = rowOff + px * 3;
          const r = unfiltered[idx];
          const g = unfiltered[idx + 1];
          const b = unfiltered[idx + 2];
          dst[o] = r;
          dst[o + 1] = g;
          dst[o + 2] = b;
          dst[o + 3] = trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2] ? 0 : 255;
        } else {
          const idx = rowOff + px * 6;
          const r16 = (unfiltered[idx] << 8) | unfiltered[idx + 1];
          const g16 = (unfiltered[idx + 2] << 8) | unfiltered[idx + 3];
          const b16 = (unfiltered[idx + 4] << 8) | unfiltered[idx + 5];
          dst[o] = unfiltered[idx];
          dst[o + 1] = unfiltered[idx + 2];
          dst[o + 2] = unfiltered[idx + 4];
          dst[o + 3] = trnsRgb && r16 === trnsRgb[0] && g16 === trnsRgb[1] && b16 === trnsRgb[2] ? 0 : 255;
        }
      } else if (colorType === 3) {
        if (!plte) {
          throw new BrushImportError('PNG_MALFORMED', 'Indexed PNG missing PLTE chunk');
        }
        const index = bitDepth < 8
          ? sampleSubByte(unfiltered, rowOff, px, bitDepth)
          : unfiltered[rowOff + px];
        if (index * 3 + 2 >= plte.byteLength) {
          throw new BrushImportError('PNG_MALFORMED', `Palette index ${index} out of range`);
        }
        dst[o] = plte[index * 3];
        dst[o + 1] = plte[index * 3 + 1];
        dst[o + 2] = plte[index * 3 + 2];
        dst[o + 3] = trns && index < trns.byteLength ? trns[index] : 255;
      } else if (colorType === 4) {
        if (bitDepth === 8) {
          const idx = rowOff + px * 2;
          const g = unfiltered[idx];
          dst[o] = g;
          dst[o + 1] = g;
          dst[o + 2] = g;
          dst[o + 3] = unfiltered[idx + 1];
        } else {
          const idx = rowOff + px * 4;
          const g = unfiltered[idx];
          dst[o] = g;
          dst[o + 1] = g;
          dst[o + 2] = g;
          dst[o + 3] = unfiltered[idx + 2];
        }
      } else if (colorType === 6) {
        if (bitDepth === 8) {
          const idx = rowOff + px * 4;
          dst[o] = unfiltered[idx];
          dst[o + 1] = unfiltered[idx + 1];
          dst[o + 2] = unfiltered[idx + 2];
          dst[o + 3] = unfiltered[idx + 3];
        } else {
          const idx = rowOff + px * 8;
          dst[o] = unfiltered[idx];
          dst[o + 1] = unfiltered[idx + 2];
          dst[o + 2] = unfiltered[idx + 4];
          dst[o + 3] = unfiltered[idx + 6];
        }
      }
    }
  }
}

const ADAM7_PASSES: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

/**
 * Worker-safe bounded PNG decoder (zero DOM / Canvas). Enforces IHDR dimension
 * limits (`1..2048` px) and bounded zlib inflation BEFORE allocating pixel
 * buffers.
 */
export async function decodePngRgba(
  bytes: Uint8Array,
  limits: PngReadLimits = {},
): Promise<DecodedPngImage> {
  const maxTextBytes = limits.maxTextBytes ?? BRUSH_IMPORT_LIMITS.maxXmlBytes * 2;
  const maxUncompressed = limits.maxUncompressedBytes ?? BRUSH_IMPORT_LIMITS.maxUncompressedBytes;

  let usedTextBytes = 0;
  const textChunks: PngTextChunk[] = [];
  const idatParts: Uint8Array[] = [];
  let idatTotal = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;

  const ihdr = await scanPngWithIhdrFirst(bytes, limits, async (type, data) => {
    if (type === 'IDAT') {
      idatTotal += data.byteLength;
      if (idatTotal > maxUncompressed) {
        throw new BrushImportError('PNG_DECOMPRESS_LIMIT', 'PNG compressed IDAT stream exceeds allowed budget');
      }
      idatParts.push(data);
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const remaining = Math.max(0, maxTextBytes - usedTextBytes);
      const parsed = await parseTextChunk(type, data, remaining);
      usedTextBytes += parsed.bytesUsed;
      textChunks.push(parsed.entry);
    }
  });

  if (idatTotal === 0) {
    throw new BrushImportError('PNG_MALFORMED', 'PNG contains no IDAT image data');
  }

  const channels = ihdr.colorType === 0 ? 1
    : ihdr.colorType === 2 ? 3
      : ihdr.colorType === 3 ? 1
        : ihdr.colorType === 4 ? 2
          : 4;
  const bitsPerPixel = channels * ihdr.bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));

  let expectedRawBytes = 0;
  if (ihdr.interlace === 0) {
    const stride = Math.ceil((ihdr.width * bitsPerPixel) / 8);
    expectedRawBytes = ihdr.height * (1 + stride);
  } else {
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      const pw = Math.ceil((ihdr.width - x0) / dx);
      const ph = Math.ceil((ihdr.height - y0) / dy);
      if (pw > 0 && ph > 0) {
        expectedRawBytes += ph * (1 + Math.ceil((pw * bitsPerPixel) / 8));
      }
    }
  }

  // Stream IDAT slices directly into bounded inflater without copying into a concatenated buffer
  const inflateBudget = Math.min(maxUncompressed, expectedRawBytes + 64);
  const inflated = await decompressBoundedChunks(
    idatParts,
    'deflate',
    inflateBudget,
    'PNG_DECOMPRESS_LIMIT',
    'PNG_MALFORMED',
  );

  const rgba = new Uint8ClampedArray(ihdr.width * ihdr.height * 4);
  if (ihdr.interlace === 0) {
    const stride = Math.ceil((ihdr.width * bitsPerPixel) / 8);
    const { pixels } = unfilterScanlines(inflated, 0, ihdr.height, bpp, stride);
    writePassToRgba(
      pixels, ihdr.width, ihdr.height, stride, ihdr.colorType, ihdr.bitDepth,
      plte, trns, rgba, ihdr.width, 0, 0, 1, 1,
    );
  } else {
    let cursor = 0;
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      const pw = Math.ceil((ihdr.width - x0) / dx);
      const ph = Math.ceil((ihdr.height - y0) / dy);
      if (pw <= 0 || ph <= 0) continue;
      const stride = Math.ceil((pw * bitsPerPixel) / 8);
      const { pixels, nextOffset } = unfilterScanlines(inflated, cursor, ph, bpp, stride);
      cursor = nextOffset;
      writePassToRgba(
        pixels, pw, ph, stride, ihdr.colorType, ihdr.bitDepth,
        plte, trns, rgba, ihdr.width, x0, y0, dx, dy,
      );
    }
  }

  return {
    width: ihdr.width,
    height: ihdr.height,
    colorType: ihdr.colorType,
    bitDepth: ihdr.bitDepth,
    rgba,
    textChunks,
  };
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.byteLength));
  view.setUint32(8 + data.byteLength, crc, false);
  return out;
}

/**
 * Pure-TS worker-safe RGBA PNG encoder with optional `tEXt`/`zTXt`/`iTXt`
 * metadata chunks.
 */
export async function encodePngRgba(
  width: number,
  height: number,
  rgba: Uint8ClampedArray | Uint8Array,
  options: { readonly textChunks?: readonly PngEncodeTextChunk[] } = {},
): Promise<Uint8Array> {
  if (width < 1 || height < 1 || rgba.byteLength !== width * height * 4) {
    throw new Error(`Invalid RGBA buffer for PNG ${width}x${height}`);
  }

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    raw[rowStart] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const idatBytes = await compressBytes(raw, 'deflate');

  const chunks: Uint8Array[] = [PNG_SIG, buildPngChunk('IHDR', ihdr)];

  if (options.textChunks) {
    for (const tc of options.textChunks) {
      const kw = encodeLatin1(tc.keyword);
      if (tc.kind === 'tEXt') {
        const val = encodeLatin1(tc.text);
        const payload = new Uint8Array(kw.byteLength + 1 + val.byteLength);
        payload.set(kw, 0);
        payload[kw.byteLength] = 0;
        payload.set(val, kw.byteLength + 1);
        chunks.push(buildPngChunk('tEXt', payload));
      } else if (tc.kind === 'zTXt') {
        const comp = await compressBytes(encodeLatin1(tc.text), 'deflate');
        const payload = new Uint8Array(kw.byteLength + 2 + comp.byteLength);
        payload.set(kw, 0);
        payload[kw.byteLength] = 0;
        payload[kw.byteLength + 1] = 0;
        payload.set(comp, kw.byteLength + 2);
        chunks.push(buildPngChunk('zTXt', payload));
      } else {
        const rawText = utf8Encoder.encode(tc.text);
        const compFlag = tc.compressed ? 1 : 0;
        const textData = compFlag === 1 ? await compressBytes(rawText, 'deflate') : rawText;
        const payload = new Uint8Array(kw.byteLength + 5 + textData.byteLength);
        payload.set(kw, 0);
        payload[kw.byteLength] = 0;
        payload[kw.byteLength + 1] = compFlag;
        payload[kw.byteLength + 2] = 0; // deflate
        payload[kw.byteLength + 3] = 0; // empty lang tag
        payload[kw.byteLength + 4] = 0; // empty translated keyword
        payload.set(textData, kw.byteLength + 5);
        chunks.push(buildPngChunk('iTXt', payload));
      }
    }
  }

  chunks.push(buildPngChunk('IDAT', idatBytes));
  chunks.push(buildPngChunk('IEND', new Uint8Array(0)));

  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}
