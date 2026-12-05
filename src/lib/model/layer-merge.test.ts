import { expect, it } from 'bun:test';
import type { Stroke } from '../format/types';
import { validateDocument } from '../format/validate';
import { mergeLayerDown, planLayerMerge } from './layer-merge';
import { createDocument } from './operations';

it('merges both exposure tracks into the lower layer in paint order', () => {
  const doc = createDocument();
  doc.tools = [{ kind: 'pencil', geometry: 'line', width: 8, color: '#000000' }];
  const mark = (x: number): Stroke => ({ tool_id: 0, points: [x, 0] });
  const background = { strokes: [mark(0)] };
  doc.layers = [
    { hidden: false, name: 'Lower', frames: [{ strokes: [mark(1)] }, null, null, { strokes: [] }, null] },
    { hidden: false, name: 'Upper', frames: [{ strokes: [] }, { strokes: [mark(2)] }, null, null, { strokes: [] }] },
    { hidden: false, frames: [background, null, null, null, null] },
  ];

  const plan = planLayerMerge(doc, 1);
  if (plan.kind !== 'vector') throw new Error('Expected editable strokes');
  mergeLayerDown(doc, 1, plan.frames);

  expect(doc.layers).toEqual([
    {
      hidden: false,
      name: 'Lower',
      frames: [{ strokes: [mark(1)] }, { strokes: [mark(1), mark(2)] }, null, { strokes: [mark(2)] }, { strokes: [] }],
    },
    { hidden: false, frames: [background, null, null, null, null] },
  ]);
  expect(validateDocument(doc).ok).toBe(true);
});

it('keeps upper erasers and matching translucent coats isolated for compositing', () => {
  const doc = createDocument();
  doc.tools = [
    { kind: 'pencil', geometry: 'line', width: 8, color: '#000000', opacity: 50, buildup: false },
    { kind: 'eraser', geometry: 'line', width: 8 },
  ];
  const lower = { strokes: [{ tool_id: 0, points: [0, 0] }] };
  const coat = { strokes: [{ tool_id: 0, points: [1, 0] }] };
  const erased = { strokes: [{ tool_id: 1, points: [1, 0] }] };
  for (const upper of [coat, erased]) {
    doc.layers = [
      { hidden: false, frames: [lower, null] },
      { hidden: false, frames: [upper, null] },
    ];
    expect(planLayerMerge(doc, 1)).toEqual({ kind: 'raster', frames: [[lower, upper], null] });
  }
});

it('bakes drawings when held vector content would expand beyond the document budget', () => {
  const doc = createDocument();
  doc.tools = [{ kind: 'pencil', geometry: 'line', width: 8, color: '#000000' }];
  const held = { strokes: Array.from({ length: 3 }, () => ({ tool_id: 0, points: Array<number>(8192).fill(0) })) };
  const upper = Array.from({ length: 512 }, (_, frame) => ({ strokes: [{ tool_id: 0, points: [frame, 0] }] }));
  doc.layers = [
    { hidden: false, frames: [held, ...Array<null>(upper.length - 1).fill(null)] },
    { hidden: false, frames: upper },
  ];

  const plan = planLayerMerge(doc, 1);
  expect(plan.kind).toBe('raster');
  expect(plan.frames.at(-1)).toEqual([held, upper[upper.length - 1]]);
});
