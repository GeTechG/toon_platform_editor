import { describe, expect, it } from 'bun:test';
import {
  DAB_ANGLE,
  DAB_ASPECT,
  DAB_DARKEN,
  DAB_HUE_DELTA,
  DAB_MIRROR_FLAGS,
  DAB_SAT_DELTA,
  DAB_SHARPNESS,
  DAB_SIZE,
  DAB_SOFTNESS,
  DAB_STRIDE,
  DAB_VAL_DELTA,
  evaluateCurve,
  StrokeInterpolator,
  type DabInputSample,
} from './interpolator';
import { validateRasterBrushPresetBodyV1, type RasterBrushPresetBodyV1 } from './schema';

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
  it('keeps a rotated sheet tip aligned with a physical pen tilted right', () => {
    const base = basePreset();
    const preset = basePreset({ stroke: { ...base.stroke, penTiltRotation: true } });
    const pen = new StrokeInterpolator(preset, { viewAngle: 90 });
    pen.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'pen', tiltX: 30, tiltY: 0 });
    expect(pen.dabs()[DAB_ANGLE]).toBeCloseTo(-Math.PI / 2);
  });

  it('retains a size curve that triples diameter with a pen while the mouse uses the base size', () => {
    const parsed = validateRasterBrushPresetBodyV1(basePreset({
      dynamics: { size: { combine: 'multiply', strength: 1, bindings: [
        { sensor: 'tiltMagnitude', curve: [[0, 1], [1, 1 / 3]], outputScale: 3 },
      ] } },
    }));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const pen = new StrokeInterpolator(parsed.value, { size: 20 });
    pen.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'pen', tiltX: 0, tiltY: 0 });
    expect(pen.dabs()[DAB_SIZE]).toBe(60);
    const mouse = new StrokeInterpolator(parsed.value, { size: 20 });
    mouse.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    expect(mouse.dabs()[DAB_SIZE]).toBe(20);
  });

  it('respects a preset minimum gap when diameter-scaled spacing is smaller', () => {
    const base = basePreset();
    const preset = basePreset({ stroke: { ...base.stroke, spacing: 0.08, minSpacingPx: 1 } });
    const interp = new StrokeInterpolator(preset, { size: 4, seed: 42 });
    interp.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    interp.push({ x: 2.2, y: 0, timeStamp: 10, pointerType: 'mouse' });
    expect(interp.count).toBe(3);
    expect(interp.dabs()[2 * DAB_STRIDE]).toBeCloseTo(2);
  });

  it('adds pen tilt and barrel rotation to the tip angle and crosses the barrel seam by the shortest path', () => {
    const base = basePreset();
    const preset = basePreset({
      tip: { ...base.tip, angleDeg: 30 },
      stroke: { ...base.stroke, penTiltRotation: true, penTwistRotation: true },
    });
    const interp = new StrokeInterpolator(preset, { size: 20, seed: 42 });
    interp.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'pen', tiltX: 0, tiltY: 30, twist: 350 });
    interp.push({ x: 10, y: 0, timeStamp: 10, pointerType: 'pen', tiltX: 0, tiltY: 30, twist: 10 });
    const middle = interp.dabs()[DAB_STRIDE + DAB_ANGLE];
    expect(Math.cos(middle)).toBeCloseTo(-0.5);
    expect(Math.sin(middle)).toBeCloseTo(Math.sqrt(3) / 2);
    const mouse = new StrokeInterpolator(preset, { size: 20, seed: 42 });
    mouse.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    expect(mouse.dabs()[DAB_ANGLE]).toBeCloseTo(Math.PI / 6);
  });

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

  it('evaluates Krita natural cubic splines with isCorner, clamping, and matches Ink_Pen_Texturized curve', () => {
    // 2-point curve stays linear even in cubic mode
    expect(evaluateCurve([[0, 0], [1, 1]], 0.37, 'cubic')).toBeCloseTo(0.37, 5);

    // Non-linear 3-point curve: cubic spline is smooth and strictly curves above linear at midpoints of concave arch
    const arch = [[0, 0], [0.5, 0.8], [1, 0]] as const;
    const midLeftLinear = evaluateCurve(arch, 0.25, 'linear'); // 0.4
    const midLeftCubic = evaluateCurve(arch, 0.25, 'cubic');
    expect(midLeftCubic).toBeGreaterThan(midLeftLinear);

    // Krita Ink_Pen_Texturized pressure curve exact sample check
    const inkCurve = [
      [0, 0.331658],
      [0.576744, 0.557789],
      [0.739535, 1],
      [1, 0.236181],
    ] as const;
    expect(evaluateCurve(inkCurve, 0, 'cubic')).toBeCloseTo(0.331658, 4);
    expect(evaluateCurve(inkCurve, 0.739535, 'cubic')).toBeCloseTo(1, 4);
    expect(evaluateCurve(inkCurve, 1, 'cubic')).toBeCloseTo(0.236181, 4);
    // Clamping outside y in [0, 1] when spline overshoots near peak 1.0
    for (let x = 0; x <= 1; x += 0.02) {
      const y = evaluateCurve(inkCurve, x, 'cubic');
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
    }

    // isCorner breaks C1 continuity (V-shape reduces to two straight lines)
    const vCurve = [[0, 1], [0.5, 0, true], [1, 1]] as const;
    expect(evaluateCurve(vCurve, 0.25, 'cubic')).toBeCloseTo(0.5, 4);
    expect(evaluateCurve(vCurve, 0.75, 'cubic')).toBeCloseTo(0.5, 4);
  });

  it('uses Krita speed normalization (30 px/ms), strengthMode scale, add/difference combine, and extended sensors deterministically', () => {
    // 1. Speed normalization 30 px/ms + strengthMode: 'scale' + cubic curve (Ink_Pen_Texturized profile)
    const speedPreset = basePreset({
      size: { default: 20, min: 1, max: 200 },
      curveInterpolation: 'cubic',
      strengthMode: 'scale',
      velocityNormPxPerMs: 30,
      stroke: { spacing: 0.5, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 0.9,
          bindings: [
            { sensor: 'velocity', curve: [[0, 1], [0.102174, 0.0150754]] },
          ],
        },
      },
    });
    // Normal stroke at 0.8 px/ms: v = 0.8/30 ≈ 0.0267 -> curve ~0.74 -> scaled size = 20 * 0.9 * 0.74 ≈ 13.3 px (no collapse to 2px!)
    const normalInterp = new StrokeInterpolator(speedPreset, { size: 20, seed: 42 });
    for (let i = 0; i <= 10; i++) {
      normalInterp.push({ x: i * 8, y: 0, timeStamp: i * 10, pointerType: 'mouse' });
    }
    const normalLastSize = normalInterp.dabs()[(normalInterp.count - 1) * DAB_STRIDE + 2];
    expect(normalLastSize).toBeGreaterThan(10);
    expect(normalLastSize).toBeLessThan(18.5);

    // Fast flick at 3.5 px/ms: v >= 0.102 -> curve = 0.0150754 -> scaled size = max(0.5, 20 * 0.9 * 0.0150754) = 0.5
    const fastInterp = new StrokeInterpolator(speedPreset, { size: 20, seed: 42 });
    for (let i = 0; i <= 10; i++) {
      fastInterp.push({ x: i * 35, y: 0, timeStamp: i * 10, pointerType: 'mouse' });
    }
    const fastLastSize = fastInterp.dabs()[(fastInterp.count - 1) * DAB_STRIDE + 2];
    expect(fastLastSize).toBeLessThan(2);

    // 2. combine: 'add' and 'difference' + fade / time / tiltX / tiltY / distance(length, periodic) / randomStroke
    const multiPreset = basePreset({
      size: { default: 100, min: 1, max: 300 },
      strengthMode: 'scale',
      stroke: { spacing: 0.1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      dynamics: {
        size: {
          combine: 'add',
          strength: 0.5,
          bindings: [
            { sensor: 'tiltX', curve: [[0, 0.4], [1, 0.4]] },
            { sensor: 'tiltY', curve: [[0, 0.8], [1, 0.8]] },
          ],
        },
        flow: {
          combine: 'difference',
          strength: 1,
          bindings: [
            { sensor: 'fade', curve: [[0, 0], [1, 1]], length: 2, periodic: false },
            { sensor: 'randomStroke', curve: [[0, 0.2], [1, 0.2]] },
          ],
        },
        opacity: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'time', curve: [[0, 1], [1, 0.2]], length: 100, periodic: false }],
        },
      },
    });
    const mInterp = new StrokeInterpolator(multiPreset, { size: 100, seed: 55 });
    mInterp.pushBatch([
      { x: 0, y: 0, tiltX: 0, tiltY: 0, pressure: 0.5, timeStamp: 0, pointerType: 'touch' },
      { x: 200, y: 0, tiltX: 0, tiltY: 0, pressure: 0.2, timeStamp: 100, pointerType: 'touch' },
    ]);
    // size: add(0.4, 0.8) = 1.2 * strength(0.5) = 0.6 -> 100 * 0.6 = 60
    expect(mInterp.dabs()[0 * DAB_STRIDE + 2]).toBeCloseTo(60, 2);
    // flow at dab 0 (fade=0 -> 0, randomStroke=0.2) -> diff=0.2 -> baseFlow(0.5)*0.2 = 0.1
    expect(mInterp.dabs()[0 * DAB_STRIDE + 4]).toBeCloseTo(0.1, 2);
    // opacity at t=0 -> 1.0 * 0.8 = 0.8; last dab at x=198 (t=99ms) -> (1 - 0.8*0.99)*0.8 = 0.1664
    expect(mInterp.dabs()[0 * DAB_STRIDE + 3]).toBeCloseTo(0.8, 2);
    expect(mInterp.dabs()[(mInterp.count - 1) * DAB_STRIDE + 3]).toBeCloseTo(0.1664, 3);

    // Causal replay with randomStroke stays deterministic across single vs split push
    const singleRun = new StrokeInterpolator(multiPreset, { size: 100, seed: 55 });
    singleRun.pushBatch([
      { x: 0, y: 0, tiltX: 0, tiltY: 0, pressure: 0.5, timeStamp: 0, pointerType: 'touch' },
      { x: 200, y: 0, tiltX: 0, tiltY: 0, pressure: 0.2, timeStamp: 100, pointerType: 'touch' },
    ]);
    expect(Array.from(mInterp.dabs())).toEqual(Array.from(singleRun.dabs()));
  });

  it('computes AutoSpacing, directional Scatter X/Y, Ratio/Softness/Sharpness/Mirror channels, alignOutline, and DrawingAngle fanCorners', () => {
    // 1. AutoSpacing: coeff * sqrt(d) vs fixed spacing
    const autoIso = basePreset({
      size: { default: 100, min: 1, max: 200 },
      tip: { kind: 'procedural', shape: 'ellipse', hardness: 0.5, aspect: 0.25, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true },
      stroke: {
        spacing: 0.5,
        autoSpacing: { enabled: true, coeff: 0.5, isotropic: true },
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
    });
    const autoInterp = new StrokeInterpolator(autoIso, { size: 100, seed: 1 });
    autoInterp.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 20, y: 0, timeStamp: 20, pointerType: 'mouse' },
    ]);
    // 0.5 * sqrt(100) = 5 px step -> 0, 5, 10, 15, 20 -> 5 dabs
    expect(autoInterp.count).toBe(5);
    expect(autoInterp.dabs()[1 * DAB_STRIDE + 0]).toBeCloseTo(5, 4);

    // Anisotropic horizontal segment with aspect=0.25 -> height=25 -> sy = 0.5 * sqrt(25) = 2.5, sx = 5 -> along x step = 5
    // Move vertically (0, 0) -> (0, 10): along y step = 2.5 -> 0, 2.5, 5, 7.5, 10 -> 5 dabs
    const autoAniso = basePreset({
      ...autoIso,
      stroke: { ...autoIso.stroke, autoSpacing: { enabled: true, coeff: 0.5, isotropic: false } },
    });
    const anisoV = new StrokeInterpolator(autoAniso, { size: 100, seed: 1 });
    anisoV.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 0, y: 10, timeStamp: 10, pointerType: 'mouse' },
    ]);
    // Sample 0 doesn't know heading yet -> initial step = sx = 5; then vertical segment uses sy = 0.5 * sqrt(25) = 2.5 -> 0, 5, 7.5, 10 -> 4 dabs
    expect(anisoV.count).toBe(4);
    expect(anisoV.dabs()[2 * DAB_STRIDE + 1] - anisoV.dabs()[1 * DAB_STRIDE + 1]).toBeCloseTo(2.5, 4);

    // 2. Scatter AxisX only (along heading) vs AxisY only (perpendicular)
    const scatterYOnly = basePreset({
      size: { default: 20, min: 1, max: 100 },
      stroke: {
        spacing: 0.5,
        scatterRadius: 1,
        scatterAxisX: false,
        scatterAxisY: true,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
    });
    const syInterp = new StrokeInterpolator(scatterYOnly, { size: 20, seed: 11 });
    syInterp.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 40, y: 0, timeStamp: 40, pointerType: 'mouse' },
    ]);
    // Horizontal movement -> AxisY scatters strictly vertically, dab 1 x stays at 10
    expect(syInterp.dabs()[1 * DAB_STRIDE + 0]).toBeCloseTo(10, 4);
    expect(Math.abs(syInterp.dabs()[1 * DAB_STRIDE + 1])).toBeGreaterThan(0);

    // 3. Ratio, Softness, Sharpness, Mirror channels & alignOutline
    const chPreset = basePreset({
      size: { default: 20, min: 1, max: 100 },
      strengthMode: 'scale',
      sharpness: { softness: 35, alignOutline: true, threshold: 0.22 },
      tip: { kind: 'procedural', shape: 'ellipse', hardness: 0.5, aspect: 0.5, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: false, mirrorX: true, mirrorY: false },
      dynamics: {
        ratio: { combine: 'multiply', strength: 0.5, bindings: [{ sensor: 'pressure', curve: [[0, 1], [1, 1]] }] },
        softness: { combine: 'multiply', strength: 0.6, bindings: [{ sensor: 'pressure', curve: [[0, 0.5], [1, 0.5]] }] },
        sharpness: { combine: 'multiply', strength: 0.8, bindings: [{ sensor: 'pressure', curve: [[0, 0.5], [1, 0.5]] }] },
        mirror: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 0]] }] },
      },
    });
    const chInterp = new StrokeInterpolator(chPreset, { size: 20, seed: 3 });
    chInterp.push({ x: 10.4, y: 20.6, pressure: 0.5, timeStamp: 0, pointerType: 'pen' });
    const cdabs = chInterp.dabs();
    // ratio mult = 0.5 * 1 = 0.5 -> DAB_ASPECT = 0.5 * 0.5 = 0.25
    expect(cdabs[DAB_ASPECT]).toBeCloseTo(0.25, 4);
    // softness = 0.6 * 0.5 = 0.3
    expect(cdabs[DAB_SOFTNESS]).toBeCloseTo(0.3, 4);
    // sharpness threshold = 0.8 * 0.5 = 0.4 -> DAB_SHARPNESS = 1.4
    expect(cdabs[DAB_SHARPNESS]).toBeCloseTo(1.4, 4);
    // alignOutline at threshold=0.4: 0.4 * 10 + 0.6 * 10.4 = 10.24
    expect(cdabs[0]).toBeCloseTo(10.24, 3);
    // mirror curve outputs 0 (< 0.5) -> no flip -> DAB_MIRROR_FLAGS = 0 despite mirrorX: true
    expect(cdabs[DAB_MIRROR_FLAGS]).toBe(0);

    // 4. DrawingAngle fanCorners & lockedAngleMode & dynamics.rotation
    const fanPreset = basePreset({
      size: { default: 10, min: 1, max: 100 },
      stroke: {
        spacing: 2,
        scatterRadius: 0,
        rotationMode: 'follow',
        rotationJitterDeg: 0,
        stabilizer: 'none',
        drawingAngle: { offsetDeg: 0, locked: false, fanCorners: true, fanCornersStepDeg: 30 },
      },
    });
    const fanInterp = new StrokeInterpolator(fanPreset, { size: 10, seed: 1 });
    fanInterp.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 40, y: 0, timeStamp: 10, pointerType: 'mouse' }, // heading = 0 rad
      { x: 40, y: 40, timeStamp: 20, pointerType: 'mouse' }, // sudden 90deg turn -> fans 2 intermediate angles (30deg, 60deg)!
    ]);
    const angles: number[] = [];
    for (let i = 0; i < fanInterp.count; i++) {
      angles.push(Number(((fanInterp.dabs()[i * DAB_STRIDE + DAB_ANGLE] * 180) / Math.PI).toFixed(1)));
    }
    expect(angles.some((a) => a > 10 && a < 80)).toBe(true);

    // 5. dynamics.rotation must NOT double-apply strength
    const rotPreset = basePreset({
      dynamics: {
        rotation: { combine: 'multiply', strength: 0.5, bindings: [{ sensor: 'pressure', curve: [[0, 0], [0.5, 0.5], [1, 1]] }] },
      },
    });
    const rotMid = new StrokeInterpolator(rotPreset, { seed: 1 });
    rotMid.push({ x: 10, y: 10, pressure: 0.5, timeStamp: 0, pointerType: 'pen' });
    expect(rotMid.dabs()[DAB_ANGLE]).toBeCloseTo(0, 5);

    const rotLow = new StrokeInterpolator(rotPreset, { seed: 1 });
    rotLow.pushBatch([
      { x: 10, y: 10, pressure: 0.01, timeStamp: 0, pointerType: 'pen' },
      { x: 30, y: 10, pressure: 0.01, timeStamp: 10, pointerType: 'pen' },
    ]);
    // At curve ~0.01, (1 - 2*0.01) * 0.5 * PI ~= 0.49 * PI (not 0.245 * PI)
    expect(rotLow.dabs()[DAB_ANGLE]).toBeCloseTo(0.49 * Math.PI, 1);
  });

  it('selects deterministic 2D multi-axis pipe frames (pressure + incremental, tiltX/tiltY/velocity) (Task 5.2)', () => {
    // 2D axes: axis 0 rank=2 (pressure: low -> 0, high -> 1), axis 1 rank=3 (incremental: 0,1,2)
    // Total frames = 6 -> frame = axis0 * 3 + axis1
    const multiPipe = basePreset({
      size: { default: 10, min: 1, max: 100 },
      stroke: { spacing: 1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      tip: {
        kind: 'pipe',
        assetHash: 'a'.repeat(64),
        frameCount: 6,
        select: 'pressure',
        axes: [
          { rank: 2, select: 'pressure' },
          { rank: 3, select: 'incremental' },
        ],
        colorMode: 'alpha',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    const interp = new StrokeInterpolator(multiPipe, { seed: 7 });
    interp.pushBatch([
      { x: 0, y: 0, pressure: 0.1, timeStamp: 0, pointerType: 'pen' }, // axis0=0, axis1=0 -> 0
      { x: 10, y: 0, pressure: 0.1, timeStamp: 10, pointerType: 'pen' }, // axis0=0, axis1=1 -> 1
      { x: 20, y: 0, pressure: 0.9, timeStamp: 20, pointerType: 'pen' }, // axis0=1, axis1=2 -> 5
      { x: 30, y: 0, pressure: 0.9, timeStamp: 30, pointerType: 'pen' }, // axis0=1, axis1=0 -> 3
    ]);
    expect(interp.count).toBe(4);
    const frames = [0, 1, 2, 3].map((i) => Math.round(interp.dabs()[i * DAB_STRIDE + 6]));
    expect(frames).toEqual([0, 1, 5, 3]);
  });

  it('generates synchronized maskingDabs for preset.maskingBrush with masterSizeCoeff and causal rebuild (Task 6.2)', () => {
    const maskSubPreset = basePreset({
      id: 'mask-inner',
      size: { default: 10, min: 1, max: 200 },
      stroke: { spacing: 0.25, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      dynamics: {
        size: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }] },
      },
    });
    const hostPreset = basePreset({
      size: { default: 20, min: 1, max: 200 },
      stroke: { spacing: 0.5, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: true,
        masterSizeCoeff: 1.5,
        preset: maskSubPreset,
      },
    });

    const interp = new StrokeInterpolator(hostPreset, { size: 20, seed: 42, pressureEnabled: true });
    // Indeterminate mouse/initial sample at 0.5, then pen-like real pressure 0.8 -> triggers causal rebuild of both!
    const r1 = interp.push({ x: 0, y: 0, pressure: 0.5, timeStamp: 0 });
    expect(r1.rebuilt).toBe(false);
    expect(interp.maskingCount).toBe(1);
    // Inactive pressure -> base size * 1.5 = 30 -> at spacing 0.25, step ~ 7.5
    expect(interp.maskingDabs()![DAB_SIZE]).toBeCloseTo(30, 4);

    const r2 = interp.push({ x: 30, y: 0, pressure: 0.8, timeStamp: 20 });
    expect(r2.rebuilt).toBe(true);
    expect(interp.maskingCount).toBeGreaterThan(2);
    expect(interp.maskingSnapshot()!.length).toBe(interp.maskingCount * DAB_STRIDE);

    // Batched fresh run produces identical maskingDabs
    const batched = new StrokeInterpolator(hostPreset, { size: 20, seed: 42, pressureEnabled: true });
    batched.pushBatch([
      { x: 0, y: 0, pressure: 0.5, timeStamp: 0 },
      { x: 30, y: 0, pressure: 0.8, timeStamp: 20 },
    ]);
    expect(batched.maskingCount).toBe(interp.maskingCount);
    expect(batched.maskingSnapshot()).toEqual(interp.maskingSnapshot());
  });

  it('supports Airbrush tick/finish with ignoreSpacing, dynamics.rate, and maskingBrush forwarding (Task 6.3)', () => {
    const airPreset = basePreset({
      stroke: {
        spacing: 0.5,
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
        airbrush: { rateHz: 20, ignoreSpacing: true },
      },
      dynamics: {
        rate: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.5], [1, 2]] }] },
      },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: true,
        masterSizeCoeff: 1,
        preset: basePreset({
          id: 'air-mask',
          stroke: {
            spacing: 0.5,
            scatterRadius: 0,
            rotationMode: 'fixed',
            rotationJitterDeg: 0,
            stabilizer: 'none',
            airbrush: { rateHz: 20, ignoreSpacing: true },
          },
        }),
      },
    });

    const interp = new StrokeInterpolator(airPreset, { seed: 9, pressureEnabled: true });
    // Before first sample tick is no-op
    expect(interp.tick(100)).toEqual({ fromIndex: 0, toIndex: 0, rebuilt: false });

    // Moving 100px with ignoreSpacing=true emits ONLY the initial dab on push, suppressing distance dabs
    interp.push({ x: 0, y: 0, pressure: 0.5, timeStamp: 0, pointerType: 'mouse' });
    interp.push({ x: 100, y: 0, pressure: 0.5, timeStamp: 10, pointerType: 'mouse' });
    expect(interp.count).toBe(1);
    expect(interp.maskingCount).toBe(1);

    // At 20Hz base rate (50ms interval): advancing to t=130ms emits 2 ticks (50ms, 100ms) -> count=3
    const t1 = interp.tick(130);
    expect(t1.fromIndex).toBe(1);
    expect(t1.toIndex).toBe(3);
    expect(interp.count).toBe(3);
    expect(interp.maskingCount).toBe(3);

    // Non-airbrush preset tick is a no-op
    const plain = new StrokeInterpolator(basePreset());
    plain.push({ x: 0, y: 0, pressure: 0.5, timeStamp: 0 });
    expect(plain.tick(500)).toEqual({ fromIndex: 1, toIndex: 1, rebuilt: false });

    // finish(timeStamp) flushes final tick and locks out subsequent ticks
    const fin = interp.finish(160);
    expect(fin.toIndex).toBe(4);
    expect(interp.tick(1000)).toEqual({ fromIndex: 4, toIndex: 4, rebuilt: false });

    // dynamics.rate with pen pressure=1 doubles rate (20Hz * 2 = 40Hz -> 25ms interval)
    const fast = new StrokeInterpolator(airPreset, { seed: 9, pressureEnabled: true });
    fast.push({ x: 0, y: 0, pressure: 1.0, timeStamp: 0, pointerType: 'pen' });
    fast.tick(105); // floor(105 / 25) = 4 ticks -> total 5 dabs
    expect(fast.count).toBe(5);
  });

  it('writes HSV and Darken channel deltas into dab buffer slots 13..16 (Task 6.3)', () => {
    const noColor = new StrokeInterpolator(basePreset());
    noColor.push({ x: 0, y: 0, pressure: 0.5, timeStamp: 0 });
    expect(noColor.dabs()[DAB_HUE_DELTA]).toBe(0);
    expect(noColor.dabs()[DAB_SAT_DELTA]).toBe(0);
    expect(noColor.dabs()[DAB_VAL_DELTA]).toBe(0);
    expect(noColor.dabs()[DAB_DARKEN]).toBe(0);

    const hsvPreset = basePreset({
      dynamics: {
        hue: { combine: 'multiply', strength: 0.5, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
        saturation: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
        value: { combine: 'multiply', strength: 0.5, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
        darken: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
      },
    });
    const interp = new StrokeInterpolator(hsvPreset, { pressureEnabled: true });
    // At pressure=1 (pen): eval = 1
    // hue: strength * (1 - 2*1) = -0.5; sat: ((1*1)+(0.5-0.5))*2-1 = 1; val: ((1*0.5)+(0.5-0.25))*2-1 = 0.5; darken: 1
    interp.push({ x: 0, y: 0, pressure: 1, timeStamp: 0, pointerType: 'pen' });
    const dabs = interp.dabs();
    expect(dabs[DAB_HUE_DELTA]).toBeCloseTo(-0.5, 4);
    expect(dabs[DAB_SAT_DELTA]).toBeCloseTo(1, 4);
    expect(dabs[DAB_VAL_DELTA]).toBeCloseTo(0.5, 4);
    expect(dabs[DAB_DARKEN]).toBeCloseTo(1, 4);
  });

  it('preserves legacy v1 velocity-selected pipe frame selection when no axes or Krita smoother is used (F8)', () => {
    const legacyPipe = basePreset({
      size: { default: 10, min: 1, max: 100 },
      stroke: { spacing: 1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      tip: {
        kind: 'pipe',
        assetHash: 'b'.repeat(64),
        frameCount: 8,
        select: 'velocity',
        colorMode: 'alpha',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    const interp = new StrokeInterpolator(legacyPipe, { seed: 1 });
    interp.pushBatch([
      { x: 0, y: 0, pressure: 0.5, timeStamp: 0 },
      { x: 20, y: 0, pressure: 0.5, timeStamp: 20 },
    ]);
    // Legacy EMA speed ~0.632 px/ms / 2.0 norm = 0.316 -> floor(0.316 * 8) = frame 2 (NOT Krita log(speed+1)/3 = 1)
    const lastIdx = interp.count - 1;
    expect(Math.round(interp.dabs()[lastIdx * DAB_STRIDE + 6])).toBe(2);
  });

  it('emits masking airbrush dabs on tick even when primary preset is not an airbrush (F13)', () => {
    const maskAirOnly = basePreset({
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: {
          ...basePreset(),
          id: 'mask-air',
          stroke: {
            spacing: 0.25,
            scatterRadius: 0,
            rotationMode: 'fixed',
            rotationJitterDeg: 0,
            stabilizer: 'none',
            airbrush: { rateHz: 20, ignoreSpacing: false },
          },
        },
      },
    });
    const interp = new StrokeInterpolator(maskAirOnly, { seed: 4 });
    interp.push({ x: 10, y: 10, pressure: 0.5, timeStamp: 0 });
    expect(interp.count).toBe(1);
    expect(interp.maskingCount).toBe(1);
    interp.tick(130);
    expect(interp.count).toBe(1);
    expect(interp.maskingCount).toBe(3);
  });

  it('enforces 0.5px Krita minimum spacing and per-axis anisotropic autoSpacing clamping without breaking native 0.25px', () => {
    // Ink_Pen_Texturized-like Krita preset: diameter=20, aspect=0.35, autoSpacingCoeff=0.05
    // At size=20: sx = 0.05 * sqrt(20) = 0.2236 < 0.5, sy = 0.05 * sqrt(7) = 0.1323 < 0.5 -> clamped to 0.5px
    const kritaAuto = basePreset({
      size: { default: 20, min: 1, max: 300 },
      velocityNormPxPerMs: 30,
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.5,
        falloff: 'default',
        aspect: 0.35,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      stroke: {
        spacing: 0.1,
        autoSpacing: { enabled: true, coeff: 0.05, isotropic: false },
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
    });
    const interp = new StrokeInterpolator(kritaAuto, { size: 20, seed: 1 });
    interp.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 10, y: 0, timeStamp: 100, pointerType: 'mouse' },
    ]);
    // Over 10px at 0.5px step: 0, 0.5, 1.0, ..., 10.0 -> 21 dabs (not 41 at 0.25px)
    expect(interp.count).toBe(21);
    expect(interp.dabs()[1 * DAB_STRIDE + 0]).toBeCloseTo(0.5, 4);

    // Per-axis clamping check: sx = 0.05 * sqrt(256) = 0.8 (> 0.5), sy = 0.05 * sqrt(16) = 0.2 (< 0.5 -> clamped to 0.5)
    // Moving at 45 deg (rel = PI/4): step = 1 / hypot(cos(45)/0.8, sin(45)/0.5)
    const aniso45 = basePreset({
      size: { default: 256, min: 1, max: 300 },
      velocityNormPxPerMs: 30,
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.5,
        falloff: 'default',
        aspect: 16 / 256,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      stroke: {
        spacing: 0.1,
        autoSpacing: { enabled: true, coeff: 0.05, isotropic: false },
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
    });
    const interp45 = new StrokeInterpolator(aniso45, { size: 256, seed: 2 });
    interp45.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 10, y: 10, timeStamp: 100, pointerType: 'mouse' },
    ]);
    const expectedStep = 1 / Math.hypot(Math.SQRT1_2 / 0.8, Math.SQRT1_2 / 0.5);
    const dab1Dist = Math.hypot(interp45.dabs()[1 * DAB_STRIDE + 0], interp45.dabs()[1 * DAB_STRIDE + 1]);
    const dab2Dist = Math.hypot(interp45.dabs()[2 * DAB_STRIDE + 0], interp45.dabs()[2 * DAB_STRIDE + 1]);
    expect(dab2Dist - dab1Dist).toBeCloseTo(expectedStep, 3);
  });

  it('defaults inactive pressure to 1.0 for Krita presets (mouse, disabled pen pressure, indeterminate touch rebuild) while preserving native skip', () => {
    const kritaPressurePreset = basePreset({
      size: { default: 20, min: 1, max: 300 },
      curveInterpolation: 'cubic',
      strengthMode: 'scale',
      velocityNormPxPerMs: 30,
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 0.9,
          bindings: [
            {
              sensor: 'pressure',
              curve: [[0, 0.331658], [0.576744, 0.557789], [0.739535, 1], [1, 0.236181]],
            },
          ],
        },
      },
    });

    // 1. Mouse input (no pressure): Krita PRESSURE_DEFAULT = 1.0 -> 20 * 0.9 * 0.236181 ≈ 4.251258
    const mouseInterp = new StrokeInterpolator(kritaPressurePreset, { size: 20, seed: 1 });
    mouseInterp.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    expect(mouseInterp.dabs()[DAB_SIZE]).toBeCloseTo(20 * 0.9 * 0.236181, 3);

    // 2. Pen with pressureEnabled: false: Krita PRESSURE_DEFAULT = 1.0 -> ~4.251
    const disabledPenInterp = new StrokeInterpolator(kritaPressurePreset, { size: 20, seed: 1, pressureEnabled: false });
    disabledPenInterp.push({ x: 0, y: 0, pressure: 0.739535, timeStamp: 0, pointerType: 'pen' });
    expect(disabledPenInterp.dabs()[DAB_SIZE]).toBeCloseTo(20 * 0.9 * 0.236181, 3);

    // 3. Pen with pressureEnabled: true and pressure=0.739535 -> 20 * 0.9 * 1.0 = 18
    const activePenInterp = new StrokeInterpolator(kritaPressurePreset, { size: 20, seed: 1, pressureEnabled: true });
    activePenInterp.push({ x: 0, y: 0, pressure: 0.739535, timeStamp: 0, pointerType: 'pen' });
    expect(activePenInterp.dabs()[DAB_SIZE]).toBeCloseTo(18, 3);

    // 4. Indeterminate touch starting at 0.5 (inactive -> 1.0 -> ~4.251) then real pressure 0.739535 triggers causal rebuild
    const touchInterp = new StrokeInterpolator(kritaPressurePreset, { size: 20, seed: 2, pressureEnabled: true });
    const r0 = touchInterp.push({ x: 0, y: 0, pressure: 0.5, timeStamp: 0, pointerType: 'touch' });
    expect(r0.rebuilt).toBe(false);
    expect(touchInterp.dabs()[DAB_SIZE]).toBeCloseTo(20 * 0.9 * 0.236181, 3);
    const r1 = touchInterp.push({ x: 5, y: 0, pressure: 0.739535, timeStamp: 16, pointerType: 'touch' });
    expect(r1.rebuilt).toBe(true);
    touchInterp.push({ x: 20, y: 0, pressure: 0.739535, timeStamp: 32, pointerType: 'touch' });
    // After rebuild from sample 0, dab 0 uses pressure=0.5 (cubic curve at 0.5 ≈ 0.359 -> size ~6.46px, NOT 4.25px)
    const expectedP05 = 20 * 0.9 * evaluateCurve(
      [[0, 0.331658], [0.576744, 0.557789], [0.739535, 1], [1, 0.236181]],
      0.5,
      'cubic',
    );
    expect(touchInterp.dabs()[DAB_SIZE]).toBeCloseTo(expectedP05, 3);
    expect(touchInterp.dabs()[(touchInterp.count - 1) * DAB_STRIDE + DAB_SIZE]).toBeCloseTo(18, 2);
  });

  it('computes Krita speed in view pixels (viewScale), skips speed update <= 5 view px, and preserves sub-ms dt without zero-dt poisoning', () => {
    const speedPreset = basePreset({
      size: { default: 20, min: 1, max: 300 },
      curveInterpolation: 'cubic',
      strengthMode: 'scale',
      velocityNormPxPerMs: 30,
      stroke: { spacing: 0.5, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 0.9,
          bindings: [
            { sensor: 'velocity', curve: [[0, 1], [0.102174, 0.0150754]] },
          ],
        },
      },
    });

    // 1. viewScale parity: moving 4 logical px / 10ms at viewScale=4 (16 view px / 10ms)
    // produces identical velocity-driven dab sizes to moving 16 logical px / 10ms at viewScale=1
    const at1x = new StrokeInterpolator(speedPreset, { size: 20, seed: 1, viewScale: 1 });
    const at4x = new StrokeInterpolator(speedPreset, { size: 20, seed: 1, viewScale: 4 });
    for (let i = 0; i <= 8; i++) {
      at1x.push({ x: i * 16, y: 0, timeStamp: i * 10, pointerType: 'mouse' });
      at4x.push({ x: i * 4, y: 0, timeStamp: i * 10, pointerType: 'mouse' });
    }
    const lastSize1x = at1x.dabs()[(at1x.count - 1) * DAB_STRIDE + DAB_SIZE];
    const lastSize4x = at4x.dabs()[(at4x.count - 1) * DAB_STRIDE + DAB_SIZE];
    expect(lastSize4x).toBeCloseTo(lastSize1x, 3);
    expect(lastSize4x).toBeLessThan(12); // zoomed-in 4x still tapers by screen speed

    // 2. Short stroke <= 5 view px keeps speed = 0 (matching KisSpeedSmoother MIN_TRACKING_DISTANCE = 5)
    const shortPreset = {
      ...speedPreset,
      stroke: { ...speedPreset.stroke, spacing: 0.05 },
    };
    const shortInterp = new StrokeInterpolator(shortPreset, { size: 20, seed: 1, viewScale: 1 });
    shortInterp.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    shortInterp.push({ x: 4, y: 0, timeStamp: 1, pointerType: 'mouse' });
    // Even though 4px / 1ms = 4 px/ms if unfiltered, totalDistance=4 <= 5 -> speed stays 0 -> size stays 20*0.9*1 = 18
    expect(shortInterp.count).toBeGreaterThan(2);
    expect(shortInterp.dabs()[(shortInterp.count - 1) * DAB_STRIDE + DAB_SIZE]).toBeCloseTo(18, 3);
    // Once cumulative totalDistance > 5 view px, speed activates
    shortInterp.push({ x: 8, y: 0, timeStamp: 2, pointerType: 'mouse' });
    expect(shortInterp.dabs()[(shortInterp.count - 1) * DAB_STRIDE + DAB_SIZE]).toBeLessThan(10);

    // 3. Sub-ms dt (e.g. 0.5ms coalesced tablet rate) is NOT clamped to 1ms, and zero-dt events don't poison avgDt
    const subMs = new StrokeInterpolator(speedPreset, { size: 20, seed: 1, viewScale: 1 });
    subMs.push({ x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' });
    // Zero-dt coalesced event should not poison avgDt to 0 or produce NaN
    subMs.push({ x: 2, y: 0, timeStamp: 0, pointerType: 'mouse' });
    expect(Number.isFinite(subMs.dabs()[(subMs.count - 1) * DAB_STRIDE + DAB_SIZE])).toBe(true);
    // 2px per 0.5ms = 4 px/ms (if dt were clamped to 1ms, speed would be ~1-2 px/ms instead of >= 2 px/ms)
    for (let i = 1; i <= 6; i++) {
      subMs.push({ x: 2 + i * 2, y: 0, timeStamp: i * 0.5, pointerType: 'mouse' });
    }
    const subMsLastSize = subMs.dabs()[(subMs.count - 1) * DAB_STRIDE + DAB_SIZE];
    // At ~3.5+ px/ms (> 3.06 px/ms saturation), size tapers near minimum
    expect(subMsLastSize).toBeLessThan(1.0);

    // 4. Repeated integer timestamps (coalesced zero-dt bursts) do not double-charge avgDt
    for (const groupSize of [2, 3]) {
      const steps = groupSize === 2 ? 40 : 60;
      const fractional = new StrokeInterpolator(speedPreset, { size: 20, seed: 1, viewScale: 1 });
      const repeated = new StrokeInterpolator(speedPreset, { size: 20, seed: 1, viewScale: 1 });
      for (let i = 0; i <= steps; i++) {
        fractional.push({ x: i, y: 0, timeStamp: i / groupSize, pointerType: 'mouse' });
        repeated.push({ x: i, y: 0, timeStamp: Math.floor(i / groupSize), pointerType: 'mouse' });
      }
      const fracLastSize = fractional.dabs()[(fractional.count - 1) * DAB_STRIDE + DAB_SIZE];
      const repLastSize = repeated.dabs()[(repeated.count - 1) * DAB_STRIDE + DAB_SIZE];
      expect(repLastSize).toBeCloseTo(fracLastSize, 2);
    }

    // The first later timestamp closes the coalesced movement, even at the same position.
    const densePreset = { ...speedPreset, stroke: { ...speedPreset.stroke, spacing: 0.01 } };
    const stationary = new StrokeInterpolator(densePreset, { seed: 1 });
    const timed = new StrokeInterpolator(densePreset, { seed: 1 });
    stationary.pushBatch([
      { x: 0, y: 0, timeStamp: 0 },
      { x: 10, y: 0, timeStamp: 0 },
      { x: 10, y: 0, timeStamp: 20 },
      { x: 11, y: 0, timeStamp: 21 },
    ]);
    timed.pushBatch([
      { x: 0, y: 0, timeStamp: 0 },
      { x: 10, y: 0, timeStamp: 20 },
      { x: 11, y: 0, timeStamp: 21 },
    ]);
    expect(stationary.dabs()[(stationary.count - 1) * DAB_STRIDE + DAB_SIZE]).toBeCloseTo(
      timed.dabs()[(timed.count - 1) * DAB_STRIDE + DAB_SIZE],
      3,
    );
  });

  it('allows Krita dab sizes down to 0.01px (without 0.5px clamp) and skips dabs < 0.01px', () => {
    const kritaTaper = basePreset({
      size: { default: 20, min: 1, max: 300 },
      curveInterpolation: 'cubic',
      strengthMode: 'scale',
      velocityNormPxPerMs: 30,
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.5,
        falloff: 'default',
        aspect: 0.35,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      stroke: {
        spacing: 0.1,
        autoSpacing: { enabled: true, coeff: 0.05, isotropic: false },
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 0.9,
          bindings: [
            { sensor: 'velocity', curve: [[0, 1], [0.102174, 0.0150754]] },
          ],
        },
      },
    });

    // Fast flick (> 3.1 px/ms): rawSize = 20 * 0.9 * 0.0150754 ≈ 0.271357 (< 0.5px, height ≈ 0.095px >= 0.01px)
    const fast = new StrokeInterpolator(kritaTaper, { size: 20, seed: 1 });
    fast.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 100, y: 0, timeStamp: 10, pointerType: 'mouse' },
    ]);
    const lastSize = fast.dabs()[(fast.count - 1) * DAB_STRIDE + DAB_SIZE];
    expect(lastSize).toBeLessThan(0.5);
    expect(lastSize).toBeCloseTo(20 * 0.9 * 0.0150754, 3);

    // Too-small dab (rawSize * aspect < 0.01): skipped without emitting, still advances stroke
    const micro = basePreset({
      size: { default: 1, min: 1, max: 300 },
      strengthMode: 'scale',
      velocityNormPxPerMs: 30,
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.5,
        falloff: 'default',
        aspect: 0.05,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
      },
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 0.1,
          bindings: [{ sensor: 'velocity', curve: [[0, 1], [1, 1]] }],
        },
      },
    });
    // rawSize = 1 * 0.1 = 0.1 -> rawSize * aspect = 0.005 < 0.01 -> skipped
    const microInterp = new StrokeInterpolator(micro, { size: 1, seed: 1 });
    microInterp.pushBatch([
      { x: 0, y: 0, timeStamp: 0, pointerType: 'mouse' },
      { x: 5, y: 0, timeStamp: 10, pointerType: 'mouse' },
    ]);
    expect(microInterp.count).toBe(0);
  });
});
