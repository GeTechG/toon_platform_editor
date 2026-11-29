/**
 * Pixel-level raster flood fill (Procreate Dreams / Krita style):
 * operates directly on the raster cel's RGBA bitmap rather than tracing vector
 * contours. Uses premultiplied RGBA distance (so transparent is distinct from
 * opaque white), fast scanline flood fill, optional gap closing, and
 * destination-over compositing on anti-aliased stroke edges to eliminate halos.
 */

import { distanceField } from './fill';

export interface RasterFillField {
  readonly width: number;
  readonly height: number;
  readonly seedX: number;
  readonly seedY: number;
  readonly seedAlpha: number;
  readonly gap: number;
  readonly distance: Uint8Array;
}

export interface RasterFillResult {
  readonly pixels: Uint8ClampedArray;
  readonly changed: boolean;
  readonly bounds: { x: number; y: number; width: number; height: number } | null;
}

/** Parses a `#rrggbb` hex colour into opaque RGBA bytes. */
export function parseFillColor(hex: string): [number, number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16) || 0,
      parseInt(clean[1] + clean[1], 16) || 0,
      parseInt(clean[2] + clean[2], 16) || 0,
      255,
    ];
  }
  return [
    parseInt(clean.slice(0, 2), 16) || 0,
    parseInt(clean.slice(2, 4), 16) || 0,
    parseInt(clean.slice(4, 6), 16) || 0,
    255,
  ];
}

/**
 * Premultiplied RGBA Chebyshev distance (0..255) from the seed pixel at (x, y).
 * Fully transparent pixels all collapse to (0, 0, 0, 0) regardless of hidden RGB
 * values, while opaque white is at distance 255 from transparency.
 */
export function rasterColourDistance(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  x: number,
  y: number,
): Uint8Array {
  const n = w * h;
  const seed = (y * w + x) * 4;
  const sa = rgba[seed + 3];
  const sr = sa === 0 ? 0 : (rgba[seed] * sa + 127) / 255 | 0;
  const sg = sa === 0 ? 0 : (rgba[seed + 1] * sa + 127) / 255 | 0;
  const sb = sa === 0 ? 0 : (rgba[seed + 2] * sa + 127) / 255 | 0;

  const distance = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    const a = rgba[i + 3];
    const da = Math.abs(a - sa);
    if (a === 0) {
      let d = da;
      if (sr > d) d = sr;
      if (sg > d) d = sg;
      if (sb > d) d = sb;
      distance[p] = d;
      continue;
    }
    const pr = (rgba[i] * a + 127) / 255 | 0;
    const pg = (rgba[i + 1] * a + 127) / 255 | 0;
    const pb = (rgba[i + 2] * a + 127) / 255 | 0;
    let d = da;
    const dr = Math.abs(pr - sr);
    if (dr > d) d = dr;
    const dg = Math.abs(pg - sg);
    if (dg > d) d = dg;
    const db = Math.abs(pb - sb);
    if (db > d) d = db;
    distance[p] = d;
  }
  return distance;
}

/**
 * Precomputes the distance field once at pointerdown so dragging the fill
 * threshold only reruns the fast mask flood.
 */
export function prepareRasterFill(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  seedX: number,
  seedY: number,
  gap: number,
): RasterFillField {
  const sx = Math.min(width - 1, Math.max(0, Math.floor(seedX)));
  const sy = Math.min(height - 1, Math.max(0, Math.floor(seedY)));
  const seedAlpha = source[(sy * width + sx) * 4 + 3];
  return {
    width,
    height,
    seedX: sx,
    seedY: sy,
    seedAlpha,
    gap: seedAlpha === 0 ? Math.max(0, gap) : 0,
    distance: rasterColourDistance(source, width, height, sx, sy),
  };
}

/**
 * Fast 4-connected scanline flood fill over a precomputed distance field.
 */
function scanlineFlood(
  distance: Uint8Array,
  w: number,
  h: number,
  seedX: number,
  seedY: number,
  threshold: number,
): Uint8Array {
  const mask = new Uint8Array(w * h);
  if (distance[seedY * w + seedX] > threshold) return mask;

  // Stack stores (x1, x2, y, dy) spans as flat ints; grow only if needed.
  let stack = new Int32Array(Math.max(1024, h * 8));
  let sp = 0;
  const push = (x1: number, x2: number, y: number, dy: number): void => {
    if (sp + 4 > stack.length) {
      const next = new Int32Array(stack.length * 2);
      next.set(stack);
      stack = next;
    }
    stack[sp++] = x1;
    stack[sp++] = x2;
    stack[sp++] = y;
    stack[sp++] = dy;
  };

  const open = (idx: number): boolean => mask[idx] === 0 && distance[idx] <= threshold;

  push(seedX, seedX, seedY, 1);
  if (seedY > 0) push(seedX, seedX, seedY - 1, -1);

  while (sp > 0) {
    const dy = stack[--sp];
    const y = stack[--sp];
    const x2 = stack[--sp];
    let x1 = stack[--sp];
    if (y < 0 || y >= h) continue;

    const row = y * w;
    let x = x1;
    if (open(row + x)) {
      while (x > 0 && open(row + x - 1)) {
        x--;
        mask[row + x] = 1;
      }
      if (x < x1) {
        push(x, x1 - 1, y - dy, -dy);
      }
    }
    while (x1 <= x2) {
      while (x1 < w && open(row + x1)) {
        mask[row + x1] = 1;
        x1++;
      }
      if (x1 > x) {
        push(x, x1 - 1, y + dy, dy);
        if (x1 - 1 > x2) {
          push(x2 + 1, x1 - 1, y - dy, -dy);
        }
      }
      x1++;
      while (x1 <= x2 && !open(row + x1)) {
        x1++;
      }
      x = x1;
    }
  }
  return mask;
}

/**
 * Fast typed-array gap-closing flood fill: swells walls by `gap / 2` using a
 * flat Float32Array Euclidean distance field, floods with scanline fill, and
 * regrows into corners/edge strips with an Int32Array queue (zero JS array
 * allocations per pixel).
 */
function gapClosingFlood(
  distance: Uint8Array,
  w: number,
  h: number,
  seedX: number,
  seedY: number,
  threshold: number,
  gap: number,
): Uint8Array {
  const n = w * h;
  const seed = seedY * w + seedX;
  const mask = new Uint8Array(n);
  if (distance[seed] > threshold) return mask;

  // Fast path: if no pixel on the sheet exceeds threshold, the entire sheet fills immediately.
  let hasWall = false;
  for (let p = 0; p < n; p++) {
    if (distance[p] > threshold) {
      hasWall = true;
      break;
    }
  }
  if (!hasWall) {
    mask.fill(1);
    return mask;
  }

  const reach = gap / 2;
  const toWall = distanceField(w, h, (p) => distance[p] > threshold);
  // If the seed itself lies inside a narrow corner within `reach` of a wall,
  // flood directly against the real wall so the corner still fills.
  if (toWall[seed] <= reach) {
    return scanlineFlood(distance, w, h, seedX, seedY, threshold);
  }

  // 1. Flood against the swollen wall (`toWall[p] <= reach`).
  const openSwollen = (idx: number): boolean => mask[idx] === 0 && toWall[idx] > reach;
  let stack = new Int32Array(Math.max(1024, h * 8));
  let sp = 0;
  const push = (x1: number, x2: number, y: number, dy: number): void => {
    if (sp + 4 > stack.length) {
      const next = new Int32Array(stack.length * 2);
      next.set(stack);
      stack = next;
    }
    stack[sp++] = x1;
    stack[sp++] = x2;
    stack[sp++] = y;
    stack[sp++] = dy;
  };
  push(seedX, seedX, seedY, 1);
  if (seedY > 0) push(seedX, seedX, seedY - 1, -1);
  while (sp > 0) {
    const dy = stack[--sp];
    const y = stack[--sp];
    const x2 = stack[--sp];
    let x1 = stack[--sp];
    if (y < 0 || y >= h) continue;
    const row = y * w;
    let x = x1;
    if (openSwollen(row + x)) {
      while (x > 0 && openSwollen(row + x - 1)) {
        x--;
        mask[row + x] = 1;
      }
      if (x < x1) push(x, x1 - 1, y - dy, -dy);
    }
    while (x1 <= x2) {
      while (x1 < w && openSwollen(row + x1)) {
        mask[row + x1] = 1;
        x1++;
      }
      if (x1 > x) {
        push(x, x1 - 1, y + dy, dy);
        if (x1 - 1 > x2) push(x2 + 1, x1 - 1, y - dy, -dy);
      }
      x1++;
      while (x1 <= x2 && !openSwollen(row + x1)) x1++;
      x = x1;
    }
  }

  // 2. Regrow out of the swollen band along sheet edges (nearer sheet edge than any wall)
  //    and up to `ceil(reach) + 1` steps into corners against the real wall.
  const queue = new Int32Array(n);
  const depth = new Uint16Array(n);
  let head = 0;
  let tail = 0;
  for (let p = 0; p < n; p++) {
    if (!mask[p]) continue;
    const x = p % w;
    const isEdge = (x > 0 && !mask[p - 1])
      || (x + 1 < w && !mask[p + 1])
      || (p >= w && !mask[p - w])
      || (p + w < n && !mask[p + w]);
    if (isEdge) {
      queue[tail++] = p;
      depth[p] = 1;
    }
  }

  // First extend into the unobstructed strip between lines and sheet edges.
  let eHead = 0;
  const edgeQueue = new Int32Array(n);
  let eTail = 0;
  for (let i = 0; i < tail; i++) {
    edgeQueue[eTail++] = queue[i];
  }
  while (eHead < eTail) {
    const p = edgeQueue[eHead++];
    const px = p % w;
    const py = (p - px) / w;
    const tryEdge = (q: number, qx: number, qy: number): void => {
      if (mask[q] || distance[q] > threshold) return;
      const toBorder = Math.min(qx, qy, w - 1 - qx, h - 1 - qy);
      if (toBorder < toWall[q]) {
        mask[q] = 1;
        edgeQueue[eTail++] = q;
        queue[tail++] = q;
        depth[q] = 1;
      }
    };
    if (px > 0) tryEdge(p - 1, px - 1, py);
    if (px + 1 < w) tryEdge(p + 1, px + 1, py);
    if (py > 0) tryEdge(p - w, px, py - 1);
    if (py + 1 < h) tryEdge(p + w, px, py + 1);
  }

  // Then regrow by `ceil(reach) + 1` 8-connected steps against the real wall.
  const maxSteps = Math.ceil(reach) + 1;
  while (head < tail) {
    const p = queue[head++];
    const step = depth[p];
    if (step > maxSteps) continue;
    const px = p % w;
    const py = (p - px) / w;
    const y0 = py > 0 ? py - 1 : 0;
    const y1 = py + 1 < h ? py + 1 : h - 1;
    const x0 = px > 0 ? px - 1 : 0;
    const x1 = px + 1 < w ? px + 1 : w - 1;
    for (let qy = y0; qy <= y1; qy++) {
      const row = qy * w;
      for (let qx = x0; qx <= x1; qx++) {
        const q = row + qx;
        if (!mask[q] && distance[q] <= threshold) {
          mask[q] = 1;
          depth[q] = step + 1;
          queue[tail++] = q;
        }
      }
    }
  }
  return mask;
}

/**
 * Computes the connected pixel mask for the given tolerance (0..100%).
 */
export function computeRasterFillMask(field: RasterFillField, tolerance: number): Uint8Array {
  const clamped = Math.min(100, Math.max(0, tolerance));
  const threshold = Math.round((clamped * 255) / 100);
  if (field.gap > 0 && field.seedAlpha === 0) {
    return gapClosingFlood(field.distance, field.width, field.height, field.seedX, field.seedY, threshold, field.gap);
  }
  return scanlineFlood(field.distance, field.width, field.height, field.seedX, field.seedY, threshold);
}

/**
 * Composites opaque `fillRgba` behind an existing pixel (`destination-over`).
 * Opaque pixels remain untouched; transparent pixels take `fillRgba`;
 * semi-transparent anti-aliased stroke edges blend smoothly with zero halo.
 */
function paintBehind(
  out: Uint8ClampedArray,
  offset: number,
  fr: number,
  fg: number,
  fb: number,
  fa: number,
): boolean {
  const dstA = out[offset + 3];
  if (dstA === 255) return false;
  if (dstA === 0) {
    out[offset] = fr;
    out[offset + 1] = fg;
    out[offset + 2] = fb;
    out[offset + 3] = fa;
    return true;
  }
  const inv = 255 - dstA;
  const nr = (out[offset] * dstA + fr * inv + 127) / 255 | 0;
  const ng = (out[offset + 1] * dstA + fg * inv + 127) / 255 | 0;
  const nb = (out[offset + 2] * dstA + fb * inv + 127) / 255 | 0;
  const na = dstA + ((fa * inv + 127) / 255 | 0);
  if (nr === out[offset] && ng === out[offset + 1] && nb === out[offset + 2] && na === dstA) {
    return false;
  }
  out[offset] = nr;
  out[offset + 1] = ng;
  out[offset + 2] = nb;
  out[offset + 3] = na;
  return true;
}

/**
 * Applies a flood mask onto a copy of `target` RGBA pixels.
 * - Filling empty/transparent space uses destination-over inside the mask AND on
 *   the 1px rim of semi-transparent anti-aliased edges from `source` (no halo!).
 * - Recoloring painted regions replaces matched pixels directly.
 */
export function applyRasterFillMask(
  source: Uint8ClampedArray,
  target: Uint8ClampedArray,
  mask: Uint8Array,
  width: number,
  height: number,
  fillRgba: readonly [number, number, number, number],
  seedAlpha: number,
): RasterFillResult {
  const out = new Uint8ClampedArray(target);
  const [fr, fg, fb, fa] = fillRgba;
  const total = width * height;
  let changed = false;
  let minX = width, minY = height, maxX = -1, maxY = -1;

  const mark = (p: number): void => {
    changed = true;
    const x = p % width;
    const y = (p - x) / width;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  if (seedAlpha === 0) {
    for (let p = 0; p < total; p++) {
      if (!mask[p]) continue;
      if (paintBehind(out, p * 4, fr, fg, fb, fa)) {
        mark(p);
      }
    }
    // Tuck 1px behind semi-transparent anti-aliased edges bordering the mask
    // so brush/pen outlines stay crisp with zero white or transparent fringe.
    for (let p = 0; p < total; p++) {
      if (mask[p]) continue;
      const srcA = source[p * 4 + 3];
      if (srcA === 0 || srcA === 255) continue;
      const x = p % width;
      const touchesMask = (x > 0 && mask[p - 1] === 1)
        || (x + 1 < width && mask[p + 1] === 1)
        || (p >= width && mask[p - width] === 1)
        || (p + width < total && mask[p + width] === 1);
      if (touchesMask && paintBehind(out, p * 4, fr, fg, fb, fa)) {
        mark(p);
      }
    }
  } else {
    for (let p = 0; p < total; p++) {
      if (!mask[p]) continue;
      const i = p * 4;
      if (out[i] !== fr || out[i + 1] !== fg || out[i + 2] !== fb || out[i + 3] !== fa) {
        out[i] = fr;
        out[i + 1] = fg;
        out[i + 2] = fb;
        out[i + 3] = fa;
        mark(p);
      }
    }
    // When referencing the whole canvas, a previous fill tucked 1px beneath an
    // upper layer's anti-aliased lineart shares its exact target pixel colour
    // with the neighbouring interior pixel even though the composite is darker.
    if (source !== target) {
      const sameTarget = (a: number, b: number): boolean => {
        const ai = a * 4, bi = b * 4;
        return target[ai + 3] > 0
          && target[ai] === target[bi]
          && target[ai + 1] === target[bi + 1]
          && target[ai + 2] === target[bi + 2]
          && target[ai + 3] === target[bi + 3];
      };
      for (let p = 0; p < total; p++) {
        if (mask[p]) continue;
        const x = p % width;
        const match = (x > 0 && mask[p - 1] === 1 && sameTarget(p, p - 1))
          || (x + 1 < width && mask[p + 1] === 1 && sameTarget(p, p + 1))
          || (p >= width && mask[p - width] === 1 && sameTarget(p, p - width))
          || (p + width < total && mask[p + width] === 1 && sameTarget(p, p + width));
        if (!match) continue;
        const i = p * 4;
        if (out[i] !== fr || out[i + 1] !== fg || out[i + 2] !== fb || out[i + 3] !== fa) {
          out[i] = fr;
          out[i + 1] = fg;
          out[i + 2] = fb;
          out[i + 3] = fa;
          mark(p);
        }
      }
    }
  }

  return {
    pixels: out,
    changed,
    bounds: changed ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
  };
}

/**
 * Maps horizontal drag distance while holding the raster fill tool to a live
 * tolerance percentage (0..100), matching Procreate Dreams ColorDrop Threshold.
 */
export function toleranceFromDrag(baseTolerance: number, deltaX: number, sweepPx = 240): number {
  return Math.min(100, Math.max(0, Math.round(baseTolerance + (deltaX / sweepPx) * 100)));
}
