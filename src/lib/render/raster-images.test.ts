import { expect, it } from 'bun:test';
import { rasterImages, rasterPrefetchFits } from './raster-images';

it('decodes two small foreground raster cells together under a bounded memory budget', async () => {
  const original = globalThis.createImageBitmap;
  const started: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const small = ['raster-concurrent-a', 'raster-concurrent-b', 'raster-concurrent-c'];
  globalThis.createImageBitmap = (async () => {
    started.push(started.length + 1);
    await gate;
    return { width: 128, height: 128, close() {} } as ImageBitmap;
  }) as typeof createImageBitmap;
  const request = rasterImages(small.map((hash) => ({ hash, x: 0, y: 0, width: 128, height: 128 })),
    { scale: 1 / 8, dpr: 1 }, 1, async () => new Blob());
  const loaded = request.load({ priority: 2 });
  try {
    await Bun.sleep(0);
    expect(started).toEqual([1, 2]);
  } finally {
    release();
    await loaded;
    globalThis.createImageBitmap = original;
  }
  expect(started).toEqual([1, 2, 3]);
});

it('loads the current frame while an abandoned frame still has one decode in flight', async () => {
  const original = globalThis.createImageBitmap;
  const started: string[] = [];
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const second = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const a = 'raster-abandoned-a';
  const b = 'raster-abandoned-b';
  const c = 'raster-current-c';
  const request = (hashes: string[]) => rasterImages(
    hashes.map((hash) => ({ hash, x: 0, y: 0, width: 128, height: 128 })),
    { scale: 1 / 8, dpr: 1 }, 1, async (hash) => {
      started.push(hash);
      if (hash === a) await first;
      if (hash === b) await second;
      return new Blob();
    },
  );
  globalThis.createImageBitmap = (async () => ({ width: 128, height: 128, close() {} })) as typeof createImageBitmap;
  const obsolete = new AbortController();
  const oldFrame = request([a, b]).load({ priority: 2, signal: obsolete.signal });
  let currentFrame: Promise<void> | undefined;
  try {
    await Bun.sleep(0);
    expect(started).toEqual([a, b]);
    releaseFirst();
    await Bun.sleep(0);
    obsolete.abort();
    currentFrame = request([c]).load({ priority: 2 });
    await Bun.sleep(0);
    expect(started).toEqual([a, b, c]);
    await currentFrame;
    expect(request([c]).ready).toBe(true);
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.all([oldFrame, currentFrame]);
    globalThis.createImageBitmap = original;
  }
});

it('serializes resized decodes when their fallback surfaces would exceed the memory budget', async () => {
  const originalBitmap = globalThis.createImageBitmap;
  const originalCanvas = globalThis.OffscreenCanvas;
  const started: string[] = [];
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  class ResizeCanvas {
    constructor(public width: number, public height: number) {}
    getContext() { return { drawImage() {} }; }
  }
  globalThis.OffscreenCanvas = ResizeCanvas as unknown as typeof OffscreenCanvas;
  globalThis.createImageBitmap = (async (source: Blob | ResizeCanvas, options?: ImageBitmapOptions) => {
    if (options) throw new Error('Native resize unavailable');
    if (source instanceof Blob) return { width: 1024, height: 1024, close() {} };
    await finished;
    return { width: source.width, height: source.height, close() {} };
  }) as typeof createImageBitmap;
  const hashes = ['raster-resize-fallback-a', 'raster-resize-fallback-b'];
  const images = rasterImages(hashes.map((hash) => ({ hash, x: 0, y: 0, width: 1024, height: 1024 })),
    { scale: 1 / 8, dpr: 1 }, 960 / 1024, async (hash) => {
      started.push(hash);
      return new Blob();
    });
  const loaded = images.load({ priority: 2 });
  try {
    await Bun.sleep(0);
    expect(started).toEqual([hashes[0]]);
  } finally {
    finish();
    await loaded;
    globalThis.createImageBitmap = originalBitmap;
    globalThis.OffscreenCanvas = originalCanvas;
  }
  expect(started).toEqual(hashes);
});

it('does not prefetch a second full working set, while allowing shared held cells', () => {
  const cel = 12 * 1024 * 1024;
  const current = new Map([['held', cel], ['current-detail', 1024 * 1024]]);
  expect(rasterPrefetchFits(current, new Map([['held', cel], ['next-detail', 1024 * 1024]]))).toBe(true);
  expect(rasterPrefetchFits(current, new Map([['another-full-cel', cel]]))).toBe(false);
});
