import {
  blurDabs,
  dirtySpans,
  paintBlurDabs,
  type BlurStrokeBuffer,
  type BlurSurface,
} from '../raster-brushes/blur';
import { applyMaskingCompositeOp } from '../raster-brushes/texture';
import {
  blurColorDeposit,
  clipDabBounds,
  compositeBlendOp,
  compositeDestinationOut,
  dabRangeBounds,
  hasDynamicWashOpacity,
  minDabHeightPx,
  parseHexColor,
  smudgeFootprints,
  stampDabsIntoRgba,
  type DabTipPixels,
} from '../raster-brushes/renderer';
import type { BrushPaintBlendOp, RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import type { Rect } from './raster-paint';
import { TILE_BYTES, TILE_SIZE, TileGrid, isTileAllZero, tileCoords, tileKey } from './raster-tile-grid';
import type { TileDiffUndoEntry, TileHistory } from './raster-tile-history';
import type { TileWorkingSurface } from './raster-tile-surface';

export interface StrokeTileScratchOptions {
  readonly surface: TileWorkingSurface;
  readonly preset: RasterBrushPresetBodyV1;
  readonly color: string;
  readonly opacity?: number;
  readonly smudge?: boolean;
  readonly tipPixels?: DabTipPixels;
  readonly texturePixels?: DabTipPixels;
  readonly maskingTipPixels?: DabTipPixels;
  readonly strokeSeed?: number;
}

const ZERO_TILE = new Uint8ClampedArray(TILE_BYTES);

function alignRectToTiles(rect: Rect, width: number, height: number): Rect {
  const x = Math.floor(rect.x / TILE_SIZE) * TILE_SIZE;
  const y = Math.floor(rect.y / TILE_SIZE) * TILE_SIZE;
  const right = Math.min(width, Math.ceil((rect.x + rect.width) / TILE_SIZE) * TILE_SIZE);
  const bottom = Math.min(height, Math.ceil((rect.y + rect.height) / TILE_SIZE) * TILE_SIZE);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y;
}

const SMUDGE_CHECKPOINT_STRIDE = 16;

function tileKeysInRect(rect: Rect): number[] {
  if (rect.width <= 0 || rect.height <= 0) return [];
  const tx0 = Math.floor(rect.x / TILE_SIZE);
  const ty0 = Math.floor(rect.y / TILE_SIZE);
  const tx1 = Math.floor((rect.x + rect.width - 1) / TILE_SIZE);
  const ty1 = Math.floor((rect.y + rect.height - 1) / TILE_SIZE);
  const keys: number[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      keys.push(tileKey(tx, ty));
    }
  }
  return keys;
}

/**
 * Unified incremental software RGBA stroke buffer on sparse 64×64 CoW tiles.
 *
 * Dabs are rendered once during `pointermove` via `appendRange()` into the
 * touched tiles only, updated live on `surface` for zero-readback display, and
 * committed on `pointerup` in O(touched tiles) with zero re-render.
 */
export class StrokeTileScratch {
  readonly surface: TileWorkingSurface;
  readonly width: number;
  readonly height: number;
  readonly preset: RasterBrushPresetBodyV1;
  readonly color: string;
  readonly fgRgb: readonly [number, number, number];
  readonly smudge: boolean;
  readonly erase: boolean;
  readonly blendOp: BrushPaintBlendOp | undefined;
  readonly isWash: boolean;
  readonly dynWash: boolean;
  readonly hasMaskingConfig: boolean;
  readonly strokeOpacity: number;
  readonly washOpacityScale: number;
  readonly tipPixels?: DabTipPixels;
  readonly texturePixels?: DabTipPixels;
  readonly maskingTipPixels?: DabTipPixels;
  readonly strokeSeed?: number;

  readonly #baseGrid: TileGrid;
  readonly #workGrid: TileGrid;
  readonly #mainScratch: TileGrid | null;
  readonly #maskScratch: TileGrid | null;
  readonly #touchedTiles = new Set<number>();
  readonly #blurWork: BlurStrokeBuffer = {};
  readonly #blurSurface: BlurSurface;
  readonly #smudgeDabRects: Array<Rect | undefined> = [];
  readonly #smudgeCheckpoints: Array<{
    readonly dabIndex: number;
    readonly tiles: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer>>;
  }> = [];

  #renderedDabCount = 0;
  #renderedMaskCount = 0;
  #smudgeReplayCount = 0;
  #mainAvgOpacity = -1;
  #maskAvgOpacity = -1;
  #committed = false;
  #discarded = false;

  constructor(options: StrokeTileScratchOptions) {
    const { surface, preset, color } = options;
    this.surface = surface;
    this.width = surface.width;
    this.height = surface.height;
    this.preset = preset;
    this.color = color;
    this.fgRgb = parseHexColor(color);
    this.smudge = Boolean(options.smudge);
    this.erase = !this.smudge && preset.paint.op === 'erase';
    this.blendOp = this.erase ? 'destination-out' : (this.smudge ? 'source-over' : preset.paint.blendOp);
    this.isWash = !this.smudge && preset.paint.op !== 'blur' && preset.paint.mode === 'wash';
    this.dynWash = this.isWash && hasDynamicWashOpacity(preset);
    this.hasMaskingConfig = Boolean(preset.maskingBrush);
    this.tipPixels = options.tipPixels;
    this.texturePixels = options.texturePixels;
    this.maskingTipPixels = options.maskingTipPixels;
    this.strokeSeed = options.strokeSeed;

    const effectiveOpacity = options.opacity ?? preset.paint.opacity;
    this.strokeOpacity = this.isWash && !this.dynWash ? effectiveOpacity : 1;
    this.washOpacityScale = this.isWash && this.dynWash && options.opacity !== undefined
      ? options.opacity / Math.max(1e-4, preset.paint.opacity)
      : 1;

    // Seal surface ownership and take immutable CoW base snapshot
    this.#baseGrid = surface.grid.fork();
    this.#workGrid = this.#baseGrid.fork();

    const usesScratch = !this.smudge && preset.paint.op !== 'blur' && (this.isWash || this.hasMaskingConfig);
    this.#mainScratch = usesScratch ? new TileGrid(this.width, this.height) : null;
    this.#maskScratch = this.hasMaskingConfig ? new TileGrid(this.width, this.height) : null;

    this.#blurSurface = {
      width: this.width,
      height: this.height,
      read: (rect) => this.#workGrid.readRect(rect),
      write: (rect, data, rows) => {
        for (const span of dirtySpans(rows)) {
          const offset = ((span.y - rect.y) * rect.width + (span.x - rect.x)) * 4;
          const touched = this.#workGrid.writeSpan(span.x, span.y, span.width, data, offset);
          for (const key of touched) {
            this.#touchedTiles.add(key);
          }
        }
      },
    };
  }

  get renderedDabCount(): number {
    return this.#renderedDabCount;
  }

  get renderedMaskCount(): number {
    return this.#renderedMaskCount;
  }

  get touchedTileCount(): number {
    return this.#touchedTiles.size;
  }

  /** Total historical smudge dabs replayed across masked batches (diagnostic/perf metric). */
  get smudgeReplayCount(): number {
    return this.#smudgeReplayCount;
  }

  /**
   * Incrementally renders newly arrived dabs `[fromIndex, toIndex)` (and any
   * new masking dabs `[fromMaskIndex, toMaskIndex)`) into touched 64×64 tiles,
   * then mirrors those tiles onto `surface` for immediate display.
   */
  appendRange(
    dabs: Float32Array,
    fromIndex: number,
    toIndex: number,
    maskingDabs?: Float32Array,
    fromMaskIndex = this.#renderedMaskCount,
    toMaskIndex = 0,
    surface?: TileWorkingSurface,
  ): readonly number[] {
    if (this.#committed || this.#discarded) return [];
    const targetSurface = surface && surface === this.surface && !surface.disposed ? surface : undefined;
    const dirtyForDisplay = new Set<number>();

    if (this.smudge) {
      const touched = this.#appendSmudgeRange(
        dabs,
        fromIndex,
        toIndex,
        maskingDabs,
        fromMaskIndex,
        toMaskIndex,
      );
      for (const k of touched) dirtyForDisplay.add(k);
    } else if (this.preset.paint.op === 'blur') {
      const touched = this.#appendBlurRange(dabs, fromIndex, toIndex);
      for (const k of touched) dirtyForDisplay.add(k);
    } else if (this.#mainScratch) {
      const affected = new Set<number>();
      if (toIndex > fromIndex) {
        const mode = this.isWash
          ? (this.dynWash ? 'wash-alpha-darken' : 'wash-accumulate')
          : 'build-up';
        const raw = dabRangeBounds(dabs, fromIndex, toIndex, this.preset.tip, {
          minHeightPx: minDabHeightPx(this.preset),
        });
        const clipped = clipDabBounds(raw, { width: this.width, height: this.height });
        if (clipped) {
          const patchRect = alignRectToTiles(clipped, this.width, this.height);
          const patch = this.#mainScratch.readRect(patchRect);
          this.#mainAvgOpacity = stampDabsIntoRgba(
            patch,
            patchRect.width,
            patchRect.height,
            dabs,
            fromIndex,
            toIndex,
            this.preset,
            this.fgRgb,
            this.tipPixels,
            mode,
            false,
            {
              offsetX: -patchRect.x,
              offsetY: -patchRect.y,
              washOpacityScale: this.washOpacityScale,
              initialAvgOpacity: this.#mainAvgOpacity,
              texturePixels: this.texturePixels,
              strokeSeed: this.strokeSeed,
            },
          );
          for (const key of this.#mainScratch.writeRect(patchRect, patch)) {
            affected.add(key);
          }
        } else if (mode === 'wash-alpha-darken') {
          this.#mainAvgOpacity = stampDabsIntoRgba(
            new Uint8ClampedArray(0),
            0,
            0,
            dabs,
            fromIndex,
            toIndex,
            this.preset,
            this.fgRgb,
            this.tipPixels,
            mode,
            false,
            {
              washOpacityScale: this.washOpacityScale,
              initialAvgOpacity: this.#mainAvgOpacity,
            },
          );
        }
        this.#renderedDabCount = Math.max(this.#renderedDabCount, toIndex);
      }

      if (this.#maskScratch && maskingDabs && toMaskIndex > fromMaskIndex) {
        const maskPreset = this.preset.maskingBrush!.preset as RasterBrushPresetBodyV1;
        const maskMode = maskPreset.paint.mode === 'wash'
          ? (hasDynamicWashOpacity(maskPreset) ? 'wash-alpha-darken' : 'wash-accumulate')
          : 'build-up';
        const rawMask = dabRangeBounds(maskingDabs, fromMaskIndex, toMaskIndex, maskPreset.tip, {
          minHeightPx: minDabHeightPx(maskPreset),
        });
        const clippedMask = clipDabBounds(rawMask, { width: this.width, height: this.height });
        if (clippedMask) {
          const maskRect = alignRectToTiles(clippedMask, this.width, this.height);
          const patch = this.#maskScratch.readRect(maskRect);
          this.#maskAvgOpacity = stampDabsIntoRgba(
            patch,
            maskRect.width,
            maskRect.height,
            maskingDabs,
            fromMaskIndex,
            toMaskIndex,
            maskPreset,
            [0, 0, 0],
            this.maskingTipPixels,
            maskMode,
            false,
            {
              offsetX: -maskRect.x,
              offsetY: -maskRect.y,
              initialAvgOpacity: this.#maskAvgOpacity,
            },
          );
          for (const key of this.#maskScratch.writeRect(maskRect, patch)) {
            if (this.#mainScratch.getTileByKey(key)) {
              affected.add(key);
            }
          }
        } else if (maskMode === 'wash-alpha-darken') {
          this.#maskAvgOpacity = stampDabsIntoRgba(
            new Uint8ClampedArray(0),
            0,
            0,
            maskingDabs,
            fromMaskIndex,
            toMaskIndex,
            maskPreset,
            [0, 0, 0],
            this.maskingTipPixels,
            maskMode,
            false,
            { initialAvgOpacity: this.#maskAvgOpacity },
          );
        }
        this.#renderedMaskCount = Math.max(this.#renderedMaskCount, toMaskIndex);
      }

      for (const key of affected) {
        this.#compositeScratchTile(key);
        this.#touchedTiles.add(key);
        dirtyForDisplay.add(key);
      }
    } else if (toIndex > fromIndex) {
      // Direct build-up (normal / erase / blendOp) into CoW work tiles
      const raw = dabRangeBounds(dabs, fromIndex, toIndex, this.preset.tip, {
        minHeightPx: minDabHeightPx(this.preset),
      });
      const clipped = clipDabBounds(raw, { width: this.width, height: this.height });
      if (clipped) {
        const patchRect = alignRectToTiles(clipped, this.width, this.height);
        const patch = this.#workGrid.readRect(patchRect);
        stampDabsIntoRgba(
          patch,
          patchRect.width,
          patchRect.height,
          dabs,
          fromIndex,
          toIndex,
          this.preset,
          this.fgRgb,
          this.tipPixels,
          'build-up',
          this.erase,
          {
            offsetX: -patchRect.x,
            offsetY: -patchRect.y,
            texturePixels: this.texturePixels,
            strokeSeed: this.strokeSeed,
            blendOp: this.blendOp,
          },
        );
        for (const key of this.#workGrid.writeRect(patchRect, patch)) {
          this.#touchedTiles.add(key);
          dirtyForDisplay.add(key);
        }
      }
      this.#renderedDabCount = Math.max(this.#renderedDabCount, toIndex);
    }

    if (targetSurface && dirtyForDisplay.size > 0) {
      for (const key of dirtyForDisplay) {
        targetSurface.grid.setTileByKey(key, this.#workGrid.getTileByKey(key) ?? null);
      }
      targetSurface.markDirtyTiles(dirtyForDisplay);
    }

    return [...dirtyForDisplay];
  }

  #compositeScratchTile(key: number): void {
    const mainTile = this.#mainScratch?.getTileByKey(key);
    const baseTile = this.#baseGrid.getTileByKey(key);
    if (!mainTile) {
      this.#workGrid.setTileByKey(key, baseTile ?? null);
      return;
    }

    const out = new Uint8ClampedArray(baseTile ?? ZERO_TILE);
    const maskCfg = this.preset.maskingBrush;
    const maskTile = maskCfg ? this.#maskScratch?.getTileByKey(key) : undefined;
    const strokeOpacity = this.strokeOpacity;
    const erase = this.erase;
    const blendOp = erase ? 'destination-out' : this.preset.paint.blendOp;

    if (maskCfg) {
      for (let idx = 0; idx < TILE_BYTES; idx += 4) {
        const baseA = (mainTile[idx + 3] / 255) * strokeOpacity;
        if (baseA <= 0) continue;
        const maskA = maskTile ? maskTile[idx + 3] / 255 : 0;
        const finalA = applyMaskingCompositeOp(baseA, maskA, maskCfg.compositeOp);
        if (finalA <= 0) continue;
        if (erase) {
          compositeDestinationOut(out, idx, finalA);
        } else {
          compositeBlendOp(
            out,
            idx,
            mainTile[idx] / 255,
            mainTile[idx + 1] / 255,
            mainTile[idx + 2] / 255,
            finalA,
            blendOp,
          );
        }
      }
    } else {
      for (let idx = 0; idx < TILE_BYTES; idx += 4) {
        const a = (mainTile[idx + 3] / 255) * strokeOpacity;
        if (a <= 0) continue;
        if (erase) {
          compositeDestinationOut(out, idx, a);
        } else {
          compositeBlendOp(
            out,
            idx,
            mainTile[idx] / 255,
            mainTile[idx + 1] / 255,
            mainTile[idx + 2] / 255,
            a,
            blendOp,
          );
        }
      }
    }

    this.#workGrid.setTileByKey(key, isTileAllZero(out) ? null : out);
  }

  #appendBlurRange(dabs: Float32Array, fromIndex: number, toIndex: number): number[] {
    if (toIndex <= fromIndex) return [];
    const beforeCount = this.#touchedTiles.size;
    const prevTouched = new Set(this.#touchedTiles);
    const deposit = blurColorDeposit(this.preset, this.color);
    const stream = blurDabs(this.width, this.height, dabs, fromIndex, toIndex, {}, deposit);
    const prevWrite = this.#blurSurface.write;
    const batchKeys = new Set<number>();
    this.#blurSurface.write = (rect, data, rows) => {
      for (const span of dirtySpans(rows)) {
        const offset = ((span.y - rect.y) * rect.width + (span.x - rect.x)) * 4;
        const touched = this.#workGrid.writeSpan(span.x, span.y, span.width, data, offset);
        for (const key of touched) {
          this.#touchedTiles.add(key);
          batchKeys.add(key);
        }
      }
    };
    try {
      paintBlurDabs(this.#blurSurface, stream, deposit, this.#blurWork);
    } finally {
      this.#blurSurface.write = prevWrite;
    }
    this.#renderedDabCount = Math.max(this.#renderedDabCount, toIndex);
    if (batchKeys.size === 0 && this.#touchedTiles.size === beforeCount && prevTouched.size === this.#touchedTiles.size) {
      return [];
    }
    return [...batchKeys];
  }

  #appendSmudgeRange(
    dabs: Float32Array,
    fromIndex: number,
    toIndex: number,
    maskingDabs?: Float32Array,
    fromMaskIndex = this.#renderedMaskCount,
    toMaskIndex = 0,
  ): number[] {
    const maskCfg = this.preset.maskingBrush;
    let clippedMask: Rect | null = null;
    if (this.#maskScratch && maskingDabs && toMaskIndex > fromMaskIndex) {
      const maskPreset = maskCfg!.preset as RasterBrushPresetBodyV1;
      const maskMode = maskPreset.paint.mode === 'wash'
        ? (hasDynamicWashOpacity(maskPreset) ? 'wash-alpha-darken' : 'wash-accumulate')
        : 'build-up';
      const rawMask = dabRangeBounds(maskingDabs, fromMaskIndex, toMaskIndex, maskPreset.tip, {
        minHeightPx: minDabHeightPx(maskPreset),
      });
      clippedMask = clipDabBounds(rawMask, { width: this.width, height: this.height });
      if (clippedMask) {
        const maskRect = alignRectToTiles(clippedMask, this.width, this.height);
        const patch = this.#maskScratch.readRect(maskRect);
        this.#maskAvgOpacity = stampDabsIntoRgba(
          patch,
          maskRect.width,
          maskRect.height,
          maskingDabs,
          fromMaskIndex,
          toMaskIndex,
          maskPreset,
          [0, 0, 0],
          this.maskingTipPixels,
          maskMode,
          false,
          {
            offsetX: -maskRect.x,
            offsetY: -maskRect.y,
            initialAvgOpacity: this.#maskAvgOpacity,
          },
        );
        this.#maskScratch.writeRect(maskRect, patch);
      } else if (maskMode === 'wash-alpha-darken') {
        this.#maskAvgOpacity = stampDabsIntoRgba(
          new Uint8ClampedArray(0),
          0,
          0,
          maskingDabs,
          fromMaskIndex,
          toMaskIndex,
          maskPreset,
          [0, 0, 0],
          this.maskingTipPixels,
          maskMode,
          false,
          { initialAvgOpacity: this.#maskAvgOpacity },
        );
      }
      this.#renderedMaskCount = Math.max(this.#renderedMaskCount, toMaskIndex);
    }

    let replayStartIdx = -1;
    if (maskCfg && clippedMask && this.#renderedDabCount > 0) {
      const limit = Math.min(this.#renderedDabCount, this.#smudgeDabRects.length);
      for (let i = 0; i < limit; i++) {
        const rect = this.#smudgeDabRects[i];
        if (rect && rectsIntersect(rect, clippedMask)) {
          replayStartIdx = i;
          break;
        }
      }
    }

    if (toIndex <= fromIndex && replayStartIdx < 0) {
      return [];
    }

    const endIdx = Math.max(this.#renderedDabCount, toIndex);
    const batchKeys = new Set<number>();
    let startIdx = fromIndex;
    if (replayStartIdx >= 0) {
      let checkpointTiles: ReadonlyMap<number, Uint8ClampedArray<ArrayBuffer>> = this.#baseGrid.tiles;
      let checkpointDabIndex = 0;
      let keepCheckpoints = 0;
      for (let i = 0; i < this.#smudgeCheckpoints.length; i++) {
        const cp = this.#smudgeCheckpoints[i];
        if (cp.dabIndex <= replayStartIdx) {
          checkpointDabIndex = cp.dabIndex;
          checkpointTiles = cp.tiles;
          keepCheckpoints = i + 1;
        } else {
          break;
        }
      }
      this.#smudgeCheckpoints.length = keepCheckpoints;
      this.#smudgeDabRects.length = Math.min(this.#smudgeDabRects.length, checkpointDabIndex);
      for (const k of this.#touchedTiles) batchKeys.add(k);
      // Roll back only to the latest CoW checkpoint at or before the earliest overlapping smudge dab
      this.#workGrid.replaceAll(checkpointTiles);
      this.#blurWork.area = undefined;
      this.#blurWork.window = undefined;
      this.#blurWork.dirty = undefined;
      this.#blurWork.dirtyRows = undefined;
      startIdx = checkpointDabIndex;
      this.#smudgeReplayCount += Math.max(0, this.#renderedDabCount - checkpointDabIndex);
    }
    const prevWrite = this.#blurSurface.write;
    this.#blurSurface.write = (rect, data, rows) => {
      for (const span of dirtySpans(rows)) {
        const offset = ((span.y - rect.y) * rect.width + (span.x - rect.x)) * 4;
        const touched = this.#workGrid.writeSpan(span.x, span.y, span.width, data, offset);
        for (const key of touched) {
          this.#touchedTiles.add(key);
          batchKeys.add(key);
        }
      }
    };

    const unusedPixels = new Uint8ClampedArray(0);
    let coverage = new Float32Array(0);
    const maskScratch = this.#maskScratch;
    const preset = this.preset;
    const tipPixels = this.tipPixels;
    const texturePixels = this.texturePixels;
    const strokeSeed = this.strokeSeed;
    const smudgeDabRects = this.#smudgeDabRects;

    const sheet = { width: this.width, height: this.height };
    function* smudgeStream(rangeStart: number, rangeEnd: number) {
      for (const { index, mask, ...sample } of smudgeFootprints(dabs, rangeStart, rangeEnd, sheet, preset, {})) {
        if (maskCfg) {
          smudgeDabRects[index] = mask;
        }
        yield {
          ...sample,
          mask,
          coverage() {
            const pixels = mask.width * mask.height;
            if (coverage.length < pixels) coverage = new Float32Array(pixels);
            else coverage.fill(0, 0, pixels);
            stampDabsIntoRgba(
              unusedPixels,
              mask.width,
              mask.height,
              dabs,
              index,
              index + 1,
              preset,
              [0, 0, 0],
              tipPixels,
              'build-up',
              false,
              {
                offsetX: -mask.x,
                offsetY: -mask.y,
                texturePixels,
                strokeSeed,
                coverage,
              },
            );
            if (maskCfg && maskScratch) {
              const maskData = maskScratch.readRect(mask);
              for (let i = 0; i < pixels; i++) {
                if (coverage[i] <= 0) continue;
                const maskA = maskData[i * 4 + 3] / 255;
                coverage[i] = applyMaskingCompositeOp(coverage[i], maskA, maskCfg.compositeOp);
              }
            }
            return coverage;
          },
        };
      }
    }

    try {
      if (maskCfg) {
        let cursor = startIdx;
        while (cursor < endIdx) {
          const nextBoundary = (Math.floor(cursor / SMUDGE_CHECKPOINT_STRIDE) + 1) * SMUDGE_CHECKPOINT_STRIDE;
          const chunkEnd = Math.min(endIdx, nextBoundary);
          paintBlurDabs(this.#blurSurface, smudgeStream(cursor, chunkEnd), undefined, this.#blurWork);
          if (chunkEnd % SMUDGE_CHECKPOINT_STRIDE === 0) {
            const lastCheckpoint = this.#smudgeCheckpoints.at(-1)?.dabIndex ?? 0;
            if (chunkEnd > lastCheckpoint) {
              this.#workGrid.snapshot();
              this.#smudgeCheckpoints.push({
                dabIndex: chunkEnd,
                tiles: new Map(this.#workGrid.tiles),
              });
            }
          }
          cursor = chunkEnd;
        }
      } else {
        paintBlurDabs(this.#blurSurface, smudgeStream(startIdx, endIdx), undefined, this.#blurWork);
      }
    } finally {
      this.#blurSurface.write = prevWrite;
    }
    this.#renderedDabCount = Math.max(this.#renderedDabCount, toIndex);
    return [...batchKeys];
  }

  /**
   * Discards an unfinished/cancelled stroke and restores `surface` back to the
   * pre-stroke base tiles in O(touched tiles). Safe no-op if `surface` no
   * longer matches the surface this scratch was created against.
   */
  discard(surface: TileWorkingSurface): void {
    if (this.#committed || this.#discarded) return;
    this.#discarded = true;
    if (surface !== this.surface || surface.disposed) {
      this.#touchedTiles.clear();
      return;
    }
    for (const key of this.#touchedTiles) {
      surface.grid.setTileByKey(key, this.#baseGrid.getTileByKey(key) ?? null);
    }
    surface.markDirtyTiles(this.#touchedTiles);
    this.#touchedTiles.clear();
  }

  /**
   * Atomically commits the already-rendered stroke tiles onto `surface` and
   * records a `TileDiffUndoEntry` in `history` in O(touched tiles) with zero
   * dab re-rendering.
   */
  commitTo(surface: TileWorkingSurface, history: TileHistory): TileDiffUndoEntry | null {
    if (this.#committed || this.#discarded) return null;
    if (surface !== this.surface || surface.disposed) {
      this.#discarded = true;
      this.#touchedTiles.clear();
      return null;
    }
    this.#committed = true;

    const before = new Map<number, Uint8ClampedArray<ArrayBuffer> | null>();
    const after = new Map<number, Uint8ClampedArray<ArrayBuffer> | null>();
    let tileBytes = 0;

    // Seal workGrid so `after` tiles remain immutable CoW snapshots
    this.#workGrid.snapshot();

    for (const key of this.#touchedTiles) {
      const prevTile = this.#baseGrid.getTileByKey(key) ?? null;
      const nextTile = this.#workGrid.getTileByKey(key) ?? null;
      if (prevTile === nextTile) continue;
      if (prevTile && nextTile && tilesEqual(prevTile, nextTile)) {
        // Restore identical tile reference onto surface so no phantom diff remains
        surface.grid.setTileByKey(key, prevTile);
        continue;
      }
      before.set(key, prevTile);
      after.set(key, nextTile);
      if (prevTile) tileBytes += TILE_BYTES;
      if (nextTile) tileBytes += TILE_BYTES;
    }

    if (after.size === 0) {
      return null;
    }

    const prevBounds = surface.alphaBounds;
    surface.applyTileDiff(after);
    surface.grid.snapshot();

    const entry: TileDiffUndoEntry = {
      kind: 'tiles',
      before,
      after,
      prevBounds,
      nextBounds: surface.alphaBounds,
      bytes: tileBytes,
    };
    history.pushEntry(entry);
    return entry;
  }
}

function tilesEqual(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const wa = new Uint32Array(a.buffer, a.byteOffset, a.byteLength >> 2);
  const wb = new Uint32Array(b.buffer, b.byteOffset, b.byteLength >> 2);
  for (let i = 0; i < wa.length; i++) {
    if (wa[i] !== wb[i]) return false;
  }
  return true;
}

export { tileCoords, tileKeysInRect };
