import { describe, expect, it } from 'bun:test';
import { cellBudget, detectedCoarsePointer } from './cell-cache';

const MB = 1024 * 1024;

describe('the cell budget follows the device', () => {
  it('gives 256 MB where the browser reports 8 GB or more', () => {
    expect(cellBudget(8)).toBe(256 * MB);
  });
  it('gives 128 MB from 4 GB', () => {
    expect(cellBudget(4)).toBe(128 * MB);
  });
  it('keeps 64 MB on a small device and where the memory is not told', () => {
    expect(cellBudget(2)).toBe(64 * MB);
    expect(cellBudget(undefined)).toBe(64 * MB);
    expect(cellBudget(undefined, true)).toBe(64 * MB);
  });
  it('promotes desktop browsers without deviceMemory to 128 MB', () => {
    expect(cellBudget(undefined, false)).toBe(128 * MB);
    expect(cellBudget(2, false)).toBe(64 * MB);
    expect(cellBudget(8, true)).toBe(256 * MB);
  });

  it('reads coarse pointer hint via matchMedia and forwards it to studio cell and path caches', async () => {
    const orig = globalThis.matchMedia;
    try {
      (globalThis as { matchMedia?: unknown }).matchMedia = undefined;
      expect(detectedCoarsePointer()).toBeUndefined();

      (globalThis as { matchMedia?: unknown }).matchMedia = () => ({ matches: false });
      expect(detectedCoarsePointer()).toBe(false);
      expect(cellBudget(undefined, detectedCoarsePointer())).toBe(128 * MB);

      (globalThis as { matchMedia?: unknown }).matchMedia = () => ({ matches: true });
      expect(detectedCoarsePointer()).toBe(true);
      expect(cellBudget(undefined, detectedCoarsePointer())).toBe(64 * MB);
    } finally {
      (globalThis as { matchMedia?: unknown }).matchMedia = orig;
    }

    const composeSource = await Bun.file(new URL('./frame-compose.ts', import.meta.url)).text();
    const canvas2dSource = await Bun.file(new URL('./canvas2d.ts', import.meta.url)).text();
    expect(composeSource).toContain('detectedCoarsePointer()');
    expect(canvas2dSource).toContain('detectedCoarsePointer()');
  });
});
