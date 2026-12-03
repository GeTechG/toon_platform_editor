import { describe, expect, it } from 'bun:test';
import { BUILTIN_PLUGIN } from '../plugins/builtins';
import { PluginRegistry } from '../plugins/registry';
import {
  BUILTIN_DAB_PRESETS,
  DEFAULT_RASTER_BRUSH_ID,
  createDefaultRasterBrushRegistry,
} from '../raster-brushes/builtins';
import { DEFAULT_DRAWING_UI_CONFIG, parseUiConfig } from './presets';
import { resolveRasterBrushEntry } from './panels';

describe('rasterBrushId persistence and safe fallback', () => {
  it('defaults and round-trips rasterBrushId through DrawingUiConfig', () => {
    expect(DEFAULT_DRAWING_UI_CONFIG.rasterBrushId).toBeUndefined();

    const parsed = parseUiConfig(JSON.stringify({
      preset: 'toonop',
      drawing: { rasterBrushId: 'dab-wash-marker' },
    }));
    expect(parsed?.drawing.rasterBrushId).toBe('dab-wash-marker');

    const fallback = parseUiConfig(JSON.stringify({
      preset: 'toonop',
      drawing: { rasterBrushId: 123 },
    }));
    expect(fallback?.drawing.rasterBrushId).toBeUndefined();
  });

  it('resolves selected dab preset on raster layers and falls back safely if preset is deleted', () => {
    const pluginReg = new PluginRegistry();
    pluginReg.register(BUILTIN_PLUGIN, { builtin: true });
    const registry = createDefaultRasterBrushRegistry(pluginReg);

    // Vector layer ignores rasterBrushId (stays on vector tools)
    expect(resolveRasterBrushEntry('dab-soft-round', false, registry)).toBeNull();

    // Raster layer resolves active dab preset
    const soft = resolveRasterBrushEntry('dab-soft-round', true, registry);
    expect(soft?.id).toBe('dab-soft-round');
    expect(soft?.hostOp).toBe('dab');

    // Register a custom user dab preset, select it, then delete it -> safe fallback to default
    const temp = { ...BUILTIN_DAB_PRESETS[0], id: 'user-custom-dab', name: 'Custom Dab' };
    expect(registry.registerDab(temp, { source: 'user' }).ok).toBe(true);
    expect(resolveRasterBrushEntry('user-custom-dab', true, registry)?.id).toBe('user-custom-dab');

    registry.unregister('user-custom-dab');
    expect(resolveRasterBrushEntry('user-custom-dab', true, registry)?.id).toBe(DEFAULT_RASTER_BRUSH_ID);
  });
});

describe('BrushPanel, EditorState, and CanvasView dab brush wiring', () => {
  it('wires RasterBrushRegistry into BrushPanel, EditorState draft persistence, and CanvasView live dab strokes', async () => {
    const panelSrc = await Bun.file(new URL('./BrushPanel.svelte', import.meta.url)).text();
    const pickerSrc = await Bun.file(new URL('./RasterBrushPicker.svelte', import.meta.url)).text();
    const stateSrc = await Bun.file(new URL('./editor-state.svelte.ts', import.meta.url)).text();
    const canvasSrc = await Bun.file(new URL('./CanvasView.svelte', import.meta.url)).text();
    const draftStoreSrc = await Bun.file(new URL('../draft/store.ts', import.meta.url)).text();

    // DraftState persists rasterBrushId
    expect(draftStoreSrc).toContain('rasterBrushId?: string;');
    expect(stateSrc).toContain('rasterBrushId:');
    expect(stateSrc).toContain('saved.rasterBrushId');
    expect(stateSrc).toContain('setRasterBrush(');

    // BrushPanel + RasterBrushPicker show raster preset picker on raster layers + adaptive quick sliders for dab presets
    expect(panelSrc).toContain('editor.activeLayerIsRaster');
    expect(panelSrc).toContain('RasterBrushPicker');
    expect(pickerSrc).toContain('editor.rasterBrushList');
    expect(pickerSrc).toContain('editor.setRasterBrush(');
    expect(pickerSrc).toContain('buildRasterBrushForms');
    expect(pickerSrc).toContain('buildRasterBrushCategories');
    expect(pickerSrc).toContain('filterRasterBrushForms');
    expect(pickerSrc).toContain('renderDabStrokePreviewDataUrl');
    expect(pickerSrc).toContain('brushPreview(');
    expect(panelSrc).toContain('editor.activeDabPreset');
    expect(panelSrc).toContain('editor.setDabFlow(');
    expect(panelSrc).toContain('editor.setDabSpacing(');
    expect(panelSrc).toContain('editor.setDabHardness(');
    expect(stateSrc).toContain('get hasDabOverrides(): boolean');
    expect(stateSrc).toContain('resetDabOverrides(): void');
    expect(pickerSrc).toContain('editor.hasDabOverrides');
    expect(pickerSrc).toContain('editor.resetDabOverrides()');
    expect(stateSrc).toContain('renameRasterBrush(');
    expect(stateSrc).toContain('deleteRasterBrush(');
    expect(pickerSrc).toContain('editor.renameRasterBrush(');
    expect(pickerSrc).toContain('editor.deleteRasterBrush(');
    expect(pickerSrc).toContain('editor.askText(');
    expect(pickerSrc).toContain('editor.ask(');

    // No duplicate vector Тип dropdown or vector live figure inside the raster branch
    const rasterBranchStart = panelSrc.indexOf('{#if showRasterPresets}');
    const vectorBranchStart = panelSrc.indexOf('{:else}', panelSrc.indexOf('<RasterBrushPicker'));
    const rasterBranch = panelSrc.slice(rasterBranchStart, vectorBranchStart);
    expect(rasterBranch).not.toContain('{#if offered}');
    expect(rasterBranch).not.toContain('t(\'brush.type\')');
    expect(rasterBranch).not.toContain('class="live"');

    // CanvasView drives live dab strokes via StrokeInterpolator and commits via commitRasterDabStroke
    expect(canvasSrc).toContain('StrokeInterpolator');
    expect(canvasSrc).toContain('viewScale');
    expect(canvasSrc).toContain('buildLiveDabIncremental');
    expect(canvasSrc).toContain('editor.commitRasterDabStroke(');

    // F9: activeDabSession participates in dropOwnGesture, drawingBusy, penBusy, and palm rejection
    expect(canvasSrc).toContain('clearActiveDabSession();');
    expect(canvasSrc).toContain('if (activeDabSession) {\n      clearActiveDabSession();');
    expect(canvasSrc).toContain('pointer.session !== null || activeDabSession !== null');
    expect(canvasSrc).toContain('activeDabSession && touches.has(activeDabSession.pointerId)');
    expect(canvasSrc).toContain('gesturePointerId = e.pointerId;');

    // F10: shared brushSizeLogical routes through activeDabPreset / setDabSize
    expect(stateSrc).toContain('const dab = this.activeDabPreset;\n    if (dab) return Math.round(dab.size.default);');
    expect(stateSrc).toContain('if (this.activeDabEntry) {\n      this.setDabSize(value);');

    // F2: brush import dropzone stops dragover/drop propagation before window handlers reject it
    const dialogSrc = await Bun.file(new URL('./BrushImportDialog.svelte', import.meta.url)).text();
    const dragOverStart = dialogSrc.indexOf('function onDragOver(');
    const dragOverBlock = dialogSrc.slice(dragOverStart, dialogSrc.indexOf('function onDragLeave('));
    const dropStart = dialogSrc.indexOf('function onDrop(');
    const dropBlock = dialogSrc.slice(dropStart, dialogSrc.indexOf('async function onPngModeChange('));
    expect(dragOverBlock).toContain('event.stopPropagation()');
    expect(dropBlock).toContain('event.stopPropagation()');

    // F8: deleteRasterBrush/renameRasterBrush fallback keeps brushType synchronized with geometry fallback eraser/pencil
    const fallbackStart = stateSrc.indexOf('private fallbackRemovedRasterBrush(');
    const fallbackBlock = stateSrc.slice(fallbackStart, stateSrc.indexOf('async exportRasterBrushes('));
    expect(fallbackBlock).toContain('mapGeometryToolSelection(');
    expect(fallbackBlock).toContain('this.brushType =');
    expect(fallbackBlock).toContain('this.fallbackRemovedRasterBrush(id);');

    // F1 + F3 + F4 + F9 wiring: pendingHydratedPreferredTool & planHydratedRasterBrushActivation,
    // picker uses viewport-gated IntersectionObserver, and rename/delete capture revision + recordToken
    expect(stateSrc).toContain('nextPendingHydratedPreferredTool(');
    expect(stateSrc).toContain('planHydratedRasterBrushActivation(');
    expect(pickerSrc).toContain('IntersectionObserver');
    expect(pickerSrc).toContain('active.revision');
    expect(pickerSrc).toContain('active.recordToken');

    // F13: CanvasView starts airbrushTimer when primary OR maskingBrush uses airbrush and redraws on maskingCount growth
    expect(canvasSrc).toContain('pinned.presetBody.maskingBrush?.preset.stroke.airbrush');
    expect(canvasSrc).toContain('session.interpolator.maskingCount > prevMaskingCount');
  });
});
