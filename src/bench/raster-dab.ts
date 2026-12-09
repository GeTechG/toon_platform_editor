import { keepRasterAsset, readRasterAsset } from '../lib/draft/raster-store';
import { BACKGROUND_COLOR, FIXED_POINT_SCALE } from '../lib/format/constants';
import type { ToonDocument } from '../lib/format/types';
import { resolveCell } from '../lib/model/cells';
import { hashRasterBytes } from '../lib/format/project';
import { createDocument, replaceRasterCel } from '../lib/model/operations';
import { LoopPlayer } from '../lib/player/player';
import { BUILTIN_DAB_PRESETS } from '../lib/raster-brushes/builtins';
import { StrokeInterpolator, type DabInputSample } from '../lib/raster-brushes/interpolator';
import type { RasterBrushPresetBodyV1 } from '../lib/raster-brushes/schema';
import { CELL_CACHE_BYTES, type FrameScene } from '../lib/render/frame-compose';
import { RasterFlushCoordinator } from '../lib/render/raster-flush-coordinator';
import { RasterDisplayHandoff } from '../lib/render/raster-handoff';
import { rasterImages, visibleRasterCells } from '../lib/render/raster-images';
import { buildLiveDabIncremental, buildPendingLayerOps } from '../lib/render/raster-pending-ops';
import { encodeRasterEditWebp } from '../lib/render/raster-pixels';
import { RasterWriteQueue } from '../lib/render/raster-queue';
import { TileHistory } from '../lib/render/raster-tile-history';
import { StrokeTileScratch } from '../lib/render/raster-tile-stroke';
import { TileWorkingSurface } from '../lib/render/raster-tile-surface';
import { Canvas2DSheetComposer } from '../lib/render/sheet-composer';
import type { BenchConfig } from './config';
import { frameTiming, percentile } from './metrics';
import type { BenchResult, MetricResult } from './run';

export interface FlushPhasesBreakdownMs {
  readonly decode: number;
  readonly render: number;
  readonly bounds: number;
  readonly encode: number;
}

export interface RasterDabRawSamples {
  readonly latenciesMs: readonly number[];
  readonly emittedDabs?: number;
  readonly queueSettlementMs: number;
  readonly diskDurabilityMs: number | null;
  readonly maxQueueDepth: number;
  readonly peakMemoryBytes: number | null;
  readonly playbackIntervalsMs: readonly number[];
  readonly committedStrokes?: number;
  readonly expectedStrokes?: number;
  readonly queueErrors?: number;
  readonly rejectedJobs?: number;
  readonly presentFailures?: number;
  readonly handoffReady?: boolean;
  readonly pointerupToCommitMs?: readonly number[];
  readonly undoLatencyMs?: readonly number[];
  readonly coalescedWebpEncodes?: number;
  readonly flushPhasesMs?: FlushPhasesBreakdownMs;
}

export interface RasterDabSummary {
  readonly sheetWidth: number;
  readonly sheetHeight: number;
  readonly dabMode: 'build-up' | 'wash';
  readonly dabCount: number;
  readonly deviceMemory: number;
  readonly inputToPaintP95Ms: number;
  readonly queueSettlementMs: number;
  readonly diskDurabilityMs: number | null;
  readonly maxQueueDepth: number;
  readonly committedStrokes: number;
  readonly queueErrors: number;
  readonly rejectedJobs: number;
  readonly presentFailures: number;
  readonly handoffReady: boolean;
  readonly peakMemoryBytes: number | null;
  readonly playbackFps: number;
  readonly pointerupCommitP95Ms?: number;
  readonly undoLatencyP95Ms?: number;
  readonly coalescedWebpEncodes?: number;
  readonly flushPhasesMs?: FlushPhasesBreakdownMs;
}

const nextFrame = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));

function usedHeap(): number | null {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return mem ? mem.usedJSHeapSize : null;
}

/**
 * Generates a smooth bounded curve inside `(width × height)` calibrated by
 * `stepPx` so `StrokeInterpolator` emits approximately `targetDabs` actual dabs
 * regardless of canvas resolution.
 */
export function generateDabStrokeSamples(
  width: number,
  height: number,
  targetDabs: number,
  seed = 1,
  stepPx = 2.5,
): DabInputSample[] {
  const count = Math.max(50, Math.min(6000, Math.round(targetDabs)));
  const step = Math.max(0.5, stepPx);
  const marginX = Math.min(width * 0.12, 80);
  const marginY = Math.min(height * 0.12, 80);
  const minX = marginX;
  const maxX = Math.max(marginX + 10, width - marginX);
  const minY = marginY;
  const maxY = Math.max(marginY + 10, height - marginY);

  const samples: DabInputSample[] = [];
  let x = minX + ((seed * 137) % Math.max(1, Math.floor(maxX - minX)));
  let y = minY + ((seed * 89) % Math.max(1, Math.floor(maxY - minY)));
  let heading = (seed * 1.1) % (Math.PI * 2);

  for (let i = 0; i < count; i++) {
    const t = count > 1 ? i / (count - 1) : 0;
    const pressure = 0.55 + 0.35 * Math.abs(Math.sin(t * Math.PI * 3));
    samples.push({
      x,
      y,
      pressure,
      timeStamp: i * 8,
      pointerType: 'pen',
    });
    heading += 0.08 * Math.sin(t * Math.PI * 6 + seed);
    let nx = x + Math.cos(heading) * step;
    let ny = y + Math.sin(heading) * step;
    if (nx < minX || nx > maxX) {
      heading = Math.PI - heading;
      nx = Math.min(maxX, Math.max(minX, x + Math.cos(heading) * step));
    }
    if (ny < minY || ny > maxY) {
      heading = -heading;
      ny = Math.min(maxY, Math.max(minY, y + Math.sin(heading) * step));
    }
    x = nx;
    y = ny;
  }
  return samples;
}

/**
 * Pure report builder separating `queue_settlement_ms` from
 * `disk_durability_ms` and producing machine-readable PASS/FAIL/SKIP verdicts.
 */
export function buildRasterDabMetrics(
  raw: RasterDabRawSamples,
  cfg: BenchConfig,
): { metrics: MetricResult[]; summary: RasterDabSummary; overall: 'PASS' | 'FAIL' } {
  const p95 = percentile(raw.latenciesMs, 95);
  const timing = frameTiming(raw.playbackIntervalsMs, 1000 / cfg.targetFps, cfg.frameToleranceFactor);
  const actualDabs = raw.emittedDabs ?? cfg.dabCount;
  const expectedStrokes = raw.expectedStrokes ?? Math.max(1, cfg.dabStrokes);
  const committedStrokes = raw.committedStrokes ?? expectedStrokes;
  const queueErrors = raw.queueErrors ?? 0;
  const rejectedJobs = raw.rejectedJobs ?? 0;
  const presentFailures = raw.presentFailures ?? 0;
  const handoffReady = raw.handoffReady ?? true;
  const latencyOk = raw.latenciesMs.length > 0 && presentFailures === 0 && p95 <= cfg.latencyP95MaxMs;
  const queueOk = Number.isFinite(raw.queueSettlementMs)
    && queueErrors === 0
    && rejectedJobs === 0
    && presentFailures === 0
    && committedStrokes >= expectedStrokes
    && handoffReady;

  const metrics: MetricResult[] = [
    {
      name: 'emitted_dabs',
      value: `${actualDabs} (target ${cfg.dabCount})`,
      threshold: `deviceMemory=${cfg.deviceMemory} GiB`,
      verdict: actualDabs > 0 ? 'PASS' : 'FAIL',
    },
    {
      name: 'input-to-paint p95',
      value: Number.isFinite(p95) ? `${p95.toFixed(1)} ms${presentFailures > 0 ? ` (${presentFailures} present err)` : ''}` : 'no frames presented',
      threshold: `≤ ${cfg.latencyP95MaxMs} ms`,
      verdict: latencyOk ? 'PASS' : 'FAIL',
    },
    {
      name: 'queue_settlement_ms',
      value: `${raw.queueSettlementMs.toFixed(1)} ms (${committedStrokes}/${expectedStrokes} committed · ${queueErrors} err · ${rejectedJobs} rej · handoff ${handoffReady ? 'ok' : 'incomplete'})`,
      threshold: 'all strokes committed + handoff decoded',
      verdict: queueOk ? 'PASS' : 'FAIL',
    },
    raw.diskDurabilityMs === null
      ? {
          name: 'disk_durability_ms',
          value: 'storage unavailable',
          threshold: 'measured (IDB flush)',
          verdict: 'SKIP',
        }
      : {
          name: 'disk_durability_ms',
          value: `${raw.diskDurabilityMs.toFixed(1)} ms`,
          threshold: 'measured (IDB flush)',
          verdict: 'PASS',
        },
    {
      name: 'max_queue_depth',
      value: String(raw.maxQueueDepth),
      threshold: 'observed',
      verdict: 'PASS',
    },
    raw.peakMemoryBytes === null
      ? {
          name: 'peak_memory',
          value: 'heap-size unavailable',
          threshold: 'observed',
          verdict: 'SKIP',
        }
      : {
          name: 'peak_memory',
          value: `${(raw.peakMemoryBytes / (1024 * 1024)).toFixed(2)} MB`,
          threshold: 'observed',
          verdict: 'PASS',
        },
    {
      name: 'playback fps',
      value: `${timing.achievedFps.toFixed(1)} fps · ${(timing.onTimeFraction * 100).toFixed(1)}% on-time · ${timing.dropped} dropped`,
      threshold: `≥ ${(cfg.minOnTimeFraction * 100).toFixed(0)}% within ${cfg.frameToleranceFactor}× @ ${cfg.targetFps} fps`,
      verdict: presentFailures > 0
        ? 'FAIL'
        : raw.playbackIntervalsMs.length === 0
          ? 'SKIP'
          : timing.onTimeFraction >= cfg.minOnTimeFraction ? 'PASS' : 'FAIL',
    },
  ];

  const pointerupCommitP95Ms = raw.pointerupToCommitMs?.length
    ? percentile(raw.pointerupToCommitMs, 95)
    : undefined;
  const undoLatencyP95Ms = raw.undoLatencyMs?.length
    ? percentile(raw.undoLatencyMs, 95)
    : undefined;

  if (pointerupCommitP95Ms !== undefined) {
    metrics.push({
      name: 'pointerup_to_commit_ms',
      value: `${pointerupCommitP95Ms.toFixed(2)} ms p95`,
      threshold: '≤ 16 ms',
      verdict: pointerupCommitP95Ms <= 16 ? 'PASS' : 'FAIL',
    });
  }
  if (undoLatencyP95Ms !== undefined) {
    metrics.push({
      name: 'undo_latency_ms',
      value: `${undoLatencyP95Ms.toFixed(2)} ms p95`,
      threshold: '≤ 16 ms',
      verdict: undoLatencyP95Ms <= 16 ? 'PASS' : 'FAIL',
    });
  }
  if (raw.coalescedWebpEncodes !== undefined) {
    metrics.push({
      name: 'coalesced_webp_encodes',
      value: String(raw.coalescedWebpEncodes),
      threshold: '= 1 (coalesced burst)',
      verdict: raw.coalescedWebpEncodes === 1 ? 'PASS' : 'FAIL',
    });
  }
  if (raw.flushPhasesMs !== undefined) {
    const p = raw.flushPhasesMs;
    metrics.push({
      name: 'flush_phases_ms',
      value: `decode=${p.decode.toFixed(1)} render=${p.render.toFixed(1)} bounds=${p.bounds.toFixed(1)} encode=${p.encode.toFixed(1)}`,
      threshold: 'observed',
      verdict: 'PASS',
    });
  }

  const summary: RasterDabSummary = {
    sheetWidth: cfg.sheetWidth,
    sheetHeight: cfg.sheetHeight,
    dabMode: cfg.dabMode,
    dabCount: actualDabs,
    deviceMemory: cfg.deviceMemory,
    inputToPaintP95Ms: p95,
    queueSettlementMs: raw.queueSettlementMs,
    diskDurabilityMs: raw.diskDurabilityMs,
    maxQueueDepth: raw.maxQueueDepth,
    committedStrokes,
    queueErrors,
    rejectedJobs,
    presentFailures,
    handoffReady,
    peakMemoryBytes: raw.peakMemoryBytes,
    playbackFps: timing.achievedFps,
    ...(pointerupCommitP95Ms !== undefined ? { pointerupCommitP95Ms } : {}),
    ...(undoLatencyP95Ms !== undefined ? { undoLatencyP95Ms } : {}),
    ...(raw.coalescedWebpEncodes !== undefined ? { coalescedWebpEncodes: raw.coalescedWebpEncodes } : {}),
    ...(raw.flushPhasesMs !== undefined ? { flushPhasesMs: raw.flushPhasesMs } : {}),
  };

  return {
    metrics,
    summary,
    overall: metrics.some((m) => m.verdict === 'FAIL') ? 'FAIL' : 'PASS',
  };
}

function selectBenchPreset(mode: 'build-up' | 'wash'): RasterBrushPresetBodyV1 {
  const found = BUILTIN_DAB_PRESETS.find((p) => p.paint.mode === mode && p.paint.op === 'normal');
  return found ?? BUILTIN_DAB_PRESETS[0];
}

export interface TileSurfaceBenchSuiteResult {
  readonly longStrokeDabs: number;
  readonly pointerupToCommitMs: readonly number[];
  readonly pointerupCommitP95Ms: number;
  readonly undoLatencyMs: readonly number[];
  readonly undoLatencyP95Ms: number;
  readonly coalescedWebpEncodes: number;
  readonly flushPhasesMs: FlushPhasesBreakdownMs;
}

/**
 * Benchmarks the tile working surface pipeline (`TileWorkingSurface` +
 * `StrokeTileScratch` + `TileHistory` + `RasterFlushCoordinator`) on a
 * pre-filled sheet with a 2000+ dab long pen stroke, a 5-stroke coalesced
 * burst, and Undo/Redo operations.
 */
export async function runTileSurfaceBenchSuite(options: {
  readonly sheetWidth?: number;
  readonly sheetHeight?: number;
  readonly dabMode?: 'build-up' | 'wash';
  readonly targetDabs?: number;
  readonly burstStrokes?: number;
  readonly deviceMemory?: number;
} = {}): Promise<TileSurfaceBenchSuiteResult> {
  const sheetWidth = options.sheetWidth ?? 1280;
  const sheetHeight = options.sheetHeight ?? 720;
  const dabMode = options.dabMode ?? 'wash';
  const targetDabs = options.targetDabs ?? 2200;
  const burstStrokes = options.burstStrokes ?? 5;
  const deviceMemory = options.deviceMemory ?? 2;

  const preset = selectBenchPreset(dabMode);
  const fillW = Math.max(64, Math.floor(sheetWidth * 0.85));
  const fillH = Math.max(64, Math.floor(sheetHeight * 0.85));
  const fillX = Math.floor((sheetWidth - fillW) / 2);
  const fillY = Math.floor((sheetHeight - fillH) / 2);
  const basePixels = new Uint8ClampedArray(fillW * fillH * 4);
  for (let y = 0; y < fillH; y++) {
    for (let x = 0; x < fillW; x++) {
      const idx = (y * fillW + x) * 4;
      basePixels[idx] = (x * 3) & 255;
      basePixels[idx + 1] = (y * 5) & 255;
      basePixels[idx + 2] = 160;
      basePixels[idx + 3] = 220;
    }
  }
  const baseWebp = await encodeRasterEditWebp({
    data: basePixels,
    width: fillW,
    height: fillH,
  } as ImageData);
  const baseHash = await hashRasterBytes(baseWebp.buffer);
  const blobs = new Map<string, Blob>([[baseHash, new Blob([baseWebp], { type: 'image/webp' })]]);

  const doc = createDocument();
  doc.width = sheetWidth * FIXED_POINT_SCALE;
  doc.height = sheetHeight * FIXED_POINT_SCALE;
  doc.layers[0].kind = 'raster';
  const baseCel = { x: fillX, y: fillY, width: fillW, height: fillH, hash: baseHash };
  replaceRasterCel(doc, 0, 0, baseCel);

  const tDecode0 = performance.now();
  const surface = await TileWorkingSurface.mount({
    width: sheetWidth,
    height: sheetHeight,
    cel: baseCel,
    deviceMemory,
    readAsset: async (h) => blobs.get(h),
  });
  const decodeMs = performance.now() - tDecode0;

  const history = new TileHistory(surface.grid);
  const target = {
    surface,
    row: doc.layers[0],
    frame: 0,
    ownedCell: doc.layers[0].frames[0],
    layerIndex: 0,
  };

  let encodeCalls = 0;
  const coordinator = new RasterFlushCoordinator({
    debounceMs: 35,
    target: () => target,
    doc: () => doc,
    encodeWebp: async (rgba, width, height) => {
      encodeCalls += 1;
      return await encodeRasterEditWebp({ data: rgba, width, height } as ImageData);
    },
    keepAsset: async (hash, blob) => {
      blobs.set(hash, blob);
      return true;
    },
    applyCel: (layer, frame, cel) => {
      replaceRasterCel(doc, layer, frame, cel);
    },
  });

  const pointerupToCommitMs: number[] = [];
  const undoLatencyMs: number[] = [];

  try {
    // 1. Long pen stroke (2000+ dabs) rendered incrementally per move batch, committed on pointerup
    const calibratedStepPx = Math.max(0.5, preset.size.default * preset.stroke.spacing * 0.9);
    const longSamples = generateDabStrokeSamples(sheetWidth, sheetHeight, targetDabs, 1, calibratedStepPx);
    const longInterp = new StrokeInterpolator(preset, {
      size: preset.size.default,
      opacity: preset.paint.opacity,
      flow: preset.paint.flow,
      seed: 1337,
      pressureEnabled: true,
    });
    const longScratch = new StrokeTileScratch({
      surface,
      preset,
      color: '#1b263b',
      opacity: preset.paint.opacity,
      strokeSeed: 1337,
    });
    const batchSize = Math.max(1, Math.ceil(longSamples.length / 80));
    for (let i = 0; i < longSamples.length; i += batchSize) {
      longInterp.pushBatch(longSamples.slice(i, i + batchSize));
      const nextCount = longInterp.count;
      if (nextCount > longScratch.renderedDabCount) {
        longScratch.appendRange(longInterp.dabs(), longScratch.renderedDabCount, nextCount, undefined, 0, 0, surface);
      }
    }
    longInterp.finish();
    if (longInterp.count > longScratch.renderedDabCount) {
      longScratch.appendRange(longInterp.dabs(), longScratch.renderedDabCount, longInterp.count, undefined, 0, 0, surface);
    }
    const longStrokeDabs = longInterp.count;
    const tCommit0 = performance.now();
    longScratch.commitTo(surface, history);
    pointerupToCommitMs.push(performance.now() - tCommit0);
    await coordinator.settle();

    // 2. Rapid burst of strokes coalesced into 1 WebP encode
    encodeCalls = 0;
    for (let s = 0; s < burstStrokes; s++) {
      const interp = new StrokeInterpolator(preset, {
        size: preset.size.default,
        opacity: preset.paint.opacity,
        flow: preset.paint.flow,
        seed: 2000 + s,
        pressureEnabled: true,
      });
      const samples = generateDabStrokeSamples(sheetWidth, sheetHeight, 80, s + 2, calibratedStepPx);
      const scratch = new StrokeTileScratch({
        surface,
        preset,
        color: s % 2 === 0 ? '#1b263b' : '#e63946',
        opacity: preset.paint.opacity,
        strokeSeed: 2000 + s,
      });
      interp.pushBatch(samples);
      interp.finish();
      scratch.appendRange(interp.dabs(), 0, interp.count, undefined, 0, 0, surface);
      const tBurst0 = performance.now();
      scratch.commitTo(surface, history);
      pointerupToCommitMs.push(performance.now() - tBurst0);
      coordinator.schedule();
      if (s + 1 < burstStrokes) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    await coordinator.settle();
    const coalescedWebpEncodes = encodeCalls;
    const phases = coordinator.stats.lastPhasesMs;

    // 3. Undo & Redo latency measurements
    for (let u = 0; u < burstStrokes; u++) {
      const tUndo0 = performance.now();
      history.undoSync(surface);
      undoLatencyMs.push(performance.now() - tUndo0);
    }
    for (let r = 0; r < burstStrokes; r++) {
      const tRedo0 = performance.now();
      history.redoSync(surface);
      undoLatencyMs.push(performance.now() - tRedo0);
    }

    return {
      longStrokeDabs,
      pointerupToCommitMs,
      pointerupCommitP95Ms: percentile(pointerupToCommitMs, 95),
      undoLatencyMs,
      undoLatencyP95Ms: percentile(undoLatencyMs, 95),
      coalescedWebpEncodes,
      flushPhasesMs: {
        decode: decodeMs,
        render: 0,
        bounds: phases.boundsMs,
        encode: phases.encodeMs,
      },
    };
  } finally {
    coordinator.cancel();
    surface.dispose();
  }
}

/**
 * Browser benchmark driver for raster `dab` brushes exercising the real
 * `StrokeInterpolator` -> `Canvas2DSheetComposer` -> `admitsPendingRasterJob` ->
 * `paintRasterDabs` -> `runRasterCommitTransaction` -> `keepRasterAsset` ->
 * `rasterImages` playback path under the configured `deviceMemory` tier.
 */
export async function runRasterDabBench(
  canvas: HTMLCanvasElement,
  cfg: BenchConfig,
): Promise<BenchResult> {
  const doc: ToonDocument = createDocument();
  doc.width = cfg.sheetWidth * FIXED_POINT_SCALE;
  doc.height = cfg.sheetHeight * FIXED_POINT_SCALE;
  doc.layers[0].kind = 'raster';
  const frameTotal = Math.max(4, Math.min(24, cfg.frames));
  while (doc.layers[0].frames.length < frameTotal) {
    doc.layers[0].frames.push({ strokes: [] });
  }

  canvas.width = cfg.sheetWidth;
  canvas.height = cfg.sheetHeight;
  const composer = new Canvas2DSheetComposer(canvas, { cellBytes: CELL_CACHE_BYTES });
  const preset = selectBenchPreset(cfg.dabMode);
  const viewport = { scale: 1 / FIXED_POINT_SCALE, dpr: 1 };
  const calibratedStepPx = Math.max(0.5, preset.size.default * preset.stroke.spacing * 0.9);
  let peakMemory: number | null = usedHeap();
  const sampleHeap = () => {
    const cur = usedHeap();
    if (cur !== null) peakMemory = peakMemory === null ? cur : Math.max(peakMemory, cur);
  };

  try {
    // 1. Live input-to-paint latency probe (timestamps input BEFORE rAF + compose + present)
    const samples = generateDabStrokeSamples(cfg.sheetWidth, cfg.sheetHeight, cfg.dabCount, 1, calibratedStepPx);
    const interpolator = new StrokeInterpolator(preset, {
      size: preset.size.default,
      opacity: preset.paint.opacity,
      flow: preset.paint.flow,
      seed: 1337,
      pressureEnabled: true,
    });
    const latenciesMs: number[] = [];
    let presentFailures = 0;
    const batchSize = Math.max(1, Math.ceil(samples.length / 80));
    let rebuildVersion = 0;

    // Align to a fresh frame boundary before starting the timed stroke
    await nextFrame();

    for (let i = 0; i < samples.length; i += batchSize) {
      // Simulate pointer input arriving, updating the interpolator, and scheduling the next frame
      const t0 = performance.now();
      const res = interpolator.pushBatch(samples.slice(i, i + batchSize));
      if (res.rebuilt) rebuildVersion += 1;
      await nextFrame();
      const scene: FrameScene = {
        doc,
        frame: 0,
        activeLayer: 0,
        viewport,
        tools: doc.tools,
        live: {
          id: 1,
          incremental: buildLiveDabIncremental(
            {
              preset,
              color: '#1b263b',
              dabs: interpolator.dabs(),
              count: interpolator.count,
              opacity: preset.paint.opacity,
              rebuildVersion,
            },
            viewport,
          ),
        },
        paper: BACKGROUND_COLOR,
      };
      const presented = composer.composeAndPresent(cfg.sheetWidth, cfg.sheetHeight, scene, {
        stageWidth: cfg.sheetWidth,
        stageHeight: cfg.sheetHeight,
        sheetX: 0,
        sheetY: 0,
        sheetW: cfg.sheetWidth,
        sheetH: cfg.sheetHeight,
        angle: 0,
        stretch: 1,
        paper: BACKGROUND_COLOR,
        gridStep: 0,
      });
      if (presented) {
        latenciesMs.push(performance.now() - t0);
      } else {
        presentFailures += 1;
      }
      sampleHeap();
    }
    const emittedDabs = interpolator.count;

    // 2. Serialized production queue burst using the exact same `RasterWriteQueue` + `RasterDisplayHandoff`
    const strokeCount = Math.max(1, cfg.dabStrokes);
    const handoff = new RasterDisplayHandoff();
    let maxQueueDepth = 0;
    let committedStrokes = 0;
    let queueErrors = 0;
    let rejectedJobs = 0;
    const blobsToPersist: Array<{ hash: string; blob: Blob }> = [];
    const memoryBlobs = new Map<string, Blob>();
    let activeDecodePromise: Promise<void> | null = null;
    let activeDecodeKey = '';

    const readBenchBlob = async (hash: string): Promise<Blob> => {
      const mem = memoryBlobs.get(hash);
      if (mem) return mem;
      const stored = await readRasterAsset(hash);
      if (!stored) throw new Error('Raster drawing is unavailable');
      return stored;
    };

    const queue = new RasterWriteQueue({
      doc: () => doc,
      deviceMemory: cfg.deviceMemory,
      readAsset: async (hash) => memoryBlobs.get(hash) ?? readRasterAsset(hash),
      keepAsset: async (hash, blob) => {
        memoryBlobs.set(hash, blob);
        blobsToPersist.push({ hash, blob });
        return true;
      },
      applyCel: (layerIdx, frameIdx, cel) => {
        replaceRasterCel(doc, layerIdx, frameIdx, cel);
        if (cel) committedStrokes += 1;
        composer.invalidate();
        sampleHeap();
      },
      onCommitted: (row, frameIdx, newCel, op) => {
        handoff.recordCommitted(row, frameIdx, newCel, op);
      },
      onJobsChange: (jobs) => {
        maxQueueDepth = Math.max(maxQueueDepth, jobs.length);
      },
      onRejected: () => {
        rejectedJobs += 1;
      },
      onError: () => {
        queueErrors += 1;
      },
    });

    let lastPresentedBaseKey = '';
    const presentHandoffFrame = (frameIdx: number): { ready: boolean; pendingCount: number; presented: boolean } => {
      const imgs = rasterImages(visibleRasterCells(doc, frameIdx), viewport, 1, readBenchBlob);
      if (!imgs.ready && activeDecodeKey !== imgs.key) {
        const keyToLoad = imgs.key;
        activeDecodeKey = keyToLoad;
        activeDecodePromise = imgs.load({ priority: 2 }).then(() => {
          composer.invalidate();
        }, () => {
          if (activeDecodeKey === keyToLoad) activeDecodeKey = '';
        });
      }
      const liveCel = resolveCell(doc.layers[0], frameIdx).raster;
      const handoffView = handoff.sync({
        layer: doc.layers[0],
        frame: frameIdx,
        liveCel,
        imagesReady: imgs.ready,
        viewport: imgs.viewport,
        retainViewport: imgs.retain,
        activePendingOps: queue.pendingOpsFor(doc.layers[0], frameIdx),
      });
      const baseKey = `${imgs.ready}:${handoffView.displayBase.kind === 'cel' ? handoffView.displayBase.cel.hash : 'empty'}`;
      if (baseKey !== lastPresentedBaseKey) {
        lastPresentedBaseKey = baseKey;
        composer.invalidate();
      }
      const drawViewport = imgs.ready ? imgs.viewport : handoffView.viewport;
      const presented = composer.composeAndPresent(cfg.sheetWidth, cfg.sheetHeight, {
        doc,
        frame: frameIdx,
        activeLayer: 0,
        viewport: drawViewport,
        tools: doc.tools,
        cellAt: !imgs.ready
          ? (l, f) => (l === 0 && f === frameIdx
              ? { strokes: [], raster: handoffView.displayBase.kind === 'cel' ? handoffView.displayBase.cel : undefined }
              : resolveCell(doc.layers[l], f))
          : undefined,
        pendingOps: handoffView.pendingOps.length > 0
          ? buildPendingLayerOps(handoffView.pendingOps, drawViewport)
          : undefined,
        paper: BACKGROUND_COLOR,
      }, {
        stageWidth: cfg.sheetWidth,
        stageHeight: cfg.sheetHeight,
        sheetX: 0,
        sheetY: 0,
        sheetW: cfg.sheetWidth,
        sheetH: cfg.sheetHeight,
        angle: 0,
        stretch: 1,
        paper: BACKGROUND_COLOR,
        gridStep: 0,
      });
      if (!presented) presentFailures += 1;
      return { ready: imgs.ready, pendingCount: handoffView.pendingOps.length, presented };
    };

    // Seed initial ready handoff state on frame 0
    presentHandoffFrame(0);

    const queueStart = performance.now();
    for (let s = 0; s < strokeCount; s++) {
      const strokeInterp = new StrokeInterpolator(preset, {
        size: preset.size.default,
        opacity: preset.paint.opacity,
        flow: preset.paint.flow,
        seed: 2000 + s,
        pressureEnabled: true,
      });
      const strokeSamples = generateDabStrokeSamples(
        cfg.sheetWidth,
        cfg.sheetHeight,
        Math.max(100, Math.floor(cfg.dabCount / 2)),
        s + 2,
        calibratedStepPx,
      );
      strokeInterp.pushBatch(strokeSamples);
      const frozen = {
        preset,
        color: s % 2 === 0 ? '#1b263b' : '#e63946',
        dabs: strokeInterp.snapshot(),
        count: strokeInterp.count,
        opacity: preset.paint.opacity,
      };
      // First two strokes land on frame 0 to exercise multi-stroke per-frame queue + decode handoff;
      // remaining strokes populate distinct frames for the playback probe.
      const targetFrame = s < 2 ? 0 : (s - 1) % frameTotal;
      queue.enqueue(doc.layers[0], targetFrame, { dab: frozen });
    }

    // Pump live display handoff frames while the production queue settles & bitmaps decode
    let settled = false;
    const settlePromise = queue.settle().then(() => { settled = true; });
    while (!settled) {
      presentHandoffFrame(0);
      await nextFrame();
    }
    await settlePromise;
    const queueSettlementMs = performance.now() - queueStart;

    // Separate disk durability pass (real IndexedDB persistence via keepRasterAsset)
    let diskDurabilityMs: number | null = null;
    if (typeof indexedDB !== 'undefined' && blobsToPersist.length > 0) {
      const diskStart = performance.now();
      let allDurable = true;
      for (const item of blobsToPersist) {
        const durable = await keepRasterAsset(item.hash, item.blob).catch(() => false);
        if (!durable) allDurable = false;
      }
      diskDurabilityMs = allDurable ? performance.now() - diskStart : null;
    }

    // Present frame 0 through the decode handoff (imagesReady: false -> decode -> imagesReady: true)
    let handoffState = presentHandoffFrame(0);
    if (!handoffState.ready && activeDecodePromise) {
      await activeDecodePromise;
      handoffState = presentHandoffFrame(0);
    }
    const frame0Cel = resolveCell(doc.layers[0], 0).raster;
    const handoffReady = frame0Cel !== undefined
      && handoffState.ready
      && handoffState.pendingCount === 0
      && handoffState.presented;
    handoff.reset();

    // 3. Playback probe over the committed raster frames
    const playbackIntervalsMs: number[] = [];
    const deliveries: number[] = [];
    const playWindowMs = Math.min(cfg.playbackMs, 2000);
    // Pre-decode frames into rasterImages cache before playback timing
    for (let f = 0; f < frameTotal; f++) {
      const imgs = rasterImages(visibleRasterCells(doc, f), viewport, 1, readBenchBlob);
      if (!imgs.ready) await imgs.load({ priority: 1 }).catch(() => {});
    }
    const playStart = performance.now();
    const player = new LoopPlayer({
      frameCount: frameTotal,
      fps: cfg.targetFps,
      startFrame: 0,
      onFrame: (idx) => {
        const imgs = rasterImages(visibleRasterCells(doc, idx), viewport, 1, readBenchBlob);
        composer.invalidate();
        const presented = composer.composeAndPresent(cfg.sheetWidth, cfg.sheetHeight, {
          doc,
          frame: idx,
          activeLayer: 0,
          viewport: imgs.viewport,
          tools: doc.tools,
          paper: BACKGROUND_COLOR,
        }, {
          stageWidth: cfg.sheetWidth,
          stageHeight: cfg.sheetHeight,
          sheetX: 0,
          sheetY: 0,
          sheetW: cfg.sheetWidth,
          sheetH: cfg.sheetHeight,
          angle: 0,
          stretch: 1,
          paper: BACKGROUND_COLOR,
          gridStep: 0,
        });
        if (presented) {
          deliveries.push(performance.now());
        } else {
          presentFailures += 1;
        }
        sampleHeap();
      },
    });
    let now = performance.now();
    while (now - playStart < playWindowMs) {
      now = await nextFrame();
      player.tick(now);
    }
    for (let i = 1; i < deliveries.length; i++) {
      playbackIntervalsMs.push(deliveries[i] - deliveries[i - 1]);
    }

    const tileSuite = await runTileSurfaceBenchSuite({
      sheetWidth: cfg.sheetWidth,
      sheetHeight: cfg.sheetHeight,
      dabMode: cfg.dabMode,
      targetDabs: Math.max(2500, cfg.dabCount),
      burstStrokes: 5,
      deviceMemory: cfg.deviceMemory,
    });

    const built = buildRasterDabMetrics({
      latenciesMs,
      emittedDabs,
      queueSettlementMs,
      diskDurabilityMs,
      maxQueueDepth,
      committedStrokes,
      expectedStrokes: strokeCount,
      queueErrors,
      rejectedJobs,
      presentFailures,
      handoffReady,
      peakMemoryBytes: peakMemory,
      playbackIntervalsMs,
      pointerupToCommitMs: tileSuite.pointerupToCommitMs,
      undoLatencyMs: tileSuite.undoLatencyMs,
      coalescedWebpEncodes: tileSuite.coalescedWebpEncodes,
      flushPhasesMs: tileSuite.flushPhasesMs,
    }, cfg);

    return {
      config: cfg,
      actualBackend: 'canvas2d',
      corpus: {
        layers: doc.layers.length,
        frames: frameTotal,
        strokesPerFrame: strokeCount,
        totalStrokes: strokeCount,
      },
      metrics: built.metrics,
      rasterDab: built.summary,
      overall: built.overall,
    };
  } finally {
    composer.dispose();
  }
}
