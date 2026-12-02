/**
 * Stroke-level revision and asset pinning for raster dab brushes.
 *
 * Captured once on `pointerDown` so a concurrent brush pack update, pack
 * removal, or JS plugin removal can never alter an in-flight stroke, corrupt
 * queued raster commits, or garbage-collect binary tip assets still in use.
 */

import type { DabRasterBrushEntry } from './registry';
import { referencedAssetHashes, type RasterBrushPresetBodyV1 } from './schema';
import { brushAssetLockName } from './store';

export interface PinnedRasterStroke {
  readonly presetId: string;
  readonly revision: string;
  readonly presetBody: RasterBrushPresetBodyV1;
  readonly assetHashes: readonly string[];
}

export function createPinnedRasterStroke(
  entry: Pick<DabRasterBrushEntry, 'id' | 'revision'>,
  presetBody: RasterBrushPresetBodyV1,
): PinnedRasterStroke {
  const snapshot = structuredClone(presetBody);
  return {
    presetId: entry.id,
    revision: entry.revision,
    presetBody: snapshot,
    assetHashes: referencedAssetHashes(snapshot),
  };
}

/**
 * Tracks active live strokes and queued raster commits holding references to
 * brush tip assets (including cross-tab per-asset shared `navigator.locks`),
 * and runs deferred GC callbacks once all pins release.
 */
export class RasterBrushPinTracker {
  readonly #pins = new Set<PinnedRasterStroke>();
  readonly #deferredGc = new Set<() => void>();
  readonly #assetLockRefs = new Map<string, { count: number; release: () => void; settled: Promise<void> | null }>();

  get count(): number {
    return this.#pins.size;
  }

  hasActivePins(): boolean {
    return this.#pins.size > 0;
  }

  #retainAssetLock(hash: string): void {
    const existing = this.#assetLockRefs.get(hash);
    if (existing) {
      existing.count += 1;
      return;
    }
    let releaseLock = () => {};
    let settled: Promise<void> | null = null;
    const locksApi = globalThis.navigator?.locks;
    if (locksApi) {
      let resolved = false;
      const done = new Promise<void>((resolve) => {
        releaseLock = () => {
          if (resolved) return;
          resolved = true;
          resolve();
        };
      });
      settled = locksApi.request(brushAssetLockName(hash), { mode: 'shared' }, () => done).then(
        () => {},
        () => {},
      );
    }
    this.#assetLockRefs.set(hash, { count: 1, release: releaseLock, settled });
  }

  #releaseAssetLock(hash: string): Promise<void> | null {
    const existing = this.#assetLockRefs.get(hash);
    if (!existing) return null;
    existing.count -= 1;
    if (existing.count <= 0) {
      this.#assetLockRefs.delete(hash);
      existing.release();
      return existing.settled;
    }
    return null;
  }

  pin(stroke: PinnedRasterStroke): () => void {
    const uniqueHashes = [...new Set(stroke.assetHashes)];
    const token: PinnedRasterStroke = {
      presetId: stroke.presetId,
      revision: stroke.revision,
      presetBody: stroke.presetBody,
      assetHashes: uniqueHashes,
    };
    this.#pins.add(token);
    for (const hash of uniqueHashes) {
      this.#retainAssetLock(hash);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#pins.delete(token);
      const releasing: Promise<void>[] = [];
      for (const hash of uniqueHashes) {
        const done = this.#releaseAssetLock(hash);
        if (done) releasing.push(done);
      }
      if (this.#pins.size === 0 && this.#deferredGc.size > 0) {
        const callbacks = [...this.#deferredGc];
        this.#deferredGc.clear();
        const runAll = () => {
          for (const run of callbacks) {
            run();
          }
        };
        if (releasing.length > 0) {
          void Promise.all(releasing).then(runAll);
        } else {
          runAll();
        }
      }
    };
  }

  pinnedAssetHashes(): Set<string> {
    const hashes = new Set<string>();
    for (const stroke of this.#pins) {
      for (const hash of stroke.assetHashes) {
        hashes.add(hash);
      }
    }
    return hashes;
  }

  scheduleDeferredGc(run: () => void): void {
    if (this.#pins.size === 0) {
      run();
      return;
    }
    this.#deferredGc.add(run);
  }
}
