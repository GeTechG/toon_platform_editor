import type { Cell, Layer } from '../format/types';
import { resolveCell } from '../model/cells';
import type { TileWorkingSurface } from './raster-tile-surface';

export interface ActiveStudioRasterSurface {
  readonly row: Layer;
  readonly frame: number;
  readonly ownedCell: Cell;
  readonly surface: TileWorkingSurface;
  readonly version: number;
}

const listeners = new Set<() => void>();

/**
 * Lightweight studio registry exposing the single currently mounted
 * `TileWorkingSurface` to `LayerThumb.svelte` (mirroring `studio-cells.ts`),
 * so timeline thumbnails draw the live surface directly without async decode.
 */
export const studioRasterSurface: {
  current: ActiveStudioRasterSurface | undefined;
  getFor(row: Layer | undefined, frameIndex: number): TileWorkingSurface | undefined;
  subscribe(listener: () => void): () => void;
  notify(): void;
} = {
  current: undefined,
  getFor(row, frameIndex) {
    const active = this.current;
    if (!active || !row || active.row !== row || active.surface.disposed) return undefined;
    if (active.frame < 0 || active.frame >= row.frames.length || row.frames[active.frame] !== active.ownedCell) {
      return undefined;
    }
    if (active.frame === frameIndex) return active.surface;
    // Also match continuation frames that resolve to the active materialized owned cell.
    if (active.ownedCell !== null && frameIndex > active.frame && frameIndex < row.frames.length && row.frames[frameIndex] === null) {
      const shown = resolveCell(row, frameIndex);
      if (shown === active.ownedCell) return active.surface;
    }
    return undefined;
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  notify() {
    for (const listener of listeners) listener();
  },
};
