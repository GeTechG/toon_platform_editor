import { readRasterAsset } from '../draft/raster-store';
import { FIXED_POINT_SCALE } from '../format/constants';
import type { RasterCel, ToonDocument } from '../format/types';
import { resolveCell } from '../model/cells';
import { resolveLayerRenderState } from '../model/keyframes';
import { rasterMemoryBudgets } from '../raster-brushes/memory-tier';
import type { Viewport } from './contract';
import type { Canvas2DFrameRenderer, Canvas2DLike } from './canvas2d';

const initialBudgets = rasterMemoryBudgets();
const DECODED_BUDGET = initialBudgets.decodedRasterBytes;
const COMPRESSED_BUDGET = initialBudgets.compressedRasterBytes;

export class RasterCache<T> {
  readonly #entries = new Map<string, { value: T; bytes: number }>();
  readonly #pins = new Map<T, number>();
  readonly #deferredDispose = new Set<T>();
  #bytes = 0;

  constructor(readonly budget: number, readonly dispose?: (value: T) => void) {}

  #disposeOrDefer(value: T): void {
    if ((this.#pins.get(value) ?? 0) > 0) {
      this.#deferredDispose.add(value);
      return;
    }
    this.dispose?.(value);
  }

  /**
   * Pins a cached value so LRU eviction removes it from the cache map without
   * disposing/closing it until the returned idempotent release callback runs.
   */
  pin(value: T): () => void {
    this.#pins.set(value, (this.#pins.get(value) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.#pins.get(value) ?? 0) - 1;
      if (next > 0) {
        this.#pins.set(value, next);
        return;
      }
      this.#pins.delete(value);
      if (this.#deferredDispose.delete(value)) {
        this.dispose?.(value);
      }
    };
  }

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  add(key: string, value: T, bytes: number): void {
    if (bytes > this.budget) {
      this.#disposeOrDefer(value);
      return;
    }
    const existing = this.#entries.get(key);
    if (existing) {
      this.#entries.delete(key);
      this.#bytes -= existing.bytes;
      if (existing.value !== value) this.#disposeOrDefer(existing.value);
    }
    while (this.#bytes + bytes > this.budget && this.#entries.size > 0) {
      const oldest = this.#entries.keys().next().value!;
      const before = this.#entries.get(oldest)!;
      this.#entries.delete(oldest);
      this.#bytes -= before.bytes;
      this.#disposeOrDefer(before.value);
    }
    this.#entries.set(key, { value, bytes });
    this.#bytes += bytes;
  }
}

const compressed = new RasterCache<Blob>(COMPRESSED_BUDGET);
const decoded = new RasterCache<ImageBitmap>(DECODED_BUDGET, (image) => image.close());

/**
 * Pre-seeds a decoded bitmap (and optional compressed WebP blob) into the
 * `rasterImages` cache so unmounting an edited `TileWorkingSurface` or
 * switching frames transitions without a single blank/flicker frame.
 */
export function seedDecodedRaster(
  cel: RasterCel,
  bitmap: ImageBitmap,
  blob?: Blob,
): void {
  const key = `${cel.hash}:${bitmap.width}x${bitmap.height}`;
  decoded.add(key, bitmap, bitmap.width * bitmap.height * 4);
  if (blob) {
    compressed.add(cel.hash, blob, blob.size);
  }
}

type RasterRequest = { key: string; cel: RasterCel; width: number; height: number; read?: (hash: string) => Promise<Blob> };
type LoadOptions = { priority?: number; signal?: AbortSignal; onImageReady?: () => void };
type DecodeJob = {
  request: RasterRequest;
  consumers: LoadOptions[];
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
};
const jobs = new Map<string, DecodeJob>();
const runningDecodes = new Map<DecodeJob, number>();
let decodeScheduled = false;

async function rasterBlob(hash: string): Promise<Blob> {
  const cached = compressed.get(hash);
  if (cached) return cached;
  const blob = await readRasterAsset(hash);
  if (!blob) throw new Error('Raster drawing is unavailable');
  compressed.add(hash, blob, blob.size);
  return blob;
}

async function decode({ cel, width, height }: Omit<RasterRequest, 'key'>, read = rasterBlob): Promise<ImageBitmap> {
  const blob = await read(cel.hash);
  if (width === cel.width && height === cel.height) return createImageBitmap(blob);
  try {
    const resized = await createImageBitmap(blob, { resizeWidth: width, resizeHeight: height, resizeQuality: 'high' });
    if (resized.width === width && resized.height === height) return resized;
    resized.close();
  } catch {
    // The options may be unsupported on browsers that decode a plain WebP.
  }
  const image = await createImageBitmap(blob);
  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height });
  try {
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) throw new Error('Canvas is unavailable');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, width, height);
    return await createImageBitmap(canvas);
  } finally {
    image.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}

function decodePriority(job: DecodeJob): number {
  return job.consumers.reduce((best, { priority = 0, signal }) =>
    signal?.aborted ? best : Math.max(best, priority), -1);
}

function nextDecode(): { job: DecodeJob; priority: number } | undefined {
  let next: { job: DecodeJob; priority: number } | undefined;
  for (const [key, job] of jobs) {
    if (runningDecodes.has(job)) continue;
    const priority = decodePriority(job);
    if (priority < 0) {
      jobs.delete(key);
      job.resolve();
    } else if (!next || priority > next.priority) {
      next = { job, priority };
    }
  }
  return next;
}

function decodeBytes({ cel, width, height }: RasterRequest): number {
  const source = cel.width * cel.height * 4;
  // The resize fallback can hold the native bitmap, a resized canvas, and the
  // resized output bitmap at the same time.
  return width === cel.width && height === cel.height ? source : source + 2 * width * height * 4;
}

async function runDecode(job: DecodeJob): Promise<void> {
  const { key, width, height } = job.request;
  try {
    if (!decoded.get(key)) {
      const bitmap = await decode(job.request, job.request.read ?? rasterBlob);
      if (decodePriority(job) < 0) {
        bitmap.close();
      } else if (bitmap.width !== width || bitmap.height !== height) {
        bitmap.close();
        throw new Error('Unexpected raster image size');
      } else {
        decoded.add(key, bitmap, width * height * 4);
      }
    }
    job.resolve();
  } catch (err) {
    job.reject(err);
  } finally {
    jobs.delete(key);
    runningDecodes.delete(job);
    scheduleDecodes();
  }
}

function drainDecodes(): void {
  decodeScheduled = false;
  while (runningDecodes.size < 2) {
    const next = nextDecode();
    if (!next) return;
    const bytes = decodeBytes(next.job.request);
    const current = runningDecodes.values().next().value;
    // A running decode keeps its reservation until it actually returns,
    // including when its frame has been abandoned.
    if (current !== undefined && (next.priority < 2 || bytes + current > DECODED_BUDGET)) return;
    runningDecodes.set(next.job, bytes);
    void runDecode(next.job);
  }
}

function scheduleDecodes(): void {
  if (decodeScheduled) return;
  decodeScheduled = true;
  queueMicrotask(drainDecodes);
}

function load(request: RasterRequest, options: LoadOptions): Promise<void> {
  const existing = jobs.get(request.key);
  if (existing) {
    existing.consumers.push(options);
    scheduleDecodes();
    return existing.promise;
  }
  let finish!: () => void;
  let fail!: (reason: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  jobs.set(request.key, { request, consumers: [options], promise, resolve: finish, reject: fail });
  scheduleDecodes();
  return promise;
}

function displayScale(viewport: Viewport): number {
  return Math.min(1, viewport.scale * viewport.dpr * FIXED_POINT_SCALE);
}

function imageSize(cel: RasterCel, scale: number): Pick<RasterRequest, 'width' | 'height'> {
  return {
    width: Math.max(1, Math.floor(cel.width * scale)),
    height: Math.max(1, Math.floor(cel.height * scale)),
  };
}

export function visibleRasterCells(
  doc: ToonDocument,
  frame: number,
  layers?: readonly number[],
  excludeLayer?: number,
  applyKeyframes = true,
): RasterCel[] {
  const result: RasterCel[] = [];
  for (const [index, layer] of doc.layers.entries()) {
    if (index === excludeLayer) continue;
    if (layer.kind !== 'raster' || layer.hidden || (layers && !layers.includes(index))) continue;
    const state = resolveLayerRenderState(layer, frame, doc.width, doc.height, applyKeyframes);
    if (state.zeroScale || state.opacity <= 0) continue;
    const cel = resolveCell(layer, frame).raster;
    if (cel) result.push(cel);
  }
  return result;
}

export function rasterImages(
  cells: readonly RasterCel[],
  viewport: Viewport,
  sampleScale = displayScale(viewport),
  read?: (hash: string) => Promise<Blob>,
  maxBytes = DECODED_BUDGET,
): {
  viewport: Viewport;
  key: string;
  ready: boolean;
  bitmapBytes: number;
  load: (options?: LoadOptions) => Promise<void>;
  /**
   * Snapshots and pins the currently decoded bitmaps for this visible set so
   * LRU eviction cannot close them while a display handoff is showing them.
   */
  retain: () => { viewport: Viewport; release: () => void };
} {
  if (!cells.length) {
    return {
      viewport,
      key: '',
      ready: true,
      bitmapBytes: 0,
      load: () => Promise.resolve(),
      retain: () => ({ viewport, release: () => {} }),
    };
  }
  const unique = new Map(cells.map((cel) => [cel.hash, cel]));
  let pixels = 0;
  for (const cel of unique.values()) pixels += cel.width * cel.height;
  const scale = Math.min(sampleScale, Math.sqrt(maxBytes / (pixels * 4)));
  const requests = new Map<string, RasterRequest>();
  let bitmapBytes = 0;
  for (const cel of unique.values()) {
    const { width, height } = imageSize(cel, scale);
    requests.set(cel.hash, { key: `${cel.hash}:${width}x${height}`, cel, width, height, read });
    bitmapBytes += width * height * 4;
  }
  const pending = [...requests.values()].filter(({ key }) => !decoded.get(key));
  return {
    key: [...requests.values()].map(({ key }) => key).join(','),
    bitmapBytes,
    viewport: {
      ...viewport,
      raster: (cel) => {
        const request = requests.get(cel.hash);
        return request && decoded.get(request.key);
      },
    },
    ready: pending.length === 0,
    load: async (options = {}) => {
      const { onImageReady, ...interest } = options;
      if (!onImageReady) {
        await Promise.all(pending.map((request) => load(request, interest)));
        return;
      }
      // Keep this request cancellable until all of its images settle. A missing
      // onion drawing can fail independently while its siblings become visible.
      const results = await Promise.allSettled(pending.map(async (request) => {
        await load(request, interest);
        if (!interest.signal?.aborted && decoded.get(request.key)) onImageReady();
      }));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
    retain: () => {
      const snapshot = new Map<string, ImageBitmap>();
      const releases: Array<() => void> = [];
      for (const [hash, req] of requests) {
        const bmp = decoded.get(req.key);
        if (bmp) {
          snapshot.set(hash, bmp);
          releases.push(decoded.pin(bmp));
        }
      }
      return {
        viewport: {
          ...viewport,
          raster: (cel) => snapshot.get(cel.hash),
        },
        release: () => {
          for (const release of releases) release();
          releases.length = 0;
          snapshot.clear();
        },
      };
    },
  };
}

export async function renderRasterFrame(
  renderer: Canvas2DFrameRenderer,
  doc: ToonDocument,
  frame: number,
  target: Canvas2DLike,
  viewport: Viewport,
  read?: (hash: string) => Promise<Blob>,
): Promise<void> {
  const cells = visibleRasterCells(doc, frame);
  const unique = new Map(cells.map((cel) => [cel.hash, cel]));
  const scale = displayScale(viewport);
  let bytes = 0;
  for (const cel of unique.values()) {
    const { width, height } = imageSize(cel, scale);
    bytes += width * height * 4;
  }
  if (read || bytes > DECODED_BUDGET) {
    await renderer.renderWithRaster(doc, frame, target, viewport, (cel) => decode({ cel, ...imageSize(cel, scale) }, read));
    return;
  }
  const images = rasterImages(cells, viewport);
  if (!images.ready) await images.load({ priority: 1 });
  if (cells.some((cel) => !images.viewport.raster?.(cel))) {
    await renderer.renderWithRaster(doc, frame, target, viewport, (cel) => decode({ cel, ...imageSize(cel, scale) }));
    return;
  }
  renderer.render(doc, frame, target, images.viewport);
}
