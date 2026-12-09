import type { Rect } from '../render/raster-paint';
import { readBlurPixels } from './blur-readback';
import { DAB_BLUR_COLOR_FACTOR, DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from './interpolator';
import type { Canvas2DDabRenderOptions, DabCanvasTarget } from './renderer';
import { MAX_RASTER_BRUSH_SIZE_LOGICAL } from './schema';

const MAX_BLUR_KERNEL_RADIUS = 32;
const BLUR_WORK_PX = 1024 * 1024;
const BLUR_WORK_ALIGNMENT = 64;
const BLUR_PREREAD_MAX_DABS = 64;
const BLUR_READ_AHEAD_PX = 2 * BLUR_WORK_ALIGNMENT;

type BlurPixels = Uint8ClampedArray | Float32Array;
type DirtyRows = Map<number, { left: number; right: number }[]>;

interface BlurArea {
  readonly rect: Rect;
  readonly data: BlurPixels;
}

interface PremultipliedBlurArea extends BlurArea {
  readonly data: Float32Array;
}

export interface BlurSurface {
  readonly width: number;
  readonly height: number;
  read(rect: Rect): Uint8ClampedArray | undefined;
  write(rect: Rect, data: Uint8ClampedArray, dirtyRows: DirtyRows): void;
}

export interface BlurStrokeBuffer {
  area?: PremultipliedBlurArea;
  /** Window touched by the rolling filter. Extra pixels read ahead cannot cause eviction. */
  window?: Rect;
  dirty?: Rect;
  dirtyRows?: DirtyRows;
  sample?: Float32Array;
  columns?: Float64Array;
}

const liveBlurBuffers = new WeakMap<object, { work: BlurStrokeBuffer; nextIndex: number }>();

export function releaseLiveBlurBuffer(ctx: object): void {
  liveBlurBuffers.delete(ctx);
  if (blurPatchContext) {
    blurPatchContext.canvas.width = 0;
    blurPatchContext.canvas.height = 0;
    blurPatchContext = null;
  }
}

interface BlurDabBounds {
  readonly kernelRadius: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface RoundBlurDab extends BlurDabBounds {
  readonly x: number;
  readonly y: number;
  readonly brushRadius: number;
  readonly hardness: number;
  readonly strength: number;
  readonly colorAmount: number;
}

export interface MaskedBlurDab extends BlurDabBounds {
  readonly mask: Rect;
  coverage(): Float32Array;
}

type BlurDab = RoundBlurDab | MaskedBlurDab;

type BlurTransform = Pick<Canvas2DDabRenderOptions, 'offsetX' | 'offsetY' | 'scale'>;

export interface BlurColorDeposit {
  readonly rgb: readonly [number, number, number];
  readonly amount: number;
  readonly dynamic: boolean;
}

function nearestPixelDistance(center: number, radius: number, extent: number): number {
  const pixel = Math.max(0, Math.min(extent - 1, Math.floor(center)));
  if (radius >= 1) return pixel + 0.5 - center;
  const start = Math.max(pixel, center - radius);
  const end = Math.min(pixel + 1, center + radius);
  return start < end ? (start + end) * 0.5 - center : Infinity;
}

export function blurKernelRadius(size: number, scale: number): number {
  const radius = Math.min(MAX_BLUR_KERNEL_RADIUS, Math.max(1, Math.floor(size / 8)));
  return Math.max(1, Math.round(radius * scale));
}

export function* blurDabs(
  width: number, height: number, dabs: Float32Array, from: number, to: number,
  transform: BlurTransform,
  deposit?: BlurColorDeposit,
): Generator<RoundBlurDab> {
  const { scale = 1, offsetX = 0, offsetY = 0 } = transform;
  for (let i = from; i < to; i++) {
    const o = i * DAB_STRIDE;
    const strength = dabs[o + DAB_OPACITY] * dabs[o + DAB_FLOW];
    const size = Math.min(dabs[o + DAB_SIZE], MAX_RASTER_BRUSH_SIZE_LOGICAL);
    const diameter = size * scale;
    if (!(strength > 0 && diameter > 0)) continue;
    const x = (dabs[o + DAB_X] + offsetX) * scale;
    const y = (dabs[o + DAB_Y] + offsetY) * scale;
    const brushRadius = diameter / 2;
    const dx = nearestPixelDistance(x, brushRadius, width);
    const dy = nearestPixelDistance(y, brushRadius, height);
    if (dx * dx + dy * dy >= brushRadius * brushRadius) continue;
    const kernelRadius = blurKernelRadius(size, scale);
    const extent = brushRadius + kernelRadius;
    const left = Math.max(0, Math.floor(x - extent));
    const top = Math.max(0, Math.floor(y - extent));
    const right = Math.min(width, Math.ceil(x + extent));
    const bottom = Math.min(height, Math.ceil(y + extent));
    if (left >= right || top >= bottom) continue;
    const colorFactor = deposit?.dynamic ? Math.max(0, Math.min(1, dabs[o + DAB_BLUR_COLOR_FACTOR])) : 1;
    const colorAmount = (deposit?.amount ?? 0) * colorFactor;
    yield { x, y, brushRadius, kernelRadius, hardness: dabs[o + DAB_HARDNESS], strength, colorAmount, left, top, right, bottom };
  }
}

export function blurDabSampleBounds(
  { width, height }: Pick<Rect, 'width' | 'height'>, dabs: Float32Array, count: number,
): Rect | null {
  let left = width, top = height, right = 0, bottom = 0;
  for (const dab of blurDabs(width, height, dabs, 0, count, {})) {
    left = Math.min(left, dab.left);
    top = Math.min(top, dab.top);
    right = Math.max(right, dab.right);
    bottom = Math.max(bottom, dab.bottom);
  }
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

export function hasBlurColorDabs(
  { width, height }: Pick<Rect, 'width' | 'height'>, dabs: Float32Array, count: number,
  amount: number, dynamic: boolean,
): boolean {
  if (!(amount > 0)) return false;
  for (const dab of blurDabs(width, height, dabs, 0, count, {}, { rgb: [0, 0, 0], amount, dynamic })) {
    if (dab.colorAmount > 0) return true;
  }
  return false;
}

function copyBlurArea(source: BlurArea, target: BlurArea, rect: Rect): void {
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    const from = ((y - source.rect.y) * source.rect.width + rect.x - source.rect.x) * 4;
    const to = ((y - target.rect.y) * target.rect.width + rect.x - target.rect.x) * 4;
    target.data.set(source.data.subarray(from, from + rect.width * 4), to);
  }
}

function addRow(columns: Float64Array, source: Float32Array, row: number, sign: number): void {
  const offset = row * columns.length;
  for (let col = 0; col < columns.length; col++) columns[col] += sign * source[offset + col];
}

function recordDirtySpan(rows: DirtyRows, y: number, left: number, right: number): void {
  const spans = rows.get(y);
  if (!spans) {
    rows.set(y, [{ left, right }]);
    return;
  }
  let first = 0;
  while (first < spans.length && spans[first].right < left) first++;
  let end = first;
  while (end < spans.length && spans[end].left <= right) {
    left = Math.min(left, spans[end].left);
    right = Math.max(right, spans[end].right);
    end++;
  }
  if (end === first + 1) {
    spans[first].left = left;
    spans[first].right = right;
  } else spans.splice(first, end - first, { left, right });
}

/** Box-filter a snapshot in premultiplied RGBA and mix it through the dab mask. */
function blurRegion(area: PremultipliedBlurArea, dab: BlurDab, deposit: BlurColorDeposit | undefined, work: BlurStrokeBuffer): boolean {
  const { left, top, kernelRadius } = dab;
  const masked = 'mask' in dab ? dab : undefined;
  const round = 'brushRadius' in dab ? dab : undefined;
  const brushRadius = round?.brushRadius ?? 0;
  const hardness = round?.hardness ?? 0;
  const strength = round?.strength ?? 1;
  const colorAmount = round?.colorAmount ?? 0;
  const cx = round ? round.x - left : 0;
  const cy = round ? round.y - top : 0;
  const width = dab.right - left;
  const height = dab.bottom - top;
  const firstY = masked ? masked.mask.y - top : Math.max(0, Math.floor(cy - brushRadius));
  const lastY = masked ? firstY + masked.mask.height : Math.min(height, Math.ceil(cy + brushRadius));
  const firstX = masked ? masked.mask.x - left : Math.max(0, Math.floor(cx - brushRadius));
  const lastX = masked ? firstX + masked.mask.width : Math.min(width, Math.ceil(cx + brushRadius));
  const maskCoverage = masked?.coverage();
  const maskWidth = lastX - firstX;
  const subpixel = Boolean(round && brushRadius < 1);
  const radiusSquared = brushRadius * brushRadius;
  const hardRadiusSquared = radiusSquared * hardness * hardness;
  const rect = { x: left, y: top, width, height };
  const length = width * height * 4;
  if (!work.sample || work.sample.length < length) work.sample = new Float32Array(length);
  const source = work.sample;
  copyBlurArea(area, { rect, data: source }, rect);
  const dirtyRows = work.dirtyRows;
  const { data: pixels } = area;
  if (!work.columns || work.columns.length < width * 4) work.columns = new Float64Array(width * 4);
  const columns = work.columns.subarray(0, width * 4);
  columns.fill(0);
  const tintR = (deposit?.rgb[0] ?? 0) * 255;
  const tintG = (deposit?.rgb[1] ?? 0) * 255;
  const tintB = (deposit?.rgb[2] ?? 0) * 255;
  for (let y = Math.max(0, firstY - kernelRadius); y < Math.min(height, firstY + kernelRadius); y++) {
    addRow(columns, source, y, 1);
  }

  let changed = false;
  for (let y = firstY; y < lastY; y++) {
    let dirtyLeft = -1;
    let dirtyRight = -1;
    const enteringY = y + kernelRadius;
    const leavingY = y - kernelRadius - 1;
    if (enteringY < height) addRow(columns, source, enteringY, 1);
    if (leavingY >= 0) addRow(columns, source, leavingY, -1);
    const rows = Math.min(height, enteringY + 1) - Math.max(0, leavingY + 1);
    // At low zoom a small dab can straddle pixel corners. Sample the covered
    // portion of the pixel's footprint instead of requiring a center hit.
    const sampleTop = subpixel ? Math.max(y, cy - brushRadius) : y;
    const sampleBottom = subpixel ? Math.min(y + 1, cy + brushRadius) : y + 1;
    const dy = (sampleTop + sampleBottom) * 0.5 - cy;
    const dySquared = dy * dy;
    let start = firstX;
    let end = lastX;
    if (round) {
      if (dySquared >= radiusSquared) continue;
      if (!subpixel) {
        const rowRadius = Math.sqrt(radiusSquared - dySquared);
        start = Math.max(firstX, Math.ceil(cx - rowRadius - 0.5));
        end = Math.min(lastX, Math.floor(cx + rowRadius - 0.5) + 1);
      }
    }
    let red = 0, green = 0, blue = 0, opacity = 0;
    for (let x = Math.max(0, start - kernelRadius); x < Math.min(width, start + kernelRadius); x++) {
      const col = x * 4;
      red += columns[col];
      green += columns[col + 1];
      blue += columns[col + 2];
      opacity += columns[col + 3];
    }

    for (let x = start; x < end; x++) {
      const enteringX = x + kernelRadius;
      const leavingX = x - kernelRadius - 1;
      if (enteringX < width) {
        const col = enteringX * 4;
        red += columns[col];
        green += columns[col + 1];
        blue += columns[col + 2];
        opacity += columns[col + 3];
      }
      if (x > start && leavingX >= 0) {
        const col = leavingX * 4;
        red -= columns[col];
        green -= columns[col + 1];
        blue -= columns[col + 2];
        opacity -= columns[col + 3];
      }
      let mix: number;
      if (maskCoverage) {
        mix = maskCoverage[(y - firstY) * maskWidth + x - firstX];
      } else {
        const sampleLeft = subpixel ? Math.max(x, cx - brushRadius) : x;
        const sampleRight = subpixel ? Math.min(x + 1, cx + brushRadius) : x + 1;
        const dx = (sampleLeft + sampleRight) * 0.5 - cx;
        const distanceSquared = dx * dx + dySquared;
        if (distanceSquared >= radiusSquared) continue;
        const edge = distanceSquared <= hardRadiusSquared
          ? 0 : (Math.sqrt(distanceSquared) / brushRadius - hardness) / (1 - hardness);
        const coverage = (sampleRight - sampleLeft) * (sampleBottom - sampleTop);
        mix = coverage * strength * (1 - edge * edge * (3 - 2 * edge));
      }
      if (!(mix > 0)) continue;
      const cols = Math.min(width, enteringX + 1) - Math.max(0, leavingX + 1);
      const kernelWeight = mix / (rows * cols);
      const i = (y * width + x) * 4;
      const dst = ((y + top - area.rect.y) * area.rect.width + x + left - area.rect.x) * 4;
      const retained = 1 - mix;
      const retainedAlpha = source[i + 3] * retained;
      const paintAlpha = mix * colorAmount;
      const retainedBlur = 1 - paintAlpha;
      const alpha = (retainedAlpha + opacity * kernelWeight) * retainedBlur + paintAlpha * 255;
      pixels[dst + 3] = alpha;
      const carry = retained * retainedBlur;
      const sample = kernelWeight * retainedBlur;
      pixels[dst] = source[i] * carry + red * sample + tintR * paintAlpha;
      pixels[dst + 1] = source[i + 1] * carry + green * sample + tintG * paintAlpha;
      pixels[dst + 2] = source[i + 2] * carry + blue * sample + tintB * paintAlpha;
      if (pixels[dst + 3] !== source[i + 3] || pixels[dst] !== source[i]
        || pixels[dst + 1] !== source[i + 1] || pixels[dst + 2] !== source[i + 2]) {
        changed = true;
        if (dirtyRows) {
          if (x !== dirtyRight) {
            if (dirtyLeft >= 0) recordDirtySpan(dirtyRows, y + top, dirtyLeft + left, dirtyRight + left);
            dirtyLeft = x;
          }
          dirtyRight = x + 1;
        }
      }
    }
    if (dirtyRows && dirtyLeft >= 0) {
      recordDirtySpan(dirtyRows, y + top, dirtyLeft + left, dirtyRight + left);
    }
  }
  return changed;
}

function mergeBlurRects(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x, y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

function expandBlurRect(rect: Rect, surface: BlurSurface): Rect {
  const x = Math.floor(rect.x / BLUR_WORK_ALIGNMENT) * BLUR_WORK_ALIGNMENT;
  const y = Math.floor(rect.y / BLUR_WORK_ALIGNMENT) * BLUR_WORK_ALIGNMENT;
  const right = Math.min(surface.width, Math.ceil((rect.x + rect.width) / BLUR_WORK_ALIGNMENT) * BLUR_WORK_ALIGNMENT);
  const bottom = Math.min(surface.height, Math.ceil((rect.y + rect.height) / BLUR_WORK_ALIGNMENT) * BLUR_WORK_ALIGNMENT);
  return { x, y, width: right - x, height: bottom - y };
}

function dabSampleRect({ left, top, right, bottom }: BlurDab): Rect {
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function readBlurBatch(surface: BlurSurface, batch: readonly BlurDab[], work: BlurStrokeBuffer): void {
  const previous = work.area;
  if (batch.length === 0 || (batch.length === 1 && !previous)) return;
  let bounds = previous?.rect ?? dabSampleRect(batch[0]);
  let separatePixels = 0;
  for (const dab of batch) {
    const rect = dabSampleRect(dab);
    const aligned = expandBlurRect(rect, surface);
    separatePixels += aligned.width * aligned.height;
    bounds = mergeBlurRects(bounds, rect);
  }
  let next = expandBlurRect(bounds, surface);
  const pixels = next.width * next.height;
  const oldPixels = previous ? previous.rect.width * previous.rect.height : 0;
  // Read a compact batch together. Widely separated dabs keep the rolling
  // window, which avoids reading a large mostly untouched rectangle.
  if (pixels <= oldPixels || pixels > BLUR_WORK_PX || pixels - oldPixels > separatePixels) return;
  if (previous) {
    // Leave a little room on the sides the stroke is already expanding into.
    // A widened tip growing on both sides does not imply travel along that axis.
    const right = next.x + next.width;
    const bottom = next.y + next.height;
    const leftGrew = next.x < previous.rect.x;
    const rightGrew = right > previous.rect.x + previous.rect.width;
    const topGrew = next.y < previous.rect.y;
    const bottomGrew = bottom > previous.rect.y + previous.rect.height;
    const x = leftGrew && !rightGrew ? Math.max(0, next.x - BLUR_READ_AHEAD_PX) : next.x;
    const y = topGrew && !bottomGrew ? Math.max(0, next.y - BLUR_READ_AHEAD_PX) : next.y;
    const w = (rightGrew && !leftGrew ? Math.min(surface.width, right + BLUR_READ_AHEAD_PX) : right) - x;
    const h = (bottomGrew && !topGrew ? Math.min(surface.height, bottom + BLUR_READ_AHEAD_PX) : bottom) - y;
    if (w * h <= BLUR_WORK_PX && w * h - pixels <= 2 * (pixels - oldPixels)) next = { x, y, width: w, height: h };
  }
  const area = loadPremultipliedArea(surface, next, previous);
  if (area) work.area = area;
}

function loadPremultipliedArea(surface: BlurSurface, rect: Rect, previous?: PremultipliedBlurArea): PremultipliedBlurArea | undefined {
  const area = { rect, data: new Float32Array(rect.width * rect.height * 4) };
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const old = previous?.rect;
  const x = old ? Math.max(old.x, rect.x) : right;
  const y = old ? Math.max(old.y, rect.y) : bottom;
  const overlapRight = old ? Math.min(old.x + old.width, right) : right;
  const overlapBottom = old ? Math.min(old.y + old.height, bottom) : bottom;
  let strips: Rect[] = [rect];
  if (previous && overlapRight > x && overlapBottom > y) {
    const height = overlapBottom - y;
    copyBlurArea(previous, area, { x, y, width: overlapRight - x, height });
    strips = [
      { x: rect.x, y: rect.y, width: rect.width, height: y - rect.y },
      { x: rect.x, y: overlapBottom, width: rect.width, height: bottom - overlapBottom },
      { x: rect.x, y, width: x - rect.x, height },
      { x: overlapRight, y, width: right - overlapRight, height },
    ];
  }
  for (const strip of strips) {
    if (strip.width === 0 || strip.height === 0) continue;
    const bytes = surface.read(strip);
    if (!bytes) return undefined;
    for (let row = 0; row < strip.height; row++) {
      let src = row * strip.width * 4;
      let dst = ((strip.y - rect.y + row) * rect.width + strip.x - rect.x) * 4;
      for (let col = 0; col < strip.width; col++, src += 4, dst += 4) {
        const alpha = bytes[src + 3];
        area.data[dst] = bytes[src] * alpha;
        area.data[dst + 1] = bytes[src + 1] * alpha;
        area.data[dst + 2] = bytes[src + 2] * alpha;
        area.data[dst + 3] = alpha;
      }
    }
  }
  return area;
}

function flushBlurBuffer(surface: BlurSurface, work: BlurStrokeBuffer): void {
  if (!work.area || !work.dirty || !work.dirtyRows) return;
  const rect = work.dirty;
  const data = new Uint8ClampedArray(rect.width * rect.height * 4);
  const area = work.area;
  for (let row = 0; row < rect.height; row++) {
    let src = ((rect.y - area.rect.y + row) * area.rect.width + rect.x - area.rect.x) * 4;
    let dst = row * rect.width * 4;
    for (let col = 0; col < rect.width; col++, src += 4, dst += 4) {
      const alpha = area.data[src + 3];
      data[dst + 3] = alpha;
      if (!data[dst + 3]) continue;
      const inverse = 1 / alpha;
      data[dst] = area.data[src] * inverse;
      data[dst + 1] = area.data[src + 1] * inverse;
      data[dst + 2] = area.data[src + 2] * inverse;
    }
  }
  surface.write(rect, data, work.dirtyRows);
  work.dirty = undefined;
  work.dirtyRows.clear();
}

/** Keep fractional colors between nearby dabs, including across live paint ranges. */
export function paintBlurDabs(
  surface: BlurSurface, dabs: Iterable<BlurDab>, deposit: BlurColorDeposit | undefined, work: BlurStrokeBuffer,
): boolean {
  work.dirtyRows ??= new Map();
  let changed = false;
  for (const dab of dabs) {
    const rect = dabSampleRect(dab);
    const old = work.area;
    const window = work.window;
    const merged = window ? mergeBlurRects(window, rect) : rect;
    if (!window || merged.width !== window.width || merged.height !== window.height) {
      // The window can grow to cover a single complete dab, including its read halo.
      // Evict between windows without rounding the pixels carried into the next one.
      const budget = Math.max(BLUR_WORK_PX, rect.width * rect.height);
      const keep = window && merged.width * merged.height <= budget;
      if (!keep && window) {
        flushBlurBuffer(surface, work);
        work.area = undefined;
        work.window = undefined;
      }
      const required = keep ? merged : rect;
      const expanded = expandBlurRect(required, surface);
      const next = expanded.width * expanded.height <= budget ? expanded : required;
      const available = old?.rect;
      const fitsReadAhead = available && (keep || !window) && next.x >= available.x && next.y >= available.y
        && next.x + next.width <= available.x + available.width
        && next.y + next.height <= available.y + available.height;
      if (!fitsReadAhead) {
        const loaded = loadPremultipliedArea(surface, next, old);
        if (!loaded) break;
        work.area = loaded;
      }
      work.window = next;
    }

    if (work.area && blurRegion(work.area, dab, deposit, work)) {
      work.dirty = work.dirty ? mergeBlurRects(work.dirty, rect) : rect;
      changed = true;
    }
  }
  flushBlurBuffer(surface, work);
  return changed;
}

export function* dirtySpans(rows: DirtyRows): Generator<Rect> {
  for (const [y, intervals] of rows) {
    for (const { left, right } of intervals) {
      yield { x: left, y, width: right - left, height: 1 };
    }
  }
}

let blurPatchContext: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

function blurPatch(width: number, height: number) {
  if (!blurPatchContext) {
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : document.createElement('canvas');
    blurPatchContext = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  }
  if (!blurPatchContext) return null;
  const { canvas } = blurPatchContext;
  if (canvas.width < width || canvas.height < height) {
    canvas.width = width;
    canvas.height = height;
  }
  return blurPatchContext;
}

function writeBlurCanvasPatch(ctx: DabCanvasTarget, rect: Rect, data: Uint8ClampedArray, rows: DirtyRows): void {
  if (ctx.clip && typeof Path2D !== 'undefined' && typeof ImageData !== 'undefined') {
    const patch = blurPatch(rect.width, rect.height);
    if (patch) {
      patch.putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, rect.width, rect.height), 0, 0);
      const clip = new Path2D();
      for (const span of dirtySpans(rows)) clip.rect(span.x, span.y, span.width, 1);
      ctx.save();
      try {
        ctx.clip(clip);
        ctx.globalCompositeOperation = 'copy';
        ctx.globalAlpha = 1;
        ctx.drawImage(patch.canvas, 0, 0, rect.width, rect.height, rect.x, rect.y, rect.width, rect.height);
      } finally {
        ctx.restore();
        if (patch.canvas.width * patch.canvas.height > BLUR_WORK_PX) {
          patch.canvas.width = 0;
          patch.canvas.height = 0;
        }
      }
      return;
    }
  }
  for (const span of dirtySpans(rows)) {
    const offset = ((span.y - rect.y) * rect.width + span.x - rect.x) * 4;
    const row = data.slice(offset, offset + span.width * 4);
    const image = typeof ImageData === 'undefined'
      ? ({ width: span.width, height: 1, data: row } as ImageData)
      : new ImageData(row, span.width, 1);
    ctx.putImageData?.(image, span.x, span.y);
  }
}

export function blurCanvasSamples(
  ctx: DabCanvasTarget, stream: Iterable<BlurDab>, from: number, to: number,
  deposit?: BlurColorDeposit, retainWork = false,
): boolean {
  const { canvas } = ctx;
  if (!canvas || !ctx.getImageData || !ctx.putImageData) return false;
  const retained = retainWork && from > 0 ? liveBlurBuffers.get(ctx) : undefined;
  const work = retained?.nextIndex === from ? retained.work : {};
  const surface: BlurSurface = {
    width: canvas.width,
    height: canvas.height,
    read: ({ x, y, width, height }) => readBlurPixels(ctx, x, y, width, height)?.data,
    write: (rect, data, rows) => writeBlurCanvasPatch(ctx, rect, data, rows),
  };
  let samples: Iterable<BlurDab> = stream;
  if (retainWork && to - from <= BLUR_PREREAD_MAX_DABS && (to - from > 1 || work.area)) {
    const batch = [...stream];
    readBlurBatch(surface, batch, work);
    samples = batch;
  }
  const changed = paintBlurDabs(surface, samples, deposit, work);
  if (retainWork) liveBlurBuffers.set(ctx, { work, nextIndex: to });
  return changed;
}

export function blurCanvasDabs(
  ctx: DabCanvasTarget, dabs: Float32Array, from: number, to: number, transform: BlurTransform,
  deposit?: BlurColorDeposit, retainWork = false,
): boolean {
  const { canvas } = ctx;
  if (!canvas) return false;
  const stream = blurDabs(canvas.width, canvas.height, dabs, from, to, transform, deposit);
  return blurCanvasSamples(ctx, stream, from, to, deposit, retainWork);
}

export function blurRgbaSamples(
  target: Uint8ClampedArray, width: number, height: number, samples: Iterable<BlurDab>, deposit?: BlurColorDeposit,
): boolean {
  const area = { rect: { x: 0, y: 0, width, height }, data: target };
  const surface: BlurSurface = {
    width, height,
    read: (rect) => {
      const data = new Uint8ClampedArray(rect.width * rect.height * 4);
      copyBlurArea(area, { rect, data }, rect);
      return data;
    },
    write: (rect, data, rows) => {
      const patch = { rect, data };
      for (const span of dirtySpans(rows)) copyBlurArea(patch, area, span);
    },
  };
  return paintBlurDabs(surface, samples, deposit, {});
}

export function blurRgbaDabs(
  target: Uint8ClampedArray, width: number, height: number, dabs: Float32Array, from: number, to: number,
  deposit?: BlurColorDeposit, transform: BlurTransform = {},
): boolean {
  return blurRgbaSamples(target, width, height, blurDabs(width, height, dabs, from, to, transform, deposit), deposit);
}
