import { describe, expect, it } from 'bun:test';
import { BrushImportError } from './limits';
import { decodePackBitsRow, decodePackBitsRows, encodePackBitsRow } from './packbits';

describe('PackBits RLE bounded decoder (Seam 1)', () => {
  it('round-trips literal, repeated, and no-op (0x80) runs cleanly', () => {
    const row = new Uint8Array([1, 2, 3, 255, 255, 255, 255, 255, 42, 0, 0, 0]);
    const encoded = encodePackBitsRow(row);
    const decoded = decodePackBitsRow(encoded, 0, encoded.length, row.length);
    expect(decoded).toEqual(row);

    // Explicitly include 0x80 no-op byte between runs
    const withNoop = new Uint8Array([0x01, 10, 20, 0x80, 0xfe, 77]);
    expect(decodePackBitsRow(withNoop, 0, withNoop.length, 5)).toEqual(new Uint8Array([10, 20, 77, 77, 77]));
  });

  it('rejects PackBits streams that overflow the target row width', () => {
    // Repeat 77 ten times into a 4-byte row
    const overflow = new Uint8Array([256 - 9, 77]);
    try {
      decodePackBitsRow(overflow, 0, overflow.length, 4);
      expect.unreachable('should reject row overflow');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('PACKBITS_CORRUPT');
    }
  });

  it('rejects truncated literal or repeat runs and truncated row tables', () => {
    // Literal count 5 (6 bytes) but only 2 bytes present
    const truncLit = new Uint8Array([5, 1, 2]);
    expect(() => decodePackBitsRow(truncLit, 0, truncLit.length, 6)).toThrow(BrushImportError);

    // Repeat run missing value byte
    const truncRep = new Uint8Array([0xfe]);
    expect(() => decodePackBitsRow(truncRep, 0, truncRep.length, 3)).toThrow(BrushImportError);

    // Row table claiming row length beyond buffer
    const buf = new Uint8Array([0x00, 0xff, 0x01, 10]); // 2 rows, row0 len 255 (out of bounds!)
    expect(() => decodePackBitsRows(buf, 0, 2, 2, 'u16')).toThrow(BrushImportError);
  });

  it('rejects malformed trailing commands after a scanline fills, while allowing trailing 0x80 no-ops (F4)', () => {
    // 2-byte row filled by [0x01, 10, 20], followed by trailing literal [0x00, 99] -> MUST reject
    const trailingLit = new Uint8Array([0x01, 10, 20, 0x00, 99]);
    expect(() => decodePackBitsRow(trailingLit, 0, trailingLit.length, 2)).toThrow(BrushImportError);

    // Filled row followed by truncated trailing repeat [0xfe] -> MUST reject
    const trailingTrunc = new Uint8Array([0x01, 10, 20, 0xfe]);
    expect(() => decodePackBitsRow(trailingTrunc, 0, trailingTrunc.length, 2)).toThrow(BrushImportError);

    // Filled row followed by PackBits 0x80 no-op -> allowed
    const trailingNoop = new Uint8Array([0x01, 10, 20, 0x80]);
    expect(decodePackBitsRow(trailingNoop, 0, trailingNoop.length, 2)).toEqual(new Uint8Array([10, 20]));
  });
});
