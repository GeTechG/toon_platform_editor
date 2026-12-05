import { describe, expect, it } from 'bun:test';
import { buildKeymap, studioCommands } from './keymap';
import { toolKeyList, toolOrder } from './panels';
import { plugins } from '../plugins';
import { DEFAULT_PRESET, presetPanels, presetUx } from './presets';

// The cut itself runs in tools/lasso.test.ts. These checks cover tool registration
// and where the editor opens the existing transform session.
const state = await Bun.file(new URL('./editor-state.svelte.ts', import.meta.url)).text();
const canvasView = await Bun.file(new URL('./CanvasView.svelte', import.meta.url)).text();
const editorUi = await Bun.file(new URL('./Editor.svelte', import.meta.url)).text();

function member(source: string, name: string): string {
  const match = source.match(new RegExp(`\n  (get )?${name}\\([^]*?\\n  }\\n`));
  if (!match) throw new Error(`missing ${name}`);
  return match[0];
}

describe('the lasso as a tool', () => {
  it('offers one selection tool on R', () => {
    expect(plugins.tool('loop')).toMatchObject({ key: 'R', help: true, icon: 'lasso' });
    expect(presetUx(DEFAULT_PRESET).tools).toContain('loop');
    const left = presetPanels(DEFAULT_PRESET).left;
    expect(left).toContain('tool:loop');
    expect(left).not.toContain('tool:lasso');
    const keys = buildKeymap(studioCommands(toolOrder().map((id) => ({ id, keys: toolKeyList(id) }))), {});
    expect(keys.resolve('r')).toBe('tool:loop');
    expect(keys.resolve('Shift+r')).toBe('tool:loop');
    expect(editorUi).toContain("editor.selectTool(command.slice('tool:'.length))");
  });
});

describe('a loop closed on the canvas', () => {
  const begin = member(state, 'beginLassoTransform');

  it('cuts every visible selected layer of the frame and opens the transform over what is inside', () => {
    expect(begin).toContain('this.visibleSelectedLayers');
    expect(begin).toContain('lassoCut(');
    expect(begin).toContain('picked');
    // The frame the handles sit on is the selection's, not the cell's.
    expect(begin).toMatch(/selectionBounds\([^]*indices/);
  });

  it('holding nothing, says so and opens nothing', () => {
    expect(begin).toContain("t('canvas.nothing_in_loop')");
  });

  it('writes nothing by itself: the cut lands with the applied move, as one step', () => {
    expect(begin).not.toContain('#write');
    expect(member(state, 'commitTransform')).toContain('writeTransform(doc, layer, frame, open)');
  });
});

describe('the canvas under the lasso', () => {
  it('draws the picked pieces moved and the rest of the cut cell in place', () => {
    const stack = canvasView.match(/function stackCell\([^]*?\n  }\n/)![0];
    expect(stack).toContain('open.picked');
    expect(stack).toContain('indices');
  });

  it('a press outside an open selection applies it and starts the next loop', () => {
    expect(canvasView).toMatch(/editor\.tool === 'loop'[^]*?editor\.leaveTransform\(\)[^]*?selectionGesture = \{/);
    expect(canvasView).toContain('editor.beginLassoTransform(');
  });
});
