<script lang="ts">
  // Thumbnail of one layer's cell — the layer alone, not the composite, so a
  // layers-panel row shows what that layer contributes. Same stroke path as
  // the canvas (renderStrokesLayer), on a transparent little buffer.
  import { resolveCell } from '../model/cells';
  import type { Frame, ToonDocument } from '../format/types';
  import { renderStrokesLayer, STUDIO_PATHS, type Canvas2DLike } from '../render/canvas2d';
  import { cellStamp, fitThumb, thumbStep } from './thumb-size';
  import { studioCells } from '../render/studio-cells';
  import { studioRasterSurface } from '../render/studio-raster-surface';
  import { whenOnScreen } from './on-screen';
  import { thumbPaints } from './paint-queue';
  import { renderDensity } from './viewport';
  import { rasterImages } from '../render/raster-images';

  let {
    doc,
    layerIndex,
    frameIndex,
    maxW = 28,
    maxH = maxW,
  }: { doc: ToonDocument; layerIndex: number; frameIndex: number; maxW?: number; maxH?: number } = $props();

  let canvasEl: HTMLCanvasElement;
  // The canvas max-fitted into the frame it is given, proportions kept.
  const box = $derived(fitThumb(doc.width, doc.height, maxW, maxH));

  /**
   * The timeline is frames × layers of these, and the format allows 4096
   * frames — sixty of them already meant sixty live 2D contexts, of which a
   * screen shows about twenty. A canvas costs nothing until `getContext`; after
   * it, it is a backing store the browser keeps, and a few hundred is where one
   * starts evicting and a cheap phone starts swapping. So the context is taken
   * when the cell comes into view, and not before.
   *
   * It is not given back when the cell leaves: freeing a 2D context means
   * resizing the canvas to nothing, and the flicker of redrawing every cell on
   * every scroll costs more than the memory it returns.
   * ponytail: bounded by what was scrolled past, not by what is on screen —
   * release on exit if a very long strip ever proves it matters.
   *
   * One observer serves the whole strip (`on-screen.ts`): a pair per cell was
   * a pair per thousand cells, which is the cost the window was put here to
   * remove.
   */
  let onScreen = $state(false);
  $effect(() => {
    if (!canvasEl) {
      return;
    }
    return whenOnScreen(canvasEl, () => {
      onScreen = true;
    });
  });

  /**
   * What this thumbnail was last drawn from. A write to the document replaces
   * the whole holder, so every thumbnail on screen hears every stroke; the
   * stamp of its own cell (`cellStamp`) is what says whether it has anything
   * new to draw — H and a transform keep the cell and its count but move the
   * points.
   */
  let painted: number | undefined;
  let paintedBox = '';
  let paintedRaster: Frame['raster'];
  let paintedSurfaceVersion = -1;
  let liveSurfaceTick = $state(0);
  let hadLiveSurface = false;
  $effect(() => studioRasterSurface.subscribe(() => {
    const row = doc.layers[layerIndex];
    const hasLive = Boolean(studioRasterSurface.getFor(row, frameIndex));
    if (hasLive || hadLiveSurface) {
      hadLiveSurface = hasLive;
      liveSurfaceTick += 1;
    }
  }));
  /** The strokes on the thumbnail now: a line put at the end of them is only added. */
  let onThumb: Frame['strokes'] | null = null;

  /** This thumbnail in the queue of whole paints (`paint-queue.ts`). */
  const me = {};
  $effect(() => () => thumbPaints.cancel(me));

  type ThumbContext = Canvas2DLike & {
    clearRect(x: number, y: number, w: number, h: number): void;
    imageSmoothingQuality: string;
    drawImage(image: CanvasImageSource, x: number, y: number, w: number, h: number): void;
  };

  const context = (): ThumbContext | null => canvasEl.getContext('2d') as unknown as ThumbContext | null;

  function paintLiveSurface(ctx: ThumbContext, row: ToonDocument['layers'][number] | undefined, frame: number): boolean {
    const liveSurface = studioRasterSurface.getFor(row, frame);
    if (!liveSurface) return false;
    const liveCanvas = liveSurface.syncDisplaySurface();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
    if (liveCanvas) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(liveCanvas as CanvasImageSource, 0, 0, canvasEl.width, canvasEl.height);
    }
    return true;
  }

  /**
   * The cell drawn whole, as it is when the queue gets to it — a stroke added
   * while it waited is in it, so nothing is added on top in the meantime.
   */
  function paintWhole(): void {
    // A continuation shows the drawing it continues.
    const row = doc.layers[layerIndex];
    const cell = row && frameIndex < row.frames.length ? resolveCell(row, frameIndex) : undefined;
    const ctx = canvasEl ? context() : null;
    // Safari hands out null once the page's canvas memory is spent (a long
    // mult on an iPhone): the cell stays blank rather than the paint throwing,
    // and it is not marked painted, so the next write tries again.
    if (!cell || !ctx) {
      painted = undefined;
      return;
    }
    onThumb = cell.strokes.slice();
    const dpr = renderDensity(window.devicePixelRatio || 1);
    const viewport = { scale: box.w / doc.width, dpr };
    if (paintLiveSurface(ctx, row, frameIndex)) return;
    if (cell.raster) {
      const images = rasterImages([cell.raster], viewport);
      const draw = () => {
        const current = doc.layers[layerIndex];
        if (canvasEl && current && resolveCell(current, frameIndex) === cell && paintedBox === `${box.w}x${box.h}`) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
          renderStrokesLayer(cell, doc.tools, ctx, images.viewport);
        }
      };
      if (images.ready) draw();
      else void images.load().then(draw, () => { painted = undefined; });
      return;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
    // The canvas has the cell rasterized already: shrunk, it is the thumbnail.
    const kept = studioCells.current?.anyOf(cell, doc.tools);
    if (kept) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(kept.image, 0, 0, canvasEl.width, canvasEl.height);
      return;
    }
    renderStrokesLayer(cell, doc.tools, ctx, viewport, undefined, STUDIO_PATHS);
  }

  $effect(() => {
    void liveSurfaceTick;
    // A continuation shows the drawing it continues.
    const row = doc.layers[layerIndex];
    const cell = row && frameIndex < row.frames.length ? resolveCell(row, frameIndex) : undefined;
    if (!canvasEl || !cell || !onScreen) {
      return;
    }
    const shape = `${box.w}x${box.h}`;
    const stamp = cellStamp(cell);
    const liveSurface = studioRasterSurface.getFor(row, frameIndex);
    const surfaceVersion = liveSurface ? (studioRasterSurface.current?.version ?? liveSurface.revision) : -1;
    if (stamp === painted && shape === paintedBox && cell.raster === paintedRaster && surfaceVersion === paintedSurfaceVersion) {
      return;
    }
    const dpr = renderDensity(window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round(box.w * dpr));
    const height = Math.max(1, Math.round(box.h * dpr));
    // A resize clears the canvas: then nothing on it can be added to.
    const resized = canvasEl.width !== width || canvasEl.height !== height;
    if (resized) {
      canvasEl.width = width;
      canvasEl.height = height;
    }
    const whole = resized || shape !== paintedBox || thumbPaints.waiting(me) || cell.raster !== paintedRaster || surfaceVersion !== paintedSurfaceVersion;
    const step = whole ? { whole: true as const } : thumbStep(onThumb, cell.strokes, doc.tools);
    painted = stamp;
    paintedBox = shape;
    paintedRaster = cell.raster;
    paintedSurfaceVersion = surfaceVersion;
    if (!step.whole) {
      const ctx = context();
      if (!ctx) {
        painted = undefined;
        return;
      }
      onThumb = cell.strokes.slice();
      // A finished line costs the thumbnail that line, not the cell, and is
      // drawn at once — the hand is watching it.
      renderStrokesLayer({ strokes: cell.strokes.slice(step.from) }, doc.tools, ctx, { scale: box.w / doc.width, dpr }, undefined, STUDIO_PATHS);
      return;
    }
    // Whole, it waits its turn: a heavy draft opened puts a hundred of these
    // on screen at once, and the canvas goes first.
    thumbPaints.ask(me, paintWhole);
  });
</script>

<canvas bind:this={canvasEl} style:width="{box.w}px" style:height="{box.h}px"></canvas>

<style>
  canvas {
    display: block;
    background: var(--canvas);
  }
</style>
