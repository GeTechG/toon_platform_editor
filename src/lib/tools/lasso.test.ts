import { describe, expect, it, test } from 'bun:test';

import { applyMatrix } from '../model/geom';
import { addStroke, createDocument } from '../model/operations';
import { bakeTransform } from './bake-transform';
import {
  EMPTY_TRANSFORM,
  hitMode,
  keepsShape,
  lassoCut,
  movedBy,
  moveOriginBy,
  nudged,
  rotatedTo,
  sameSession,
  scaleFromField,
  scaledBy,
  selectionBounds,
  sessionMatrix,
  sessionWidthScale,
  withRotation,
} from './lasso';

const strokes = [
  { points: [10, 10, 20, 20], tool_id: 0 },
  { points: [200, 200, 210, 210], tool_id: 0 },
  { points: [20, 20, 300, 300], tool_id: 0 },
];


describe('selectionBounds', () => {
  test('covers every point of the chosen strokes', () => {
    expect(selectionBounds(strokes, [0, 2])).toEqual({ x: 10, y: 10, width: 290, height: 290 });
  });

  test('an empty selection has no box', () => {
    expect(selectionBounds(strokes, [])).toBeNull();
  });

  test('a single point still yields a box, so the handles have somewhere to sit', () => {
    expect(selectionBounds([{ points: [7, 9] }], [0]))
      .toEqual({ x: 7, y: 9, width: 0, height: 0 });
  });
});

describe('sessionMatrix', () => {
  const box = { x: 0, y: 0, width: 100, height: 100 };

  test('a fresh session moves nothing', () => {
    expect(applyMatrix(sessionMatrix(EMPTY_TRANSFORM, box), 30, 40)).toEqual([30, 40]);
  });

  test('accumulated offsets shift the selection', () => {
    const m = sessionMatrix({ ...EMPTY_TRANSFORM, dx: 5, dy: -5 }, box);
    expect(applyMatrix(m, 30, 40)).toEqual([35, 35]);
  });

  test('rotation turns about the centre of the selection box, not the canvas', () => {
    const m = sessionMatrix({ ...EMPTY_TRANSFORM, rotate: 90 }, box);
    const [x, y] = applyMatrix(m, 100, 50);
    expect(x).toBeCloseTo(50, 6);
    expect(y).toBeCloseTo(100, 6);
  });

  test('scale doubles the distance from the centre of the box', () => {
    const m = sessionMatrix({ ...EMPTY_TRANSFORM, scaleX: 2, scaleY: 2 }, box);
    expect(applyMatrix(m, 100, 100)).toEqual([150, 150]);
  });

  test('a mirror is a negative scale about the same centre', () => {
    const m = sessionMatrix({ ...EMPTY_TRANSFORM, scaleX: -1 }, box);
    expect(applyMatrix(m, 80, 10)).toEqual([20, 10]);
  });
});

describe('sessionWidthScale', () => {
  test('is the smaller axis scale, so a uniform 200% doubles the width', () => {
    expect(sessionWidthScale({ ...EMPTY_TRANSFORM, scaleX: 2, scaleY: 2 })).toBe(2);
  });

  test('ignores the sign, because a mirror is not a thinner line', () => {
    expect(sessionWidthScale({ ...EMPTY_TRANSFORM, scaleX: -2, scaleY: -2 })).toBe(2);
  });

  test('takes the lesser of a non-uniform scale (reference min, not mean)', () => {
    expect(sessionWidthScale({ ...EMPTY_TRANSFORM, scaleX: 3, scaleY: 1 })).toBe(1);
  });
});

describe('nudged', () => {
  test('an arrow moves by one pixel (eight document units), with shift by ten', () => {
    expect(nudged(EMPTY_TRANSFORM, 'move', 1, false).dx).toBe(8);
    expect(nudged(EMPTY_TRANSFORM, 'move', 1, true).dx).toBe(80);
    expect(nudged(EMPTY_TRANSFORM, 'move', -1, false, 'y').dy).toBe(-8);
  });

  test('Q and W turn the selection, with shift turning further', () => {
    expect(nudged(EMPTY_TRANSFORM, 'rotate', -1, false).rotate).toBe(-1);
    expect(nudged(EMPTY_TRANSFORM, 'rotate', 1, true).rotate).toBe(15);
  });

  test('plus steps the larger axis by one percent and the other in proportion', () => {
    const grown = nudged({ ...EMPTY_TRANSFORM, scaleX: 2, scaleY: 1 }, 'scale', 1, false);
    expect(grown.scaleX).toBeCloseTo(2.01, 6);
    expect(grown.scaleY).toBeCloseTo(1.005, 6);
  });

  test('shift steps by five percent', () => {
    const grown = nudged({ ...EMPTY_TRANSFORM, scaleX: 2, scaleY: 1 }, 'scale', 1, true);
    expect(grown.scaleX).toBeCloseTo(2.05, 6);
    expect(grown.scaleY).toBeCloseTo(1.025, 6);
  });

  test('shrinking cannot flip the selection inside out', () => {
    let session = EMPTY_TRANSFORM;
    for (let i = 0; i < 100; i++) {
      session = nudged(session, 'scale', -1, false);
    }
    expect(session.scaleX).toBeGreaterThan(0);
  });

  test('a nudge leaves the other fields alone', () => {
    const session = nudged({ ...EMPTY_TRANSFORM, rotate: 30 }, 'move', 1, false);
    expect(session.rotate).toBe(30);
    expect(session.scaleX).toBe(1);
  });
});

/** The reference's own example frame: 100x50 at the origin, centre (50, 25). */
const box = { x: 0, y: 0, width: 100, height: 50 };

describe('hitMode', () => {
  test('the body moves, the edges and corners scale', () => {
    expect(hitMode(30, 25, box, EMPTY_TRANSFORM, 1)).toBe('move');
    expect(hitMode(100, 25, box, EMPTY_TRANSFORM, 1)).toBe('scale-r');
    expect(hitMode(0, 25, box, EMPTY_TRANSFORM, 1)).toBe('scale-l');
    expect(hitMode(50, 0, box, EMPTY_TRANSFORM, 1)).toBe('scale-u');
    expect(hitMode(50, 50, box, EMPTY_TRANSFORM, 1)).toBe('scale-d');
    expect(hitMode(100, 50, box, EMPTY_TRANSFORM, 1)).toBe('scale-dr');
    expect(hitMode(0, 0, box, EMPTY_TRANSFORM, 1)).toBe('scale-ul');
  });

  test('the centre marker moves the origin, with room to move a single dot too', () => {
    expect(hitMode(50, 25, box, EMPTY_TRANSFORM, 1)).toBe('origin');
    const dot = { x: 50, y: 25, width: 0, height: 0 };
    expect(hitMode(50, 25, dot, EMPTY_TRANSFORM, 1)).toBe('move');
    expect(hitMode(57, 25, dot, EMPTY_TRANSFORM, 1)).toBe('origin');
  });

  test('a small box can be moved even when its only body target overlaps the origin', () => {
    const small = { x: 0, y: 0, width: 24, height: 24 };
    expect(hitMode(12, 12, small, EMPTY_TRANSFORM, 1)).toBe('move');
    expect(hitMode(19, 12, small, EMPTY_TRANSFORM, 1)).toBe('origin');
  });

  test('just outside a corner turns instead of scaling', () => {
    expect(hitMode(120, 60, box, EMPTY_TRANSFORM, 1)).toBe('rotate');
  });

  test('far from every corner is not the transform at all', () => {
    expect(hitMode(200, 25, box, EMPTY_TRANSFORM, 1)).toBe('none');
  });

  test('zoom shrinks the thresholds, so a zoomed-in handle is not a fat target', () => {
    // 10 document units off the right edge is a handle at zoom 1, the body at zoom 4.
    expect(hitMode(90, 25, box, EMPTY_TRANSFORM, 1)).toBe('scale-r');
    expect(hitMode(90, 25, box, EMPTY_TRANSFORM, 4)).toBe('move');
  });

  test('a turned frame is hit in its own coordinates', () => {
    // At 90 deg the frame's "top" handle sits to the right of the centre.
    const turned = { ...EMPTY_TRANSFORM, rotate: 90 };
    expect(hitMode(75, 25, box, turned, 1)).toBe('scale-u');
    expect(hitMode(50, -25, box, turned, 1)).toBe('scale-l');
  });

  test('the scaled frame carries its handles with it', () => {
    // Doubled on X, the right handle sits at 150, and the old edge is body.
    const grown = { ...EMPTY_TRANSFORM, scaleX: 2 };
    expect(hitMode(150, 25, box, grown, 1)).toBe('scale-r');
    expect(hitMode(100, 25, box, grown, 1)).toBe('move');
  });
});

describe('movedBy', () => {
  test('the body follows the pointer from where the drag started', () => {
    const moved = movedBy(EMPTY_TRANSFORM, { x: 10, y: 10 }, { x: 30, y: 5 }, false, null);
    expect(moved.session.dx).toBe(20);
    expect(moved.session.dy).toBe(-5);
    expect(moved.axis).toBeNull();
  });

  test('shift locks the axis the first dominant move picked and keeps it', () => {
    const first = movedBy(EMPTY_TRANSFORM, { x: 0, y: 0 }, { x: 20, y: 0 }, true, null);
    expect(first.axis).toBe('x');
    const second = movedBy(EMPTY_TRANSFORM, { x: 0, y: 0 }, { x: 20, y: 5 }, true, first.axis);
    expect(second.session.dx).toBe(20);
    expect(second.session.dy).toBe(0);
  });

  test('letting shift go frees the axis again', () => {
    const free = movedBy(EMPTY_TRANSFORM, { x: 0, y: 0 }, { x: 20, y: 5 }, false, 'x');
    expect(free.session.dy).toBe(5);
    expect(free.axis).toBeNull();
  });

  test('a drag adds to the offset the session already had', () => {
    const moved = movedBy({ ...EMPTY_TRANSFORM, dx: 7 }, { x: 0, y: 0 }, { x: 3, y: 0 }, false, null);
    expect(moved.session.dx).toBe(10);
  });
});

describe('rotatedTo', () => {
  /** A point `deg` around the centre of `box` at radius 100. */
  function around(deg: number): { x: number; y: number } {
    const a = (deg * Math.PI) / 180;
    return { x: 50 + 100 * Math.cos(a), y: 25 + 100 * Math.sin(a) };
  }

  test('the selection turns by the angle the pointer swept', () => {
    expect(rotatedTo(EMPTY_TRANSFORM, box, around(0), around(37), false).rotate).toBeCloseTo(37, 6);
  });

  test('ctrl snaps the angle down to a multiple of fifteen degrees', () => {
    expect(rotatedTo(EMPTY_TRANSFORM, box, around(0), around(37), true).rotate).toBe(30);
  });

  test('the sweep adds to the angle the session already had', () => {
    const turned = rotatedTo({ ...EMPTY_TRANSFORM, rotate: 10 }, box, around(0), around(20), false);
    expect(turned.rotate).toBeCloseTo(30, 6);
  });

  test('a turn around the moved origin holds it still while the selection orbits it', () => {
    const shifted = { ...EMPTY_TRANSFORM, dx: 100, originX: -50, originY: -25 };
    const turned = rotatedTo(shifted, box, { x: 200, y: 0 }, { x: 100, y: 100 }, false);
    const matrix = sessionMatrix(turned, box);
    expect(applyMatrix(matrix, 0, 0)[0]).toBeCloseTo(100, 6);
    expect(applyMatrix(matrix, 0, 0)[1]).toBeCloseTo(0, 6);
    expect(applyMatrix(matrix, 100, 0)[0]).toBeCloseTo(100, 6);
    expect(applyMatrix(matrix, 100, 0)[1]).toBeCloseTo(100, 6);
  });

  test('moving the origin after a turn leaves the artwork still and moves the rotation handle', () => {
    const base = { ...EMPTY_TRANSFORM, dx: 100, rotate: 90, scaleX: -2 };
    const moved = moveOriginBy(base, { x: 152, y: 25 }, { x: 202, y: 0 });
    expect(sessionMatrix(moved, box)).toEqual(sessionMatrix(base, box));
    expect(hitMode(200, 0, box, moved, 1)).toBe('origin');
    const turned = rotatedTo(moved, box, { x: 300, y: 0 }, { x: 200, y: 100 }, false);
    const [x, y] = applyMatrix(sessionMatrix(turned, box), 50, 25);
    expect(x).toBeCloseTo(175, 6);
    expect(y).toBeCloseTo(-50, 6);
  });
});

describe('scaledBy', () => {
  test('a side handle stretches one axis and leaves the other', () => {
    const s = scaledBy(EMPTY_TRANSFORM, box, 'scale-r', { x: 100, y: 25 }, { x: 150, y: 25 }, false);
    expect(s.scaleX).toBeCloseTo(2, 6);
    expect(s.scaleY).toBe(1);
  });

  test('the left handle grows the selection when it is dragged outwards', () => {
    const s = scaledBy(EMPTY_TRANSFORM, box, 'scale-l', { x: 0, y: 25 }, { x: -50, y: 25 }, false);
    expect(s.scaleX).toBeCloseTo(2, 6);
  });

  test('a corner takes both axes', () => {
    const s = scaledBy(EMPTY_TRANSFORM, box, 'scale-dr', { x: 100, y: 50 }, { x: 125, y: 62.5 }, false);
    expect(s.scaleX).toBeCloseTo(1.5, 6);
    expect(s.scaleY).toBeCloseTo(1.5, 6);
  });

  test('shift on a corner keeps the ratio the session started with', () => {
    const s = scaledBy(EMPTY_TRANSFORM, box, 'scale-dr', { x: 100, y: 50 }, { x: 125, y: 50 }, true);
    expect(s.scaleX).toBeCloseTo(1.5, 6);
    expect(s.scaleY).toBeCloseTo(1.5, 6);
  });

  test('a turned frame scales along its own axes', () => {
    const turned = { ...EMPTY_TRANSFORM, rotate: 90 };
    // The right handle of a frame turned 90 deg points down the screen.
    const s = scaledBy(turned, box, 'scale-r', { x: 50, y: 75 }, { x: 50, y: 125 }, false);
    expect(s.scaleX).toBeCloseTo(2, 6);
    expect(s.scaleY).toBe(1);
  });
});

describe('scaleFromField', () => {
  test('reads a typed percent as a scale factor', () => {
    expect(scaleFromField(150)).toBe(1.5);
    expect(scaleFromField(-100)).toBe(-1);
  });

  test('never lets a typed 0 flatten the selection past the nudge floor', () => {
    expect(scaleFromField(0)).toBe(0.01);
    expect(scaleFromField(0.2)).toBe(0.01);
    expect(scaleFromField(-0.2)).toBe(-0.01);
  });

  test('passes an unfinished field through as NaN, which writes nothing', () => {
    expect(scaleFromField(Number.NaN)).toBeNaN();
  });
});

describe('lassoCut', () => {
  // A square loop over the middle of the sheet: x and y from 40 to 60.
  const loop = [40, -10, 60, -10, 60, 10, 40, 10];

  test('a line the loop crosses is cut at the loop, and only the piece inside is picked', () => {
    const cut = lassoCut([{ points: [0, 0, 100, 0], tool_id: 0 }], loop);
    expect(cut).not.toBeNull();
    const picked = cut!.indices.map((i) => cut!.strokes[i].points);
    const left = cut!.strokes.filter((_, i) => !cut!.indices.includes(i)).map((s) => s.points);
    expect(picked).toEqual([[40, 0, 60, 0]]);
    expect(left).toEqual([[0, 0, 40, 0], [60, 0, 100, 0]]);
  });

  test('a loop over empty paper selects nothing', () => {
    expect(lassoCut([{ points: [0, 50, 100, 50], tool_id: 0 }], loop)).toBeNull();
    expect(lassoCut([{ points: [45, 0, 55, 0], tool_id: 0 }], [40, -10, 60, -10])).toBeNull();
  });

  test('adding and subtracting contours changes which pieces of the original line are picked', () => {
    const cut = lassoCut([{ points: [0, 0, 100, 0], tool_id: 0 }], loop, undefined, undefined, [
      { operation: 'add', loop: [55, -10, 90, -10, 90, 10, 55, 10] },
      { operation: 'subtract', loop: [50, -10, 75, -10, 75, 10, 50, 10] },
      { operation: 'add', loop: [57, -10, 68, -10, 68, 10, 57, 10] },
    ]);
    expect(cut?.indices.map((i) => cut.strokes[i].points))
      .toEqual([[40, 0, 50, 0], [57, 0, 68, 0], [75, 0, 90, 0]]);
  });

  test('a stroke wholly inside is picked whole, and the drawing order is kept — an eraser travels in its place', () => {
    const cut = lassoCut([
      { points: [0, 50, 100, 50], tool_id: 0 },
      { points: [45, 0, 55, 0], tool_id: 0, pressure: [10, 20] },
      { points: [50, -5, 50, 5], tool_id: 1 },
      { points: [0, 80, 100, 80], tool_id: 0 },
    ], loop);
    expect(cut!.strokes.map((s) => s.tool_id)).toEqual([0, 0, 1, 0]);
    expect(cut!.indices).toEqual([1, 2]);
    expect(cut!.strokes[1]).toEqual({ points: [45, 0, 55, 0], tool_id: 0, pressure: [10, 20] });
  });
});

describe('a lasso selection applied', () => {
  test('the cut lands with the move: the piece inside goes, the rest of its line stays', () => {
    const doc = createDocument();
    addStroke(doc, 0, 0, { points: [0, 0, 100, 0], width: 8, color: '#000000' });
    const cut = lassoCut(doc.layers[0].frames[0]!.strokes, [40, -10, 60, -10, 60, 10, 40, 10], doc.tools)!;
    const before = JSON.stringify(doc);
    const baked = bakeTransform(doc, 0, {
      layers: [0],
      box: { x: 40, y: 0, width: 20, height: 0 },
      session: { ...EMPTY_TRANSFORM, dy: 30 },
      widthWithScale: false,
      picked: [cut],
    });
    expect(baked.layers[0].frames[0]!.strokes.map((s) => s.points))
      .toEqual([[0, 0, 40, 0], [60, 0, 100, 0], [40, 30, 60, 30]]);
    expect(JSON.stringify(doc)).toBe(before);
  });

  test('a selection that was not moved cuts nothing', () => {
    const doc = createDocument();
    addStroke(doc, 0, 0, { points: [0, 0, 100, 0], width: 8, color: '#000000' });
    const cut = lassoCut(doc.layers[0].frames[0]!.strokes, [40, -10, 60, -10, 60, 10, 40, 10], doc.tools)!;
    const open = { layers: [0], box: { x: 40, y: 0, width: 20, height: 0 }, session: { ...EMPTY_TRANSFORM }, widthWithScale: false, picked: [cut] };
    expect(bakeTransform(doc, 0, open)).toBe(doc);
  });

  test('moving the origin changes the session but leaves a selection cut unapplied', () => {
    const doc = createDocument();
    addStroke(doc, 0, 0, { points: [0, 0, 100, 0], width: 8, color: '#000000' });
    const cut = lassoCut(doc.layers[0].frames[0]!.strokes, [40, -10, 60, -10, 60, 10, 40, 10], doc.tools)!;
    const session = moveOriginBy(EMPTY_TRANSFORM, { x: 50, y: 0 }, { x: 40, y: 0 });
    expect(sameSession(session, EMPTY_TRANSFORM)).toBe(false);
    expect(bakeTransform(doc, 0, {
      layers: [0], box: { x: 40, y: 0, width: 20, height: 0 }, session, widthWithScale: false, picked: [cut],
    })).toBe(doc);
  });

  test('returning to the original angle around an off-centre origin does not split strokes', () => {
    const doc = createDocument();
    addStroke(doc, 0, 0, { points: [0, 0, 400, 0], width: 8, color: '#000000' });
    const cut = lassoCut(doc.layers[0].frames[0]!.strokes, [40, -10, 360, -10, 360, 10, 40, 10], doc.tools)!;
    let session = moveOriginBy(EMPTY_TRANSFORM, { x: 200, y: 0 }, { x: 280, y: 0 });
    for (const angle of [90, 180, 0]) session = withRotation(session, angle);
    expect(bakeTransform(doc, 0, {
      layers: [0], box: { x: 40, y: 0, width: 320, height: 0 }, session, widthWithScale: false, picked: [cut],
    })).toBe(doc);
  });
});

describe('a session that only moves the selection', () => {
  it('is a shift, a turn or a mirror — the drawn lines keep their shape', () => {
    expect(keepsShape({ dx: 40, dy: -8, rotate: 30, scaleX: 1, scaleY: 1 })).toBe(true);
    expect(keepsShape({ dx: 0, dy: 0, rotate: 0, scaleX: -1, scaleY: 1 })).toBe(true);
    expect(keepsShape({ dx: 0, dy: 0, rotate: 180, scaleX: -1, scaleY: -1 })).toBe(true);
  });

  it('is not a scale: the width would stretch with the points', () => {
    expect(keepsShape({ dx: 0, dy: 0, rotate: 0, scaleX: 1.5, scaleY: 1 })).toBe(false);
    expect(keepsShape({ dx: 0, dy: 0, rotate: 0, scaleX: 0.5, scaleY: 0.5 })).toBe(false);
  });
});
