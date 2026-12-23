import { describe, expect, it } from 'bun:test';
import { CompressedFrameCache, compressedFrameBudget } from './compressed-cache';

const MB = 1024 * 1024;
const blobOf = (size: number) => ({ size, id: `blob-${size}-${Math.random()}` });

describe('compressedFrameBudget', () => {
  it('scales by deviceMemory tiers', () => {
    expect(compressedFrameBudget(8)).toBe(128 * MB);
    expect(compressedFrameBudget(4)).toBe(64 * MB);
    expect(compressedFrameBudget(2)).toBe(32 * MB);
  });

  it('uses 64 MB on desktop browsers without deviceMemory and 32 MB on coarse or unknown pointers', () => {
    expect(compressedFrameBudget(undefined, false)).toBe(64 * MB);
    expect(compressedFrameBudget(undefined, true)).toBe(32 * MB);
    expect(compressedFrameBudget(undefined)).toBe(32 * MB);
  });
});

describe('CompressedFrameCache', () => {
  it('stores and retrieves compressed frames within budget', () => {
    const cache = new CompressedFrameCache<{ readonly size: number; readonly id: string }>(100);
    const a = blobOf(40);
    const b = blobOf(60);
    expect(cache.canAccept()).toBe(true);
    expect(cache.put(0, a)).toBe(true);
    expect(cache.put(1, b)).toBe(true);
    expect(cache.get(0)).toBe(a);
    expect(cache.get(1)).toBe(b);
    expect(cache.bytes).toBe(100);
    expect(cache.size).toBe(2);
    expect(cache.canAccept()).toBe(false);
  });

  it('keeps earlier frames without cyclic LRU thrashing and lets smaller later frames use remaining headroom', () => {
    const cache = new CompressedFrameCache<{ readonly size: number; readonly id: string }>(100);
    const f0 = blobOf(60);
    const f1 = blobOf(50);
    const f2 = blobOf(20);
    expect(cache.put(0, f0)).toBe(true);
    expect(cache.put(1, f1)).toBe(false);
    // Frame 1 is remembered as too big for remaining space so it is not re-encoded every lap.
    expect(cache.canAccept(1)).toBe(false);
    // Remaining 40 bytes stay available for smaller frames.
    expect(cache.canAccept(2)).toBe(true);
    expect(cache.put(2, f2)).toBe(true);
    expect(cache.get(0)).toBe(f0);
    expect(cache.get(1)).toBeUndefined();
    expect(cache.get(2)).toBe(f2);
    expect(cache.bytes).toBe(80);
  });

  it('ignores empty or oversized single blobs without blocking smaller frames', () => {
    const cache = new CompressedFrameCache<{ readonly size: number; readonly id: string }>(100);
    expect(cache.put(0, blobOf(0))).toBe(false);
    expect(cache.put(1, blobOf(150))).toBe(false);
    expect(cache.canAccept(1)).toBe(false);
    expect(cache.canAccept(2)).toBe(true);
    const small = blobOf(50);
    expect(cache.put(2, small)).toBe(true);
    expect(cache.get(2)).toBe(small);
  });

  it('reclaims space on delete and clear, allowing previously rejected frames to fit', () => {
    const cache = new CompressedFrameCache<{ readonly size: number; readonly id: string }>(100);
    cache.put(0, blobOf(60));
    expect(cache.put(1, blobOf(50))).toBe(false);
    expect(cache.canAccept(1)).toBe(false);

    cache.delete(0);
    expect(cache.get(0)).toBeUndefined();
    expect(cache.bytes).toBe(0);
    expect(cache.canAccept(1)).toBe(true);

    const nowFits = blobOf(50);
    expect(cache.put(1, nowFits)).toBe(true);
    expect(cache.get(1)).toBe(nowFits);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
    expect(cache.canAccept()).toBe(true);
  });

  it('replaces an existing key without double-counting its bytes', () => {
    const cache = new CompressedFrameCache<{ readonly size: number; readonly id: string }>(100);
    cache.put(0, blobOf(60));
    const updated = blobOf(70);
    expect(cache.put(0, updated)).toBe(true);
    expect(cache.get(0)).toBe(updated);
    expect(cache.bytes).toBe(70);
  });
});
