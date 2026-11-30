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
    expect(validateRasterBrushPresetBodyV1({ ...makeProceduralPreset(), engineVersion: 2 }).ok).toBe(false);
    expect(validateRasterBrushPresetBodyV1({ ...makeProceduralPreset(), schema: 2 }).ok).toBe(false);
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

  it('forbids dynamics.opacity when paint.mode is wash', () => {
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
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.some((i) => i.path === 'dynamics.opacity')).toBe(true);
    }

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
        frameCount: 33,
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
});
