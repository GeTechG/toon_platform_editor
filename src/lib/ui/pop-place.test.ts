import { describe, expect, it } from 'bun:test';
import { plateAt, plateAtPoint } from './pop-place';

const view = { w: 1440, h: 900 };

describe('where a key’s window opens', () => {
  it('under its key, right edges flush — over it where the key is nearer the bottom', () => {
    expect(plateAt({ left: 1380, right: 1424, top: 64, bottom: 108 }, { w: 336, h: 600 }, view)).toEqual({ x: 1088, top: 114, max: 778 });
    expect(plateAt({ left: 400, right: 444, top: 800, bottom: 844 }, { w: 225, h: 400 }, view)).toEqual({ x: 219, bottom: 106, max: 786 });
  });

  it('beside a standing column, not over the keys of it: level with its key, kept inside the window', () => {
    // toonop on a desk: the brush's window stood over the tools it was opened from.
    const column = { left: 10, right: 73 };
    expect(plateAt({ left: 19, right: 63, top: 194, bottom: 238 }, { w: 225, h: 440 }, view, column)).toEqual({ x: 79, top: 194, max: 692 });
    // A key low in the column: the window is lifted to stay whole.
    expect(plateAt({ left: 19, right: 63, top: 640, bottom: 684 }, { w: 225, h: 440 }, view, column)).toEqual({ x: 79, top: 452, max: 434 });
    // A column at the far edge: the window opens towards the sheet.
    expect(plateAt({ left: 1377, right: 1421, top: 194, bottom: 238 }, { w: 225, h: 440 }, view, { left: 1367, right: 1430 }).x).toBe(1136);
  });

  it('opens beside the cursor when triggered by pointer, flips near right edge, clamps vertically, and centers without a pointer', () => {
    expect(plateAtPoint({ x: 400, y: 300 }, { w: 300, h: 400 }, view)).toEqual({ x: 406, top: 300, max: 592 });
    expect(plateAtPoint({ x: 1300, y: 700 }, { w: 300, h: 400 }, view)).toEqual({ x: 994, top: 492, max: 400 });
    expect(plateAtPoint({ x: 20, y: 2 }, { w: 300, h: 400 }, view)).toEqual({ x: 26, top: 8, max: 884 });
    expect(plateAtPoint(null, { w: 300, h: 400 }, view)).toEqual({ x: 570, top: 250, max: 642 });
  });

  it('clamps both pointer-anchored and centered placements inside the studio bounds', () => {
    const bounds = { left: 20, top: 80, right: 1400, bottom: 880 };
    expect(plateAtPoint({ x: 40, y: 10 }, { w: 300, h: 400 }, view, bounds)).toEqual({ x: 46, top: 88, max: 784 });
    expect(plateAtPoint({ x: 1380, y: 700 }, { w: 300, h: 400 }, view, bounds)).toEqual({ x: 1074, top: 472, max: 400 });
    expect(plateAtPoint(null, { w: 300, h: 400 }, view, bounds)).toEqual({ x: 560, top: 280, max: 592 });
  });
});
