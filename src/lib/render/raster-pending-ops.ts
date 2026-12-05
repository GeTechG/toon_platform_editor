import { FIXED_POINT_SCALE } from '../format/constants';
import type { ResolvedStroke } from '../model/operations';
import { releaseLiveBlurBuffer } from '../raster-brushes/blur';
import {
  dabRangeBounds,
  hasDynamicWashOpacity,
  minDabHeightPx,
  releaseMaskedLiveScratch,
  renderDabsToCanvas2D,
  type DabCanvasTarget,
  type DabTipPixels,
} from '../raster-brushes/renderer';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { renderStrokesLayer, type Canvas2DLike } from './canvas2d';
import type { Viewport } from './contract';
import type { LiveIncremental, PendingLayerOp } from './frame-compose';
import { isRasterEraserTool, type DabStrokeCommitPayload } from './raster-paint';

/** Compact frozen raster operation queued for ordered preview on the active cell. */
export type PendingRasterOp =
  | {
      readonly kind: 'dab';
      readonly id: number;
      readonly smudge?: boolean;
      readonly preset: RasterBrushPresetBodyV1;
      readonly color: string;
      readonly dabs: Float32Array;
      readonly count: number;
      readonly opacity?: number;
      readonly tipPixels?: DabTipPixels;
      readonly texturePixels?: DabTipPixels;
      readonly maskingTipPixels?: DabTipPixels;
      readonly maskingDabs?: Float32Array;
      readonly maskingCount?: number;
      readonly strokeSeed?: number;
      readonly livePreview?: DabStrokeCommitPayload['livePreview'];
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
  readonly smudge?: boolean;
  readonly preset: RasterBrushPresetBodyV1;
  readonly color: string;
  readonly dabs: Float32Array;
  readonly count: number;
  readonly opacity?: number;
  readonly tipPixels?: DabTipPixels;
  readonly texturePixels?: DabTipPixels;
  readonly maskingTipPixels?: DabTipPixels;
  readonly maskingDabs?: Float32Array;
  readonly maskingCount?: number;
  readonly strokeSeed?: number;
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
      const erase = !op.smudge && op.preset.paint.op === 'erase';
      const isCopy = !op.smudge && !erase && op.preset.paint.blendOp === 'copy';
      const wash = !op.smudge && op.preset.paint.mode === 'wash';
      const hasMasking = Boolean(op.preset.maskingBrush && op.maskingDabs && (op.maskingCount ?? 0) > 0);
      const blendOp = erase ? 'destination-out' : (op.smudge ? 'source-over' : op.preset.paint.blendOp ?? 'source-over');
      const masked = (wash || erase) && !isCopy;
      const dynamics = op.preset.dynamics;
      // At native scale with no pan, an integer crop offset does not shift dab coverage.
      const canReuseWash = masked && op.preset.paint.op === 'normal' && !hasMasking
        && logicalScale === 1 && offsetX === 0 && offsetY === 0
        && hasDynamicWashOpacity(op.preset) && op.preset.tip.kind === 'procedural'
        && op.preset.texture?.mode !== 'lightness'
        && !(dynamics?.hue || dynamics?.saturation || dynamics?.value || dynamics?.darken);
      const canReuseLive = canReuseWash || (!masked && (op.smudge || op.preset.paint.op === 'blur'));
      const fromLive = canReuseLive && op.livePreview ? {
        id: op.livePreview.id,
        incremental: buildLiveDabIncremental({ ...op, rebuildVersion: op.livePreview.rebuildVersion }, viewport),
      } : undefined;
      if (!masked) {
        out.push({
          key: `d${op.id}:${op.count}`,
          mode: 'direct',
          fromLive,
          blendOp: !isCopy && blendOp !== 'source-over' ? blendOp : undefined,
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
                smudge: op.smudge,
                tipPixels: op.tipPixels,
                texturePixels: op.texturePixels,
                maskingTipPixels: op.maskingTipPixels,
                maskingDabs: op.maskingDabs,
                maskingCount: op.maskingCount,
                washOpacityOverride: op.opacity,
                strokeSeed: op.strokeSeed,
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
          fromLive,
          erase,
          blendOp: !erase && blendOp !== 'source-over' ? blendOp : undefined,
          alpha: wash && !hasDynamicWashOpacity(op.preset) && !hasMasking ? (op.opacity ?? op.preset.paint.opacity) : 1,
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
                texturePixels: op.texturePixels,
                maskingTipPixels: op.maskingTipPixels,
                maskingDabs: op.maskingDabs,
                maskingCount: op.maskingCount,
                washOpacityOverride: op.opacity,
                strokeSeed: op.strokeSeed,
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

function unionLiveBounds(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null,
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null,
): { x: number; y: number; width: number; height: number } | null {
  if (!a && !b) return null;
  if (!a) return b ? { x: b.x, y: b.y, width: b.width, height: b.height } : null;
  if (!b) return { x: a.x, y: a.y, width: a.width, height: a.height };
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x, y, width: right - x, height: bottom - y };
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
  const erase = !input.smudge && input.preset.paint.op === 'erase';
  const blur = input.smudge || input.preset.paint.op === 'blur';
  const isCopy = !input.smudge && !erase && input.preset.paint.blendOp === 'copy';
  const wash = !input.smudge && input.preset.paint.mode === 'wash';
  const hasMaskingStream = Boolean(input.preset.maskingBrush && input.maskingDabs && (input.maskingCount ?? 0) > 0);
  const useMaskedBuffer = !input.smudge && (wash || erase || hasMaskingStream) && !isCopy;
  const blendOp = !input.smudge && !erase && !isCopy && input.preset.paint.blendOp && input.preset.paint.blendOp !== 'source-over'
    ? input.preset.paint.blendOp
    : undefined;
  // Additional mask dabs can change the coverage of earlier blur dabs. Replay
  // those from the base pixels, just as for a masked or wash stroke in copy mode.
  const needsFullResetPerGrowth = (isCopy && (wash || hasMaskingStream)) || (input.smudge && hasMaskingStream);
  const rebuildVersion = needsFullResetPerGrowth
    ? (((input.rebuildVersion ?? 0) * 1000003) ^ Math.imul(input.count, 65537) ^ (input.maskingCount ?? 0)) >>> 0
    : (input.rebuildVersion ?? 0);
  const maskMode = !useMaskedBuffer
    ? 'none'
    : (hasMaskingStream ? 'stroke-scratch' : (wash ? 'wash-scratch' : 'erase-mask'));
  return {
    count: input.count,
    secondaryCount: hasMaskingStream ? (input.maskingCount ?? 0) : undefined,
    rebuildVersion,
    masked: useMaskedBuffer,
    erase,
    blendOp,
    alpha: useMaskedBuffer && wash && !hasDynamicWashOpacity(input.preset) && !hasMaskingStream
      ? (input.opacity ?? input.preset.paint.opacity)
      : 1,
    dirtyRect: (fromIndex: number, toIndex: number, fromSecondaryIndex?: number, toSecondaryIndex?: number) => {
      const primaryBounds = dabRangeBounds(input.dabs, fromIndex, toIndex, input.preset.tip, {
        offsetX,
        offsetY,
        scale: logicalScale,
        margin: 2,
        minHeightPx: minDabHeightPx(input.preset),
      });
      const maskBounds = hasMaskingStream && input.maskingDabs
        ? dabRangeBounds(
            input.maskingDabs,
            fromSecondaryIndex ?? 0,
            toSecondaryIndex ?? (input.maskingCount ?? 0),
            (input.preset.maskingBrush!.preset as RasterBrushPresetBodyV1).tip,
            { offsetX, offsetY, scale: logicalScale, margin: 2 },
          )
        : null;
      return unionLiveBounds(primaryBounds, maskBounds);
    },
    paintRange: (
      ctx: Canvas2DLike,
      fromIndex: number,
      toIndex: number,
      fromSecondaryIndex?: number,
      toSecondaryIndex?: number,
    ) => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      renderDabsToCanvas2D(
        ctx as unknown as DabCanvasTarget,
        input.dabs,
        fromIndex,
        toIndex,
        input.preset,
        input.color,
        {
          smudge: input.smudge,
          tipPixels: input.tipPixels,
          texturePixels: input.texturePixels,
          maskingTipPixels: input.maskingTipPixels,
          maskingDabs: input.maskingDabs,
          maskingCount: toSecondaryIndex ?? input.maskingCount,
          fromMaskingIndex: fromSecondaryIndex ?? 0,
          washOpacityOverride: input.opacity,
          strokeSeed: input.strokeSeed,
          resolveStamp: input.resolveStamp,
          maskMode,
          retainBlurWork: blur,
          retainWashOpacity: wash,
          offsetX,
          offsetY,
          scale: logicalScale,
        },
      );
    },
    dispose: blur ? releaseLiveBlurBuffer : (hasMaskingStream ? releaseMaskedLiveScratch : undefined),
  };
}
