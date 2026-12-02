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
});
