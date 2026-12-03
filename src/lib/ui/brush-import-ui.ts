import { t } from '../i18n';
import { BRUSH_IMPORT_LIMITS, fileExtensionLower } from '../raster-brushes/import/limits';
import type { BrushImportStatus, ImportBrushItem, ImportFileError } from '../raster-brushes/import/types';

/**
 * File-picker accept string for brush import (`.gbr` included solely so desktop
 * multi-file selection can pair a Krita `.kpp` with its companion `.gbr` tip;
 * standalone `.gbr` files are rejected by the worker). Always pass through
 * `pickerAccept(...)` so iOS WKFileUploadPanel does not grey out custom types.
 */
export const BRUSH_IMPORT_ACCEPT = '.toonbrush,.kpp,.bundle,.abr,.png,.gbr,.gih,.pat';

const SUPPORTED_PICKER_EXTS = new Set(['.toonbrush', '.kpp', '.bundle', '.abr', '.png']);
const STANDALONE_GIMP_EXTS = new Set(['.gbr', '.gih', '.vbr', '.gdyn']);

export interface FileMetaLike {
  readonly name: string;
  readonly size: number;
}

export interface PreflightSelectionResult<F extends FileMetaLike> {
  readonly accepted: readonly F[];
  readonly errors: readonly ImportFileError[];
}

/**
 * Validates file count, format allowlist, per-file size, and aggregate byte
 * budget BEFORE reading any `ArrayBuffer` into tab memory (F2).
 */
export function preflightSelectedBrushFiles<F extends FileMetaLike>(
  files: readonly F[],
): PreflightSelectionResult<F> {
  const accepted: F[] = [];
  const errors: ImportFileError[] = [];

  if (files.length > BRUSH_IMPORT_LIMITS.maxZipEntries) {
    errors.push({
      fileName: files[0]?.name ?? 'selection',
      code: 'ZIP_TOO_MANY_ENTRIES',
      message: `Selected ${files.length} files (max ${BRUSH_IMPORT_LIMITS.maxZipEntries})`,
      params: { count: files.length, limit: BRUSH_IMPORT_LIMITS.maxZipEntries },
    });
    return { accepted, errors };
  }

  const hasKpp = files.some((f) => fileExtensionLower(f.name) === '.kpp');
  let totalBytes = 0;

  for (const file of files) {
    const ext = fileExtensionLower(file.name);
    const allowedCompanion = hasKpp && (ext === '.gbr' || ext === '.gih' || ext === '.pat');

    if (!SUPPORTED_PICKER_EXTS.has(ext) && !allowedCompanion) {
      if (STANDALONE_GIMP_EXTS.has(ext)) {
        errors.push({
          fileName: file.name,
          code: 'UNSUPPORTED_STANDALONE_FORMAT',
          message: `Standalone GIMP format ${ext} is not supported`,
          params: { ext },
        });
      } else {
        errors.push({
          fileName: file.name,
          code: 'UNSUPPORTED_FILE_FORMAT',
          message: `Unsupported brush file format: ${file.name}`,
          params: { ext: ext || '(none)' },
        });
      }
      continue;
    }

    if (file.size > BRUSH_IMPORT_LIMITS.maxUncompressedBytes) {
      errors.push({
        fileName: file.name,
        code: 'ZIP_BOMB',
        message: `File exceeds maximum allowed size (${BRUSH_IMPORT_LIMITS.maxUncompressedBytes} bytes)`,
        params: { limit: BRUSH_IMPORT_LIMITS.maxUncompressedBytes },
      });
      continue;
    }

    if (totalBytes + file.size > BRUSH_IMPORT_LIMITS.maxUncompressedBytes) {
      errors.push({
        fileName: file.name,
        code: 'ZIP_BOMB',
        message: `Combined selection exceeds maximum allowed size (${BRUSH_IMPORT_LIMITS.maxUncompressedBytes} bytes)`,
        params: { limit: BRUSH_IMPORT_LIMITS.maxUncompressedBytes },
      });
      continue;
    }

    totalBytes += file.size;
    accepted.push(file);
  }

  return { accepted, errors };
}

export function isItemSelectable(item: ImportBrushItem): boolean {
  return (
    item.preset !== undefined
    && (item.status === 'supported' || item.status === 'approximated' || item.status === 'tip-recovered-only')
  );
}

/** Pre-selects only `supported` items; `approximated` and `tip-recovered-only` require explicit opt-in. */
export function createInitialImportSelection(items: readonly ImportBrushItem[]): Set<string> {
  const selected = new Set<string>();
  for (const item of items) {
    if (item.defaultSelected && isItemSelectable(item)) {
      selected.add(item.key);
    }
  }
  return selected;
}

export function toggleImportSelection(
  current: ReadonlySet<string>,
  item: ImportBrushItem,
): Set<string> {
  const next = new Set(current);
  if (!isItemSelectable(item)) {
    next.delete(item.key);
    return next;
  }
  if (next.has(item.key)) {
    next.delete(item.key);
  } else {
    next.add(item.key);
  }
  return next;
}

export function getInstallableSelectedItems(
  items: readonly ImportBrushItem[],
  selectedKeys: ReadonlySet<string>,
): ImportBrushItem[] {
  return items.filter((item) => selectedKeys.has(item.key) && isItemSelectable(item));
}

export function statusLabelKey(status: BrushImportStatus): string {
  switch (status) {
    case 'supported': return 'brush.import_status_supported';
    case 'approximated': return 'brush.import_status_approximated';
    case 'tip-recovered-only': return 'brush.import_status_tip_recovered';
    case 'missing-resources': return 'brush.import_status_missing_resources';
    case 'unsupported-engine': return 'brush.import_status_unsupported_engine';
  }
}

export function describeImportError(err: ImportFileError): string {
  const file = err.fileName;
  switch (err.code) {
    case 'XML_FORBIDDEN_DECLARATION':
    case 'XML_UNKNOWN_ENTITY':
      return t('brush.import_err_xml_forbidden', { file });
    case 'XML_TOO_LARGE':
    case 'XML_TOO_DEEP':
    case 'XML_TOO_MANY_NODES':
    case 'XML_ATTRIBUTE_TOO_LARGE':
      return t('brush.import_err_xml_limit', { file });
    case 'ZIP_BOMB':
    case 'ZIP_TOO_MANY_ENTRIES':
    case 'PNG_DECOMPRESS_LIMIT':
      return t('brush.import_err_zip_bomb', { file });
    case 'ZIP_UNSAFE_PATH':
      return t('brush.import_err_zip_unsafe_path', { file });
    case 'ZIP_NESTED_ARCHIVE':
      return t('brush.import_err_zip_nested', { file });
    case 'ZIP_EXECUTABLE_CONTENT':
      return t('brush.import_err_zip_executable', { file });
    case 'PNG_DIMENSIONS_OUT_OF_RANGE':
      return t('brush.import_err_png_dim', { file });
    case 'PACKBITS_CORRUPT':
      return t('brush.import_err_packbits', { file });
    case 'ABR_UNSUPPORTED_VERSION':
      return t('brush.import_err_abr_version', { file, version: String(err.params?.version ?? '?') });
    case 'ABR_TOO_MANY_BRUSHES':
    case 'ABR_DESC_TOO_DEEP':
      return t('brush.import_err_abr_limit', { file });
    case 'KPP_VERSION_CONFLICT':
    case 'KPP_UNSUPPORTED_VERSION':
    case 'KPP_INVALID_METADATA':
      return t('brush.import_err_kpp_version', { file });
    case 'TOONBRUSH_INVALID':
    case 'TOONBRUSH_HASH_MISMATCH':
      return t('brush.import_err_toonbrush', { file });
    case 'UNSUPPORTED_STANDALONE_FORMAT':
      return t('brush.import_err_standalone_gimp', { file, ext: String(err.params?.ext ?? '') });
    default:
      return t('brush.import_err_generic', { file, message: err.message });
  }
}
