import { describe, expect, it } from 'bun:test';
import { applyMatrix } from '../model/geom';
import { IDENTITY_KEYFRAME, layerTransformMatrix, type EvaluatedKeyframe } from '../model/keyframes';
import {
  dragLayerGizmo,
  hitLayerGizmo,
  layerGizmoBox,
  layerGizmoHandles,
  layerGizmoPivotDoc,
} from './layer-gizmo';

describe('layer gizmo geometry & drag math', () => {
  const docW = 1600;
  const docH = 800;

  it('uses content bounding box when artwork exists and sheet bounds when empty', () => {
    expect(layerGizmoBox({ strokes: [] }, docW, docH)).toEqual({ x: 0, y: 0, width: docW, height: docH });
    expect(
      layerGizmoBox({ strokes: [{ points: [200, 100, 600, 300], tool_id: 0 }] }, docW, docH),
    ).toEqual({ x: 200, y: 100, width: 400, height: 200 });
    expect(
      layerGizmoBox({ strokes: [], raster: { hash: 'a'.repeat(64), x: 10, y: 20, width: 50, height: 40 } }, docW, docH),
    ).toEqual({ x: 80, y: 160, width: 400, height: 320 });
  });

  it('hits pivot, corner handles, interior move, and outside rotate ring', () => {
    const box = { x: 400, y: 200, width: 800, height: 400 };
    const state = IDENTITY_KEYFRAME;
    const pivot = layerGizmoPivotDoc(state, docW, docH);
    expect(hitLayerGizmo(pivot[0], pivot[1], box, state, docW, docH, 0.5)).toBe('origin');
    expect(hitLayerGizmo(400, 200, box, state, docW, docH, 0.5)).toBe('scale-ul');
    expect(hitLayerGizmo(500, 250, box, state, docW, docH, 0.5)).toBe('move');
    expect(hitLayerGizmo(370, 170, box, state, docW, docH, 0.5)).toBe('rotate');
    expect(hitLayerGizmo(10, 10, box, state, docW, docH, 0.5)).toBe('none');
  });

  it('moves, rotates (with 15-deg snap), scales (with Shift aspect lock), and moves pivot without jumping artwork', () => {
    const box = { x: 400, y: 200, width: 800, height: 400 };
    const moved = dragLayerGizmo('move', IDENTITY_KEYFRAME, box, docW, docH, { x: 500, y: 300 }, { x: 660, y: 340 }, false, false);
    expect(moved.patch.x).toBe(160);
    expect(moved.patch.y).toBe(40);

    const pivot = layerGizmoPivotDoc(IDENTITY_KEYFRAME, docW, docH);
    const rotated = dragLayerGizmo(
      'rotate',
      IDENTITY_KEYFRAME,
      box,
      docW,
      docH,
      { x: pivot[0] + 100, y: pivot[1] },
      { x: pivot[0] + 80, y: pivot[1] + 60 }, // ~36.87 deg -> snaps to 30 deg = 3000
      false,
      true,
    );
    expect(rotated.patch.r).toBe(3000);

    const scaled = dragLayerGizmo(
      'scale-r',
      IDENTITY_KEYFRAME,
      box,
      docW,
      docH,
      { x: 1200, y: 400 },
      { x: 1600, y: 400 },
      false,
      false,
    );
    expect(scaled.patch.sx).toBe(20000);
    expect(scaled.patch.sy).toBe(10000);

    // Dragging pivot on a rotated layer keeps corners visually fixed on the sheet.
    const turned: EvaluatedKeyframe = { ...IDENTITY_KEYFRAME, r: 9000, sx: 15000, sy: 10000 };
    const beforeHandles = layerGizmoHandles(box, turned, docW, docH);
    const oldPivot = layerGizmoPivotDoc(turned, docW, docH);
    const pivDrag = dragLayerGizmo(
      'origin',
      turned,
      box,
      docW,
      docH,
      { x: oldPivot[0], y: oldPivot[1] },
      { x: oldPivot[0] + 120, y: oldPivot[1] - 80 },
      false,
      false,
    );
    const nextState: EvaluatedKeyframe = { ...turned, ...pivDrag.patch };
    const afterHandles = layerGizmoHandles(box, nextState, docW, docH);
    for (let i = 0; i < beforeHandles.length; i++) {
      expect(Math.abs(afterHandles[i] - beforeHandles[i])).toBeLessThanOrEqual(2);
    }
    const m = layerTransformMatrix(nextState, docW, docH)!;
    expect(Math.abs(applyMatrix(m, docW / 2 + nextState.px, docH / 2 + nextState.py)[0] - (oldPivot[0] + 120))).toBeLessThanOrEqual(2);
  });
});
