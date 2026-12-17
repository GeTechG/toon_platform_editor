import { MAX_DOCUMENT_WEIGHT, MAX_STROKES_PER_FRAME } from '../format/constants';
import type { Cell, Frame, Layer, ToonDocument } from '../format/types';
import { isEraserTool, sameFlatPaint } from '../render/dispatch';
import { evaluateLayerKeyframes, sameEvaluatedKeyframe } from './keyframes';
import { strokesWeight } from './operations';

type FramePair = readonly [lower: Frame, upper: Frame];

type LayerMergePlan =
  | { kind: 'vector'; frames: Cell[] }
  | { kind: 'raster'; frames: (FramePair | null)[] };

/** Plan a merge of two visible, normal-blend layers at each change of drawing. */
export function planLayerMerge(doc: ToonDocument, upperIndex: number): LayerMergePlan {
  const lower = doc.layers[upperIndex - 1];
  const upper = doc.layers[upperIndex];
  let lowerFrame = lower.frames[0]!;
  let upperFrame = upper.frames[0]!;
  const hasKeyframes = Boolean(lower.keyframes?.length || upper.keyframes?.length);
  let needsRaster = Boolean(
    lower.kind || upper.kind || lower.opacity !== undefined || upper.opacity !== undefined || hasKeyframes,
  );
  const heldWeights = new WeakMap<Frame, number>();
  let addedWeight = 0;
  let prevLowerEv = hasKeyframes ? evaluateLayerKeyframes(lower, 0) : undefined;
  let prevUpperEv = hasKeyframes ? evaluateLayerKeyframes(upper, 0) : undefined;
  const pairs = lower.frames.map((cell, frame): FramePair | null => {
    const upperCell = upper.frames[frame];
    let keyframeChanged = false;
    if (hasKeyframes && frame > 0) {
      const lowerEv = evaluateLayerKeyframes(lower, frame);
      const upperEv = evaluateLayerKeyframes(upper, frame);
      keyframeChanged = !sameEvaluatedKeyframe(lowerEv, prevLowerEv!) || !sameEvaluatedKeyframe(upperEv, prevUpperEv!);
      prevLowerEv = lowerEv;
      prevUpperEv = upperEv;
    }
    if (cell === null && upperCell === null && !keyframeChanged) return null;
    lowerFrame = cell ?? lowerFrame;
    upperFrame = upperCell ?? upperFrame;
    if (!needsRaster) {
      // When one layer advances, the other layer's held strokes become part
      // of another drawing. Bound that expansion before building the arrays.
      // A film that already exceeds the publishing budget can still be edited.
      const held = cell === null ? lowerFrame : upperCell === null ? upperFrame : undefined;
      if (held) {
        const weight = heldWeights.get(held) ?? strokesWeight(held.strokes);
        heldWeights.set(held, weight);
        addedWeight += weight;
      }
      needsRaster = addedWeight > MAX_DOCUMENT_WEIGHT || !canJoinStrokes(lowerFrame, upperFrame, doc.tools);
    }
    return [lowerFrame, upperFrame];
  });
  if (needsRaster) return { kind: 'raster', frames: pairs };
  return {
    kind: 'vector',
    frames: pairs.map((pair) => pair && { strokes: [...pair[0].strokes, ...pair[1].strokes] }),
  };
}

function canJoinStrokes(lower: Frame, upper: Frame, tools: ToonDocument['tools']): boolean {
  if (lower.strokes.length + upper.strokes.length > MAX_STROKES_PER_FRAME) return false;
  const bottomStroke = lower.strokes.at(-1);
  const topStroke = upper.strokes[0];
  if (!bottomStroke || !topStroke) return true;
  // An eraser must stay within its own layer. A translucent coat must also
  // stay separate when the same paint touches both sides of the layer boundary.
  return !sameFlatPaint(tools[bottomStroke.tool_id], tools[topStroke.tool_id])
    && !upper.strokes.some((stroke) => isEraserTool(tools[stroke.tool_id]));
}

/** Install the prepared cells together, retaining the lower layer's name. */
export function mergeLayerDown(doc: ToonDocument, upperIndex: number, frames: Cell[], kind?: Layer['kind']): void {
  const { name } = doc.layers[upperIndex - 1];
  doc.layers.splice(upperIndex - 1, 2, {
    hidden: false,
    frames,
    ...(kind && { kind }),
    ...(name !== undefined && { name }),
  });
}
