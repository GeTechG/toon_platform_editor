import { BrushImportError, type BrushImportErrorCode } from './limits';

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export type DeflateFormat = 'deflate' | 'deflate-raw';

/**
 * Compresses bytes using Web Streams `CompressionStream` (`deflate` = zlib,
 * `deflate-raw` = raw DEFLATE for ZIP).
 */
export async function compressBytes(bytes: Uint8Array, format: DeflateFormat): Promise<Uint8Array> {
  const cs = new CompressionStream(format);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(copy).then(() => writer.close());

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = cs.readable.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Decompresses zlib (`deflate`) or raw DEFLATE (`deflate-raw`) streams from
 * one or more slices without concatenating them into a duplicate buffer, while
 * enforcing a strict upper bound on output bytes. Aborts immediately if a bomb
 * expands past `maxOutputBytes`.
 */
export async function decompressBoundedChunks(
  compressedChunks: readonly Uint8Array[],
  format: DeflateFormat,
  maxOutputBytes: number,
  overflowCode: BrushImportErrorCode,
  malformedCode: BrushImportErrorCode,
): Promise<Uint8Array> {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  // Feed in 16 KiB chunks so huge expansion ratios are caught before pushing all input.
  const FEED_CHUNK = 16 * 1024;
  let aborted = false;

  const feedPromise = (async () => {
    try {
      for (const compressed of compressedChunks) {
        for (let off = 0; off < compressed.byteLength; off += FEED_CHUNK) {
          if (aborted) return;
          const slice = compressed.slice(off, Math.min(off + FEED_CHUNK, compressed.byteLength));
          await writer.write(slice);
        }
      }
      if (!aborted) {
        await writer.close();
      }
    } catch {
      // Writer error is expected if reader cancels early on overflow or corrupt stream.
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxOutputBytes) {
        aborted = true;
        await reader.cancel().catch(() => {});
        await writer.abort().catch(() => {});
        throw new BrushImportError(
          overflowCode,
          `Decompressed payload exceeds limit of ${maxOutputBytes} bytes`,
          { limit: maxOutputBytes },
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    aborted = true;
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    if (err instanceof BrushImportError) throw err;
    throw new BrushImportError(
      malformedCode,
      `Failed to decompress ${format} stream: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    reader.releaseLock();
    await feedPromise.catch(() => {});
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function decompressBounded(
  compressed: Uint8Array,
  format: DeflateFormat,
  maxOutputBytes: number,
  overflowCode: BrushImportErrorCode,
  malformedCode: BrushImportErrorCode,
): Promise<Uint8Array> {
  return decompressBoundedChunks([compressed], format, maxOutputBytes, overflowCode, malformedCode);
}
