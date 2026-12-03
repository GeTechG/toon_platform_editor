import type { PipeAxisV1, PipeSelector, TipColorMode } from '../schema';
import { decodeGbrV2, encodeGbrV2 } from './gbr';
import { BRUSH_IMPORT_LIMITS, BrushImportError } from './limits';

export interface DecodedGihPipe {
  readonly name: string;
  readonly frameCount: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly angleOffsetDeg: number;
  readonly width: number;
  readonly height: number;
  readonly spacing: number;
  readonly colorMode: TipColorMode;
  readonly select: PipeSelector;
  readonly axes: readonly PipeAxisV1[];
  readonly rgba: Uint8ClampedArray;
}

const MAX_HEADER_SCAN_BYTES = 8192;
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

function mapGihSelector(raw: string): PipeSelector {
  switch (raw.trim().toLowerCase()) {
    case 'incremental':
      return 'incremental';
    case 'angular':
      return 'angular';
    case 'random':
      return 'random';
    case 'pressure':
      return 'pressure';
    case 'xtilt':
      return 'tiltX';
    case 'ytilt':
      return 'tiltY';
    case 'velocity':
      return 'velocity';
    default:
      return 'constant';
  }
}

function unmapGihSelector(sel: PipeSelector): string {
  if (sel === 'tiltX') return 'xtilt';
  if (sel === 'tiltY') return 'ytilt';
  return sel;
}

/**
 * Worker-safe bounded internal `.gih` (GIMP / Krita Image Hose Pipe) decoder.
 * Validates frame count, axis metadata, and EVERY inner GBR v2 header BEFORE
 * allocating any RGBA pixel buffers. Encodes frames left-to-right into a
 * uniform horizontal strip `(frameWidth * frameCount) x frameHeight`.
 */
export function decodeGih(
  bytes: Uint8Array,
  limits: Pick<typeof BRUSH_IMPORT_LIMITS, 'minImageDimension' | 'maxImageDimension' | 'maxGihFrames' | 'maxGihTotalRgbaBytes'> = BRUSH_IMPORT_LIMITS,
): DecodedGihPipe {
  const scanLimit = Math.min(bytes.byteLength, MAX_HEADER_SCAN_BYTES);
  const nl1 = bytes.subarray(0, scanLimit).indexOf(0x0a);
  if (nl1 < 0) {
    throw new BrushImportError('GBR_MALFORMED', 'GIH header missing name newline');
  }
  const nl2Rel = bytes.subarray(nl1 + 1, scanLimit).indexOf(0x0a);
  if (nl2Rel < 0) {
    throw new BrushImportError('GBR_MALFORMED', 'GIH header missing parasite newline');
  }
  const nl2 = nl1 + 1 + nl2Rel;

  const name = utf8Decoder.decode(bytes.subarray(0, nl1)).replace(/\r$/, '').trim() || 'Pipe Brush';
  const paramLine = utf8Decoder.decode(bytes.subarray(nl1 + 1, nl2)).replace(/\r$/, '').trim();
  const tokens = paramLine.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new BrushImportError('GBR_MALFORMED', 'GIH parameter line is empty');
  }

  const frameCount = Number.parseInt(tokens[0], 10);
  if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > limits.maxGihFrames) {
    throw new BrushImportError(
      'GBR_MALFORMED',
      `GIH frame count ${tokens[0]} outside valid 1..${limits.maxGihFrames} range`,
      { frameCount: Number.isFinite(frameCount) ? frameCount : 0, limit: limits.maxGihFrames },
    );
  }

  let dim = 1;
  const rawRanks = [0, 0, 0, 0];
  const rawSelects: PipeSelector[] = ['incremental', 'constant', 'constant', 'constant'];
  for (let i = 1; i < tokens.length; i++) {
    const colon = tokens[i].indexOf(':');
    if (colon <= 0) continue;
    const key = tokens[i].slice(0, colon).toLowerCase();
    const val = tokens[i].slice(colon + 1);
    if (key === 'dim') {
      const d = Number.parseInt(val, 10);
      dim = Number.isInteger(d) && d >= 1 && d <= 4 ? d : 1;
    } else if (key.startsWith('rank')) {
      const idx = Number.parseInt(key.slice(4), 10);
      const r = Number.parseInt(val, 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < 4 && Number.isInteger(r) && r >= 0) {
        rawRanks[idx] = r;
      }
    } else if (key.startsWith('sel')) {
      const idx = Number.parseInt(key.slice(3), 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < 4) {
        rawSelects[idx] = mapGihSelector(val);
      }
    }
  }

  const axes: PipeAxisV1[] = [];
  for (let i = 0; i < dim; i++) {
    const r = rawRanks[i];
    if (r <= 0) {
      axes.push({ rank: 1, select: 'constant' });
    } else {
      axes.push({ rank: Math.min(limits.maxGihFrames, r), select: rawSelects[i] });
    }
  }

  // Pass 1: validate EVERY internal GBR v2 header and check total memory ceiling BEFORE allocating RGBA buffers.
  const frameOffsets: number[] = [];
  let cursor = nl2 + 1;
  let maxW = 0;
  let maxH = 0;
  let allAlpha = true;
  let firstSpacing = 0.15;

  for (let f = 0; f < frameCount; f++) {
    if (f > 0 && cursor === bytes.byteLength) {
      break;
    }
    if (cursor + 28 > bytes.byteLength) {
      throw new BrushImportError('GBR_MALFORMED', `GIH frame ${f} truncated before header`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset + cursor, bytes.byteLength - cursor);
    const headerSize = view.getUint32(0, false);
    const version = view.getUint32(4, false);
    const w = view.getUint32(8, false);
    const h = view.getUint32(12, false);
    const bpp = view.getUint32(16, false);
    const magic = String.fromCharCode(bytes[cursor + 20], bytes[cursor + 21], bytes[cursor + 22], bytes[cursor + 23]);
    const spacingPct = view.getUint32(24, false);

    if (version !== 2) {
      throw new BrushImportError('GBR_UNSUPPORTED_VERSION', `GIH frame ${f} uses unsupported GBR version ${version}`, { version });
    }
    if (magic !== 'GIMP') {
      throw new BrushImportError('GBR_MALFORMED', `GIH frame ${f} invalid magic '${magic}'`);
    }
    if (
      w < limits.minImageDimension || w > limits.maxImageDimension
      || h < limits.minImageDimension || h > limits.maxImageDimension
    ) {
      throw new BrushImportError('PNG_DIMENSIONS_OUT_OF_RANGE', `GIH frame ${f} dimensions ${w}x${h} out of range`, { width: w, height: h });
    }
    if (bpp !== 1 && bpp !== 4) {
      throw new BrushImportError('GBR_MALFORMED', `GIH frame ${f} unsupported bpp ${bpp}`);
    }
    if (headerSize < 28 || cursor + headerSize > bytes.byteLength) {
      throw new BrushImportError('GBR_MALFORMED', `GIH frame ${f} invalid header size`);
    }
    const pixelBytes = w * h * bpp;
    const totalRgbaSoFar = Math.max(maxW, w) * Math.max(maxH, h) * (f + 1) * 4;
    if (totalRgbaSoFar > limits.maxGihTotalRgbaBytes) {
      throw new BrushImportError(
        'ZIP_BOMB',
        `GIH decoded RGBA size ${totalRgbaSoFar} bytes exceeds ${limits.maxGihTotalRgbaBytes} byte limit`,
        { limit: limits.maxGihTotalRgbaBytes },
      );
    }
    if (cursor + headerSize + pixelBytes > bytes.byteLength) {
      throw new BrushImportError('GBR_MALFORMED', `GIH frame ${f} truncated pixel payload`);
    }
    if (bpp === 4) allAlpha = false;
    if (f === 0) firstSpacing = Math.max(0.02, Math.min(5.0, spacingPct / 100));
    maxW = Math.max(maxW, w);
    maxH = Math.max(maxH, h);
    frameOffsets.push(cursor);
    cursor += headerSize + pixelBytes;
  }

  const actualFrameCount = frameOffsets.length;
  if (axes.length === 1 && axes[0].rank > actualFrameCount) {
    axes[0] = { rank: actualFrameCount, select: axes[0].select };
  }

  const maxStripWidth = 16383;
  const rotatePortrait = maxH > maxW;
  const rawStripBytes = maxW * maxH * actualFrameCount * 4;
  if (
    rawStripBytes > limits.maxGihTotalRgbaBytes
    || maxW > maxStripWidth
    || maxH > maxStripWidth
    || (!rotatePortrait && maxW * actualFrameCount > maxStripWidth)
  ) {
    throw new BrushImportError(
      'ZIP_BOMB',
      `GIH strip ${maxW * actualFrameCount}x${maxH} exceeds pixel ceiling`,
      { limit: limits.maxGihTotalRgbaBytes },
    );
  }

  const logicalFrameW = rotatePortrait ? maxH : maxW;
  const logicalFrameH = rotatePortrait ? maxW : maxH;
  let storedFrameW = logicalFrameW;
  let storedFrameH = logicalFrameH;
  if (rotatePortrait) {
    const widthCap = Math.floor(maxStripWidth / actualFrameCount);
    if (widthCap < 1) {
      throw new BrushImportError(
        'ZIP_BOMB',
        `GIH frameCount ${actualFrameCount} exceeds ${maxStripWidth} strip width`,
        { limit: maxStripWidth },
      );
    }
    if (storedFrameW > widthCap) {
      const ratio = widthCap / logicalFrameW;
      storedFrameW = widthCap;
      storedFrameH = Math.max(1, Math.round(logicalFrameH * ratio));
    }
    const maxAreaPerFrame = Math.floor(limits.maxGihTotalRgbaBytes / (4 * actualFrameCount));
    if (storedFrameW * storedFrameH > maxAreaPerFrame) {
      const areaScale = Math.sqrt(maxAreaPerFrame / (storedFrameW * storedFrameH));
      storedFrameW = Math.max(1, Math.floor(storedFrameW * areaScale));
      storedFrameH = Math.max(1, Math.floor(storedFrameH * areaScale));
    }
  }
  const stripW = storedFrameW * actualFrameCount;

  // Pass 2: decode each frame and center-blit into the horizontal strip (normalizing portrait -> landscape CCW 90°)
  const stripRgba = new Uint8ClampedArray(stripW * storedFrameH * 4);
  const rotScratch = rotatePortrait && (storedFrameW !== logicalFrameW || storedFrameH !== logicalFrameH)
    ? new Uint8ClampedArray(logicalFrameW * logicalFrameH * 4)
    : null;
  for (let f = 0; f < actualFrameCount; f++) {
    const gbr = decodeGbrV2(bytes.subarray(frameOffsets[f]));
    const padX = Math.floor((maxW - gbr.width) / 2);
    const padY = Math.floor((maxH - gbr.height) / 2);
    if (!rotatePortrait) {
      const dstX0 = f * storedFrameW + padX;
      for (let y = 0; y < gbr.height; y++) {
        const srcStart = y * gbr.width * 4;
        const dstStart = ((padY + y) * stripW + dstX0) * 4;
        stripRgba.set(gbr.rgba.subarray(srcStart, srcStart + gbr.width * 4), dstStart);
      }
    } else if (!rotScratch) {
      const frameX0 = f * storedFrameW;
      for (let sy = 0; sy < gbr.height; sy++) {
        const cy = padY + sy;
        for (let sx = 0; sx < gbr.width; sx++) {
          const cx = padX + sx;
          const dx = cy;
          const dy = maxW - 1 - cx;
          const si = (sy * gbr.width + sx) * 4;
          const di = (dy * stripW + frameX0 + dx) * 4;
          stripRgba[di] = gbr.rgba[si];
          stripRgba[di + 1] = gbr.rgba[si + 1];
          stripRgba[di + 2] = gbr.rgba[si + 2];
          stripRgba[di + 3] = gbr.rgba[si + 3];
        }
      }
    } else {
      rotScratch.fill(0);
      for (let sy = 0; sy < gbr.height; sy++) {
        const cy = padY + sy;
        for (let sx = 0; sx < gbr.width; sx++) {
          const cx = padX + sx;
          const dx = cy;
          const dy = maxW - 1 - cx;
          const si = (sy * gbr.width + sx) * 4;
          const di = (dy * logicalFrameW + dx) * 4;
          rotScratch[di] = gbr.rgba[si];
          rotScratch[di + 1] = gbr.rgba[si + 1];
          rotScratch[di + 2] = gbr.rgba[si + 2];
          rotScratch[di + 3] = gbr.rgba[si + 3];
        }
      }
      const frameX0 = f * storedFrameW;
      const sxScale = logicalFrameW / storedFrameW;
      const syScale = logicalFrameH / storedFrameH;
      for (let dy = 0; dy < storedFrameH; dy++) {
        const fy = Math.max(0, Math.min(logicalFrameH - 1, (dy + 0.5) * syScale - 0.5));
        const y0 = Math.floor(fy);
        const y1 = Math.min(logicalFrameH - 1, y0 + 1);
        const wy = fy - y0;
        for (let dx = 0; dx < storedFrameW; dx++) {
          const fx = Math.max(0, Math.min(logicalFrameW - 1, (dx + 0.5) * sxScale - 0.5));
          const x0 = Math.floor(fx);
          const x1 = Math.min(logicalFrameW - 1, x0 + 1);
          const wx = fx - x0;
          const w00 = (1 - wx) * (1 - wy);
          const w10 = wx * (1 - wy);
          const w01 = (1 - wx) * wy;
          const w11 = wx * wy;
          const i00 = (y0 * logicalFrameW + x0) * 4;
          const i10 = (y0 * logicalFrameW + x1) * 4;
          const i01 = (y1 * logicalFrameW + x0) * 4;
          const i11 = (y1 * logicalFrameW + x1) * 4;
          const di = (dy * stripW + frameX0 + dx) * 4;
          for (let c = 0; c < 4; c++) {
            stripRgba[di + c] = Math.round(
              rotScratch[i00 + c] * w00 + rotScratch[i10 + c] * w10
              + rotScratch[i01 + c] * w01 + rotScratch[i11 + c] * w11,
            );
          }
        }
      }
    }
  }

  return {
    name,
    frameCount: actualFrameCount,
    frameWidth: logicalFrameW,
    frameHeight: logicalFrameH,
    angleOffsetDeg: rotatePortrait ? 90 : 0,
    width: stripW,
    height: storedFrameH,
    spacing: firstSpacing,
    colorMode: allAlpha ? 'alpha' : 'rgba',
    select: axes[0]?.select ?? 'incremental',
    axes,
    rgba: stripRgba,
  };
}

/** Encodes a valid multi-frame GIH pipe buffer (for test fixtures). */
export function encodeGih(opts: {
  readonly name: string;
  readonly ncells: number;
  readonly axes: readonly PipeAxisV1[];
  readonly frames: readonly {
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly bpp: 1 | 4;
    readonly spacing: number;
    readonly pixels: Uint8Array;
  }[];
}): Uint8Array {
  const axisTokens = opts.axes.map((a, i) => `rank${i}:${a.rank} sel${i}:${unmapGihSelector(a.select)}`).join(' ');
  const headerStr = `${opts.name}\n${opts.frames.length} ncells:${opts.ncells} dim:${opts.axes.length} ${axisTokens}\n`;
  const headerBytes = utf8Encoder.encode(headerStr);
  const gbrFrames = opts.frames.map((f) => encodeGbrV2(f));
  const totalLen = headerBytes.byteLength + gbrFrames.reduce((s, b) => s + b.byteLength, 0);
  const out = new Uint8Array(totalLen);
  out.set(headerBytes, 0);
  let off = headerBytes.byteLength;
  for (const fb of gbrFrames) {
    out.set(fb, off);
    off += fb.byteLength;
  }
  return out;
}
