import { describe, expect, it } from 'bun:test';
import {
  canonicalizePresetJson,
  computePresetRevision,
  referencedAssetHashes,
  validateRasterBrushPresetBodyV1,
  type RasterBrushPresetBodyV1,
} from './schema';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function makeProceduralPreset(overrides: Partial<RasterBrushPresetBodyV1> = {}): RasterBrushPresetBodyV1 {
  return {
    schema: 1,
    id: 'soft-round',
    engine: 'dab',
    engineVersion: 1,
    name: 'Soft Round',
    size: { default: 16, min: 1, max: 200 },
    tip: {
      kind: 'procedural',
      shape: 'circle',
      hardness: 0.25,
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.12,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 1,
      flow: 0.5,
    },
    dynamics: {
      size: {
        combine: 'multiply',
        strength: 1,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
      },
      opacity: {
        combine: 'multiply',
        strength: 0.8,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.3], [1, 1]] }],
      },
    },
    ...overrides,
  };
}

describe('validateRasterBrushPresetBodyV1', () => {
  it('accepts valid procedural, bitmap, and 1D pipe presets', () => {
    const procedural = makeProceduralPreset();
    expect(validateRasterBrushPresetBodyV1(procedural)).toEqual({ ok: true, value: procedural });

    const bitmap: RasterBrushPresetBodyV1 = makeProceduralPreset({
      id: 'chalk-tip',
      tip: {
        kind: 'bitmap',
        assetHash: HASH_A,
        colorMode: 'alpha',
        aspect: 0.8,
        angleDeg: 45,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    expect(validateRasterBrushPresetBodyV1(bitmap).ok).toBe(true);

    const pipe: RasterBrushPresetBodyV1 = makeProceduralPreset({
      id: 'leaf-pipe',
      tip: {
        kind: 'pipe',
        assetHash: HASH_B,
        frameCount: 8,
        select: 'incremental',
        colorMode: 'rgba',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    expect(validateRasterBrushPresetBodyV1(pipe).ok).toBe(true);
  });

  it('rejects unknown engines, wrong engineVersion, and wrong schema version', () => {
    expect(validateRasterBrushPresetBodyV1({ ...makeProceduralPreset(), engine: 'smudge' }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...makeProceduralPreset(), engineVersion: 3 }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...makeProceduralPreset(), schema: 2 }).ok).toBe(false);
  });

  it('keeps original brushes on engine 1 and marks paint-and-blur semantics as engine 2', () => {
    const original = makeProceduralPreset();
    const normal = validateRasterBrushPresetBodyV1(original);
    if (!normal.ok) throw new Error(JSON.stringify(normal.issues));
    expect(normal.value.engineVersion).toBe(1);
    const upgraded = validateRasterBrushPresetBodyV1({ ...original,
      paint: { ...original.paint, mode: 'build-up', op: 'blur', blurColor: 0.34 },
    });
    if (!upgraded.ok) throw new Error(JSON.stringify(upgraded.issues));
    expect(upgraded.value.engineVersion).toBe(2);
    expect(validateRasterBrushPresetBodyV1(upgraded.value)).toEqual(upgraded);
  });

  it('rejects layer blend modes in paint.mode or paint.op', () => {
    expect(validateRasterBrushPresetBodyV1({
      ...makeProceduralPreset(),
      paint: { mode: 'multiply', op: 'normal', opacity: 1, flow: 1 },
    }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({
      ...makeProceduralPreset(),
      paint: { mode: 'build-up', op: 'screen', opacity: 1, flow: 1 },
    }).ok).toBe(false);
  });

  it('allows optional dynamics.opacity when paint.mode is wash (alpha-darken)', () => {
    const washWithOpacity = makeProceduralPreset({
      paint: { mode: 'wash', op: 'normal', opacity: 0.7, flow: 0.4 },
      dynamics: {
        opacity: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }],
        },
      },
    });
    const res = validateRasterBrushPresetBodyV1(washWithOpacity);
    expect(res.ok).toBe(true);

    const washWithFlow = makeProceduralPreset({
      paint: { mode: 'wash', op: 'normal', opacity: 0.7, flow: 0.4 },
      dynamics: {
        flow: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
        },
      },
    });
    expect(validateRasterBrushPresetBodyV1(washWithFlow).ok).toBe(true);
  });

  it('forbids combine: multiply on additive channels angle and scatter', () => {
    const badAngle = makeProceduralPreset({
      dynamics: {
        angle: {
          combine: 'multiply' as never,
          strength: 1,
          bindings: [{ sensor: 'tiltAngle', curve: [[0, 0], [1, 1]] }],
        },
      },
    });
    const resAngle = validateRasterBrushPresetBodyV1(badAngle);
    expect(resAngle.ok).toBe(false);
    if (!resAngle.ok) {
      expect(resAngle.issues.some((i) => i.path === 'dynamics.angle.combine')).toBe(true);
    }

    const badScatter = makeProceduralPreset({
      dynamics: {
        scatter: {
          combine: 'multiply' as never,
          strength: 1,
          bindings: [{ sensor: 'random', curve: [[0, 0], [1, 1]] }],
        },
      },
    });
    const resScatter = validateRasterBrushPresetBodyV1(badScatter);
    expect(resScatter.ok).toBe(false);
    if (!resScatter.ok) {
      expect(resScatter.issues.some((i) => i.path === 'dynamics.scatter.combine')).toBe(true);
    }

    const okAdditive = makeProceduralPreset({
      dynamics: {
        angle: {
          combine: 'average',
          strength: 1,
          bindings: [{ sensor: 'tiltAngle', curve: [[0, -1], [1, 1]] }],
        },
        scatter: {
          combine: 'max',
          strength: 0.5,
          bindings: [{ sensor: 'random', curve: [[0, 0], [1, 1]] }],
        },
      },
    });
    expect(validateRasterBrushPresetBodyV1(okAdditive).ok).toBe(true);
  });

  it('rejects non-finite numbers, invalid ranges, and malformed curves or hashes', () => {
    expect(validateRasterBrushPresetBodyV1(makeProceduralPreset({
      stroke: { spacing: NaN, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
    })).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1(makeProceduralPreset({
      stroke: { spacing: 0.01, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
    })).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1(makeProceduralPreset({
      size: { default: 5, min: 10, max: 20 },
    })).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1(makeProceduralPreset({
      tip: {
        kind: 'bitmap',
        assetHash: 'not-a-sha256',
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    })).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1(makeProceduralPreset({
      tip: {
        kind: 'pipe',
        assetHash: HASH_A,
        frameCount: 65,
        select: 'incremental',
        colorMode: 'alpha',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    })).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1(makeProceduralPreset({
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0.8, 0.5], [0.2, 1]] }],
        },
      },
    })).ok).toBe(false);
  });
});

describe('canonicalizePresetJson and computePresetRevision', () => {
  it('sorts keys, normalizes -0 to 0, and rejects NaN/Infinity', () => {
    expect(canonicalizePresetJson({ b: -0, a: [1, -0, { z: true, m: 'hi' }] }))
      .toBe('{"a":[1,0,{"m":"hi","z":true}],"b":0}');
    expect(() => canonicalizePresetJson({ x: NaN })).toThrow();
    expect(() => canonicalizePresetJson({ x: Infinity })).toThrow();
  });

  it('produces identical SHA-256 regardless of JSON key order or asset hash order/duplicates and excludes revision metadata', async () => {
    const presetA = makeProceduralPreset({
      tip: {
        kind: 'bitmap',
        assetHash: HASH_A,
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
    });
    const presetB: RasterBrushPresetBodyV1 = {
      dynamics: presetA.dynamics,
      paint: { flow: 0.5, opacity: 1, op: 'normal', mode: 'build-up' },
      stroke: { stabilizer: 'none', rotationJitterDeg: 0, rotationMode: 'fixed', scatterRadius: 0, spacing: 0.12 },
      tip: { antiAlias: true, anchor: [0.5, 0.5], angleDeg: -0, aspect: 1, colorMode: 'alpha', assetHash: HASH_A, kind: 'bitmap' },
      size: { max: 200, min: 1, default: 16 },
      name: 'Soft Round',
      engineVersion: 1,
      engine: 'dab',
      id: 'soft-round',
      schema: 1,
    };

    const revA = await computePresetRevision(presetA, [HASH_B, HASH_A, HASH_B]);
    const revB = await computePresetRevision(presetB, [HASH_A, HASH_B]);
    expect(revA).toMatch(/^[0-9a-f]{64}$/);
    expect(revA).toBe(revB);

    // Passing an object with extra revision/UI fields must not affect revision (non-cyclic)
    const withMeta = { ...presetA, revision: 'f'.repeat(64), source: 'user', tags: ['ink'] } as unknown as RasterBrushPresetBodyV1;
    const revWithMeta = await computePresetRevision(withMeta, [HASH_A, HASH_B]);
    expect(revWithMeta).toBe(revA);

    // Changing a body field or asset hash changes revision
    const revChangedBody = await computePresetRevision({ ...presetA, name: 'Hard Round' }, [HASH_A, HASH_B]);
    expect(revChangedBody).not.toBe(revA);
    const revWithoutB = await computePresetRevision(presetA, [HASH_A]);
    expect(revWithoutB).not.toBe(revA);

    expect(referencedAssetHashes(presetA)).toEqual([HASH_A]);
  });

  it('validates Stage 1 Pixel Brush optional fields while keeping legacy v1 revisions identical', async () => {
    const legacy = makeProceduralPreset();
    const legacyCanonicalBefore = canonicalizePresetJson(legacy);
    const legacyRevBefore = await computePresetRevision(legacy);

    const extended: RasterBrushPresetBodyV1 = {
      ...legacy,
      curveInterpolation: 'cubic',
      strengthMode: 'scale',
      velocityNormPxPerMs: 30,
      tip: {
        kind: 'procedural',
        shape: 'ellipse',
        hardness: 0.5,
        falloff: 'gauss',
        fadeX: 0.5,
        fadeY: 0.35,
        spikes: 4,
        softnessCurve: [[0, 1], [0.5, 0.5, true], [1, 0]],
        density: 0.85,
        randomness: 0.25,
        aspect: 0.35,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: false,
        mirrorX: true,
        mirrorY: false,
      },
      stroke: {
        ...legacy.stroke,
        autoSpacing: { enabled: true, coeff: 0.05, isotropic: false },
        scatterAxisX: true,
        scatterAxisY: false,
        drawingAngle: {
          offsetDeg: 45,
          locked: false,
          fanCorners: true,
          fanCornersStepDeg: 30,
        },
      },
      sharpness: { softness: 35, alignOutline: false, threshold: 0.22 },
      dynamics: {
        size: {
          combine: 'difference',
          strength: 0.9,
          bindings: [
            { sensor: 'fade', curve: [[0, 1], [1, 0.2]], length: 120, periodic: false },
            { sensor: 'randomStroke', curve: [[0, 0.5], [1, 1]], additiveMode: true },
          ],
        },
        sharpness: {
          combine: 'add',
          strength: 0.22,
          bindings: [{ sensor: 'tiltX', curve: [[0, 0], [1, 1]] }],
        },
        ratio: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'tiltY', curve: [[0, 0.2], [1, 1]] }],
        },
        softness: {
          combine: 'multiply',
          strength: 0.8,
          bindings: [{ sensor: 'time', curve: [[0, 1], [1, 0.3]], length: 1000, periodic: true }],
        },
        mirror: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'random', curve: [[0, 0], [1, 1]] }],
        },
        rotation: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0.25], [1, 0.75]] }],
        },
      },
    };

    const validated = validateRasterBrushPresetBodyV1(extended);
    expect(validated).toEqual({ ok: true, value: extended });

    // Omitted new fields leave legacy preset JSON and revision untouched
    const checkedLegacy = validateRasterBrushPresetBodyV1(legacy);
    expect(checkedLegacy.ok).toBe(true);
    if (checkedLegacy.ok) {
      expect(canonicalizePresetJson(checkedLegacy.value)).toBe(legacyCanonicalBefore);
      expect(await computePresetRevision(checkedLegacy.value)).toBe(legacyRevBefore);
    }

    // Invalid ranges rejected
    expect(validateRasterBrushPresetBodyV1({ ...extended, velocityNormPxPerMs: 0 }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...extended, tip: { ...extended.tip, kind: 'procedural', spikes: 1 } }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...extended, sharpness: { softness: 101, alignOutline: false } }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...extended, tip: { ...extended.tip, kind: 'procedural', falloff: 'unknown' as never } }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...extended, stroke: { ...extended.stroke, autoSpacing: { enabled: true, coeff: 0 } } }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...extended, tip: { ...extended.tip, kind: 'procedural', density: 0 } }).ok).toBe(false);
  });

  it('validates Stage 2 fields (pipe axes, texture, maskingBrush depth 1, airbrush, blendOp, extra dynamics) and collects all 3 referencedAssetHashes', () => {
    const HASH_TEX = 'c'.repeat(64);
    const HASH_MASK = 'd'.repeat(64);

    const compound: RasterBrushPresetBodyV1 = {
      ...makeProceduralPreset(),
      tip: {
        kind: 'pipe',
        assetHash: HASH_A,
        frameCount: 12,
        select: 'pressure',
        axes: [
          { rank: 2, select: 'pressure' },
          { rank: 6, select: 'incremental' },
        ],
        colorMode: 'rgba',
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
        lightnessMap: true,
        lightnessStrength: 0.75,
        brightness: 0.1,
        contrast: -0.2,
        colorAsMask: false,
      },
      stroke: {
        spacing: 0.15,
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
        airbrush: { rateHz: 20, ignoreSpacing: true },
      },
      paint: {
        mode: 'wash',
        op: 'normal',
        opacity: 0.9,
        flow: 0.8,
        blendOp: 'multiply',
      },
      texture: {
        assetHash: HASH_TEX,
        mode: 'height',
        scale: 1,
        brightness: 0,
        contrast: 1,
        neutralPoint: 0.5,
        invert: false,
        cutoffPolicy: 0,
        cutoffLeft: 0,
        cutoffRight: 255,
        offsetX: 0,
        offsetY: 0,
        randomOffsetX: true,
        randomOffsetY: false,
        softTexturing: true,
      },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: true,
        masterSizeCoeff: 1.4,
        preset: {
          schema: 1,
          id: 'mask-sub',
          engine: 'dab',
          engineVersion: 1,
          name: 'Mask Sub',
          size: { default: 16, min: 1, max: 300 },
          tip: {
            kind: 'bitmap',
            assetHash: HASH_MASK,
            colorMode: 'alpha',
            aspect: 1,
            angleDeg: 0,
            anchor: [0.5, 0.5],
            antiAlias: true,
          },
          stroke: { spacing: 0.1, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
        },
      },
      dynamics: {
        textureStrength: { combine: 'multiply', strength: 0.8, bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }] },
        rate: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.5], [1, 1]] }] },
        hue: { combine: 'multiply', strength: 0.2, bindings: [{ sensor: 'random', curve: [[0, 0], [1, 1]] }] },
        saturation: { combine: 'multiply', strength: 0.4, bindings: [{ sensor: 'pressure', curve: [[0, 0.3], [1, 1]] }] },
        value: { combine: 'multiply', strength: 0.4, bindings: [{ sensor: 'pressure', curve: [[0, 0.3], [1, 1]] }] },
        darken: { combine: 'multiply', strength: 0.5, bindings: [{ sensor: 'pressure', curve: [[0, 0], [1, 1]] }] },
      },
    };

    const ok = validateRasterBrushPresetBodyV1(compound);
    expect(ok).toEqual({ ok: true, value: compound });
    expect(referencedAssetHashes(compound)).toEqual([HASH_A, HASH_TEX, HASH_MASK].sort());

    // Nested maskingBrush inside maskingBrush.preset MUST be rejected!
    const nested = {
      ...compound,
      maskingBrush: {
        ...compound.maskingBrush!,
        preset: {
          ...compound.maskingBrush!.preset,
          maskingBrush: compound.maskingBrush,
        },
      },
    };
    expect(validateRasterBrushPresetBodyV1(nested).ok).toBe(false);
  });
});
