import { FIXED_POINT_SCALE } from '../format/constants';
import { applyMatrix, type Box, type Matrix } from '../model/geom';
import type { SelectionAdjustment } from '../tools/lasso';

export interface RasterPixels {
  /** Native sheet pixels. */
  box: Box;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}

export interface RasterParts {
  base: RasterPixels | null;
  lifted: RasterPixels | null;
}

export function pixelBox(box: Box): Box {
  const x = Math.floor(box.x / FIXED_POINT_SCALE);
  const y = Math.floor(box.y / FIXED_POINT_SCALE);
  return {
    x, y,
    width: Math.ceil((box.x + box.width) / FIXED_POINT_SCALE) - x,
    height: Math.ceil((box.y + box.height) / FIXED_POINT_SCALE) - y,
  };
}

export function rasterIntersection(a: Box, b: Box): Box | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function scanCrossings(loop: readonly number[], center: number, crossings: number[]): void {
  crossings.length = 0;
  for (let i = 0, j = loop.length - 2; i < loop.length; j = i, i += 2) {
    const yi = loop[i + 1];
    const yj = loop[j + 1];
    if ((yi > center) !== (yj > center)) {
      const x = (loop[i] + (center - yi) * (loop[j] - loop[i]) / (yj - yi)) / FIXED_POINT_SCALE;
      crossings.push(Math.ceil(x - 0.5));
    }
  }
  crossings.sort((a, b) => a - b);
}

/** Lift selected pixel centers, leaving every exterior byte alone. */
export function partitionRasterPixels(
  original: RasterPixels, area: Box, loop: readonly number[],
  adjustments: readonly SelectionAdjustment[] = [],
): RasterPixels | null {
  const lifted = new Uint8ClampedArray(area.width * area.height * 4);
  const mask = adjustments.length ? new Uint8Array(area.width) : null;
  let hasInk = false;
  const crossings: number[] = [];
  const writeMask = (mask: Uint8Array, value: number) => {
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const from = Math.max(0, crossings[i] - area.x);
      const end = Math.min(area.width, crossings[i + 1] - area.x);
      if (from < end) mask.fill(value, from, end);
    }
  };
  for (let y = area.y; y < area.y + area.height; y++) {
    const center = (y + 0.5) * FIXED_POINT_SCALE;
    scanCrossings(loop, center, crossings);
    if (mask) {
      mask.fill(0);
      writeMask(mask, 1);
      for (const { operation, loop } of adjustments) {
        scanCrossings(loop, center, crossings);
        writeMask(mask, operation === 'add' ? 1 : 0);
      }
      crossings.length = 0;
      crossings.push(area.x, area.x + area.width);
    }
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const from = Math.max(area.x, crossings[i]);
      const end = Math.min(area.x + area.width, crossings[i + 1]);
      for (let x = from; x < end; x++) {
        if (mask && !mask[x - area.x]) continue;
        const src = 4 * ((y - original.box.y) * original.box.width + x - original.box.x);
        if (original.pixels[src + 3] === 0) continue;
        const dst = 4 * ((y - area.y) * area.width + x - area.x);
        lifted[dst] = original.pixels[src];
        lifted[dst + 1] = original.pixels[src + 1];
        lifted[dst + 2] = original.pixels[src + 2];
        lifted[dst + 3] = original.pixels[src + 3];
        original.pixels.fill(0, src, src + 4);
        hasInk = true;
      }
    }
  }
  return hasInk ? { box: area, pixels: lifted } : null;
}

export function rasterPlacedBounds(box: Box, matrix: Matrix): Box {
  const { x, y, width, height } = box;
  const right = x + width;
  const bottom = y + height;
  const corners = [[x, y], [right, y], [x, bottom], [right, bottom]]
    .map(([px, py]) => applyMatrix(matrix, px * FIXED_POINT_SCALE, py * FIXED_POINT_SCALE));
  const minX = Math.min(...corners.map(([px]) => px));
  const minY = Math.min(...corners.map(([, py]) => py));
  return pixelBox({
    x: minX, y: minY,
    width: Math.max(...corners.map(([px]) => px)) - minX,
    height: Math.max(...corners.map(([, py]) => py)) - minY,
  });
}

function copyBase(out: Uint8ClampedArray, area: Box, base: RasterPixels): void {
  const overlap = rasterIntersection(area, base.box);
  if (!overlap) return;
  for (let row = overlap.y; row < overlap.y + overlap.height; row++) {
    const src = 4 * ((row - base.box.y) * base.box.width + overlap.x - base.box.x);
    const dst = 4 * ((row - area.y) * area.width + overlap.x - area.x);
    out.set(base.pixels.subarray(src, src + overlap.width * 4), dst);
  }
}

function edgeCoverage(center: number, reach: number, size: number): number {
  if (center >= reach && center <= size - reach) return 1;
  const overlap = Math.min(size, center + reach) - Math.max(0, center - reach);
  return Math.max(0, overlap / (2 * reach));
}

type Point = readonly [number, number];

function clipEdge(points: readonly Point[], axis: 0 | 1, edge: number, direction: 1 | -1): Point[] {
  const clipped: Point[] = [];
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const from = points[j];
    const to = points[i];
    const before = direction * (from[axis] - edge);
    const after = direction * (to[axis] - edge);
    if ((before >= 0) !== (after >= 0)) {
      const t = before / (before - after);
      clipped.push([
        from[0] + t * (to[0] - from[0]),
        from[1] + t * (to[1] - from[1]),
      ]);
    }
    if (after >= 0) clipped.push(to);
  }
  return clipped;
}

/** Area of the inverse-mapped output pixel that lies inside the source image. */
function rotatedCoverage(
  x: number, y: number, [ax, bx]: Point, [ay, by]: Point,
  width: number, height: number, determinant: number,
): number {
  const footprint: Point[] = [
    [x - ax - ay, y - bx - by],
    [x + ax - ay, y + bx - by],
    [x + ax + ay, y + bx + by],
    [x - ax + ay, y - bx + by],
  ];
  const left = clipEdge(footprint, 0, 0, 1);
  const right = clipEdge(left, 0, width, -1);
  const top = clipEdge(right, 1, 0, 1);
  const inside = clipEdge(top, 1, height, -1);
  if (inside.length < 3) return 0;
  const [ox, oy] = inside[0];
  let area = 0;
  for (let i = 1; i + 1 < inside.length; i++) {
    const [px, py] = inside[i];
    const [qx, qy] = inside[i + 1];
    area += (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  }
  return Math.min(1, Math.abs(area * determinant / 2));
}

/** Filter premultiplied channels and handle coverage at the image edge separately. */
function compositeSample(
  out: Uint8ClampedArray, dst: number, lifted: RasterPixels, x: number, y: number, coverage: number,
): void {
  const { width, height } = lifted.box;
  const sx = Math.max(0, Math.min(x, width - 1));
  const sy = Math.max(0, Math.min(y, height - 1));
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const fx = sx - x0;
  const fy = sy - y0;
  const pixels = lifted.pixels;
  let alpha = 0;
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let row = y0; row <= y0 + 1 && row < height; row++) {
    const wy = row === y0 ? 1 - fy : fy;
    for (let column = x0; column <= x0 + 1 && column < width; column++) {
      const at = 4 * (row * width + column);
      const a = pixels[at + 3] * coverage * wy * (column === x0 ? 1 - fx : fx);
      alpha += a;
      red += pixels[at] * a;
      green += pixels[at + 1] * a;
      blue += pixels[at + 2] * a;
    }
  }
  if (alpha <= 0) return;
  const under = out[dst + 3] * (1 - alpha / 255);
  const total = under + alpha;
  out[dst + 3] = total;
  if (out[dst + 3] === 0) return;
  out[dst] = (red + out[dst] * under) / total;
  out[dst + 1] = (green + out[dst + 1] * under) / total;
  out[dst + 2] = (blue + out[dst + 2] * under) / total;
}

/** Composite an affine selection in RGBA without reading pixels back from a browser canvas. */
export function renderRasterSelectionPixels(
  { base, lifted }: RasterParts, matrix: Matrix | null, area: Box,
): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(area.width * area.height * 4);
  if (base) copyBase(out, area, base);
  if (!lifted || !matrix) return out;
  const bounds = rasterIntersection(area, rasterPlacedBounds(lifted.box, matrix));
  if (!bounds) return out;
  const [a, b, c, d, e, f] = matrix;
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || determinant === 0) return out;
  const ax = d / determinant;
  const ay = -c / determinant;
  const bx = -b / determinant;
  const by = a / determinant;
  const reachX = (Math.abs(ax) + Math.abs(ay)) / 2;
  const reachY = (Math.abs(bx) + Math.abs(by)) / 2;
  const aligned = (ay === 0 && bx === 0) || (ax === 0 && by === 0);
  const halfX: Point = [ax / 2, bx / 2];
  const halfY: Point = [ay / 2, by / 2];
  const { x: left, y: top, width, height } = lifted.box;
  const tx = e / FIXED_POINT_SCALE;
  const ty = f / FIXED_POINT_SCALE;
  for (let y = bounds.y; y < bounds.y + bounds.height; y++) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x++) {
      const dx = x + 0.5 - tx;
      const dy = y + 0.5 - ty;
      const srcX = ax * dx + ay * dy - left;
      const srcY = bx * dx + by * dy - top;
      let coverage = edgeCoverage(srcX, reachX, width) * edgeCoverage(srcY, reachY, height);
      if (coverage === 0) continue;
      if (coverage < 1 && !aligned) {
        coverage = rotatedCoverage(srcX, srcY, halfX, halfY, width, height, determinant);
        if (coverage === 0) continue;
      }
      const dst = 4 * ((y - area.y) * area.width + x - area.x);
      compositeSample(out, dst, lifted, srcX - 0.5, srcY - 0.5, coverage);
    }
  }
  return out;
}
