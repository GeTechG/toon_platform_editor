import { describe, expect, it } from 'bun:test';
import { BASIC_RASTER_BRUSH_IDS, BUILTIN_DAB_PRESETS } from '../raster-brushes/builtins';
import {
  DAB_FLOW,
  DAB_HARDNESS,
  DAB_OPACITY,
  DAB_SIZE,
  DAB_STRIDE,
  DAB_X,
  DAB_Y,
  StrokeInterpolator,
} from '../raster-brushes/interpolator';
import { renderBlurDabsToRgba, renderDabsToRgba, renderSmudgeDabsToRgba } from '../raster-brushes/renderer';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { TileGrid } from './raster-tile-grid';
import { TileHistory } from './raster-tile-history';
import { TileWorkingSurface } from './raster-tile-surface';
import { StrokeTileScratch } from './raster-tile-stroke';

function makePreset(overrides: Partial<RasterBrushPresetBodyV1> = {}): RasterBrushPresetBodyV1 {
  const base = structuredClone(BUILTIN_DAB_PRESETS.find((p) => p.id === 'dab-soft-round')!);
  return {
    ...base,
    ...overrides,
    tip: { ...base.tip, ...overrides.tip },
    stroke: { ...base.stroke, ...overrides.stroke },
    paint: { ...base.paint, ...overrides.paint },
  };
}

function makeDabsAcrossTiles(count: number, startX = 48, startY = 48, stepX = 3.2, stepY = 2.7): Float32Array {
  const dabs = new Float32Array(count * DAB_STRIDE);
  for (let i = 0; i < count; i++) {
    const o = i * DAB_STRIDE;
    dabs[o + DAB_X] = startX + i * stepX;
    dabs[o + DAB_Y] = startY + i * stepY + Math.sin(i * 0.25) * 18;
    dabs[o + DAB_SIZE] = 18 + (i % 5) * 2;
    dabs[o + DAB_OPACITY] = 0.35 + ((i * 7) % 10) * 0.06;
    dabs[o + DAB_FLOW] = 0.55;
    dabs[o + DAB_HARDNESS] = 0.5;
  }
  return dabs;
}

function seedBackground(grid: TileGrid): Uint8ClampedArray<ArrayBuffer> {
  const base = new Uint8ClampedArray(grid.width * grid.height * 4);
  for (let y = 20; y < Math.min(grid.height, 180); y++) {
    for (let x = 20; x < Math.min(grid.width, 180); x++) {
      const idx = (y * grid.width + x) * 4;
      base[idx] = (x * 3) & 255;
      base[idx + 1] = (y * 5) & 255;
      base[idx + 2] = 140;
      base[idx + 3] = 200;
    }
  }
  grid.writeRect({ x: 0, y: 0, width: grid.width, height: grid.height }, base);
  grid.snapshot();
  return base;
}

describe('StrokeTileScratch golden pixel-parity vs renderDabsToRgba (Task 3.1)', () => {
  const modes: Array<{
    name: string;
    preset: RasterBrushPresetBodyV1;
    color: string;
    seedBase: boolean;
    withMasking?: boolean;
  }> = [
    {
      name: 'build-up normal',
      preset: makePreset({ paint: { mode: 'build-up', op: 'normal', opacity: 0.9, flow: 0.45 } }),
      color: '#1b263b',
      seedBase: true,
    },
    {
      name: 'build-up multiply blendOp',
      preset: makePreset({ paint: { mode: 'build-up', op: 'normal', blendOp: 'multiply', opacity: 0.85, flow: 0.6 } }),
      color: '#e63946',
      seedBase: true,
    },
    {
      name: 'wash flat opacity',
      preset: makePreset({
        paint: { mode: 'wash', op: 'normal', opacity: 0.65, flow: 0.7 },
        dynamics: undefined,
      }),
      color: '#2a9d8f',
      seedBase: true,
    },
    {
      name: 'wash dynamic opacity (runningAvgOpacity across chunks)',
      preset: makePreset({
        paint: { mode: 'wash', op: 'normal', opacity: 0.85, flow: 0.65 },
        dynamics: {
          opacity: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }] },
        },
      }),
      color: '#f4a261',
      seedBase: true,
    },
    {
      name: 'erase build-up',
      preset: makePreset({ paint: { mode: 'build-up', op: 'erase', opacity: 0.9, flow: 0.5 } }),
      color: '#000000',
      seedBase: true,
    },
    {
      name: 'erase wash',
      preset: makePreset({
        paint: { mode: 'wash', op: 'erase', opacity: 0.7, flow: 0.8 },
        dynamics: undefined,
      }),
      color: '#000000',
      seedBase: true,
    },
    {
      name: 'maskingBrush build-up',
      preset: makePreset({
        paint: { mode: 'build-up', op: 'normal', opacity: 0.9, flow: 0.6 },
        maskingBrush: {
          compositeOp: 'multiply',
          useMasterSize: false,
          masterSizeCoeff: 1,
          preset: makePreset({
            id: 'mask-tip',
            paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 0.8 },
          }),
        },
      }),
      color: '#264653',
      seedBase: true,
      withMasking: true,
    },
    {
      name: 'maskingBrush dynamic wash',
      preset: makePreset({
        paint: { mode: 'wash', op: 'normal', opacity: 0.8, flow: 0.6 },
        dynamics: {
          opacity: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }] },
        },
        maskingBrush: {
          compositeOp: 'subtract',
          useMasterSize: false,
          masterSizeCoeff: 1,
          preset: makePreset({
            id: 'mask-wash-tip',
            paint: { mode: 'wash', op: 'normal', opacity: 0.75, flow: 0.8 },
          }),
        },
      }),
      color: '#e76f51',
      seedBase: true,
      withMasking: true,
    },
  ];

  for (const tc of modes) {
    it(`matches renderDabsToRgba bit-for-bit across incremental batches (${tc.name})`, async () => {
      const width = 200;
      const height = 200;
      const surface = await TileWorkingSurface.mount({ width, height, cel: undefined, deviceMemory: 2 });
      const reference = tc.seedBase
        ? seedBackground(surface.grid)
        : new Uint8ClampedArray(width * height * 4);
      surface.applyTileDiff(new Map(surface.grid.tiles));

      const count = 48;
      const dabs = makeDabsAcrossTiles(count, 42, 42, 2.2, 2.1);
      const maskingDabs = tc.withMasking ? makeDabsAcrossTiles(count, 44, 40, 2.2, 2.1) : undefined;

      // Golden reference rendered in one shot on contiguous RGBA
      renderDabsToRgba(reference, width, height, dabs, 0, count, tc.preset, tc.color, undefined, tc.preset.paint.opacity, {
        maskingDabs,
        maskingCount: maskingDabs ? count : 0,
        strokeSeed: 777,
      });

      // Incremental tile scratch fed in 6 uneven batches (crossing 64 and 128 tile seams)
      const scratch = new StrokeTileScratch({
        surface,
        preset: tc.preset,
        color: tc.color,
        opacity: tc.preset.paint.opacity,
        strokeSeed: 777,
      });

      const splits = [0, 5, 13, 21, 34, 41, 48];
      for (let s = 0; s + 1 < splits.length; s++) {
        scratch.appendRange(
          dabs,
          splits[s],
          splits[s + 1],
          maskingDabs,
          splits[s],
          splits[s + 1],
        );
      }

      const history = new TileHistory(surface.grid);
      const entry = scratch.commitTo(surface, history);
      expect(entry).not.toBeNull();
      expect(surface.grid.exportRgba()).toEqual(reference);

      // Verify Undo restores original background bit-for-bit
      expect(history.undoSync(surface)).toBe('applied');
      expect(history.redoSync(surface)).toBe('applied');
      expect(surface.grid.exportRgba()).toEqual(reference);
      surface.dispose();
    });
  }

  it('commits a 2400-dab long stroke on 1920x1920 without re-rendering dabs on pointerup', async () => {
    const width = 1920;
    const height = 1920;
    const surface = await TileWorkingSurface.mount({ width, height, cel: undefined, deviceMemory: 2 });
    const history = new TileHistory(surface.grid);
    const preset = makePreset({ paint: { mode: 'wash', op: 'normal', opacity: 0.75, flow: 0.5 } });

    const interp = new StrokeInterpolator(preset, {
      size: preset.size.default,
      opacity: preset.paint.opacity,
      flow: preset.paint.flow,
      seed: 42,
      pressureEnabled: true,
    });
    for (let i = 0; i < 900; i++) {
      interp.pushBatch([{
        x: 100 + (i * 2.5) % 1700,
        y: 100 + Math.floor((i * 2.5) / 1700) * 120 + Math.sin(i * 0.1) * 40,
        pressure: 0.5 + 0.4 * Math.sin(i * 0.05),
        timeStamp: i * 4,
        pointerType: 'pen',
      }]);
    }
    const dabs = interp.snapshot();
    const total = interp.count;
    expect(total).toBeGreaterThanOrEqual(2000);

    const scratch = new StrokeTileScratch({
      surface,
      preset,
      color: '#1b263b',
      opacity: preset.paint.opacity,
      strokeSeed: 42,
    });

    const chunk = 40;
    for (let i = 0; i < total; i += chunk) {
      scratch.appendRange(dabs, i, Math.min(total, i + chunk));
    }

    const t0 = performance.now();
    const entry = scratch.commitTo(surface, history);
    const commitMs = performance.now() - t0;

    expect(entry).not.toBeNull();
    expect(scratch.renderedDabCount).toBe(total);
    // O(touched tiles) pointerup commit with zero dab re-render easily fits well under 16ms
    expect(commitMs).toBeLessThan(16);
    expect(surface.grid.tileCount).toBeLessThan(900);
    expect(surface.grid.getTile(0, 0)).toBeUndefined(); // empty corner untouched

    // Reference parity check on the long stroke
    const expected = new Uint8ClampedArray(width * height * 4);
    renderDabsToRgba(expected, width, height, dabs, 0, total, preset, '#1b263b', undefined, preset.paint.opacity, {
      strokeSeed: 42,
    });
    expect(surface.grid.exportRgba()).toEqual(expected);
    surface.dispose();
  });
});

describe('StrokeTileScratch blur & smudge cross-tile parity (Task 3.2)', () => {
  it('matches renderBlurDabsToRgba across 64x64 tile seams with and without blurColor', async () => {
    const baseBlur = BUILTIN_DAB_PRESETS.find((p) => p.id === BASIC_RASTER_BRUSH_IDS.blur)!;
    const cases: Array<{ name: string; preset: RasterBrushPresetBodyV1; color: string }> = [
      {
        name: 'pure blur',
        preset: { ...baseBlur, paint: { ...baseBlur.paint, blurColor: 0 } },
        color: '#000000',
      },
      {
        name: 'blur with blurColor deposit',
        preset: { ...baseBlur, paint: { ...baseBlur.paint, blurColor: 0.35 } },
        color: '#d90429',
      },
    ];

    for (const tc of cases) {
      const width = 192;
      const height = 192;
      const surface = await TileWorkingSurface.mount({ width, height, cel: undefined, deviceMemory: 2 });
      const reference = seedBackground(surface.grid);
      surface.applyTileDiff(new Map(surface.grid.tiles));

      const count = 24;
      const dabs = makeDabsAcrossTiles(count, 40, 40, 3.5, 3.5);
      renderBlurDabsToRgba(reference, width, height, dabs, 0, count, tc.preset, tc.color, {});

      const scratch = new StrokeTileScratch({
        surface,
        preset: tc.preset,
        color: tc.color,
        strokeSeed: 99,
      });
      const splits = [0, 4, 9, 15, 24];
      for (let i = 0; i + 1 < splits.length; i++) {
        scratch.appendRange(dabs, splits[i], splits[i + 1]);
      }

      const history = new TileHistory(surface.grid);
      const entry = scratch.commitTo(surface, history);
      expect(entry).not.toBeNull();
      expect(surface.grid.exportRgba()).toEqual(reference);

      expect(history.undoSync(surface)).toBe('applied');
      expect(history.redoSync(surface)).toBe('applied');
      expect(surface.grid.exportRgba()).toEqual(reference);
      surface.dispose();
    }
  });

  it('matches renderSmudgeDabsToRgba across 64x64 tile seams (plain and maskingBrush)', async () => {
    const soft = makePreset({ paint: { mode: 'build-up', op: 'normal', opacity: 0.85, flow: 0.7 } });
    const maskedSmudge = makePreset({
      paint: { mode: 'build-up', op: 'normal', opacity: 0.85, flow: 0.7 },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'smudge-mask',
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 0.9 },
        }),
      },
    });

    for (const [label, preset, withMask] of [
      ['plain smudge', soft, false],
      ['masked smudge', maskedSmudge, true],
    ] as const) {
      const width = 192;
      const height = 192;
      const surface = await TileWorkingSurface.mount({ width, height, cel: undefined, deviceMemory: 2 });
      const reference = seedBackground(surface.grid);
      surface.applyTileDiff(new Map(surface.grid.tiles));

      const count = 20;
      const dabs = makeDabsAcrossTiles(count, 42, 42, 3.6, 3.6);
      const maskingDabs = withMask ? makeDabsAcrossTiles(count, 43, 41, 3.6, 3.6) : undefined;
      renderSmudgeDabsToRgba(reference, width, height, dabs, 0, count, preset, {
        maskingDabs,
        maskingCount: maskingDabs ? count : 0,
        strokeSeed: 321,
      });

      const scratch = new StrokeTileScratch({
        surface,
        preset,
        color: '#000000',
        smudge: true,
        strokeSeed: 321,
      });
      // Feed masking dabs incrementally alongside smudge dabs across chunks
      const splits = [0, 5, 11, 20];
      for (let i = 0; i + 1 < splits.length; i++) {
        scratch.appendRange(
          dabs,
          splits[i],
          splits[i + 1],
          maskingDabs,
          splits[i],
          splits[i + 1],
        );
      }

      const history = new TileHistory(surface.grid);
      const entry = scratch.commitTo(surface, history);
      expect(entry, label).not.toBeNull();
      expect(surface.grid.exportRgba()).toEqual(reference);
      surface.dispose();
    }
  });

  it('uses CoW checkpoints for masked smudge across moving batches (F13) and binds scratch to owning surface (F2)', async () => {
    const surfaceA = await TileWorkingSurface.mount({ width: 512, height: 128, cel: undefined, deviceMemory: 2 });
    const surfaceB = await TileWorkingSurface.mount({ width: 512, height: 128, cel: undefined, deviceMemory: 2 });
    const preset = makePreset({
      paint: { mode: 'build-up', op: 'normal', opacity: 0.9, flow: 0.7 },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: false,
        masterSizeCoeff: 1,
        preset: makePreset({
          id: 'smudge-mask-perf',
          paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 0.9 },
        }),
      },
    });
    const dabs = makeDabsAcrossTiles(140, 20, 64, 3.2, 0);
    const maskDabs = makeDabsAcrossTiles(140, 20, 64, 3.2, 0);
    const scratch = new StrokeTileScratch({
      surface: surfaceA,
      preset,
      color: '#123456',
      smudge: true,
      strokeSeed: 777,
    });
    for (let i = 0; i < 140; i += 7) {
      scratch.appendRange(dabs, i, Math.min(140, i + 7), maskDabs, i, Math.min(140, i + 7), surfaceA);
    }
    // Checkpoint every 16 dabs bounds replay to O(N) instead of quadratic (~20 batches * 70 avg = 1400)
    expect(scratch.smudgeReplayCount).toBeLessThan(400);

    // Binding safety: discarding against a different surface never mutates surfaceB
    const tileB = new Uint8ClampedArray(128 * 128 * 4);
    tileB.fill(42);
    surfaceB.grid.writeRect({ x: 0, y: 0, width: 128, height: 128 }, tileB);
    scratch.discard(surfaceB);
    expect(surfaceB.grid.readRect({ x: 0, y: 0, width: 1, height: 1 })[0]).toBe(42);

    // Sparse #smudgeDabRects safety (F15): first smudge dab has opacity=0 (skipped by smudgeFootprints),
    // second batch introduces masking dabs — must not throw TypeError on undefined #smudgeDabRects[0].
    const sparseDabs = makeDabsAcrossTiles(6, 30, 64, 4, 0);
    sparseDabs[DAB_OPACITY] = 0; // skipped by smudgeFootprints -> #smudgeDabRects[0] stays undefined
    const sparseMaskDabs = makeDabsAcrossTiles(6, 34, 64, 4, 0);
    const sparseScratch = new StrokeTileScratch({
      surface: surfaceA,
      preset,
      color: '#123456',
      smudge: true,
      strokeSeed: 888,
    });
    sparseScratch.appendRange(sparseDabs, 0, 2, sparseMaskDabs, 0, 1, surfaceA);
    sparseScratch.appendRange(sparseDabs, 2, 6, sparseMaskDabs, 1, 6, surfaceA);
    expect(sparseScratch.renderedDabCount).toBe(6);

    surfaceA.dispose();
    surfaceB.dispose();
  });
});
