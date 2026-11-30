import { describe, expect, it } from 'bun:test';
import { BUILTIN_DAB_PRESETS } from '../lib/raster-brushes/builtins';
import { StrokeInterpolator } from '../lib/raster-brushes/interpolator';
import { configFromQuery, DEFAULT_CONFIG } from './config';
import { buildRasterDabMetrics, generateDabStrokeSamples } from './raster-dab';

describe('raster dab benchmark configuration and metrics', () => {
  it('parses raster-dab query parameters for 1280x720 and 1920x1920 build-up/wash profiles', () => {
    const cfg1 = configFromQuery('?profile=raster-dab&sheetWidth=1920&sheetHeight=1920&dabMode=wash&dabCount=1000&deviceMemory=2');
    expect(cfg1.profile).toBe('raster-dab');
    expect(cfg1.sheetWidth).toBe(1920);
    expect(cfg1.sheetHeight).toBe(1920);
    expect(cfg1.dabMode).toBe('wash');
    expect(cfg1.dabCount).toBe(1000);
    expect(cfg1.deviceMemory).toBe(2);

    // Default profile stays vector for backwards compatibility
    const def = configFromQuery('');
    expect(def.profile).toBe('vector');
    expect(def.sheetWidth).toBe(1280);
    expect(def.sheetHeight).toBe(720);
  });

  it('generates calibrated pointer samples emitting close to targetDabs even on 1920x1920 (F12)', () => {
    const preset = BUILTIN_DAB_PRESETS[0];
    const stepPx = Math.max(0.5, preset.size.default * preset.stroke.spacing * 0.9);
    const samples = generateDabStrokeSamples(1920, 1920, 400, 1, stepPx);
    expect(samples.length).toBe(400);
    const interp = new StrokeInterpolator(preset, {
      size: preset.size.default,
      opacity: preset.paint.opacity,
      flow: preset.paint.flow,
      seed: 1337,
      pressureEnabled: true,
    });
    interp.pushBatch(samples);
    // Actual emitted dab count stays close to target 400 (never 5,000+!)
    expect(interp.count).toBeGreaterThanOrEqual(250);
    expect(interp.count).toBeLessThanOrEqual(650);
  });

  it('builds machine-readable metrics separating queue_settlement_ms from disk_durability_ms with PASS/FAIL/SKIP verdicts', () => {
    const cfg = { ...DEFAULT_CONFIG, profile: 'raster-dab' as const, sheetWidth: 1280, sheetHeight: 720, dabMode: 'build-up' as const, dabCount: 300 };

    const passReport = buildRasterDabMetrics({
      latenciesMs: [4, 6, 8, 12, 18, 22],
      emittedDabs: 312,
      queueSettlementMs: 140.5,
      diskDurabilityMs: 210.2,
      maxQueueDepth: 4,
      peakMemoryBytes: 42 * 1024 * 1024,
      playbackIntervalsMs: [41, 42, 41, 42, 41],
    }, cfg);

    expect(passReport.overall).toBe('PASS');
    expect(passReport.summary.dabCount).toBe(312);
    expect(passReport.summary.queueSettlementMs).toBeCloseTo(140.5, 1);
    expect(passReport.summary.diskDurabilityMs).toBeCloseTo(210.2, 1);
    expect(passReport.summary.maxQueueDepth).toBe(4);
    expect(passReport.summary.peakMemoryBytes).toBe(42 * 1024 * 1024);
    expect(passReport.metrics.map((m) => m.name)).toEqual([
      'emitted_dabs',
      'input-to-paint p95',
      'queue_settlement_ms',
      'disk_durability_ms',
      'max_queue_depth',
      'peak_memory',
      'playback fps',
    ]);
    expect(passReport.metrics[1].verdict).toBe('PASS');

    // Fails when input-to-paint p95 > 32ms; marks peak_memory & disk_durability_ms SKIP when unavailable
    const failReport = buildRasterDabMetrics({
      latenciesMs: [10, 20, 45, 50],
      queueSettlementMs: 80,
      diskDurabilityMs: null,
      maxQueueDepth: 2,
      peakMemoryBytes: null,
      playbackIntervalsMs: [40, 41, 42],
    }, cfg);
    expect(failReport.overall).toBe('FAIL');
    expect(failReport.metrics.find((m) => m.name === 'input-to-paint p95')?.verdict).toBe('FAIL');
    expect(failReport.metrics.find((m) => m.name === 'disk_durability_ms')?.verdict).toBe('SKIP');
    expect(failReport.metrics.find((m) => m.name === 'peak_memory')?.verdict).toBe('SKIP');

    // F16: MUST FAIL overall if queued strokes fail to encode or decode handoff never completes
    const encodeFailedReport = buildRasterDabMetrics({
      latenciesMs: [5, 6, 8],
      emittedDabs: 300,
      queueSettlementMs: 50,
      diskDurabilityMs: null,
      maxQueueDepth: 2,
      committedStrokes: 0,
      expectedStrokes: 2,
      queueErrors: 2,
      rejectedJobs: 0,
      handoffReady: false,
      peakMemoryBytes: 10 * 1024 * 1024,
      playbackIntervalsMs: [41, 42, 41],
    }, cfg);
    expect(encodeFailedReport.overall).toBe('FAIL');
    expect(encodeFailedReport.metrics.find((m) => m.name === 'queue_settlement_ms')?.verdict).toBe('FAIL');

    // F16: MUST FAIL overall when composeAndPresent refuses frames (`presentFailures > 0`, zero presented frames)
    const refusedPresentReport = buildRasterDabMetrics({
      latenciesMs: [],
      emittedDabs: 300,
      queueSettlementMs: 50,
      diskDurabilityMs: null,
      maxQueueDepth: 2,
      committedStrokes: 2,
      expectedStrokes: 2,
      queueErrors: 0,
      rejectedJobs: 0,
      presentFailures: 57,
      handoffReady: false,
      peakMemoryBytes: 10 * 1024 * 1024,
      playbackIntervalsMs: [],
    }, cfg);
    expect(refusedPresentReport.overall).toBe('FAIL');
    expect(refusedPresentReport.metrics.find((m) => m.name === 'input-to-paint p95')?.verdict).toBe('FAIL');
    expect(refusedPresentReport.metrics.find((m) => m.name === 'queue_settlement_ms')?.verdict).toBe('FAIL');
    expect(refusedPresentReport.metrics.find((m) => m.name === 'playback fps')?.verdict).toBe('FAIL');
  });
});
