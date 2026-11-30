import { BrushImportError } from './limits';

/**
 * Decodes a single bounded PackBits RLE scanline of exact target length `expectedWidth`.
 * Strictly validates both source bounds and destination row bounds so malformed
 * or hostile ABR/RLE streams can never read out of bounds or overflow buffers.
 */
export function decodePackBitsRow(
  src: Uint8Array,
  start: number,
  end: number,
  expectedWidth: number,
): Uint8Array {
  if (start < 0 || end < start || end > src.byteLength || expectedWidth < 0) {
    throw new BrushImportError('PACKBITS_CORRUPT', 'PackBits source slice out of bounds');
  }
  const out = new Uint8Array(expectedWidth);
  let sp = start;
  let dp = 0;

  while (sp < end) {
    const n = src[sp++];
    if (n === 128) {
      // 0x80 is a PackBits no-op; permitted anywhere including after the row fills
      continue;
    }
    if (dp >= expectedWidth) {
      throw new BrushImportError(
        'PACKBITS_CORRUPT',
        'Unexpected trailing PackBits run after completed scanline',
      );
    }
    if (n <= 127) {
      const count = n + 1;
      if (sp + count > end) {
        throw new BrushImportError('PACKBITS_CORRUPT', 'Truncated PackBits literal run');
      }
      if (dp + count > expectedWidth) {
        throw new BrushImportError('PACKBITS_CORRUPT', 'PackBits literal run overflows row width');
      }
      out.set(src.subarray(sp, sp + count), dp);
      sp += count;
      dp += count;
    } else {
      const count = 257 - n;
      if (sp >= end) {
        throw new BrushImportError('PACKBITS_CORRUPT', 'Truncated PackBits repeat run');
      }
      if (dp + count > expectedWidth) {
        throw new BrushImportError('PACKBITS_CORRUPT', 'PackBits repeat run overflows row width');
      }
      const value = src[sp++];
      out.fill(value, dp, dp + count);
      dp += count;
    }
  }

  if (dp !== expectedWidth) {
    throw new BrushImportError(
      'PACKBITS_CORRUPT',
      `PackBits row decoded ${dp} bytes (expected ${expectedWidth})`,
    );
  }
  return out;
}

/**
 * Decodes a Photoshop/ABR PackBits image block: a table of `height` row byte-counts
 * (`u16` big-endian in ABR v1/v2/v6.x, or `u32` big-endian) followed by the
 * packed rows. Returns decoded pixels and the exact byte offset after the block.
 */
export function decodePackBitsRows(
  src: Uint8Array,
  offset: number,
  width: number,
  height: number,
  countWidth: 'u16' | 'u32' = 'u16',
  maxEnd: number = src.byteLength,
): { readonly pixels: Uint8Array; readonly nextOffset: number } {
  const entryBytes = countWidth === 'u32' ? 4 : 2;
  const tableBytes = height * entryBytes;
  if (offset < 0 || offset + tableBytes > maxEnd || maxEnd > src.byteLength) {
    throw new BrushImportError('PACKBITS_CORRUPT', 'Truncated PackBits row-length table');
  }

  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const rowLens = new Uint32Array(height);
  let totalPacked = 0;
  for (let y = 0; y < height; y++) {
    const rLen = countWidth === 'u32'
      ? view.getUint32(offset + y * 4, false)
      : view.getUint16(offset + y * 2, false);
    rowLens[y] = rLen;
    totalPacked += rLen;
  }

  let cursor = offset + tableBytes;
  if (cursor + totalPacked > maxEnd) {
    throw new BrushImportError('PACKBITS_CORRUPT', 'PackBits compressed rows extend past buffer bounds');
  }

  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const rLen = rowLens[y];
    const row = decodePackBitsRow(src, cursor, cursor + rLen, width);
    pixels.set(row, y * width);
    cursor += rLen;
  }

  return { pixels, nextOffset: cursor };
}

/** Encodes a single scanline using Apple/Adobe PackBits RLE (used in ABR fixture generation). */
export function encodePackBitsRow(row: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  const n = row.length;

  while (i < n) {
    // Check for run of >= 3 identical bytes
    let runLen = 1;
    while (i + runLen < n && runLen < 128 && row[i + runLen] === row[i]) {
      runLen++;
    }
    if (runLen >= 3) {
      out.push(257 - runLen, row[i]);
      i += runLen;
      continue;
    }

    // Collect literal run up to 128 bytes, stopping before a 3+ repeat run
    const litStart = i;
    let litLen = 0;
    while (i < n && litLen < 128) {
      if (i + 2 < n && row[i] === row[i + 1] && row[i] === row[i + 2]) {
        break;
      }
      i++;
      litLen++;
    }
    out.push(litLen - 1);
    for (let k = 0; k < litLen; k++) {
      out.push(row[litStart + k]);
    }
  }

  return new Uint8Array(out);
}
