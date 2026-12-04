import type { DabCanvasTarget } from './renderer';

type Canvas = HTMLCanvasElement | OffscreenCanvas;
type PixelReader = Pick<DabCanvasTarget, 'canvas' | 'getImageData'>;
type ReadbackMode = 'direct' | 'opaque' | 'blocked';
const TILE_SIDE = 256;
let mode: ReadbackMode | undefined;
let scratch: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

function isCanvas(canvas: PixelReader['canvas']): canvas is Canvas {
  return (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas)
    || (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement);
}

function makeContext(width: number, height: number, alpha: boolean) {
  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height });
  return canvas.getContext('2d', { alpha, willReadFrequently: true }) as
    CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
}

/** Detect large errors rather than treating ordinary 8-bit rounding as corruption. */
function probeReadback(): ReadbackMode {
  const side = 144;
  const ctx = makeContext(side, side, true);
  if (!ctx) return 'blocked';
  const sample = ctx.createImageData(side, side);
  for (let i = 0; i < sample.data.length; i += 4) {
    sample.data[i] = 255;
    sample.data[i + 3] = 32 + (i / 4 % 200);
  }
  ctx.putImageData(sample, 0, 0);
  const read = ctx.getImageData(0, 0, side, side).data;
  let corrupt = 0;
  for (let i = 0; i < read.length; i += 4) {
    if (Math.abs(sample.data[i + 3] - read[i + 3]) > 2
      || read[i] < 224 || read[i + 1] > 32 || read[i + 2] > 32) corrupt++;
  }
  if (corrupt > side * side / 4) return 'blocked';
  return corrupt > 0 ? 'opaque' : 'direct';
}

export function canPreviewBlur(): boolean {
  if (mode === undefined) {
    try {
      mode = probeReadback();
    } catch {
      mode = 'blocked';
    }
  }
  return mode !== 'blocked';
}

/**
 * Read the layer over opaque black and white when translucent readback wraps
 * saturated channels. Over black we get premultiplied color. The difference
 * between white and black gives transparency. The browser still controls
 * extraction and can still perturb the opaque samples by a small amount.
 */
export function readBlurPixels(
  ctx: PixelReader, x: number, y: number, width: number, height: number,
): ImageData | null {
  if (!ctx.getImageData) return null;
  if (!isCanvas(ctx.canvas)) return ctx.getImageData(x, y, width, height);
  if (!canPreviewBlur()) return null;
  if (mode === 'direct') return ctx.getImageData(x, y, width, height);

  scratch ??= makeContext(TILE_SIDE * 2, TILE_SIDE, false);
  if (!scratch) return null;
  const result = scratch.createImageData(width, height);
  for (let top = 0; top < height; top += TILE_SIDE) {
    const h = Math.min(height - top, TILE_SIDE);
    for (let left = 0; left < width; left += TILE_SIDE) {
      const w = Math.min(width - left, TILE_SIDE);
      scratch.fillStyle = '#000';
      scratch.fillRect(0, 0, w, h);
      scratch.fillStyle = '#fff';
      scratch.fillRect(w, 0, w, h);
      scratch.drawImage(ctx.canvas, x + left, y + top, w, h, 0, 0, w, h);
      scratch.drawImage(ctx.canvas, x + left, y + top, w, h, w, 0, w, h);
      const bytes = scratch.getImageData(0, 0, w * 2, h).data;
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const black = (row * w * 2 + col) * 4;
          const white = black + w * 4;
          const r = bytes[white] - bytes[black];
          const g = bytes[white + 1] - bytes[black + 1];
          const b = bytes[white + 2] - bytes[black + 2];
          // A perturbed channel must not change the opacity of the whole pixel.
          const transparency = r + g + b - Math.min(r, g, b) - Math.max(r, g, b);
          const alpha = Math.max(0, Math.min(255, 255 - transparency));
          if (alpha === 0) continue;
          const dst = ((top + row) * width + left + col) * 4;
          const inverse = 255 / alpha;
          result.data[dst] = bytes[black] * inverse;
          result.data[dst + 1] = bytes[black + 1] * inverse;
          result.data[dst + 2] = bytes[black + 2] * inverse;
          result.data[dst + 3] = alpha;
        }
      }
    }
  }
  return result;
}
