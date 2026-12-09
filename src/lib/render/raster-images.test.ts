import { expect, it } from 'bun:test';
import { rasterImages, seedDecodedRaster } from './raster-images';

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

it('a small current frame can finish while a background onion bitmap is still decoding', async () => {
  const original = globalThis.createImageBitmap;
  let finishGhost!: () => void;
  const ghostGate = new Promise<void>((resolve) => { finishGhost = resolve; });
  const started: number[] = [];
  globalThis.createImageBitmap = (async () => ({ width: 128, height: 128, close() {} })) as typeof createImageBitmap;
  const request = (id: number) => rasterImages([{ hash: `raster-onion-priority-${id}`, x: 0, y: 0, width: 128, height: 128 }],
    { scale: 1 / 8, dpr: 1 }, 1, async () => {
      started.push(id);
      if (id === 1) await ghostGate;
      return new Blob();
    });
  const ghost = request(1).load({ priority: 0 });
  let frame: Promise<void> | undefined;
  try {
    await Bun.sleep(0);
    frame = request(2).load({ priority: 2 });
    await Bun.sleep(0);
    expect(started).toEqual([1, 2]);
    expect(request(2).ready).toBe(true);
    expect(request(1).ready).toBe(false);
  } finally {
    finishGhost();
    await Promise.all([ghost, frame]);
    globalThis.createImageBitmap = original;
  }
});

it('publishes healthy onion bitmaps even when a sibling asset fails first', async () => {
  const original = globalThis.createImageBitmap;
  const missing = { hash: 'raster-missing-ghost', x: 0, y: 0, width: 64, height: 64 };
  const healthy = { ...missing, hash: 'raster-healthy-ghost' };
  const bitmap = { width: 64, height: 64, close() {} } as ImageBitmap;
  globalThis.createImageBitmap = (async () => bitmap) as typeof createImageBitmap;
  try {
    const images = rasterImages([missing, healthy], { scale: 1 / 8, dpr: 1 }, 1, async (hash) => {
      if (hash === missing.hash) throw new Error('ghost asset missing');
      return new Blob();
    });
    const shown: (CanvasImageSource | undefined)[] = [];
    await expect(images.load({ onImageReady: () => shown.push(images.viewport.raster?.(healthy)) }))
      .rejects.toThrow('ghost asset missing');
    expect(shown).toEqual([bitmap]);
    expect(images.viewport.raster?.(missing)).toBeUndefined();
  } finally {
    globalThis.createImageBitmap = original;
  }
});

it('seeds decoded raster bitmaps into cache so rasterImages is immediately ready without async decode', async () => {
  const cel = { hash: 'seed-hash-1'.padEnd(64, '0'), x: 0, y: 0, width: 120, height: 80 };
  const bitmap = { width: 120, height: 80, close() {} } as ImageBitmap;
  let readCalls = 0;

  seedDecodedRaster(cel, bitmap);
  const images = rasterImages([cel], { scale: 1 / 8, dpr: 1 }, 1, async () => {
    readCalls += 1;
    return new Blob();
  });

  expect(images.ready).toBe(true);
  expect(images.viewport.raster?.(cel)).toBe(bitmap);
  await images.load({ priority: 2 });
  expect(readCalls).toBe(0);
});
