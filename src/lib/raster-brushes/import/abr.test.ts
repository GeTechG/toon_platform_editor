import { describe, expect, it } from 'bun:test';
import { validateRasterBrushPresetBodyV1 } from '../schema';
import { parseAbrFile } from './abr';
import { BrushImportError } from './limits';
import { encodePackBitsRow } from './packbits';
import { analyzeBrushImportFiles } from './worker-core';

// ---- Minimal binary builders for ABR fixtures (v1, v2, v6.1, v6.2) ----

class BinWriter {
  private readonly chunks: Uint8Array[] = [];
  private len = 0;

  u8(v: number): this {
    this.push(new Uint8Array([v & 0xff]));
    return this;
  }
  u16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, false);
    this.push(b);
    return this;
  }
  i16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setInt16(0, v, false);
    this.push(b);
    return this;
  }
  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, false);
    this.push(b);
    return this;
  }
  i32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v, false);
    this.push(b);
    return this;
  }
  f64(v: number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, false);
    this.push(b);
    return this;
  }
  ascii(s: string): this {
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
    this.push(b);
    return this;
  }
  pascal(s: string): this {
    this.u8(s.length);
    return this.ascii(s);
  }
  unicodeStr(s: string): this {
    this.u32(s.length + 1);
    for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i));
    this.u16(0);
    return this;
  }
  keyStr(k: string): this {
    if (k.length === 4) {
      this.u32(0);
      this.ascii(k);
    } else {
      this.u32(k.length);
      this.ascii(k);
    }
    return this;
  }
  zeros(n: number): this {
    this.push(new Uint8Array(n));
    return this;
  }
  bytes(b: Uint8Array): this {
    this.push(b);
    return this;
  }
  private push(b: Uint8Array): void {
    this.chunks.push(b);
    this.len += b.byteLength;
  }
  toBytes(): Uint8Array {
    const out = new Uint8Array(this.len);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }
}

function buildAbrV1OrV2(version: 1 | 2, compressed: boolean): Uint8Array {
  const w = new BinWriter();
  w.u16(version).u16(2); // 2 brushes: 1 computed + 1 sampled

  // Brush 1: Computed (type 1)
  const b1 = new BinWriter();
  b1.u32(0); // misc
  b1.u16(25); // spacing 25%
  if (version === 2) b1.unicodeStr('Hard Nib');
  b1.u16(36); // diameter
  b1.u16(60); // roundness 60% -> ellipse aspect 0.6
  b1.i16(30); // angle 30 deg
  b1.u16(85); // hardness 85%
  const b1Bytes = b1.toBytes();
  w.u16(1).u32(b1Bytes.byteLength).bytes(b1Bytes);

  // Brush 2: Sampled (type 2), 4x4 grayscale
  const pixels = new Uint8Array([
    0, 80, 80, 0,
    80, 255, 255, 80,
    80, 255, 255, 80,
    0, 80, 80, 0,
  ]);
  const b2 = new BinWriter();
  b2.u32(0); // misc
  b2.u16(18); // spacing 18%
  if (version === 2) b2.unicodeStr('Chalk Dab');
  b2.u8(1); // antiAlias
  b2.i16(0).i16(0).i16(4).i16(4); // bounds16
  b2.i32(0).i32(0).i32(4).i32(4); // bounds32
  b2.u16(8); // depth 8
  if (!compressed) {
    b2.u8(0).bytes(pixels);
  } else {
    b2.u8(1);
    const rows: Uint8Array[] = [];
    for (let y = 0; y < 4; y++) {
      rows.push(encodePackBitsRow(pixels.subarray(y * 4, y * 4 + 4)));
    }
    for (const r of rows) b2.u16(r.byteLength);
    for (const r of rows) b2.bytes(r);
  }
  const b2Bytes = b2.toBytes();
  w.u16(2).u32(b2Bytes.byteLength).bytes(b2Bytes);

  return w.toBytes();
}

function buildAbrV6(subVersion: 1 | 2, options: { includeDesc?: boolean; corruptRle?: boolean } = {}): Uint8Array {
  const id1 = '$11111111-1111-1111-1111-111111111111';
  const id2 = '$22222222-2222-2222-2222-222222222222';
  const pixels = new Uint8Array(4 * 4).fill(200);

  const makeSampEntry = (uuid: string, useRle: boolean, corrupt: boolean): Uint8Array => {
    const inner = new BinWriter();
    inner.pascal(uuid);
    inner.zeros(subVersion === 1 ? 9 : 263);
    inner.i32(0).i32(0).i32(4).i32(4); // top, left, bottom, right
    inner.u16(8); // depth 8
    if (!useRle) {
      inner.u8(0).bytes(pixels);
    } else {
      inner.u8(1);
      if (corrupt) {
        // Row length claiming 4 bytes, containing repeat run of 10 bytes (overflows 4px row!)
        inner.u16(2).u16(2).u16(2).u16(2);
        inner.u8(256 - 9).u8(255);
        inner.u8(256 - 9).u8(255);
        inner.u8(256 - 9).u8(255);
        inner.u8(256 - 9).u8(255);
      } else {
        const rows = Array.from({ length: 4 }, (_, y) => encodePackBitsRow(pixels.subarray(y * 4, y * 4 + 4)));
        for (const r of rows) inner.u16(r.byteLength);
        for (const r of rows) inner.bytes(r);
      }
    }
    const raw = inner.toBytes();
    const padded = new BinWriter();
    padded.u32(raw.byteLength).bytes(raw);
    const pad = (4 - (raw.byteLength % 4)) % 4;
    if (pad > 0) padded.zeros(pad);
    return padded.toBytes();
  };

  const samp = new BinWriter();
  samp.bytes(makeSampEntry(id1, true, Boolean(options.corruptRle)));
  if (!options.corruptRle) {
    samp.bytes(makeSampEntry(id2, false, false));
  }
  const sampBytes = samp.toBytes();

  const file = new BinWriter();
  file.u16(6).u16(subVersion);
  file.ascii('8BIM').ascii('samp').u32(sampBytes.byteLength).bytes(sampBytes);

  if (options.includeDesc) {
    const desc = new BinWriter();
    desc.u32(16); // Descriptor version
    desc.unicodeStr('').keyStr('null').u32(1); // 1 top-level key: 'Brsh'
    desc.keyStr('Brsh').ascii('VlLs').u32(3); // 3 presets: simple sampled, dual+texture sampled, unsupported bristle

    // Preset 1: Simple sampled brush referencing id1 -> Supported
    desc.ascii('Objc').unicodeStr('').keyStr('brushPreset').u32(2);
    desc.keyStr('Nm  ').ascii('TEXT').unicodeStr('Simple Ink');
    desc.keyStr('Brsh').ascii('Objc').unicodeStr('').keyStr('sampledBrush').u32(5);
    desc.keyStr('sampledData').ascii('TEXT').unicodeStr(id1);
    desc.keyStr('Dmtr').ascii('UntF').ascii('#Pxl').f64(28);
    desc.keyStr('Spcn').ascii('UntF').ascii('#Prc').f64(15);
    desc.keyStr('Angl').ascii('UntF').ascii('#Ang').f64(12);
    desc.keyStr('Rndn').ascii('UntF').ascii('#Prc').f64(90);

    // Preset 2: Sampled brush referencing id2 with Dual Brush + Texture -> Approximated
    desc.ascii('Objc').unicodeStr('').keyStr('brushPreset').u32(4);
    desc.keyStr('Nm  ').ascii('TEXT').unicodeStr('Textured Dual');
    desc.keyStr('Brsh').ascii('Objc').unicodeStr('').keyStr('sampledBrush').u32(3);
    desc.keyStr('sampledData').ascii('TEXT').unicodeStr(id2);
    desc.keyStr('Dmtr').ascii('UntF').ascii('#Pxl').f64(40);
    desc.keyStr('Spcn').ascii('UntF').ascii('#Prc').f64(20);
    desc.keyStr('useTexture').ascii('bool').u8(1);
    desc.keyStr('useDualBrush').ascii('bool').u8(1);

    // Preset 3: Bristle procedural brush (no sampled tip) -> Unsupported engine
    desc.ascii('Objc').unicodeStr('').keyStr('brushPreset').u32(2);
    desc.keyStr('Nm  ').ascii('TEXT').unicodeStr('Flat Bristle');
    desc.keyStr('Brsh').ascii('Objc').unicodeStr('').keyStr('bristleBrush').u32(1);
    desc.keyStr('Dmtr').ascii('UntF').ascii('#Pxl').f64(30);

    const descBytes = desc.toBytes();
    file.ascii('8BIM').ascii('desc').u32(descBytes.byteLength).bytes(descBytes);
  }

  return file.toBytes();
}

describe('Photoshop .abr parser (Seam 3)', () => {
  it('decodes ABR v1 and v2 computed and sampled (raw & PackBits RLE) brushes', async () => {
    const v1 = buildAbrV1OrV2(1, false);
    const r1 = await parseAbrFile('legacy-v1.abr', v1);
    expect(r1.errors).toHaveLength(0);
    expect(r1.items).toHaveLength(2);
    expect(r1.items[0].status).toBe('supported');
    expect(r1.items[0].preset?.tip.kind).toBe('procedural');
    expect(r1.items[1].status).toBe('supported');
    expect(r1.items[1].preset?.tip.kind).toBe('bitmap');
    expect(validateRasterBrushPresetBodyV1(r1.items[0].preset).ok).toBe(true);
    expect(validateRasterBrushPresetBodyV1(r1.items[1].preset).ok).toBe(true);

    const v2 = buildAbrV1OrV2(2, true);
    const r2 = await parseAbrFile('pack-v2.abr', v2);
    expect(r2.items.map((x) => x.name)).toEqual(['Hard Nib', 'Chalk Dab']);
    expect(r2.items[0].preset?.size.default).toBe(36);
    expect(r2.items[1].preset?.stroke.spacing).toBeCloseTo(0.18, 4);
  });

  it('decodes ABR v6.1 without desc as Tip recovered only and v6.2 with desc using 5-status classification', async () => {
    // v6.1 with samp only -> Tip recovered only (opt-in)
    const v61 = buildAbrV6(1, { includeDesc: false });
    const r61 = await parseAbrFile('tips-v61.abr', v61);
    expect(r61.errors).toHaveLength(0);
    expect(r61.items).toHaveLength(2);
    expect(r61.items.every((i) => i.status === 'tip-recovered-only')).toBe(true);
    expect(r61.items.every((i) => i.requiresOptIn && !i.defaultSelected)).toBe(true);

    // v6.2 with samp + desc -> Supported, Approximated (Texture + Dual Brush), Unsupported engine (Bristle)
    const v62 = buildAbrV6(2, { includeDesc: true });
    const r62 = await analyzeBrushImportFiles([{ name: 'studio-v62.abr', bytes: v62 }]);
    expect(r62.errors).toHaveLength(0);
    expect(r62.items).toHaveLength(3);

    expect(r62.items[0].name).toBe('Simple Ink');
    expect(r62.items[0].status).toBe('supported');
    expect(r62.items[0].defaultSelected).toBe(true);
    expect(r62.items[0].preset?.size.default).toBe(28);
    expect(r62.items[0].preset?.stroke.spacing).toBeCloseTo(0.15, 4);

    expect(r62.items[1].name).toBe('Textured Dual');
    expect(r62.items[1].status).toBe('approximated');
    expect(r62.items[1].requiresOptIn).toBe(true);
    expect(r62.items[1].defaultSelected).toBe(false);
    expect(r62.items[1].omittedFeatures).toContain('Texture');
    expect(r62.items[1].omittedFeatures).toContain('Dual Brush');

    expect(r62.items[2].name).toBe('Flat Bristle');
    expect(r62.items[2].status).toBe('unsupported-engine');
    expect(r62.items[2].preset).toBeUndefined();
  });

  it('rejects unsupported ABR versions and corrupt PackBits RLE cleanly', async () => {
    // Version 10 (not in {1, 2, 6.1, 6.2})
    const v10 = new Uint8Array([0, 10, 0, 2]);
    await expect(parseAbrFile('ps-v10.abr', v10)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ABR_UNSUPPORTED_VERSION',
    });

    // Version 6.3 (not in {6.1, 6.2})
    const v63 = new Uint8Array([0, 6, 0, 3]);
    await expect(parseAbrFile('ps-v63.abr', v63)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ABR_UNSUPPORTED_VERSION',
    });

    // Corrupt PackBits RLE inside v6.2
    const corrupt = buildAbrV6(2, { corruptRle: true });
    try {
      await parseAbrFile('bad-rle.abr', corrupt);
      expect.unreachable('should reject corrupt PackBits RLE');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('PACKBITS_CORRUPT');
    }
  });

  it('enforces combined brush-count (512) and 64 MiB decoded-pixel budgets across multiple v6 samp sections (F3)', async () => {
    // Craft 5 tips of 2048x2048 PackBits (each = 16 MiB RGBA -> 5 * 16 MiB = 80 MiB > 64 MiB)
    // Each row of 2048 zeroes encodes to 16 PackBits repeat pairs (32 bytes per row) -> tiny input!
    const zeroRow = encodePackBitsRow(new Uint8Array(2048));
    const make2048Entry = (idx: number): Uint8Array => {
      const inner = new BinWriter();
      inner.pascal(`$00000000-0000-0000-0000-00000000000${idx}`);
      inner.zeros(263);
      inner.i32(0).i32(0).i32(2048).i32(2048).u16(8).u8(1);
      for (let y = 0; y < 2048; y++) inner.u16(zeroRow.byteLength);
      for (let y = 0; y < 2048; y++) inner.bytes(zeroRow);
      const raw = inner.toBytes();
      const out = new BinWriter();
      out.u32(raw.byteLength).bytes(raw);
      const pad = (4 - (raw.byteLength % 4)) % 4;
      if (pad) out.zeros(pad);
      return out.toBytes();
    };

    // Put 3 in first samp and 2 in second samp -> 5th sample MUST be rejected BEFORE decoding its pixels!
    const samp1 = new BinWriter().bytes(make2048Entry(1)).bytes(make2048Entry(2)).bytes(make2048Entry(3)).toBytes();
    const samp2 = new BinWriter().bytes(make2048Entry(4)).bytes(make2048Entry(5)).toBytes();
    const file = new BinWriter()
      .u16(6).u16(2)
      .ascii('8BIM').ascii('samp').u32(samp1.byteLength).bytes(samp1)
      .ascii('8BIM').ascii('samp').u32(samp2.byteLength).bytes(samp2)
      .toBytes();

    await expect(parseAbrFile('pixel-bomb.abr', file)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_BOMB',
    });

    // Top-level Brsh VlLs claiming > 512 brushes must be rejected BEFORE allocating descriptor entries (F3)
    const hugeDesc = new BinWriter();
    hugeDesc.u32(16).unicodeStr('').keyStr('null').u32(1);
    hugeDesc.keyStr('Brsh').ascii('VlLs').u32(513);
    const hugeDescBytes = hugeDesc.toBytes();
    const descOverFile = new BinWriter()
      .u16(6).u16(2)
      .ascii('8BIM').ascii('desc').u32(hugeDescBytes.byteLength).bytes(hugeDescBytes)
      .toBytes();
    await expect(parseAbrFile('desc-513.abr', descOverFile)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ABR_TOO_MANY_BRUSHES',
    });

    // 512 computed descriptor brushes + 1 unreferenced sample tip = 513 combined -> rejected (F3)
    const combinedDesc = new BinWriter();
    combinedDesc.u32(16).unicodeStr('').keyStr('null').u32(1);
    combinedDesc.keyStr('Brsh').ascii('VlLs').u32(512);
    for (let i = 0; i < 512; i++) {
      combinedDesc.ascii('Objc').unicodeStr('').keyStr('brushPreset').u32(2);
      combinedDesc.keyStr('Nm  ').ascii('TEXT').unicodeStr(`C${i}`);
      combinedDesc.keyStr('Brsh').ascii('Objc').unicodeStr('').keyStr('computedBrush').u32(2);
      combinedDesc.keyStr('Dmtr').ascii('UntF').ascii('#Pxl').f64(12);
      combinedDesc.keyStr('Spcn').ascii('UntF').ascii('#Prc').f64(15);
    }
    const combinedDescBytes = combinedDesc.toBytes();
    const tinySampInner = new BinWriter()
      .pascal('$ffffffff-0000-0000-0000-000000000001')
      .zeros(263)
      .i32(0).i32(0).i32(2).i32(2).u16(8).u8(0)
      .bytes(new Uint8Array([255, 255, 255, 255]))
      .toBytes();
    const tinySamp = new BinWriter().u32(tinySampInner.byteLength).bytes(tinySampInner);
    const pad = (4 - (tinySampInner.byteLength % 4)) % 4;
    if (pad) tinySamp.zeros(pad);
    const tinySampBytes = tinySamp.toBytes();
    const combinedFile = new BinWriter()
      .u16(6).u16(2)
      .ascii('8BIM').ascii('samp').u32(tinySampBytes.byteLength).bytes(tinySampBytes)
      .ascii('8BIM').ascii('desc').u32(combinedDescBytes.byteLength).bytes(combinedDescBytes)
      .toBytes();
    await expect(parseAbrFile('combined-513.abr', combinedFile)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ABR_TOO_MANY_BRUSHES',
    });
  });
});
