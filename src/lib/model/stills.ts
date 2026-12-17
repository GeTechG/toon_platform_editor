/**
 * A film as stills: runs of ticks on which every layer shows the same
 * drawings, folded into one frame that lasts the run. It is what a viewer of
 * the whole film wants — the player, GIF, WebP and video — and what they got
 * before the format had continuations (v7 `holds`): a pause of 99 ticks is
 * one frame to rasterize and one frame in the file, not 99.
 */

import type { Layer, LayerKeyframe, ToonDocument } from '../format/types';
import { keyIndex } from './cells';
import { evaluateLayerKeyframes, sameEvaluatedKeyframe } from './keyframes';

export interface Stills {
  /** The film with one column per still, every cell a drawing. */
  readonly film: ToonDocument;
  /** Ticks each still lasts; absent when every still is one tick. */
  readonly holds?: number[];
  /** The tick each still begins on. */
  readonly starts: number[];
}

function keyframeChangesAt(layers: readonly Layer[], t: number): boolean {
  for (const layer of layers) {
    if (layer.hidden || !layer.keyframes || layer.keyframes.length < 2) continue;
    if (!sameEvaluatedKeyframe(evaluateLayerKeyframes(layer, t), evaluateLayerKeyframes(layer, t - 1))) {
      return true;
    }
  }
  return false;
}

function sampleKeyframesForStills(layer: Layer, starts: readonly number[]): LayerKeyframe[] | undefined {
  if (!layer.keyframes || layer.keyframes.length === 0) return undefined;
  return starts.map((tick, i) => {
    const ev = evaluateLayerKeyframes(layer, tick);
    return {
      f: i,
      x: ev.x,
      y: ev.y,
      sx: ev.sx,
      sy: ev.sy,
      r: ev.r,
      px: ev.px,
      py: ev.py,
      o: ev.o,
      ease: 'hold' as const,
    };
  });
}

export function stills(doc: ToonDocument): Stills {
  const keys = doc.layers.map(keyIndex);
  const ticks = doc.layers[0].frames.length;
  const starts: number[] = [];
  for (let t = 0; t < ticks; t++) {
    if (t === 0 || keys.some((layer) => layer[t] !== layer[t - 1]) || keyframeChangesAt(doc.layers, t)) {
      starts.push(t);
    }
  }
  const holds = starts.map((start, i) => (starts[i + 1] ?? ticks) - start);
  const film: ToonDocument = {
    ...doc,
    // The drawings themselves, not copies: a still is read, never written.
    layers: doc.layers.map((layer, l) => {
      const sampled = sampleKeyframesForStills(layer, starts);
      return {
        ...layer,
        ...(sampled ? { keyframes: sampled } : {}),
        frames: starts.map((t) => layer.frames[keys[l][t]]),
      };
    }),
  };
  return { film, starts, ...(holds.some((hold) => hold > 1) ? { holds } : {}) };
}

/**
 * The tick the still of `tick` begins on: back over the ticks on which every
 * layer continues. A playback that keeps its frames by tick keeps one picture
 * for a pause under this key, not one per tick of it.
 */
export function stillStart(doc: ToonDocument, tick: number): number {
  let t = tick;
  while (t > 0 && doc.layers.every((layer) => layer.frames[t] === null) && !keyframeChangesAt(doc.layers, t)) t--;
  return t;
}

/** First tick of the next exposure, wrapping at the end of the film. */
export function nextStill(doc: ToonDocument, tick: number): number {
  const length = doc.layers[0].frames.length;
  let next = tick + 1;
  while (next < length && doc.layers.every((layer) => layer.frames[next] === null) && !keyframeChangesAt(doc.layers, next)) next++;
  return next < length ? next : 0;
}
