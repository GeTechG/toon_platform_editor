import { describe, expect, it } from 'bun:test';
import { fitThumb, rowHeight, CELL_BOX, cellStamp, thumbStep } from './thumb-size';
import { mirrorCell } from '../model/operations';

describe('the canvas is max-fitted into the frame', () => {
  it('a square canvas fills a square box', () => {
    expect(fitThumb(600, 600, 32)).toEqual({ w: 32, h: 32 });
  });

  it('a wide canvas takes the whole width of the box and keeps its proportions', () => {
    expect(fitThumb(1920, 1080, 46, 46)).toEqual({ w: 46, h: 26 });
  });

  it('a tall canvas takes the whole height of the box', () => {
    expect(fitThumb(1080, 1920, 46, 46)).toEqual({ w: 26, h: 46 });
  });

  it('a box wider than it is tall caps both sides', () => {
    expect(fitThumb(1000, 1000, 60, 30)).toEqual({ w: 30, h: 30 });
  });

  it('an extreme ratio still has a pixel to draw on', () => {
    expect(fitThumb(4000, 10, 32)).toEqual({ w: 32, h: 1 });
  });
});

describe('the layer row follows the frame, down to the floor its name and icons need', () => {
  it('a short frame pulls the row down with it', () => {
    // 4:3 into a 46x46 frame: 46x35 of canvas, 41 of row.
    expect(rowHeight({ width: 4000, height: 3000 })).toBe(41);
  });

  it('a panoramic frame stops at the floor the name and the icons need', () => {
    expect(rowHeight({ width: 3000, height: 1000 })).toBe(32);
  });

  it('a tall frame pushes the row taller instead of being clipped', () => {
    expect(rowHeight({ width: 1080, height: 1920 })).toBe(CELL_BOX.h + 6);
  });
});

describe('ninth audit: a cell thumbnail sees an edit that keeps the stroke count', () => {
  // H, a lasso move and a transform rewrite the points in place: same cell,
  // same count, so the timeline went on showing the drawing before the edit.
  const doc = () => ({
    width: 100,
    height: 100,
    tools: [{}],
    layers: [{ hidden: false, frames: [{ strokes: [{ points: [10, 10, 30, 40], tool_id: 0 }] }] }],
  });

  it('a mirrored cell stamps differently', () => {
    const d = doc() as never as Parameters<typeof mirrorCell>[0];
    const before = cellStamp(d.layers[0].frames[0]!);
    mirrorCell(d, 0, 0, 'horizontal');
    expect(cellStamp(d.layers[0].frames[0]!)).not.toBe(before);
  });

  it('the same drawing stamps the same, so a restored copy is not redrawn for nothing', () => {
    expect(cellStamp(doc().layers[0].frames[0]!)).toBe(cellStamp(doc().layers[0].frames[0]!));
  });

  it('a stroke of a different tool stamps differently', () => {
    const other = doc();
    other.layers[0].frames[0]!.strokes[0].tool_id = 1;
    expect(cellStamp(other.layers[0].frames[0]!)).not.toBe(cellStamp(doc().layers[0].frames[0]!));
  });
});

describe('ninth audit: the timeline cell redraws by its stamp', () => {
  it('LayerThumb compares the stamp, not the cell and its count', async () => {
    const thumb = await Bun.file(new URL('./LayerThumb.svelte', import.meta.url)).text();
    expect(thumb).toContain('cellStamp(cell)');
    expect(thumb).not.toContain('paintedStrokes');
  });
});

describe('a cell thumbnail does not walk the whole cell again', () => {
  /** Points that count how often they are read. */
  function counted(values: number[]) {
    const reads = { count: 0 };
    const points = new Proxy(values, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads.count++;
        return Reflect.get(target, key, receiver);
      },
    });
    return { points, reads };
  }

  it('reads the points of a stroke it has stamped before no more', () => {
    const { points, reads } = counted([10, 10, 30, 40, 50, 60]);
    const cell = { strokes: [{ points, tool_id: 0 }] };
    const first = cellStamp(cell);
    const read = reads.count;
    cell.strokes.push({ points: [1, 2, 3, 4], tool_id: 0 });
    expect(cellStamp(cell)).not.toBe(first);
    expect(reads.count).toBe(read);
  });

  it('redraws the thumbnail when an added stroke extends a translucent coat', () => {
    const tool = { kind: 'pencil', geometry: 'line', width: 8, color: '#ffaa00', opacity: 30, buildup: false } as const;
    const a = { points: [1, 1], tool_id: 0 };
    const b = { points: [2, 2], tool_id: 1 };
    expect(thumbStep([a], [a, b], [tool, { ...tool, width: 16 }])).toEqual({ whole: true });
    expect(thumbStep([a], [a, b], [tool, { ...tool, opacity: 50 }])).toEqual({ whole: false, from: 1 });
  });

  it('adds the strokes put at the end, and draws the cell anew otherwise', () => {
    const a = { points: [1, 1], tool_id: 0 };
    const b = { points: [2, 2], tool_id: 0 };
    const c = { points: [3, 3], tool_id: 0 };
    expect(thumbStep(null, [a, b])).toEqual({ whole: true });
    expect(thumbStep([a, b], [a, b, c])).toEqual({ whole: false, from: 2 });
    expect(thumbStep([a, b], [a, b])).toEqual({ whole: false, from: 2 });
    expect(thumbStep([a, b, c], [a, b])).toEqual({ whole: true });
    expect(thumbStep([a, b], [a, c])).toEqual({ whole: true });
  });
});

describe('raster thumbnails keep previous pixels until async decode finishes', () => {
  it('clears the canvas inside draw() for cell.raster instead of before images.load()', async () => {
    const thumb = await Bun.file(new URL('./LayerThumb.svelte', import.meta.url)).text();
    const paintStart = thumb.indexOf('function paintWhole(): void');
    const paintBody = thumb.slice(paintStart, thumb.indexOf('\n  function ', paintStart + 1));
    const rasterBranchIdx = paintBody.indexOf('if (cell.raster)');
    expect(rasterBranchIdx).toBeGreaterThan(-1);
    const beforeRaster = paintBody.slice(0, rasterBranchIdx);
    const rasterBranch = paintBody.slice(rasterBranchIdx, paintBody.indexOf('return;\n    }', rasterBranchIdx));
    expect(beforeRaster).not.toContain('clearRect');
    expect(rasterBranch).toContain('ctx.clearRect(0, 0, canvasEl.width, canvasEl.height)');
    expect(rasterBranch.indexOf('ctx.clearRect')).toBeGreaterThan(rasterBranch.indexOf('const draw = () =>'));
    expect(rasterBranch.indexOf('ctx.clearRect')).toBeLessThan(rasterBranch.indexOf('renderStrokesLayer'));
  });

  it('draws active live TileWorkingSurface directly without async decode or flicker', async () => {
    const thumb = await Bun.file(new URL('./LayerThumb.svelte', import.meta.url)).text();
    expect(thumb).toContain('studioRasterSurface');
    expect(thumb).toContain('syncDisplaySurface');
    const paintStart = thumb.indexOf('function paintWhole(): void');
    const paintBody = thumb.slice(paintStart, thumb.indexOf('\n  $effect(', paintStart + 1));
    const liveIdx = paintBody.indexOf('paintLiveSurface');
    const rasterIdx = paintBody.indexOf('if (cell.raster)');
    expect(liveIdx).toBeGreaterThan(-1);
    expect(liveIdx).toBeLessThan(rasterIdx);
  });
});

