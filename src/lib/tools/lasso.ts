/**
 * The lasso and the transform session it opens (toonio.bundle.js `Lasso`):
 * Q takes the whole frame on every selected layer, its bounding box gets the
 * eight handles, and every drag, field and hotkey accumulates into one set of
 * parameters. Nothing is written to the document until the session is
 * applied, so Esc is free and Enter is a single undo step.
 *
 * Pure data and pure functions — the Svelte components only hold the session
 * and draw it.
 */

import type { Box, Matrix } from '../model/geom';
import { transformMatrix } from '../model/geom';
import { FIXED_POINT_SCALE } from '../format/constants';
import type { ToolDescriptor } from '../format/types';
import { cutStroke, type CutPolicy, type CutRegion, type ErasableStroke } from './mega-eraser';

export interface SelectableStroke {
  points: readonly number[];
}

/** What the transform window edits: one accumulated transform of the selection. */
export interface TransformSession {
  dx: number;
  dy: number;
  /** Degrees, clockwise on screen. */
  rotate: number;
  scaleX: number;
  scaleY: number;
  /** Rotation origin offset from the centre, in the displayed frame's unturned axes. */
  originX?: number;
  originY?: number;
}

export const EMPTY_TRANSFORM: TransformSession = { dx: 0, dy: 0, rotate: 0, scaleX: 1, scaleY: 1 };

// Orbiting the origin can leave a floating-point remainder far below the document grid.
const PLACEMENT_EPSILON = 1e-7;

/** Whether two sessions put the selection in the same place. */
export function samePlacement(a: TransformSession, b: TransformSession): boolean {
  return Math.abs(a.dx - b.dx) < PLACEMENT_EPSILON && Math.abs(a.dy - b.dy) < PLACEMENT_EPSILON
    && a.rotate === b.rotate
    && a.scaleX === b.scaleX && a.scaleY === b.scaleY;
}

export function sameSession(a: TransformSession, b: TransformSession): boolean {
  return samePlacement(a, b)
    && (a.originX ?? 0) === (b.originX ?? 0) && (a.originY ?? 0) === (b.originY ?? 0);
}

/** What the pointer is over: which handle, the body, the turning ring, or nothing. */
export type HitMode =
  | 'move'
  | 'rotate'
  | 'origin'
  | 'scale-u'
  | 'scale-d'
  | 'scale-l'
  | 'scale-r'
  | 'scale-ul'
  | 'scale-ur'
  | 'scale-dl'
  | 'scale-dr'
  | 'none';

/**
 * Reference nudge steps: arrows 1 px (shift 10), Q/W 1° (shift 15°), +/- 1%
 * (shift 5%). A pixel of the sheet, the one the brush is measured in — the
 * session counts document units, an eighth of it, and a step of one unit
 * moved nothing anyone could see.
 */
const MOVE_STEP = FIXED_POINT_SCALE;
const MOVE_STEP_SHIFT = 10 * FIXED_POINT_SCALE;
const ROTATE_STEP = 1;
const ROTATE_STEP_SHIFT = 15;
const SCALE_STEP = 0.01;
const SCALE_STEP_SHIFT = 0.05;
/** A selection scaled to nothing can never be grown back, so it never gets there. */
const SCALE_MIN = 0.01;
/** Reference hit thresholds, in screen pixels: handles, and the ring outside a corner. */
const HANDLE_PX = 10;
const ORIGIN_PX = 8;
const ROTATE_PX = 50;
/** Ctrl while turning snaps to this many degrees. */
const ROTATE_SNAP = 15;

/**
 * Axis-aligned box around the chosen strokes (null indices = all); null when
 * empty. `reach` is how far a stroke's marks run past its points to the right
 * and down — a stamped cell is laid from its corner, and the box has to hold
 * the whole cell for the handles to sit on it and the turn to be about its
 * middle.
 */
export function selectionBounds<S extends SelectableStroke>(
  strokes: readonly S[],
  indices: readonly number[] | null = null,
  reach: (stroke: S) => number = () => 0,
): Box | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const index of indices ?? strokes.map((_, i) => i)) {
    const stroke = strokes[index];
    if (!stroke) {
      continue;
    }
    const far = reach(stroke);
    for (let i = 0; i < stroke.points.length; i += 2) {
      minX = Math.min(minX, stroke.points[i]);
      maxX = Math.max(maxX, stroke.points[i] + far);
      minY = Math.min(minY, stroke.points[i + 1]);
      maxY = Math.max(maxY, stroke.points[i + 1] + far);
    }
  }
  if (minX === Infinity) {
    return null;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** The session as an affine transform about the centre of the selection box. */
export function sessionMatrix(session: TransformSession, box: Box): Matrix {
  return transformMatrix(session, box.x + box.width / 2, box.y + box.height / 2);
}

/**
 * Whether the session only moves the selection — shifts, turns, mirrors. A
 * line's smoothing and its pressure outline are then the outline of the moved
 * points, so the canvas draws the paths it already has under the session's
 * matrix; a scale would stretch the width with the points.
 */
export function keepsShape(session: TransformSession): boolean {
  return Math.abs(session.scaleX) === 1 && Math.abs(session.scaleY) === 1;
}

/**
 * Factor the stroke width is multiplied by when "change width with scale" is
 * on: the smaller of the axis scales, unsigned — a mirror does not thin a
 * line, and a stretch on one axis alone does not fatten it (`tools.js:1861`).
 */
export function sessionWidthScale(session: TransformSession): number {
  return Math.min(Math.abs(session.scaleX), Math.abs(session.scaleY));
}

/** Where the frame sits now: its centre and half-extents after the session. */
function frameGeometry(box: Box, session: TransformSession) {
  return {
    cx: box.x + box.width / 2 + session.dx,
    cy: box.y + box.height / 2 + session.dy,
    hw: Math.abs((box.width / 2) * session.scaleX),
    hh: Math.abs((box.height / 2) * session.scaleY),
  };
}

/** A document point in the frame's own coordinates — centred and un-turned. */
function toLocal(x: number, y: number, cx: number, cy: number, rotate: number): [number, number] {
  const a = (-rotate * Math.PI) / 180;
  const dx = x - cx;
  const dy = y - cy;
  return [dx * Math.cos(a) - dy * Math.sin(a), dx * Math.sin(a) + dy * Math.cos(a)];
}

/**
 * What a press at (x, y) would do. `zoom` is screen pixels per document unit,
 * so the reference's 10 px handles and 50 px turning ring stay the same size
 * on screen at any magnification. The origin can also be grabbed beyond the
 * frame. When the whole frame is tiny, keep its centre available to move it.
 */
export function hitMode(
  x: number,
  y: number,
  box: Box,
  session: TransformSession,
  zoom: number,
): HitMode {
  const { cx, cy, hw, hh } = frameGeometry(box, session);
  const [ox, oy] = sessionOrigin(box, session);
  const handle = HANDLE_PX / zoom;
  const originRadius = ORIGIN_PX / zoom;
  if (Math.hypot(x - ox, y - oy) <= originRadius) {
    const smallFrame = hw <= handle + originRadius && hh <= handle + originRadius;
    return smallFrame && Math.hypot(x - cx, y - cy) <= originRadius / 2 ? 'move' : 'origin';
  }
  const [lx, ly] = toLocal(x, y, cx, cy, session.rotate);
  if (Math.abs(lx) <= hw + handle && Math.abs(ly) <= hh + handle) {
    // A side with no extent has nothing to scale, and a frame thinner than
    // two handles would be all handle: there the body wins inside the frame
    // and the handle is reached from just outside it. Without this a straight
    // line or a dot could not be dragged at all.
    const sidesY = box.height > 0 && !(hh < handle && Math.abs(ly) <= hh);
    const sidesX = box.width > 0 && !(hw < handle && Math.abs(lx) <= hw);
    const u = sidesY && Math.abs(ly + hh) <= handle;
    const d = sidesY && Math.abs(ly - hh) <= handle;
    const l = sidesX && Math.abs(lx + hw) <= handle;
    const r = sidesX && Math.abs(lx - hw) <= handle;
    // Both bands of a thin frame overlap outside it: the side the press is on.
    const vertical = u && d ? (ly < 0 ? 'u' : 'd') : u ? 'u' : d ? 'd' : '';
    const horizontal = l && r ? (lx < 0 ? 'l' : 'r') : l ? 'l' : r ? 'r' : '';
    return vertical || horizontal
      ? (`scale-${vertical}${horizontal}` as HitMode)
      : 'move';
  }
  const corner = Math.hypot(Math.abs(lx) - hw, Math.abs(ly) - hh);
  return corner <= ROTATE_PX / zoom ? 'rotate' : 'none';
}

/**
 * The body dragged from `start` to `pos`. With shift the first dominant move
 * picks an axis and the drag stays on it until shift is let go; `axis` is
 * that lock, handed back for the next move.
 */
export function movedBy(
  base: TransformSession,
  start: { x: number; y: number },
  pos: { x: number; y: number },
  shift: boolean,
  axis: 'x' | 'y' | null,
): { session: TransformSession; axis: 'x' | 'y' | null } {
  let dx = pos.x - start.x;
  let dy = pos.y - start.y;
  let lock = shift ? axis : null;
  if (shift) {
    if (!lock && (dx !== 0 || dy !== 0)) {
      lock = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
    }
    if (lock === 'x') {
      dy = 0;
    } else if (lock === 'y') {
      dx = 0;
    }
  }
  return { session: { ...base, dx: base.dx + dx, dy: base.dy + dy }, axis: lock };
}

/** The rotation origin in document coordinates, after moving and turning the frame. */
export function sessionOrigin(box: Box, session: TransformSession): [number, number] {
  const { cx, cy } = frameGeometry(box, session);
  const [x, y] = toLocal(session.originX ?? 0, session.originY ?? 0, 0, 0, -session.rotate);
  return [cx + x, cy + y];
}

/** Drag the origin along the pointer without changing the artwork's placement. */
export function moveOriginBy(
  base: TransformSession,
  start: { x: number; y: number },
  pos: { x: number; y: number },
): TransformSession {
  const [x, y] = toLocal(pos.x, pos.y, start.x, start.y, base.rotate);
  return { ...base, originX: (base.originX ?? 0) + x, originY: (base.originY ?? 0) + y };
}

/** Turn the frame and move its centre so the rotation origin stays under the same point. */
export function withRotation(base: TransformSession, rotate: number): TransformSession {
  const x = base.originX ?? 0;
  const y = base.originY ?? 0;
  if (x === 0 && y === 0) return { ...base, rotate };
  const [fromX, fromY] = toLocal(x, y, 0, 0, -base.rotate);
  const [toX, toY] = toLocal(x, y, 0, 0, -rotate);
  return { ...base, rotate, dx: base.dx + (fromX - toX), dy: base.dy + (fromY - toY) };
}

/** The angle the pointer swept about the rotation origin; ctrl snaps it to 15°. */
export function rotatedTo(
  base: TransformSession,
  box: Box,
  start: { x: number; y: number },
  pos: { x: number; y: number },
  ctrl: boolean,
): TransformSession {
  const [cx, cy] = sessionOrigin(box, base);
  const swept =
    Math.atan2(pos.y - cy, pos.x - cx) - Math.atan2(start.y - cy, start.x - cx);
  const rotate = base.rotate + (swept * 180) / Math.PI;
  return withRotation(base, ctrl ? ROTATE_SNAP * Math.trunc(rotate / ROTATE_SNAP) : rotate);
}

/**
 * A handle dragged from `start` to `pos`. The pointer is un-turned into the
 * frame's coordinates first, so a handle on a rotated selection still scales
 * along the selection's own axes; the travel counts double because the
 * opposite side moves too. Shift on a corner keeps the ratio the drag began
 * with.
 */
export function scaledBy(
  base: TransformSession,
  box: Box,
  mode: HitMode,
  start: { x: number; y: number },
  pos: { x: number; y: number },
  shift: boolean,
): TransformSession {
  const suffix = mode.startsWith('scale-') ? mode.slice(6) : '';
  const signX = suffix.includes('l') ? -1 : suffix.includes('r') ? 1 : 0;
  const signY = suffix.includes('u') ? -1 : suffix.includes('d') ? 1 : 0;
  const { cx, cy } = frameGeometry(box, base);
  const [sx, sy] = toLocal(start.x, start.y, cx, cy, base.rotate);
  const [px, py] = toLocal(pos.x, pos.y, cx, cy, base.rotate);
  let scaleX = base.scaleX;
  let scaleY = base.scaleY;
  // A selection with no extent on an axis cannot be scaled along it. A
  // mirrored axis grows the other way: its handle stays where it was, and
  // outward travel added to a negative scale shrank the selection.
  if (signX && box.width > 0) {
    scaleX = base.scaleX + (Math.sign(base.scaleX) * (px - sx) * 2 * signX) / box.width;
  }
  if (signY && box.height > 0) {
    scaleY = base.scaleY + (Math.sign(base.scaleY) * (py - sy) * 2 * signY) / box.height;
  }
  if (shift && signX && signY && base.scaleX !== 0) {
    scaleY = scaleX * (base.scaleY / base.scaleX);
  }
  // Crossing the centre mirrors; stopping on it would flatten for good.
  return { ...base, scaleX: atLeastMin(scaleX, base.scaleX), scaleY: atLeastMin(scaleY, base.scaleY) };
}

/**
 * A scale typed into the window, in percent. It stops at the same 1 % floor
 * the keys stop at, sign kept: a typed 0 flattened the selection to a line
 * that nothing could grow back once applied. NaN (an unfinished field) passes.
 */
export function scaleFromField(percent: number): number {
  return atLeastMin(percent / 100);
}

/** A scale kept off zero by the 1 % floor, its sign kept (or `from`'s, at zero). */
function atLeastMin(scale: number, from = 1): number {
  if (Math.abs(scale) >= SCALE_MIN || Number.isNaN(scale)) {
    return scale;
  }
  return (scale < 0 || (scale === 0 && from < 0)) ? -SCALE_MIN : SCALE_MIN;
}

/** One keyboard step: arrows move, Q/W rotate, +/- scale. */
export function nudged(
  session: TransformSession,
  what: 'move' | 'rotate' | 'scale',
  dir: 1 | -1,
  shift: boolean,
  axis: 'x' | 'y' = 'x',
): TransformSession {
  switch (what) {
    case 'move': {
      const step = dir * (shift ? MOVE_STEP_SHIFT : MOVE_STEP);
      return axis === 'x' ? { ...session, dx: session.dx + step } : { ...session, dy: session.dy + step };
    }
    case 'rotate':
      return withRotation(session, session.rotate + dir * (shift ? ROTATE_STEP_SHIFT : ROTATE_STEP));
    case 'scale': {
      // The reference steps the larger axis and drags the other along in
      // proportion, so 200/100 % plus one step is 201/100.5 %.
      const step = dir * (shift ? SCALE_STEP_SHIFT : SCALE_STEP);
      const major = Math.max(Math.abs(session.scaleX), Math.abs(session.scaleY));
      if (major <= 0) {
        return session;
      }
      const factor = Math.max(SCALE_MIN, major + step) / major;
      return { ...session, scaleX: session.scaleX * factor, scaleY: session.scaleY * factor };
    }
  }
}

/** A cell as the loop left it: every stroke cut at the loop, and which pieces lie inside. */
export interface LassoCut {
  strokes: ErasableStroke[];
  /** The pieces inside the loop — the ones the transform moves. */
  indices: number[];
}

/** How finely a stroke is looked along for the loop's edge: half a sheet pixel. */
const LOOP_STEP = FIXED_POINT_SCALE;

export type SelectionMode = 'freehand' | 'rect' | 'ellipse';

export interface SelectionAdjustment {
  operation: 'add' | 'subtract';
  loop: readonly number[];
}

export function selectionLoopBounds(loop: readonly number[], adjustments: readonly SelectionAdjustment[] = []): Box {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (points: readonly number[]) => {
    for (let i = 0; i < points.length; i += 2) {
      minX = Math.min(minX, points[i]);
      maxX = Math.max(maxX, points[i]);
      minY = Math.min(minY, points[i + 1]);
      maxY = Math.max(maxY, points[i + 1]);
    }
  };
  include(loop);
  for (const adjustment of adjustments) {
    if (adjustment.operation === 'add') include(adjustment.loop);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** The closed loop as an even-odd region, so a figure of eight has two halves. */
function loopRegion(loop: readonly number[]): CutRegion {
  const { x: minX, y: minY, width, height } = selectionLoopBounds(loop);
  const maxX = minX + width;
  const maxY = minY + height;
  return {
    radius: LOOP_STEP,
    contains(x, y) {
      if (x < minX || x > maxX || y < minY || y > maxY) {
        return false;
      }
      let within = false;
      for (let i = 0, j = loop.length - 2; i < loop.length; j = i, i += 2) {
        const yi = loop[i + 1];
        const yj = loop[j + 1];
        if ((yi > y) !== (yj > y) && x < loop[i] + ((y - yi) * (loop[j] - loop[i])) / (yj - yi)) {
          within = !within;
        }
      }
      return within;
    },
  };
}

/**
 * The lasso proper: a loop drawn over a cell cuts every stroke it crosses at
 * its edge, the way the mega eraser cuts — each primitive by its own rule —
 * and the pieces inside are the selection. A piece stays where its stroke
 * was in the drawing order, erasers included, so nothing changes until the
 * selection is moved. Null when the loop holds nothing.
 *
 * ponytail: every stroke of the cell is sampled against the whole loop, twice
 * (what is outside, what is inside). A release over a very full frame is a
 * fraction of a second; a grid over the loop's segments if it ever shows.
 */
export function lassoCut(
  strokes: readonly ErasableStroke[],
  loop: readonly number[],
  tools?: readonly ToolDescriptor[],
  cutOf?: (tool: ToolDescriptor) => CutPolicy | undefined,
  adjustments: readonly SelectionAdjustment[] = [],
): LassoCut | null {
  if (loop.length < 6) {
    return null;
  }
  const initial = loopRegion(loop);
  const edits = adjustments.map(({ operation, loop }) => ({ operation, region: loopRegion(loop) })).reverse();
  const inside: CutRegion = {
    radius: LOOP_STEP,
    contains(x, y) {
      for (const { operation, region } of edits) {
        if (region.contains(x, y)) return operation === 'add';
      }
      return initial.contains(x, y);
    },
  };
  const outside: CutRegion = { radius: LOOP_STEP, contains: (x, y) => !inside.contains(x, y) };
  const cut: LassoCut = { strokes: [], indices: [] };
  for (const stroke of strokes) {
    cut.strokes.push(...cutStroke(stroke, inside, tools, cutOf));
    for (const piece of cutStroke(stroke, outside, tools, cutOf)) {
      cut.indices.push(cut.strokes.length);
      cut.strokes.push(piece);
    }
  }
  return cut.indices.length > 0 ? cut : null;
}
