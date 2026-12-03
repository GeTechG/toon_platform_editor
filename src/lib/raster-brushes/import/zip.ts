import { compressBytes, crc32, decompressBounded } from './deflate';
import {
  BRUSH_IMPORT_LIMITS,
  BrushImportError,
  FORBIDDEN_ARCHIVE_EXTENSIONS,
  FORBIDDEN_EXECUTABLE_EXTENSIONS,
  fileExtensionLower,
} from './limits';

export interface ZipReadLimits {
  readonly maxEntries?: number;
  readonly maxTotalUncompressedBytes?: number;
  /** Optional predicate for Krita `.bundle` imports to safely skip unrelated resource entries without decompressing them. */
  readonly ignorePaths?: (path: string) => boolean;
}

export interface ZipWriteEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly compress?: boolean;
}

export interface ZipWriteOptions {
  /** Test-only escape hatch to craft hostile path fixtures. */
  readonly allowUnsafePaths?: boolean;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function validateZipEntryPath(rawPath: string): string {
  if (rawPath.length === 0) {
    throw new BrushImportError('ZIP_UNSAFE_PATH', 'Empty ZIP entry path');
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new BrushImportError('ZIP_UNSAFE_PATH', `Unsafe path in ZIP: ${rawPath}`, { path: rawPath });
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new BrushImportError('ZIP_UNSAFE_PATH', `Absolute path forbidden in ZIP: ${rawPath}`, { path: rawPath });
  }
  const trimmed = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new BrushImportError('ZIP_UNSAFE_PATH', `Path traversal forbidden in ZIP: ${rawPath}`, { path: rawPath });
    }
  }
  return rawPath;
}

function checkForbiddenEntryContent(path: string, bytes?: Uint8Array): void {
  const ext = fileExtensionLower(path);
  if (FORBIDDEN_ARCHIVE_EXTENSIONS.has(ext)) {
    throw new BrushImportError(
      'ZIP_NESTED_ARCHIVE',
      `Nested archive forbidden in ZIP: ${path}`,
      { path },
    );
  }
  if (FORBIDDEN_EXECUTABLE_EXTENSIONS.has(ext)) {
    throw new BrushImportError(
      'ZIP_EXECUTABLE_CONTENT',
      `Executable or script content forbidden in ZIP: ${path}`,
      { path },
    );
  }
  // Also sniff ZIP magic header (PK\x03\x04) on non-allowed entries just in case of renamed nested archive
  if (
    bytes
    && bytes.byteLength >= 4
    && bytes[0] === 0x50
    && bytes[1] === 0x4b
    && bytes[2] === 0x03
    && bytes[3] === 0x04
  ) {
    throw new BrushImportError(
      'ZIP_NESTED_ARCHIVE',
      `Nested ZIP archive signature detected in ${path}`,
      { path },
    );
  }
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minEocd = 22;
  if (bytes.byteLength < minEocd) {
    throw new BrushImportError('ZIP_MALFORMED', 'File too small to be a ZIP archive');
  }
  const searchStart = Math.max(0, bytes.byteLength - (minEocd + 65535));
  for (let i = bytes.byteLength - minEocd; i >= searchStart; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + minEocd + commentLen === bytes.byteLength) {
        return i;
      }
    }
  }
  throw new BrushImportError('ZIP_MALFORMED', 'Missing ZIP End of Central Directory');
}

/**
 * Reads a ZIP archive with strict bounds checked BEFORE allocating buffers
 * and DURING streaming DEFLATE decompression.
 */
export async function readZipBounded(
  bytes: Uint8Array,
  limits: ZipReadLimits = {},
): Promise<Map<string, Uint8Array>> {
  const maxEntries = limits.maxEntries ?? BRUSH_IMPORT_LIMITS.maxZipEntries;
  const maxTotal = limits.maxTotalUncompressedBytes ?? BRUSH_IMPORT_LIMITS.maxUncompressedBytes;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);

  const diskNum = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNum !== 0 || cdDisk !== 0 || entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new BrushImportError('ZIP_MALFORMED', 'Multi-disk or ZIP64 archives are not supported');
  }
  if (entryCount > maxEntries) {
    throw new BrushImportError('ZIP_TOO_MANY_ENTRIES', `ZIP contains ${entryCount} entries (max ${maxEntries})`, {
      count: entryCount,
      limit: maxEntries,
    });
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new BrushImportError('ZIP_MALFORMED', 'ZIP Central Directory out of bounds');
  }

  interface CdEntry {
    path: string;
    method: number;
    crc: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
  }

  const fileEntries: CdEntry[] = [];
  const seenPaths = new Set<string>();
  let declaredTotal = 0;
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new BrushImportError('ZIP_MALFORMED', 'Truncated ZIP Central Directory entry');
    }
    if (view.getUint32(pos, true) !== SIG_CENTRAL) {
      throw new BrushImportError('ZIP_MALFORMED', 'Invalid ZIP Central Directory signature');
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    if ((flags & 0x01) !== 0) {
      throw new BrushImportError('ZIP_MALFORMED', 'Encrypted ZIP entries are not supported');
    }
    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new BrushImportError('ZIP_MALFORMED', 'ZIP Central Directory entry extends past directory end');
    }

    const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
    const rawPath = utf8Decoder.decode(nameBytes);
    pos += 46 + nameLen + extraLen + commentLen;

    const validPath = validateZipEntryPath(rawPath);
    // Directory entry
    if (validPath.endsWith('/')) {
      continue;
    }

    if (seenPaths.has(validPath)) {
      throw new BrushImportError('ZIP_MALFORMED', `Duplicate ZIP entry: ${validPath}`, { path: validPath });
    }
    seenPaths.add(validPath);

    const ignored = Boolean(limits.ignorePaths?.(validPath));
    if (!ignored) {
      checkForbiddenEntryContent(validPath);
    } else {
      const ext = fileExtensionLower(validPath);
      if (FORBIDDEN_ARCHIVE_EXTENSIONS.has(ext)) {
        throw new BrushImportError(
          'ZIP_NESTED_ARCHIVE',
          `Nested archive forbidden in ZIP: ${validPath}`,
          { path: validPath },
        );
      }
      if (ext !== '.svg' && FORBIDDEN_EXECUTABLE_EXTENSIONS.has(ext)) {
        throw new BrushImportError(
          'ZIP_EXECUTABLE_CONTENT',
          `Executable or script content forbidden in ZIP: ${validPath}`,
          { path: validPath },
        );
      }
    }

    if (method !== 0 && method !== 8) {
      throw new BrushImportError('ZIP_UNSUPPORTED_METHOD', `Unsupported ZIP compression method ${method} for ${validPath}`, {
        method,
        path: validPath,
      });
    }

    declaredTotal += uncompressedSize;
    if (declaredTotal > maxTotal) {
      throw new BrushImportError('ZIP_BOMB', `ZIP uncompressed size exceeds ${maxTotal} bytes`, {
        limit: maxTotal,
      });
    }

    if (ignored) {
      continue;
    }

    fileEntries.push({
      path: validPath,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  const out = new Map<string, Uint8Array>();
  let actualTotal = 0;

  for (const entry of fileEntries) {
    const lh = entry.localHeaderOffset;
    if (lh + 30 > cdOffset) {
      throw new BrushImportError('ZIP_MALFORMED', `Local file header out of bounds for ${entry.path}`);
    }
    if (view.getUint32(lh, true) !== SIG_LOCAL) {
      throw new BrushImportError('ZIP_MALFORMED', `Invalid local file header signature for ${entry.path}`);
    }
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > cdOffset) {
      throw new BrushImportError('ZIP_MALFORMED', `Compressed data out of bounds for ${entry.path}`);
    }

    const rawSlice = bytes.subarray(dataStart, dataEnd);
    const remainingBudget = maxTotal - actualTotal;
    let payload: Uint8Array;

    if (entry.method === 0) {
      if (rawSlice.byteLength > remainingBudget) {
        throw new BrushImportError('ZIP_BOMB', `ZIP uncompressed size exceeds ${maxTotal} bytes`, {
          limit: maxTotal,
        });
      }
      if (rawSlice.byteLength !== entry.uncompressedSize) {
        throw new BrushImportError('ZIP_MALFORMED', `STORE entry size mismatch for ${entry.path}`);
      }
      payload = rawSlice.slice();
    } else {
      payload = await decompressBounded(rawSlice, 'deflate-raw', remainingBudget, 'ZIP_BOMB', 'ZIP_MALFORMED');
      if (payload.byteLength !== entry.uncompressedSize) {
        throw new BrushImportError(
          'ZIP_BOMB',
          `Decompressed size mismatch for ${entry.path} (expected ${entry.uncompressedSize}, got ${payload.byteLength})`,
          { path: entry.path },
        );
      }
    }

    actualTotal += payload.byteLength;
    if (actualTotal > maxTotal) {
      throw new BrushImportError('ZIP_BOMB', `ZIP uncompressed size exceeds ${maxTotal} bytes`, {
        limit: maxTotal,
      });
    }

    if (crc32(payload) !== entry.crc) {
      throw new BrushImportError('ZIP_MALFORMED', `CRC-32 mismatch for ${entry.path}`, { path: entry.path });
    }

    checkForbiddenEntryContent(entry.path, payload);
    out.set(entry.path, payload);
  }

  return out;
}

/** Writes a standard ZIP archive (STORE or DEFLATE) with UTF-8 file names. */
export async function writeZip(
  entries: readonly ZipWriteEntry[],
  options: ZipWriteOptions = {},
): Promise<Uint8Array> {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    if (!options.allowUnsafePaths) {
      validateZipEntryPath(entry.path);
    }
    const nameBytes = utf8Encoder.encode(entry.path);
    const crc = crc32(entry.bytes);
    const useDeflate = entry.compress === true && entry.bytes.byteLength > 0;
    const data = useDeflate ? await compressBytes(entry.bytes, 'deflate-raw') : entry.bytes;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 + nameLen)
    const lh = new Uint8Array(30 + nameBytes.byteLength);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, SIG_LOCAL, true);
    lhv.setUint16(4, 20, true); // version needed 2.0
    lhv.setUint16(6, 0x0800, true); // UTF-8 flag
    lhv.setUint16(8, method, true);
    lhv.setUint32(14, crc, true);
    lhv.setUint32(18, data.byteLength, true);
    lhv.setUint32(22, entry.bytes.byteLength, true);
    lhv.setUint16(26, nameBytes.byteLength, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, data);

    // Central directory header (46 + nameLen)
    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, SIG_CENTRAL, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, data.byteLength, true);
    cdv.setUint32(24, entry.bytes.byteLength, true);
    cdv.setUint16(28, nameBytes.byteLength, true);
    cdv.setUint32(42, localOffset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    localOffset += lh.byteLength + data.byteLength;
  }

  const cdOffset = localOffset;
  let cdSize = 0;
  for (const part of cdParts) cdSize += part.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, SIG_EOCD, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const totalSize = cdOffset + cdSize + 22;
  const result = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    result.set(part, cursor);
    cursor += part.byteLength;
  }
  for (const part of cdParts) {
    result.set(part, cursor);
    cursor += part.byteLength;
  }
  result.set(eocd, cursor);
  return result;
}
