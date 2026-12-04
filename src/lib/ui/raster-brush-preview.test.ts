import { describe, expect, it } from 'bun:test';
import { BUILTIN_DAB_PRESETS } from '../raster-brushes/builtins';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { RasterTipResolver } from '../raster-brushes/tip-resolver';
import {
  DabPreviewCache,
  DabPreviewQueue,
  dabPreviewCacheKey,
  renderDabStrokePreviewRgba,
} from './raster-brush-preview';

function countPaintedPixels(rgba: Uint8ClampedArray): {
  nonZero: number;
  semiTransparent: number;
  opaque: number;
  firstRgb: [number, number, number] | null;
} {
  let nonZero = 0;
  let semiTransparent = 0;
  let opaque = 0;
  let firstRgb: [number, number, number] | null = null;
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a > 0) {
      nonZero += 1;
      if (a >= 240) opaque += 1;
      else semiTransparent += 1;
      if (!firstRgb && a >= 100) {
        firstRgb = [rgba[i], rgba[i + 1], rgba[i + 2]];
      }
    }
  }
  return { nonZero, semiTransparent, opaque, firstRgb };
}

describe('raster-brush-preview', () => {
  it('renders visible dab stroke previews for Soft Round, Hard Round, Wash Marker, and erase presets', () => {
    const width = 180;
    const height = 40;

    for (const preset of BUILTIN_DAB_PRESETS) {
      const rgba = renderDabStrokePreviewRgba(preset, width, height, '#0b0c10');
      expect(rgba.byteLength).toBe(width * height * 4);
      const stats = countPaintedPixels(rgba);
      expect(stats.nonZero).toBeGreaterThan(80);
      expect(stats.firstRgb).not.toBeNull();
      // Uses requested ink color (#0b0c10 = [11, 12, 16]) even on dab-soft-eraser (paint.op === 'erase')
      expect(stats.firstRgb![0]).toBeLessThan(30);
      expect(stats.firstRgb![2]).toBeLessThan(30);
    }

    // Soft Round has softer feathered edges (more semi-transparent pixels relative to opaque core) than Hard Round
    const soft = countPaintedPixels(renderDabStrokePreviewRgba(BUILTIN_DAB_PRESETS[0], width, height, '#0b0c10'));
    const hard = countPaintedPixels(renderDabStrokePreviewRgba(BUILTIN_DAB_PRESETS[1], width, height, '#0b0c10'));
    expect(soft.semiTransparent).toBeGreaterThan(hard.semiTransparent);

    // Inverse color renders white stroke (#ffffff) for active accent cards
    const inverse = countPaintedPixels(renderDabStrokePreviewRgba(BUILTIN_DAB_PRESETS[1], width, height, '#ffffff'));
    expect(inverse.firstRgb).toEqual([255, 255, 255]);
  });

  it('normalizes extreme preset sizes so 1px and 300px brushes both read legibly in the preview box', () => {
    const width = 180;
    const height = 40;
    const tiny: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[1],
      id: 'tiny',
      size: { default: 1, min: 1, max: 300 },
    };
    const huge: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[1],
      id: 'huge',
      size: { default: 300, min: 1, max: 300 },
    };

    const tinyStats = countPaintedPixels(renderDabStrokePreviewRgba(tiny, width, height, '#0b0c10'));
    const hugeStats = countPaintedPixels(renderDabStrokePreviewRgba(huge, width, height, '#0b0c10'));

    // Tiny brush shouldn't vanish; huge brush shouldn't flood the entire box
    expect(tinyStats.nonZero).toBeGreaterThan(150);
    expect(hugeStats.nonZero).toBeLessThan(width * height * 0.75);
  });

  it('fits the preview of a paint-and-blur brush with a tilt-expanded tip', () => {
    const width = 180;
    const height = 40;
    const preset: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[1],
      paint: { mode: 'build-up', op: 'blur', opacity: 1, flow: 0.8, blurColor: 0.34 },
      dynamics: { size: { combine: 'multiply', strength: 1, bindings: [
        { sensor: 'tiltMagnitude', curve: [[0, 1], [1, 1 / 3]], outputScale: 3 },
      ] } },
      size: { default: 60, min: 1, max: 512 },
    };
    const rgba = renderDabStrokePreviewRgba(preset, width, height, '#142133');
    expect(countPaintedPixels(rgba).nonZero).toBeGreaterThan(150);
    expect(rgba.slice(0, width * 4).every((value) => value === 0)).toBe(true);
  });

  it('keeps the paint-and-blur preview inside the thumbnail when size factors compound', () => {
    const base = BUILTIN_DAB_PRESETS[1];
    const preset: RasterBrushPresetBodyV1 = {
      ...base,
      size: { default: 60, min: 1, max: 512 },
      paint: { mode: 'build-up', op: 'blur', opacity: 1, flow: 0.8, blurColor: 0.34 },
      dynamics: { size: { combine: 'multiply', strength: 1, bindings: [
        { sensor: 'tiltMagnitude', curve: [[0, 1], [1, 1]], outputScale: 8 },
        { sensor: 'pressure', curve: [[0, 1], [1, 1]], outputScale: 8 },
      ] } },
    };
    for (const [width, height, scatterRadius] of [[180, 40, 0], [440, 68, 0.4]]) {
      const rgba = renderDabStrokePreviewRgba({ ...preset, stroke: { ...base.stroke, scatterRadius } }, width, height, '#142133');
      expect(countPaintedPixels(rgba).nonZero).toBeGreaterThan(150);
      expect(rgba.slice(0, width * 4).every((value) => value === 0)).toBe(true);
      expect(rgba.slice(-width * 4).every((value) => value === 0)).toBe(true);
      for (let y = 0; y < height; y++) {
        expect(rgba[(y * width) * 4 + 3]).toBe(0);
        expect(rgba[(y * width + width - 1) * 4 + 3]).toBe(0);
      }
    }
  });

  it('builds deterministic cache keys and bounds LRU cache at 64 entries', () => {
    const base = BUILTIN_DAB_PRESETS[0];
    const k1 = dabPreviewCacheKey(base, 'ink');
    const k2 = dabPreviewCacheKey(base, 'ink');
    const kInv = dabPreviewCacheKey(base, 'inverse');
    const kMod = dabPreviewCacheKey({ ...base, paint: { ...base.paint, flow: 0.9 } }, 'ink');
    const kStabilized = dabPreviewCacheKey({
      ...base,
      stroke: { ...base.stroke, stabilizer: 'ema', stabilizerStrength: 0.9 },
    }, 'ink');
    const kAnchor = dabPreviewCacheKey({
      ...base,
      tip: { ...base.tip, anchor: [0.1, 0.9] },
    }, 'ink');
    const kDyn = dabPreviewCacheKey({
      ...base,
      dynamics: {
        size: {
          combine: 'multiply',
          strength: 1,
          bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
        },
      },
    }, 'ink');

    expect(k1).toBe(k2);
    expect(k1).not.toBe(kInv);
    expect(k1).not.toBe(kMod);
    expect(k1).not.toBe(kStabilized);
    expect(k1).not.toBe(kAnchor);
    expect(k1).not.toBe(kDyn);

    const cache = new DabPreviewCache<string>(4);
    cache.set('a', '1');
    cache.set('b', '2');
    cache.set('c', '3');
    cache.set('d', '4');
    // Touch 'a' so 'b' becomes LRU
    expect(cache.get('a')).toBe('1');
    cache.set('e', '5');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1');
    expect(cache.size).toBe(4);
  });

  it('decodes each bitmap tip at most once even when rendered brushes exceed low-tier tip cache budget (F3)', async () => {
    // 10 distinct 512x512 tips (~10 MiB uncompressed) exceed the 8 MiB low-tier TipBitmapCache budget
    const tipsCount = 10;
    const decodeCounts = new Map<string, number>();
    const presets: RasterBrushPresetBodyV1[] = [];
    for (let i = 0; i < tipsCount; i++) {
      const hex = i.toString(16).padStart(2, '0');
      const hash = hex.repeat(32);
      presets.push({
        ...BUILTIN_DAB_PRESETS[0],
        id: `bitmap-${i}`,
        name: `Bitmap ${i}`,
        tip: {
          kind: 'bitmap',
          assetHash: hash,
          colorMode: 'alpha',
          aspect: 1,
          angleDeg: 0,
          anchor: [0.5, 0.5],
          antiAlias: true,
        },
      });
    }

    const tipPixels = new Uint8ClampedArray(512 * 512 * 4);
    tipPixels[3] = 255;
    let resolver!: RasterTipResolver;
    let queue!: DabPreviewQueue;
    const renderPass = () => {
      for (const preset of presets) {
        queue.getOrEnqueue(preset, 'ink', {
          peekCachedTipPixels: (p) => resolver.peekCached(p),
          ensureTipReady: (p) => resolver.ensureReady(p).then((r) => r.ok),
          renderWithTip: (p, v, tip) => (tip ? `data:png:${p.id}:${v}:${tip.width}x${tip.height}` : null),
        });
      }
    };

    resolver = new RasterTipResolver({
      deviceMemory: 2, // 8 MiB TipBitmapCache budget
      readAsset: async (id) => ({
        id,
        mime: 'image/png',
        bytes: new Uint8Array([1, 2, 3]),
        width: 512,
        height: 512,
      }),
      decode: async () => {
        // Track decodes by counting calls
        decodeCounts.set('total', (decodeCounts.get('total') ?? 0) + 1);
        return { width: 512, height: 512, rgba: tipPixels };
      },
      loadPresets: async () => [],
      onChange: renderPass,
    });
    queue = new DabPreviewQueue(2);

    // Initial pass + 6 extra simulated re-render passes
    renderPass();
    await queue.drainForTest();
    for (let pass = 0; pass < 6; pass++) {
      renderPass();
      await queue.drainForTest();
    }

    expect(decodeCounts.get('total')).toBe(tipsCount);
    for (const preset of presets) {
      const res = queue.getOrEnqueue(preset, 'ink', {
        peekCachedTipPixels: () => undefined,
        ensureTipReady: async () => false,
        renderWithTip: () => null,
      });
      expect(res.resolved).toBe(true);
      expect(res.dataUrl).toBe(`data:png:${preset.id}:ink:512x512`);
    }
  });

  it('does not thrash or re-decode when active library exceeds 256 cards as well as the tip cache (F3)', async () => {
    const tipsCount = 300;
    let totalDecodes = 0;
    const presets: RasterBrushPresetBodyV1[] = [];
    for (let i = 0; i < tipsCount; i++) {
      const hex = (i + 1).toString(16).padStart(4, '0');
      const hash = hex.repeat(16);
      presets.push({
        ...BUILTIN_DAB_PRESETS[0],
        id: `big-lib-${i}`,
        name: `Big Lib ${i}`,
        tip: {
          kind: 'bitmap',
          assetHash: hash,
          colorMode: 'alpha',
          aspect: 1,
          angleDeg: 0,
          anchor: [0.5, 0.5],
          antiAlias: true,
        },
      });
    }

    const tipPixels = new Uint8ClampedArray(64 * 64 * 4);
    tipPixels[3] = 255;
    let resolver!: RasterTipResolver;
    const queue = new DabPreviewQueue(2);
    const renderPass = () => {
      for (const preset of presets) {
        queue.getOrEnqueue(preset, 'ink', {
          peekCachedTipPixels: (p) => resolver.peekCached(p),
          ensureTipReady: (p) => resolver.ensureReady(p).then((r) => r.ok),
          renderWithTip: (p, v, tip) => (tip ? `data:png:${p.id}:${v}:${tip.width}x${tip.height}` : null),
        });
      }
    };

    resolver = new RasterTipResolver({
      deviceMemory: 2,
      readAsset: async (id) => ({
        id,
        mime: 'image/png',
        bytes: new Uint8Array([1, 2, 3]),
        width: 64,
        height: 64,
      }),
      decode: async () => {
        totalDecodes += 1;
        return { width: 64, height: 64, rgba: tipPixels };
      },
      loadPresets: async () => [],
    });

    renderPass();
    await queue.drainForTest();
    for (let pass = 0; pass < 4; pass++) {
      renderPass();
      await queue.drainForTest();
    }

    expect(totalDecodes).toBe(tipsCount);
    for (const preset of presets) {
      const res = queue.getOrEnqueue(preset, 'ink', {
        peekCachedTipPixels: () => undefined,
        ensureTipReady: async () => false,
        renderWithTip: () => null,
      });
      expect(res.resolved).toBe(true);
      expect(res.dataUrl).toBe(`data:png:${preset.id}:ink:64x64`);
    }
  });

  it('defers procedural compound thumbnail and resolve() until texture and masking assets are cached (F5, F6)', async () => {
    const texHash = 'a'.repeat(64);
    const maskHash = 'b'.repeat(64);
    const texPixels = new Uint8ClampedArray(4 * 4 * 4).fill(200);

    const compoundProc: RasterBrushPresetBodyV1 = {
      ...BUILTIN_DAB_PRESETS[0],
      id: 'compound-proc',
      sharpness: { softness: 10, alignOutline: true, threshold: 0.5 },
      texture: {
        assetHash: texHash,
        mode: 'multiply',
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
        randomOffsetX: false,
        randomOffsetY: false,
      },
      maskingBrush: {
        compositeOp: 'multiply',
        useMasterSize: true,
        masterSizeCoeff: 1,
        preset: {
          ...BUILTIN_DAB_PRESETS[0],
          id: 'mask-bitmap',
          tip: {
            kind: 'bitmap',
            assetHash: maskHash,
            colorMode: 'alpha',
            aspect: 1,
            angleDeg: 0,
            anchor: [0.5, 0.5],
            antiAlias: true,
          },
        },
      },
    };

    const resolver = new RasterTipResolver({
      readAsset: async (id) => ({
        id,
        mime: 'image/png',
        bytes: new Uint8Array([1, 2, 3]),
        width: 4,
        height: 4,
      }),
      decode: async () => ({ width: 4, height: 4, rgba: texPixels }),
      loadPresets: async () => [],
    });

    // F5: resolve() MUST report loading (NOT 'procedural') while extra assets are still uncached
    expect(resolver.resolve(compoundProc).status).toBe('loading');

    // F6: queue MUST NOT synchronously cache a thumbnail lacking texturePixels / maskingTipPixels
    const queue = new DabPreviewQueue(2);
    const seenExtra: boolean[] = [];
    const first = queue.getOrEnqueue(compoundProc, 'ink', {
      peekCachedTipPixels: (p) => resolver.peekCached(p),
      peekCachedExtraAssets: (p) => resolver.peekExtraAssets(p),
      ensureTipReady: (p) => resolver.ensureReady(p).then((r) => r.ok),
      renderWithTip: (_p, _v, _tip, extra) => {
        seenExtra.push(Boolean(extra?.texturePixels && extra?.maskingTipPixels));
        return extra?.texturePixels && extra?.maskingTipPixels ? 'data:png:compound:ready' : null;
      },
    });
    expect(first.resolved).toBe(false);
    await queue.drainForTest();
    expect(resolver.resolve(compoundProc).status).toBe('procedural');
    const second = queue.getOrEnqueue(compoundProc, 'ink', {
      peekCachedTipPixels: (p) => resolver.peekCached(p),
      peekCachedExtraAssets: (p) => resolver.peekExtraAssets(p),
      ensureTipReady: (p) => resolver.ensureReady(p).then((r) => r.ok),
      renderWithTip: () => null,
    });
    expect(second.resolved).toBe(true);
    expect(second.dataUrl).toBe('data:png:compound:ready');
    expect(seenExtra).toEqual([true]);
    expect(dabPreviewCacheKey(compoundProc, 'ink')).not.toBe(dabPreviewCacheKey(BUILTIN_DAB_PRESETS[0], 'ink'));
  });
});
