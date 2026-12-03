import type { Rect } from '../render/raster-paint';
import { DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from './interpolator';
import type { Canvas2DDabRenderOptions, DabCanvasTarget } from './renderer';

const MAX_BLUR_KERNEL_RADIUS = 32;

interface BlurDab {
  readonly x: number;
  readonly y: number;
  readonly brushRadius: number;
  readonly kernelRadius: number;
  readonly hardness: number;
  readonly strength: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

type BlurTransform = Pick<Canvas2DDabRenderOptions, 'offsetX' | 'offsetY' | 'scale'>;

function* blurDabs(
  width: number, height: number, dabs: Float32Array, from: number, to: number,
  transform: BlurTransform,
): Generator<BlurDab> {
  const { scale = 1, offsetX = 0, offsetY = 0 } = transform;
  for (let i = from; i < to; i++) {
    const o = i * DAB_STRIDE;
    const strength = dabs[o + DAB_OPACITY] * dabs[o + DAB_FLOW];
    const size = dabs[o + DAB_SIZE];
    const diameter = size * scale;
    if (!(strength > 0 && diameter > 0)) continue;
    const x = (dabs[o + DAB_X] + offsetX) * scale;
    const y = (dabs[o + DAB_Y] + offsetY) * scale;
    const brushRadius = diameter / 2;
    const logicalKernelRadius = Math.min(MAX_BLUR_KERNEL_RADIUS, Math.max(1, Math.floor(size / 8)));
    const kernelRadius = Math.max(1, Math.round(logicalKernelRadius * scale));
    const extent = brushRadius + kernelRadius;
    const left = Math.max(0, Math.floor(x - extent));
    const top = Math.max(0, Math.floor(y - extent));
    const right = Math.min(width, Math.ceil(x + extent));
    const bottom = Math.min(height, Math.ceil(y + extent));
    if (left >= right || top >= bottom) continue;
    yield { x, y, brushRadius, kernelRadius, hardness: dabs[o + DAB_HARDNESS], strength, left, top, right, bottom };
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

function addRow(columns: Float64Array, source: Uint8ClampedArray, row: number, sign: number): void {
  const offset = row * columns.length;
  for (let col = 0; col < columns.length; col += 4) {
    const i = offset + col;
    const alpha = source[i + 3];
    columns[col] += sign * source[i] * alpha;
    columns[col + 1] += sign * source[i + 1] * alpha;
    columns[col + 2] += sign * source[i + 2] * alpha;
    columns[col + 3] += sign * alpha;
  }
}

/** Box-filter a snapshot in premultiplied RGBA and mix it through a soft circular dab. */
function blurRegion(pixels: Uint8ClampedArray, dab: BlurDab): boolean {
  const { left, top, brushRadius, kernelRadius, hardness, strength } = dab;
  const cx = dab.x - left;
  const cy = dab.y - top;
  const width = dab.right - left;
  const height = dab.bottom - top;
  const firstY = Math.max(0, Math.floor(cy - brushRadius));
  const lastY = Math.min(height, Math.ceil(cy + brushRadius));
  const firstX = Math.max(0, Math.floor(cx - brushRadius));
  const lastX = Math.min(width, Math.ceil(cx + brushRadius));
  const subpixel = brushRadius < 1;
  const radiusSquared = brushRadius * brushRadius;
  const hardRadiusSquared = radiusSquared * hardness * hardness;
  const source = pixels.slice();
  const columns = new Float64Array(width * 4);
  const sum = new Float64Array(4);
  for (let y = Math.max(0, firstY - kernelRadius); y < Math.min(height, firstY + kernelRadius); y++) {
    addRow(columns, source, y, 1);
  }

  let changed = false;
  for (let y = firstY; y < lastY; y++) {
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
    sum.fill(0);
    for (let x = Math.max(0, firstX - kernelRadius); x < Math.min(width, firstX + kernelRadius); x++) {
      for (let c = 0; c < 4; c++) sum[c] += columns[x * 4 + c];
    }

    for (let x = firstX; x < lastX; x++) {
      const enteringX = x + kernelRadius;
      const leavingX = x - kernelRadius - 1;
      for (let c = 0; c < 4; c++) {
        if (enteringX < width) sum[c] += columns[enteringX * 4 + c];
        if (leavingX >= 0) sum[c] -= columns[leavingX * 4 + c];
      }
      const sampleLeft = subpixel ? Math.max(x, cx - brushRadius) : x;
      const sampleRight = subpixel ? Math.min(x + 1, cx + brushRadius) : x + 1;
      const dx = (sampleLeft + sampleRight) * 0.5 - cx;
      const distanceSquared = dx * dx + dySquared;
      if (distanceSquared >= radiusSquared) continue;
      const edge = distanceSquared <= hardRadiusSquared
        ? 0 : (Math.sqrt(distanceSquared) / brushRadius - hardness) / (1 - hardness);
      const coverage = (sampleRight - sampleLeft) * (sampleBottom - sampleTop);
      const mix = coverage * strength * (1 - edge * edge * (3 - 2 * edge));
      const cols = Math.min(width, enteringX + 1) - Math.max(0, leavingX + 1);
      const kernelWeight = mix / (rows * cols);
      const i = (y * width + x) * 4;
      const retainedAlpha = source[i + 3] * (1 - mix);
      const alpha = retainedAlpha + sum[3] * kernelWeight;
      pixels[i + 3] = alpha;
      for (let c = 0; c < 3; c++) {
        pixels[i + c] = pixels[i + 3] > 0 ? (source[i + c] * retainedAlpha + sum[c] * kernelWeight) / alpha : 0;
        if (pixels[i + c] !== source[i + c]) changed = true;
      }
      if (pixels[i + 3] !== source[i + 3]) changed = true;
    }
  }
  return changed;
}

export function blurCanvasDabs(
  ctx: DabCanvasTarget, dabs: Float32Array, from: number, to: number, transform: BlurTransform,
): boolean {
  const { canvas } = ctx;
  if (!canvas || !ctx.getImageData || !ctx.putImageData) return false;
  let changed = false;
  for (const dab of blurDabs(canvas.width, canvas.height, dabs, from, to, transform)) {
    const pixels = ctx.getImageData(dab.left, dab.top, dab.right - dab.left, dab.bottom - dab.top);
    if (!blurRegion(pixels.data, dab)) continue;
    ctx.putImageData(pixels, dab.left, dab.top);
    changed = true;
  }
  return changed;
}

export function blurRgbaDabs(
  target: Uint8ClampedArray, width: number, height: number, dabs: Float32Array, from: number, to: number,
): void {
  for (const dab of blurDabs(width, height, dabs, from, to, {})) {
    const rowBytes = (dab.right - dab.left) * 4;
    const pixels = new Uint8ClampedArray(rowBytes * (dab.bottom - dab.top));
    let offset = 0;
    for (let y = dab.top; y < dab.bottom; y++, offset += rowBytes) {
      const i = (y * width + dab.left) * 4;
      pixels.set(target.subarray(i, i + rowBytes), offset);
    }
    if (!blurRegion(pixels, dab)) continue;
    offset = 0;
    for (let y = dab.top; y < dab.bottom; y++, offset += rowBytes) {
      target.set(pixels.subarray(offset, offset + rowBytes), (y * width + dab.left) * 4);
    }
  }
}
