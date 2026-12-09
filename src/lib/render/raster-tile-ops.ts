import { FIXED_POINT_SCALE } from '../format/constants';
import type { ToolDescriptor, ToonDocument } from '../format/types';
import type { Box, Matrix } from '../model/geom';
import { pressureOf, type ResolvedStroke } from '../model/operations';
import { admitsBucketSheet } from '../raster-brushes/memory-tier';
import { compositeDestinationOut, compositeSourceOver, parseHexColor } from '../raster-brushes/renderer';
import type { SelectionAdjustment } from '../tools/lasso';
import { renderStrokesLayer, type Canvas2DLike } from './canvas2d';
import { rasterReferenceStackKey } from './raster-handoff';
import { RasterMemoryLimitError, isRasterEraserTool, type Rect } from './raster-paint';
import { alphaBounds, cropRgba } from './raster-pixels';
import type { RasterPiece, RasterSelection } from './raster-selection';
import {
  partitionRasterPixels,
  pixelBox,
  rasterIntersection,
  renderRasterSelectionPixels,
  type RasterPixels,
} from './raster-selection-pixels';
import { TILE_BYTES, TILE_SIZE, isTileAllZero, tileKey } from './raster-tile-grid';
import type { TileDiffUndoEntry, TileHistory } from './raster-tile-history';
import type { TileWorkingSurface } from './raster-tile-surface';

function geometryStrokeBounds(sheet: Pick<Rect, 'width' | 'height'>, stroke: ResolvedStroke): Rect | null {
  if (stroke.points.length < 2) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (let i = 0; i < stroke.points.length; i += 2) {
    const x = stroke.points[i] / FIXED_POINT_SCALE;
    const y = stroke.points[i + 1] / FIXED_POINT_SCALE;
    if (x < left) left = x;
    if (y < top) top = y;
    if (x > right) right = x;
    if (y > bottom) bottom = y;
  }
  const reach = ('width' in stroke.tool ? stroke.tool.width : 0) / FIXED_POINT_SCALE + 3;
  const x = Math.min(sheet.width, Math.max(0, Math.floor(left - reach)));
  const y = Math.min(sheet.height, Math.max(0, Math.floor(top - reach)));
  const width = Math.max(0, Math.min(sheet.width, Math.ceil(right + reach)) - x);
  const height = Math.max(0, Math.min(sheet.height, Math.ceil(bottom + reach)) - y);
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y;
}

function diffSheetRgbaAgainstSurface(
  surface: TileWorkingSurface,
  nextRgba: Uint8ClampedArray,
  rect: Rect = { x: 0, y: 0, width: surface.width, height: surface.height },
): Map<number, Uint8ClampedArray<ArrayBuffer> | null> {
  const diff = new Map<number, Uint8ClampedArray<ArrayBuffer> | null>();
  const tx0 = Math.floor(rect.x / TILE_SIZE);
  const ty0 = Math.floor(rect.y / TILE_SIZE);
  const tx1 = Math.floor((rect.x + rect.width - 1) / TILE_SIZE);
  const ty1 = Math.floor((rect.y + rect.height - 1) / TILE_SIZE);

  for (let ty = ty0; ty <= ty1; ty++) {
    const oy = ty * TILE_SIZE;
    const tileH = Math.min(TILE_SIZE, surface.height - oy);
    for (let tx = tx0; tx <= tx1; tx++) {
      const ox = tx * TILE_SIZE;
      const tileW = Math.min(TILE_SIZE, surface.width - ox);
      const key = tileKey(tx, ty);
      const prevTile = surface.grid.getTileByKey(key);
      let differs = false;
      const candidate = new Uint8ClampedArray(TILE_BYTES);

      for (let row = 0; row < tileH; row++) {
        const sy = oy + row;
        if (sy < rect.y || sy >= rect.y + rect.height) {
          if (prevTile) {
            const dstOff = row * TILE_SIZE * 4;
            candidate.set(prevTile.subarray(dstOff, dstOff + tileW * 4), dstOff);
          }
          continue;
        }
        const rowStart = Math.max(ox, rect.x);
        const rowEnd = Math.min(ox + tileW, rect.x + rect.width);
        if (prevTile && rowStart > ox) {
          const dstOff = row * TILE_SIZE * 4;
          candidate.set(prevTile.subarray(dstOff, dstOff + (rowStart - ox) * 4), dstOff);
        }
        if (prevTile && rowEnd < ox + tileW) {
          const dstOff = (row * TILE_SIZE + (rowEnd - ox)) * 4;
          candidate.set(prevTile.subarray(dstOff, dstOff + (ox + tileW - rowEnd) * 4), dstOff);
        }
        const srcOff = ((sy - rect.y) * rect.width + (rowStart - rect.x)) * 4;
        const dstOff = (row * TILE_SIZE + (rowStart - ox)) * 4;
        const spanBytes = (rowEnd - rowStart) * 4;
        candidate.set(nextRgba.subarray(srcOff, srcOff + spanBytes), dstOff);
      }

      if (!prevTile) {
        differs = !isTileAllZero(candidate);
      } else {
        for (let i = 0; i < TILE_BYTES; i++) {
          if (prevTile[i] !== candidate[i]) {
            differs = true;
            break;
          }
        }
      }

      if (differs) {
        diff.set(key, isTileAllZero(candidate) ? null : candidate);
      }
    }
  }
  return diff;
}

/**
 * Applies a vector-geometry raster stroke (`pencil`, `eraser`, `feather`,
 * `contour`, `contour-eraser`) to `TileWorkingSurface` using coverage-only
 * offscreen rendering (never reading color from any display canvas) and records
 * a `TileDiffUndoEntry`.
 */
export function applyGeometryStrokeToSurface(
  surface: TileWorkingSurface,
  history: TileHistory,
  stroke: ResolvedStroke,
): TileDiffUndoEntry | null {
  const bounds = geometryStrokeBounds({ width: surface.width, height: surface.height }, stroke);
  if (!bounds) return null;
  const erase = isRasterEraserTool(stroke.tool);
  if (erase) {
    const existing = surface.alphaBounds;
    if (!existing || !rectsIntersect(bounds, existing)) return null;
  }

  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(bounds.width, bounds.height)
    : Object.assign(document.createElement('canvas'), { width: bounds.width, height: bounds.height });
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) throw new Error('Canvas is unavailable');

    const { tool } = stroke;
    let coverageTool: ToolDescriptor = tool;
    if (tool.kind === 'eraser') coverageTool = { ...tool, kind: 'pencil', color: '#000000' };
    if (tool.kind === 'contour-eraser') coverageTool = { ...tool, kind: 'contour', color: '#000000' };

    const readCoverage = (descriptor: ToolDescriptor) => {
      renderStrokesLayer(
        { strokes: [{ points: stroke.points, tool_id: 0, ...pressureOf(stroke) }] },
        [descriptor],
        ctx as unknown as Canvas2DLike,
        { scale: 1 / FIXED_POINT_SCALE, dpr: 1, panX: -bounds.x, panY: -bounds.y },
      );
      return ctx.getImageData(0, 0, bounds.width, bounds.height).data;
    };

    const coverage = readCoverage(coverageTool);
    let outline: Uint8ClampedArray | undefined;
    if (tool.kind === 'feather' && tool.fill !== tool.color) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, bounds.width, bounds.height);
      outline = readCoverage({ ...tool, kind: 'pencil' });
    }
    canvas.width = 0;
    canvas.height = 0;

    const pixels = surface.grid.readRect(bounds);
    const [r, g, b] = parseHexColor('color' in tool ? tool.color : '#000000');
    const [fr, fg, fb] = parseHexColor(tool.kind === 'feather' ? tool.fill : '#000000');
    let touchedAny = false;

    for (let row = 0; row < bounds.height; row += 1) {
      for (let col = 0; col < bounds.width; col += 1) {
        const idx = (row * bounds.width + col) * 4;
        const alpha = coverage[idx + 3];
        if (alpha === 0) continue;
        touchedAny = true;
        if (erase) {
          compositeDestinationOut(pixels, idx, alpha / 255);
        } else {
          const fill = outline ? Math.max(0, alpha - outline[idx + 3]) / alpha : 0;
          compositeSourceOver(
            pixels,
            idx,
            (r + (fr - r) * fill) / 255,
            (g + (fg - g) * fill) / 255,
            (b + (fb - b) * fill) / 255,
            alpha / 255,
          );
        }
      }
    }

    if (!touchedAny) return null;
    const diff = diffSheetRgbaAgainstSurface(surface, pixels, bounds);
    if (diff.size === 0) return null;
    return history.commitDiff(surface, diff);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export interface TileFillInput {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly changed: boolean;
}

export interface TileFillValidation {
  readonly doc: ToonDocument;
  readonly frame: number;
  readonly wholeCanvas: boolean;
  readonly referenceKey?: string;
}

export interface TileFillApplyResult {
  readonly applied: boolean;
  readonly stale: boolean;
  readonly entry: TileDiffUndoEntry | null;
}

/**
 * Applies a resolved flood-fill RGBA buffer onto `TileWorkingSurface`,
 * validating `rasterReferenceStackKey` when `wholeCanvas` is true, and
 * committing only modified 64×64 tiles into `TileHistory`.
 */
export function applyFillToSurface(
  surface: TileWorkingSurface,
  history: TileHistory,
  output: TileFillInput,
  validation?: TileFillValidation,
): TileFillApplyResult {
  if (validation?.wholeCanvas && validation.referenceKey !== undefined) {
    if (rasterReferenceStackKey(validation.doc, validation.frame, true) !== validation.referenceKey) {
      return { applied: false, stale: true, entry: null };
    }
  }
  if (!output.changed || output.width !== surface.width || output.height !== surface.height) {
    return { applied: false, stale: false, entry: null };
  }
  const diff = diffSheetRgbaAgainstSurface(surface, output.pixels);
  if (diff.size === 0) {
    return { applied: false, stale: false, entry: null };
  }
  const entry = history.commitDiff(surface, diff);
  return { applied: true, stale: false, entry };
}

function withPiecePreview(piece: RasterPixels): RasterPiece {
  const { width, height } = piece.box;
  if (typeof document !== 'undefined') {
    const image = Object.assign(document.createElement('canvas'), { width, height });
    const ctx = image.getContext('2d');
    if (ctx && typeof ImageData !== 'undefined') {
      ctx.putImageData(new ImageData(piece.pixels, width, height), 0, 0);
    }
    return { ...piece, image };
  }
  return {
    ...piece,
    image: { width, height } as unknown as HTMLCanvasElement,
  };
}

function cropSurfacePiece(piece: RasterPixels): RasterPixels | null {
  const { x, y, width, height } = piece.box;
  const crop = alphaBounds({ data: piece.pixels, width, height });
  return crop
    ? {
        box: { ...crop, x: x + crop.x, y: y + crop.y },
        pixels: cropRgba(piece.pixels, width, height, crop),
      }
    : null;
}

/**
 * Lifts pixels for a selection/transform session directly from the live
 * `TileWorkingSurface` without decoding any WebP asset.
 */
export function prepareRasterSelectionFromSurface(
  surface: TileWorkingSurface,
  box: Box,
  loop?: readonly number[],
  paste?: RasterPiece,
  adjustments?: readonly SelectionAdjustment[],
  deviceMemory?: number,
): RasterSelection {
  const original = surface.alphaBounds;
  if (!original) {
    return { base: null, lifted: paste ?? null, source: surface.mountedCel };
  }
  const area = loop ? rasterIntersection(original, pixelBox(box)) : null;
  if (loop && !area) {
    return { base: null, lifted: null, source: surface.mountedCel };
  }
  const admitted = admitsBucketSheet(original.width, original.height, deviceMemory);
  if (!admitted.ok) {
    throw new RasterMemoryLimitError('bucket-sheet', admitted.bytes, admitted.limitBytes);
  }
  const piece: RasterPixels = {
    box: original,
    pixels: surface.grid.readRect(original),
  };
  if (paste) {
    return { base: withPiecePreview(piece), lifted: paste, source: surface.mountedCel };
  }
  if (!loop) {
    return { base: null, lifted: withPiecePreview(piece), source: surface.mountedCel };
  }
  const part = area && partitionRasterPixels(piece, area, loop, adjustments);
  const lifted = part && cropSurfacePiece(part);
  return {
    base: lifted ? withPiecePreview(piece) : null,
    lifted: lifted && withPiecePreview(lifted),
    source: surface.mountedCel,
  };
}

/**
 * Composites a transformed/removed pixel selection in pure RGBA and commits
 * only modified 64×64 tiles onto `TileWorkingSurface` + `TileHistory`.
 */
export function applySelectionTransformToSurface(
  surface: TileWorkingSurface,
  history: TileHistory,
  selection: RasterSelection,
  matrix: Matrix | null,
  remove = false,
  deviceMemory?: number,
): TileDiffUndoEntry | null {
  if (!selection.lifted) return null;
  const admitted = admitsBucketSheet(surface.width, surface.height, deviceMemory);
  if (!admitted.ok) {
    throw new RasterMemoryLimitError('bucket-sheet', admitted.bytes, admitted.limitBytes);
  }
  const box = { x: 0, y: 0, width: surface.width, height: surface.height };
  const pixels = renderRasterSelectionPixels(selection, remove ? null : matrix, box);
  const diff = diffSheetRgbaAgainstSurface(surface, pixels, box);
  if (diff.size === 0) return null;
  return history.commitDiff(surface, diff);
}
