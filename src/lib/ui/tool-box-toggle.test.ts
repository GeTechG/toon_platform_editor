import { describe, expect, it } from 'bun:test';
import { toggleActiveToolBox, type PopKeyHandle } from './tool-box-toggle';

function makeHandle(initiallyOpen = false): PopKeyHandle & { calls: string[] } {
  let open = initiallyOpen;
  const calls: string[] = [];
  return {
    calls,
    isOpen: () => open,
    open: () => {
      open = true;
      calls.push('open');
    },
    close: () => {
      open = false;
      calls.push('close');
    },
    toggle: () => {
      open = !open;
      calls.push('toggle');
    },
  };
}

describe('toggleActiveToolBox', () => {
  it('returns "noop" while arranging, for tools without a settings box, or without quickPop', () => {
    const quickPop = makeHandle();

    expect(toggleActiveToolBox({
      hasBox: true,
      arranging: true,
      quickPop,
      openToolPops: [],
    })).toBe('noop');

    expect(toggleActiveToolBox({
      hasBox: false,
      arranging: false,
      quickPop,
      openToolPops: [],
    })).toBe('noop');

    expect(toggleActiveToolBox({
      hasBox: true,
      arranging: false,
      quickPop: null,
      openToolPops: [],
    })).toBe('noop');

    expect(quickPop.isOpen()).toBe(false);
  });

  it('opens quickPop when closed and closes it on next F6 press', () => {
    const quickPop = makeHandle();

    expect(toggleActiveToolBox({
      hasBox: true,
      arranging: false,
      quickPop,
      openToolPops: [],
    })).toBe('opened');
    expect(quickPop.isOpen()).toBe(true);

    expect(toggleActiveToolBox({
      hasBox: true,
      arranging: false,
      quickPop,
      openToolPops: [],
    })).toBe('closed');
    expect(quickPop.isOpen()).toBe(false);
  });

  it('closes open click popups without opening quickPop, even if active tool has no box', () => {
    const quickPop = makeHandle();
    const toolPop = makeHandle(true);
    const boxPop = makeHandle(true);

    expect(toggleActiveToolBox({
      hasBox: false,
      arranging: false,
      quickPop,
      openToolPops: [toolPop, boxPop],
    })).toBe('closed');
    expect(toolPop.isOpen()).toBe(false);
    expect(boxPop.isOpen()).toBe(false);
    expect(quickPop.isOpen()).toBe(false);
  });
});

describe('auto-close on brush form pick wiring', () => {
  it('propagates onPickForm to the hotkey quick popup only, keeping click-opened PopKeys and docked brush open', async () => {
    const pickerSrc = await Bun.file(new URL('./RasterBrushPicker.svelte', import.meta.url)).text();
    const brushPanelSrc = await Bun.file(new URL('./BrushPanel.svelte', import.meta.url)).text();
    const toolBoxSrc = await Bun.file(new URL('./ToolBox.svelte', import.meta.url)).text();
    const toolKeySrc = await Bun.file(new URL('./ToolKey.svelte', import.meta.url)).text();
    const editorSrc = await Bun.file(new URL('./Editor.svelte', import.meta.url)).text();

    expect(pickerSrc).toContain('onPickForm?: () => void');
    expect(pickerSrc).toMatch(/function selectForm\([\s\S]*?onPickForm\?\.\(\)/);
    expect(brushPanelSrc).toContain('onPickForm?: () => void');
    expect(brushPanelSrc).toContain('<RasterBrushPicker {editor} activeView={rasterView} onViewChange={(v) => (rasterView = v)} {onPickForm}');
    expect(toolBoxSrc).toContain('onPickForm?: () => void');
    expect(toolBoxSrc).toContain('<BrushPanel {editor} {onPickForm}');
    expect(toolKeySrc).not.toContain('onPickForm');
    expect(toolKeySrc).toContain('<ToolBox {editor} {tool} />');
    expect(editorSrc).toMatch(/id === 'brush-key'[\s\S]*?<BrushPanel \{editor\} \/>/);
    expect(editorSrc).toMatch(/id === 'tool-box'[\s\S]*?<ToolBox \{editor\} tool=\{editor\.tool\} \/>/);
    expect(editorSrc).toMatch(/id === 'brush'[\s\S]*?<BrushPanel \{editor\} \/>/);
    expect(editorSrc).toContain('<ToolBox {editor} tool={editor.tool} onPickForm={closeQuickTool} />');
  });
});

describe('cursor-anchored quick tool popup wiring', () => {
  it('wires tool-box F6 command, canvas-only cursor anchor, off-canvas fallback, and .quick-tool-plate in Editor.svelte', async () => {
    const editorSrc = await Bun.file(new URL('./Editor.svelte', import.meta.url)).text();

    expect(editorSrc).toContain("import { plateAt, plateAtPoint, type PlatePlace } from './pop-place';");
    expect(editorSrc).toContain('[data-drawing-surface]');
    expect(editorSrc).toContain('trackCanvasPointer');
    expect(editorSrc).toContain('currentCanvasPoint');
    expect(editorSrc).toContain('findToolAnchorKey');
    expect(editorSrc).toContain('onpointerleave={() => { canvasPointer = null; }}');
    expect(editorSrc).toContain("case 'tool-box':");
    expect(editorSrc).toContain('toggleActiveToolBox(');
    expect(editorSrc).not.toContain('toggleToolBoxForCommand');
    expect(editorSrc).toContain('quickPop: quickToolPopHandle');
    expect(editorSrc).toContain('plateAtPoint(quickToolAnchor');
    expect(editorSrc).toContain('plateAt(k,');
    expect(editorSrc).toContain('studioRect);');
    expect(editorSrc).toContain('ResizeObserver');
    expect(editorSrc).toContain('quickToolEl.scrollHeight');
    expect(editorSrc).toContain('quickToolEl.firstElementChild');
    expect(editorSrc).toContain('untrack(() => quickToolAt)');
    expect(editorSrc).toContain('class:up={quickToolAt?.bottom !== undefined}');
    expect(editorSrc).toContain('.quick-tool-plate.up');
    expect(editorSrc).toContain('class="pop-plate quick-tool-plate"');
    expect(editorSrc).toContain('<ToolBox {editor} tool={editor.tool} onPickForm={closeQuickTool} />');
    expect(editorSrc).toContain('notePopupClosed(e)');
    expect(editorSrc).toContain('quickToolOpen && !modalOpen && !editor.transform');
  });
});
