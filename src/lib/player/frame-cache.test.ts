import { describe, expect, it } from 'bun:test';
import { FrameCache } from './frame-cache';
import { createWarmHandler } from './warm-worker-handler';
import type { WarmReport } from './warm';
import type { ToonDocument } from '../format/types';

// Плеер растеризует кадры заранее и потом только выкладывает готовое. Кэш
// знает, какой рисовать следующим и сколько уже готово.

const doc = {};

describe('кэш кадров плеера', () => {
  it('отдаёт положенный кадр', () => {
    const cache = new FrameCache<string>();
    cache.fit(doc, 100, 100);
    expect(cache.get(3)).toBeUndefined();
    cache.put(3, 'третий');
    expect(cache.get(3)).toBe('третий');
  });

  it('следующий к растеризации — первый неготовый от кадра на экране, по кругу', () => {
    const cache = new FrameCache<string>();
    cache.fit(doc, 100, 100);
    cache.put(2, 'a');
    cache.put(3, 'b');
    expect(cache.next(4, 2)).toBe(0);
    cache.put(0, 'c');
    expect(cache.next(4, 2)).toBe(1);
    cache.put(1, 'd');
    expect(cache.next(4, 2)).toBeNull();
  });

  it('держит весь фильм, сколько бы кадров в нём ни было', () => {
    const cache = new FrameCache<string>();
    cache.fit(doc, 1920, 1080);
    for (let i = 0; i < 500; i++) cache.put(i, 'кадр');
    expect(cache.get(499)).toBe('кадр');
    expect(cache.next(500, 0)).toBeNull();
    expect(cache.next(501, 0)).toBe(500);
  });

  it('отпускает кадры вне окна, держит кадры окна', () => {
    const cache = new FrameCache<string>();
    cache.fit(doc, 1280, 720);
    for (let i = 0; i < 10; i++) cache.put(i, `кадр ${i}`);
    cache.trim([7, 8, 9, 0, 1]);
    expect(cache.get(3)).toBeUndefined();
    expect(cache.get(6)).toBeUndefined();
    expect(cache.get(8)).toBe('кадр 8');
    expect(cache.get(1)).toBe('кадр 1');
  });

  it('следующий к растеризации — только из окна впереди кадра на экране', () => {
    const cache = new FrameCache<string>();
    cache.fit(doc, 1280, 720);
    cache.put(7, 'a');
    cache.put(9, 'b');
    expect(cache.next(10, 7, 3)).toBe(8);
    cache.put(8, 'c');
    // 0 лежит за окном из трёх кадров: его время ещё не пришло.
    expect(cache.next(10, 7, 3)).toBeNull();
  });

  it('доля готового — от всех кадров фильма', () => {
    const cache = new FrameCache<string>();
    cache.fit(doc, 1280, 720);
    expect(cache.progress(10)).toBe(0);
    cache.put(0, 'a');
    expect(cache.progress(10)).toBe(0.1);
  });

  it('другой документ или другой размер — всё заново', () => {
    const cache = new FrameCache<string>();
    cache.fit(doc, 100, 100);
    cache.put(0, 'a');
    cache.fit(doc, 100, 100);
    expect(cache.get(0)).toBe('a');
    cache.fit(doc, 200, 100);
    expect(cache.get(0)).toBeUndefined();
    cache.put(0, 'a');
    cache.fit({}, 200, 100);
    expect(cache.get(0)).toBeUndefined();
  });
});

describe('плеер показывает готовое', () => {
  it('кадр из кэша выкладывается пикселями, а не рисуется заново', async () => {
    const source = await Bun.file(new URL('./Player.svelte', import.meta.url)).text();
    const draw = source.match(/function draw\(\)[^]*?\n  }\n/)![0];
    expect(draw.indexOf('putImageData(held')).toBeGreaterThan(-1);
    expect(draw.indexOf('putImageData(ready')).toBeLessThan(draw.indexOf('paint(current'));
  });

  it('кадры растеризуются в битмап листа по правилу холста, страница его растягивает', async () => {
    const source = await Bun.file(new URL('./Player.svelte', import.meta.url)).text();
    expect(source).toContain('sheetRaster(');
    expect(source).toContain('scale: raster.level / FIXED_POINT_SCALE, dpr: 1');
  });

  it('часы не идут, пока кадры не растеризованы, а зритель видит загрузку', async () => {
    const source = await Bun.file(new URL('./Player.svelte', import.meta.url)).text();
    expect(source).toMatch(/if \(!playing \|\| !ready\) \{/);
    expect(source).toContain("t('play.loading'");
    expect(source).toContain('role="status"');
  });

  it('повтор рисунка из одного кадра не растеризуется заранее: шаг на штрих — это сотни битмапов', async () => {
    const source = await Bun.file(new URL('./Player.svelte', import.meta.url)).text();
    expect(source).toMatch(/if \(length\.replay\) \{\s*live = true;\s*ready = true;\s*shown = true;\s*return;/);
  });
});

describe('warm worker handler', () => {
  const sampleDoc: ToonDocument = {
    schema_version: 8,
    width: 80,
    height: 80,
    frame_rate: 12,
    tools: [],
    layers: [{ name: 'a', hidden: false, frames: [{ strokes: [] }, { strokes: [] }] }],
  };

  function makeHarness(overrides: {
    convertToBlob?: (() => Promise<Blob>) | null;
    createBitmap?: ((blob: Blob) => Promise<{ width: number; height: number; close(): void }>) | null;
    createCanvasThrow?: boolean;
  } = {}) {
    const reports: WarmReport[] = [];
    const transfers: Transferable[][] = [];
    let renderCalls = 0;
    let disposeCalls = 0;
    let canvasCreates = 0;
    const drawImageCalls: unknown[] = [];
    const putImageDataCalls: unknown[] = [];

    const renderer = {
      render() {
        renderCalls++;
      },
      dispose() {
        disposeCalls++;
      },
    };

    const makeCanvas = (width: number, height: number) => {
      if (overrides.createCanvasThrow) throw new Error('canvas OOM');
      canvasCreates++;
      const buffer = new Uint8ClampedArray(width * height * 4);
      const ctx = {
        canvas: { width, height },
        setTransform() {},
        clearRect() {},
        drawImage(img: unknown) {
          drawImageCalls.push(img);
        },
        putImageData(img: unknown) {
          putImageDataCalls.push(img);
        },
        getImageData: (_x: number, _y: number, w: number, h: number) =>
          ({ width: w, height: h, data: new Uint8ClampedArray(buffer) }) as unknown as ImageData,
      };
      return {
        width,
        height,
        getContext: () => ctx,
        ...(overrides.convertToBlob === null
          ? {}
          : { convertToBlob: overrides.convertToBlob ?? (async () => new Blob(['png-bytes'], { type: 'image/png' })) }),
      };
    };

    const handle = createWarmHandler({
      renderer,
      createCanvas: makeCanvas,
      createBitmap: overrides.createBitmap === null
        ? undefined
        : (overrides.createBitmap ?? (async () => ({ width: 10, height: 10, close() {} }))),
      post: (report, transfer = []) => {
        reports.push(report);
        transfers.push(transfer);
      },
    });

    return {
      handle,
      reports,
      transfers,
      drawImageCalls,
      putImageDataCalls,
      stats: () => ({ renderCalls, disposeCalls, canvasCreates }),
    };
  }

  it('reuses the renderer and canvas across same-sized frames and disposes on resize', async () => {
    const h = makeHarness();
    await h.handle({ doc: sampleDoc, frames: [0] });
    await h.handle({ doc: sampleDoc, frames: [1] });
    expect(h.stats()).toEqual({ renderCalls: 2, disposeCalls: 0, canvasCreates: 1 });

    await h.handle({ doc: { ...sampleDoc, width: 160, height: 160 }, frames: [0] });
    expect(h.stats()).toEqual({ renderCalls: 3, disposeCalls: 1, canvasCreates: 2 });
  });

  it('keeps render orders free of PNG encoding and handles separate encode orders cleanly', async () => {
    const h = makeHarness();
    await h.handle({ doc: sampleDoc, frames: [0] });
    expect(h.reports.map((r) => ('done' in r ? `done:${r.ok}` : 'blob' in r ? 'blob' : 'frame'))).toEqual([
      'frame',
      'done:true',
    ]);

    h.reports.length = 0;
    const frame = { width: 10, height: 10, data: new Uint8ClampedArray(400) } as unknown as ImageData;
    await h.handle({ encode: { index: 0, frame } });
    expect(h.putImageDataCalls.length).toBe(1);
    expect(h.reports.map((r) => ('done' in r ? `done:${r.ok}` : 'blob' in r ? `blob:${r.index}` : 'other'))).toEqual([
      'blob:0',
      'done:true',
    ]);
  });

  it('reports encodeFailed on rejected or empty PNG encoding and encodeUnavailable when missing', async () => {
    const hThrow = makeHarness({
      convertToBlob: async () => {
        throw new Error('encode unavailable');
      },
    });
    const frame = { width: 10, height: 10, data: new Uint8ClampedArray(400) } as unknown as ImageData;
    await hThrow.handle({ encode: { index: 0, frame } });
    expect(hThrow.reports).toEqual([{ encodeFailed: 0 }, { done: true, ok: true }]);

    const hEmpty = makeHarness({
      convertToBlob: async () => new Blob([], { type: 'image/png' }),
    });
    await hEmpty.handle({ encode: { index: 2, frame } });
    expect(hEmpty.reports).toEqual([{ encodeFailed: 2 }, { done: true, ok: true }]);

    const hMissing = makeHarness({ convertToBlob: null });
    await hMissing.handle({ encode: { index: 0, frame } });
    expect(hMissing.reports).toEqual([{ encodeUnavailable: true }, { done: true, ok: true }]);
  });

  it('reports done ok:false instead of rejecting when canvas creation throws on render or decode', async () => {
    const h = makeHarness({ createCanvasThrow: true });
    await h.handle({ doc: sampleDoc, frames: [0] });
    expect(h.reports).toEqual([{ done: true, ok: false }]);

    h.reports.length = 0;
    await h.handle({
      decode: { index: 1, blob: new Blob(['png'], { type: 'image/png' }), width: 10, height: 10 },
    });
    expect(h.reports).toEqual([{ done: true, ok: false }]);
  });

  it('decodes a cached PNG blob, closes its ImageBitmap immediately, and posts ImageData', async () => {
    let closed = 0;
    const h = makeHarness({
      createBitmap: async () => ({
        width: 10,
        height: 10,
        close() {
          closed++;
        },
      }),
    });
    await h.handle({
      decode: { index: 3, blob: new Blob(['png'], { type: 'image/png' }), width: 10, height: 10 },
    });
    expect(closed).toBe(1);
    expect(h.drawImageCalls.length).toBe(1);
    expect(h.reports.map((r) => ('done' in r ? `done:${r.ok}` : 'frame' in r ? `frame:${r.index}` : 'other'))).toEqual([
      'frame:3',
      'done:true',
    ]);
  });

  it('distinguishes frame-level decode errors from missing environment decode support', async () => {
    let closed = 0;
    const hMismatch = makeHarness({
      createBitmap: async () => ({
        width: 99,
        height: 10,
        close() {
          closed++;
        },
      }),
    });
    await hMismatch.handle({
      decode: { index: 4, blob: new Blob(['png'], { type: 'image/png' }), width: 10, height: 10 },
    });
    expect(closed).toBe(1);
    expect(hMismatch.reports).toEqual([{ decodeFailed: 4 }, { done: true, ok: true }]);

    const hThrow = makeHarness({
      createBitmap: async () => {
        throw new Error('corrupt png');
      },
    });
    await hThrow.handle({
      decode: { index: 5, blob: new Blob(['bad'], { type: 'image/png' }), width: 10, height: 10 },
    });
    expect(hThrow.reports).toEqual([{ decodeFailed: 5 }, { done: true, ok: true }]);

    const hUnavailable = makeHarness({ createBitmap: null });
    await hUnavailable.handle({
      decode: { index: 6, blob: new Blob(['png'], { type: 'image/png' }), width: 10, height: 10 },
    });
    expect(hUnavailable.reports).toEqual([{ decodeFailed: 6, unavailable: true }, { done: true, ok: true }]);
  });

  it('warm-worker.ts delegates to a single reused renderer and guards rejected orders', async () => {
    const workerSource = await Bun.file(new URL('./warm-worker.ts', import.meta.url)).text();
    expect(workerSource).toContain('createWarmHandler');
    expect(workerSource).toContain('.catch(');
    expect(workerSource).not.toMatch(/self\.onmessage\s*=\s*[^]*new Canvas2DFrameRenderer/);
  });

  it('Player.svelte keys vector cache by twins, uses desktop pointer hint, and attaches compressed loop cache for long films', async () => {
    const source = await Bun.file(new URL('./Player.svelte', import.meta.url)).text();
    expect(source).toContain('windowTwinFrames');
    expect(source).toContain('CompressedFrameCache');
    expect(source).toContain('compressedFrameBudget');
    expect(source).toContain('detectedCoarsePointer');
    expect(source).toContain('pickEncode');
    expect(source).toContain('canEncode:');
    expect(source).toContain('uniqueCount > windowSize');
    expect(source).toContain('compressed?.clear()');
  });
});
