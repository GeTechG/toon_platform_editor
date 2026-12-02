import type { RasterBrushPresetBodyV1 } from '../schema';
import type { BrushImportErrorCode } from './limits';

export type BrushImportStatus =
  | 'supported'
  | 'approximated'
  | 'tip-recovered-only'
  | 'missing-resources'
  | 'unsupported-engine';

export type BrushImportSourceFormat = 'toonbrush' | 'png' | 'abr' | 'kpp' | 'bundle';

export type PngImportMode = 'auto' | 'alpha' | 'luminance' | 'rgba';

export interface ImportFileInput {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface ImportedAsset {
  readonly hash: string;
  readonly mime: 'image/webp';
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface ImportFileError {
  readonly fileName: string;
  readonly code: BrushImportErrorCode;
  readonly message: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

export interface ImportBrushItem {
  readonly key: string;
  /** Stable pack-internal identity independent of tip asset hash (e.g. `.bundle` `.kpp` path). */
  readonly stableOriginId?: string;
  readonly name: string;
  readonly sourceFile: string;
  readonly sourceFormat: BrushImportSourceFormat;
  readonly status: BrushImportStatus;
  readonly reasons: readonly string[];
  readonly omittedFeatures: readonly string[];
  readonly missingResources: readonly string[];
  readonly preset?: RasterBrushPresetBodyV1;
  readonly previewPng?: Uint8Array;
  readonly defaultSelected: boolean;
  readonly requiresOptIn: boolean;
}

export interface BrushImportOptions {
  readonly pngMode?: PngImportMode;
}

export interface BrushImportAnalysis {
  readonly items: readonly ImportBrushItem[];
  readonly assets: Readonly<Record<string, ImportedAsset>>;
  readonly errors: readonly ImportFileError[];
}

export interface BrushImportWorkerRequest {
  readonly id: number;
  readonly type: 'analyze';
  readonly files: readonly { readonly name: string; readonly buffer: ArrayBuffer }[];
  readonly options?: BrushImportOptions;
}

export type BrushImportWorkerResponse =
  | {
    readonly id: number;
    readonly type: 'result';
    readonly analysis: BrushImportAnalysis;
  }
  | {
    readonly id: number;
    readonly type: 'error';
    readonly message: string;
  };
