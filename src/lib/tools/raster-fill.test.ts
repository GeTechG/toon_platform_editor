import { describe, expect, test } from 'bun:test';
import {
  applyRasterFillMask,
  computeRasterFillMask,
  parseFillColor,
  prepareRasterFill,
  rasterColourDistance,
  toleranceFromDrag,
} from './raster-fill';
import {
  RasterFillCoalescer,
  RasterFillGestureController,
  resetRasterFillWorker,
  resolveQueuedRasterFill,
  runRasterFillOffThread,
  type QueuedRasterFillResult,
  type RasterFillOutput,
} from './raster-fill-runner';

function blank(w: number, h: number): Uint8ClampedArray {
  return new Uint8ClampedArray(w * h * 4);
}

function setPx(buf: Uint8ClampedArray, w: number, x: number, y: number, r: number, g: number, b: number, a: number): void {
  const i = (y * w + x) * 4;
  buf[i] = r;
  buf[i + 1] = g;
  buf[i + 2] = b;
  buf[i + 3] = a;
}

function getPx(buf: Uint8ClampedArray, w: number, x: number, y: number): [number, number, number, number] {
  const i = (y * w + x) * 4;
  return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]];
}

function drawBox(buf: Uint8ClampedArray, w: number, x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a = 255): void {
  for (let x = x0; x <= x1; x++) {
    setPx(buf, w, x, y0, r, g, b, a);
    setPx(buf, w, x, y1, r, g, b, a);
  }
  for (let y = y0; y <= y1; y++) {
    setPx(buf, w, x0, y, r, g, b, a);
    setPx(buf, w, x1, y, r, g, b, a);
  }
}

describe('rasterColourDistance', () => {
  test('distinguishes transparent pixels from opaque white', () => {
    const buf = blank(4, 1);
    setPx(buf, 4, 0, 0, 0, 0, 0, 0);
    setPx(buf, 4, 1, 0, 255, 128, 64, 0); // RGB noise in fully transparent pixel
    setPx(buf, 4, 2, 0, 255, 255, 255, 255); // opaque white
    setPx(buf, 4, 3, 0, 0, 0, 0, 255); // opaque black

    const dist = rasterColourDistance(buf, 4, 1, 0, 0);
    expect(dist[0]).toBe(0);
    expect(dist[1]).toBe(0);
    expect(dist[2]).toBe(255);
    expect(dist[3]).toBe(255);
  });
});

describe('raster flood fill', () => {
  test('fills enclosed transparent region without leaking past solid borders', () => {
    const w = 12, h = 12;
    const buf = blank(w, h);
    drawBox(buf, w, 2, 2, 9, 9, 0, 0, 0, 255);

    const field = prepareRasterFill(buf, w, h, 5, 5, 0);
    const mask = computeRasterFillMask(field, 15);
    const res = applyRasterFillMask(buf, buf, mask, w, h, parseFillColor('#ff0000'), field.seedAlpha);

    expect(res.changed).toBe(true);
    expect(getPx(res.pixels, w, 5, 5)).toEqual([255, 0, 0, 255]); // interior filled
    expect(getPx(res.pixels, w, 2, 5)).toEqual([0, 0, 0, 255]); // border untouched
    expect(getPx(res.pixels, w, 0, 0)).toEqual([0, 0, 0, 0]); // outside untouched
  });

  test('composites behind semi-transparent anti-aliased stroke edges to eliminate halos', () => {
    const w = 12, h = 12;
    const buf = blank(w, h);
    drawBox(buf, w, 2, 2, 9, 9, 0, 0, 0, 255);
    // Anti-aliased inner edge: 50% black (alpha 128) along x=3..8, y=3..8 ring
    drawBox(buf, w, 3, 3, 8, 8, 0, 0, 0, 128);

    const field = prepareRasterFill(buf, w, h, 5, 5, 0);
    // Low tolerance (10%) does NOT include alpha=128 in the core mask,
    // so the 1px anti-aliased edge must still receive destination-over fill!
    const mask = computeRasterFillMask(field, 10);
    const res = applyRasterFillMask(buf, buf, mask, w, h, parseFillColor('#ff0000'), field.seedAlpha);

    expect(res.changed).toBe(true);
    // Core interior is pure red
    expect(getPx(res.pixels, w, 5, 5)).toEqual([255, 0, 0, 255]);
    // Anti-aliased 50% black edge over red becomes ~50% red, 100% opaque (no transparent halo!)
    const [r, g, b, a] = getPx(res.pixels, w, 3, 5);
    expect(a).toBe(255);
    expect(r).toBeGreaterThanOrEqual(126);
    expect(r).toBeLessThanOrEqual(128);
    expect(g).toBe(0);
    expect(b).toBe(0);
    // Solid black core untouched
    expect(getPx(res.pixels, w, 2, 5)).toEqual([0, 0, 0, 255]);
  });

  test('supports canvas-reference mode: fills target raster layer using separate lineart source', () => {
    const w = 12, h = 12;
    const reference = blank(w, h);
    drawBox(reference, w, 2, 2, 9, 9, 0, 0, 0, 255);
    drawBox(reference, w, 3, 3, 8, 8, 0, 0, 0, 128);
    const target = blank(w, h); // empty color layer underneath

    const field = prepareRasterFill(reference, w, h, 5, 5, 0);
    const mask = computeRasterFillMask(field, 10);
    const res = applyRasterFillMask(reference, target, mask, w, h, parseFillColor('#00aa55'), field.seedAlpha);

    expect(res.changed).toBe(true);
    // Target gets filled inside AND tucked 1px under the semi-transparent reference edge
    expect(getPx(res.pixels, w, 5, 5)).toEqual([0, 170, 85, 255]);
    expect(getPx(res.pixels, w, 3, 5)).toEqual([0, 170, 85, 255]);
    // Does not leak past solid reference border
    expect(getPx(res.pixels, w, 2, 5)).toEqual([0, 0, 0, 0]);
    expect(getPx(res.pixels, w, 0, 0)).toEqual([0, 0, 0, 0]);

    // Recoloring under the same reference lineart also updates the tucked 1px rim cleanly
    const composite = new Uint8ClampedArray(res.pixels);
    // Composite the upper lineart over the filled target
    for (let p = 0; p < w * h; p++) {
      const i = p * 4;
      const sa = reference[i + 3];
      if (sa === 0) continue;
      if (sa === 255) {
        composite[i] = reference[i];
        composite[i + 1] = reference[i + 1];
        composite[i + 2] = reference[i + 2];
        composite[i + 3] = 255;
      } else {
        const inv = 255 - sa;
        composite[i] = (reference[i] * sa + composite[i] * inv + 127) / 255 | 0;
        composite[i + 1] = (reference[i + 1] * sa + composite[i + 1] * inv + 127) / 255 | 0;
        composite[i + 2] = (reference[i + 2] * sa + composite[i + 2] * inv + 127) / 255 | 0;
        composite[i + 3] = 255;
      }
    }
    const reField = prepareRasterFill(composite, w, h, 5, 5, 0);
    const reMask = computeRasterFillMask(reField, 10);
    const reRes = applyRasterFillMask(composite, res.pixels, reMask, w, h, parseFillColor('#ff8800'), reField.seedAlpha);
    expect(reRes.changed).toBe(true);
    expect(getPx(reRes.pixels, w, 5, 5)).toEqual([255, 136, 0, 255]);
    expect(getPx(reRes.pixels, w, 3, 5)).toEqual([255, 136, 0, 255]);
    expect(getPx(reRes.pixels, w, 2, 5)).toEqual([0, 0, 0, 0]);
  });

  test('recolors an existing filled region cleanly and returns changed: false if already the same color', () => {
    const w = 10, h = 10;
    const buf = blank(w, h);
    drawBox(buf, w, 1, 1, 8, 8, 0, 0, 0, 255);
    for (let y = 2; y <= 7; y++) {
      for (let x = 2; x <= 7; x++) setPx(buf, w, x, y, 255, 0, 0, 255);
    }

    // Same color -> no-op
    const sameField = prepareRasterFill(buf, w, h, 4, 4, 0);
    const sameMask = computeRasterFillMask(sameField, 10);
    const noop = applyRasterFillMask(buf, buf, sameMask, w, h, parseFillColor('#ff0000'), sameField.seedAlpha);
    expect(noop.changed).toBe(false);

    // Different color -> recolors red to blue, preserves black border
    const recolor = applyRasterFillMask(buf, buf, sameMask, w, h, parseFillColor('#0044ff'), sameField.seedAlpha);
    expect(recolor.changed).toBe(true);
    expect(getPx(recolor.pixels, w, 4, 4)).toEqual([0, 68, 255, 255]);
    expect(getPx(recolor.pixels, w, 1, 4)).toEqual([0, 0, 0, 255]);
  });

  test('closes small gaps in borders when gap > 0', () => {
    const w = 16, h = 16;
    const buf = blank(w, h);
    drawBox(buf, w, 3, 3, 12, 12, 0, 0, 0, 255);
    // Open a 2px gap in the right wall
    setPx(buf, w, 12, 7, 0, 0, 0, 0);
    setPx(buf, w, 12, 8, 0, 0, 0, 0);

    // Without gap closing: leaks outside
    const leakField = prepareRasterFill(buf, w, h, 7, 7, 0);
    const leakMask = computeRasterFillMask(leakField, 10);
    expect(leakMask[0]).toBe(1);

    // With gap = 4: stays inside the box
    const closedField = prepareRasterFill(buf, w, h, 7, 7, 4);
    const closedMask = computeRasterFillMask(closedField, 10);
    expect(closedMask[7 * w + 7]).toBe(1);
    expect(closedMask[0]).toBe(0);
  });

  test('higher tolerance expands fill across nearby shades (ColorDrop threshold drag)', () => {
    const w = 6, h = 1;
    const buf = blank(w, h);
    // Gradient of opaque reds: 255, 230, 190, 140, 80, 0
    const reds = [255, 230, 190, 140, 80, 0];
    reds.forEach((r, x) => setPx(buf, w, x, 0, r, 0, 0, 255));

    const field = prepareRasterFill(buf, w, h, 0, 0, 0);
    const lowMask = computeRasterFillMask(field, 15); // ~38 distance -> 255, 230
    const highMask = computeRasterFillMask(field, 50); // ~128 distance -> 255, 230, 190, 140
    const lowCount = lowMask.reduce((s, v) => s + v, 0);
    const highCount = highMask.reduce((s, v) => s + v, 0);
    expect(lowCount).toBe(2);
    expect(highCount).toBe(4);
  });

  test('toleranceFromDrag maps horizontal drag delta smoothly and clamps to 0..100', () => {
    expect(toleranceFromDrag(20, 0)).toBe(20);
    expect(toleranceFromDrag(20, 120)).toBe(70);
    expect(toleranceFromDrag(20, -240)).toBe(0);
    expect(toleranceFromDrag(50, 300)).toBe(100);
  });
});

describe('RasterFillCoalescer', () => {
  test('coalesces intermediate tolerance moves and resolves finish() with the final threshold', async () => {
    const computed: number[] = [];
    const previews: number[] = [];
    let disposed = false;
    const resolvers: Array<() => void> = [];

    const coalescer = new RasterFillCoalescer(
      {
        run: (tolerance) => {
          computed.push(tolerance);
          return new Promise<RasterFillOutput>((resolve) => {
            resolvers.push(() => resolve({ tolerance, changed: true, pixels: new Uint8ClampedArray([tolerance, 0, 0, 255]) }));
          });
        },
        dispose: () => { disposed = true; },
      },
      (out) => previews.push(out.tolerance),
    );

    // Rapid drag moves while first compute is still running
    coalescer.request(10);
    coalescer.request(20);
    coalescer.request(35);
    coalescer.request(50);

    // Only tolerance=10 started immediately; 20 and 35 were coalesced into 50
    expect(computed).toEqual([10]);

    const done = coalescer.finish();
    // Complete 10 -> triggers 50 (skipping 20 and 35!)
    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(computed).toEqual([10, 50]);

    // Complete 50 -> resolves finish() with final tolerance=50 and disposes session
    resolvers.shift()!();
    const final = await done;
    expect(final?.tolerance).toBe(50);
    expect(previews).toEqual([10, 50]);
    expect(disposed).toBe(true);
  });

  test('cancel() suppresses late previews, resolves finish() with null, and disposes immediately', async () => {
    const previews: number[] = [];
    let disposed = false;
    let release!: () => void;

    const coalescer = new RasterFillCoalescer(
      {
        run: (tolerance) => new Promise<RasterFillOutput>((resolve) => {
          release = () => resolve({ tolerance, changed: true, pixels: new Uint8ClampedArray(4) });
        }),
        dispose: () => { disposed = true; },
      },
      (out) => previews.push(out.tolerance),
    );

    coalescer.request(15);
    const done = coalescer.finish();
    coalescer.cancel();
    release();

    expect(await done).toBeNull();
    expect(previews).toEqual([]);
    expect(disposed).toBe(true);
  });
});

describe('RasterFillGestureController (async prepare lifecycle)', () => {
  const makeCoalescer = (onPreview: (o: RasterFillOutput) => void = () => {}) => new RasterFillCoalescer(
    {
      run: async (tolerance) => ({ tolerance, changed: true, pixels: new Uint8ClampedArray([tolerance, 0, 0, 255]) }),
    },
    onPreview,
  );

  test('preserves drag threshold moves that occur while awaiting stroke settle / image decode', async () => {
    const controller = new RasterFillGestureController(1, 100, 10);
    // User drags right by 120px (+50%) while buffers are still preparing
    expect(controller.move(220)).toBe(true);
    expect(controller.dragged).toBe(true);
    expect(controller.tolerance).toBe(60);

    // Prepare finishes while pointer is still held -> previews at 60, does NOT commit yet
    const previews: number[] = [];
    const pendingCommit = controller.attach(makeCoalescer((o) => previews.push(o.tolerance)));
    expect(pendingCommit).toBeNull();
    await Promise.resolve();
    expect(previews).toEqual([60]);

    // User drags further to +75% (tolerance 85) and releases -> commits at 85
    controller.move(280);
    const result = await controller.release(false);
    expect(result?.tolerance).toBe(85);
  });

  test('commits at the dragged threshold if released while preparing', async () => {
    const controller = new RasterFillGestureController(1, 100, 10);
    controller.move(160); // +25% -> 35
    expect(controller.release(false)).toBeNull(); // still preparing

    const result = await controller.attach(makeCoalescer());
    expect(result?.tolerance).toBe(35);
    expect(result?.changed).toBe(true);
  });

  test('never commits if cancelled or dismissed during async preparation', async () => {
    const cancelled = new RasterFillGestureController(1, 100, 10);
    cancelled.cancel();
    let disposed = false;
    const c1 = new RasterFillCoalescer(
      { run: async (t) => ({ tolerance: t, changed: true, pixels: new Uint8ClampedArray(4) }), dispose: () => { disposed = true; } },
      () => {},
    );
    expect(cancelled.attach(c1)).toBeNull();
    expect(disposed).toBe(true);

    const dismissed = new RasterFillGestureController(2, 100, 10);
    dismissed.release(true);
    expect(dismissed.attach(makeCoalescer())).toBeNull();
  });
});

describe('resolveQueuedRasterFill (stale-cel and layer-reorder protection)', () => {
  const celA = { hash: 'hash-a', x: 0, y: 0, width: 10, height: 10 };
  const celB = { hash: 'hash-b', x: 0, y: 0, width: 10, height: 10 };

  test('reuses precomputed fill when current cel matches sampled cel and precomputedValid is true', async () => {
    const precomputed: QueuedRasterFillResult = {
      pixels: new Uint8ClampedArray([255, 0, 0, 255]),
      width: 1,
      height: 1,
      changed: true,
    };
    let recomputed = 0;
    const result = await resolveQueuedRasterFill(
      () => ({ layerIndex: 1, frameIndex: 0, cel: celA }),
      { ...celA },
      precomputed,
      async () => {
        recomputed++;
        return null;
      },
    );
    expect(result).toBe(precomputed);
    expect(recomputed).toBe(0);

    // Also matches when both sampled and current cels are empty (undefined)
    const emptyResult = await resolveQueuedRasterFill(
      () => ({ layerIndex: 1, frameIndex: 0, cel: undefined }),
      undefined,
      precomputed,
      async () => {
        recomputed++;
        return null;
      },
    );
    expect(emptyResult).toBe(precomputed);
    expect(recomputed).toBe(0);
  });

  test('recomputes against live cel when a concurrent stroke changed the cel or layer order invalidated whole-canvas cache', async () => {
    const stale: QueuedRasterFillResult = {
      pixels: new Uint8ClampedArray([255, 0, 0, 255]),
      width: 1,
      height: 1,
      changed: true,
    };
    const fresh: QueuedRasterFillResult = {
      pixels: new Uint8ClampedArray([0, 255, 0, 255]),
      width: 1,
      height: 1,
      changed: true,
    };
    let recomputed = 0;
    const fromEmptyToPainted = await resolveQueuedRasterFill(
      () => ({ layerIndex: 1, frameIndex: 0, cel: celA }),
      undefined,
      stale,
      async (target) => {
        recomputed++;
        return { ...fresh, sampledCel: target.cel };
      },
    );
    expect(fromEmptyToPainted?.pixels).toEqual(fresh.pixels);
    expect(recomputed).toBe(1);

    const fromAtoB = await resolveQueuedRasterFill(
      () => ({ layerIndex: 1, frameIndex: 0, cel: celB }),
      celA,
      stale,
      async (target) => {
        recomputed++;
        return { ...fresh, sampledCel: target.cel };
      },
    );
    expect(fromAtoB?.pixels).toEqual(fresh.pixels);
    expect(recomputed).toBe(2);

    // Even when cel matches, precomputedValid=false (e.g. layer reorder in whole-canvas mode) forces recomputation
    const fromReorder = await resolveQueuedRasterFill(
      () => ({ layerIndex: 2, frameIndex: 0, cel: celA }),
      celA,
      stale,
      async (target) => {
        recomputed++;
        expect(target.layerIndex).toBe(2);
        return { ...fresh, sampledCel: target.cel };
      },
      false,
    );
    expect(fromReorder?.pixels).toEqual(fresh.pixels);
    expect(recomputed).toBe(3);
  });

  test('rejects recomputation if sampledCel does not match the target cel or target disappears mid-recompute', async () => {
    const wrongLayerResult = await resolveQueuedRasterFill(
      () => ({ layerIndex: 2, frameIndex: 0, cel: celA }),
      undefined,
      null,
      async () => ({
        pixels: new Uint8ClampedArray([22, 0, 0, 255]),
        width: 1,
        height: 1,
        changed: true,
        sampledCel: celB,
      }),
    );
    expect(wrongLayerResult).toBeNull();

    let present = true;
    const removedDuringRecompute = await resolveQueuedRasterFill(
      () => (present ? { layerIndex: 1, frameIndex: 0, cel: celA } : null),
      undefined,
      null,
      async (target) => {
        present = false;
        return {
          pixels: new Uint8ClampedArray([11, 0, 0, 255]),
          width: 1,
          height: 1,
          changed: true,
          sampledCel: target.cel,
        };
      },
    );
    expect(removedDuringRecompute).toBeNull();
  });

  test('runRasterFillOffThread delegates to worker executor and always disposes the temporary session', async () => {
    const source = new Uint8ClampedArray(2 * 2 * 4);
    const input = {
      width: 2,
      height: 2,
      seedX: 0,
      seedY: 0,
      gap: 0,
      source,
      target: source,
      fillRgba: [255, 0, 0, 255] as [number, number, number, number],
    };

    let disposed = 0;
    let receivedTolerance = -1;
    const output = await runRasterFillOffThread(input, 42, () => ({
      run: async (tol) => {
        receivedTolerance = tol;
        return { tolerance: tol, changed: true, pixels: new Uint8ClampedArray([255, 0, 0, 255]) };
      },
      dispose: () => { disposed++; },
    }));
    expect(receivedTolerance).toBe(42);
    expect(output.changed).toBe(true);
    expect(disposed).toBe(1);

    // Also disposes on error
    await expect(runRasterFillOffThread(input, 10, () => ({
      run: async () => { throw new Error('worker failed'); },
      dispose: () => { disposed++; },
    }))).rejects.toThrow('worker failed');
    expect(disposed).toBe(2);

    // Default async fallback produces the full filled output
    const fallback = await runRasterFillOffThread(input, 0);
    expect(fallback.changed).toBe(true);
    expect([...fallback.pixels.slice(0, 4)]).toEqual([255, 0, 0, 255]);
  });

  test('local fallback settles when Worker is unavailable and requestAnimationFrame is suspended (hidden tab)', async () => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevWorker = globalThis.Worker;
    const prevSetTimeout = globalThis.setTimeout;
    let rafCalls = 0;
    let timerCalls = 0;
    resetRasterFillWorker();
    (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame = () => {
      rafCalls++;
      // Suspended tab: callback is never delivered.
      return 1;
    };
    (globalThis as { Worker?: typeof Worker }).Worker = undefined;
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      timerCalls++;
      return prevSetTimeout(...args);
    }) as typeof setTimeout;
    try {
      const source = new Uint8ClampedArray(2 * 2 * 4);
      const input = {
        width: 2,
        height: 2,
        seedX: 0,
        seedY: 0,
        gap: 0,
        source,
        target: source,
        fillRgba: [0, 128, 255, 255] as [number, number, number, number],
      };

      const oneshot = await runRasterFillOffThread(input, 0);
      expect(oneshot.changed).toBe(true);
      expect([...oneshot.pixels.slice(0, 4)]).toEqual([0, 128, 255, 255]);

      const coalescer = new RasterFillCoalescer(input, () => {});
      coalescer.request(0);
      const done = await coalescer.finish();
      expect(done?.changed).toBe(true);
      expect(rafCalls).toBe(0);
      expect(timerCalls).toBeGreaterThanOrEqual(2);

      // Errors inside local fallback settle by rejecting instead of hanging forever
      await expect(runRasterFillOffThread({
        ...input,
        width: -1,
      }, 0)).rejects.toThrow();
    } finally {
      (globalThis as { setTimeout: typeof setTimeout }).setTimeout = prevSetTimeout;
      (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame = prevRaf;
      (globalThis as { Worker?: typeof Worker }).Worker = prevWorker;
      resetRasterFillWorker();
    }
  });
});
