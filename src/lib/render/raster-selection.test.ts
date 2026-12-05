import { expect, it } from 'bun:test';
import { FIXED_POINT_SCALE as U } from '../format/constants';
import { partitionRasterPixels, renderRasterSelectionPixels } from './raster-selection-pixels';
import { RasterMemoryLimitError } from './raster-paint';
import { prepareRasterSelection } from './raster-selection';

it('lifts pixels whose centers are inside the outline and preserves the original alphas', () => {
  const original = {
    box: { x: 0, y: 0, width: 3, height: 1 },
    pixels: new Uint8ClampedArray([200, 40, 10, 128, 15, 60, 220, 255, 60, 10, 40, 75]),
  };
  const triangle = [0, 0, 2 * U, 0, 0, 1.5 * U];
  const lifted = partitionRasterPixels(original, original.box, triangle);
  expect(Array.from(lifted!.pixels)).toEqual([200, 40, 10, 128, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(Array.from(original.pixels)).toEqual([0, 0, 0, 0, 15, 60, 220, 255, 60, 10, 40, 75]);
});

it('adds and subtracts from the original raster pixels in contour order', () => {
  const original = {
    box: { x: 10, y: 0, width: 5, height: 1 },
    pixels: new Uint8ClampedArray([1, 0, 0, 25, 2, 0, 0, 50, 3, 0, 0, 75, 4, 0, 0, 100, 5, 0, 0, 125]),
  };
  const rect = (left: number, right: number) => [left * U, 0, right * U, 0, right * U, U, left * U, U];
  const lifted = partitionRasterPixels(original, original.box, rect(10, 12), [
    { operation: 'add', loop: rect(11, 15) },
    { operation: 'subtract', loop: rect(11, 14) },
    { operation: 'add', loop: rect(12, 13) },
  ]);
  expect(Array.from(lifted!.pixels)).toEqual([1, 0, 0, 25, 0, 0, 0, 0, 3, 0, 0, 75, 0, 0, 0, 0, 5, 0, 0, 125]);
  expect(Array.from(original.pixels)).toEqual([0, 0, 0, 0, 2, 0, 0, 50, 0, 0, 0, 0, 4, 0, 0, 100, 0, 0, 0, 0]);
});

it('moves native pixels and preserves both transparent space and untouched color bytes', () => {
  const base = {
    box: { x: 1, y: 0, width: 3, height: 1 },
    pixels: new Uint8ClampedArray([0, 0, 0, 0, 2, 251, 4, 123, 3, 243, 9, 177]),
  };
  const lifted = {
    box: { x: 1, y: 0, width: 1, height: 1 },
    pixels: new Uint8ClampedArray([203, 17, 95, 31]),
  };
  const pixels = renderRasterSelectionPixels(
    { base, lifted }, [1, 0, 0, 1, U, 0], { x: 0, y: 0, width: 4, height: 1 },
  );
  expect(Array.from(pixels)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 47, 199, 24, 139, 3, 243, 9, 177]);
});

it('interpolates semitransparent color without mixing in hidden RGB', () => {
  const lifted = {
    box: { x: 0, y: 0, width: 2, height: 1 },
    pixels: new Uint8ClampedArray([0, 200, 0, 100, 255, 0, 255, 0]),
  };
  const pixels = renderRasterSelectionPixels(
    { base: null, lifted }, [1, 0, 0, 1, U / 2, 0], { x: 0, y: 0, width: 3, height: 1 },
  );
  expect(Array.from(pixels)).toEqual([0, 200, 0, 50, 0, 200, 0, 50, 0, 0, 0, 0]);
});

it('enlarges an opaque pixel without adding a translucent fringe', () => {
  const lifted = {
    box: { x: 1, y: 1, width: 1, height: 1 },
    pixels: new Uint8ClampedArray([15, 180, 210, 255]),
  };
  const pixels = renderRasterSelectionPixels(
    { base: null, lifted }, [2, 0, 0, 2, 0, 0], { x: 1, y: 1, width: 4, height: 4 },
  );
  expect(Array.from(pixels.filter((_, i) => i % 4 === 3))).toEqual([
    0, 0, 0, 0,
    0, 255, 255, 0,
    0, 255, 255, 0,
    0, 0, 0, 0,
  ]);
});

it('refuses a source above the low-memory limit before accessing its asset', async () => {
  const source = { x: 0, y: 0, width: 4096, height: 4096, hash: 'a'.repeat(64) };
  await expect(prepareRasterSelection(source, { x: 0, y: 0, width: 4096 * U, height: 4096 * U }))
    .rejects.toBeInstanceOf(RasterMemoryLimitError);
});

it('preserves square coverage when an opaque pixel is rotated 45 degrees', () => {
  const lifted = {
    box: { x: 1, y: 1, width: 1, height: 1 },
    pixels: new Uint8ClampedArray([5, 180, 210, 255]),
  };
  const diagonal = Math.SQRT1_2;
  const pixels = renderRasterSelectionPixels(
    { base: null, lifted },
    [diagonal, diagonal, -diagonal, diagonal, 1.5 * U, (1.5 - 3 * diagonal) * U],
    { x: 0, y: 0, width: 3, height: 3 },
  );
  expect(Array.from(pixels.filter((_, i) => i % 4 === 3))).toEqual([
    0, 11, 0,
    11, 211, 11,
    0, 11, 0,
  ]);
});
