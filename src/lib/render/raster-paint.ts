import { readRasterAsset } from '../draft/raster-store';
import { BACKGROUND_COLOR, FIXED_POINT_SCALE } from '../format/constants';
import { hashRasterBytes } from '../format/project';
import { rasterSheetSize } from '../format/studio-document';
import type { RasterCel, ToolDescriptor, ToonDocument } from '../format/types';
import { resolveCell } from '../model/cells';
import { pressureOf, sameRasterCel, type ResolvedStroke } from '../model/operations';
import { blurDabSampleBounds, hasBlurColorDabs } from '../raster-brushes/blur';
import { admitsBucketSheet, admitsWorkRect } from '../raster-brushes/memory-tier';
import type { PinnedRasterStroke } from '../raster-brushes/pinning';
import { compositeDestinationOut, compositeSourceOver, dabStreamBounds, parseHexColor, smudgeDabBounds, type DabTipPixels } from '../raster-brushes/renderer';
import type { DabPaintOp, RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { renderLayersStacked, renderStrokesLayer, STUDIO_PATHS, type Canvas2DLike } from './canvas2d';
import { encodeRasterPixels, encodeRasterDabOffThread } from './raster-encode';
import { alphaBounds, cropRgba, readRasterPixelArea } from './raster-pixels';

export { alphaBounds, cropRgba } from './raster-pixels';

export class RasterMemoryLimitError extends Error {
  constructor(
    readonly kind: 'work-rect' | 'bucket-sheet',
    readonly bytes: number,
    readonly limitBytes: number,
  ) {
    super(`Raster ${kind} (${bytes} bytes) exceeds device memory limit (${limitBytes} bytes)`);
    this.name = 'RasterMemoryLimitError';
  }
}

export interface DabStrokeCommitPayload {
  readonly smudge?: boolean;
  readonly preset: RasterBrushPresetBodyV1;
  readonly color: string;
  readonly dabs: Float32Array;
  readonly count: number;
  readonly opacity?: number;
  readonly tipPixels?: DabTipPixels;
  readonly texturePixels?: DabTipPixels;
  readonly maskingTipPixels?: DabTipPixels;
  readonly maskingDabs?: Float32Array;
  readonly maskingCount?: number;
  readonly strokeSeed?: number;
  readonly pinned?: PinnedRasterStroke;
  readonly livePreview?: { readonly id: number; readonly rebuildVersion: number };
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isRasterEraserTool(tool: ToolDescriptor): boolean {
  return tool.kind === 'eraser' || tool.kind === 'contour-eraser';
}

export function isRasterStrokeTool(tool: ToolDescriptor): boolean {
  return tool.kind === 'pencil'
    || tool.kind === 'eraser'
    || tool.kind === 'feather'
    || tool.kind === 'stamp'
    || tool.kind === 'contour'
    || tool.kind === 'contour-eraser';
}

function strokeBounds(sheet: Pick<Rect, 'width' | 'height'>, stroke: ResolvedStroke): Rect {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (let i = 0; i < stroke.points.length; i += 2) {
    const x = stroke.points[i] / FIXED_POINT_SCALE;
    const y = stroke.points[i + 1] / FIXED_POINT_SCALE;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  const reach = ('width' in stroke.tool ? stroke.tool.width : 0) / FIXED_POINT_SCALE + 3;
  const x = Math.min(sheet.width, Math.max(0, Math.floor(left - reach)));
  const y = Math.min(sheet.height, Math.max(0, Math.floor(top - reach)));
  return {
    x, y,
    width: Math.max(0, Math.min(sheet.width, Math.ceil(right + reach)) - x),
    height: Math.max(0, Math.min(sheet.height, Math.ceil(bottom + reach)) - y),
  };
}

export function rasterStrokeArea(
  sheet: Pick<Rect, 'width' | 'height'>,
  previous: RasterCel | undefined,
  stroke: ResolvedStroke,
): Rect | null {
  const area = strokeBounds(sheet, stroke);
  if (!area.width || !area.height) return null;
  if (isRasterEraserTool(stroke.tool)) {
    if (!previous || previous.x + previous.width <= area.x || previous.y + previous.height <= area.y ||
        area.x + area.width <= previous.x || area.y + area.height <= previous.y) return null;
    return { x: previous.x, y: previous.y, width: previous.width, height: previous.height };
  }
  if (previous) {
    const right = Math.max(area.x + area.width, previous.x + previous.width);
    const bottom = Math.max(area.y + area.height, previous.y + previous.height);
    const x = Math.min(area.x, previous.x);
    const y = Math.min(area.y, previous.y);
    return { x, y, width: right - x, height: bottom - y };
  }
  return area;
}

export type RasterPaint = { changed: false } | { changed: true; cel?: RasterCel; blob?: Blob };

export interface RasterFillBuffers {
  readonly width: number;
  readonly height: number;
  readonly target: Uint8ClampedArray;
  readonly source: Uint8ClampedArray;
  readonly targetCel: RasterCel | undefined;
}

export interface NativeRasterBitmap {
  readonly width: number;
  readonly height: number;
  close(): void;
}

interface RasterFillSurface {
  width: number;
  height: number;
  getContext(type: '2d', options?: { willReadFrequently?: boolean }): (Canvas2DLike & {
    getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray };
  }) | null;
}

export interface ReadRasterFillDeps {
  readonly decodeCel?: (cel: RasterCel) => Promise<NativeRasterBitmap>;
  readonly readTargetAsset?: typeof readRasterAsset;
  readonly createSurface?: (width: number, height: number) => RasterFillSurface;
  readonly deviceMemory?: number;
}

async function decodeNativeRasterCel(cel: RasterCel): Promise<ImageBitmap> {
  const blob = await readRasterAsset(cel.hash);
  if (!blob) throw new Error('Raster drawing is unavailable');
  return createImageBitmap(blob);
}

function defaultFillSurface(width: number, height: number): RasterFillSurface {
  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height });
  return canvas as unknown as RasterFillSurface;
}

/**
 * Decodes the editable target raster cel and reference stack at native 1:1
 * sheet resolution, bypassing the display `rasterImages` cache budget so
 * multi-layer high-res documents never downscale or blur untouched pixels.
 * Each decoded ImageBitmap is closed immediately after drawing to keep memory
 * bounded to one cel at a time.
 */
export async function readRasterFillBuffers(
  doc: ToonDocument,
  layerIndex: number,
  frame: number,
  wholeCanvas: boolean,
  deps: ReadRasterFillDeps = {},
): Promise<RasterFillBuffers | null> {
  const row = doc.layers[layerIndex];
  const activeCell = row && resolveCell(row, frame);
  if (!row || row.kind !== 'raster' || !activeCell) return null;

  const { width, height } = rasterSheetSize(doc);
  const bucketAdmitted = admitsBucketSheet(width, height, deps.deviceMemory);
  if (!bucketAdmitted.ok) {
    throw new RasterMemoryLimitError('bucket-sheet', bucketAdmitted.bytes, bucketAdmitted.limitBytes);
  }
  const targetCel = activeCell.raster;
  const readTargetAsset = deps.readTargetAsset ?? readRasterAsset;
  const blob = targetCel && await readTargetAsset(targetCel.hash);
  if (targetCel && !blob) throw new Error('Raster drawing is unavailable');
  const target = await readRasterPixelArea({ x: 0, y: 0, width, height },
    targetCel && blob ? { rect: targetCel, blob } : undefined);
  if (!wholeCanvas) return { width, height, target, source: target, targetCel };

  const decodeCel = deps.decodeCel ?? decodeNativeRasterCel;
  const createSurface = deps.createSurface ?? defaultFillSurface;

  const main = createSurface(width, height);
  const surfaces: RasterFillSurface[] = [main];
  const alloc = (): RasterFillSurface => {
    const surface = createSurface(width, height);
    surfaces.push(surface);
    return surface;
  };
  let scratch: RasterFillSurface | undefined;
  let mask: RasterFillSurface | undefined;
  const apart = () => {
    const s = (scratch ??= alloc());
    const sctx = s.getContext('2d', { willReadFrequently: true });
    if (!sctx) throw new Error('Canvas is unavailable');
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.clearRect(0, 0, width, height);
    return { ctx: sctx, image: s as unknown as CanvasImageSource };
  };
  const makeMask = () => {
    const m = (mask ??= alloc());
    const mctx = m.getContext('2d', { willReadFrequently: true });
    if (!mctx) throw new Error('Canvas is unavailable');
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    mctx.clearRect(0, 0, width, height);
    return { ctx: mctx, image: m as unknown as CanvasImageSource };
  };

  try {
    const ctx = main.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas is unavailable');

    const clear = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
    };
    const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1 };

    // Decode visible reference layers one at a time at native resolution.
    // Canvas is used for sampling the stack, never as the editable target.
    const shown = doc.layers.filter((layer) => !layer.hidden);
    const drawStack = async (onPaper: boolean): Promise<void> => {
      clear();
      if (onPaper) {
        ctx.fillStyle = BACKGROUND_COLOR;
        ctx.fillRect(0, 0, width, height);
      }
      let isolateErasers = onPaper;
      for (const layer of shown) {
        if (layer.opacity === 0) continue;
        const cell = resolveCell(layer, frame);
        if (cell.raster) {
          const bitmap = await decodeCel(cell.raster);
          try {
            renderLayersStacked(
              [cell],
              doc.tools,
              ctx,
              { ...viewport, raster: () => bitmap as unknown as CanvasImageSource },
              apart,
              STUDIO_PATHS,
              [layer],
              isolateErasers,
              makeMask,
            );
          } finally {
            bitmap.close();
          }
        } else {
          renderLayersStacked(
            [cell],
            doc.tools,
            ctx,
            viewport,
            apart,
            STUDIO_PATHS,
            [layer],
            isolateErasers,
            makeMask,
          );
        }
        isolateErasers = true;
      }
    };

    await drawStack(false);
    const source = new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data);
    if (shown.some((layer) => layer.blend)) {
      await drawStack(true);
      const blended = ctx.getImageData(0, 0, width, height).data;
      for (let i = 0; i < source.length; i += 4) {
        if (source[i + 3] > 0) {
          source[i] = blended[i];
          source[i + 1] = blended[i + 1];
          source[i + 2] = blended[i + 2];
        }
      }
    }
    return { width, height, target, source, targetCel };
  } finally {
    for (const surface of surfaces) {
      surface.width = 0;
      surface.height = 0;
    }
  }
}

export async function paintRasterPixels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  previous: RasterCel | undefined,
): Promise<RasterPaint> {
  // The write queue still presents the fill result while the stored cel decodes.
  return encodeRasterArea(pixels, { x: 0, y: 0, width, height }, previous, true);
}

async function encodeRasterArea(
  pixels: Uint8ClampedArray, { x, y, width, height }: Rect, previous: RasterCel | undefined,
  preserveInput = false,
): Promise<RasterPaint> {
  const crop = alphaBounds({ data: pixels, width, height });
  if (!crop) return { changed: previous !== undefined };
  const cropped = cropRgba(pixels, width, height, crop);
  const data = (!preserveInput || cropped !== pixels) && cropped.buffer instanceof ArrayBuffer
    ? new Uint8ClampedArray(cropped.buffer, cropped.byteOffset, cropped.length)
    : new Uint8ClampedArray(cropped);
  const imageData = typeof ImageData !== 'undefined'
    ? new ImageData(data, crop.width, crop.height)
    : ({ data, width: crop.width, height: crop.height } as ImageData);
  const bytes = await encodeRasterPixels(imageData);
  return storedRasterCel({ ...crop, x: x + crop.x, y: y + crop.y }, bytes, previous);
}

async function storedRasterCel(bounds: Rect, bytes: Uint8Array<ArrayBuffer>, previous: RasterCel | undefined): Promise<RasterPaint> {
  const hash = await hashRasterBytes(bytes.buffer);
  const cel = { ...bounds, hash };
  if (sameRasterCel(cel, previous)) return { changed: false };
  return { changed: true, cel, blob: new Blob([bytes], { type: 'image/webp' }) };
}

export function rasterDabArea(
  sheet: Pick<Rect, 'width' | 'height'>,
  previous: RasterCel | undefined,
  dabs: Float32Array,
  count: number,
  op: DabPaintOp,
  tip?: RasterBrushPresetBodyV1['tip'],
  blurDepositsColor = false,
  smudgePreset?: RasterBrushPresetBodyV1,
): Rect | null {
  const area = smudgePreset
    ? smudgeDabBounds(dabs, 0, count, sheet, smudgePreset)
    : op === 'blur' ? blurDabSampleBounds(sheet, dabs, count) : dabStreamBounds(dabs, count, sheet, tip);
  if (!area) return null;
  if (smudgePreset || op === 'erase' || (op === 'blur' && !blurDepositsColor)) {
    if (!previous || previous.x + previous.width <= area.x || previous.y + previous.height <= area.y ||
        area.x + area.width <= previous.x || area.y + area.height <= previous.y) return null;
    if (!smudgePreset && op === 'erase') return { x: previous.x, y: previous.y, width: previous.width, height: previous.height };
  }
  if (previous) {
    const right = Math.max(area.x + area.width, previous.x + previous.width);
    const bottom = Math.max(area.y + area.height, previous.y + previous.height);
    const x = Math.min(area.x, previous.x);
    const y = Math.min(area.y, previous.y);
    return { x, y, width: right - x, height: bottom - y };
  }
  return area;
}

export async function paintRasterDabs(
  doc: Pick<ToonDocument, 'width' | 'height'>,
  previous: RasterCel | undefined,
  payload: DabStrokeCommitPayload,
  deviceMemory?: number,
  readAsset: (hash: string) => Promise<Blob | undefined> = readRasterAsset,
): Promise<RasterPaint> {
  const { op } = payload.preset.paint;
  const sheet = rasterSheetSize(doc);
  const depositsColor = op === 'blur' && hasBlurColorDabs(sheet, payload.dabs, payload.count,
    payload.preset.paint.blurColor ?? 0, Boolean(payload.preset.dynamics?.blurColor));
  const area = rasterDabArea(
    sheet, previous, payload.dabs, payload.count, op, payload.preset.tip, depositsColor, payload.smudge ? payload.preset : undefined,
  );
  if (!area) return { changed: false };

  const admitted = admitsWorkRect(area.width, area.height, deviceMemory);
  if (!admitted.ok) {
    throw new RasterMemoryLimitError('work-rect', admitted.bytes, admitted.limitBytes);
  }

  let source;
  if (previous) {
    const blob = await readAsset(previous.hash);
    if (!blob) throw new Error('Raster drawing is unavailable');
    source = { rect: previous, blob };
  }
  const { pinned: _pin, livePreview: _preview, ...stroke } = payload;
  const result = await encodeRasterDabOffThread({ area, source, stroke });
  if (result.kind !== 'cel') return { changed: result.kind === 'empty' && previous !== undefined };
  return storedRasterCel(result.bounds, result.bytes, previous);
}

export async function paintRasterStroke(
  doc: Pick<ToonDocument, 'width' | 'height'>,
  previous: RasterCel | undefined,
  stroke: ResolvedStroke,
  deviceMemory?: number,
  readAsset: (hash: string) => Promise<Blob | undefined> = readRasterAsset,
): Promise<RasterPaint> {
  const sheet = rasterSheetSize(doc);
  const area = rasterStrokeArea(sheet, previous, stroke);
  if (!area) return { changed: false };

  const admitted = admitsWorkRect(area.width, area.height, deviceMemory);
  if (!admitted.ok) {
    throw new RasterMemoryLimitError('work-rect', admitted.bytes, admitted.limitBytes);
  }

  const bounds = strokeBounds(sheet, stroke);
  const x = Math.max(bounds.x, area.x);
  const y = Math.max(bounds.y, area.y);
  const width = Math.min(bounds.x + bounds.width, area.x + area.width) - x;
  const height = Math.min(bounds.y + bounds.height, area.y + area.height) - y;
  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height });
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
      CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) throw new Error('Canvas is unavailable');
    const { tool } = stroke;
    let coverageTool: ToolDescriptor = tool;
    if (tool.kind === 'eraser') coverageTool = { ...tool, kind: 'pencil', color: '#000000' };
    if (tool.kind === 'contour-eraser') coverageTool = { ...tool, kind: 'contour', color: '#000000' };
    const readCoverage = (descriptor: ToolDescriptor) => {
      renderStrokesLayer({ strokes: [{ points: stroke.points, tool_id: 0, ...pressureOf(stroke) }] },
        [descriptor], ctx as unknown as Canvas2DLike,
        { scale: 1 / FIXED_POINT_SCALE, dpr: 1, panX: -x, panY: -y });
      return ctx.getImageData(0, 0, width, height).data;
    };
    const coverage = readCoverage(coverageTool);
    let outline: Uint8ClampedArray | undefined;
    if (tool.kind === 'feather' && tool.fill !== tool.color) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      outline = readCoverage({ ...tool, kind: 'pencil' });
    }
    canvas.width = 0;

    const blob = previous && await readAsset(previous.hash);
    if (previous && !blob) throw new Error('Raster drawing is unavailable');
    const pixels = await readRasterPixelArea(area, previous && blob ? { rect: previous, blob } : undefined);
    const erase = isRasterEraserTool(tool);
    const [r, g, b] = parseHexColor('color' in tool ? tool.color : '#000000');
    const [fr, fg, fb] = parseHexColor(tool.kind === 'feather' ? tool.fill : '#000000');
    // Canvas contributes coverage only. Colors come from the tool and old
    // pixels from the decoded WebP, so browser RGB perturbations stay out.
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const sample = (row * width + col) * 4 + 3;
        const alpha = coverage[sample];
        if (alpha === 0) continue;
        const dst = ((y - area.y + row) * area.width + x - area.x + col) * 4;
        if (erase) {
          compositeDestinationOut(pixels, dst, alpha / 255);
        } else {
          const fill = outline ? Math.max(0, alpha - outline[sample]) / alpha : 0;
          compositeSourceOver(pixels, dst,
            (r + (fr - r) * fill) / 255, (g + (fg - g) * fill) / 255, (b + (fb - b) * fill) / 255, alpha / 255);
        }
      }
    }
    return encodeRasterArea(pixels, area, previous);
  } finally {
    canvas.width = 0;
  }
}
