// The film rasterized off the page's thread, by a few workers at once. A frame
// is every stroke of every layer drawn in software where there is no video
// card, and a film of them on one thread was the whole wait: four workers took
// it down 3.3 times, and the page stays alive while they draw.

import type { ToonDocument } from '../format/types';
import type { CompressedFrameCache } from './compressed-cache';

/** More than four gave little: every worker holds the film and its buffers. */
const CREW_MAX = 4;

/** How many workers rasterize a film of `frames` on a device of `cores`. */
export function warmCrew(cores: number | undefined, frames: number): number {
  return Math.max(1, Math.min(CREW_MAX, (cores ?? 1) - 1, frames));
}

/** What a worker is told: render a vector frame, decode a Blob, or encode an idle frame. */
export type WarmOrder =
  | { doc: ToonDocument; frames: number[] }
  | { decode: { index: number; blob: Blob; width: number; height: number } }
  | { encode: { index: number; frame: ImageData } };

/** What a worker answers: pixels, a compressed Blob, a failure notice, or completion. */
export type WarmReport =
  | { index: number; frame: ImageData }
  | { index: number; blob: Blob }
  | { decodeFailed: number; unavailable?: boolean }
  | { encodeFailed: number }
  | { encodeUnavailable: true }
  | { done: true; ok: boolean };

/** Secondary compressed-frame options for loops longer than the raw pixel window. */
export interface WarmOptions {
  readonly compressed?: {
    readonly width: number;
    readonly height: number;
    readonly cache: CompressedFrameCache<Blob>;
    /**
     * Returns whether background encoding may begin (e.g. once playback has
     * reached its initial ready buffer), even while playback workers are still
     * filling the rest of the raw window.
     */
    readonly canEncode?: () => boolean;
    /**
     * Picks an already-rasterized frame from the raw window to compress in the
     * background once encoding is allowed.
     */
    readonly pickEncode: (eligible: (index: number) => boolean) => { index: number; frame: ImageData } | null;
  };
  /** Called when decoding a cached Blob failed so the caller can clear in-flight tracking. */
  readonly onDecodeFail?: (index: number) => void;
}

/**
 * Whether the film can be rasterized off the thread here. Safari got a 2D
 * context on an off-screen canvas in 16.4; before it the page draws the film
 * itself, as it always did.
 */
export function canWarmApart(): boolean {
  return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
}

/**
 * The film as one worker needs it: every frame in its place, the strokes of
 * `frames` on visible layers alone. Hidden layers are never rendered, and each
 * worker holding all of a heavy toon was the film over again per worker (2026-11-15).
 */
export function filmFor(doc: ToonDocument, frames: readonly number[]): ToonDocument {
  const own = new Set(frames);
  return {
    ...doc,
    layers: doc.layers.map((layer) => ({
      ...layer,
      frames: layer.frames.map((cell, index) => (!layer.hidden && own.has(index) ? cell : { strokes: [] })),
    })),
  };
}

/** The crew at work: woken when frames are wanted again, let go with the film. */
export interface Crew {
  /** Idle workers ask again what is wanted: the show moved on and the window with it. */
  kick(): void;
  stop(): void;
}

const spawnWorker = (): Worker => new Worker(new URL('./warm-worker.ts', import.meta.url), { type: 'module' });

function isDataCloneError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'DataCloneError';
}

/**
 * Starts a crew of `crew` playback workers on the film. Playback workers handle
 * only vector rasterization and compressed-frame decoding so optional PNG
 * encoding never occupies playback capacity (even with a single playback
 * worker); background PNG encoding runs on one lazily-spawned dedicated worker
 * once playback is ready (`canEncode`) or the raw window drains. `onFrame` gets every frame as it
 * comes; `onFail` is called once if a playback worker falls or runs out of
 * memory — the crew is let go and the caller draws the rest itself.
 */
export function warmApart(
  doc: ToonDocument,
  crew: number,
  pick: () => number | null,
  onFrame: (index: number, frame: ImageData) => void,
  onFail: () => void,
  spawn: () => Worker = spawnWorker,
  options?: WarmOptions,
): Crew {
  const workers: Worker[] = [];
  const idle: Worker[] = [];
  const compressed = options?.compressed;
  const failedDecodes = new Set<number>();
  const failedEncodes = new Set<number>();
  let encoderWorker: Worker | null = null;
  let encodeBusy = false;
  let encodingIndex: number | null = null;
  let rawDrained = false;
  let compressionDisabled = false;
  let encodingDisabled = false;
  let plainCopy = false;
  let over = false;

  const stopEncoder = (): void => {
    encoderWorker?.terminate();
    encoderWorker = null;
    encodeBusy = false;
    encodingIndex = null;
  };

  const stop = (): void => {
    over = true;
    for (const worker of workers) worker.terminate();
    workers.length = 0;
    idle.length = 0;
    stopEncoder();
  };

  // Told a turn later: a crew that fails while it is being started has not
  // been handed to its caller yet.
  const fail = (): void => {
    if (over) return;
    stop();
    queueMicrotask(onFail);
  };

  const encodeAllowed = (): boolean => rawDrained || (compressed?.canEncode?.() ?? false);

  const maybeEncode = (): void => {
    if (over || !encodeAllowed() || compressionDisabled || encodingDisabled || encodeBusy || !compressed || !compressed.cache.canAccept()) {
      return;
    }
    const nextEncode = compressed.pickEncode(
      (candidate) =>
        !failedDecodes.has(candidate)
        && !failedEncodes.has(candidate)
        && candidate !== encodingIndex
        && compressed.cache.canAccept(candidate),
    );
    if (!nextEncode) return;
    if (!encoderWorker) {
      try {
        const ew = spawn();
        ew.onmessage = (e: MessageEvent<WarmReport>) => {
          if (over || ew !== encoderWorker) return;
          const msg = e.data;
          if ('done' in msg) {
            encodeBusy = false;
            encodingIndex = null;
            if (!msg.ok) {
              encodingDisabled = true;
              stopEncoder();
              return;
            }
            maybeEncode();
          } else if ('encodeUnavailable' in msg) {
            encodingDisabled = true;
            stopEncoder();
          } else if ('encodeFailed' in msg) {
            failedEncodes.add(msg.encodeFailed);
          } else if ('blob' in msg) {
            if (!compressionDisabled && !failedDecodes.has(msg.index) && !failedEncodes.has(msg.index)) {
              compressed.cache.put(msg.index, msg.blob);
            }
          }
        };
        ew.onerror = () => {
          if (over || ew !== encoderWorker) return;
          encodingDisabled = true;
          stopEncoder();
        };
        encoderWorker = ew;
      } catch {
        encodingDisabled = true;
        return;
      }
    }
    encodeBusy = true;
    encodingIndex = nextEncode.index;
    try {
      encoderWorker.postMessage({ encode: nextEncode } satisfies WarmOrder);
    } catch {
      encodingDisabled = true;
      stopEncoder();
    }
  };

  const give = (worker: Worker): void => {
    if (over) return;
    const index = pick();
    if (index === null) {
      idle.push(worker);
      rawDrained = true;
      maybeEncode();
      return;
    }
    const cachedBlob = !compressionDisabled && compressed ? compressed.cache.get(index) : undefined;
    if (cachedBlob && compressed) {
      try {
        worker.postMessage({
          decode: { index, blob: cachedBlob, width: compressed.width, height: compressed.height },
        } satisfies WarmOrder);
      } catch {
        fail();
      }
      return;
    }
    const film = filmFor(doc, [index]);
    const send = (copy: boolean): void => {
      const payload = copy ? (JSON.parse(JSON.stringify(film)) as ToonDocument) : film;
      worker.postMessage({ doc: payload, frames: [index] } satisfies WarmOrder);
    };
    try {
      // Plain documents (`$state.raw`) clone directly in C++ without an extra
      // JSON stringify/parse pass. If a caller passes a reactive Svelte `$state`
      // proxy, postMessage throws DataCloneError once and we fall back to JSON.
      send(plainCopy);
    } catch (err) {
      if (!plainCopy && isDataCloneError(err)) {
        plainCopy = true;
        try {
          send(true);
          return;
        } catch {
          // Still unclonable: fall through to on-page fallback.
        }
      }
      fail();
    }
  };

  for (let n = 0; n < crew; n++) {
    const worker = spawn();
    workers.push(worker);
    worker.onmessage = (e: MessageEvent<WarmReport>) => {
      if (over) return;
      const msg = e.data;
      if ('done' in msg) {
        if (msg.ok) give(worker);
        else fail();
      } else if ('decodeFailed' in msg) {
        failedDecodes.add(msg.decodeFailed);
        compressed?.cache.delete(msg.decodeFailed);
        if (msg.unavailable) {
          compressionDisabled = true;
          encodingDisabled = true;
          stopEncoder();
          compressed?.cache.clear();
        }
        options?.onDecodeFail?.(msg.decodeFailed);
      } else if ('frame' in msg) {
        onFrame(msg.index, msg.frame);
        maybeEncode();
      }
    };
    worker.onerror = () => fail();
  }
  for (const worker of [...workers]) give(worker);
  return {
    kick() {
      for (const worker of idle.splice(0)) give(worker);
      maybeEncode();
    },
    stop,
  };
}
