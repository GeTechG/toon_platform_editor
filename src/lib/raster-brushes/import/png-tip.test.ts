import decodeWebp from '@jsquash/webp/decode';
import { describe, expect, it } from 'bun:test';
import { StrokeInterpolator } from '../interpolator';
import { renderDabsToRgba } from '../renderer';
import { validateRasterBrushPresetBodyV1 } from '../schema';
import { encodePngRgba } from './png';
import { importPngTip } from './png-tip';
import { parseLosslessWebpHeader } from './webp-codec';
import { analyzeBrushImportFiles } from './worker-core';

describe('Direct .png tip importer (Seam 3)', () => {
  it('imports alpha, luminance, and rgba PNG tips as validated bitmap presets with lossless WebP assets', async () => {
    // 1. Alpha mask PNG (white with soft alpha)
    const alphaRgba = new Uint8ClampedArray([
      255, 255, 255, 0,   255, 255, 255, 128,
      255, 255, 255, 200, 255, 255, 255, 255,
    ]);
    const alphaPng = await encodePngRgba(2, 2, alphaRgba);
    const alphaRes = await importPngTip('soft-dot.png', alphaPng, 'alpha');
    expect(alphaRes.errors).toHaveLength(0);
    expect(alphaRes.items).toHaveLength(1);
    const alphaItem = alphaRes.items[0];
    expect(alphaItem.status).toBe('supported');
    expect(alphaItem.preset?.tip.kind).toBe('bitmap');
    if (alphaItem.preset?.tip.kind === 'bitmap') {
      expect(alphaItem.preset.tip.colorMode).toBe('alpha');
      const asset = alphaRes.assets[alphaItem.preset.tip.assetHash];
      expect(asset).toBeDefined();
      expect(parseLosslessWebpHeader(asset.bytes)).toEqual({ width: 2, height: 2, lossless: true });
    }
    expect(validateRasterBrushPresetBodyV1(alphaItem.preset).ok).toBe(true);

    // 2. Luminance mask PNG (opaque black dot on white background -> inverted alpha)
    const lumaRgba = new Uint8ClampedArray([
      255, 255, 255, 255, 0, 0, 0, 255,
      128, 128, 128, 255, 255, 255, 255, 255,
    ]);
    const lumaPng = await encodePngRgba(2, 2, lumaRgba);
    const lumaRes = await importPngTip('ink-stamp.png', lumaPng, 'luminance');
    expect(lumaRes.items).toHaveLength(1);
    expect(lumaRes.items[0].preset?.tip.kind).toBe('bitmap');
    if (lumaRes.items[0].preset?.tip.kind === 'bitmap') {
      expect(lumaRes.items[0].preset.tip.colorMode).toBe('alpha');
    }

    // 3. Full RGBA colored stamp
    const colorRgba = new Uint8ClampedArray([
      220, 40, 20, 255,  20, 180, 60, 200,
      30, 80, 240, 150,  0, 0, 0, 0,
    ]);
    const colorPng = await encodePngRgba(2, 2, colorRgba);
    const colorRes = await importPngTip('leaf.png', colorPng, 'rgba');
    expect(colorRes.items).toHaveLength(1);
    if (colorRes.items[0].preset?.tip.kind === 'bitmap') {
      expect(colorRes.items[0].preset.tip.colorMode).toBe('rgba');
    }

    // 4. Routed through worker-core seamlessly
    const viaWorker = await analyzeBrushImportFiles([{ name: 'leaf.png', bytes: colorPng }]);
    expect(viaWorker.errors).toHaveLength(0);
    expect(viaWorker.items).toHaveLength(1);
    expect(viaWorker.items[0].status).toBe('supported');
  });

  it('preserves portrait bitmap aspect ratio and upright orientation when rendered (F11)', async () => {
    // Portrait 8x32 opaque vertical bar with a bright marker only in the top half
    const w = 8;
    const h = 32;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = 255;
        rgba[i + 1] = 255;
        rgba[i + 2] = 255;
        rgba[i + 3] = y < 16 ? 255 : 100;
      }
    }
    const portraitPng = await encodePngRgba(w, h, rgba);
    const res = await importPngTip('tall-nib.png', portraitPng, 'alpha');
    const preset = res.items[0].preset!;
    expect(preset.tip.kind).toBe('bitmap');
    if (preset.tip.kind !== 'bitmap') return;

    // Oriented to 32x8 with aspect=0.25 and angleDeg=90 so dab renders upright 8x32 (NOT stretched square!)
    expect(preset.tip.aspect).toBeCloseTo(0.25, 4);
    expect(preset.tip.angleDeg).toBe(90);

    const asset = res.assets[preset.tip.assetHash]!;
    const copy = new Uint8Array(asset.bytes.byteLength);
    copy.set(asset.bytes);
    const dec = await decodeWebp(copy.buffer);
    const canvas = new Uint8ClampedArray(64 * 64 * 4);
    const interp = new StrokeInterpolator(preset, { seed: 1 });
    interp.push({ x: 32, y: 32, pressure: 1, pointerType: 'pen' });
    renderDabsToRgba(canvas, 64, 64, interp.dabs(), 0, interp.count, preset, '#000000', {
      width: dec.width,
      height: dec.height,
      rgba: new Uint8ClampedArray(dec.data),
    });

    // Measure rendered non-zero bounding box: must be tall (height > 2 * width) and darker on top than bottom
    let minX = 64, maxX = -1, minY = 64, maxY = -1;
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        if (canvas[(y * 64 + x) * 4 + 3] > 20) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    const renderedW = maxX - minX + 1;
    const renderedH = maxY - minY + 1;
    expect(renderedH).toBeGreaterThan(renderedW * 2);
    // Top half (y=24) must have higher alpha than bottom half (y=40)
    expect(canvas[(24 * 64 + 32) * 4 + 3]).toBeGreaterThan(canvas[(40 * 64 + 32) * 4 + 3]);
  });
});
