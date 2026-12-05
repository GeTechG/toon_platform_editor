import { readRasterAsset } from '../draft/raster-store';
import { FIXED_POINT_SCALE } from '../format/constants';
import type { RasterCel } from '../format/types';
import type { Box, Matrix } from '../model/geom';
import { admitsBucketSheet } from '../raster-brushes/memory-tier';
import type { SelectionAdjustment } from '../tools/lasso';
import type { Canvas2DLike } from './canvas2d';
import { RasterMemoryLimitError } from './raster-paint';
import { alphaBounds, cropRgba, readRasterPixelArea } from './raster-pixels';
import {
  partitionRasterPixels,
  pixelBox,
  rasterIntersection,
  rasterPlacedBounds,
  renderRasterSelectionPixels,
  type RasterPixels,
} from './raster-selection-pixels';

export interface RasterPiece extends RasterPixels {
  /** Display-only copy; authoritative edits use pixels. */
  image: HTMLCanvasElement;
}

export interface RasterSelection {
  base: RasterPiece | null;
  lifted: RasterPiece | null;
  source?: RasterCel;
}

function withPreview(piece: RasterPixels): RasterPiece {
  const { width, height } = piece.box;
  const image = Object.assign(document.createElement('canvas'), { width, height });
  const ctx = image.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable');
  ctx.putImageData(new ImageData(piece.pixels, width, height), 0, 0);
  return { ...piece, image };
}

function cropPiece(piece: RasterPixels): RasterPixels | null {
  const { x, y, width, height } = piece.box;
  const crop = alphaBounds({ data: piece.pixels, width, height });
  return crop ? {
    box: { ...crop, x: x + crop.x, y: y + crop.y },
    pixels: cropRgba(piece.pixels, width, height, crop),
  } : null;
}

/** Lift a region from the stored WebP. Canvas images are created only for display. */
export async function prepareRasterSelection(
  source: RasterCel | undefined,
  box: Box,
  loop?: readonly number[],
  paste?: RasterPiece,
  adjustments?: readonly SelectionAdjustment[],
): Promise<RasterSelection> {
  if (!source) return { base: null, lifted: paste ?? null };
  const { x, y, width, height, hash } = source;
  const original = { x, y, width, height };
  const area = loop ? rasterIntersection(original, pixelBox(box)) : null;
  if (loop && !area) return { base: null, lifted: null, source };
  admitSelectionSurface(original);
  const blob = await readRasterAsset(hash);
  if (!blob) throw new Error('Raster drawing is unavailable');
  const piece = { box: original, pixels: await readRasterPixelArea(original, { rect: original, blob }) };
  if (paste) return { base: withPreview(piece), lifted: paste, source };
  if (!loop) return { base: null, lifted: withPreview(piece), source };
  const part = area && partitionRasterPixels(piece, area, loop, adjustments);
  const lifted = part && cropPiece(part);
  return {
    base: lifted ? withPreview(piece) : null,
    lifted: lifted && withPreview(lifted),
    source,
  };
}

type RasterDrawContext = Pick<Canvas2DLike, 'drawImage' | 'setTransform'>;

/** Draw the floating preview in native sheet pixels mapped to the destination surface. */
export function drawRasterSelection(
  ctx: RasterDrawContext,
  { base, lifted }: RasterSelection,
  matrix: Matrix,
  scale: number,
  dx: number,
  dy: number,
): void {
  ctx.setTransform(scale, 0, 0, scale, dx, dy);
  if (base) ctx.drawImage(base.image, base.box.x, base.box.y);
  if (!lifted) return;
  const [a, b, c, d, x, y] = matrix;
  ctx.setTransform(a * scale, b * scale, c * scale, d * scale,
    dx + x * scale / FIXED_POINT_SCALE, dy + y * scale / FIXED_POINT_SCALE);
  ctx.drawImage(lifted.image, lifted.box.x, lifted.box.y);
}

function admitSelectionSurface({ width, height }: Pick<Box, 'width' | 'height'>): void {
  const admission = admitsBucketSheet(width, height);
  if (!admission.ok) throw new RasterMemoryLimitError('bucket-sheet', admission.bytes, admission.limitBytes);
}

export function bakeRasterSelection(
  selection: RasterSelection,
  matrix: Matrix | null,
  sheet: Pick<Box, 'width' | 'height'>,
): RasterPixels {
  admitSelectionSurface(sheet);
  const box = { x: 0, y: 0, ...sheet };
  return { box, pixels: renderRasterSelectionPixels(selection, matrix, box) };
}

/** Build the handoff canvas from the exact commit pixels. */
export function renderRasterSelection(
  selection: RasterSelection, matrix: Matrix | null, sheet: Pick<Box, 'width' | 'height'>,
): RasterPiece {
  return withPreview(bakeRasterSelection(selection, matrix, sheet));
}

export function copyRasterSelection(
  selection: RasterSelection,
  matrix: Matrix,
  sheet: Pick<Box, 'width' | 'height'>,
): RasterPiece | null {
  if (!selection.lifted) return null;
  const box = rasterIntersection(rasterPlacedBounds(selection.lifted.box, matrix), { x: 0, y: 0, ...sheet });
  if (!box) return null;
  admitSelectionSurface(box);
  const piece = cropPiece({
    box, pixels: renderRasterSelectionPixels({ base: null, lifted: selection.lifted }, matrix, box),
  });
  return piece && withPreview(piece);
}
