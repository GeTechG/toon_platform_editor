import { readRasterAsset } from '../draft/raster-store';
import { BACKGROUND_COLOR, FIXED_POINT_SCALE } from '../format/constants';
import { hashRasterBytes } from '../format/project';
import { rasterSheetSize } from '../format/studio-document';
import type { RasterCel, ToolDescriptor, ToonDocument } from '../format/types';
import { resolveCell } from '../model/cells';
import { pressureOf, sameRasterCel, type ResolvedStroke } from '../model/operations';
import { renderLayersStacked, renderStrokesLayer, STUDIO_PATHS, type Canvas2DLike } from './canvas2d';
import { encodeRasterPixels } from './raster-encode';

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

export function alphaBounds(data: { readonly data: Uint8ClampedArray; readonly width: number; readonly height: number }): Rect | undefined {
  const { width, height } = data;
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data.data[(y * width + x) * 4 + 3] === 0) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = y;
    }
  }
  if (right < 0) return undefined;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

export type RasterPaint = { changed: false } | { changed: true; cel?: RasterCel; blob?: Blob };

export function cropRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  rect: Rect,
): Uint8ClampedArray {
  if (rect.x === 0 && rect.y === 0 && rect.width === width && rect.height === height) {
    return data;
  }
  const out = new Uint8ClampedArray(rect.width * rect.height * 4);
  for (let row = 0; row < rect.height; row++) {
    const start = ((rect.y + row) * width + rect.x) * 4;
    out.set(data.subarray(start, start + rect.width * 4), row * rect.width * 4);
  }
  return out;
}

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
  readonly createSurface?: (width: number, height: number) => RasterFillSurface;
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

    // 1. Decode active target cel at exact 1:1 native pixels (no cache downscale).
    clear();
    if (activeCell.raster) {
      const bitmap = await decodeCel(activeCell.raster);
      try {
        ctx.drawImage(
          bitmap as unknown as CanvasImageSource,
          activeCell.raster.x,
          activeCell.raster.y,
          activeCell.raster.width,
          activeCell.raster.height,
        );
      } finally {
        bitmap.close();
      }
    }
    const target = new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data);

    if (!wholeCanvas) {
      return { width, height, target, source: target, targetCel: activeCell.raster };
    }

    // 2. Render visible reference stack at native 1:1 resolution, one cel at a time.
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
    return { width, height, target, source, targetCel: activeCell.raster };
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
  const crop = alphaBounds({ data: pixels, width, height });
  if (!crop) return { changed: previous !== undefined };
  const cropped = cropRgba(pixels, width, height, crop);
  const imageData = typeof ImageData !== 'undefined'
    ? new ImageData(new Uint8ClampedArray(cropped), crop.width, crop.height)
    : ({ data: cropped, width: crop.width, height: crop.height } as ImageData);
  const bytes = await encodeRasterPixels(imageData);
  const hash = await hashRasterBytes(bytes.buffer);
  const cel = { hash, x: crop.x, y: crop.y, width: crop.width, height: crop.height };
  if (sameRasterCel(cel, previous)) return { changed: false };
  return { changed: true, cel, blob: new Blob([bytes], { type: 'image/webp' }) };
}

export async function paintRasterStroke(
  doc: Pick<ToonDocument, 'width' | 'height'>,
  previous: RasterCel | undefined,
  stroke: ResolvedStroke,
): Promise<RasterPaint> {
  const area = rasterStrokeArea(rasterSheetSize(doc), previous, stroke);
  if (!area) return { changed: false };

  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(area.width, area.height)
    : Object.assign(document.createElement('canvas'), { width: area.width, height: area.height });
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
      CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) throw new Error('Canvas is unavailable');
    if (previous) {
      const blob = await readRasterAsset(previous.hash);
      if (!blob) throw new Error('Raster drawing is unavailable');
      const image = await createImageBitmap(blob);
      try {
        ctx.drawImage(image, previous.x - area.x, previous.y - area.y);
      } finally {
        image.close();
      }
    }
    renderStrokesLayer({ strokes: [{ points: stroke.points, tool_id: 0, ...pressureOf(stroke) }] },
      [stroke.tool], ctx as unknown as Canvas2DLike,
      { scale: 1 / FIXED_POINT_SCALE, dpr: 1, panX: -area.x, panY: -area.y });
    const pixels = ctx.getImageData(0, 0, area.width, area.height);
    const crop = alphaBounds(pixels);
    if (!crop) return { changed: previous !== undefined };
    const cropped = crop.width === area.width && crop.height === area.height ? pixels
      : ctx.getImageData(crop.x, crop.y, crop.width, crop.height);
    canvas.width = 0;
    canvas.height = 0;
    const bytes = await encodeRasterPixels(cropped);
    const hash = await hashRasterBytes(bytes.buffer);
    const cel = { hash, x: area.x + crop.x, y: area.y + crop.y, width: crop.width, height: crop.height };
    if (sameRasterCel(cel, previous)) return { changed: false };
    return { changed: true, cel, blob: new Blob([bytes], { type: 'image/webp' }) };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
