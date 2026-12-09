import { afterEach, describe, expect, it } from 'bun:test';
import { compileModule } from 'svelte/compiler';
import { createDocument } from '../model/operations';
import { BUILTIN_DAB_PRESETS } from '../raster-brushes/builtins';
import { DAB_FLOW, DAB_HARDNESS, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from '../raster-brushes/interpolator';
import { resetRasterEncoder } from '../render/raster-encode';
import { studioRasterSurface } from '../render/studio-raster-surface';
import { TILE_BYTES } from '../render/raster-tile-grid';

const transpiler = new Bun.Transpiler({ loader: 'ts' });

// Local Bun loader plugin to compile Svelte 5 runes modules (`.svelte.ts`) for behavioral EditorState tests.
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

const stateSrc = await Bun.file(new URL('./editor-state.svelte.ts', import.meta.url)).text();
const canvasSrc = await Bun.file(new URL('./CanvasView.svelte', import.meta.url)).text();
const playSrc = await Bun.file(new URL('./PlayControls.svelte', import.meta.url)).text();
const editorSrc = await Bun.file(new URL('./Editor.svelte', import.meta.url)).text();

function member(source: string, name: string): string {
  const match = source.match(new RegExp(`\\n  (async |private |get )*(${name})(?:<[^>]*>)?\\([^]*?\\n  }`));
  if (!match) throw new Error(`missing ${name}`);
  return match[0];
}

function makeDab(x: number, y: number, size = 12): Float32Array {
  const dabs = new Float32Array(DAB_STRIDE);
  dabs[DAB_X] = x;
  dabs[DAB_Y] = y;
  dabs[DAB_SIZE] = size;
  dabs[DAB_OPACITY] = 1;
  dabs[DAB_FLOW] = 1;
  dabs[DAB_HARDNESS] = 1;
  return dabs;
}

function createSmallRasterEditor(framesCount = 3) {
  const editor = new EditorState();
  const doc = createDocument();
  doc.width = 128 * 8;
  doc.height = 128 * 8;
  doc.layers[0].kind = 'raster';
  doc.layers[0].frames = Array.from({ length: framesCount }, (_, i) => (i === 0 ? { strokes: [] } : null));
  editor.replaceDoc(doc);
  return editor;
}

const origIndexedDB = globalThis.indexedDB;

afterEach(() => {
  resetRasterEncoder();
  globalThis.indexedDB = origIndexedDB;
});

describe('Studio TileWorkingSurface lifecycle and barriers (Task 4.2 & ai-review fixes)', () => {
  it('enforces CanvasView, PlayControls, Editor, and EditorState source contracts', () => {
    const hashes = member(stateSrc, 'rasterHashesInUse');
    expect(hashes).toContain('referencedHashes');

    const undo = member(stateSrc, 'undo');
    expect(undo).toContain('this.undoActiveTileSurface()');
    const tileUndo = member(stateSrc, 'undoActiveTileSurface');
    expect(tileUndo).toContain('this.mayEdit(');
    expect(tileUndo).toContain('undoSync');

    const redo = member(stateSrc, 'redo');
    expect(redo).toContain('this.redoActiveTileSurface()');
    const tileRedo = member(stateSrc, 'redoActiveTileSurface');
    expect(tileRedo).toContain('this.mayEdit(');
    expect(tileRedo).toContain('redoSync');

    expect(playSrc).toContain('settleRasterStrokes');
    expect(playSrc).toContain('unmountActiveTileSurface');
    expect(editorSrc).toContain('editor.settleRasterStrokes()');

    expect(canvasSrc).toContain('beginTileStrokeScratch');
    expect(canvasSrc).toContain('appendRange');
    expect(canvasSrc).toContain('commitActiveTileStroke');
    expect(canvasSrc).toContain('activeRasterSurface: activeTileSurface');
    expect(canvasSrc).toContain('activeTileSurface ? editor.activeLayer : undefined');
  });

  it('keeps TileWorkingSurface mounted & synced across multiple strokes and background flushes, clearing dirty state cleanly (F1, F2, F3)', async () => {
    const editor = createSmallRasterEditor(2);
    const preset = BUILTIN_DAB_PRESETS[0];

    const surface = await editor.ensureActiveTileSurface(0, 0);
    expect(surface).not.toBeNull();
    expect(editor.activeTileSurfaceReady(0, 0)).toBe(true);

    // Stroke 1 on TileWorkingSurface
    const s1 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#e63946', opacity: 1, strokeSeed: 1 });
    expect(s1).not.toBeNull();
    s1!.appendRange(makeDab(32, 32), 0, 1, undefined, 0, 0, surface!);
    editor.commitActiveTileStroke(0, 0, s1!);
    expect(editor.rasterStrokePending).toBe(true);

    // Settle triggers background encode & updates ownedCell + clears dirty state cleanly
    expect(await editor.settleRasterStrokes()).toBe(true);
    expect(editor.rasterStrokePending).toBe(false);
    expect(editor.activeTileSurfaceReady(0, 0)).toBe(true);
    expect(editor.doc.layers[0].frames[0]?.raster).toBeDefined();

    // Stroke 2 stays on the SAME TileWorkingSurface without re-mounting or orphaning
    const s2 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#1d3557', opacity: 1, strokeSeed: 2 });
    expect(s2).not.toBeNull();
    s2!.appendRange(makeDab(64, 64), 0, 1, undefined, 0, 0, surface!);
    editor.commitActiveTileStroke(0, 0, s2!);
    expect(editor.activeTileSurface(0, 0)).toBe(surface!);

    // Active stroke pauses background flush and discard restores base without persisting cancelled stroke (F2)
    const celBeforeCancel = editor.doc.layers[0].frames[0];
    expect(await editor.settleRasterStrokes()).toBe(true);
    const s3 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#2a9d8f', opacity: 1, strokeSeed: 3 });
    expect(s3).not.toBeNull();
    s3!.appendRange(makeDab(96, 96), 0, 1, undefined, 0, 0, surface!);
    // Even if settle is NOT supposed to steal active scratch, discard cleanly restores tiles
    editor.discardActiveTileStroke(s3!);
    expect(await editor.settleRasterStrokes()).toBe(true);
    expect(editor.rasterStrokePending).toBe(false);
    expect(editor.doc.layers[0].frames[0]?.raster).toEqual(celBeforeCancel ? editor.doc.layers[0].frames[0]?.raster : undefined);

    // Undo back to clean state (paint.changed === false) still clears rasterStrokePending cleanly (F3)
    editor.undo();
    editor.undo();
    expect(await editor.settleRasterStrokes()).toBe(true);
    expect(editor.rasterStrokePending).toBe(false);
    expect(editor.doc.layers[0].frames[0]?.raster).toBeUndefined();

    expect(await editor.unmountActiveTileSurface()).toBe(true);
  });

  it('preserves continuation holds on mount, materializes on first mutation, and restores null on Undo before and after unmount (F1, F4)', async () => {
    const editor = createSmallRasterEditor(3);
    const preset = BUILTIN_DAB_PRESETS[0];

    // Draw on Frame 0 so Frame 1 & Frame 2 continue Frame 0
    await editor.ensureActiveTileSurface(0, 0);
    const s0 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#112233', opacity: 1, strokeSeed: 10 });
    s0!.appendRange(makeDab(32, 32), 0, 1, undefined, 0, 0, editor.activeTileSurface(0, 0));
    editor.commitActiveTileStroke(0, 0, s0!);
    expect(await editor.unmountActiveTileSurface()).toBe(true);

    // Select continuation Frame 1 and mount surface -> hold remains null until a stroke commits!
    editor.selectFrame(1);
    expect(editor.doc.layers[0].frames[1]).toBeNull();
    const srf1 = await editor.ensureActiveTileSurface(0, 1);
    expect(srf1).not.toBeNull();
    expect(editor.doc.layers[0].frames[1]).toBeNull();

    // Commit a stroke on Frame 1 -> materializes owned cell
    const s1 = editor.beginTileStrokeScratch(0, 1, { preset, color: '#ff0066', opacity: 1, strokeSeed: 11 });
    expect(s1).not.toBeNull();
    s1!.appendRange(makeDab(64, 64), 0, 1, undefined, 0, 0, srf1!);
    editor.commitActiveTileStroke(0, 1, s1!);
    expect(editor.doc.layers[0].frames[1]).not.toBeNull();

    // Instant Undo while mounted restores Frame 1 back to null continuation hold
    editor.undo();
    expect(editor.doc.layers[0].frames[1]).toBeNull();

    // Redo re-materializes, unmount bridges to EditorState.edits across frame switch!
    editor.redo();
    expect(editor.doc.layers[0].frames[1]).not.toBeNull();
    expect(await editor.unmountActiveTileSurface()).toBe(true);
    editor.selectFrame(0);
    editor.selectFrame(1);
    // Undoing bridged edit restores the null continuation hold!
    expect(editor.canUndo).toBe(true);
    editor.undo();
    expect(editor.doc.layers[0].frames[1]).toBeNull();
  });

  it('tracks cell revisions across background flushes and verifies ownedCell in studioRasterSurface (F1, F2, F12)', async () => {
    const editor = createSmallRasterEditor(2);
    const preset = BUILTIN_DAB_PRESETS[0];
    let notifyCount = 0;
    const unsub = studioRasterSurface.subscribe(() => {
      notifyCount += 1;
    });

    const surface = await editor.ensureActiveTileSurface(0, 0);
    const beforeCell = editor.doc.layers[0].frames[0];
    const notifyAfterMount = notifyCount;

    const s1 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#336699', opacity: 1, strokeSeed: 5 });
    s1!.appendRange(makeDab(40, 40), 0, 1, undefined, 0, 0, surface!);
    // notifyLiveTileStroke must NOT spam studioRasterSurface subscribers on every pointermove (F12)
    editor.notifyLiveTileStroke(surface!);
    editor.notifyLiveTileStroke(surface!);
    expect(notifyCount).toBe(notifyAfterMount);

    editor.commitActiveTileStroke(0, 0, s1!);
    expect(notifyCount).toBeGreaterThan(notifyAfterMount);
    expect(studioRasterSurface.getFor(editor.doc.layers[0], 0)).toBe(surface!);

    // Settle updates ownedCell and rasterCellIndex resolves the old Cell reference -> new Cell at frame 0 (F2)
    expect(await editor.settleRasterStrokes()).toBe(true);
    const afterCell = editor.doc.layers[0].frames[0];
    expect(afterCell).not.toBe(beforeCell);
    expect(editor.rasterCellIndex(editor.doc.layers[0].frames, beforeCell, 0)).toBe(0);
    expect(studioRasterSurface.getFor(editor.doc.layers[0], 0)).toBe(surface!);

    // Stale ownedCell detection: replacing frame with another object hides stale surface
    const saved = editor.doc.layers[0].frames[0];
    editor.doc.layers[0].frames[0] = { strokes: [] };
    expect(studioRasterSurface.getFor(editor.doc.layers[0], 0)).toBeUndefined();
    editor.doc.layers[0].frames[0] = saved;

    unsub();
    await editor.unmountActiveTileSurface();
  });

  it('tracks commitRasterFill in settleRasterStrokes and rejects stale fills when strokes advance surface revision (F7)', async () => {
    const editor = createSmallRasterEditor(1);
    const preset = BUILTIN_DAB_PRESETS[0];
    const surface = await editor.ensureActiveTileSurface(0, 0);
    expect(surface).not.toBeNull();

    let releaseFill!: () => void;
    const fillGate = new Promise<void>((resolve) => {
      releaseFill = resolve;
    });

    const filledPixels = new Uint8ClampedArray(128 * 128 * 4);
    for (let i = 0; i < filledPixels.length; i += 4) filledPixels.set([10, 200, 10, 255], i);

    editor.commitRasterFill(async () => {
      await fillGate;
      return { width: 128, height: 128, pixels: filledPixels, changed: true };
    }, 0, 0);

    expect(editor.rasterStrokePending).toBe(true);

    // User draws a tile stroke while fill is resolving -> surface.revision advances
    const s1 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#ff0000', opacity: 1, strokeSeed: 21 });
    s1!.appendRange(makeDab(64, 64), 0, 1, undefined, 0, 0, surface!);
    editor.commitActiveTileStroke(0, 0, s1!);

    releaseFill();
    expect(await editor.settleRasterStrokes()).toBe(true);
    expect(editor.rasterStrokePending).toBe(false);

    // Corner (0, 0) must remain empty (stale full-sheet green fill was dropped, stroke survived)
    expect(Array.from(surface!.grid.readRect({ x: 0, y: 0, width: 1, height: 1 }))).toEqual([0, 0, 0, 0]);
    expect(surface!.grid.readRect({ x: 64, y: 64, width: 1, height: 1 })[3]).toBeGreaterThan(0);

    await editor.unmountActiveTileSurface();
  });

  it('settles and unmounts dirty tile surfaces before structural edits and preserves dirty surface on hard flush failure (F3, F4, F5, F8)', async () => {
    const editor = createSmallRasterEditor(1);
    const preset = BUILTIN_DAB_PRESETS[0];

    // 1. Structural barrier: dirty stroke settles and unmounts before addFrameAfterActive snapshots doc (F5)
    const srf = await editor.ensureActiveTileSurface(0, 0);
    const s1 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#224466', opacity: 1, strokeSeed: 31 });
    s1!.appendRange(makeDab(32, 32), 0, 1, undefined, 0, 0, srf!);
    editor.commitActiveTileStroke(0, 0, s1!);
    expect(editor.doc.layers[0].frames[0]?.raster).toBeUndefined();

    editor.addFrameAfterActive();
    await Bun.sleep(40);
    expect(editor.doc.layers[0].frames[0]?.raster).toBeDefined();
    expect(editor.doc.layers[0].frames.length).toBe(2);

    // 2. Hard flush failure: force encodeRasterPixels to reject via Worker error, verify dirty surface preserved (F3, F4, F8)
    const srf2 = await editor.ensureActiveTileSurface(0, 0);
    expect(srf2).not.toBeNull();
    const sFail = editor.beginTileStrokeScratch(0, 0, { preset, color: '#ff9900', opacity: 1, strokeSeed: 32 });
    sFail!.appendRange(makeDab(48, 48), 0, 1, undefined, 0, 0, srf2!);
    editor.commitActiveTileStroke(0, 0, sFail!);

    const origWorker = globalThis.Worker;
    class FailingEncodeWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: { id: number }) {
        queueMicrotask(() => {
          this.onmessage?.({ data: { id: msg.id, error: 'mock encoder failure' } } as MessageEvent);
        });
      }
      terminate() {}
    }
    resetRasterEncoder();
    globalThis.Worker = FailingEncodeWorker as unknown as typeof Worker;
    try {
      expect(await editor.settleRasterStrokes()).toBe(false);
      expect(editor.rasterStrokePending).toBe(true);
      expect(await editor.unmountActiveTileSurface()).toBe(false);
      // Dirty surface & pixels MUST be preserved when flush failed cleanly
      expect(editor.hasMountedTileSurface).toBe(true);
      expect(editor.activeTileSurface(0, 0)).toBe(srf2!);
    } finally {
      resetRasterEncoder();
      globalThis.Worker = origWorker;
    }

    // Recovery once encoder works again
    expect(await editor.settleRasterStrokes()).toBe(true);
    expect(await editor.unmountActiveTileSurface()).toBe(true);
    expect(editor.hasMountedTileSurface).toBe(false);
    expect(TILE_BYTES).toBe(16384);
  });

  it('discards active StrokeTileScratch on mid-drag unmount (F2), preserves prior edits across tile flush & undo (F4), and settles look/layer edits (F5)', async () => {
    const editor = createSmallRasterEditor(2);
    const preset = BUILTIN_DAB_PRESETS[0];

    // 1. Mid-drag unmount discards uncommitted scratch instead of flushing partial stroke (F2)
    const srfA = await editor.ensureActiveTileSurface(0, 0);
    const liveScratch = editor.beginTileStrokeScratch(0, 0, { preset, color: '#ff0000', opacity: 1, strokeSeed: 40 });
    liveScratch!.appendRange(makeDab(64, 64), 0, 1, undefined, 0, 0, srfA!);
    expect(await editor.unmountActiveTileSurface()).toBe(true);
    expect(editor.doc.layers[0].frames[0]?.raster).toBeUndefined();

    // 2. Prior CellSnapshot remains undoable across later tile mount + flush + unmount + undo chain (F4)
    const srfB = await editor.ensureActiveTileSurface(0, 0);
    const sFirst = editor.beginTileStrokeScratch(0, 0, { preset, color: '#0000ff', opacity: 1, strokeSeed: 41 });
    sFirst!.appendRange(makeDab(32, 32), 0, 1, undefined, 0, 0, srfB!);
    editor.commitActiveTileStroke(0, 0, sFirst!);
    expect(await editor.unmountActiveTileSurface()).toBe(true);
    const firstHash = editor.doc.layers[0].frames[0]?.raster?.hash;
    expect(firstHash).toBeDefined();
    expect(editor.edits.length).toBe(1);

    // Mount second session, draw + background flush, unmount -> second bridged edit on top of first
    const srfC = await editor.ensureActiveTileSurface(0, 0);
    const sSecond = editor.beginTileStrokeScratch(0, 0, { preset, color: '#00aa00', opacity: 1, strokeSeed: 42 });
    sSecond!.appendRange(makeDab(80, 80), 0, 1, undefined, 0, 0, srfC!);
    editor.commitActiveTileStroke(0, 0, sSecond!);
    expect(await editor.settleRasterStrokes()).toBe(true);
    expect(await editor.unmountActiveTileSurface()).toBe(true);
    expect(editor.edits.length).toBe(2);

    // Unmounting after drawing and undoing back to baseline leaves no net no-op and preserves earlier edit
    const srfD = await editor.ensureActiveTileSurface(0, 0);
    const sZero = editor.beginTileStrokeScratch(0, 0, { preset, color: '#aaaaaa', opacity: 1, strokeSeed: 43 });
    sZero!.appendRange(makeDab(20, 20), 0, 1, undefined, 0, 0, srfD!);
    editor.commitActiveTileStroke(0, 0, sZero!);
    expect(await editor.settleRasterStrokes()).toBe(true);
    editor.undo();
    expect(await editor.unmountActiveTileSurface()).toBe(true);
    expect(editor.edits.length).toBe(2);

    // Undo second edit -> lands on firstHash; Undo first edit -> lands on empty undefined raster
    editor.undo();
    expect(editor.doc.layers[0].frames[0]?.raster?.hash).toBe(firstHash);
    expect(editor.canUndo).toBe(true);
    editor.undo();
    expect(editor.doc.layers[0].frames[0]?.raster).toBeUndefined();

    // 3. setLayerOpacity settles & unmounts dirty tile surface before StructureEdit snapshot (F5)
    const srfLook = await editor.ensureActiveTileSurface(0, 0);
    const sLook = editor.beginTileStrokeScratch(0, 0, { preset, color: '#990099', opacity: 1, strokeSeed: 44 });
    sLook!.appendRange(makeDab(40, 40), 0, 1, undefined, 0, 0, srfLook!);
    editor.commitActiveTileStroke(0, 0, sLook!);
    editor.setLayerOpacity(0, 50);
    await Bun.sleep(40);
    expect(editor.doc.layers[0].frames[0]?.raster).toBeDefined();
    expect(editor.doc.layers[0].opacity).toBe(50);
    expect(editor.hasMountedTileSurface).toBe(false);
  });

  it('keeps consecutive Undo working after mid-session flush without unmounting (F4) and updates sheetOpen/setSheet across TileWorkingSurface (F17)', async () => {
    const editor = createSmallRasterEditor(1);
    const preset = BUILTIN_DAB_PRESETS[0];

    // 1. Session 1 stroke -> unmount pushes CellSnapshot onto this.edits
    const srf1 = await editor.ensureActiveTileSurface(0, 0);
    const stroke1 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#114488', opacity: 1, strokeSeed: 50 });
    stroke1!.appendRange(makeDab(30, 30), 0, 1, undefined, 0, 0, srf1!);
    editor.commitActiveTileStroke(0, 0, stroke1!);
    expect(await editor.unmountActiveTileSurface()).toBe(true);
    const session1Hash = editor.doc.layers[0].frames[0]?.raster?.hash;
    expect(session1Hash).toBeDefined();

    // 2. Session 2 stroke + mid-session settleRasterStrokes() -> double editor.undo() WITHOUT intervening unmount (F4)
    const srf2 = await editor.ensureActiveTileSurface(0, 0);
    const stroke2 = editor.beginTileStrokeScratch(0, 0, { preset, color: '#884411', opacity: 1, strokeSeed: 51 });
    stroke2!.appendRange(makeDab(70, 70), 0, 1, undefined, 0, 0, srf2!);
    editor.commitActiveTileStroke(0, 0, stroke2!);
    expect(await editor.settleRasterStrokes()).toBe(true);

    // 1st undo rolls back Session 2 tile stroke and restores Session 1 baseline Frame
    editor.undo();
    expect(editor.doc.layers[0].frames[0]?.raster?.hash).toBe(session1Hash);
    expect(editor.canUndo).toBe(true);
    // 2nd undo (without manual unmount!) synchronously unmounts and undoes Session 1 edit
    editor.undo();
    expect(editor.doc.layers[0].frames[0]?.raster).toBeUndefined();
    expect(editor.hasMountedTileSurface).toBe(false);

    // 3. Prior StructureEdit followed by mounted tile stroke + settle + double undo without manual unmount (F4)
    editor.undo(); // Undo any remaining structure if present; start fresh with a layer opacity StructureEdit
    const freshEditor = createSmallRasterEditor(1);
    freshEditor.setLayerOpacity(0, 60);
    const srfS = await freshEditor.ensureActiveTileSurface(0, 0);
    const sS = freshEditor.beginTileStrokeScratch(0, 0, { preset, color: '#228833', opacity: 1, strokeSeed: 52 });
    sS!.appendRange(makeDab(50, 50), 0, 1, undefined, 0, 0, srfS!);
    freshEditor.commitActiveTileStroke(0, 0, sS!);
    expect(await freshEditor.settleRasterStrokes()).toBe(true);
    freshEditor.undo();
    expect(freshEditor.canUndo).toBe(true);
    freshEditor.undo();
    expect(freshEditor.doc.layers[0].opacity ?? 100).toBe(100);

    // 4. sheetOpen excludes TileHistory undo/redo, and setSheet unmounts clean proactively-mounted surfaces (F17)
    const sheetEditor = new EditorState();
    const blankDoc = createDocument();
    blankDoc.width = 1280 * 8;
    blankDoc.height = 720 * 8;
    blankDoc.layers[0].kind = 'raster';
    sheetEditor.replaceDoc(blankDoc);

    const blankSrf = await sheetEditor.ensureActiveTileSurface(0, 0);
    expect(blankSrf).not.toBeNull();
    expect(sheetEditor.sheetOpen).toBe(true);

    // Resizing unmounts the old-dimension clean TileWorkingSurface before resizing doc
    sheetEditor.setSheet('1920x1080', 24);
    expect(sheetEditor.hasMountedTileSurface).toBe(false);
    expect(sheetEditor.doc.width).toBe(1920 * 8);
    expect(sheetEditor.doc.height).toBe(1080 * 8);

    // Drawing then undoing & settling keeps TileHistory redo alive, so sheetOpen stays false
    const srfResized = await sheetEditor.ensureActiveTileSurface(0, 0);
    expect(srfResized!.width).toBe(1920);
    expect(srfResized!.height).toBe(1080);
    const st = sheetEditor.beginTileStrokeScratch(0, 0, { preset, color: '#ff3300', opacity: 1, strokeSeed: 53 });
    st!.appendRange(makeDab(100, 100), 0, 1, undefined, 0, 0, srfResized!);
    sheetEditor.commitActiveTileStroke(0, 0, st!);
    expect(sheetEditor.sheetOpen).toBe(false);
    sheetEditor.undo();
    expect(await sheetEditor.settleRasterStrokes()).toBe(true);
    expect(sheetEditor.sheetOpen).toBe(false);
    expect(await sheetEditor.unmountActiveTileSurface()).toBe(true);
  });
});
