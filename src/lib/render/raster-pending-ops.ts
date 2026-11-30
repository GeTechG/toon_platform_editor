import { FIXED_POINT_SCALE } from '../format/constants';
import type { ResolvedStroke } from '../model/operations';
import { dabRangeBounds, renderDabsToCanvas2D, type DabCanvasTarget, type DabTipPixels } from '../raster-brushes/renderer';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { renderStrokesLayer, type Canvas2DLike } from './canvas2d';
import type { Viewport } from './contract';
import type { LiveIncremental, PendingLayerOp } from './frame-compose';
import { isRasterEraserTool } from './raster-paint';

/** Compact frozen raster operation queued for ordered preview on the active cell. */
export type PendingRasterOp =
  | {
      readonly kind: 'dab';
      readonly id: number;
      readonly preset: RasterBrushPresetBodyV1;
      readonly color: string;
      readonly dabs: Float32Array;
      readonly count: number;
      readonly opacity?: number;
      readonly tipPixels?: DabTipPixels;
      readonly resolveStamp?: (pipeFrame: number) => CanvasImageSource | null;
    }
  | {
      readonly kind: 'geometry';
      readonly id: number;
      readonly stroke: ResolvedStroke;
    }
  | {
      readonly kind: 'fill';
      readonly id: number;
      readonly preview: CanvasImageSource | null;
      readonly width: number;
      readonly height: number;
      readonly valid: boolean;
      /** Distinguishes queued preview (`false`) from committed accepted output (`true`) in composer cache keys. */
      readonly committed?: boolean;
      readonly revision?: number;
    };

export interface LiveDabPreviewInput {
  readonly preset: RasterBrushPresetBodyV1;
  readonly color: string;
  readonly dabs: Float32Array;
  readonly count: number;
  readonly opacity?: number;
  readonly tipPixels?: DabTipPixels;
  readonly resolveStamp?: (pipeFrame: number) => CanvasImageSource | null;
  readonly rebuildVersion?: number;
}

function viewportTransform(viewport: Viewport): { k: number; logicalScale: number; offsetX: number; offsetY: number } {
  const k = viewport.scale * viewport.dpr;
  const logicalScale = k * FIXED_POINT_SCALE;
  const offsetX = logicalScale > 0 ? ((viewport.panX ?? 0) * viewport.dpr) / logicalScale : 0;
  const offsetY = logicalScale > 0 ? ((viewport.panY ?? 0) * viewport.dpr) / logicalScale : 0;
  return { k, logicalScale, offsetX, offsetY };
}

/**
 * Translates ordered raster queue operations (`dab`, `geometry`, `fill`) into
 * tool-agnostic `PendingLayerOp` entries for `FrameComposer`.
 *
 * Enforces:
 * - `dab-erase` and `wash` strokes accumulate positive alpha in the shared
 *   `#liveMask` / `#washScratch` buffer and composite once (`destination-out`
 *   or `source-over`).
 * - `fill` preview is emitted ONLY when it is the very first pending op
 *   (`index === 0`) and its cel + reference stack validation passed (`valid`).
 */
export function buildPendingLayerOps(
  ops: readonly PendingRasterOp[],
  viewport: Viewport,
): PendingLayerOp[] {
  const { k, logicalScale, offsetX, offsetY } = viewportTransform(viewport);
  const out: PendingLayerOp[] = [];

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind === 'dab') {
      const erase = op.preset.paint.op === 'erase';
      const wash = op.preset.paint.mode === 'wash';
      if (!wash && !erase) {
        out.push({
          key: `d${op.id}:${op.count}`,
          mode: 'direct',
          paint: (ctx: Canvas2DLike) => {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            renderDabsToCanvas2D(
              ctx as unknown as DabCanvasTarget,
              op.dabs,
              0,
              op.count,
              op.preset,
              op.color,
              {
                tipPixels: op.tipPixels,
                resolveStamp: op.resolveStamp,
                maskMode: 'none',
                offsetX,
                offsetY,
                scale: logicalScale,
              },
            );
          },
        });
      } else {
        out.push({
          key: `dm${op.id}:${op.count}`,
          mode: 'masked',
          erase,
          alpha: wash ? (op.opacity ?? op.preset.paint.opacity) : 1,
          paint: (ctx: Canvas2DLike) => {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            renderDabsToCanvas2D(
              ctx as unknown as DabCanvasTarget,
              op.dabs,
              0,
              op.count,
              op.preset,
              op.color,
              {
                tipPixels: op.tipPixels,
                resolveStamp: op.resolveStamp,
                maskMode: wash ? 'wash-scratch' : 'erase-mask',
                offsetX,
                offsetY,
                scale: logicalScale,
              },
            );
          },
        });
      }
    } else if (op.kind === 'geometry') {
      const erase = isRasterEraserTool(op.stroke.tool);
      out.push({
        key: `g${op.id}`,
        mode: 'direct',
        erase,
        paint: (ctx: Canvas2DLike) => {
          renderStrokesLayer(
            { strokes: [{ points: op.stroke.points, pressure: op.stroke.pressure, tool_id: 0 }] },
            [op.stroke.tool],
            ctx,
            viewport,
          );
        },
      });
    } else if (op.kind === 'fill') {
      // Stale fill preview is held back if any pending op precedes it or validation failed.
      if (i === 0 && op.valid && op.preview) {
        const preview = op.preview;
        const { width, height } = op;
        const tag = op.committed ? 'c' : 'q';
        const rev = op.revision ?? 1;
        out.push({
          key: `f${op.id}:${tag}:${rev}`,
          mode: 'replace',
          paint: (ctx: Canvas2DLike) => {
            ctx.setTransform(k, 0, 0, k, (viewport.panX ?? 0) * viewport.dpr, (viewport.panY ?? 0) * viewport.dpr);
            ctx.drawImage(preview, 0, 0, width * FIXED_POINT_SCALE, height * FIXED_POINT_SCALE);
          },
        });
      }
    }
  }
  return out;
}

/**
 * Builds an incremental `LiveIncremental` descriptor for an active `dab` stroke
 * so `FrameComposer` only stamps newly arrived `Δdabs` each frame.
 */
export function buildLiveDabIncremental(
  input: LiveDabPreviewInput,
  viewport: Viewport,
): LiveIncremental {
  const { logicalScale, offsetX, offsetY } = viewportTransform(viewport);
  const erase = input.preset.paint.op === 'erase';
  const wash = input.preset.paint.mode === 'wash';
  return {
    count: input.count,
    rebuildVersion: input.rebuildVersion ?? 0,
    masked: wash || erase,
    erase,
    alpha: wash ? (input.opacity ?? input.preset.paint.opacity) : 1,
    dirtyRect: (fromIndex: number, toIndex: number) =>
      dabRangeBounds(input.dabs, fromIndex, toIndex, input.preset.tip, {
        offsetX,
        offsetY,
        scale: logicalScale,
        margin: 2,
      }),
    paintRange: (ctx: Canvas2DLike, fromIndex: number, toIndex: number) => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      renderDabsToCanvas2D(
        ctx as unknown as DabCanvasTarget,
        input.dabs,
        fromIndex,
        toIndex,
        input.preset,
        input.color,
        {
          tipPixels: input.tipPixels,
          resolveStamp: input.resolveStamp,
          maskMode: wash ? 'wash-scratch' : erase ? 'erase-mask' : 'none',
          offsetX,
          offsetY,
          scale: logicalScale,
        },
      );
    },
  };
}
