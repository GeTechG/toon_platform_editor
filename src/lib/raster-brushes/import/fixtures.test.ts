import decodeWebp from '@jsquash/webp/decode';
import { describe, expect, it } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StrokeInterpolator } from '../interpolator';
import { renderDabsToRgba, type DabTipPixels } from '../renderer';
import { validateRasterBrushPresetBodyV1, type RasterBrushPresetBodyV1 } from '../schema';
import { hashBrushAssetBytes } from '../store';
import { decodePngRgba } from './png';
import type { ImportedAsset } from './types';
import { analyzeBrushImportFiles } from './worker-core';

const FIXTURES_DIR = fileURLToPath(new URL('./fixtures', import.meta.url));
const KRITA_REFS_DIR = join(FIXTURES_DIR, 'krita-5.2.2-refs');

async function readFixture(name: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(join(FIXTURES_DIR, name)));
}

async function readKritaRef(name: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(join(KRITA_REFS_DIR, name)));
}

function kritaRefInkAt(rgba: Uint8ClampedArray, width: number, x: number, y: number): number {
  const i = (y * width + x) * 4;
  return 1 - (rgba[i] + rgba[i + 1] + rgba[i + 2]) / (3 * 255);
}

function kritaRefColInk(rgba: Uint8ClampedArray, width: number, height: number, x: number): number {
  let sum = 0;
  for (let y = 0; y < height; y++) sum += kritaRefInkAt(rgba, width, x, y);
  return sum;
}

function alphaColRadius(rgba: Uint8ClampedArray, width: number, height: number, x: number, cy: number, threshold = 0.05): number {
  let r = 0;
  for (let dy = 0; dy < Math.floor(height / 2); dy++) {
    if (cy + dy < height && rgba[((cy + dy) * width + x) * 4 + 3] / 255 >= threshold) {
      r = dy;
    }
  }
  return r;
}

async function decodeTipForRender(
  preset: RasterBrushPresetBodyV1,
  assets: Readonly<Record<string, ImportedAsset>>,
): Promise<DabTipPixels | undefined> {
  if (preset.tip.kind === 'procedural') return undefined;
  const asset = assets[preset.tip.assetHash];
  if (!asset) throw new Error(`Missing asset ${preset.tip.assetHash}`);
  const copy = new Uint8Array(asset.bytes.byteLength);
  copy.set(asset.bytes);
  const decoded = await decodeWebp(copy.buffer);
  return {
    width: decoded.width,
    height: decoded.height,
    rgba: new Uint8ClampedArray(decoded.data),
  };
}

function renderStroke(
  preset: RasterBrushPresetBodyV1,
  width: number,
  height: number,
  points: readonly { x: number; y: number; pressure: number; t: number }[],
  tipPixels?: DabTipPixels,
  prefillAlpha = 0,
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  if (prefillAlpha > 0) {
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 40;
      rgba[i + 1] = 80;
      rgba[i + 2] = 160;
      rgba[i + 3] = prefillAlpha;
    }
  }
  const interp = new StrokeInterpolator(preset, { seed: 42 });
  for (const p of points) {
    interp.push({ x: p.x, y: p.y, timeStamp: p.t, pressure: p.pressure, pointerType: 'pen' });
  }
  renderDabsToRgba(rgba, width, height, interp.dabs(), 0, interp.count, preset, '#111111', tipPixels);
  return rgba;
}

describe('Version-pinned redistributable Krita/ABR fixture corpus (Task 2.3)', () => {
  it('matches every pinned SHA-256 checksum in fixtures/manifest.json', async () => {
    const manifestRaw = await readFile(join(FIXTURES_DIR, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as {
      corpusVersion: string;
      license: string;
      files: Record<string, { sha256: string; bytes: number }>;
    };
    expect(manifest.corpusVersion).toBe('1.0.0');
    expect(manifest.license).toBe('CC0-1.0');
    const names = Object.keys(manifest.files);
    expect(names.length).toBe(12);

    for (const [name, entry] of Object.entries(manifest.files)) {
      const bytes = await readFixture(name);
      expect(bytes.byteLength).toBe(entry.bytes);
      expect(await hashBrushAssetBytes(bytes)).toBe(entry.sha256);
    }
  });

  it('classifies all Krita & ABR fixtures accurately (conflicts, missing/paired resources, mixed bundle, ABR allowlist)', async () => {
    // 1. Conflicting KPP version -> rejected
    const conflict = await analyzeBrushImportFiles([
      { name: 'krita-v50-version-conflict.kpp', bytes: await readFixture('krita-v50-version-conflict.kpp') },
    ]);
    expect(conflict.items).toHaveLength(0);
    expect(conflict.errors[0]?.code).toBe('KPP_VERSION_CONFLICT');

    // 2. Missing external tip alone -> Missing resources
    const externalKpp = await readFixture('krita-v50-external-tip.kpp');
    const missing = await analyzeBrushImportFiles([{ name: 'krita-v50-external-tip.kpp', bytes: externalKpp }]);
    expect(missing.items[0]?.status).toBe('missing-resources');
    expect(missing.items[0]?.missingResources).toContain('external-chalk.gbr');

    // 3. Paired .kpp + companion .gbr v2 -> Supported
    const paired = await analyzeBrushImportFiles([
      { name: 'krita-v50-external-tip.kpp', bytes: externalKpp },
      { name: 'external-chalk.gbr', bytes: await readFixture('external-chalk.gbr') },
    ]);
    expect(paired.errors).toHaveLength(0);
    expect(paired.items[0]?.status).toBe('supported');
    expect(validateRasterBrushPresetBodyV1(paired.items[0]?.preset).ok).toBe(true);

    // 4. Mixed Krita .bundle with .gbr v2, unsupported .gih, colorsmudge, sketchbrush
    const bundle = await analyzeBrushImportFiles([
      { name: 'krita-v50-mixed.bundle', bytes: await readFixture('krita-v50-mixed.bundle') },
    ]);
    expect(bundle.errors).toHaveLength(0);
    const byName = new Map(bundle.items.map((x) => [x.name, x]));
    expect(byName.get('Krita External Chalk')?.status).toBe('supported');
    expect(byName.get('Bundle GIH Pipe')?.status).toBe('missing-resources');
    expect(byName.get('Bundle Smudge')?.status).toBe('tip-recovered-only');
    expect(byName.get('Bundle Sketch')?.status).toBe('unsupported-engine');

    // 5. ABR v1, v2, v6.1, v6.2, and unsupported v10
    const v1 = await analyzeBrushImportFiles([{ name: 'ps-v1-basic.abr', bytes: await readFixture('ps-v1-basic.abr') }]);
    expect(v1.items.map((i) => i.status)).toEqual(['supported', 'supported']);

    const v2 = await analyzeBrushImportFiles([{ name: 'ps-v2-named.abr', bytes: await readFixture('ps-v2-named.abr') }]);
    expect(v2.items.map((i) => [i.name, i.status])).toEqual([
      ['Fixture Round', 'supported'],
      ['Fixture Stamp', 'supported'],
    ]);

    const v61 = await analyzeBrushImportFiles([{ name: 'ps-v61-tips.abr', bytes: await readFixture('ps-v61-tips.abr') }]);
    expect(v61.items.map((i) => i.status)).toEqual(['tip-recovered-only', 'tip-recovered-only']);

    const v62 = await analyzeBrushImportFiles([{ name: 'ps-v62-pack.abr', bytes: await readFixture('ps-v62-pack.abr') }]);
    expect(v62.items.map((i) => [i.name, i.status])).toEqual([
      ['Studio Ink', 'supported'],
      ['Dual Grain', 'approximated'],
      ['Round Bristle', 'unsupported-engine'],
    ]);

    const v10 = await analyzeBrushImportFiles([{ name: 'ps-v10-unsupported.abr', bytes: await readFixture('ps-v10-unsupported.abr') }]);
    expect(v10.items).toHaveLength(0);
    expect(v10.errors[0]?.code).toBe('ABR_UNSUPPORTED_VERSION');
  });

  it('matches real Krita 5.2.2 reference renders for Supported fixtures (single tap, pressure ramp, build-up vs wash overlap, EraserMode)', async () => {
    const refMetrics = JSON.parse(await readFile(join(KRITA_REFS_DIR, 'reference-metrics.json'), 'utf8')) as {
      kritaVersion: string;
      canvas: { width: number; height: number };
      cases: {
        wash_tap: { file: string; centerInk: number; edgeInk: number; outsideInk: number };
        wash_overlap: { file: string; midInk: number; outsideInk: number };
        buildup_tap: { file: string; centerInk: number; edgeInk: number; outsideInk: number };
        buildup_overlap: { file: string; midInk: number; outsideInk: number };
        buildup_ramp: {
          file: string;
          colInkX20: number;
          colInkX60: number;
          colInkX95: number;
          radiusX20: number;
          radiusX60: number;
          radiusX95: number;
        };
        eraser_mode: { kritaViewState: { size: number; blendingMode: string; eraserActionChecked: boolean } };
      };
      files: Record<string, { sha256: string; bytes: number }>;
    };
    expect(refMetrics.kritaVersion).toBe('5.2.2');
    const W = refMetrics.canvas.width;
    const H = refMetrics.canvas.height;

    // Verify SHA-256 checksums of every pinned Krita 5.2.2 reference PNG
    for (const [fn, entry] of Object.entries(refMetrics.files)) {
      const bytes = await readKritaRef(fn);
      expect(bytes.byteLength).toBe(entry.bytes);
      expect(await hashBrushAssetBytes(bytes)).toBe(entry.sha256);
    }

    const buildupRes = await analyzeBrushImportFiles([
      { name: 'krita-v22-soft-round.kpp', bytes: await readFixture('krita-v22-soft-round.kpp') },
    ]);
    const washRes = await analyzeBrushImportFiles([
      { name: 'krita-v50-wash-marker.kpp', bytes: await readFixture('krita-v50-wash-marker.kpp') },
    ]);
    const eraserRes = await analyzeBrushImportFiles([
      { name: 'krita-v50-eraser-mode.kpp', bytes: await readFixture('krita-v50-eraser-mode.kpp') },
    ]);
    const chalkRes = await analyzeBrushImportFiles([
      { name: 'krita-v50-external-tip.kpp', bytes: await readFixture('krita-v50-external-tip.kpp') },
      { name: 'external-chalk.gbr', bytes: await readFixture('external-chalk.gbr') },
    ]);

    const buildupPreset = buildupRes.items[0]!.preset!;
    const washPreset = washRes.items[0]!.preset!;
    const eraserPreset = eraserRes.items[0]!.preset!;
    const chalkPreset = chalkRes.items[0]!.preset!;
    expect(buildupRes.items[0]!.status).toBe('supported');
    expect(washRes.items[0]!.status).toBe('supported');
    expect(eraserRes.items[0]!.status).toBe('supported');
    expect(chalkRes.items[0]!.status).toBe('supported');
    expect(buildupPreset.paint.mode).toBe('build-up');
    expect(washPreset.paint.mode).toBe('wash');

    // 1. Single tap parity against real Krita 5.2.2 wash-tap.png AND buildup-tap.png
    const kritaWashTap = await decodePngRgba(await readKritaRef(refMetrics.cases.wash_tap.file));
    const kritaWashTapCenter = kritaRefInkAt(kritaWashTap.rgba, W, 60, 35);
    const kritaWashTapOutside = kritaRefInkAt(kritaWashTap.rgba, W, 76, 35);
    const ourWashTap = renderStroke(washPreset, W, H, [{ x: 60, y: 35, pressure: 1, t: 0 }]);
    const ourWashTapCenter = ourWashTap[(35 * W + 60) * 4 + 3] / 255;
    const ourWashTapOutside = ourWashTap[(35 * W + 76) * 4 + 3] / 255;
    expect(Math.abs(ourWashTapCenter - kritaWashTapCenter)).toBeLessThanOrEqual(0.03);
    expect(ourWashTapOutside).toBe(kritaWashTapOutside);

    // F14: Build-up single tap parity against real Krita 5.2.2 buildup-tap.png (center=0.600, edge falloff, outside=0)
    const kritaBuildupTap = await decodePngRgba(await readKritaRef(refMetrics.cases.buildup_tap.file));
    const kritaBuildupCenter = kritaRefInkAt(kritaBuildupTap.rgba, W, 60, 35);
    const kritaBuildupEdge = kritaRefInkAt(kritaBuildupTap.rgba, W, 67, 35);
    const kritaBuildupOutside = kritaRefInkAt(kritaBuildupTap.rgba, W, 76, 35);
    const ourBuildupTap = renderStroke(buildupPreset, W, H, [{ x: 60, y: 35, pressure: 1, t: 0 }]);
    const ourBuildupCenter = ourBuildupTap[(35 * W + 60) * 4 + 3] / 255;
    const ourBuildupEdge = ourBuildupTap[(35 * W + 67) * 4 + 3] / 255;
    const ourBuildupOutside = ourBuildupTap[(35 * W + 76) * 4 + 3] / 255;
    // Build-up center matches Krita 5.2.2's 0.600 within ±0.03; edge falloff within ±0.08; outside exact 0
    expect(Math.abs(ourBuildupCenter - kritaBuildupCenter)).toBeLessThanOrEqual(0.03);
    expect(ourBuildupEdge).toBeGreaterThan(0);
    expect(ourBuildupEdge).toBeLessThan(ourBuildupCenter);
    expect(Math.abs(ourBuildupEdge - kritaBuildupEdge)).toBeLessThanOrEqual(0.08);
    expect(ourBuildupOutside).toBe(kritaBuildupOutside);

    // 2. Smooth pressure ramp parity against real Krita 5.2.2 buildup-ramp.png
    const kritaRamp = await decodePngRgba(await readKritaRef(refMetrics.cases.buildup_ramp.file));
    const kCol20 = kritaRefColInk(kritaRamp.rgba, W, H, 20);
    const kCol60 = kritaRefColInk(kritaRamp.rgba, W, H, 60);
    const kCol95 = kritaRefColInk(kritaRamp.rgba, W, H, 95);
    expect(kCol60).toBeGreaterThan(kCol20);
    expect(kCol95).toBeGreaterThan(kCol60);

    const ourRamp = renderStroke(buildupPreset, W, H, [
      { x: 15, y: 35, pressure: 0.2, t: 0 },
      { x: 60, y: 35, pressure: 0.6, t: 50 },
      { x: 105, y: 35, pressure: 1.0, t: 100 },
    ]);
    const ourColAlpha = (x: number) => {
      let sum = 0;
      for (let y = 0; y < H; y++) sum += ourRamp[(y * W + x) * 4 + 3] / 255;
      return sum;
    };
    expect(ourColAlpha(20)).toBeGreaterThan(0);
    expect(ourColAlpha(60)).toBeGreaterThan(ourColAlpha(20));
    expect(ourColAlpha(95)).toBeGreaterThan(ourColAlpha(60));
    // Half-widths track Krita 5.2.2's measured ramp radii (3 / 6 / 8 px) within ±2 px
    expect(Math.abs(alphaColRadius(ourRamp, W, H, 20, 35) - refMetrics.cases.buildup_ramp.radiusX20)).toBeLessThanOrEqual(2);
    expect(Math.abs(alphaColRadius(ourRamp, W, H, 60, 35) - refMetrics.cases.buildup_ramp.radiusX60)).toBeLessThanOrEqual(2);
    expect(Math.abs(alphaColRadius(ourRamp, W, H, 95, 35) - refMetrics.cases.buildup_ramp.radiusX95)).toBeLessThanOrEqual(2);

    // 3. Build-up vs Wash overlap parity against real Krita 5.2.2 buildup-overlap.png & wash-overlap.png
    const kritaBuildupOv = await decodePngRgba(await readKritaRef(refMetrics.cases.buildup_overlap.file));
    const kritaWashOv = await decodePngRgba(await readKritaRef(refMetrics.cases.wash_overlap.file));
    const kritaBuildupMid = kritaRefInkAt(kritaBuildupOv.rgba, W, 60, 35);
    const kritaWashMid = kritaRefInkAt(kritaWashOv.rgba, W, 60, 35);
    expect(kritaBuildupMid).toBeGreaterThan(0.95);
    expect(kritaWashMid).toBeLessThanOrEqual(0.51);

    const overlapPts = [
      { x: 20, y: 35, pressure: 1, t: 0 },
      { x: 100, y: 35, pressure: 1, t: 20 },
      { x: 20, y: 35, pressure: 1, t: 40 },
      { x: 100, y: 35, pressure: 1, t: 60 },
    ];
    const ourBuildupOv = renderStroke(buildupPreset, W, H, overlapPts);
    const ourWashOv = renderStroke(washPreset, W, H, overlapPts);
    const ourBuildupMid = ourBuildupOv[(35 * W + 60) * 4 + 3] / 255;
    const ourWashMid = ourWashOv[(35 * W + 60) * 4 + 3] / 255;
    // Build-up matches Krita 5.2.2 accumulation (~1.0); Wash matches Krita 5.2.2 opacity cap (~0.50)
    expect(Math.abs(ourBuildupMid - kritaBuildupMid)).toBeLessThanOrEqual(0.05);
    expect(Math.abs(ourWashMid - kritaWashMid)).toBeLessThanOrEqual(0.03);
    expect(ourWashMid).toBeLessThanOrEqual(0.51);

    // 4. EraserMode=true with CompositeOp="normal" matches Krita 5.2.2 eraserActionChecked=true
    expect(refMetrics.cases.eraser_mode.kritaViewState.eraserActionChecked).toBe(true);
    expect(eraserPreset.paint.op).toBe('erase');
    const erased = renderStroke(
      eraserPreset,
      W,
      H,
      [
        { x: 25, y: 35, pressure: 1, t: 0 },
        { x: 95, y: 35, pressure: 1, t: 30 },
      ],
      undefined,
      255,
    );
    expect(erased[(35 * W + 60) * 4 + 3]).toBe(0); // center erased cleanly
    expect(erased[(5 * W + 5) * 4 + 3]).toBe(255); // corner untouched

    // 5. Bitmap tip from .gbr v2 renders opaque strokes through lossless WebP round-trip
    const chalkTip = await decodeTipForRender(chalkPreset, chalkRes.assets);
    const chalkImg = renderStroke(chalkPreset, 40, 40, [{ x: 20, y: 20, pressure: 1, t: 0 }], chalkTip);
    expect(chalkImg[(20 * 40 + 20) * 4 + 3]).toBeGreaterThan(100);
    expect(chalkImg[(2 * 40 + 2) * 4 + 3]).toBe(0);
  });
});
