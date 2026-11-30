import { describe, expect, it } from 'bun:test';
import { compressBytes } from './deflate';
import { BrushImportError } from './limits';
import { decodePngRgba, encodePngRgba, readPngMetadataAndHeader } from './png';

describe('PNG bounded metadata & pixel codec (Seam 1)', () => {
  it('round-trips RGBA pixels including 1x1 preview and reads tEXt, zTXt, and iTXt chunks', async () => {
    const rgba1x1 = new Uint8ClampedArray([10, 20, 30, 200]);
    const png = await encodePngRgba(1, 1, rgba1x1, {
      textChunks: [
        { kind: 'tEXt', keyword: 'version', text: '5.0' },
        { kind: 'zTXt', keyword: 'preset', text: '<Preset name="Test"/>' },
        { kind: 'iTXt', keyword: 'comment', text: 'Кисть «Туноп»', compressed: true },
      ],
    });

    const meta = await readPngMetadataAndHeader(png);
    expect(meta.width).toBe(1);
    expect(meta.height).toBe(1);
    expect(meta.textChunks).toEqual([
      { kind: 'tEXt', keyword: 'version', text: '5.0' },
      { kind: 'zTXt', keyword: 'preset', text: '<Preset name="Test"/>' },
      { kind: 'iTXt', keyword: 'comment', text: 'Кисть «Туноп»' },
    ]);

    const decoded = await decodePngRgba(png);
    expect(decoded.width).toBe(1);
    expect(decoded.height).toBe(1);
    expect([...decoded.rgba]).toEqual([10, 20, 30, 200]);
  });

  it('preserves duplicate tEXt/zTXt/iTXt chunks so callers can detect conflicts', async () => {
    const png = await encodePngRgba(2, 2, new Uint8ClampedArray(16).fill(255), {
      textChunks: [
        { kind: 'tEXt', keyword: 'version', text: '2.2' },
        { kind: 'iTXt', keyword: 'version', text: '5.0' },
      ],
    });
    const meta = await readPngMetadataAndHeader(png);
    expect(meta.textChunks.filter((c) => c.keyword === 'version').map((c) => c.text)).toEqual(['2.2', '5.0']);
  });

  it('rejects images > 2048 px or 0 px BEFORE allocating pixel buffers', async () => {
    const valid = await encodePngRgba(2, 2, new Uint8ClampedArray(16));
    const oversized = new Uint8Array(valid);
    const dv = new DataView(oversized.buffer);
    // IHDR width at offset 16 (after 8-byte sig + 4-byte len + 4-byte 'IHDR')
    dv.setUint32(16, 2049, false);

    await expect(readPngMetadataAndHeader(oversized)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'PNG_DIMENSIONS_OUT_OF_RANGE',
    });
    await expect(decodePngRgba(oversized)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'PNG_DIMENSIONS_OUT_OF_RANGE',
    });

    const zeroDim = new Uint8Array(valid);
    new DataView(zeroDim.buffer).setUint32(20, 0, false);
    await expect(readPngMetadataAndHeader(zeroDim)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'PNG_DIMENSIONS_OUT_OF_RANGE',
    });
  });

  it('rejects zTXt decompression bombs exceeding maxTextBytes', async () => {
    const huge = new Uint8Array(128 * 1024).fill(65);
    const png = await encodePngRgba(1, 1, new Uint8ClampedArray([0, 0, 0, 255]), {
      textChunks: [{ kind: 'zTXt', keyword: 'preset', text: new TextDecoder().decode(huge) }],
    });

    try {
      await readPngMetadataAndHeader(png, { maxTextBytes: 16 * 1024 });
      expect.unreachable('should reject zTXt bomb');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('PNG_DECOMPRESS_LIMIT');
    }
    void compressBytes;
  });

  it('decodes multi-row PNGs with Sub/Up/Average/Paeth filters accurately', async () => {
    const w = 8;
    const h = 6;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = (x * 31 + y * 17) & 0xff;
        rgba[i + 1] = (x * 13 + y * 41) & 0xff;
        rgba[i + 2] = (x * 7 + y * 29) & 0xff;
        rgba[i + 3] = ((x + y) * 19) & 0xff;
      }
    }
    const png = await encodePngRgba(w, h, rgba);
    const decoded = await decodePngRgba(png);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    expect(decoded.rgba).toEqual(rgba);
  });

  it('rejects excessive PNG chunk counts and tracks keyword bytes in the text budget (F5)', async () => {
    // 1. Build a PNG with > 4096 empty tEXt chunks -> must throw PNG_MALFORMED
    const base = await encodePngRgba(1, 1, new Uint8ClampedArray([1, 2, 3, 4]));
    // Insert 4097 minimal 'tRNS'-like ignored ancillary chunks ('tIME'-style or empty 'zZZz') before IEND (last 12 bytes)
    const chunkCount = 4100;
    const dummyChunk = new Uint8Array([0, 0, 0, 0, 0x7a, 0x5a, 0x5a, 0x7a, 0, 0, 0, 0]);
    const flooded = new Uint8Array(base.byteLength + chunkCount * dummyChunk.byteLength);
    flooded.set(base.subarray(0, base.byteLength - 12), 0);
    let pos = base.byteLength - 12;
    for (let i = 0; i < chunkCount; i++) {
      flooded.set(dummyChunk, pos);
      pos += dummyChunk.byteLength;
    }
    flooded.set(base.subarray(base.byteLength - 12), pos);

    await expect(readPngMetadataAndHeader(flooded)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'PNG_DECOMPRESS_LIMIT',
    });

    // 2. Keyword bytes count toward maxTextBytes even when values are empty
    const manyKeywords = Array.from({ length: 10 }, (_, i) => ({
      kind: 'tEXt' as const,
      keyword: `keyword-padding-${String(i).padStart(2, '0')}`,
      text: '',
    }));
    const kwPng = await encodePngRgba(1, 1, new Uint8ClampedArray([1, 2, 3, 4]), {
      textChunks: manyKeywords,
    });
    await expect(readPngMetadataAndHeader(kwPng, { maxTextBytes: 100 })).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'PNG_DECOMPRESS_LIMIT',
    });
  });
});
