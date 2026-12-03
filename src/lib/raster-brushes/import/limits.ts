export const BRUSH_IMPORT_LIMITS = {
  maxXmlBytes: 2 * 1024 * 1024,
  maxXmlDepth: 32,
  maxXmlNodes: 10_000,
  maxXmlAttrBytes: 1 * 1024 * 1024,
  maxZipEntries: 512,
  maxAbrBrushes: 512,
  maxAbrDescDepth: 32,
  maxUncompressedBytes: 64 * 1024 * 1024,
  minImageDimension: 1,
  maxImageDimension: 2048,
  maxGihFrames: 64,
  maxGihTotalRgbaBytes: 16 * 1024 * 1024,
} as const;

export type BrushImportErrorCode =
  | 'XML_FORBIDDEN_DECLARATION'
  | 'XML_TOO_LARGE'
  | 'XML_TOO_DEEP'
  | 'XML_TOO_MANY_NODES'
  | 'XML_ATTRIBUTE_TOO_LARGE'
  | 'XML_MALFORMED'
  | 'XML_UNKNOWN_ENTITY'
  | 'ZIP_MALFORMED'
  | 'ZIP_TOO_MANY_ENTRIES'
  | 'ZIP_BOMB'
  | 'ZIP_UNSAFE_PATH'
  | 'ZIP_NESTED_ARCHIVE'
  | 'ZIP_EXECUTABLE_CONTENT'
  | 'ZIP_UNSUPPORTED_METHOD'
  | 'PNG_MALFORMED'
  | 'PNG_DIMENSIONS_OUT_OF_RANGE'
  | 'PNG_DECOMPRESS_LIMIT'
  | 'PACKBITS_CORRUPT'
  | 'ABR_MALFORMED'
  | 'ABR_UNSUPPORTED_VERSION'
  | 'ABR_TOO_MANY_BRUSHES'
  | 'ABR_DESC_TOO_DEEP'
  | 'KPP_INVALID_METADATA'
  | 'KPP_VERSION_CONFLICT'
  | 'KPP_UNSUPPORTED_VERSION'
  | 'GBR_MALFORMED'
  | 'GBR_UNSUPPORTED_VERSION'
  | 'TOONBRUSH_INVALID'
  | 'TOONBRUSH_HASH_MISMATCH'
  | 'UNSUPPORTED_STANDALONE_FORMAT'
  | 'UNSUPPORTED_FILE_FORMAT';

export class BrushImportError extends Error {
  readonly code: BrushImportErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;

  constructor(
    code: BrushImportErrorCode,
    message: string,
    params?: Readonly<Record<string, string | number>>,
  ) {
    super(message);
    this.name = 'BrushImportError';
    this.code = code;
    this.params = params;
  }
}

export const FORBIDDEN_ARCHIVE_EXTENSIONS = new Set([
  '.zip',
  '.bundle',
  '.toonbrush',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
]);

export const FORBIDDEN_EXECUTABLE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.jsx',
  '.tsx',
  '.wasm',
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.sh',
  '.bash',
  '.zsh',
  '.bat',
  '.cmd',
  '.ps1',
  '.py',
  '.rb',
  '.pl',
  '.lua',
  '.php',
  '.jar',
  '.apk',
]);

export function fileExtensionLower(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot).toLowerCase() : '';
}
