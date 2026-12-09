/**
 * Where a key's window opens (PopKey.svelte). Pure, so `bun test` runs it.
 */

export interface PlatePlace {
  x: number;
  top?: number;
  bottom?: number;
  /** The tallest the window may be drawn. */
  max: number;
}

/** The gap between a key and its window, px. */
const GAP = 6;
/** The window's edge the plate keeps clear of, px. */
const EDGE = 8;

/**
 * Under its key, right edges flush, inside the window; over it where the key
 * sits nearer the bottom (the bar dragged to a bottom row). A key in a
 * standing `column` opens beside the column instead — level with the key,
 * towards the sheet: under it the window lay over the column's other keys
 * (toonop on a desk, 2026-10-10: the brush opened over the tools).
 */
export function plateAt(
  key: { left: number; right: number; top: number; bottom: number },
  plate: { w: number; h: number },
  view: { w: number; h: number },
  column?: { left: number; right: number },
): PlatePlace {
  if (column) {
    const after = column.right + GAP;
    const x = after + plate.w <= view.w - EDGE ? after : Math.max(EDGE, column.left - GAP - plate.w);
    const top = Math.max(EDGE, Math.min(key.top, view.h - EDGE - plate.h));
    return { x, top, max: view.h - top - 14 };
  }
  const above = key.top - 14;
  const below = view.h - key.bottom - 14;
  const x = Math.max(EDGE, Math.min(key.right - plate.w, view.w - plate.w - EDGE));
  return below >= above ? { x, top: key.bottom + GAP, max: below } : { x, bottom: view.h - key.top + GAP, max: above };
}

export interface PlateBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Beside the cursor (or centred in the viewport/bounds when no pointer position is known),
 * flipping left near the right edge and clamping to stay inside the visible editor area.
 */
export function plateAtPoint(
  point: { x: number; y: number } | null,
  plate: { w: number; h: number },
  view: { w: number; h: number },
  bounds?: PlateBounds,
): PlatePlace {
  const left = bounds ? Math.max(0, bounds.left) : 0;
  const topBound = bounds ? Math.max(0, bounds.top) : 0;
  const right = bounds ? Math.min(view.w, bounds.right) : view.w;
  const bottom = bounds ? Math.min(view.h, bounds.bottom) : view.h;
  const minX = left + EDGE;
  const maxX = Math.max(minX, right - EDGE - plate.w);
  const minTop = topBound + EDGE;
  const maxTop = Math.max(minTop, bottom - EDGE - plate.h);

  if (!point) {
    const x = Math.max(minX, Math.min(maxX, Math.round((left + right - plate.w) / 2)));
    const top = Math.max(minTop, Math.min(maxTop, Math.round((topBound + bottom - plate.h) / 2)));
    return { x, top, max: Math.max(120, bottom - top - EDGE) };
  }
  const after = point.x + GAP;
  const x = after <= maxX ? Math.max(minX, after) : Math.max(minX, Math.min(maxX, point.x - GAP - plate.w));
  const top = Math.max(minTop, Math.min(point.y, maxTop));
  return { x, top, max: Math.max(120, bottom - top - EDGE) };
}
