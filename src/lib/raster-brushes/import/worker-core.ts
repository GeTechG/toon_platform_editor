import { parseAbrFile } from './abr';
import { importKritaFiles } from './krita';
import { BrushImportError, fileExtensionLower } from './limits';
import { importPngTip } from './png-tip';
import { importToonbrushPack } from './toonbrush';
import type { BrushImportAnalysis, BrushImportOptions, ImportBrushItem, ImportFileError, ImportFileInput, ImportedAsset } from './types';

const STANDALONE_GIMP_EXTS = new Set(['.gbr', '.gih', '.vbr', '.gdyn']);

export interface FormatHandlers {
  readonly importToonbrush?: (file: ImportFileInput) => Promise<BrushImportAnalysis>;
  readonly importPng?: (file: ImportFileInput, options: BrushImportOptions) => Promise<BrushImportAnalysis>;
  readonly importAbr?: (file: ImportFileInput) => Promise<BrushImportAnalysis>;
  readonly importKrita?: (files: readonly ImportFileInput[]) => Promise<BrushImportAnalysis>;
}

function toImportError(fileName: string, err: unknown): ImportFileError {
  if (err instanceof BrushImportError) {
    return {
      fileName,
      code: err.code,
      message: err.message,
      ...(err.params ? { params: err.params } : {}),
    };
  }
  return {
    fileName,
    code: 'UNSUPPORTED_FILE_FORMAT',
    message: err instanceof Error ? err.message : String(err),
  };
}

function mergeAnalysis(
  targetItems: ImportBrushItem[],
  targetAssets: Record<string, ImportedAsset>,
  targetErrors: ImportFileError[],
  next: BrushImportAnalysis,
): void {
  targetItems.push(...next.items);
  for (const [hash, asset] of Object.entries(next.assets)) {
    targetAssets[hash] = asset;
  }
  targetErrors.push(...next.errors);
}

/**
 * Pure worker-safe analysis pipeline. Routes files by format, pairs `.kpp` with
 * companion `.png`/`.gbr` resources when selected together, rejects standalone
 * GIMP formats, and enforces all security limits before pixel allocations.
 */
export async function analyzeBrushImportFiles(
  files: readonly ImportFileInput[],
  options: BrushImportOptions = {},
  handlers: FormatHandlers = {},
): Promise<BrushImportAnalysis> {
  const items: ImportBrushItem[] = [];
  const assets: Record<string, ImportedAsset> = {};
  const errors: ImportFileError[] = [];

  const hasKpp = files.some((f) => fileExtensionLower(f.name) === '.kpp');
  const kritaBatch: ImportFileInput[] = [];

  for (const file of files) {
    const ext = fileExtensionLower(file.name);

    if (ext === '.kpp' || ext === '.bundle') {
      kritaBatch.push(file);
      continue;
    }

    // Companion `.gbr` / `.gih` / `.pat` / `.png` selected alongside `.kpp` feeds Krita resource resolution
    if (hasKpp && (ext === '.gbr' || ext === '.gih' || ext === '.pat' || ext === '.png')) {
      kritaBatch.push(file);
      continue;
    }

    if (STANDALONE_GIMP_EXTS.has(ext)) {
      errors.push({
        fileName: file.name,
        code: 'UNSUPPORTED_STANDALONE_FORMAT',
        message: `Standalone GIMP format ${ext} is not supported`,
        params: { ext },
      });
      continue;
    }

    if (ext === '.toonbrush') {
      try {
        const res = handlers.importToonbrush
          ? await handlers.importToonbrush(file)
          : await importToonbrushPack(file.name, file.bytes);
        mergeAnalysis(items, assets, errors, res);
      } catch (err) {
        errors.push(toImportError(file.name, err));
      }
      continue;
    }

    if (ext === '.png') {
      try {
        const res = handlers.importPng
          ? await handlers.importPng(file, options)
          : await importPngTip(file.name, file.bytes, options.pngMode ?? 'auto');
        mergeAnalysis(items, assets, errors, res);
      } catch (err) {
        errors.push(toImportError(file.name, err));
      }
      continue;
    }

    if (ext === '.abr') {
      try {
        const res = handlers.importAbr
          ? await handlers.importAbr(file)
          : await parseAbrFile(file.name, file.bytes);
        mergeAnalysis(items, assets, errors, res);
      } catch (err) {
        errors.push(toImportError(file.name, err));
      }
      continue;
    }

    errors.push({
      fileName: file.name,
      code: 'UNSUPPORTED_FILE_FORMAT',
      message: `Unsupported brush file format: ${file.name}`,
      params: { ext: ext || '(none)' },
    });
  }

  if (kritaBatch.length > 0) {
    try {
      const res = handlers.importKrita
        ? await handlers.importKrita(kritaBatch)
        : await importKritaFiles(kritaBatch);
      mergeAnalysis(items, assets, errors, res);
    } catch (err) {
      errors.push(toImportError(kritaBatch[0].name, err));
    }
  }

  return { items, assets, errors };
}
