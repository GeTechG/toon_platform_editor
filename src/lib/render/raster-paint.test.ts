import { describe, expect, test } from 'bun:test';
import { FIXED_POINT_SCALE } from '../format/constants';
import { SQUARE_STAMP, type RasterCel } from '../format/types';
import { createDocument, addLayer, addStroke, moveLayer, replaceRasterCel } from '../model/operations';
import { resolveCell } from '../model/cells';
import { DAB_FLOW, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from '../raster-brushes/interpolator';
import { resolveQueuedRasterFill, runRasterFillOffThread } from '../tools/raster-fill-runner';
import {
  alphaBounds,
  cropRgba,
  isRasterEraserTool,
  isRasterStrokeTool,
  rasterDabArea,
  rasterStrokeArea,
  readRasterFillBuffers,
} from './raster-paint';

const sheet = { width: 200, height: 100 };
const px = (n: number) => n * FIXED_POINT_SCALE;

test('reserves commit space for a blur dab that deposits paint on an empty cel', () => {
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = 10;
  dabs[DAB_Y] = 10;
  dabs[DAB_SIZE] = 8;
  dabs[DAB_OPACITY] = 1;
  dabs[DAB_FLOW] = 1;
  expect(rasterDabArea(sheet, undefined, dabs, 1, 'blur')).toBeNull();
  expect(rasterDabArea(sheet, undefined, dabs, 1, 'blur', undefined, true)).toEqual({
    x: 5, y: 5, width: 10, height: 10,
  });
});

describe('raster stroke tool classification', () => {
  test('accepts every rasterizable stroke primitive including feather, stamp, contour, and contour-eraser', () => {
    expect(isRasterStrokeTool({ kind: 'pencil', geometry: 'smooth', width: px(4), color: '#000000' })).toBe(true);
    expect(isRasterStrokeTool({ kind: 'eraser', geometry: 'smooth', width: px(4) })).toBe(true);
    expect(isRasterStrokeTool({ kind: 'feather', geometry: 'smooth', width: px(4), color: '#000000', fill: '#ff0000' })).toBe(true);
    expect(isRasterStrokeTool({ kind: 'stamp', geometry: 'line', width: px(8), color: '#000000', shape: [...SQUARE_STAMP] })).toBe(true);
    expect(isRasterStrokeTool({ kind: 'contour', geometry: 'smooth', color: '#000000' })).toBe(true);
    expect(isRasterStrokeTool({ kind: 'contour-eraser', geometry: 'smooth' })).toBe(true);
  });

  test('recognizes both eraser and contour-eraser as raster erasers', () => {
    expect(isRasterEraserTool({ kind: 'eraser', geometry: 'smooth', width: px(4) })).toBe(true);
    expect(isRasterEraserTool({ kind: 'contour-eraser', geometry: 'smooth' })).toBe(true);
    expect(isRasterEraserTool({ kind: 'pencil', geometry: 'smooth', width: px(4), color: '#000000' })).toBe(false);
    expect(isRasterEraserTool({ kind: 'feather', geometry: 'smooth', width: px(4), color: '#000000', fill: '#ff0000' })).toBe(false);
    expect(isRasterEraserTool({ kind: 'contour', geometry: 'smooth', color: '#000000' })).toBe(false);
    expect(isRasterEraserTool({ kind: 'stamp', geometry: 'line', width: px(8), color: '#000000', shape: [...SQUARE_STAMP] })).toBe(false);
  });
});

describe('rasterStrokeArea', () => {
  const prev: RasterCel = { hash: 'a'.repeat(64), x: 20, y: 20, width: 30, height: 30 };

  test('covers feather outline and fill merged with existing cel', () => {
    const area = rasterStrokeArea(sheet, prev, {
      points: [px(40), px(40), px(80), px(40), px(80), px(70)],
      tool: { kind: 'feather', geometry: 'smooth', width: px(6), color: '#111111', fill: '#ffaa00' },
    });
    expect(area).toEqual({ x: 20, y: 20, width: 69, height: 59 });
  });

  test('covers stamp (pixel) cells including full square extent', () => {
    const area = rasterStrokeArea(sheet, undefined, {
      points: [px(10), px(10), px(20), px(20)],
      tool: { kind: 'stamp', geometry: 'line', width: px(10), color: '#000000', shape: [...SQUARE_STAMP] },
    });
    expect(area).not.toBeNull();
    expect(area!.x).toBe(0);
    expect(area!.y).toBe(0);
    expect(area!.x + area!.width).toBeGreaterThanOrEqual(30);
    expect(area!.y + area!.height).toBeGreaterThanOrEqual(30);
  });

  test('treats contour-eraser as an eraser: skips empty or disjoint cels and reuses previous bounds on hit', () => {
    const eraser = {
      points: [px(30), px(30), px(40), px(40), px(30), px(40)],
      tool: { kind: 'contour-eraser' as const, geometry: 'smooth' as const },
    };
    expect(rasterStrokeArea(sheet, undefined, eraser)).toBeNull();
    expect(rasterStrokeArea(sheet, prev, {
      points: [px(100), px(10), px(110), px(10), px(110), px(20)],
      tool: { kind: 'contour-eraser', geometry: 'smooth' },
    })).toBeNull();
    expect(rasterStrokeArea(sheet, prev, eraser)).toEqual({ x: 20, y: 20, width: 30, height: 30 });
  });
});

describe('cropRgba and alphaBounds', () => {
  test('crops tightly to non-transparent pixels for raster fill encoding', () => {
    const w = 6, h = 5;
    const data = new Uint8ClampedArray(w * h * 4);
    const put = (x: number, y: number, r: number, g: number, b: number, a: number) => {
      const i = (y * w + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
    };
    put(2, 1, 10, 20, 30, 255);
    put(4, 3, 40, 50, 60, 128);

    const bounds = alphaBounds({ data, width: w, height: h });
    expect(bounds).toEqual({ x: 2, y: 1, width: 3, height: 3 });

    const cropped = cropRgba(data, w, h, bounds!);
    expect(cropped.length).toBe(3 * 3 * 4);
    expect([...cropped.slice(0, 4)]).toEqual([10, 20, 30, 255]);
    expect([...cropped.slice((2 * 3 + 2) * 4, (2 * 3 + 3) * 4)]).toEqual([40, 50, 60, 128]);
  });
});

describe('readRasterFillBuffers (native resolution above display cache budget)', () => {
  test('decodes target and 6 full-sheet 1920x1920 reference cels at native 1:1 with max 1 open bitmap', async () => {
    // 6 distinct 1920x1920 cels = ~88 MiB decoded (> 64 MiB display cache budget).
    // Verify we decode each cel at native 1:1 dimensions, keep at most 1 open
    // bitmap at a time, and preserve untouched target pixels byte-for-byte.
    const doc = createDocument({ width: 1920 * FIXED_POINT_SCALE, height: 1920 * FIXED_POINT_SCALE });
    for (let i = 0; i < 6; i++) {
      const idx = addLayer(doc, doc.layers.length, true, 'raster');
      replaceRasterCel(doc, idx, 0, {
        hash: String(i).repeat(64),
        x: 0,
        y: 0,
        width: 1920,
        height: 1920,
      });
    }

    let open = 0;
    let maxOpen = 0;
    const decodedSizes: Array<[string, number, number]> = [];
    const targetLayer = 1;
    const targetHash = '0'.repeat(64);

    // Lightweight pixel-backing surface storing only a sample of written pixels
    const buffers = await readRasterFillBuffers(doc, targetLayer, 0, true, {
      decodeCel: async (cel) => {
        open++;
        maxOpen = Math.max(maxOpen, open);
        decodedSizes.push([cel.hash, cel.width, cel.height]);
        return {
          width: cel.width,
          height: cel.height,
          // Tag bitmap with its cel hash for the fake surface
          hash: cel.hash,
          close: () => { open--; },
        } as unknown as { width: number; height: number; close(): void };
      },
      createSurface: (w, h) => {
        // Store a tiny 4x4 probe array representing the top-left pixels without allocating 15 MiB per test surface
        const probe = new Uint8ClampedArray(16);
        let scale = 1;
        const ctx = {
          canvas: { width: w, height: h },
          globalCompositeOperation: 'source-over' as GlobalCompositeOperation,
          globalAlpha: 1,
          lineWidth: 1,
          strokeStyle: '#000000',
          fillStyle: '#000000',
          lineCap: 'round',
          lineJoin: 'round',
          setTransform(a: number) { scale = a; },
          clearRect() { probe.fill(0); },
          fillRect() {},
          drawImage(image: unknown, _dx: number, _dy: number, dw?: number, dh?: number) {
            const img = image as { hash?: string; width?: number; height?: number };
            if (img.hash === targetHash) {
              // Assert native 1:1 draw dimensions (either pixel space scale=1 or doc space scale=1/8)
              expect(Math.round((dw ?? img.width ?? 0) * scale)).toBe(1920);
              expect(Math.round((dh ?? img.height ?? 0) * scale)).toBe(1920);
              // Stamp a unique crisp sentinel pixel at (0,0)
              probe[0] = 123; probe[1] = 45; probe[2] = 67; probe[3] = 255;
            } else if (img.hash) {
              // Reference layer stamps pixel (1,0)
              probe[4] = 10; probe[5] = 20; probe[6] = 30; probe[7] = 255;
            }
          },
          beginPath() {},
          arc() {},
          stroke() {},
          fill() {},
          moveTo() {},
          lineTo() {},
          quadraticCurveTo() {},
          bezierCurveTo() {},
          getImageData: () => ({ data: new Uint8ClampedArray(probe) }),
        };
        return {
          width: w,
          height: h,
          getContext: () => ctx,
        };
      },
    });

    expect(buffers).not.toBeNull();
    expect(buffers!.width).toBe(1920);
    expect(buffers!.height).toBe(1920);
    // Target cel decoded at exact native 1920x1920 (never shrunk by 64 MiB display budget)
    expect(decodedSizes.every(([, w, h]) => w === 1920 && h === 1920)).toBe(true);
    // Bounded memory: at most 1 decoded bitmap open at any moment, and all closed after
    expect(maxOpen).toBe(1);
    expect(open).toBe(0);
    // Untouched target sentinel pixel preserved byte-for-byte
    expect([...buffers!.target.slice(0, 4)]).toEqual([123, 45, 67, 255]);
    // Reference stack includes both target and upper reference layers
    expect([...buffers!.source.slice(0, 8)]).toEqual([123, 45, 67, 255, 10, 20, 30, 255]);
  });

  test('isolates a plain upper vector layer eraser so it never punches through lower raster layers', async () => {
    const doc = createDocument({ width: 4 * FIXED_POINT_SCALE, height: 4 * FIXED_POINT_SCALE });
    // Layer 0 (bottom): raster layer with an opaque pixel at (0, 0)
    const rasterIdx = addLayer(doc, 0, true, 'raster');
    const celHash = 'e'.repeat(64);
    replaceRasterCel(doc, rasterIdx, 0, { hash: celHash, x: 0, y: 0, width: 4, height: 4 });
    // Layer 1 (top): plain vector layer with an eraser stroke over (0, 0)
    addStroke(doc, 1, 0, {
      points: [0, 0, 2 * FIXED_POINT_SCALE, 0],
      tool: { kind: 'eraser', geometry: 'line', width: 4 * FIXED_POINT_SCALE },
    });

    const surfaceOps: Array<{ id: number; ops: string[] }> = [];
    let nextId = 0;

    const buffers = await readRasterFillBuffers(doc, rasterIdx, 0, true, {
      decodeCel: async (cel) => ({
        width: cel.width,
        height: cel.height,
        hash: cel.hash,
        close() {},
      }) as unknown as { width: number; height: number; close(): void },
      createSurface: (w, h) => {
        const id = nextId++;
        const ops: string[] = [];
        surfaceOps.push({ id, ops });
        const probe = new Uint8ClampedArray(w * h * 4);
        const ctx = {
          canvas: { width: w, height: h },
          globalCompositeOperation: 'source-over' as GlobalCompositeOperation,
          globalAlpha: 1,
          lineWidth: 1,
          strokeStyle: '#000000',
          fillStyle: '#000000',
          lineCap: 'round',
          lineJoin: 'round',
          setTransform() {},
          clearRect() { probe.fill(0); },
          fillRect() {},
          drawImage(image: unknown) {
            const img = image as { hash?: string };
            if (img.hash === celHash) {
              probe[0] = 200; probe[1] = 100; probe[2] = 50; probe[3] = 255;
            }
          },
          beginPath() {},
          arc() {},
          stroke() {
            ops.push(`stroke:${ctx.globalCompositeOperation}`);
            // If destination-out ran directly on main surface (id === 0), it would punch alpha to 0!
            if (ctx.globalCompositeOperation === 'destination-out') {
              probe[3] = 0;
            }
          },
          fill() {},
          moveTo() {},
          lineTo() {},
          quadraticCurveTo() {},
          bezierCurveTo() {},
          getImageData: () => ({ data: new Uint8ClampedArray(probe) }),
        };
        return { width: w, height: h, getContext: () => ctx };
      },
    });

    expect(buffers).not.toBeNull();
    // Main surface (id 0) must NEVER receive destination-out from an upper vector layer
    expect(surfaceOps[0].ops).not.toContain('stroke:destination-out');
    // Scratch surface (id 1) isolated the vector eraser instead
    expect(surfaceOps[1]?.ops).toContain('stroke:destination-out');
    // Lower raster pixel stays opaque (alpha 255) in the sampled whole-canvas reference
    expect([...buffers!.source.slice(0, 4)]).toEqual([200, 100, 50, 255]);
  });

  test('delayed recomputation after reordering two raster layers samples the moved target row by identity', async () => {
    const doc = createDocument({ width: 6 * FIXED_POINT_SCALE, height: 2 * FIXED_POINT_SCALE });
    addLayer(doc, 0, true, 'raster');
    addLayer(doc, 0, true, 'raster');
    replaceRasterCel(doc, 0, 0, { hash: 'target-cel', x: 0, y: 0, width: 2, height: 2 });
    replaceRasterCel(doc, 1, 0, { hash: 'other-cel', x: 0, y: 0, width: 2, height: 2 });

    const targetRow = doc.layers[0];
    const targetCell = targetRow.frames[0]!;
    // Simulate a layer reorder happening while the queued fill awaits preparation/worker output:
    // targetRow swaps places with the other raster layer (index 0 -> 1).
    moveLayer(doc, 0, 1);
    expect(doc.layers.indexOf(targetRow)).toBe(1);
    expect(doc.layers[0]).not.toBe(targetRow);

    const makeSurface = (w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      const ctx = {
        canvas: { width: w, height: h },
        globalCompositeOperation: 'source-over' as GlobalCompositeOperation,
        globalAlpha: 1,
        lineWidth: 1,
        strokeStyle: '#000000',
        fillStyle: '#000000',
        lineCap: 'round',
        lineJoin: 'round',
        setTransform() {},
        clearRect() { data.fill(0); },
        fillRect() {},
        drawImage(image: unknown) {
          const img = image as { hash?: string };
          const red = img.hash === 'target-cel' ? 11 : img.hash === 'other-cel' ? 22 : 0;
          if (red > 0) {
            // Paint leftmost 2x2 block (x=0..1, y=0..1) so x=5,y=0 remains transparent for flood fill
            for (let y = 0; y < 2; y++) {
              for (let x = 0; x < 2; x++) {
                const i = (y * w + x) * 4;
                data[i] = red; data[i + 1] = 0; data[i + 2] = 0; data[i + 3] = 255;
              }
            }
          }
        },
        beginPath() {},
        arc() {},
        stroke() {},
        fill() {},
        moveTo() {},
        lineTo() {},
        quadraticCurveTo() {},
        bezierCurveTo() {},
        getImageData: () => ({ data: new Uint8ClampedArray(data) }),
      };
      return { width: w, height: h, getContext: () => ctx };
    };

    const locateTarget = () => {
      const layerIndex = doc.layers.indexOf(targetRow);
      if (layerIndex < 0) return null;
      const frameIndex = targetRow.frames.indexOf(targetCell);
      if (frameIndex < 0) return null;
      return { layerIndex, frameIndex, cel: resolveCell(targetRow, frameIndex).raster };
    };

    const recomputed = await resolveQueuedRasterFill(
      locateTarget,
      { hash: 'stale-before-stroke', x: 0, y: 0, width: 2, height: 2 },
      null,
      async (target) => {
        const fresh = await readRasterFillBuffers(doc, target.layerIndex, target.frameIndex, false, {
          decodeCel: async (cel) => ({ width: cel.width, height: cel.height, hash: cel.hash, close() {} } as unknown as { width: number; height: number; close(): void }),
          createSurface: makeSurface,
        });
        if (!fresh) return null;
        const res = await runRasterFillOffThread(
          {
            width: fresh.width,
            height: fresh.height,
            seedX: 5,
            seedY: 0,
            gap: 0,
            source: fresh.source,
            target: fresh.target,
            fillRgba: [0, 0, 255, 255],
          },
          0,
        );
        return { pixels: res.pixels, width: fresh.width, height: fresh.height, changed: res.changed, sampledCel: fresh.targetCel };
      },
    );

    expect(recomputed).not.toBeNull();
    expect(recomputed!.changed).toBe(true);
    // Untouched pixel (0,0) MUST preserve value 11 from targetRow (now at index 2), NOT 22 from index 1!
    expect([...recomputed!.pixels.slice(0, 4)]).toEqual([11, 0, 0, 255]);
    // Seed pixel (5,0) is filled with blue
    const seedOffset = 5 * 4;
    expect([...recomputed!.pixels.slice(seedOffset, seedOffset + 4)]).toEqual([0, 0, 255, 255]);
  });
});
