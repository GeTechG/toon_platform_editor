import { describe, expect, test } from 'bun:test';
import { plugins } from '../plugins';
import { PLUGIN_API } from '../plugins/contract';
import { isRasterTool, panelsForLayer, switchToolForLayerKind, toolItem, visibleTools, type LayerToolMemory } from './panels';
import { DEFAULT_PRESET, presetPanels } from './presets';
import { resolveToolSelection, TOONOP_UX } from './ux-profile';

describe('raster layer toolset', () => {
  test('classifies raster-capable vs vector-only tools', () => {
    for (const id of ['pencil', 'eraser', 'blur', 'feather', 'bucket', 'shapes', 'pixel', 'pipette', 'drag']) {
      expect(isRasterTool(id)).toBe(true);
    }
    for (const id of ['mega-eraser', 'lasso', 'loop', 'magnet', 'distort']) {
      expect(isRasterTool(id)).toBe(false);
    }
  });

  test('supports plugin stroke brushes on raster layers but excludes gesture-only vector plugins', () => {
    plugins.register({
      id: 'test.raster-tools',
      api: PLUGIN_API,
      tools: {
        'test-raster-brush': {
          label: 'Test Brush',
          title: 'Test Brush',
          key: '',
          icon: 'pencil',
          stroke: {
            kind: 'pencil',
            descriptor: ({ width, color }: { width: number; color: string }) => ({ kind: 'pencil', geometry: 'smooth', width, color }),
          },
        },
        'test-vector-gesture': {
          label: 'Test Gesture',
          title: 'Test Gesture',
          key: '',
          icon: 'magnet',
          press: () => {},
        },
      },
    });
    try {
      expect(isRasterTool('test-raster-brush')).toBe(true);
      expect(isRasterTool('test-vector-gesture')).toBe(false);
    } finally {
      plugins.remove('test.raster-tools');
    }
  });

  test('filters vector-only tools out of panels and shelf on raster layers and promotes bucket', () => {
    const vectorLayout = presetPanels(DEFAULT_PRESET);
    const vectorPanels = panelsForLayer(vectorLayout, false);
    expect(visibleTools(vectorPanels)).not.toContain('blur');
    expect(vectorPanels.hidden).not.toContain(toolItem('blur'));

    const rasterLayout = panelsForLayer(vectorLayout, true);
    expect(rasterLayout.left).toEqual([
      toolItem('pencil'),
      toolItem('eraser'),
      toolItem('blur'),
      toolItem('feather'),
      toolItem('bucket'),
      toolItem('pipette'),
      toolItem('drag'),
      'history',
    ]);
    expect(rasterLayout.hidden).toContain(toolItem('shapes'));
    expect(rasterLayout.hidden).toContain(toolItem('pixel'));
    for (const vectorOnly of ['mega-eraser', 'lasso', 'loop', 'magnet', 'distort']) {
      expect(rasterLayout.left).not.toContain(toolItem(vectorOnly));
      expect(rasterLayout.hidden).not.toContain(toolItem(vectorOnly));
    }
  });

  test('does not duplicate bucket when already placed and preserves user-placed shapes/pixel', () => {
    const base = presetPanels(DEFAULT_PRESET);
    const custom = {
      ...base,
      left: [...base.left, toolItem('bucket'), toolItem('shapes')],
      hidden: base.hidden.filter((id) => id !== toolItem('bucket') && id !== toolItem('shapes')),
    };
    const rasterLayout = panelsForLayer(custom, true);
    expect(rasterLayout.left.filter((id) => id === toolItem('bucket'))).toHaveLength(1);
    expect(rasterLayout.left).toContain(toolItem('shapes'));
  });

  test('falls back to the original tool slot when only vector tools were placed on desktop', () => {
    const base = presetPanels(DEFAULT_PRESET);
    const movedToShelf = base.left.filter((id) => id.startsWith('tool:') && id !== toolItem('lasso'));
    const vectorOnly = {
      ...base,
      left: [toolItem('lasso'), 'history'],
      hidden: [...base.hidden, ...movedToShelf],
    };
    const rasterLayout = panelsForLayer(vectorOnly, true);
    expect(rasterLayout.left).toEqual([toolItem('blur'), toolItem('bucket'), 'history']);
    expect(rasterLayout.hidden).not.toContain(toolItem('bucket'));
    expect(visibleTools(rasterLayout)).toEqual(['blur', 'bucket']);
    // Saved layout is untouched
    expect(vectorOnly.left).toEqual([toolItem('lasso'), 'history']);
  });
});

describe('raster layer tool selection and memory', () => {
  const vectorLayout = presetPanels(DEFAULT_PRESET);
  const vectorTools = visibleTools(panelsForLayer(vectorLayout, false));
  const rasterTools = visibleTools(panelsForLayer(vectorLayout, true));

  test('exposes raster tools on raster layers and rejects vector-only tools via resolveToolSelection', () => {
    for (const id of ['pencil', 'eraser', 'blur', 'feather', 'bucket', 'pipette', 'drag']) {
      expect(rasterTools).toContain(id);
      expect(resolveToolSelection(id, '#000000', TOONOP_UX, true, rasterTools)).toBe(id);
    }
    for (const vectorOnly of ['mega-eraser', 'lasso', 'loop', 'magnet', 'distort']) {
      expect(rasterTools).not.toContain(vectorOnly);
      expect(resolveToolSelection(vectorOnly, '#000000', TOONOP_UX, true, rasterTools)).toBeNull();
    }
  });

  test('remembers selected tool separately when switching between vector and raster layers', () => {
    let memory: LayerToolMemory = { lastVectorTool: 'pencil', lastRasterTool: null };

    // On vector with magnet -> switch to raster: falls back to pencil and remembers magnet
    const toRaster = switchToolForLayerKind(false, true, 'magnet', 'magnet', rasterTools, memory);
    expect(toRaster.tool).toBe('pencil');
    expect(toRaster.previousDrawingTool).toBe('pencil');
    memory = toRaster.memory;

    // User picks bucket on raster -> switch back to vector: restores magnet and remembers bucket
    const backToVector = switchToolForLayerKind(true, false, 'bucket', 'bucket', vectorTools, memory);
    expect(backToVector.tool).toBe('magnet');
    memory = backToVector.memory;

    // Switch to raster again: restores bucket
    const backToRaster = switchToolForLayerKind(false, true, 'magnet', 'pencil', rasterTools, memory);
    expect(backToRaster.tool).toBe('bucket');
  });

  test('keeps a shared drawing tool on first entry into a raster layer', () => {
    const memory: LayerToolMemory = { lastVectorTool: 'pencil', lastRasterTool: null };
    const toRaster = switchToolForLayerKind(false, true, 'feather', 'pencil', rasterTools, memory);
    expect(toRaster.tool).toBe('feather');
  });
});

describe('UI and canvas wiring for raster tools and raster flood fill', () => {
  test('Editor, ToolKey, FillPanel, and CanvasView wire raster tool filtering and pixel flood fill', async () => {
    const editorSrc = await Bun.file(new URL('./Editor.svelte', import.meta.url)).text();
    const toolKeySrc = await Bun.file(new URL('./ToolKey.svelte', import.meta.url)).text();
    const fillPanelSrc = await Bun.file(new URL('./FillPanel.svelte', import.meta.url)).text();
    const canvasSrc = await Bun.file(new URL('./CanvasView.svelte', import.meta.url)).text();
    const stateSrc = await Bun.file(new URL('./editor-state.svelte.ts', import.meta.url)).text();
    const queueSrc = await Bun.file(new URL('../render/raster-queue.ts', import.meta.url)).text();

    // Editor filters visible panels, phone layout, and shelf by layer kind and skips vector bucket warning on raster
    expect(editorSrc).toContain('const layerPanels = $derived(editor.arranging ? editor.panels : editor.activePanels)');
    expect(editorSrc).toContain('phoneLayout(layerPanels,');
    expect(editorSrc).toContain('layerPanels.hidden.filter(');
    expect(editorSrc).toContain("if (editor.tool !== 'bucket' || editor.fillWarned || editor.activeLayerIsRaster)");

    // ToolKey and FillPanel use raster-specific copy on raster layers
    expect(toolKeySrc).toContain("t('tool.bucket.title_raster')");
    expect(fillPanelSrc).toContain("fill.tolerance_raster_hint");

    // CanvasView rasterizes all raster tools without forcing PENCIL/toonopRules and routes raster bucket to pixel flood fill
    expect(canvasSrc).not.toContain("if (editor.activeLayerIsRaster) return toonopRules");
    expect(canvasSrc).toContain('if (editor.activeLayerIsRaster && !isRasterTool(editor.tool))');
    expect(canvasSrc).toContain('startRasterFill(toDocUnits(e),');
    expect(canvasSrc).toContain("t('fill.threshold_hud'");
    // Must be $state.raw so Layer/Cell object identity checks (indexOf / stillActive) are never broken by Svelte deep proxies
    expect(canvasSrc).toContain('let rasterFillGesture = $state.raw<');
    expect(canvasSrc).toContain('readRasterFillBuffers(');
    expect(canvasSrc).toContain('replace: true');

    // EditorState commits raster strokes for all rasterizable primitives and commits raster fills via the raster queue
    expect(stateSrc).toContain('if (isRasterStrokeTool(stroke.tool))');
    expect(stateSrc).toContain('commitRasterFill(');
    expect(stateSrc).toContain('this.queueRasterJob(row, frame, { fill: { resolve, preview, ...meta } })');
    expect(stateSrc).toContain('get pendingRasterOps(): readonly PendingRasterOp[]');

    // F7: CanvasView detaches rasterFillGesture synchronously on pointerup before committing
    // F2 + F8: CanvasView reserves commitRasterFill synchronously on pointerup and checks stale cel via resolveQueuedRasterFill
    const onPointerUpStart = canvasSrc.indexOf('function onPointerUp(');
    expect(onPointerUpStart).toBeGreaterThan(-1);
    const pointerUpIdx = canvasSrc.indexOf('if (rasterFillGesture && e.pointerId === rasterFillGesture.controller.pointerId)', onPointerUpStart);
    expect(pointerUpIdx).toBeGreaterThan(onPointerUpStart);
    const pointerUpBlock = canvasSrc.slice(pointerUpIdx, pointerUpIdx + 4400);
    expect(pointerUpBlock.indexOf('rasterFillGesture = null;')).toBeGreaterThan(-1);
    expect(pointerUpBlock.indexOf('editor.commitRasterFill(')).toBeGreaterThan(pointerUpBlock.indexOf('rasterFillGesture = null;'));
    expect(pointerUpBlock).toContain('resolveQueuedRasterFill(locateTarget,');
    expect(pointerUpBlock).toContain('runRasterFillOffThread(');
    expect(pointerUpBlock).toContain('sampledCel: fresh.targetCel');
    // F10: UI thread never executes synchronous flood-fill math in CanvasView
    expect(canvasSrc).not.toContain('prepareRasterFill(');
    expect(canvasSrc).not.toContain('computeRasterFillMask(');
    expect(canvasSrc).not.toContain('applyRasterFillMask(');
    expect(canvasSrc).toContain('const priorWrites = editor.settleRasterStrokes();');
    expect(queueSrc).toContain('const locateTarget = (): RasterFillTarget | null =>');
    expect(stateSrc).toContain('new RasterWriteQueue(');
  });
});
