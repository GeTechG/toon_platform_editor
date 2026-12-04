import { expect, test } from 'bun:test';
import { BUILTIN_DAB_PRESETS } from '../raster-brushes/builtins';
import { StrokeInterpolator } from '../raster-brushes/interpolator';
import { renderDabsToRgba } from '../raster-brushes/renderer';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import { rasterBrushCursorPath, rasterBrushCursorPose } from './raster-brush-cursor';

const marker = BUILTIN_DAB_PRESETS.find((preset) => preset.name === 'Wash Marker')!;

function outlineBounds(path: string) {
  const points = [...path.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)];
  const xs = points.map((point) => Number(point[1]));
  const ys = points.map((point) => Number(point[2]));
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

function paintedBounds(preset: RasterBrushPresetBodyV1, dabs: Float32Array) {
  const side = 256;
  const rgba = new Uint8ClampedArray(side * side * 4);
  renderDabsToRgba(rgba, side, side, dabs, 0, 1, preset, '#000000');
  let left = side;
  let top = side;
  let right = 0;
  let bottom = 0;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (rgba[(y * side + x) * 4 + 3] < 32) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
  }
  return { left, top, right, bottom };
}

test('the cursor shows the shape and turning angle of a directional dab', () => {
  const preset = {
    ...marker,
    stroke: { ...marker.stroke, rotationMode: 'follow' as const },
  };
  const stroke = new StrokeInterpolator(preset);
  stroke.push({ x: 0, y: 0 });
  const start = rasterBrushCursorPose(preset, stroke.dabs());
  expect(start.width).toBe(28);
  expect(start.height).toBeCloseTo(12.6);
  expect(start.angle).toBeCloseTo(30);

  stroke.push({ x: 0, y: 40 });
  expect(rasterBrushCursorPose(preset, stroke.dabs()).angle).toBeCloseTo(120);
});

test('the cursor outlines the selected pipe frame, including disconnected marks', () => {
  const tip = {
    kind: 'pipe', assetHash: 'test', frameCount: 2, select: 'incremental', colorMode: 'alpha',
    anchor: [0.25, 0.5], angleDeg: 0, antiAlias: false,
  } as const;
  const preset = { ...marker, tip };
  const rgba = new Uint8ClampedArray(8 * 4 * 4);
  // The first frame is empty. The second contains two separate opaque pixels.
  rgba[4 * 4 + 3] = 255;
  rgba[(3 * 8 + 7) * 4 + 3] = 255;
  const pixels = { width: 8, height: 4, rgba };
  expect(rasterBrushCursorPath(preset, { frame: 0 })).toBeNull();
  expect(rasterBrushCursorPath(preset, { frame: 0 }, pixels)).toBe('');

  const path = rasterBrushCursorPath(preset, { frame: 1 }, pixels);
  expect(path).toContain('M0 0L0.25 0');
  expect(path).toContain('M0.75 1L1 1');
  expect(path).not.toContain('M0 0L1 0');
});

test('the cursor retains a narrow bitmap mark between outline sample centers', () => {
  const tip = {
    kind: 'bitmap', assetHash: 'stripe', colorMode: 'alpha', aspect: 1,
    anchor: [0.5, 0.5], angleDeg: 0, antiAlias: false,
  } as const;
  const size = 192;
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let row = 0; row < size; row++) {
    rgba[(row * size + 96) * 4 + 3] = rgba[(row * size + 97) * 4 + 3] = 255;
  }
  expect(rasterBrushCursorPath({ ...marker, tip }, { frame: 0 }, { width: size, height: size, rgba }))
    .toContain('M0.5 0L0.5 1');
});

test('the cursor shows only the portion of a bitmap tip that survives sharpness', () => {
  const tip = {
    kind: 'bitmap', assetHash: 'sharp-mask', colorMode: 'alpha', aspect: 1,
    anchor: [0.5, 0.5], angleDeg: 0, antiAlias: false,
  } as const;
  const size = 48;
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 64;
  rgba[(24 * size + 24) * 4 + 3] = 255;
  const preset = {
    ...marker, tip, sharpness: { threshold: 0.5, softness: 0, alignOutline: false },
    dynamics: { sharpness: { combine: 'multiply', strength: 1, bindings: [
      { sensor: 'pressure', curve: [[0, 0.5], [1, 0.9]] },
    ] } },
  } as const;
  const pixels = { width: size, height: size, rgba };
  const path = rasterBrushCursorPath(preset, { frame: 0 }, pixels);
  expect(path).toContain('M0.5 0.5L0.5208 0.5');
  expect(path).not.toContain('M0 0L1 0');

  const stroke = new StrokeInterpolator(preset);
  stroke.push({ x: 0, y: 0, pressure: 1, pointerType: 'pen' });
  const pose = rasterBrushCursorPose(preset, stroke.dabs());
  expect(rasterBrushCursorPath(preset, pose, pixels)).toContain('M0 0L1 0');
});

test('spiked outlines use the stamp mask or pixel mask according to the live paint path', () => {
  const tip = {
    kind: 'procedural', shape: 'ellipse', spikes: 5, aspect: 0.2, hardness: 1,
    anchor: [0.5, 0.5], angleDeg: 0, antiAlias: false,
  } as const;
  const stamp = { ...marker, tip };
  const pixel = { ...stamp, paint: { ...stamp.paint, blendOp: 'copy' as const } };
  const stroke = new StrokeInterpolator(stamp);
  stroke.push({ x: 0, y: 0 });

  const stampPose = rasterBrushCursorPose(stamp, stroke.dabs());
  const pixelPose = rasterBrushCursorPose(pixel, stroke.dabs());
  expect(stampPose.procedural?.height).toBe(28);
  expect(pixelPose.procedural?.height).toBeCloseTo(5.6);
  expect(rasterBrushCursorPath(stamp, stampPose)).toContain('M0.3958 0L0.6042 0');
  expect(rasterBrushCursorPath(pixel, pixelPose)).not.toContain('M0.3958 0L0.6042 0');

  const dynamic = {
    ...pixel,
    dynamics: { ratio: { combine: 'multiply', strength: 1, bindings: [
      { sensor: 'pressure', curve: [[0, 0.5], [1, 1]] },
    ] } },
  } as const;
  const pen = new StrokeInterpolator(dynamic);
  pen.push({ x: 0, y: 0, pressure: 0, pointerType: 'pen' });
  const thin = rasterBrushCursorPose(dynamic, pen.dabs());
  expect(thin.procedural?.height).toBeCloseTo(2.8);
  expect(rasterBrushCursorPath(dynamic, thin)).not.toBe(rasterBrushCursorPath(pixel, pixelPose));
});

test('the off-center spiked cursor follows painted bounds when the pixel dab rotates', () => {
  for (const angleDeg of [0, 45]) {
    const preset: RasterBrushPresetBodyV1 = {
      ...marker, size: { default: 100, min: 1, max: 300 },
      tip: { kind: 'procedural', shape: 'ellipse', spikes: 5, aspect: 0.2, hardness: 1,
        anchor: [0.5, 0.25], angleDeg, antiAlias: false },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1, blendOp: 'copy' },
    };
    const stroke = new StrokeInterpolator(preset);
    stroke.push({ x: 128, y: 128 });
    const pose = rasterBrushCursorPose(preset, stroke.dabs());
    const outline = outlineBounds(rasterBrushCursorPath(preset, pose)!);
    const paint = paintedBounds(preset, stroke.dabs());
    for (const edge of ['left', 'top', 'right', 'bottom'] as const) {
      expect(Math.abs(128 + 100 * outline[edge] - paint[edge])).toBeLessThan(4);
    }
  }
});

test('the sharpened procedural outline shrinks with the softness of the dab', () => {
  const preset: RasterBrushPresetBodyV1 = {
    ...marker,
    size: { default: 100, min: 1, max: 300 },
    tip: { kind: 'procedural', shape: 'ellipse', aspect: 1, hardness: 1, falloff: 'default',
      anchor: [0.5, 0.5], angleDeg: 0, antiAlias: false },
    paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1, blendOp: 'copy' },
    sharpness: { threshold: 0.2, softness: 0, alignOutline: false },
    dynamics: { softness: { combine: 'multiply', strength: 1, bindings: [
      { sensor: 'pressure', curve: [[0, 0.1], [1, 1]] },
    ] } },
  };
  const widthAt = (pressure: number) => {
    const stroke = new StrokeInterpolator(preset);
    stroke.push({ x: 128, y: 128, pressure, pointerType: 'pen' });
    const path = rasterBrushCursorPath(preset, rasterBrushCursorPose(preset, stroke.dabs()));
    const { left, right } = outlineBounds(path!);
    const paint = paintedBounds(preset, stroke.dabs());
    expect(Math.abs((right - left) * 100 - (paint.right - paint.left))).toBeLessThan(4);
    return right - left;
  };
  expect(widthAt(0)).toBeCloseTo(0.46, 1);
  expect(widthAt(1)).toBe(1);
});

test('a narrow antialiased point uses the same sharp coverage as the painted dab', () => {
  const preset: RasterBrushPresetBodyV1 = {
    ...marker,
    size: { default: 50, min: 1, max: 300 },
    tip: { kind: 'procedural', shape: 'ellipse', aspect: 0.05, hardness: 1, falloff: 'default',
      anchor: [0.5, 0.5], angleDeg: 0, antiAlias: true },
    paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1, blendOp: 'copy' },
    sharpness: { threshold: 0.01, softness: 0, alignOutline: false },
  };
  const stroke = new StrokeInterpolator(preset);
  stroke.push({ x: 128.5, y: 128.5 });
  const pose = rasterBrushCursorPose(preset, stroke.dabs());
  const outline = outlineBounds(rasterBrushCursorPath(preset, pose)!);
  const paint = paintedBounds(preset, stroke.dabs());
  expect(paint.right - paint.left).toBe(7);
  expect(Math.abs(50 * (outline.right - outline.left) - (paint.right - paint.left))).toBeLessThan(2);
});
