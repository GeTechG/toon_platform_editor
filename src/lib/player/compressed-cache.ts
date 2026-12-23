/**
 * Bounded secondary cache of lossless compressed frames (PNG Blobs) for vector
 * loops whose unique frame count exceeds the raw `ImageData` playback window.
 *
 * Uses a fill-until-budget policy instead of LRU: on cyclic access over N > K
 * frames, LRU evicts every frame right before its next visit (0% hit rate),
 * whereas retaining frames that fit preserves a stable K/N hit rate without
 * thrashing. Individual indexes whose Blob exceeded remaining headroom are
 * remembered so they are not re-encoded every lap while smaller frames can
 * still claim the remaining budget.
 */

const MB = 1024 * 1024;

export function compressedFrameBudget(
  deviceMemory: number | undefined,
  coarsePointer?: boolean,
): number {
  if (deviceMemory !== undefined) {
    if (deviceMemory >= 8) return 128 * MB;
    if (deviceMemory >= 4) return 64 * MB;
    return 32 * MB;
  }
  if (coarsePointer === false) return 64 * MB;
  return 32 * MB;
}

export class CompressedFrameCache<B extends { readonly size: number } = Blob> {
  readonly #entries = new Map<number, B>();
  readonly #rejected = new Set<number>();
  #bytes = 0;

  constructor(readonly budget: number) {}

  get bytes(): number {
    return this.#bytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(index: number): B | undefined {
    return this.#entries.get(index);
  }

  has(index: number): boolean {
    return this.#entries.has(index);
  }

  canAccept(index?: number): boolean {
    if (this.budget <= 0 || this.#bytes >= this.budget) return false;
    if (index === undefined) return true;
    return !this.#entries.has(index) && !this.#rejected.has(index);
  }

  put(index: number, blob: B): boolean {
    const size = blob.size;
    if (!Number.isFinite(size) || size <= 0 || this.budget <= 0) return false;
    const existing = this.#entries.get(index);
    const nextBytes = this.#bytes - (existing?.size ?? 0) + size;
    if (nextBytes > this.budget) {
      this.#rejected.add(index);
      return false;
    }
    this.#rejected.delete(index);
    this.#entries.set(index, blob);
    this.#bytes = nextBytes;
    return true;
  }

  delete(index: number): void {
    const existing = this.#entries.get(index);
    if (!existing) return;
    this.#entries.delete(index);
    this.#bytes -= existing.size;
    // Freed headroom may allow previously oversized frames to fit.
    this.#rejected.clear();
  }

  clear(): void {
    this.#entries.clear();
    this.#rejected.clear();
    this.#bytes = 0;
  }
}
