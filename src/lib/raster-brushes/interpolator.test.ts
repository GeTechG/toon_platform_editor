import { describe, expect, it } from 'bun:test';
import {
  DAB_STRIDE,
  StrokeInterpolator,
  type DabInputSample,
} from './interpolator';
import type { RasterBrushPresetBodyV1 } from './schema';

function basePreset(overrides: Partial<RasterBrushPresetBodyV1> = {}): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id: 'test-dab',
    engine: 'dab',
    engineVersion: 1,
    name: 'Test Dab',
    size: { default: 20, min: 1, max: 200 },
    tip: {
      kind: 'procedural',
      shape: 'circle',
      hardness: 0.5,
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.25, // 20 * 0.25 = 5 px
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 0.8,
      flow: 0.5,
    },
    ...overrides,
  };
}

describe('StrokeInterpolator', () => {
  it('carries over spacing remainder across tiny moves and enforces 0.25px min step', () => {
    const preset = basePreset({
      size: { default: 20, min: 1, max: 200 },
      stroke: { spacing: 0.25, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
    });
    const interp = new StrokeInterpolator(preset, { size: 20, seed: 42 });

    // Initial dab at x=0
    const r0 = interp.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    expect(r0.toIndex - r0.fromIndex).toBe(1);

    // Move by 2px + 2px = 4px (< 5px spacing): no new dab yet
    const r1 = interp.push({ x: 2, y: 0, timeStamp: 10, pointerType: 'mouse' });
    const r2 = interp.push({ x: 4, y: 0, timeStamp: 20, pointerType: 'mouse' });
    expect(r1.toIndex).toBe(1);
    expect(r2.toIndex).toBe(1);

    // Move by another 2px -> total 6px: emits dab at x=5 with remainder 1px
    const r3 = interp.push({ x: 6, y: 0, timeStamp: 30, pointerType: 'mouse' });
    expect(r3.toIndex).toBe(2);
    const dabs = interp.dabs();
    expect(dabs[1 * DAB_STRIDE + 0]).toBeCloseTo(5, 4);

    // Move by 4px -> total 10px: emits dab at x=10
    const r4 = interp.push({ x: 10, y: 0, timeStamp: 40, pointerType: 'mouse' });
    expect(r4.toIndex).toBe(3);
    expect(interp.dabs()[2 * DAB_STRIDE + 0]).toBeCloseTo(10, 4);

    // Tiny brush (size=1, spacing=0.02 -> 0.02px) is clamped to 0.25px min step
    const tiny = new StrokeInterpolator(
      basePreset({
        size: { default: 1, min: 1, max: 10 },
        stroke: { spacing: 0.02, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      }),
      { size: 1, seed: 1 },
    );
    tiny.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    tiny.push({ x: 1, y: 0, timeStamp: 10, pointerType: 'mouse' });
    // At 0.25px step over 1px: x=0, 0.25, 0.5, 0.75, 1.0 -> 5 dabs (not 51)
    expect(tiny.count).toBe(5);
  });

  it('excludes missing sensors BEFORE min/max/average so missing pressure does not corrupt velocity', () => {
    const preset = basePreset({
      size: { default: 100, min: 1, max: 200 },
      stroke: { spacing: 0.1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      dynamics: {
        size: {
          combine: 'min',
          strength: 1,
          bindings: [
            { sensor: 'pressure', curve: [[0, 0.1], [1, 1]] },
            { sensor: 'velocity', curve: [[0, 0.4], [1, 0.4]] },
          ],
        },
        flow: {
          combine: 'max',
          strength: 1,
          bindings: [
            { sensor: 'pressure', curve: [[0, 1], [1, 1]] },
            { sensor: 'velocity', curve: [[0, 0.3], [1, 0.3]] },
          ],
        },
      },
    });

    // Mouse stroke: no pressure sensor. If pressure were treated as 1.0,
    // max(1.0, 0.3) would wrongly be 1.0 instead of 0.3; and if pressure were
    // omitted properly, min([0.4]) === 0.4 and max([0.3]) === 0.3.
    const interp = new StrokeInterpolator(preset, { size: 100, seed: 7 });
    interp.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    const dabs = interp.dabs();
    expect(dabs[2]).toBeCloseTo(40, 3); // size = 100 * 0.4
    expect(dabs[4]).toBeCloseTo(0.15, 3); // flow = 0.5 * 0.3

    // When ALL bindings on a channel use missing sensors: multiplicative -> 1.0, additive -> 0
    const onlyPressure = basePreset({
      size: { default: 50, min: 1, max: 200 },
      dynamics: {
        size: {
          combine: 'min',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 0.2]] }],
        },
        angle: {
          combine: 'average',
          strength: 1,
          bindings: [{ sensor: 'tiltAngle', curve: [[0, 0.5], [1, 0.5]] }],
        },
      },
    });
    const interp2 = new StrokeInterpolator(onlyPressure, { size: 50, seed: 7 });
    interp2.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    expect(interp2.dabs()[2]).toBeCloseTo(50, 3); // multiplier 1.0
    expect(interp2.dabs()[5]).toBeCloseTo(0, 4); // additive 0
  });

  it('produces bit-identical dab streams for pen or indeterminate pointer starting at 0.5 regardless of event batching', () => {
    const preset = basePreset({
      size: { default: 20, min: 1, max: 200 },
      stroke: {
        spacing: 0.2,
        scatterRadius: 0.2,
        rotationMode: 'random',
        rotationJitterDeg: 90,
        stabilizer: 'none',
      },
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
        },
        opacity: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0.1], [1, 1]] }],
        },
      },
    });

    // Case A: pen starting with 0.5 then shifting to 0.2
    const penSamples: DabInputSample[] = [
      { x: 0, y: 0, pressure: 0.5, timeStamp: 0, pointerType: 'pen' },
      { x: 10, y: 0, pressure: 0.5, timeStamp: 10, pointerType: 'pen' },
      { x: 20, y: 0, pressure: 0.2, timeStamp: 20, pointerType: 'pen' },
      { x: 30, y: 0, pressure: 0.8, timeStamp: 30, pointerType: 'pen' },
    ];
    const penIncremental = new StrokeInterpolator(preset, { size: 20, seed: 12345 });
    for (const s of penSamples) {
      const res = penIncremental.push(s);
      expect(res.rebuilt).toBe(false); // pen is causally active from sample 0
    }
    const penBatched = new StrokeInterpolator(preset, { size: 20, seed: 12345 });
    penBatched.pushBatch(penSamples);
    expect(Array.from(penIncremental.dabs())).toEqual(Array.from(penBatched.dabs()));

    // Case B: indeterminate touch/generic pointer starting at 0.5, then real pressure 0.2 arrives
    const touchSamples: DabInputSample[] = [
      { x: 0, y: 0, pressure: 0.5, timeStamp: 0, pointerType: 'touch' },
      { x: 10, y: 0, pressure: 0.5, timeStamp: 10, pointerType: 'touch' },
      { x: 20, y: 0, pressure: 0.2, timeStamp: 20, pointerType: 'touch' },
      { x: 30, y: 0, pressure: 0.8, timeStamp: 30, pointerType: 'touch' },
    ];
    const touchIncremental = new StrokeInterpolator(preset, { size: 20, seed: 999 });
    let sawRebuild = false;
    for (const s of touchSamples) {
      const res = touchIncremental.push(s);
      if (res.rebuilt) sawRebuild = true;
    }
    expect(sawRebuild).toBe(true);

    const touchBatched = new StrokeInterpolator(preset, { size: 20, seed: 999 });
    touchBatched.pushBatch(touchSamples);
    expect(Array.from(touchIncremental.dabs())).toEqual(Array.from(touchBatched.dabs()));
  });

  it('uses deterministic Mulberry32 and EMA velocity with tau=20ms normalized to 2.0 px/ms', () => {
    const preset = basePreset({
      stroke: {
        spacing: 0.25,
        scatterRadius: 0.5,
        rotationMode: 'random',
        rotationJitterDeg: 180,
        stabilizer: 'none',
      },
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'velocity', curve: [[0, 0.2], [1, 1]] }],
        },
      },
    });
    const run1 = new StrokeInterpolator(preset, { size: 20, seed: 777 });
    const run2 = new StrokeInterpolator(preset, { size: 20, seed: 777 });
    const samples: DabInputSample[] = [
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 40, y: 0, timeStamp: 20, pointerType: 'mouse' }, // 2.0 px/ms
      { x: 80, y: 0, timeStamp: 40, pointerType: 'mouse' },
    ];
    run1.pushBatch(samples);
    run2.pushBatch(samples);
    expect(run1.dabs()).toBeInstanceOf(Float32Array);
    expect(Array.from(run1.dabs())).toEqual(Array.from(run2.dabs()));
    // Velocity increases from 0 toward 1.0 -> later dabs are larger than the first dab
    const firstSize = run1.dabs()[0 * DAB_STRIDE + 2];
    const lastSize = run1.dabs()[(run1.count - 1) * DAB_STRIDE + 2];
    expect(lastSize).toBeGreaterThan(firstSize);
  });

  it('applies spacing dynamics across every gap emitted within a single long segment (F8)', () => {
    const preset = basePreset({
      size: { default: 10, min: 1, max: 100 },
      stroke: {
        spacing: 1,
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
      dynamics: {
        spacing: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0.5], [1, 0.5]] }],
        },
      },
    });
    const interp = new StrokeInterpolator(preset, { size: 10, seed: 42 });
    interp.pushBatch([
      { x: 0, y: 0, pressure: 0.5, timeStamp: 0, pointerType: 'pen' },
      { x: 25, y: 0, pressure: 0.5, timeStamp: 25, pointerType: 'pen' },
    ]);
    const xs: number[] = [];
    const buf = interp.dabs();
    for (let i = 0; i < interp.count; i++) {
      xs.push(Math.round(buf[i * DAB_STRIDE] * 100) / 100);
    }
    expect(xs).toEqual([0, 5, 10, 15, 20, 25]);
  });

  it('persists random dynamic spacing across collinear segment boundaries without resetting next gap (F8)', () => {
    const preset = basePreset({
      size: { default: 10, min: 1, max: 100 },
      stroke: {
        spacing: 1,
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
      dynamics: {
        spacing: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'random', curve: [[0, 0.25], [1, 1.5]] }],
        },
      },
    });
    const single = new StrokeInterpolator(preset, { size: 10, seed: 1 });
    single.pushBatch([
      { x: 0, y: 0, pressure: 0.5, timeStamp: 0, pointerType: 'pen' },
      { x: 25, y: 0, pressure: 0.5, timeStamp: 25, pointerType: 'pen' },
    ]);

    const split = new StrokeInterpolator(preset, { size: 10, seed: 1 });
    split.pushBatch([
      { x: 0, y: 0, pressure: 0.5, timeStamp: 0, pointerType: 'pen' },
      { x: 8, y: 0, pressure: 0.5, timeStamp: 8, pointerType: 'pen' },
      { x: 25, y: 0, pressure: 0.5, timeStamp: 25, pointerType: 'pen' },
    ]);

    expect(split.count).toBe(single.count);
    const singleXs = Array.from({ length: single.count }, (_, i) => Number(single.dabs()[i * DAB_STRIDE].toFixed(4)));
    const splitXs = Array.from({ length: split.count }, (_, i) => Number(split.dabs()[i * DAB_STRIDE].toFixed(4)));
    expect(splitXs).toEqual(singleXs);
  });
});
