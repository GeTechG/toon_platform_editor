import { describe, expect, it } from 'bun:test';
import { compileModule } from 'svelte/compiler';
import { EASE_PRESETS } from '../model/keyframes';
import { buildKeymap, chordLabel, studioCommands } from './keymap';

const transpiler = new Bun.Transpiler({ loader: 'ts' });

Bun.plugin({
  name: 'svelte-runes-test-loader',
  setup(build) {
    build.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const js = transpiler.transformSync(source);
      const compiled = compileModule(js, { filename: path, generate: 'client' });
      return { contents: compiled.js.code, loader: 'js' };
    });
  },
});

const { EditorState } = await import('./editor-state.svelte');

describe('EditorState: Animate mode and layer keyframes', () => {
  it('offers the transition just completed at the last key and the outgoing one at an internal key', () => {
    const editor = new EditorState();
    editor.setFilmLength(9);
    editor.setMode('animate');
    editor.toggleKeyframeAt(0, 0);
    expect(editor.keyframeTransitionAt(0, 0)).toBeUndefined();
    editor.toggleKeyframeAt(0, 4);
    const pair = editor.keyframeTransitionAt(0, 4);
    expect(pair?.source.f).toBe(0);
    expect(pair?.end).toBe(4);
    editor.toggleKeyframeAt(0, 8);
    expect(editor.keyframeTransitionAt(0, 4)?.end).toBe(8);
    expect(editor.keyframeTransitionAt(0, 4)?.source.f).toBe(4);
    expect(editor.keyframeTransitionAt(0, 6)?.source.f).toBe(4);
  });

  it('changes the whole transition from an in-between frame without inserting an auto-key', () => {
    const editor = new EditorState();
    editor.setFilmLength(10);
    editor.setMode('animate');
    editor.toggleKeyframeAt();
    editor.selectFrame(8);
    editor.setActiveLayerTransform({ x: 800 });
    editor.selectFrame(4);
    expect(editor.setKeyframeEaseAt(0, 4, 'hold')).toBe(true);
    expect(editor.hasKeyframeAt()).toBe(false);
    expect(editor.layerKeyframeState(0, 7).x).toBe(0);
    expect(editor.layerKeyframeState(0, 8).x).toBe(800);
    editor.undo();
    expect(editor.layerKeyframeState(0, 4).x).toBe(400);
    editor.redo();
    expect(editor.keyframeAt(0, 0)?.ease).toBe('hold');
  });

  it('only assigns easing to existing keys, including the last key for a future transition', () => {
    const editor = new EditorState();
    editor.setFilmLength(9);
    editor.setMode('animate');
    expect(editor.setKeyframeEaseAt(0, 0, 'hold')).toBe(false);
    editor.toggleKeyframeAt(0, 2);
    editor.toggleKeyframeAt(0, 6);
    editor.autoKey = false;
    expect(editor.setKeyframeEaseAt(0, 1, 'hold')).toBe(false);
    expect(editor.setKeyframeEaseAt(0, 7, 'hold')).toBe(false);
    expect(editor.setKeyframeEaseAt(0, 4, 'hold')).toBe(true);
    expect(editor.keyframeAt(0, 2)?.ease).toBe('hold');
    expect(editor.setKeyframeEaseAt(0, 6, EASE_PRESETS['ease-in'])).toBe(true);
    expect(editor.keyframeAt(0, 6)?.ease).toEqual([420, 0, 1000, 1000]);
  });

  it('toggles between draw and animate mode and resets to draw on replaceDoc', () => {
    const editor = new EditorState();
    expect(editor.mode).toBe('draw');
    editor.toggleAnimateMode();
    expect(editor.mode).toBe('animate');
    editor.setMode('draw');
    expect(editor.mode).toBe('draw');
    editor.setMode('animate');
    editor.newSheet();
    expect(editor.mode).toBe('draw');
  });

  it('auto-keys transform edits, folds drag updates into one undo step, and supports redo', () => {
    const editor = new EditorState();
    editor.setFilmLength(6);
    editor.setMode('animate');

    // Add initial keyframe at frame 0.
    expect(editor.toggleKeyframeAt(0, 0)).toBe(true);
    expect(editor.hasKeyframeAt(0, 0)).toBe(true);

    // Step to frame 4 and drag (two moves folded via merge=true).
    editor.selectFrame(4);
    expect(editor.setActiveLayerTransform({ x: 160 }, false, true)).toBe(true);
    expect(editor.setActiveLayerTransform({ x: 320, r: 4500 }, true, false)).toBe(true);

    expect(editor.hasKeyframeAt(0, 4)).toBe(true);
    expect(editor.layerKeyframeState(0, 2).x).toBeCloseTo(160, 4);
    expect(editor.layerKeyframeState(0, 2).r).toBeCloseTo(2250, 4);

    // One undo removes the whole folded drag keyframe at frame 4.
    editor.undo();
    expect(editor.hasKeyframeAt(0, 4)).toBe(false);
    expect(editor.hasKeyframeAt(0, 0)).toBe(true);

    // Redo restores the folded drag result.
    editor.redo();
    expect(editor.hasKeyframeAt(0, 4)).toBe(true);
    expect(editor.keyframeAt(0, 4)?.x).toBe(320);
  });

  it('updates governing keyframe instead of creating a new one when autoKey is off', () => {
    const editor = new EditorState();
    editor.setFilmLength(6);
    editor.setMode('animate');
    editor.autoKey = false;

    // With no keyframes yet, edits create keyframe at tick 0.
    editor.selectFrame(3);
    editor.setActiveLayerTransform({ x: 240 }, false, true);
    expect(editor.hasKeyframeAt(0, 0)).toBe(true);
    expect(editor.hasKeyframeAt(0, 3)).toBe(false);
    expect(editor.keyframeAt(0, 0)?.x).toBe(240);
  });

  it('supports keyframe navigation, easing, moving, copy/paste, pivot compensation, reset, and clear', () => {
    const editor = new EditorState();
    editor.setFilmLength(10);
    editor.setMode('animate');

    editor.setActiveLayerTransform({ x: 80, r: 9000 }, false, true);
    editor.setKeyframeEaseAt(0, 0, EASE_PRESETS['ease-in-out']);
    expect(editor.keyframeAt(0, 0)?.ease).toEqual([420, 0, 580, 1000]);

    editor.selectFrame(6);
    editor.setActiveLayerTransform({ x: 480, o: 50 }, false, true);
    expect(editor.jumpToPrevKeyframe()).toBe(true);
    expect(editor.activeFrame).toBe(0);
    expect(editor.jumpToNextKeyframe()).toBe(true);
    expect(editor.activeFrame).toBe(6);

    expect(editor.copyKeyframeAt(0, 6)).toBe(true);
    expect(editor.pasteKeyframeAt(0, 9)).toBe(true);
    expect(editor.keyframeAt(0, 9)?.o).toBe(50);

    expect(editor.moveKeyframeAt(0, 6, 4)).toBe(true);
    expect(editor.hasKeyframeAt(0, 6)).toBe(false);
    expect(editor.hasKeyframeAt(0, 4)).toBe(true);

    editor.selectFrame(0);
    expect(editor.moveActiveLayerPivot(160, -80)).toBe(true);
    expect(editor.keyframeAt(0, 0)?.px).toBe(160);

    expect(editor.resetActiveLayerTransform()).toBe(true);
    expect(editor.keyframeAt(0, 0)?.x).toBeUndefined();

    expect(editor.clearActiveLayerKeyframes(0)).toBe(true);
    expect(editor.doc.layers[0].keyframes).toBeUndefined();
  });

  it('refuses edits on hidden or locked layers', () => {
    const editor = new EditorState();
    editor.setMode('animate');
    editor.setLayerLocked(0, true);
    expect(editor.setActiveLayerTransform({ x: 80 }, false, true)).toBe(false);
    expect(editor.doc.layers[0].keyframes).toBeUndefined();

    editor.setLayerLocked(0, false);
    editor.toggleLayerHidden(0);
    expect(editor.toggleKeyframeAt(0, 0)).toBe(false);
  });

  it('registers I and Shift+K shortcuts in studioCommands', () => {
    const map = buildKeymap(studioCommands([]), {});
    expect(map.bindings('toggle-animate-mode').map(chordLabel)).toEqual(['I']);
    expect(map.bindings('toggle-keyframe').map(chordLabel)).toEqual(['Shift+K']);
  });

  it('keeps UI invariants for timeline drag, compact dock, hand tool guard, and gizmo cancellation', async () => {
    const { readFileSync } = await import('node:fs');
    const timeline = readFileSync(new URL('./Timeline.svelte', import.meta.url), 'utf8');
    const editorUi = readFileSync(new URL('./Editor.svelte', import.meta.url), 'utf8');
    const canvasUi = readFileSync(new URL('./CanvasView.svelte', import.meta.url), 'utf8');
    const mergeRender = readFileSync(new URL('../render/raster-layer-merge.ts', import.meta.url), 'utf8');

    // F1: timeline keyframe drag commits on release via window handlers without mutating mid-drag.
    expect(timeline).toContain('previewMovedKeyframes');
    expect(timeline).toContain('endKeyframeDrag(e.type === \'pointerup\')');
    expect(timeline).not.toContain('onpointermove={onKeyframeMove}');

    // F2 + Option 1: desktop docks LayerTransformMenu into `.right.animate-inspector` (no floating mode-window over canvas);
    // compact screens dock into `.transform-dock`.
    expect(editorUi).not.toContain('class="mode-window"');
    expect(editorUi).toContain('class="right animate-inspector"');
    expect(editorUi).toContain('class="left sidebar animate-rail"');
    expect(editorUi).toContain('transformDocked = $derived(compact && (!!editor.transform || transformDockHeld || layerTransformOpen))');
    expect(editorUi).toContain('<LayerTransformMenu {editor} docked={tall ? \'bottom\' : \'side\'} />');
    expect(canvasUi).toContain('class="overlay layer-overlay"');

    // F3: Hand tool does not hijack canvas drags or arrows while in Animate mode.
    expect(canvasUi).toContain("(editor.mode !== 'animate' && editor.tool === 'drag')");
    expect(editorUi).toMatch(/if \(editor\.mode !== 'animate'\) \{\s*if \(editor\.tool === 'drag' && !editor\.transform\)/);

    // F4: layerGrab participates in drawingBusy, penBusy, and dropOwnGesture.
    expect(canvasUi).toMatch(/function drawingBusy\(\): boolean \{[^}]*layerGrab !== null/);
    expect(canvasUi).toMatch(/function penBusy\(\): boolean \{[^}]*layerGrab !== null/);
    const dropBody = canvasUi.slice(canvasUi.indexOf('function dropOwnGesture()'), canvasUi.indexOf('function releaseMagnet()'));
    expect(dropBody).toMatch(/if \(layerGrab\?\.moved\) \{\s*editor\.undo\(\);\s*\}\s*layerGrab = null;/);

    // F6: rasterizeLayerMerge preserves unrounded evaluated floats on internal pairDoc.
    expect(mergeRender).not.toContain('keyframeFromEvaluated');

    // Delete / Backspace in Animate mode removes keyframes instead of frames.
    expect(editorUi).toMatch(/if \(editor\.mode === 'animate' && command === 'delete-frame'\) \{\s*editor\.removeSelectedKeyframes\(\);\s*return;\s*\}/);
  });

  it('removes active or selected keyframes in one undo step without deleting frames', () => {
    const editor = new EditorState();
    for (let i = 0; i < 4; i++) editor.addFrameAfterActive();
    const initialFrames = editor.doc.layers[0].frames.length;
    editor.setMode('animate');

    // Add keyframes at ticks 0, 2, 4.
    editor.selectFrame(0);
    editor.toggleKeyframeAt();
    editor.selectFrame(2);
    editor.toggleKeyframeAt();
    editor.selectFrame(4);
    editor.toggleKeyframeAt();

    // No keyframe at tick 1 -> no-op, frame count unchanged.
    editor.selectFrame(1);
    expect(editor.removeSelectedKeyframes()).toBe(false);
    expect(editor.doc.layers[0].frames.length).toBe(initialFrames);
    expect(editor.doc.layers[0].keyframes?.map((k) => k.f)).toEqual([0, 2, 4]);

    // Single active frame with keyframe -> removes only that keyframe, not the frame.
    editor.selectFrame(2);
    expect(editor.removeSelectedKeyframes()).toBe(true);
    expect(editor.doc.layers[0].frames.length).toBe(initialFrames);
    expect(editor.doc.layers[0].keyframes?.map((k) => k.f)).toEqual([0, 4]);

    // Undo restores the removed keyframe.
    editor.undo();
    expect(editor.doc.layers[0].keyframes?.map((k) => k.f)).toEqual([0, 2, 4]);

    // Multi-frame timeline selection removes all covered keyframes in one undo step.
    editor.selectFrame(0);
    editor.selectCell(2, 0, 'range');
    expect(editor.removeSelectedKeyframes()).toBe(true);
    expect(editor.doc.layers[0].frames.length).toBe(initialFrames);
    expect(editor.doc.layers[0].keyframes?.map((k) => k.f)).toEqual([4]);

    editor.undo();
    expect(editor.doc.layers[0].keyframes?.map((k) => k.f)).toEqual([0, 2, 4]);
  });

  it('shows per-tick onion skin in Animate mode across held frames even when pipette was selected in Draw mode', () => {
    const editor = new EditorState();
    editor.setFilmLength(5);
    editor.selectFrame(2);
    editor.onionSkin = true;

    // Draw mode keeps drawing-based onion skin: a single held drawing has no neighbor drawings.
    expect(editor.showOnionSkin).toBe(true);
    expect(editor.onionSkinLayers).toEqual([]);

    // Switching to Animate mode with pipette still selected in Draw mode keeps onion visible
    // and evaluates neighboring ticks so keyframed motion trails render across held frames.
    editor.selectTool('pipette');
    expect(editor.showOnionSkin).toBe(false);
    editor.setMode('animate');
    expect(editor.showOnionSkin).toBe(true);
    expect(editor.onionSkinLayers.map((g) => g.index)).toContain(1);
    expect(editor.onionSkinLayers.map((g) => g.index)).toContain(3);
  });
});
