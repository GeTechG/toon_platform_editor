import { describe, expect, it } from 'bun:test';
import { BrushImportError } from './limits';
import { readZipBounded, writeZip } from './zip';

const enc = (s: string) => new TextEncoder().encode(s);

describe('readZipBounded / writeZip (Seam 1: bounded ZIP archive handling)', () => {
  it('round-trips STORE and DEFLATE entries cleanly', async () => {
    const zip = await writeZip([
      { path: 'manifest.json', bytes: enc('{"version":1}'), compress: false },
      { path: 'brushes/soft.txt', bytes: enc('hello '.repeat(200)), compress: true },
    ]);

    const entries = await readZipBounded(zip);
    expect(entries.size).toBe(2);
    expect(new TextDecoder().decode(entries.get('manifest.json')!)).toBe('{"version":1}');
    expect(new TextDecoder().decode(entries.get('brushes/soft.txt')!)).toBe('hello '.repeat(200));
  });

  it('rejects zip bombs exceeding maxUncompressedBytes both by header and by lying compressed stream', async () => {
    // 1. Declared size exceeds limit
    const bigData = new Uint8Array(128 * 1024); // 128 KiB of zeroes compresses tiny
    const zip = await writeZip([{ path: 'bomb.bin', bytes: bigData, compress: true }]);

    await expect(readZipBounded(zip, { maxTotalUncompressedBytes: 32 * 1024 })).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_BOMB',
    });

    // 2. Tamper declared uncompressed size in both local header and central directory to lie (say 100 bytes)
    const tampered = new Uint8Array(zip);
    const dv = new DataView(tampered.buffer);
    // Local file header at offset 0: uncompressed size is at offset 22
    dv.setUint32(22, 100, true);
    // Find central directory header signature 0x02014b50
    for (let i = 0; i + 46 <= tampered.length; i++) {
      if (dv.getUint32(i, true) === 0x02014b50) {
        dv.setUint32(i + 24, 100, true); // CD uncompressed size
      }
    }

    await expect(readZipBounded(tampered, { maxTotalUncompressedBytes: 32 * 1024 })).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_BOMB',
    });
  });

  it('rejects ZIP archives with more than 512 entries', async () => {
    const many = Array.from({ length: 513 }, (_, i) => ({
      path: `f/${i}.txt`,
      bytes: enc('x'),
      compress: false,
    }));
    const zip = await writeZip(many);

    try {
      await readZipBounded(zip);
      expect.unreachable('should reject > 512 ZIP entries');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('ZIP_TOO_MANY_ENTRIES');
    }
  });

  it('rejects path traversal, absolute paths, and backslashes', async () => {
    const badPaths = ['../evil.txt', 'a/../../evil.txt', '/etc/passwd', 'a\\b.txt', 'C:/evil.txt', 'a\0b.txt'];
    for (const bad of badPaths) {
      const zip = await writeZip([{ path: bad, bytes: enc('bad'), compress: false }], { allowUnsafePaths: true });
      await expect(readZipBounded(zip)).rejects.toMatchObject({
        name: 'BrushImportError',
        code: 'ZIP_UNSAFE_PATH',
      });
    }
  });

  it('rejects nested archives and executable content inside ZIP', async () => {
    const nested = await writeZip([{ path: 'inner/pack.zip', bytes: enc('PK\x03\x04'), compress: false }]);
    await expect(readZipBounded(nested)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_NESTED_ARCHIVE',
    });

    const nestedBundle = await writeZip([{ path: 'inner.bundle', bytes: enc('PK'), compress: false }]);
    await expect(readZipBounded(nestedBundle)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_NESTED_ARCHIVE',
    });

    const script = await writeZip([{ path: 'payload.js', bytes: enc('alert(1)'), compress: false }]);
    await expect(readZipBounded(script)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_EXECUTABLE_CONTENT',
    });

    const wasm = await writeZip([{ path: 'mod.wasm', bytes: new Uint8Array([0, 97, 115, 109]), compress: false }]);
    await expect(readZipBounded(wasm)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'ZIP_EXECUTABLE_CONTENT',
    });
  });
});
