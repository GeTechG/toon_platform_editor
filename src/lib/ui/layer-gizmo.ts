/**
 * Pure geometry & pointer-drag math for the Animate-mode non-destructive layer
 * transform gizmo (solid frame, 8 resize handles, outer rotation ring, and
 * position-compensated pivot crosshair).
 */

import { FIXED_POINT_SCALE, KEYFRAME_SCALE_DEFAULT, KEYFRAME_SCALE_MAX, KEYFRAME_SCALE_MIN } from '../format/constants';
import type { Frame } from '../format/types';
import { applyMatrix, IDENTITY_MATRIX, type Box } from '../model/geom';
import {
  compensatePivotMove,
  layerTransformMatrix,
  type EvaluatedKeyframe,
} from '../model/keyframes';
import type { HitMode } from '../tools/lasso';

const HANDLE_PX = 10;
const ORIGIN_PX = 8;
const ROTATE_PX = 50;
const MIN_BOX_DIM = 64;
const ROTATE_SNAP_DEG = 15;

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

/** Local-space bounding box of `cell`, falling back to full sheet bounds when empty. */
export function layerGizmoBox(cell: Frame | undefined, docWidth: number, docHeight: number): Box {
  if (!cell) return { x: 0, y: 0, width: docWidth, height: docHeight };
  if (cell.raster) {
    return {
      x: cell.raster.x * FIXED_POINT_SCALE,
      y: cell.raster.y * FIXED_POINT_SCALE,
      width: Math.max(MIN_BOX_DIM, cell.raster.width * FIXED_POINT_SCALE),
      height: Math.max(MIN_BOX_DIM, cell.raster.height * FIXED_POINT_SCALE),
    };
  }
  if (cell.strokes.length === 0) {
    return { x: 0, y: 0, width: docWidth, height: docHeight };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const stroke of cell.strokes) {
    for (let i = 0; i < stroke.points.length; i += 2) {
      const px = stroke.points[i];
      const py = stroke.points[i + 1];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: docWidth, height: docHeight };
  const w = maxX - minX;
  const h = maxY - minY;
  const padX = w < MIN_BOX_DIM ? (MIN_BOX_DIM - w) / 2 : 0;
  const padY = h < MIN_BOX_DIM ? (MIN_BOX_DIM - h) / 2 : 0;
  return {
    x: minX - padX,
    y: minY - padY,
    width: Math.max(MIN_BOX_DIM, w),
    height: Math.max(MIN_BOX_DIM, h),
  };
}

/** Transformed pivot position in document units. */
export function layerGizmoPivotDoc(
  state: Pick<EvaluatedKeyframe, 'x' | 'y' | 'px' | 'py'>,
  docWidth: number,
  docHeight: number,
): [number, number] {
  return [docWidth / 2 + state.px + state.x, docHeight / 2 + state.py + state.y];
}

/** 8 handle positions (4 corners + 4 side midpoints) in transformed document units. */
export function layerGizmoHandles(
  box: Box,
  state: EvaluatedKeyframe,
  docWidth: number,
  docHeight: number,
): number[] {
  const m = layerTransformMatrix(state, docWidth, docHeight) ?? IDENTITY_MATRIX;
  const corners: [number, number][] = [
    applyMatrix(m, box.x, box.y),
    applyMatrix(m, box.x + box.width, box.y),
    applyMatrix(m, box.x + box.width, box.y + box.height),
    applyMatrix(m, box.x, box.y + box.height),
  ];
  const out: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = corners[i];
    const [bx, by] = corners[(i + 1) % 4];
    out.push(ax, ay, (ax + bx) / 2, (ay + by) / 2);
  }
  return out;
}

const HANDLE_MODES: readonly HitMode[] = [
  'scale-ul', 'scale-u', 'scale-ur', 'scale-r',
  'scale-dr', 'scale-d', 'scale-dl', 'scale-l',
];

function pointInPolygon(x: number, y: number, corners: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
    const [xi, yi] = corners[i];
    const [xj, yj] = corners[j];
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Hit-tests `(x, y)` (doc units) against pivot, 8 handles, interior, and outer corner rotation zones. */
export function hitLayerGizmo(
  x: number,
  y: number,
  box: Box,
  state: EvaluatedKeyframe,
  docWidth: number,
  docHeight: number,
  docUnitsPerCssPx: number,
): HitMode {
  const unit = Math.max(1e-4, docUnitsPerCssPx);
  const [ox, oy] = layerGizmoPivotDoc(state, docWidth, docHeight);
  if (Math.hypot(x - ox, y - oy) <= ORIGIN_PX / unit) {
    return 'origin';
  }
  const handles = layerGizmoHandles(box, state, docWidth, docHeight);
  const handleReach = HANDLE_PX / unit;
  for (let i = 0; i < 8; i++) {
    if (Math.hypot(x - handles[i * 2], y - handles[i * 2 + 1]) <= handleReach) {
      return HANDLE_MODES[i];
    }
  }
  const corners: [number, number][] = [
    [handles[0], handles[1]],
    [handles[4], handles[5]],
    [handles[8], handles[9]],
    [handles[12], handles[13]],
  ];
  if (pointInPolygon(x, y, corners)) {
    return 'move';
  }
  const rotateReach = ROTATE_PX / unit;
  for (const [cx, cy] of corners) {
    if (Math.hypot(x - cx, y - cy) <= rotateReach) {
      return 'rotate';
    }
  }
  return 'none';
}

function unrotateVector(dx: number, dy: number, degrees: number): [number, number] {
  const rad = (-degrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [cos * dx - sin * dy, sin * dx + cos * dy];
}

export function dragLayerGizmo(
  mode: HitMode,
  base: EvaluatedKeyframe,
  box: Box,
  docWidth: number,
  docHeight: number,
  start: Point2D,
  pos: Point2D,
  shiftKey: boolean,
  ctrlKey: boolean,
  lockedAxis?: 'x' | 'y',
): { patch: Partial<EvaluatedKeyframe>; axis?: 'x' | 'y' } {
  if (mode === 'move') {
    let dx = pos.x - start.x;
    let dy = pos.y - start.y;
    let axis = lockedAxis;
    if (shiftKey) {
      if (!axis && (Math.abs(dx) > 0 || Math.abs(dy) > 0)) {
        axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
      }
      if (axis === 'x') dy = 0;
      else if (axis === 'y') dx = 0;
    } else {
      axis = undefined;
    }
    return { patch: { x: Math.round(base.x + dx), y: Math.round(base.y + dy) }, axis };
  }

  const [pivotX, pivotY] = layerGizmoPivotDoc(base, docWidth, docHeight);

  if (mode === 'rotate') {
    const a0 = Math.atan2(start.y - pivotY, start.x - pivotX);
    const a1 = Math.atan2(pos.y - pivotY, pos.x - pivotX);
    let deltaDeg = ((a1 - a0) * 180) / Math.PI;
    if (deltaDeg > 180) deltaDeg -= 360;
    if (deltaDeg < -180) deltaDeg += 360;
    let nextDeg = base.r / 100 + deltaDeg;
    if (ctrlKey) nextDeg = Math.round(nextDeg / ROTATE_SNAP_DEG) * ROTATE_SNAP_DEG;
    return { patch: { r: Math.round(nextDeg * 100) } };
  }

  if (mode === 'origin') {
    // Convert screen/doc delta into layer-local pivot offset delta via inverse linear part L⁻¹.
    const ddx = pos.x - start.x;
    const ddy = pos.y - start.y;
    const [ux, uy] = unrotateVector(ddx, ddy, base.r / 100);
    const sx = base.sx / KEYFRAME_SCALE_DEFAULT;
    const sy = base.sy / KEYFRAME_SCALE_DEFAULT;
    const localDx = Math.abs(sx) > 1e-4 ? ux / sx : ux;
    const localDy = Math.abs(sy) > 1e-4 ? uy / sy : uy;
    const nextPx = base.px + localDx;
    const nextPy = base.py + localDy;
    return { patch: compensatePivotMove(base, nextPx, nextPy) };
  }

  // Scale handle drag measured radially from the layer pivot in the layer's rotated axes.
  const [s0x, s0y] = unrotateVector(start.x - pivotX, start.y - pivotY, base.r / 100);
  const [s1x, s1y] = unrotateVector(pos.x - pivotX, pos.y - pivotY, base.r / 100);
  const minRefX = Math.max(MIN_BOX_DIM / 4, box.width / 8);
  const minRefY = Math.max(MIN_BOX_DIM / 4, box.height / 8);

  const affectsX = mode === 'scale-l' || mode === 'scale-r' || mode === 'scale-ul' || mode === 'scale-ur' || mode === 'scale-dl' || mode === 'scale-dr';
  const affectsY = mode === 'scale-u' || mode === 'scale-d' || mode === 'scale-ul' || mode === 'scale-ur' || mode === 'scale-dl' || mode === 'scale-dr';

  let ratioX = 1;
  let ratioY = 1;
  if (affectsX && Math.abs(s0x) >= minRefX * 0.25) ratioX = s1x / s0x;
  if (affectsY && Math.abs(s0y) >= minRefY * 0.25) ratioY = s1y / s0y;

  if (shiftKey && affectsX && affectsY) {
    const dominant = Math.abs(ratioX - 1) >= Math.abs(ratioY - 1) ? ratioX : ratioY;
    ratioX = dominant;
    ratioY = dominant;
  }

  const clampScale = (v: number) => Math.min(KEYFRAME_SCALE_MAX, Math.max(KEYFRAME_SCALE_MIN, Math.round(v)));
  return {
    patch: {
      sx: affectsX ? clampScale(base.sx * ratioX) : base.sx,
      sy: affectsY ? clampScale(base.sy * ratioY) : base.sy,
    },
  };
}
