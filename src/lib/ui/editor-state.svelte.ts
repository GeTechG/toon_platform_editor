/**
 * Reactive editor state: Svelte 5 runes over the plain model.
 * Document mutations go through model operations only.
 */

import { sessionErrors } from './error-log';
import { AudioTrackState } from '../audio/state.svelte';
import type { DraftState } from '../draft/store';
import { keepRasterAsset, readRasterAsset, withRasterStorage } from '../draft/raster-store';
import { hashRasterBytes } from '../format/project';
import { rasterSheetSize } from '../format/studio-document';
import {
  bakeRasterSelection, copyRasterSelection, prepareRasterSelection, renderRasterSelection,
  type RasterPiece, type RasterSelection,
} from '../render/raster-selection';
import { encodeRasterPixels } from '../render/raster-encode';
import { seedDecodedRaster } from '../render/raster-images';
import { RasterFlushCoordinator, type ActiveTileFlushTarget } from '../render/raster-flush-coordinator';
import { TileHistory } from '../render/raster-tile-history';
import {
  applyFillToSurface,
  applyGeometryStrokeToSurface,
  applySelectionTransformToSurface,
  prepareRasterSelectionFromSurface,
} from '../render/raster-tile-ops';
import { StrokeTileScratch, type StrokeTileScratchOptions } from '../render/raster-tile-stroke';
import { TileWorkingSurface } from '../render/raster-tile-surface';
import { studioRasterSurface } from '../render/studio-raster-surface';
import type { ActiveRasterSurfaceView } from '../render/frame-compose';
import { rasterReferenceStackKey } from '../render/raster-handoff';
import { rasterizeLayerMerge } from '../render/raster-layer-merge';
import type { BlendMode, Cell, Frame, Layer, RasterCel, Stroke, ToonDocument } from '../format/types';
import { cellHasInk, keyOf, resolveCell } from '../model/cells';
import { mergeLayerDown, planLayerMerge } from '../model/layer-merge';
import {
  isRasterStrokeTool,
  paintRasterPixels,
  RasterMemoryLimitError,
  type DabStrokeCommitPayload,
} from '../render/raster-paint';
import {
  RasterWriteQueue,
  type RasterFillJobPayload,
  type RasterFillTarget,
  type RasterQueueJob,
} from '../render/raster-queue';
import type { PendingRasterOp } from '../render/raster-pending-ops';
import { DEFAULT_RASTER_BRUSH_ID, DEFAULT_SMUDGE_BRUSH_ID, rasterBrushes } from '../raster-brushes/builtins';
import type { BrushPackCatalogEntry } from '../raster-brushes/catalog';
import { BrushImportWorkerClient } from '../raster-brushes/import/import-client';
import {
  exportToonbrushPack,
  installImportedBrushes as persistImportedBrushes,
  type InstallImportedBrushesResult,
} from '../raster-brushes/import/toonbrush';
import type {
  BrushImportAnalysis,
  BrushImportOptions,
  ImportBrushItem,
  ImportFileInput,
  ImportedAsset,
} from '../raster-brushes/import/types';
import {
  analyzeCatalogBrushPack as analyzeCatalogPack,
  deleteUserRasterBrush as deleteBrushAsUser,
  duplicateRasterBrushAsUser as duplicateBrushAsUser,
  installCatalogBrushPack as commitCatalogPack,
  removeCatalogBrushPack as removeCatalogPack,
  renameUserRasterBrush as renameBrushAsUser,
  type BrushPackAnalyzeResult,
  type BrushPackCommitResult,
} from '../raster-brushes/pack-install';
import { RasterBrushPinTracker, type PinnedRasterStroke } from '../raster-brushes/pinning';
import type { DabRasterBrushEntry, RasterBrushEntry } from '../raster-brushes/registry';
import { referencedAssetHashes, type RasterBrushPresetBodyV1, type StoredRasterBrushPreset } from '../raster-brushes/schema';
import {
  collectUnusedBrushAssets,
  hashBrushAssetBytes,
  listInstalledBrushPacks as loadInstalledBrushPacks,
  readBrushAsset,
  subscribeBrushStoreChanges,
  type StoredBrushAsset,
  type StoredBrushPack,
} from '../raster-brushes/store';
import {
  isDabEntryCompatibleWithTool,
  isNonBrushRasterTool,
  isLegacyBuiltinBlurBrush,
  mapGeometryToolSelection,
  nextPendingHydratedPreferredTool,
  planHydratedRasterBrushActivation,
  planRasterBrushActivation,
  planRasterBrushFormActivation,
  planRestoredRasterBrush,
  rememberRasterBrushSelection,
  resolveLayerSwitchRasterBrush,
  resolveRestoredRasterBrushId,
  syncRasterBrushForBrushType,
  syncRasterBrushForToolChange,
  type RasterBrushToolMemory,
} from '../raster-brushes/selection';
import type { DabTipPixels } from '../raster-brushes/renderer';
import { RasterTipResolver, type ResolvedTipState } from '../raster-brushes/tip-resolver';
import { cellSize } from './thumb-size';
import { zoomBy } from './strip-window';
import {
  DEFAULT_BRUSH_COLOR,
  DEFAULT_FILL_COLOR,
  MAX_FRAMES,
  MAX_LAYERS,
  MAX_DOCUMENT_WEIGHT,
  CANVAS_LOGICAL_HEIGHT,
  CANVAS_LOGICAL_WIDTH,
  FIXED_POINT_SCALE,
  ONION_SKIN_ALPHAS,
} from '../format/constants';
import {
  addLayer,
  pasteNeedsConfirm,
  renameLayer,
  addStroke,
  copyCells,
  createDocument,
  frameCount,
  frameFits,
  documentWeight,
  mergeCells,
  copyFrames,
  moveLayer,
  removeFrame,
  removeLastStroke,
  removeLayer,
  replaceCells,
  replaceRasterCel,
  replaceStrokes,
  sameRasterCel,
  LayerContentError,
  internTool,
  pressureOf,
  mirrorCell,
  markReach,
  setFrameRate,
  setLayerHidden,
  setLayerOpacity,
  setLayerBlend,
  type CellBuffer,
  type CellRange,
  type ResolvedStroke,
} from '../model/operations';
import {
  clearLayerKeyframes,
  cloneKeyframe,
  compensatePivotMove,
  evaluateLayerKeyframes,
  findKeyframe,
  governingKeyframeTick,
  hasKeyframe,
  IDENTITY_KEYFRAME,
  keyframeFromEvaluated,
  moveLayerKeyframe,
  nextKeyframeTick,
  prevKeyframeTick,
  removeLayerKeyframe,
  setKeyframeEase,
  setLayerKeyframe,
  type EvaluatedKeyframe,
} from '../model/keyframes';
import type { KeyframeEase, LayerKeyframe } from '../format/types';
import {
  exposurePack,
  moveExposurePack,
  type ExposurePack,
  placeCells,
  cellsFit,
  deleteCell,
  deleteCells,
  drawingsPast,
  exposureRange,
  resizeExposure,
  keyColumns,
  nextIsDrawing,
  putAfter,
  putBefore,
  setFilmLength,
  type Shift,
} from '../model/exposure';
import {
  activeFrameAfterRemove,
  activeLayerAfterMove,
  columnSelection,
  framesToCarry,
  activeLayerAfterRemove,
  clampPlayerFps,
  onionHistoryLayers,
  onionLayers,
  onionSideLayers,
  onionByDrawings,
  onionSkinVisible,
  scaleMenuVisible,
  SCALE_MENU_MS,
  keepsSelection,
  newLayerIndex,
  pasteTargetFromSelection,
  copiedMarks,
  isMarked,
  isFrameMarked,
  pushVisited,
  shiftVisited,
  rangeSelection,
  toggleLayerInSelection,
  type CellSelection,
  type OnionLayer,
  type OnionSettings,
  type OnionSide,
  type PickSource,
  frameMenuKey,
  deleteReach,
  columnsToKey,
  MENU_COMMANDS,
  type FrameMenuAction,
} from './frame-selection';
import {
  addPaletteColor,
  exportPalettes,
  importPalettes,
  loadPalette,
  loadSavedPalettes,
  mergePalettes,
  removePaletteColor,
  savePalette,
  saveSavedPalettes,
  stealPalette,
  uniqueColours,
  withSavedPalette,
  type SavedPalette,
} from './color-palette';
import { IDENTITY_VIEW, clampPan, fitView, rotateAt, zoomAt, type Stage, type Viewport2D } from './viewport';
import { resizeSheet, sheetOpen } from './sheet-size';
import { parseColourInput } from './color-model';
import { LAYER_TAGS, defaultLayerColors, normalizeLayerColors } from './layer-colors';
import { deskAfter, editRefusal, normalizeLayerLocks } from './layer-locks';
import { filmTiming, type FilmTiming } from '../model/timing';
import { dropCells, placeBlock, repoint, restorableBlock, restoreStructure, structureIntact, takeStructure, type StructureSnapshot } from './structure-undo';
import { eraseStrokes, strokesChanged } from '../tools/mega-eraser';
import { MagnetSession } from '../tools/magnet';
import type { Ruler } from '../tools/ruler';
import type { LassoCut, SelectionAdjustment, SelectionMode, TransformSession } from '../tools/lasso';
import { copyPart, eraseSelected, pastePart, type CopiedPart } from '../tools/selection-clipboard';
import {
  EMPTY_TRANSFORM,
  lassoCut,
  nudged,
  samePlacement,
  sameSession,
  selectionBounds,
  selectionLoopBounds,
  sessionMatrix,
} from '../tools/lasso';
import { bakeTransform, writeTransform } from '../tools/bake-transform';
import type { Box } from '../model/geom';
import { applyMatrix } from '../model/geom';
import { editCells, makeHost } from '../plugins/host';
import { isHelpTool, plugins } from '../plugins';
import type { PluginBrush } from '../plugins/contract';
import { toonopRules } from '../tools/brush';
import type { StrokeRules } from '../tools/profiles';
import { DEFAULT_STABILIZER_STRENGTH, MAX_STABILIZER_PERCENT } from '../tools/stabilizer';
import { compareVersions, readCatalog, reviewed, type CatalogEntry } from '../plugins/catalog';
import { installFromCatalog, installFromFile, loadInstalled, sessionPlugins, updateInstalled } from '../plugins/install';
import { listInstalled, removeInstalled } from '../plugins/store';
import { brushOfType, type BrushType } from '../plugins/brush-types';
import type { PluginHost, PluginStroke } from '../plugins/contract';

interface LassoOutline {
  loop: readonly number[];
  adjustments: readonly SelectionAdjustment[];
}

/** An open transform: the cells the lasso took and how far they have been moved. */
export interface TransformState {
  /** Layers whose whole cell at the active frame is selected. */
  layers: number[];
  /** Bounds of the selection when it was made — the frame the handles sit on. */
  box: Box;
  session: TransformSession;
  widthWithScale: boolean;
  /** What a loop took of each of `layers`; absent — their whole cells. */
  picked?: LassoCut[];
  outline?: LassoOutline;
  raster?: RasterSelection;
  /** The picked pieces are a paste, not in the document yet: Enter writes them unmoved too. */
  pasted?: boolean;
  /** Steps inside the session, oldest first — the window's own undo. */
  past: TransformSession[];
  future: TransformSession[];
}
import {
  brushCeiling,
  nudgeBrushSize,
  resolveToolSelection,
  toolAfterColorChange,
  toolAfterHelp,
  type UxProfile,
} from './ux-profile';
import {
  currentName,
  exportWorkspace,
  importWorkspaces,
  workspaceConflicts,
  loadWorkspaces,
  saveWorkspaces,
  withWorkspace,
  workspaceName,
  type Workspace,
} from './workspaces';
import {
  anyToolVisible,
  addPanelItem,
  hidePanelItem,
  isRasterTool,
  movePanelItem,
  normalizePanels,
  panelsForLayer,
  switchToolForLayerKind,
  toolSpec,
  visibleTools,
  toolKeyList,
  toolOrder,
  panelItemVisible,
  showPanelItem,
  samePanels,
  slotOf,
  slotRow,
  type PanelLayout,
  type PanelSlot,
} from './panels';
import { withoutLetterKeys } from './key-owner';
import {
  assignChord,
  buildKeymap,
  chordAria,
  chordLabel,
  isBare,
  removeChord,
  resetCommand,
  rewriteHint,
  studioCommands,
  toolCommand,
  type Chord,
} from './keymap';
import {
  DEFAULT_PRESET,
  DEFAULT_DRAWING_UI_CONFIG,
  BRUSH_PACK_CATALOG,
  BRUSH_TOOLS,
  brushToolOf,
  copyBrushes,
  FALLBACK_BRUSH,
  brushUsesSmoothing,
  brushFromStore,
  widthRange,
  defaultBrushOf,
  DEFAULT_SETTINGS,
  loadUiConfig,
  MAGNET_RADIUS_MAX,
  MAGNET_RADIUS_MIN,
  presetBrushType,
  presetDefaultBrush,
  presetExists,
  presetPanels,
  presets,
  presetUx,
  saveUiConfig,
  PANEL_HEIGHT_MAX,
  PANEL_HEIGHT_MIN,
  SIDE_WIDTH_MAX,
  SIDE_WIDTH_MIN,
  type BrushToolId,
  type DabOverride,
  type DabOverrides,
  type DefaultLayerKind,
  type EditorSettings,
  type SideId,
  type BrushRecord,
} from './presets';
import type { RenderBackendStatus } from '../render/webgl/probe';
import { t } from '../i18n';
import { formatLimitHint } from './format-limit';
import { whenYes, type Answer } from './ask';

/**
 * A tool is whatever the register has (plugins/registry.ts), so this is an id
 * rather than a closed union: the editor asks the register for a tool's
 * traits instead of reading them off its name.
 */
export type Tool = string;

function cloneDabOverrides(source: DabOverrides | undefined): DabOverrides {
  if (!source) return {};
  return Object.fromEntries(Object.entries(source).map(([id, ov]) => [id, { ...ov }]));
}

/**
 * Steps kept inside one transform session. A drag writes one per pointermove,
 * so this is a ring, not a full history — enough to walk back out of a bad
 * rotation, bounded so a long drag cannot grow without end.
 */
const TRANSFORM_HISTORY_LIMIT = 100;
/** Block edits kept for undo; each holds a copy of the cells it wrote. */
const EDIT_HISTORY_LIMIT = 100;

/** Whether two stroke lists hold the same marks: tools, points and pressure. */
function sameStrokes(a: readonly Stroke[], b: readonly Stroke[]): boolean {
  const same = (x: readonly number[] | undefined, y: readonly number[] | undefined) =>
    (x?.length ?? 0) === (y?.length ?? 0) && (x ?? []).every((v, i) => v === y![i]);
  return a.length === b.length && a.every((stroke, i) => stroke.tool_id === b[i].tool_id
    && same(stroke.points, b[i].points) && same(stroke.pressure, b[i].pressure));
}

/** One cell of a block edit, as it was before the edit ran. */
interface CellSnapshot {
  /** The cell object the edit produced — identity is how undo knows it is untouched. */
  cell: Frame;
  /**
   * The cell object the edit was made over: what an older step knows it by.
   * `null` — a continuation, which undo gives back as one.
   */
  was: Cell;
  layer: number;
  frame: number;
  /** What the cell held before. Tool ids stay valid: the tool table only grows. */
  strokes: Stroke[];
  raster?: RasterCel;
  /** Stroke count the edit left behind. */
  after: number;
  /** The stroke it left on top (structure-undo.ts `EditedCell.last`). */
  last?: Stroke;
}

export type { RasterFillTarget, RasterFillJobPayload };
type RasterStrokeJob = RasterQueueJob;

interface RasterRedo {
  snapshots: CellSnapshot[];
  restored: Cell[];
}

interface PendingRasterRedo {
  row: Layer;
  frame: number;
  cell: Cell;
  payload: { dab: DabStrokeCommitPayload } | { stroke: ResolvedStroke };
  releasePin?: () => void;
}

/** A frame or layer delete, as undo puts it back: the shape and what the studio pointed at. */
interface StructureEdit {
  snap: StructureSnapshot;
  layerColors: number[];
  layerLocks: boolean[];
  activeFrame: number;
  activeLayer: number;
  /** A layer move: where the layer stood and where it went (the reader is told). */
  moved?: { from: number; to: number };
  /** A frame move or a Ctrl+drag copy: one drag's steps fold into it. */
  framesMoved?: true;
  /** A change of a layer's opacity or blend mode: one drag of the slider folds into it. */
  looked?: true;
  /** The block that was selected, for a carry taken back unfiled. */
  selection?: CellSelection;
  /** The onion's history of visited frames, for a carry taken back or laid again. */
  visited?: number[];
  /** What redo puts back after undo — a move only splices, so its shape is enough. */
  redo?: StructureEdit;
}

/** Whether the document stands exactly as the snapshot took it: every layer's cells, by identity. */
function sameShape(snap: StructureSnapshot, doc: ToonDocument): boolean {
  return snap.frames.length === doc.layers.length && snap.frames.every((frames, l) => frames.length === doc.layers[l].frames.length
    && frames.every((cell, i) => cell === doc.layers[l].frames[i]));
}

/** The shift window's answer: which cells make way, and whether to stop asking. */
export interface ShiftAnswer {
  shift: Shift;
  remember: boolean;
}

export class EditorState {
  /** The one soundtrack: file, credits, envelope for the strip, playback. */
  readonly audio = new AudioTrackState();
  tool = $state<Tool>('pencil');
  /** What was drawing before a help tool (pipette, hand, lasso, distort) took over. */
  previousDrawingTool = $state<Tool>('pencil');
  /**
   * Which brush of the tool in hand draws: the everyday one, the oldschool
   * pen that commits a wobbly closed contour, or the multator line. Session
   * state, like the tool — a preset only says what it opens with.
   */
  brushType = $state<BrushType>('normal');
  /** Active raster brush ID from `RasterBrushRegistry` on raster layers. */
  rasterBrushId = $state<string>(DEFAULT_RASTER_BRUSH_ID);
  /** Last explicitly chosen layer kind for new layers and new blank documents. */
  defaultLayerKind = $state<DefaultLayerKind>('vector');
  /** Reactive bump whenever `RasterBrushRegistry` entries change. */
  rasterBrushesVersion = $state(0);
  /** Reactive bump whenever decoded bitmap/pipe tips change. */
  rasterTipsVersion = $state(0);
  /** Session-level quick slider overrides per dab preset ID. */
  private paintDabOverrides = $state<DabOverrides>({});
  private smudgeDabOverrides = $state<DabOverrides>({});
  private geometryStabilizers = $state<Record<string, number>>({});
  private rasterBrushMemory: RasterBrushToolMemory = {
    lastPaintId: DEFAULT_RASTER_BRUSH_ID,
    lastEraseId: 'geometry:eraser',
  };
  private pendingHydratedBrushId: string | null = null;
  private pendingHydratedFallbackTool: Tool | null = null;
  private pendingHydratedPreferredTool: Tool | null = null;
  private pluginsLoaded = false;
  private syncingRasterBrush = false;
  private readonly rasterTipResolver = new RasterTipResolver({
    readPluginAsset: (hash) => plugins.rasterBrushAsset(hash),
    onChange: () => {
      this.rasterTipsVersion += 1;
      this.rasterBrushesVersion += 1;
    },
  });
  private readonly brushImportClient = new BrushImportWorkerClient();
  private readonly brushPins = new RasterBrushPinTracker();
  /**
   * Whether the mega-eraser has already warned this session. Session state,
   * not a setting: the reference warns again in the next tab.
   */
  megaEraserWarned = $state(false);
  /** The bucket's warning came up this session (or was due and is muted). */
  fillWarned = $state(false);
  transform = $state.raw<TransformState | null>(null);
  selectionMode = $state<SelectionMode>('freehand');
  private lassoAdjustment = $state.raw<{
    session: TransformSession;
    operation: SelectionAdjustment['operation'];
  } | null>(null);
  rasterSelectionLoading = $state(false);
  private rasterSelectionSequence = 0;
  private rasterSelectionWrite: Promise<void> | null = null;
  /**
   * A line the canvas shows in its live hint: why a tool did nothing. A fresh
   * object each time, so the same reason twice is said twice.
   */
  canvasHint = $state<{ text: string } | null>(null);
  /**
   * A canvas gesture holds the pointer (stroke, eraser, handle, tool drag).
   * The editor keys wait meanwhile: a frame deleted or undone under the hand
   * left the gesture writing into a cell that was no longer there.
   */
  gestureHeld = false;
  /**
   * A pen has touched the canvas this session: from then on a finger only
   * pans and pinches, never draws (palm rejection, as in Procreate).
   */
  penSeen = false;
  /** Reference checkbox: the stroke width follows the scale. Sticky across selections. */
  transformWidthWithScale = $state(false);
  /** The live gesture of a tool that brought its own (plugins): the cells as they were on press. */
  private pluginGesture: { snapshots: CellSnapshot[]; wrote: boolean } | null = null;
  /** The magnet's drag: its unrounded points, over the cells the gesture snapshotted. */
  private magnet: MagnetSession | null = null;
  /**
   * Bumped whenever the register changed. The register is plain data outside
   * the runes (it is read by pure tests), so this is what tells the rail and
   * the settings list that there is something new to draw.
   */
  pluginsVersion = $state(0);
  /**
   * An update is downloading: the editor is locked behind it. Up only while
   * something is actually coming down the wire — a check that finds nothing
   * new is not something anyone should notice.
   */
  updating = $state(false);
  /** The window a tool opened over the canvas; it goes when the tool is left. */
  pluginWindow = $state<{ title: string; el: HTMLElement } | null>(null);
  /**
   * The reference's settings window, persisted with the rest of the UI config.
   * Everything here applies the moment it changes.
   */
  settings = $state<EditorSettings>({ ...DEFAULT_SETTINGS });
  /** Active studio canvas backend and why it was picked; updated by CanvasView. */
  renderBackend = $state<RenderBackendStatus>({
    active: 'canvas2d',
    reason: 'disabled',
    isSoftwareBrowser: false,
  });
  /**
   * Reference "paranoid mode": instead of applying an unfinished transform on
   * the way out, block the move until it is applied or dropped.
   */
  get transformLock(): boolean {
    return this.settings.lockTransform;
  }
  /**
   * The document, held as a value. `$state` would proxy it all the way down —
   * a signal per layer, per frame, per stroke and per coordinate — and the
   * render path reads those coordinates thousands of times a frame, at 35× the
   * cost of a plain array. So the holder is raw, and every write goes through
   * `#write`, which replaces it: that replacement is what the canvas, the
   * thumbnails and the autosave hear.
   */
  doc = $state.raw(createDocument());
  /**
   * Counts the documents put in place of the drawing. The strip listens to
   * the film's shape, not to every write, and a draft of the same size opened
   * on the same active cell has no other way to say it is another film.
   */
  docOpens = $state(0);
  /** The mult's weight as a share of the publish budget; over 1 it cannot be sent. */
  budgetShare = $derived(documentWeight(this.doc) / MAX_DOCUMENT_WEIGHT);
  activeFrame = $state(0);
  /** Layer the next stroke goes into; UI state, not part of the document. */
  activeLayer = $state(0);
  playing = $state(false);
  /** Studio editing mode: `'draw'` (untransformed sheet, drawing tools) vs `'animate'` (layer keyframes, no drawing). */
  mode = $state<'draw' | 'animate'>('draw');
  /** Automatically insert/update a keyframe on `activeFrame` when editing layer transforms in Animate mode. */
  autoKey = $state(true);
  /** Preserve X/Y scale ratio while editing scale fields in LayerTransformMenu. */
  layerTransformLockAspect = $state(false);
  /** Copied layer keyframe for timeline paste. */
  keyframeClipboard = $state<LayerKeyframe | null>(null);
  layerMergePending = $state(false);
  /** Frame shown while playback is running. */
  playbackFrame = $state(0);
  /**
   * The canvas a brush measures on when it named none of its own — the
   * preset's. Nothing else hangs on it: how the canvas is rasterised and what
   * Alt+S saves belong to the UX profile, and a width belongs to the brush.
   */
  defaultBrush = $state<string>(presetDefaultBrush(DEFAULT_PRESET));
  /**
   * Width, smoothing and minimum per brush: picking a tool puts its own
   * numbers back in the sliders. A record appears the first time a slider
   * moves for that tool; until then the brush's own defaults stand.
   */
  byTool = $state<Record<BrushToolId, BrushRecord>>({});
  brushColor = $state(DEFAULT_BRUSH_COLOR);
  /** Second color: the feather fills with it, the pipette takes it on right-click. */
  fillColor = $state(DEFAULT_FILL_COLOR);
  /** Onion-skin toggle; ignored during playback. */
  onionSkin = $state(true);
  /**
   * Frames the user has *left* — Tonio's onion is built from these, so the
   * ghosts trail the cursor. Empty on open: one frame change leaves one ghost.
   */
  visitedFrames = $state<number[]>([]);
  /** Saved color grid (Tonio preset); persisted separately from the UI config. */
  palette = $state<string[]>(loadPalette());
  /** Cell a full grid overwrites next (reference AddColourToPalette's ring). */
  paletteCursor = $state(0);
  /**
   * A hand is on a thickness slider off the canvas (the sidebar's): the canvas
   * shows the size as a ring in the middle of the stage while it is.
   */
  sizeShown = $state(false);
  /**
   * Errors the session has seen, for Alt+L (`bundle:11407-11409`). Capped, so
   * a loop that throws every frame cannot grow the tab out of memory.
   */
  /** The page's error log (error-log.ts), shared by every editor on it. */
  readonly errorLog: string[] = sessionErrors.lines;
  /** Reference `toonio_saved_palettes`: named snapshots of the grid. */
  savedPalettes = $state<SavedPalette[]>(loadSavedPalettes());
  /** The host's palette for the time being (a holiday's): offered, never stored. */
  seasonPalette = $state<SavedPalette | null>(null);
  /** Canvas zoom and pan; view state only, never part of the document. */
  view = $state<Viewport2D>({ ...IDENTITY_VIEW });
  /**
   * The worktable in CSS px — the workspace and the sheet lying on it, kept
   * current by CanvasView. Zoom and pan clamp against it.
   */
  stage = $state<Stage>({
    width: CANVAS_LOGICAL_WIDTH,
    height: CANVAS_LOGICAL_HEIGHT,
    sheetWidth: CANVAS_LOGICAL_WIDTH,
    sheetHeight: CANVAS_LOGICAL_HEIGHT,
  });
  /**
   * Where the cursor last was over the canvas, CSS px. The reference zooms
   * its buttons, slider and `+`/`-` around that point rather than the middle
   * of the canvas, so the place being worked on stays under the hand.
   */
  lastScalePivot = $state<{ x: number; y: number } | null>(null);
  /** When the zoom window stops showing itself after a wheel zoom, ms epoch. */
  scaleMenuUntil = $state(0);
  private scaleMenuTimer = 0;
  /**
   * Cell contents captured before a block edit — a mega-eraser cut, a paste,
   * a merge — newest last, one entry per undoable operation. `after` is the
   * stroke count the edit left behind, so a stroke drawn on top is undone
   * first and the snapshot only comes back when the cells are in the state
   * the edit produced.
   */
  edits = $state.raw<(CellSnapshot[] | StructureEdit)[]>([]);
  /** Strokes taken off by undo, newest last — what redo puts back. */
  undone = $state.raw<{ cell: Cell; stroke: Stroke; at?: { layer: number; frame: number } }[]>([]);
  /** A layer move undo took back, with the shape undo left — redo offers it while that stands. */
  redoStructure = $state.raw<{ edit: StructureEdit; back: StructureSnapshot } | null>(null);
  private rasterRedo = $state.raw<RasterRedo[]>([]);
  private pendingRasterRedo = $state.raw<PendingRasterRedo[]>([]);
  private rasterJobs = $state.raw<readonly RasterStrokeJob[]>([]);
  /** Reactive counter bumped on active `TileWorkingSurface` updates (mount, stroke, undo/redo, unmount). */
  tileSurfaceVersion = $state(0);
  private tileSurfaceDirty = $state(false);
  private pendingTileFills = $state(0);
  private pendingTileHistoryOp = $state.raw<Promise<void> | null>(null);
  private tileFillChain: Promise<void> = Promise.resolve();
  private tileCellRevisions = new WeakMap<NonNullable<Cell>, NonNullable<Cell>>();
  private readonly activeTileScratches = new Set<StrokeTileScratch>();
  private activeTileState: {
    target: ActiveTileFlushTarget;
    history: TileHistory;
    wasContinuation: boolean;
    mountBaseline: CellSnapshot;
    hasMutated: boolean;
    lastFlushed?: { hash: string; blob: Blob };
  } | null = null;
  private tileMountPromise: Promise<TileWorkingSurface | null> | null = null;
  private tileMountKey = '';
  private tileUnmountPromise = $state.raw<Promise<boolean> | null>(null);
  /** True while at least one committed raster cel is held session-only in memory pending IDB flush. */
  hasSessionOnlyRasterAssets = $state(false);
  /** Display handoff hook invoked synchronously right after a raster job commits to `doc`. */
  onRasterJobCommitted: ((row: Layer, frame: number, newCel: RasterCel | undefined, op: PendingRasterOp) => void) | null = null;
  private syncTileDirtyFlag(): void {
    this.tileSurfaceDirty = this.tileFlush.dirty || this.tileFlush.flushing;
  }
  private repointCellAcrossEdits(prevCell: Cell, nextCell: Cell, layer: number, frame: number): void {
    if (!prevCell || !nextCell || prevCell === nextCell) return;
    // Keep prior `this.edits` snapshots anchored to their original baseline cell so bridging
    // `mountBaseline` on unmount/undo never skips or corrupts earlier CellSnapshot/StructureEdits.
    this.tileCellRevisions.set(prevCell, nextCell);
    if (this.pendingRasterRedo.length > 0) {
      const row = this.doc.layers[layer];
      this.pendingRasterRedo = this.pendingRasterRedo.map((entry) =>
        entry.row === row && entry.frame === frame && entry.cell === prevCell
          ? { ...entry, cell: nextCell }
          : entry);
    }
    if (this.rasterRedo.length > 0) {
      this.rasterRedo = this.rasterRedo.map((entry) => ({
        snapshots: entry.snapshots,
        restored: entry.restored.map((c) => (c === prevCell ? nextCell : c)),
      }));
    }
  }
  private readonly tileFlush = new RasterFlushCoordinator({
    target: () => this.activeTileState?.target ?? null,
    doc: () => this.doc,
    keepAsset: async (hash, blob) => await keepRasterAsset(hash, blob),
    withStorage: withRasterStorage,
    applyCel: (layer, at, cel, durable) => {
      const row = this.doc.layers[layer];
      const prevCell = row.frames[at];
      this.#write((doc) => replaceRasterCel(doc, layer, at, cel));
      const nextCell = this.doc.layers[layer].frames[at];
      this.repointCellAcrossEdits(prevCell, nextCell, layer, at);
      if (this.activeTileState && this.activeTileState.target.row === row) {
        this.activeTileState.target.ownedCell = nextCell;
        if (studioRasterSurface.current?.surface === this.activeTileState.target.surface) {
          studioRasterSurface.current = {
            ...studioRasterSurface.current,
            ownedCell: nextCell,
          };
        }
      }
      this.syncTileDirtyFlag();
      if (!durable) {
        this.hasSessionOnlyRasterAssets = true;
        this.canvasHint = { text: t('canvas.raster_storage') };
      }
    },
    onSessionOnly: () => {
      this.hasSessionOnlyRasterAssets = true;
      this.canvasHint = { text: t('canvas.raster_storage') };
    },
    onFlushed: (cel, _revision, _durable, blob) => {
      if (this.activeTileState) {
        this.activeTileState.lastFlushed = cel && blob ? { hash: cel.hash, blob } : undefined;
      }
      this.syncTileDirtyFlag();
    },
    onSettled: () => {
      this.syncTileDirtyFlag();
    },
    onError: (err) => {
      this.syncTileDirtyFlag();
      console.warn('raster tile flush failed:', err);
      this.canvasHint = {
        text: err instanceof RasterMemoryLimitError
          ? t('canvas.raster_memory_limit')
          : t('canvas.raster_unavailable'),
      };
    },
  });
  private readonly rasterQueue = new RasterWriteQueue({
    doc: () => this.doc,
    keepAsset: keepRasterAsset,
    withStorage: withRasterStorage,
    applyCel: (layer, at, cel, durable) => {
      const row = this.doc.layers[layer];
      const prevCell = row.frames[at];
      const snapshots = this.snapshotCells({ layers: [layer], frames: [at] });
      this.#write((doc) => replaceRasterCel(doc, layer, at, cel));
      const nextCell = this.doc.layers[layer].frames[at];
      if (this.activeTileState && this.activeTileState.target.row === row) {
        // Legacy raster queue commit replaced the active cel: drop any stale/orphaned surface so it remounts cleanly.
        this.disposeTileSurfaceImmediate();
      }
      if (this.pendingRasterRedo.length > 0) {
        this.pendingRasterRedo = this.pendingRasterRedo.map((entry) =>
          entry.row === row && entry.frame === at && entry.cell === prevCell
            ? { ...entry, cell: nextCell }
            : entry);
      }
      this.pushEdit(snapshots, true);
      if (!durable) {
        this.hasSessionOnlyRasterAssets = true;
        this.canvasHint = { text: t('canvas.raster_storage') };
      }
    },
    onCommitted: (row, at, newCel, op) => {
      this.onRasterJobCommitted?.(row, at, newCel, op);
    },
    onJobsChange: (jobs) => {
      this.rasterJobs = jobs;
    },
    onRejected: () => {
      this.canvasHint = { text: t('canvas.raster_unavailable') };
    },
    onError: (err) => {
      console.warn('raster edit could not be finished:', err);
      this.canvasHint = {
        text: err instanceof RasterMemoryLimitError
          ? t('canvas.raster_memory_limit')
          : t('canvas.raster_unavailable'),
      };
    },
  });
  private lastVectorTool: Tool = 'pencil';
  private lastRasterTool: Tool | null = null;
  private timelineRevision = 0;
  /** A move undo or redo made: where the layer is now, for the panel to say (a fresh object each time). */
  layerMoved = $state.raw<{ layer: number } | null>(null);
  /** Timeline cells the user has selected; a plain click leaves one. */
  selection = $state<CellSelection>({ frames: [0], layers: [0] });
  /** Clipboard for the timeline block copy/paste, deep-copied on copy. */
  copiedCells = $state.raw<CellBuffer | null>(null);
  /**
   * The other thing the clipboard may hold: a part of a frame copied out of an
   * open selection. One clipboard — a copy of either empties the other.
   */
  copiedPart = $state.raw<CopiedPart | null>(null);
  copiedRasterPart = $state.raw<RasterPiece | null>(null);
  /**
   * The cells the buffer was taken from, by identity, so the mark follows
   * them through inserts, deletes and layer moves; a cell drawn into leaves.
   */
  copiedMarks = $state.raw<ReadonlySet<Frame>>(new Set());
  /**
   * Names the next new layer takes (reference `layerIterator`): a running
   * count for the session, seeded from the open document so the first new
   * layer of a three-layer drawing is «Слой 4». Not stored in the document.
   */
  layerCounter = $state(1);
  /**
   * The colour tag of each layer, one entry per layer, bottom-up like
   * `doc.layers`. Session state: the format has no field for it, so it travels
   * in the draft record and not in a published document.
   */
  layerColors = $state<number[]>(defaultLayerColors(1));
  /**
   * Which layers are locked against new edits, bottom-up like `doc.layers`.
   * A habit of the desk (layer-locks.ts): it travels in the draft beside the
   * colour tags and never in the toon.
   */
  layerLocks = $state<boolean[]>([false]);
  /**
   * Studio bottom-panel height in CSS px (persisted), set by dragging the
   * divider on its top edge. The timeline is the row that grows with it.
   */
  panelHeight = $state<number | null>(DEFAULT_DRAWING_UI_CONFIG.panelHeight);
  /**
   * The two studio side columns (persisted): the width each was dragged to,
   * and whether it is folded away to its arrow strip.
   */
  sides = $state(structuredClone(DEFAULT_DRAWING_UI_CONFIG.sides));
  /** The bottom bar folded away to its strip (persisted). */
  panelCollapsed = $state(DEFAULT_DRAWING_UI_CONFIG.panelCollapsed);
  /**
   * Which swatch the pipette fills. A plain pick arms the outline; the right
   * button on the palette's pipette arms the fill (`bundle:7009-7016`), and
   * the right button on the canvas still overrides it for one click.
   */
  pipetteTarget = $state<'outline' | 'fill'>('outline');
  /** Where the pipette reads from; Alt overrides it for one click. */
  pickSource = $state<PickSource>(DEFAULT_DRAWING_UI_CONFIG.pickSource);
  /**
   * Whether the full color picker is expanded (M hotkey). With a quick
   * palette (Multator) the collapsed state shows its two swatches; without
   * one, collapsed simply hides the picker.
   */
  paletteExpanded = $state(true);
  /**
   * Whether the pipette has a key where the arrangement puts it: only once
   * the palette is enabled (ToolPanel.hx), and under Toonio never — the
   * palette's foot holds it (reference `E:205-208`).
   */
  get pipetteOffered(): boolean {
    return !this.ux.pipetteOffRail && (!this.ux.pipetteNeedsPalette || this.paletteExpanded);
  }
  /** Bumped on frame copy/paste so the view can flash a confirmation. */
  flashTick = $state(0);
  /** When the draft was last written, for the panel's «Сохранено HH:MM». */
  lastSavedAt = $state<number | null>(null);
  /**
   * How the editor asks before it overwrites. Editor.svelte points it at
   * its own sheet, which answers later; in tests and on the share page nothing
   * asks, so the default says yes on the spot. Every question is asked: the
   * reference's Alt+Enter that muted them is gone on purpose (owner, twelfth
   * audit). `yes` names the key that agrees — «Удалить», not «Да».
   */
  ask: (message: string, yes?: string, final?: boolean) => Answer = () => true;
  /**
   * The same, answered on the same line: an arrangement's questions, whose
   * callers take the outcome as a return value. The browser's `confirm`.
   */
  askNow: (message: string) => boolean = () => true;
  /** A note the reader has to see: the studio's sheet with one key. */
  tell: (message: string) => void | Promise<void> = () => {};
  /** A name asked for; null when the reader backed out. */
  askText: (message: string, value: string) => string | null | Promise<string | null> = (_message, value) => value;
  /** Set once the user changes the document — gates autosave and draft restore. */
  touched = $state(false);
  /**
   * A first visit: the tour stands over the empty sheet, the presets on its
   * last page (owner, 2026-10-10, 2026-10-12). Whoever has a config stored
   * with the tour not left open has been here and is not asked.
   */
  presetAsk = $state(false);
  /** The tour asked for again from help: shown over whatever is drawn, and written nowhere. */
  tourReplay = $state(false);
  /** A key held for the hand (keymap `pan-hold`): a press on the sheet moves it. */
  panHeld = $state(false);
  /** The held hand moved the sheet, so its key's release is no tap. */
  panHeldUsed = false;
  /** Title the opened `.toon` carried (reference «имя оригинала»); '' when none. */
  original = $state('');
  /** Set by the transport so a write deferred by playback lands on stop. */
  onStop: (() => void) | null = null;
  /** Stops the running preview: set by the transport that started it, for the sheet to call. */
  stopPreview: (() => void) | null = null;
  /**
   * Set by the timeline while it is on screen: the strip's keys zoom about
   * the current frame (1 wider, -1 narrower) and 0 fits the film into it.
   */
  stripKeys: ((how: 1 | -1 | 0) => void) | null = null;
  /** How many times the film's length was set by hand (end mark, exposure, «Кадров»): the strip does not scroll for it. Not reactive. */
  filmLengthSets = 0;

  /** Active UI preset id (persisted). */
  preset = $state(DEFAULT_PRESET);
  /**
   * What sits in each panel, in what order (persisted). This is the whole of
   * button visibility: an item is offered exactly when a panel holds it. The
   * same arrangement whatever the preset — a preset changes how the editor
   * behaves (the brush above all), not where the keys are.
   */
  panels = $state<PanelLayout>(presetPanels(DEFAULT_PRESET));

  /**
   * Arrange mode: the panels are being rearranged by hand, so every item is a
   * drag handle rather than a control. Session state — a mode, not a setting.
   */
  arranging = $state(false);
  /** The tool windows and the zoom window were pressed last, over the floating ones (session). */
  toolsOnTop = $state(false);
  /** The saved preset is not in the register yet; its plugin may still arrive. */
  private presetPending = false;
  /** Where each floating item sits, in stage coordinates (persisted). */
  floatPos = $state<Record<string, { x: number; y: number }>>({});
  /** Named arrangements, stored on their own key (they outlive a preset). */
  workspaces = $state<Workspace[]>([]);

  /** Whether any tool key at all is still placed (the brush row asks). */
  get hasToolKeys(): boolean {
    return anyToolVisible(this.panels);
  }

  /** The panels adapted for the active layer kind (raster layers drop vector-only tools and surface the raster bucket). */
  get activePanels(): PanelLayout {
    void this.pluginsVersion;
    return panelsForLayer(this.panels, this.activeLayerIsRaster);
  }

  /**
   * The tools this editor has right now: whatever the arrangement places for
   * the active layer kind. The preset only chose where it started — a key put
   * back by hand is a tool the editor has, hotkeys included.
   */
  get availableTools(): Tool[] {
    if (this.noShelf) {
      const all = toolOrder();
      return this.activeLayerIsRaster ? all.filter(isRasterTool) : all.filter((tool) => tool !== 'blur');
    }
    return visibleTools(this.activePanels);
  }

  /** A phone's own cut (toonop): it has no shelf and no arranger, every tool is in hand (owner, 2026-10-18). */
  noShelf = $state(false);

  constructor() {
    const saved = loadUiConfig();
    if (saved) {
      this.preset = saved.preset;
      this.presetPending = !presetExists(saved.preset);
      this.panels = saved.panels;
      this.floatPos = saved.floatPos;
      this.defaultBrush = saved.drawing.defaultBrush;
      this.byTool = copyBrushes(saved.drawing.byTool);
      this.brushType = saved.drawing.brushType;
      this.defaultLayerKind = saved.drawing.defaultLayerKind === 'raster' ? 'raster' : 'vector';
      this.paintDabOverrides = cloneDabOverrides(saved.drawing.paintDabOverrides);
      this.smudgeDabOverrides = cloneDabOverrides(saved.drawing.smudgeDabOverrides);
      this.geometryStabilizers = { ...(saved.drawing.geometryStabilizers ?? {}) };
      this.pickSource = saved.drawing.pickSource;
      this.panelHeight = saved.drawing.panelHeight;
      this.sides = saved.drawing.sides;
      this.panelCollapsed = saved.drawing.panelCollapsed;
      this.settings = saved.settings;
    }
    this.presetAsk = saved === null || !saved.tourDone;
    this.layoutSeen = this.layoutKey();
    this.workspaces = loadWorkspaces();
    // A plugin that threw is off already; what is left is to drop it from the
    // hand and the rail, which the register knows nothing about. Out of the
    // current task: the throw may come from inside a derived — the brush
    // preview asks the tool for its descriptor — and runes state MUST NOT be
    // written while one is being computed.
    plugins.onBreak = () => queueMicrotask(() => this.refreshPlugins());
    if (typeof window !== 'undefined') {
      sessionErrors.watch(window, console);
    }
    this.paletteExpanded = this.ux.quickPalette === null;
    this.doc = createDocument({
      frameRate: this.ux.defaultFps,
      layerKind: this.defaultLayerKind === 'raster' ? 'raster' : undefined,
    });
    // The reference names every layer it creates, the first one included.
    // Without a name here the row falls back to its position, and the moment
    // a second layer slid in under it both rows would read «Слой 2».
    this.#write((doc) => renameLayer(doc, 0, t('layer.default_name', { n: 1 })));
    if (saved?.drawing.rasterBrushId) {
      this.syncPluginsToRasterBrushes();
      const restored = planRestoredRasterBrush(
        undefined,
        saved.drawing.rasterBrushId,
        this.activeLayerIsRaster,
        rasterBrushes,
        typeof indexedDB === 'undefined',
        isRasterTool,
        DEFAULT_RASTER_BRUSH_ID,
      );
      this.syncingRasterBrush = true;
      try {
        if (restored.brushType) {
          this.brushType = restored.brushType;
        }
        if (restored.activateTool && this.tool !== restored.activateTool) {
          this.hold(restored.activateTool);
        }
        this.rasterBrushId = restored.brushId;
        this.pendingHydratedBrushId = restored.pendingHydrationId;
        this.pendingHydratedFallbackTool = restored.pendingHydrationId !== null && this.activeLayerIsRaster && !isNonBrushRasterTool(this.tool)
          ? this.tool
          : null;
        this.pendingHydratedPreferredTool = null;
        if (this.activeLayerIsRaster && restored.pendingHydrationId === null) {
          const entry = rasterBrushes.get(restored.brushId);
          if (entry) {
            rememberRasterBrushSelection(
              entry,
              this.rasterBrushMemory,
              this.tool === 'pencil' || this.tool === 'eraser' || this.tool === 'blur' ? this.tool : undefined,
            );
          }
        }
      } finally {
        this.syncingRasterBrush = false;
      }
    } else {
      this.rasterBrushId = this.activeLayerIsRaster
        ? syncRasterBrushForBrushType(this.brushType, DEFAULT_RASTER_BRUSH_ID, rasterBrushes)
        : DEFAULT_RASTER_BRUSH_ID;
    }
    if (typeof indexedDB !== 'undefined') {
      void this.refreshRasterBrushPresets();
    }
  }

  /** Behavior profile of the active preset (palette, eraser rule, onion side, frames, playback). */
  get ux(): UxProfile {
    return presetUx(this.preset);
  }

  /**
   * The brush that lays the stroke down: the tool in hand, or the twin of
   * the picked type — the old pen, the multator line. The tool itself never
   * changes — the rail,
   * the width record and what a preset offers all stay with it.
   */
  get brushTool(): Tool {
    // The twin lives in the register, which is no state: a twin that broke
    // or left is heard through `pluginsVersion`, or the sample kept it.
    void this.pluginsVersion;
    return brushOfType(this.tool, this.brushType);
  }

  /** The brush record as a plugin sees it: what `rules()` and `descriptor()` get. */
  get pluginBrush(): PluginBrush {
    const brush = this.brush;
    return {
      width: brush.width,
      color: this.brushColor,
      fill: this.fillColor,
      smooth: brush.smooth,
      minDistance: brush.minDistance,
    };
  }

  /**
   * The rules the width is measured by: the tool in hand when it named its
   * own, the preset's brush otherwise. The tool in hand and not the twin a
   * type resolves to — switching a type MUST NOT move the slider.
   */
  get widthRules(): StrokeRules | undefined {
    return plugins.tool(this.tool)?.stroke?.rules?.(this.pluginBrush)
      ?? plugins.tool(this.defaultBrush)?.stroke?.rules?.(this.pluginBrush);
  }

  /** The rules the gesture actually runs under: those of the brush that draws. */
  get brushRules(): StrokeRules {
    void this.pluginsVersion;
    return plugins.tool(this.brushTool)?.stroke?.rules?.(this.pluginBrush)
      ?? plugins.tool(this.defaultBrush)?.stroke?.rules?.(this.pluginBrush)
      // Nothing registered at all: the editor still draws with its own brush.
      ?? toonopRules(this.pluginBrush);
  }

  /** What a width may be on the canvas in hand — the brush says, else the profile. */
  get brushRange(): { min: number; max: number } {
    // The magnet's size is its radius, on the same sliders (owner, 2026-11-11).
    if (this.tool === 'magnet') return { min: MAGNET_RADIUS_MIN, max: MAGNET_RADIUS_MAX };
    const dab = this.activeDabPreset;
    if (dab) return { min: Math.max(1, Math.round(dab.size.min)), max: Math.max(1, Math.round(dab.size.max)) };
    return widthRange(this.widthRules?.range, brushCeiling(this.ux));
  }

  /**
   * Brush record of the tool in hand — what the sliders read. A brush met for
   * the first time (a plugin's, the old pen's) reads its own defaults; the
   * record itself is written only when a slider moves, because a getter runs
   * inside `$derived` and MUST NOT touch state there.
   */
  get brush(): BrushRecord {
    const brush = this.byTool[brushToolOf(this.tool)] ?? defaultBrushOf(this.brushSource);
    // A width grown under a wider preset (Multator's 640) is read at this
    // preset's ceiling (Toonop's 500): the field, the track and the stroke
    // agree, and the record keeps the number for the way back.
    const max = brushCeiling(this.ux);
    return brush.width > max ? { ...brush, width: max } : brush;
  }

  /** Whose defaults a brush met for the first time reads: its own, else the preset's. */
  private get brushSource(): string {
    return plugins.probeRules(this.tool) ? this.tool : this.defaultBrush;
  }

  /** One slider move: the record of the tool in hand, written whole. */
  private editBrush(patch: Partial<BrushRecord>): void {
    // An emptied number field reads NaN, and Math.round/min/max pass it on:
    // the record would be saved as `null`. Such a value changes nothing.
    if (Object.values(patch).some((v) => typeof v === 'number' && !Number.isFinite(v))) return;
    // The rail and the slider report every move, and most land on the size
    // already set: rewriting the record then re-ran everything that reads it
    // and wrote the whole config to storage, dozens of times a second.
    if (Object.entries(patch).every(([key, v]) => this.brush[key as keyof BrushRecord] === v)) return;
    const tool = brushToolOf(this.tool);
    // Over the stored record, not the one capped for reading: a width grown
    // under a wider preset stays for the way back when the smoothing moves.
    this.byTool = { ...this.byTool, [tool]: { ...(this.byTool[tool] ?? this.brush), ...patch } };
    this.persistUiConfig();
  }

  /**
   * Whether the smoothing sliders reach the brush that draws. They belong to
   * the Tonio commit, so on a Multator line, the old pen or the pixel they
   * would be two numbers that change nothing — and the panel leaves them out.
   */
  get brushSmooths(): boolean {
    return brushUsesSmoothing(this.brushTool, this.defaultBrush);
  }

  get brushSmooth(): number {
    return this.brush.smooth;
  }

  get brushMinDistance(): number {
    return this.brush.minDistance;
  }

  /**
   * The size every size control reads — the rail, the slider, Shift+drag,
   * + and −: the brush's width, or with the magnet in hand its radius
   * (owner, 2026-11-11: the strip must size the magnet too).
   */
  get brushSizeLogical(): number {
    if (this.tool === 'magnet') return this.settings.magnetRadius;
    const dab = this.activeDabPreset;
    if (dab) return Math.round(dab.size.default);
    return this.brush.width;
  }

  /**
   * Where the thickness slider stops: the narrower of what the preset offers
   * and what the brush's own canvas holds — a Multator brush does not grow to
   * 500 because a Tonio preset is open around it.
   */
  get brushSizeMax(): number {
    // Already under the preset's ceiling (widthRange).
    return this.brushRange.max;
  }

  set brushSizeLogical(value: number) {
    if (this.tool === 'magnet') {
      this.setMagnetRadius(value);
      return;
    }
    if (this.activeDabEntry) {
      this.setDabSize(value);
      return;
    }
    const range = this.brushRange;
    this.editBrush({ width: Math.min(range.max, Math.max(range.min, Math.round(value))) });
  }

  /** The type picked in the brush box: it stays until the next preset, reloads included. */
  setBrushType(type: BrushType): void {
    this.brushType = type;
    this.syncPluginsToRasterBrushes();
    this.rasterBrushId = syncRasterBrushForBrushType(type, this.rasterBrushId, rasterBrushes);
    this.persistUiConfig();
  }

  private syncPluginsToRasterBrushes(): void {
    rasterBrushes.syncPluginPrimitives(plugins.tools());
    rasterBrushes.syncPluginRasterBrushes(plugins.rasterBrushes());
  }

  /** Subscribes to cross-tab `toonop-brushes` changes (F5 & F7) and returns an unsubscribe cleanup. */
  watchBrushStoreChanges(): () => void {
    return subscribeBrushStoreChanges(() => {
      void this.refreshRasterBrushPresets();
      // If another tab mutated/removed a pack while this tab holds stroke pins,
      // ensure GC runs as soon as this tab's pins release (even if the other tab closes).
      if (this.brushPins.hasActivePins()) {
        this.scheduleBrushAssetGc();
      }
    });
  }

  private isBrushSourceHydrated(brushId: string): boolean {
    if (brushId.startsWith('plugin:')) {
      return this.pluginsLoaded || typeof indexedDB === 'undefined';
    }
    return this.rasterTipResolver.hydrated || typeof indexedDB === 'undefined';
  }

  private resolvePendingHydratedBrush(): void {
    const requested = this.pendingHydratedBrushId;
    if (!requested) return;
    this.syncPluginsToRasterBrushes();
    // F9: Keep unresolved `plugin:*` selections pending until installed plugins finish loading.
    if (requested.startsWith('plugin:') && !this.pluginsLoaded && !rasterBrushes.get(requested)) {
      return;
    }
    const fallbackTool = this.pendingHydratedFallbackTool;
    const preferredTool = this.pendingHydratedPreferredTool;
    this.pendingHydratedBrushId = null;
    this.pendingHydratedFallbackTool = null;
    this.pendingHydratedPreferredTool = null;
    const fallbackId = this.tool === 'blur' ? DEFAULT_SMUDGE_BRUSH_ID : DEFAULT_RASTER_BRUSH_ID;
    const resolved = resolveRestoredRasterBrushId(requested, rasterBrushes, true, fallbackId);
    if (this.rasterBrushId === requested) {
      this.rasterBrushId = resolved.brushId;
      const entry = rasterBrushes.get(resolved.brushId);
      if (entry) {
        const hydrationPlan = planHydratedRasterBrushActivation({
          entry,
          isRasterLayer: this.activeLayerIsRaster,
          currentTool: this.tool,
          pendingFallbackTool: fallbackTool,
          pendingPreferredTool: preferredTool,
          isEligibleRasterTool: isRasterTool,
        });
        if (hydrationPlan.activate && hydrationPlan.plan) {
          if (isLegacyBuiltinBlurBrush(entry)) this.rasterBrushId = DEFAULT_SMUDGE_BRUSH_ID;
          this.syncingRasterBrush = true;
          try {
            if (hydrationPlan.plan.brushType) this.brushType = hydrationPlan.plan.brushType;
            if (this.tool !== hydrationPlan.plan.tool) this.hold(hydrationPlan.plan.tool);
          } finally {
            this.syncingRasterBrush = false;
          }
          rememberRasterBrushSelection(entry, this.rasterBrushMemory, hydrationPlan.memoryTool);
          return;
        }
        rememberRasterBrushSelection(
          entry,
          this.rasterBrushMemory,
          preferredTool === 'pencil' || preferredTool === 'eraser' ? preferredTool : undefined,
        );
      }
    }
  }

  /** Reloads persisted `toonop-brushes` presets from IndexedDB into the studio registry. */
  async refreshRasterBrushPresets(): Promise<number> {
    const loaded = await this.rasterTipResolver.hydrateRegistry(rasterBrushes);
    this.resolvePendingHydratedBrush();
    // Cross-tab removal fallback (F5): if active brush disappeared from store, fall back safely.
    if (!this.pendingHydratedBrushId && !rasterBrushes.get(this.rasterBrushId)) {
      this.fallbackRemovedRasterBrush(this.rasterBrushId);
    }
    const active = this.activeDabPreset;
    if (active && active.tip.kind !== 'procedural') {
      void this.ensureRasterBrushTipReady(active);
    }
    return loaded;
  }

  /** Resolves bitmap/pipe tip pixels synchronously from the bounded cache (or starts async decode). */
  resolveDabTipPixels(preset: RasterBrushPresetBodyV1): ResolvedTipState {
    void this.rasterTipsVersion;
    const state = this.rasterTipResolver.resolve(preset);
    if (state.status === 'missing') {
      this.canvasHint = { text: t('brush.tip_missing') };
    }
    return state;
  }

  /** Non-mutating tip lookup for UI thumbnails and stroke previews. */
  peekDabTipPixels(preset: RasterBrushPresetBodyV1): DabTipPixels | undefined {
    void this.rasterTipsVersion;
    const state = this.rasterTipResolver.resolve(preset);
    return state.status === 'ready' ? state.tipPixels : undefined;
  }

  /** Reads decoded tip pixels from the bounded cache without starting a decode on miss. */
  peekCachedDabTipPixels(preset: RasterBrushPresetBodyV1): DabTipPixels | undefined {
    void this.rasterTipsVersion;
    return this.rasterTipResolver.peekCached(preset);
  }

  /** Reads decoded texture and masking-tip pixels from the bounded cache without starting decode. */
  peekDabExtraAssets(preset: RasterBrushPresetBodyV1) {
    void this.rasterTipsVersion;
    return this.rasterTipResolver.peekExtraAssets(preset);
  }

  /** Restores the official data-only brush pack catalog address. */
  resetBrushPackCatalog(): void {
    this.setSetting('brushPackCatalog', BRUSH_PACK_CATALOG);
  }

  /** Ensures a bitmap/pipe tip asset is decoded into the bounded cache; surfaces missing/corrupt assets. */
  async ensureRasterBrushTipReady(preset: RasterBrushPresetBodyV1): Promise<boolean> {
    const res = await this.rasterTipResolver.ensureReady(preset);
    if (!res.ok) {
      this.canvasHint = { text: t('brush.tip_missing') };
      return false;
    }
    return true;
  }

  /** Inspects untrusted brush files inside the editor-owned Import Web Worker without mutating storage. */
  async analyzeImportedBrushes(
    files: readonly ImportFileInput[],
    options: BrushImportOptions & { readonly transfer?: boolean } = {},
  ): Promise<BrushImportAnalysis> {
    return this.brushImportClient.analyzeFiles(files, options);
  }

  /** Persists user-confirmed imported brushes (assets before presets) and activates the first installed brush. */
  async installImportedBrushes(
    items: readonly ImportBrushItem[],
    assets: Readonly<Record<string, ImportedAsset>>,
  ): Promise<InstallImportedBrushesResult> {
    const result = await persistImportedBrushes(items, assets, {
      registry: rasterBrushes,
      source: 'user',
    });
    if (result.installed.length > 0) {
      this.rasterBrushesVersion += 1;
      this.setRasterBrush(result.installed[0].id);
      const first = result.installed[0].preset;
      if (first.tip.kind !== 'procedural') {
        void this.ensureRasterBrushTipReady(first);
      }
    }
    return result;
  }

  /** Pins an active or queued dab stroke's revision and tip assets against concurrent pack/plugin updates or GC. */
  pinRasterStroke(pinned: PinnedRasterStroke): () => void {
    return this.brushPins.pin(pinned);
  }

  /** All brush tip SHA-256 asset hashes pinned by in-flight live strokes or queued raster commits. */
  pinnedBrushAssetHashes(): Set<string> {
    const hashes = this.brushPins.pinnedAssetHashes();
    for (const job of this.rasterJobs) {
      if (!job.dab) continue;
      const list = job.dab.pinned?.assetHashes ?? referencedAssetHashes(job.dab.preset);
      for (const hash of list) {
        hashes.add(hash);
      }
    }
    return hashes;
  }

  private scheduleBrushAssetGc(): void {
    this.brushPins.scheduleDeferredGc(() => {
      void collectUnusedBrushAssets(() => this.pinnedBrushAssetHashes(), { retryIfBusy: true }).catch(() => {});
    });
  }

  /** Lists installed data-only brush packs from `toonop-brushes`. */
  async listInstalledBrushPacks(): Promise<StoredBrushPack[]> {
    return loadInstalledBrushPacks();
  }

  /** Downloads a data-only brush pack as `ArrayBuffer` and inspects it inside the Import Web Worker. */
  async analyzeCatalogBrushPack(
    entry: BrushPackCatalogEntry,
    signal?: AbortSignal,
  ): Promise<BrushPackAnalyzeResult> {
    return analyzeCatalogPack(
      entry,
      {
        fetch: (url, init) => globalThis.fetch(url, init),
        analyzeFiles: (files, opts) => this.brushImportClient.analyzeFiles(files, opts),
      },
      signal,
    );
  }

  /** Validates and transactionally commits a data-only catalog pack into `toonop-brushes`. */
  async installCatalogBrushPack(
    entry: BrushPackCatalogEntry,
    analysis: BrushImportAnalysis,
    selectedKeys?: ReadonlySet<string>,
    opts: { readonly expectedPrevVersion?: string } = {},
  ): Promise<BrushPackCommitResult> {
    const result = await commitCatalogPack(entry, analysis, selectedKeys, {
      registry: rasterBrushes,
      pinnedAssetHashes: () => this.pinnedBrushAssetHashes(),
      expectedPrevVersion: opts.expectedPrevVersion,
    });
    if (result.ok) {
      this.rasterBrushesVersion += 1;
      if (result.presets.length > 0) {
        const first = result.presets[0].preset;
        if (first.tip.kind !== 'procedural') {
          void this.ensureRasterBrushTipReady(first);
        }
      }
      if (
        (result.removedPresetIds.length > 0 || result.replacedAssetHashes.length > 0)
        && this.brushPins.hasActivePins()
      ) {
        this.scheduleBrushAssetGc();
      }
    }
    return result;
  }

  private pruneDabOverrides(ids: readonly string[]): boolean {
    if (ids.length === 0) return false;
    const removed = new Set(ids);
    let changed = false;
    if (ids.some((id) => Object.hasOwn(this.paintDabOverrides, id))) {
      this.paintDabOverrides = Object.fromEntries(
        Object.entries(this.paintDabOverrides).filter(([id]) => !removed.has(id)),
      );
      changed = true;
    }
    if (ids.some((id) => Object.hasOwn(this.smudgeDabOverrides, id))) {
      this.smudgeDabOverrides = Object.fromEntries(
        Object.entries(this.smudgeDabOverrides).filter(([id]) => !removed.has(id)),
      );
      changed = true;
    }
    return changed;
  }

  /** Removes a catalog brush pack while keeping `source: 'user'` copies intact and safely falling back active selection. */
  async removeCatalogBrushPack(
    packId: string,
  ): Promise<{ readonly removedPresetIds: readonly string[]; readonly gcDeleted: number }> {
    const hadPins = this.brushPins.hasActivePins();
    const res = await removeCatalogPack(packId, {
      registry: rasterBrushes,
      pinnedAssetHashes: () => this.pinnedBrushAssetHashes(),
    });
    const pruned = this.pruneDabOverrides(res.removedPresetIds);
    if (res.removedPresetIds.includes(this.rasterBrushId) || !rasterBrushes.get(this.rasterBrushId)) {
      this.fallbackRemovedRasterBrush(this.rasterBrushId);
    } else if (pruned) {
      this.persistUiConfig();
    }
    if (res.removedPresetIds.includes(this.rasterBrushMemory.lastPaintId)) {
      this.rasterBrushMemory.lastPaintId = DEFAULT_RASTER_BRUSH_ID;
    }
    if (res.removedPresetIds.includes(this.rasterBrushMemory.lastEraseId)) {
      this.rasterBrushMemory.lastEraseId = 'geometry:eraser';
    }
    this.rasterBrushesVersion += 1;
    if (hadPins) {
      this.scheduleBrushAssetGc();
    }
    return res;
  }

  /** Saves an independent `source: 'user'` copy of any dab brush so pack updates or plugin removals never touch it. */
  async duplicateRasterBrushAsUser(sourceId: string, name?: string): Promise<StoredRasterBrushPreset> {
    const sourceEntry = rasterBrushes.get(sourceId);
    const active = this.activeDabEntry?.id === sourceId ? this.activeDabPreset ?? undefined : undefined;
    const overridePreset = active && sourceEntry?.hostOp === 'dab'
      ? { ...active, paint: { ...active.paint, op: sourceEntry.preset.paint.op } }
      : active;
    const saved = await duplicateBrushAsUser(sourceId, {
      registry: rasterBrushes,
      readPluginAsset: (hash) => plugins.rasterBrushAsset(hash),
      name,
      overridePreset,
    });
    this.rasterBrushesVersion += 1;
    this.setRasterBrush(saved.id);
    if (saved.preset.tip.kind !== 'procedural') {
      void this.ensureRasterBrushTipReady(saved.preset);
    }
    return saved;
  }

  private fallbackRemovedRasterBrush(id: string): void {
    let persisted = false;
    if (Object.hasOwn(this.paintDabOverrides, id)) {
      const { [id]: _removed, ...rest } = this.paintDabOverrides;
      this.paintDabOverrides = rest;
      persisted = true;
    }
    if (Object.hasOwn(this.smudgeDabOverrides, id)) {
      const { [id]: _removed, ...rest } = this.smudgeDabOverrides;
      this.smudgeDabOverrides = rest;
      persisted = true;
    }
    if (this.rasterBrushId === id || !rasterBrushes.get(this.rasterBrushId)) {
      const fallbackId = this.tool === 'blur'
        ? DEFAULT_SMUDGE_BRUSH_ID
        : this.tool === 'eraser' ? 'geometry:eraser' : DEFAULT_RASTER_BRUSH_ID;
      const fallbackEntry = rasterBrushes.resolve(fallbackId, DEFAULT_RASTER_BRUSH_ID);
      this.rasterBrushId = fallbackEntry?.id ?? DEFAULT_RASTER_BRUSH_ID;
      if (fallbackEntry?.hostOp === 'geometry') {
        const mapped = mapGeometryToolSelection(fallbackEntry.toolId);
        if (mapped.brushType) {
          this.brushType = mapped.brushType;
        }
      }
      this.persistUiConfig();
      persisted = false;
    }
    if (persisted) {
      this.persistUiConfig();
    }
    if (this.rasterBrushMemory.lastPaintId === id) {
      this.rasterBrushMemory.lastPaintId = DEFAULT_RASTER_BRUSH_ID;
    }
    if (this.rasterBrushMemory.lastEraseId === id) {
      this.rasterBrushMemory.lastEraseId = 'geometry:eraser';
    }
  }

  /** Renames a custom user/imported dab brush in place, persisting to `toonop-brushes`. */
  async renameRasterBrush(
    id: string,
    name: string,
    expectedRevision?: string,
    expectedRecordToken?: string | null,
  ): Promise<StoredRasterBrushPreset | null> {
    const updated = await renameBrushAsUser(id, name, {
      registry: rasterBrushes,
      expectedRevision,
      expectedRecordToken,
    });
    if (updated) {
      this.rasterBrushesVersion += 1;
    } else {
      if (!rasterBrushes.get(id)) {
        this.fallbackRemovedRasterBrush(id);
      }
      this.rasterBrushesVersion += 1;
    }
    return updated;
  }

  /** Deletes a custom user/imported dab brush and falls back safely if it was active. */
  async deleteRasterBrush(
    id: string,
    expectedRevision?: string,
    expectedRecordToken?: string | null,
  ): Promise<{ readonly deleted: boolean; readonly gcDeleted: number; readonly refreshed?: boolean }> {
    const hadPins = this.brushPins.hasActivePins();
    const res = await deleteBrushAsUser(id, {
      registry: rasterBrushes,
      pinnedAssetHashes: () => this.pinnedBrushAssetHashes(),
      expectedRevision,
      expectedRecordToken,
    });
    if (res.deleted || (res.refreshed && !rasterBrushes.get(id))) {
      this.fallbackRemovedRasterBrush(id);
      this.rasterBrushesVersion += 1;
      if (res.deleted && hadPins) {
        this.scheduleBrushAssetGc();
      }
    } else if (res.refreshed) {
      this.rasterBrushesVersion += 1;
    }
    return res;
  }

  /** Exports selected `dab` presets and their lossless WebP assets (including plugin-embedded tips) to `.toonbrush`. */
  async exportRasterBrushes(
    ids: readonly string[],
  ): Promise<{ readonly bytes: Uint8Array; readonly fileName: string }> {
    this.syncPluginsToRasterBrushes();
    const presets: RasterBrushPresetBodyV1[] = [];
    for (const id of ids) {
      const entry = rasterBrushes.get(id);
      if (entry && entry.hostOp === 'dab') {
        presets.push(entry.preset);
      }
    }
    // F8: Resolve tips from both IndexedDB and verified plugin-embedded assets.
    const readExportAsset = async (hash: string): Promise<StoredBrushAsset | undefined> => {
      const stored = await readBrushAsset(hash).catch(() => undefined);
      if (stored && stored.bytes.byteLength > 0) return stored;
      const pluginBytes = plugins.rasterBrushAsset(hash);
      if (pluginBytes && pluginBytes.byteLength > 0 && (await hashBrushAssetBytes(pluginBytes)) === hash) {
        return { id: hash, mime: 'image/webp', bytes: pluginBytes };
      }
      return undefined;
    };
    const bytes = await exportToonbrushPack(presets, readExportAsset, {
      packName: presets.length === 1 ? presets[0].name : 'toonop-brushes',
    });
    const baseName = presets.length === 1
      ? (presets[0].name.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'brush')
      : 'toonop-brushes';
    return { bytes, fileName: `${baseName}.toonbrush` };
  }

  /** All registered raster brushes (classic `geometry` and declarative `dab` presets). */
  get rasterBrushList(): readonly RasterBrushEntry[] {
    void this.pluginsVersion;
    void this.rasterBrushesVersion;
    this.syncPluginsToRasterBrushes();
    return rasterBrushes.list();
  }

  /** Resolved raster brush entry for the active raster layer (with safe fallback). */
  get activeRasterBrush(): RasterBrushEntry | null {
    if (!this.activeLayerIsRaster) return null;
    void this.pluginsVersion;
    void this.rasterBrushesVersion;
    this.syncPluginsToRasterBrushes();
    const entry = rasterBrushes.resolve(this.rasterBrushId, DEFAULT_RASTER_BRUSH_ID);
    if (this.tool === 'blur' && !isDabEntryCompatibleWithTool(entry, 'blur')) {
      return rasterBrushes.get(DEFAULT_SMUDGE_BRUSH_ID) ?? null;
    }
    return entry ?? null;
  }

  /** Active `dab` brush entry when on a raster layer using a `dab` preset with a matching paint/erase tool. */
  get activeDabEntry(): DabRasterBrushEntry | null {
    if (!this.activeLayerIsRaster) return null;
    const entry = this.activeRasterBrush;
    return isDabEntryCompatibleWithTool(entry, this.tool) ? entry : null;
  }

  get isDabBrushActive(): boolean {
    return this.activeDabEntry !== null;
  }

  private get dabOverrides(): DabOverrides {
    return this.tool === 'blur' ? this.smudgeDabOverrides : this.paintDabOverrides;
  }

  private set dabOverrides(overrides: DabOverrides) {
    if (this.tool === 'blur') this.smudgeDabOverrides = overrides;
    else this.paintDabOverrides = overrides;
  }

  /** Active `dab` preset with quick slider overrides and active paint/erase op applied (for live preview & commit). */
  get activeDabPreset(): RasterBrushPresetBodyV1 | null {
    const entry = this.activeDabEntry;
    if (!entry) return null;
    const base = entry.preset;
    const effectiveOp: RasterBrushPresetBodyV1['paint']['op'] = this.tool === 'eraser'
      ? 'erase'
      : base.paint.op === 'blur' ? 'blur' : 'normal';
    const ov = this.dabOverrides[entry.id];
    if (!ov) {
      return base.paint.op === effectiveOp
        ? base
        : { ...base, paint: { ...base.paint, op: effectiveOp } };
    }
    const tip = base.tip.kind === 'procedural' && ov.hardness !== undefined
      ? { ...base.tip, hardness: ov.hardness }
      : base.tip;
    const stabilizer = ov.stabilizerStrength === undefined ? undefined : {
      stabilizer: ov.stabilizerStrength === 0 ? 'none' as const : 'ema' as const,
      stabilizerStrength: ov.stabilizerStrength,
    };
    const stroke = ov.spacing !== undefined || stabilizer
      ? { ...base.stroke, spacing: ov.spacing ?? base.stroke.spacing, ...stabilizer }
      : base.stroke;
    // Both tips must follow the same filtered path when the brush setting is overridden.
    const maskingBrush = base.maskingBrush;
    const maskingOverride = stabilizer && maskingBrush
      ? {
          maskingBrush: {
            ...maskingBrush,
            preset: { ...maskingBrush.preset, stroke: { ...maskingBrush.preset.stroke, ...stabilizer } },
          },
        }
      : undefined;
    const paint = {
      ...base.paint,
      op: effectiveOp,
      ...(ov.opacity !== undefined ? { opacity: ov.opacity } : {}),
      ...(ov.flow !== undefined ? { flow: ov.flow } : {}),
    };
    return {
      ...base,
      size: ov.size !== undefined
        ? { ...base.size, default: Math.min(base.size.max, Math.max(base.size.min, Math.round(ov.size))) }
        : base.size,
      tip,
      stroke,
      paint,
      ...maskingOverride,
    };
  }

  get dabSize(): number {
    const preset = this.activeDabPreset;
    return preset ? Math.round(preset.size.default) : this.brushSizeLogical;
  }

  get dabOpacityPct(): number {
    const preset = this.activeDabPreset;
    return preset ? Math.round(preset.paint.opacity * 100) : this.brushOpacity;
  }

  get dabFlowPct(): number {
    const preset = this.activeDabPreset;
    return preset ? Math.round(preset.paint.flow * 100) : 100;
  }

  get dabHardnessPct(): number {
    const preset = this.activeDabPreset;
    return preset && preset.tip.kind === 'procedural' ? Math.round(preset.tip.hardness * 100) : 100;
  }

  get dabSpacingPct(): number {
    const preset = this.activeDabPreset;
    return preset ? Math.round(preset.stroke.spacing * 100) : 12;
  }

  get rasterStabilizerPct(): number {
    if (this.tool !== 'pencil' && this.tool !== 'eraser' && this.tool !== 'blur') return 0;
    const stroke = this.activeDabPreset?.stroke;
    if (stroke) {
      return stroke.stabilizer === 'ema'
        ? Math.min(MAX_STABILIZER_PERCENT, Math.round((stroke.stabilizerStrength ?? DEFAULT_STABILIZER_STRENGTH) * 100))
        : 0;
    }
    const entry = this.activeRasterBrush;
    return entry?.hostOp === 'geometry' ? this.geometryStabilizers[entry.id] ?? 0 : 0;
  }

  get hasDabOverrides(): boolean {
    const entry = this.activeDabEntry;
    if (!entry) return false;
    const ov = this.dabOverrides[entry.id];
    return Boolean(ov && Object.keys(ov).length > 0);
  }

  resetDabOverrides(): void {
    const entry = this.activeDabEntry;
    if (!entry || !this.dabOverrides[entry.id]) return;
    const { [entry.id]: _, ...rest } = this.dabOverrides;
    this.dabOverrides = rest;
    this.persistUiConfig();
  }

  private editDabOverride(patch: DabOverride): void {
    const entry = this.activeDabEntry;
    if (!entry) return;
    const current = this.dabOverrides[entry.id];
    if (current && Object.entries(patch).every(([key, value]) => current[key as keyof DabOverride] === value)) {
      return;
    }
    this.dabOverrides = {
      ...this.dabOverrides,
      [entry.id]: { ...current, ...patch },
    };
    this.persistUiConfig();
  }

  setDabSize(value: number): void {
    const entry = this.activeDabEntry;
    if (!entry || !Number.isFinite(value)) return;
    const { min, max } = entry.preset.size;
    this.editDabOverride({ size: Math.min(max, Math.max(min, Math.round(value))) });
  }

  setDabOpacity(pct: number): void {
    if (!Number.isFinite(pct)) return;
    this.editDabOverride({ opacity: Math.min(100, Math.max(1, Math.round(pct))) / 100 });
  }

  setDabFlow(pct: number): void {
    if (!Number.isFinite(pct)) return;
    this.editDabOverride({ flow: Math.min(100, Math.max(1, Math.round(pct))) / 100 });
  }

  setDabHardness(pct: number): void {
    if (!Number.isFinite(pct)) return;
    this.editDabOverride({ hardness: Math.min(100, Math.max(0, Math.round(pct))) / 100 });
  }

  setDabSpacing(pct: number): void {
    if (!Number.isFinite(pct)) return;
    this.editDabOverride({ spacing: Math.min(500, Math.max(2, Math.round(pct))) / 100 });
  }

  setRasterStabilizer(pct: number): void {
    if (!Number.isFinite(pct)) return;
    const value = Math.min(MAX_STABILIZER_PERCENT, Math.max(0, Math.round(pct)));
    if (this.activeDabEntry) {
      this.editDabOverride({ stabilizerStrength: value / 100 });
      return;
    }
    const entry = this.activeRasterBrush;
    if (entry?.hostOp === 'geometry') {
      const current = this.geometryStabilizers[entry.id] ?? 0;
      if (current === value) return;
      if (value === 0) {
        const { [entry.id]: _, ...rest } = this.geometryStabilizers;
        this.geometryStabilizers = rest;
      } else {
        this.geometryStabilizers = { ...this.geometryStabilizers, [entry.id]: value };
      }
      this.persistUiConfig();
    }
  }

  setBrushSmooth(value: number): void {
    this.editBrush({ smooth: Math.min(100, Math.max(1, Math.round(value))) });
  }

  setBrushMinDistance(value: number): void {
    this.editBrush({ minDistance: Math.min(30, Math.max(0, Math.round(value))) });
  }

  /** How strongly the brush in hand paints, a percent; 100 is opaque. */
  get brushOpacity(): number {
    return this.brush.opacity ?? 100;
  }

  setBrushBuildup(buildup: boolean): void {
    this.editBrush({ buildup });
  }

  setBrushOpacity(value: number): void {
    this.editBrush({ opacity: Math.min(100, Math.max(1, Math.round(value))) });
  }

  /**
   * Whether the brush lays colour down. An eraser cuts whole, so the opacity
   * would be a number that changes nothing — and the panel leaves it out.
   */
  get brushPaints(): boolean {
    const stroke = plugins.tool(this.brushTool)?.stroke;
    return !!stroke && 'color' in stroke.descriptor(this.pluginBrush);
  }

  /**
   * Switch to a preset, resetting toolbar visibility, its drawing profile and
   * UX defaults. An untouched document also takes the preset's frame rate;
   * work in progress keeps its own tempo.
   */
  applyPreset(id: string, ask = true): void {
    // A preset brings its own starting set — fewer keys under Multator, its
    // own colour widget — on the same panels. An arrangement made by hand is
    // not thrown away unasked (owner, 11th audit); a «no» still switches the
    // preset — it was picked — and only the panels stay as they are.
    const keepPanels = ask && !this.mayReplacePanels(presetPanels(id), id);
    this.preset = id;
    if (!keepPanels) {
      this.panels = presetPanels(id);
    }
    this.ensureActiveLayerVisible();
    this.keepToolOnPanel();
    this.defaultBrush = presetDefaultBrush(id);
    // Multator opens with its own line in hand; the other presets with the
    // everyday brush. A type picked afterwards stays until the next preset.
    this.brushType = presetBrushType(id);
    this.paletteExpanded = this.ux.quickPalette === null;
    this.keepColourRules();
    if (this.touched) {
      // A narrower profile range must not leave the document out of bounds.
      const fps = clampPlayerFps(this.doc.frame_rate, this.ux.fpsRange);
      this.#write((doc) => setFrameRate(doc, fps));
    } else {
      this.#write((doc) => setFrameRate(doc, this.ux.defaultFps));
    }
    this.persistUiConfig();
  }

  /** The first visit's question is over: the config is written, so it is not asked again. */
  closePresetAsk(): void {
    this.tourReplay = false;
    if (!this.presetAsk) return;
    this.presetAsk = false;
    this.persistUiConfig();
  }

  /**
   * Tool selection through the profile's rules: under Multator the pencil
   * with a white color is the eraser and the pipette needs the expanded
   * palette. Unavailable requests are ignored.
   */
  selectTool(
    tool: Tool,
    pipetteTarget: 'outline' | 'fill' = 'outline',
    available: readonly Tool[] = this.availableTools,
  ): void {
    const resolved = resolveToolSelection(
      tool,
      this.brushColor,
      this.ux,
      this.paletteExpanded,
      available,
    );
    if (!resolved || !this.leaveTransform()) {
      return;
    }
    // A help tool is a detour, so the way back is kept — but only the first
    // one: hopping pipette → hand must not make the pipette the way back.
    if (isHelpTool(resolved) && !isHelpTool(this.tool)) {
      this.previousDrawingTool = this.tool;
    }
    this.hold(resolved);
    if (resolved === 'pipette') {
      this.pipetteTarget = pipetteTarget;
      this.openBrowserPicker();
    }
  }

  /**
   * A pen turned back over: the tip's tool comes back as it was, not picked
   * afresh — a pick from the eraser made the eraser the pipette's way back
   * and opened the screen eyedropper again.
   */
  restoreTool(tool: Tool): void {
    const back = resolveToolSelection(tool, this.brushColor, this.ux, this.paletteExpanded, this.availableTools);
    if (back) this.hold(back);
  }

  /** Leaves a help tool for whatever was drawing before it (reference `ResetHelpTool`). */
  resetHelpTool(): void {
    const back = toolAfterHelp(this.previousDrawingTool);
    // The colour the help tool brought back decides between pencil and
    // eraser under Multator, the same rule a pick from the grid follows.
    this.hold(back === 'pencil' ? toolAfterColorChange(this.brushColor, this.ux) ?? back : back);
  }

  /** Selects a raster brush entry (`dab` or `geometry`) atomically on a raster layer. */
  setRasterBrush(id: string): void {
    this.syncPluginsToRasterBrushes();
    const resolved = rasterBrushes.resolve(id, DEFAULT_RASTER_BRUSH_ID);
    if (!resolved) return;
    if (resolved.hostOp === 'dab' && resolved.preset.paint.op === 'blur' && !this.activeLayerIsRaster) return;
    const useFormTool = this.activeLayerIsRaster && (this.tool === 'pencil' || this.tool === 'eraser' || this.tool === 'blur');
    const plan = useFormTool
      ? planRasterBrushFormActivation(resolved, this.tool, isRasterTool)
      : planRasterBrushActivation(resolved, isRasterTool);
    if (!plan.ok || !this.leaveTransform()) return;
    this.syncingRasterBrush = true;
    try {
      if (plan.brushType) {
        this.brushType = plan.brushType;
      }
      if (this.tool !== plan.tool) {
        this.hold(plan.tool);
      }
      this.pendingHydratedBrushId = null;
      this.pendingHydratedFallbackTool = null;
      this.pendingHydratedPreferredTool = null;
      this.rasterBrushId = isLegacyBuiltinBlurBrush(resolved) ? DEFAULT_SMUDGE_BRUSH_ID : resolved.id;
      rememberRasterBrushSelection(resolved, this.rasterBrushMemory, plan.tool);
      if (resolved.hostOp === 'dab' && referencedAssetHashes(resolved.preset).length > 0) {
        void this.ensureRasterBrushTipReady(resolved.preset);
      }
    } finally {
      this.syncingRasterBrush = false;
    }
    this.persistUiConfig();
  }

  /**
   * Reference `Picker.Selected`: picking the pipette opens the browser's own
   * eyedropper, which reads anywhere on screen. Off by setting, and absent in
   * browsers without the API — the canvas pipette works either way.
   */
  private openBrowserPicker(): void {
    const eyeDropper = (globalThis as {
      EyeDropper?: new () => { open(): Promise<{ sRGBHex: string }> };
    }).EyeDropper;
    if (!this.settings.browserPipette || !eyeDropper) {
      return;
    }
    // The target is the one armed now, and a colour taken hands the tool
    // back (reference Picker.Selected → ResetPicker → ResetHelpTool): left on
    // the pipette, the next press on the sheet took a colour again.
    const target = this.pipetteTarget;
    new eyeDropper().open().then(
      (result) => {
        this.pickColor(result.sRGBHex, target);
        if (this.tool === 'pipette') this.resetHelpTool();
      },
      () => {},
    );
  }

  /**
   * The one way a tool changes hands. A tool that brought its own window
   * takes it away with it, the way the pipette source and the zoom window
   * come and go with theirs; the pipette's way back comes through here too,
   * or a plugin tool returned without its activate and its window.
   */
  private hold(tool: Tool): void {
    if (tool === this.tool) {
      return;
    }
    if (tool === 'blur' && !this.activeLayerIsRaster) return;
    const prevTool = this.tool;
    toolSpec(prevTool)?.deactivate?.(this.pluginHost());
    this.closePluginWindow();
    this.tool = tool;
    if (!this.syncingRasterBrush && this.activeLayerIsRaster) {
      this.pendingHydratedFallbackTool = null;
      this.pendingHydratedPreferredTool = null;
      this.syncPluginsToRasterBrushes();
      const synced = syncRasterBrushForToolChange(
        tool,
        this.rasterBrushId,
        this.brushType,
        this.rasterBrushMemory,
        rasterBrushes,
        prevTool,
      );
      if (synced !== this.rasterBrushId) {
        this.rasterBrushId = synced;
      }
    }
    // Only on the way in: picked again, it is already active, and a second
    // activate with no deactivate between opened its window twice.
    toolSpec(tool)?.activate?.(this.pluginHost());
  }

  /**
   * Swaps outline and fill (reference: the `X` button between the two
   * swatches, `bundle:7786-7790`). An eraser has no colour to swap into, so
   * it gives way to the pencil, the same rule a pick from the grid follows.
   */
  swapColors(): void {
    const outline = this.brushColor;
    const fill = this.fillColor;
    this.fillColor = outline;
    if (this.tool === 'eraser' || this.tool === 'mega-eraser') {
      this.hold('pencil');
    }
    // Through the pick's own rule: under Multator a white that became the
    // outline arms the eraser, as it does from the grid and the pipette.
    this.setBrushColor(fill);
  }

  /** Keeps a color in the saved grid (reference AddColourToPalette). */
  addColorToPalette(color: string): void {
    const next = addPaletteColor(this.palette, color, this.settings.paletteLimit, this.paletteCursor);
    this.palette = next.palette;
    this.paletteCursor = next.cursor;
    savePalette(this.palette);
  }

  /** Keeps the current brush color in the saved grid (reference: «добавить в палитру»). */
  addCurrentColorToPalette(): void {
    this.addColorToPalette(this.brushColor);
  }

  /**
   * A picked color lands on the outline (left button) or the fill (right
   * button) — reference PickColour / OnPickColour. An eraser gives way to the
   * pencil; other tools keep drawing. A pick from outside the grid (pipette,
   * browser eyedropper) is also kept in the grid, the reference's
   * `paletteAutoAdd` default. `keepTool`: the colour only, whatever is in the
   * hand (a finger held on the sheet — owner, after the seventeenth audit).
   */
  pickColor(color: string, target: 'outline' | 'fill', fromGrid = false, keepTool = false): void {
    // The browser's eyedropper answers for itself: whatever is not a colour
    // stays out of the brush, where every stroke after it failed the schema.
    const hex = parseColourInput(color);
    if (!hex) return;
    if (!keepTool && (this.tool === 'eraser' || this.tool === 'mega-eraser')) {
      // By the colour's rule: a fill picked over a white outline under
      // Multator handed out a white pencil.
      this.hold(toolAfterColorChange(this.brushColor, this.ux) ?? 'pencil');
    }
    if (target === 'fill') {
      this.fillColor = hex;
    } else if (keepTool) {
      // Past «a colour is the pencil»: under Multator the held finger took
      // the eraser away after all. A white pencil still becomes the eraser.
      this.brushColor = hex;
      this.keepColourRules();
    } else {
      this.setBrushColor(hex);
    }
    if (!fromGrid && this.ux.colorGrid && this.settings.paletteAutoAdd) {
      this.addColorToPalette(hex);
    }
  }

  removePaletteColor(color: string): void {
    this.palette = removePaletteColor(this.palette, color);
    savePalette(this.palette);
  }

  /** Reference LoadPalette(colours, true): the grid becomes exactly these colors. */
  replacePalette(colours: readonly string[]): void {
    this.palette = uniqueColours(colours).slice(-this.settings.paletteLimit);
    this.paletteCursor = 0;
    savePalette(this.palette);
  }

  /** Reference MergePalette: adds what the grid lacks; returns the counts for the UI to report. */
  mergePalette(colours: readonly string[]): { added: number; skipped: number } {
    const merged = mergePalettes(this.palette, colours, this.settings.paletteLimit);
    this.palette = merged.palette;
    savePalette(this.palette);
    return merged;
  }

  /** False when the storage refused: the palette lives until the tab closes, and the box says so. */
  saveCurrentPalette(name: string): boolean {
    this.savedPalettes = withSavedPalette(this.savedPalettes, name, this.palette);
    return saveSavedPalettes(this.savedPalettes);
  }

  /** The reference's `palettes.json`. */
  exportSavedPalettes(): string {
    return exportPalettes(this.savedPalettes);
  }

  /** Reads such a file; how many palettes landed and whether storage kept them, for the sheet to report. */
  importSavedPalettes(raw: string): { loaded: number; stored: boolean } {
    const { palettes, loaded } = importPalettes(this.savedPalettes, raw);
    this.savedPalettes = palettes;
    return { loaded, stored: saveSavedPalettes(this.savedPalettes) };
  }

  /** «Удалить все» — the sheet asks first. */
  deleteAllSavedPalettes(): void {
    this.savedPalettes = [];
    saveSavedPalettes(this.savedPalettes);
  }

  deleteSavedPalette(id: number): void {
    this.savedPalettes = this.savedPalettes.filter((p) => p.id !== id);
    saveSavedPalettes(this.savedPalettes);
  }

  /** Color choice from the palette/picker; under Multator white arms the eraser, anything else the pencil. */
  setBrushColor(color: string): void {
    this.brushColor = color.toLowerCase();
    const tool = toolAfterColorChange(this.brushColor, this.ux);
    // Through the switch every tool change takes: a plugin tool written over
    // kept its window and never heard its deactivate, and a live transform
    // went on under the pencil.
    if (tool && tool !== this.tool && this.leaveTransform()) {
      this.hold(tool);
    }
  }

  /** Put an item in a panel, at `index` or at its end. */
  movePanelItem(id: string, slot: PanelSlot, index?: number): void {
    this.panels = movePanelItem(this.panels, id, slot, index);
    this.unfoldAt(id);
    this.ensureActiveLayerVisible();
    this.keepToolOnPanel();
    this.persistUiConfig();
  }

  /**
   * `persist: false` while a window is being dragged: the whole UI config
   * went to storage on every pointer sample. The release writes it once.
   */
  setFloatPos(id: string, x: number, y: number, persist = true): void {
    this.floatPos = { ...this.floatPos, [id]: { x: Math.round(x), y: Math.round(y) } };
    if (persist) {
      this.persistUiConfig();
    }
  }

  /** Put the whole arrangement back at once (a workspace, or an undone drag). */
  setPanels(panels: PanelLayout): void {
    this.panels = panels;
    this.ensureActiveLayerVisible();
    this.keepToolOnPanel();
    this.persistUiConfig();
  }

  /**
   * Saves the arrangement under a name, replacing one of the same name — asked
   * first when that one is laid out otherwise. False on a «no».
   */
  saveWorkspace(name: string): boolean {
    // Cut as a file's names are (owner, 14th audit): a clash that makes is asked about.
    const stored = workspaceName(name);
    // Another tab's saves are kept: this list may be older than the stored one.
    this.workspaces = loadWorkspaces(this.workspaces);
    const same = this.workspaces.find((w) => w.name === stored);
    if (
      same
      && !samePanels(same.panels, this.panels, same.floatPos, this.floatPos)
      && !this.confirmed(t('arrange.overwrite_confirm', { name: same.name }))
    ) {
      return false;
    }
    this.workspaces = withWorkspace(
      this.workspaces,
      stored,
      $state.snapshot(this.panels),
      $state.snapshot(this.floatPos),
    );
    saveWorkspaces(this.workspaces);
    return true;
  }

  /** False when the panels made by hand were kept (the question got a «no»). */
  applyWorkspace(id: number): boolean {
    const workspace = this.workspaces.find((w) => w.id === id);
    if (!workspace) {
      return false;
    }
    if (!this.mayReplacePanels(
      workspace.panels,
      this.preset,
      t('arrange.workspace_confirm', { name: workspace.name }),
      workspace.floatPos,
    )) {
      return false;
    }
    // A stored workspace is a runes proxy here, which structuredClone refuses:
    // snapshot it back to plain data before it becomes the live arrangement.
    const plain = $state.snapshot(workspace);
    this.floatPos = plain.floatPos;
    this.setPanels(plain.panels);
    return true;
  }

  /** One arrangement as a file: the named one, or the live one by default. */
  exportWorkspace(id?: number): string {
    const picked = id === undefined ? undefined : this.workspaces.find((w) => w.id === id);
    const workspace = picked ? $state.snapshot(picked) : undefined;
    return exportWorkspace(
      workspace?.name ?? currentName(),
      workspace?.panels ?? $state.snapshot(this.panels),
      workspace?.floatPos ?? $state.snapshot(this.floatPos),
    );
  }

  /**
   * Reads such a file; returns how many arrangements landed, and how many kept
   * their own here — a workspace of the same name laid out otherwise is asked
   * about first, as «Сохранить» asks (owner, 13th audit).
   */
  importWorkspaces(raw: string): { loaded: number; kept: number } {
    this.workspaces = loadWorkspaces(this.workspaces);
    const clash = workspaceConflicts(this.workspaces, raw);
    const replace = clash.length === 0 || this.confirmed(
      clash.length === 1
        ? t('arrange.import_overwrite_confirm', { name: clash[0] })
        : t('arrange.import_overwrite_many_confirm', { names: clash.map((name) => `«${name}»`).join(', ') }),
    );
    const keep = new Set(replace ? [] : clash);
    const { workspaces, loaded } = importWorkspaces(this.workspaces, raw, keep);
    this.workspaces = workspaces;
    saveWorkspaces(this.workspaces);
    // A file from another machine names keys of plugins this one has not got:
    // as a window, such a key was an empty frame nothing could close. While
    // the installed plugins are still loading, their own cleaning is to come.
    if (this.pluginsVersion > 0) {
      this.dropGhostKeys();
    }
    return { loaded, kept: keep.size };
  }

  deleteWorkspace(id: number): void {
    const name = this.workspaces.find((w) => w.id === id)?.name ?? '';
    this.whenConfirmed(t('arrange.delete_confirm', { name }), () => {
      // By name, from the stored list: another tab's saves stay, and an id read
      // here may be another workspace there.
      this.workspaces = loadWorkspaces(this.workspaces).filter((w) => w.name !== name);
      saveWorkspaces(this.workspaces);
    }, t('ask.delete'));
  }

  /** Back into the panel this layout keeps it in. */
  showPanelItem(id: string): void {
    this.panels = showPanelItem(this.panels, id, presetPanels(this.preset));
    this.unfoldAt(id);
    this.persistUiConfig();
  }

  /** Off the shelf by the «+» beside the tools. */
  addPanelItem(id: string): void {
    this.panels = addPanelItem(this.panels, id, presetPanels(this.preset));
    this.unfoldAt(id);
    this.ensureActiveLayerVisible();
    this.persistUiConfig();
  }

  /**
   * A folded panel draws none of its items: a window put back, or an item
   * dropped on a folded column while arranging, would just vanish.
   */
  private unfoldAt(id: string): void {
    const at = slotOf(this.panels, id);
    if (at?.slot === 'left' || at?.slot === 'right') {
      this.sides[at.slot].collapsed = false;
    } else if (at && slotRow(at.slot)) {
      this.panelCollapsed = false;
    }
  }

  /** Hidden ↔ back where this layout puts it. */
  togglePanelItem(id: string): void {
    this.panels = panelItemVisible(this.panels, id)
      ? hidePanelItem(this.panels, id)
      : showPanelItem(this.panels, id, presetPanels(this.preset));
    this.ensureActiveLayerVisible();
    this.keepToolOnPanel();
    this.persistUiConfig();
  }

  /**
   * The one way into the document. The holder is a value, so a change to what
   * is inside it is heard by nobody until the holder itself is replaced —
   * which is what happens here, once, for every write the editor makes. The
   * wrapper is five fields; the layers array under it is the same one.
   */
  #write<T>(change: (doc: ToonDocument) => T): T {
    const wasOver = this.budgetShare > 1;
    const result = change(this.doc);
    this.doc = { ...this.doc };
    // Drawing is not held to the publish budget (owner, 2026-10-06); the
    // write that takes the mult over it is told so, once.
    if (!wasOver && this.budgetShare > 1) {
      this.canvasHint = { text: t('canvas.over_budget') };
    }
    return result;
  }

  /**
   * With the layers panel gone the user has no way to unhide a layer, so a
   * hidden active layer would be a dead canvas — make it visible again. The
   * other hidden layers stay hidden; this is a document change.
   */
  ensureActiveLayerVisible(): void {
    // The rows live on the timeline: with the timeline gone there is no way
    // to unhide a layer, so a hidden active one is a dead canvas.
    if (panelItemVisible(this.panels, 'timeline')) {
      return;
    }
    const layer = this.doc.layers[this.activeLayer];
    if (layer?.hidden) {
      this.#write((doc) => setLayerHidden(doc, this.activeLayer, false));
      this.touched = true;
    }
  }

  /**
   * The key of the tool in hand left the panels — a preset without it, the
   * shelf: the pencil comes back, as when the tool's plugin is removed
   * (owner, sixteenth audit). The pencil itself stays, key or no key.
   */
  private keepToolOnPanel(): void {
    if (this.tool !== 'pencil' && !this.availableTools.includes(this.tool)) {
      this.selectTool('pencil', 'outline', [...this.availableTools, 'pencil']);
    }
    // And the way back from a help tool: the pipette handed over a tool
    // whose key had left the panels while it was in hand.
    if (!this.availableTools.includes(this.previousDrawingTool)) {
      this.previousDrawingTool = 'pencil';
    }
  }

  /** The layer the next stroke goes into, or undefined while the document is swapped. */
  get activeLayerHidden(): boolean {
    return this.doc.layers[this.activeLayer]?.hidden ?? false;
  }

  /**
   * The one check every edit of a cell asks first: a hidden layer is not
   * edited — not drawn on, erased, pasted into, mirrored, transformed, touched
   * by a plugin, undone or redone (owner, twelfth audit). A refusal says why
   * in the canvas's live line; the undo stack stays as it was. Adding,
   * deleting, moving and showing layers and frames are not edits of a cell.
   */
  mayEdit(layers: readonly number[] = [this.activeLayer], history = false): boolean {
    // A locked layer refuses what is new but takes its own history back
    // and forth (layer-locks.ts); a hidden one refuses both.
    const refusal = editRefusal(this.doc, this.layerLocks, layers, history);
    if (refusal === null) {
      return true;
    }
    this.canvasHint = { text: t(refusal === 'hidden' ? 'canvas.hidden_layer' : 'canvas.locked_layer') };
    return false;
  }

  /**
   * A write the format had no room for (the frame's strokes, the mult's
   * strokes): the refusal is said in the canvas's live line, like a hidden
   * layer's. True when it was such a limit.
   */
  private refuseAtLimit(err: unknown): boolean {
    const text = formatLimitHint(err);
    if (text) {
      this.canvasHint = { text };
    }
    return text !== null;
  }

  /**
   * Keeps the active tool valid and remembers the last tool per layer kind
   * when moving between vector and raster layers.
   */
  private syncToolForLayerKind(wasRaster: boolean): void {
    const prevLastRasterTool = this.lastRasterTool;
    const next = switchToolForLayerKind(
      wasRaster,
      this.activeLayerIsRaster,
      this.tool,
      this.previousDrawingTool,
      this.availableTools,
      { lastVectorTool: this.lastVectorTool, lastRasterTool: this.lastRasterTool },
    );
    this.lastVectorTool = next.memory.lastVectorTool;
    this.lastRasterTool = next.memory.lastRasterTool;
    this.previousDrawingTool = next.previousDrawingTool;

    this.syncPluginsToRasterBrushes();
    const resolved = resolveLayerSwitchRasterBrush({
      wasRaster,
      isRaster: this.activeLayerIsRaster,
      currentTool: this.tool,
      fallbackTool: next.tool,
      prevLastRasterTool,
      currentBrushId: this.rasterBrushId,
      currentBrushType: this.brushType,
      pendingHydrationFallbackTool: this.pendingHydratedFallbackTool,
      memory: this.rasterBrushMemory,
      registry: rasterBrushes,
      hydrated: this.isBrushSourceHydrated(this.rasterBrushId),
      isEligibleRasterTool: isRasterTool,
    });
    this.syncingRasterBrush = resolved.preserveBrushId;
    try {
      if (resolved.brushType) {
        this.brushType = resolved.brushType;
      }
      if (resolved.tool !== this.tool) {
        this.hold(resolved.tool);
      }
      if (resolved.brushId !== this.rasterBrushId) {
        this.rasterBrushId = resolved.brushId;
      }
      this.pendingHydratedFallbackTool = resolved.pendingHydrationFallbackTool;
      this.pendingHydratedPreferredTool = nextPendingHydratedPreferredTool({
        wasRaster,
        isRaster: this.activeLayerIsRaster,
        pendingHydrationFallbackTool: resolved.pendingHydrationFallbackTool,
        prevLastRasterTool,
        currentPreferredTool: this.pendingHydratedPreferredTool,
      });
    } finally {
      this.syncingRasterBrush = false;
    }
  }

  selectLayer(index: number): void {
    if (index >= 0 && index < this.doc.layers.length && this.leaveTransform()) {
      const wasRaster = this.activeLayerIsRaster;
      if (!keepsSelection(this.selection, { frame: this.activeFrame, layer: index })) {
        // The block being played stays: collapsed by a press on a row, the
        // next preview ran the whole mult instead of the range picked.
        this.selection = { frames: this.playing ? this.selection.frames : [this.activeFrame], layers: [index] };
      }
      this.activeLayer = index;
      this.syncToolForLayerKind(wasRaster);
      if (this.activeTileState && this.activeTileState.target.row !== this.doc.layers[index]) {
        if (!this.syncUnmountCleanTileSurface()) {
          void this.unmountActiveTileSurface();
        }
      }
    }
  }

  /** How far the document reaches, in timeline cells. */
  get cellBounds(): { frames: number; layers: number } {
    return { frames: frameCount(this.doc), layers: this.doc.layers.length };
  }

  /**
   * A timeline cell click. 'set' moves the active cell and collapses the
   * selection onto it; 'range' (Shift) spans from the active cell to this
   * one; 'toggle' (Ctrl) adds or removes this layer, leaving the active cell
   * where it is.
   */
  selectCell(frame: number, layer: number, mode: 'set' | 'range' | 'toggle' = 'set'): void {
    if (this.playing || !this.leaveTransform()) {
      return;
    }
    if (mode === 'range') {
      this.selection = rangeSelection(
        { frame: this.activeFrame, layer: this.activeLayer },
        { frame, layer },
        this.cellBounds,
      );
      return;
    }
    if (mode === 'toggle') {
      const toggled = toggleLayerInSelection(this.selection, { frame, layer }, this.activeLayer);
      if (toggled) {
        this.selection = toggled;
        return;
      }
      // Ctrl had nothing to say about this cell — the reference falls through
      // to a plain click rather than swallowing it.
    }
    this.selectFrame(frame);
    this.selectLayer(layer);
  }

  /**
   * Adds an empty layer where the preset puts it — under the active one in
   * Toonio (`bundle:8485-8487`), over it elsewhere — and makes it active.
   * Ctrl asks for the other side. The name follows the session counter, so
   * two layers never share one however the stack is reordered.
   */
  addLayerAtActive(ctrlKey = false, kind?: DefaultLayerKind): void {
    if (this.deferForRasterTransform(() => this.addLayerAtActive(ctrlKey, kind))) return;
    if (this.deferForTileSurface(() => this.addLayerAtActive(ctrlKey, kind))) return;
    if (this.playing || this.doc.layers.length >= MAX_LAYERS || !this.leaveTransform()) {
      return;
    }
    const chosenKind: DefaultLayerKind = kind ?? this.defaultLayerKind;
    const effectiveKind: Layer['kind'] = chosenKind === 'raster' ? 'raster' : undefined;
    const wasRaster = this.activeLayerIsRaster;
    const at = newLayerIndex(this.activeLayer, this.ux.newLayerPosition, ctrlKey);
    // One undo step, as a new frame is (critique, 2026-10-18): Z takes it back.
    const before = this.takeStructure();
    this.activeLayer = this.#write((doc) => addLayer(doc, at, true, effectiveKind));
    this.layerColors.splice(at, 0, this.layerCounter % LAYER_TAGS);
    this.layerLocks.splice(at, 0, false);
    this.layerCounter++;
    this.#write((doc) => renameLayer(doc, at, t('layer.default_name', { n: this.layerCounter })));
    // The selection holds layer numbers, and every one from `at` up has just
    // shifted: left alone, the lasso and H took the layer under the old number.
    this.collapseSelection();
    this.pushStructure(before);
    this.syncToolForLayerKind(wasRaster);
    if (kind !== undefined && this.defaultLayerKind !== kind) {
      this.defaultLayerKind = kind;
      this.persistUiConfig();
    }
  }

  /** What the panel calls a layer: its stored name, or its position. */
  layerLabel(index: number): string {
    return this.doc.layers[index]?.name ?? t('layer.default_name', { n: index + 1 });
  }

  get activeLayerIsRaster(): boolean {
    return this.doc.layers[this.activeLayer]?.kind === 'raster';
  }

  /** Names a layer (double click in the panel); a blank name goes back to the position. */
  renameActiveLayer(index: number, name: string): void {
    if (this.playing || !this.doc.layers[index]) {
      return;
    }
    this.#write((doc) => renameLayer(doc, index, name));
    this.touched = true;
  }

  removeActiveLayer(): void {
    if (this.deferForRasterTransform(() => this.removeActiveLayer())) return;
    if (this.deferForTileSurface(() => this.removeActiveLayer())) return;
    if (this.playing || this.doc.layers.length <= 1 || !this.leaveTransform()) {
      return;
    }
    const removed = this.activeLayer;
    this.whenConfirmed(t('layer.delete_confirm', { name: this.layerLabel(removed) }), () => {
      const wasRaster = this.activeLayerIsRaster;
      const before = this.takeStructure();
      this.#write((doc) => removeLayer(doc, removed));
      this.layerColors.splice(removed, 1);
      this.layerLocks.splice(removed, 1);
      this.activeLayer = activeLayerAfterRemove(this.activeLayer, removed, this.doc.layers.length);
      this.collapseSelection();
      this.pushStructure(before);
      this.syncToolForLayerKind(wasRaster);
    }, t('ask.delete'));
  }

  layerMergeRefusal(upperIndex: number): 'hidden' | 'locked' | 'blend' | null {
    const lowerIndex = upperIndex - 1;
    return editRefusal(this.doc, this.layerLocks, [lowerIndex, upperIndex])
      ?? (this.doc.layers[lowerIndex]?.blend || this.doc.layers[upperIndex]?.blend ? 'blend' : null);
  }

  async mergeLayerDown(upperIndex: number): Promise<boolean> {
    const rows = this.doc.layers;
    const upper = rows[upperIndex];
    const lower = rows[upperIndex - 1];
    const available = () => !this.playing && !this.gestureHeld && !this.layerMergeRefusal(upperIndex);
    if (!upper || !lower || this.layerMergePending || !available() || !this.leaveTransform()) return false;
    const opened = this.docOpens;
    const revision = this.timelineRevision;
    this.layerMergePending = true;
    try {
      if (this.rasterStrokePending) await this.settleRasterStrokes();
      if (this.hasMountedTileSurface) {
        const unmounted = await this.unmountActiveTileSurface();
        if (!unmounted) return false;
      }
      const doc = this.doc;
      const current = () => this.doc === doc && this.docOpens === opened && this.timelineRevision === revision
        && doc.layers[upperIndex] === upper && doc.layers[upperIndex - 1] === lower
        && !this.transform && !this.rasterStrokePending && available();
      if (!current()) return false;
      const plan = planLayerMerge(doc, upperIndex);
      if (plan.kind === 'vector') {
        this.applyLayerMerge(upperIndex, plan.frames);
        return true;
      }
      return await withRasterStorage(async (writeAssets) => {
        if (!current()) return false;
        const frames = await rasterizeLayerMerge(doc, upperIndex, plan.frames,
          (hash, blob) => writeAssets(new Map([[hash, blob]])), current);
        if (!frames || !current()) return false;
        this.applyLayerMerge(upperIndex, frames, 'raster');
        return true;
      });
    } catch (error) {
      if (this.docOpens === opened) {
        console.warn('layer merge failed:', error);
        this.canvasHint = { text: t(error instanceof RasterMemoryLimitError
          ? 'canvas.raster_memory_limit' : 'layer.merge_failed') };
      }
      return false;
    } finally {
      this.layerMergePending = false;
    }
  }

  private applyLayerMerge(upperIndex: number, frames: Cell[], kind?: Layer['kind']): void {
    this.syncUnmountCleanTileSurface();
    const wasRaster = this.activeLayerIsRaster;
    const before = this.takeStructure();
    this.#write((doc) => mergeLayerDown(doc, upperIndex, frames, kind));
    this.layerColors.splice(upperIndex, 1);
    this.layerLocks.splice(upperIndex, 1);
    this.activeLayer = upperIndex - 1;
    this.collapseSelection();
    before.redo = this.takeStructure();
    this.pushStructure(before);
    this.syncToolForLayerKind(wasRaster);
  }

  /**
   * Moves a layer; the moved layer keeps the selection. Unlike the frame
   * operations this is allowed during playback: it changes no frame index,
   * only what the composite shows — and a drag cancelled after playback
   * started must be able to put the layer back.
   *
   * One undo step (owner, 14th audit), structure like a delete: allowed on a
   * hidden layer. `merge` folds it into the move on top of the history — the
   * steps of one drag are one step, and a drag cancelled back to where it
   * began leaves none.
   */
  moveLayerTo(from: number, to: number, merge = false): void {
    if (from === to || to < 0 || to >= this.doc.layers.length
      || !this.leaveTransform() || this.rasterTransformPending) {
      return;
    }
    if (!merge && this.deferForTileSurface(() => this.moveLayerTo(from, to, merge))) return;
    if (this.activeTileState && !this.syncUnmountCleanTileSurface()) {
      void this.settleRasterStrokes().then((ok) => {
        if (ok) void this.unmountActiveTileSurface();
      });
      return;
    }
    const top = this.edits[this.edits.length - 1];
    const folded = merge && top && !Array.isArray(top) && top.moved && structureIntact(this.doc, top.snap)
      ? top
      : undefined;
    const before = folded ?? this.takeStructure();
    this.#write((doc) => moveLayer(doc, from, to));
    this.layerColors.splice(to, 0, ...this.layerColors.splice(from, 1));
    this.layerLocks.splice(to, 0, ...this.layerLocks.splice(from, 1));
    this.activeLayer = activeLayerAfterMove(this.activeLayer, from, to);
    this.collapseSelection();
    if (folded) {
      this.edits = this.edits.slice(0, -1);
      if (folded.snap.layers.every((layer, i) => layer === this.doc.layers[i])) {
        this.touched = true;
        return;
      }
    }
    before.moved = { from: folded?.moved?.from ?? from, to };
    before.redo = this.takeStructure();
    this.pushStructure(before);
  }

  /** The swatch a row paints itself with; a layer added before this existed cycles. */
  layerColor(index: number): number {
    return this.layerColors[index] ?? index % LAYER_TAGS;
  }

  /** Click on the tag: the next of the six swatches. */
  cycleLayerColor(index: number): void {
    if (!this.doc.layers[index]) {
      return;
    }
    this.layerColors[index] = (this.layerColor(index) + 1) % LAYER_TAGS;
    this.touched = true;
  }

  toggleLayerHidden(index: number): void {
    const layer = this.doc.layers[index];
    if (!layer || !this.leaveTransform()) {
      return;
    }
    this.#write((doc) => setLayerHidden(doc, index, !layer.hidden));
    this.touched = true;
  }

  /** How strongly a layer shows, percent; a document change, not an undo step, as hiding is. */
  /**
   * How strongly a layer shows, percent: a step of undo with its redo, as a
   * layer move (owner, 2026-11-16). `merge` folds it into the step on top —
   * one drag of the slider is one step.
   */
  setLayerOpacity(index: number, percent: number, merge = false): void {
    const layer = this.doc.layers[index];
    if (!layer || (layer.opacity ?? 100) === Math.min(100, Math.max(0, Math.round(percent)))) {
      return;
    }
    this.#writeLook((doc) => setLayerOpacity(doc, index, percent), merge);
  }

  /** How a layer is laid over what is under it: a step of undo with its redo. */
  setLayerBlend(index: number, blend: BlendMode | 'normal'): void {
    const layer = this.doc.layers[index];
    if (!layer || (layer.blend ?? 'normal') === blend) {
      return;
    }
    this.#writeLook((doc) => setLayerBlend(doc, index, blend));
  }

  /** A change of a layer's look, filed as a structure step (the snapshot keeps every look). */
  #writeLook(change: (doc: ToonDocument) => void, merge = false): void {
    if (this.deferForRasterTransform(() => this.#writeLook(change, merge))) return;
    if (this.deferForTileSurface(() => this.#writeLook(change, merge))) return;
    if (this.playing || !this.leaveTransform()) {
      return;
    }
    const top = this.edits[this.edits.length - 1];
    const folded = merge && top && !Array.isArray(top) && top.looked && structureIntact(this.doc, top.snap)
      ? top
      : undefined;
    const before = folded ?? this.takeStructure();
    this.#write(change);
    if (folded) {
      this.edits = this.edits.slice(0, -1);
      // The drag came back to where it started: no step is left.
      const back = this.doc.layers.every((layer, l) =>
        layer.opacity === folded.snap.looks[l]?.opacity
        && layer.blend === folded.snap.looks[l]?.blend
        && JSON.stringify(layer.keyframes ?? null) === JSON.stringify(folded.snap.looks[l]?.keyframes ?? null));
      if (back) {
        this.touched = true;
        return;
      }
    }
    before.looked = true;
    before.redo = this.takeStructure();
    this.pushStructure(before);
  }

  /** Switches between Draw mode (clean sheet, drawing tools) and Animate mode (layer keyframes, no drawing). */
  setMode(next: 'draw' | 'animate'): void {
    if (this.mode === next) return;
    if (next === 'animate') {
      if (this.deferForRasterTransform(() => this.setMode('animate'))) return;
      if (this.deferForTileSurface(() => this.setMode('animate'))) return;
      if (!this.leaveTransform()) return;
    }
    this.mode = next;
  }

  toggleAnimateMode(): void {
    this.setMode(this.mode === 'animate' ? 'draw' : 'animate');
  }

  /** Evaluates the layer's transform & opacity at `frameIndex` (defaults to active layer & displayed frame). */
  layerKeyframeState(layerIndex = this.activeLayer, frameIndex = this.displayedFrame): EvaluatedKeyframe {
    const layer = this.doc.layers[layerIndex];
    return layer ? evaluateLayerKeyframes(layer, frameIndex) : IDENTITY_KEYFRAME;
  }

  hasKeyframeAt(layerIndex = this.activeLayer, frameIndex = this.activeFrame): boolean {
    const layer = this.doc.layers[layerIndex];
    return layer ? hasKeyframe(layer, frameIndex) : false;
  }

  keyframeAt(layerIndex = this.activeLayer, frameIndex = this.activeFrame): LayerKeyframe | undefined {
    const layer = this.doc.layers[layerIndex];
    return layer ? findKeyframe(layer, frameIndex) : undefined;
  }

  canEditLayerKeyframes(layerIndex = this.activeLayer, announce = false): boolean {
    const layer = this.doc.layers[layerIndex];
    if (!layer || this.playing) return false;
    if (layer.hidden) {
      if (announce) this.canvasHint = { text: t('canvas.hidden_layer') };
      return false;
    }
    if (this.layerLocked(layerIndex)) {
      if (announce) this.canvasHint = { text: t('canvas.locked_layer') };
      return false;
    }
    return true;
  }

  /** Tick that transform/pivot edits currently target (`activeFrame` when `autoKey` is on or on a keyframe; governing keyframe otherwise). */
  editableKeyframeTick(layerIndex = this.activeLayer, frameIndex = this.activeFrame): number {
    return this.#targetKeyframeTick(layerIndex, frameIndex);
  }

  #targetKeyframeTick(layerIndex: number, frameIndex: number): number {
    const layer = this.doc.layers[layerIndex];
    if (!layer) return frameIndex;
    if (this.autoKey || hasKeyframe(layer, frameIndex)) return frameIndex;
    return governingKeyframeTick(layer, frameIndex) ?? 0;
  }

  /** Updates the active layer's transform/opacity keyframe (creating one at `activeFrame` when `autoKey` is on). */
  setActiveLayerTransform(patch: Partial<EvaluatedKeyframe>, merge = false, announce = false): boolean {
    const layerIndex = this.activeLayer;
    if (!this.canEditLayerKeyframes(layerIndex, announce)) return false;
    const targetTick = this.#targetKeyframeTick(layerIndex, this.activeFrame);
    const layer = this.doc.layers[layerIndex];
    const base = evaluateLayerKeyframes(layer, targetTick);
    const next: EvaluatedKeyframe = {
      x: patch.x ?? base.x,
      y: patch.y ?? base.y,
      sx: patch.sx ?? base.sx,
      sy: patch.sy ?? base.sy,
      r: patch.r ?? base.r,
      px: patch.px ?? base.px,
      py: patch.py ?? base.py,
      o: patch.o ?? base.o,
    };
    const existingEase = findKeyframe(layer, targetTick)?.ease;
    this.#writeLook((doc) => {
      setLayerKeyframe(doc.layers[layerIndex], keyframeFromEvaluated(targetTick, next, existingEase));
    }, merge);
    return true;
  }

  /** Moves the active layer's pivot while compensating `(x, y)` so artwork stays put on this tick. */
  moveActiveLayerPivot(newPx: number, newPy: number, merge = false, announce = false): boolean {
    const layerIndex = this.activeLayer;
    if (!this.canEditLayerKeyframes(layerIndex, announce)) return false;
    const targetTick = this.#targetKeyframeTick(layerIndex, this.activeFrame);
    const cur = evaluateLayerKeyframes(this.doc.layers[layerIndex], targetTick);
    const compensated = compensatePivotMove(cur, newPx, newPy);
    return this.setActiveLayerTransform(compensated, merge, announce);
  }

  /** Adds or removes a keyframe at `(layerIndex, frameIndex)`. */
  toggleKeyframeAt(layerIndex = this.activeLayer, frameIndex = this.activeFrame): boolean {
    if (!this.canEditLayerKeyframes(layerIndex, true)) return false;
    const layer = this.doc.layers[layerIndex];
    if (frameIndex < 0 || frameIndex >= layer.frames.length) return false;
    if (hasKeyframe(layer, frameIndex)) {
      this.#writeLook((doc) => {
        removeLayerKeyframe(doc.layers[layerIndex], frameIndex);
      });
    } else {
      const ev = evaluateLayerKeyframes(layer, frameIndex);
      this.#writeLook((doc) => {
        setLayerKeyframe(doc.layers[layerIndex], keyframeFromEvaluated(frameIndex, ev));
      });
    }
    return true;
  }

  removeKeyframeAt(layerIndex: number, frameIndex: number): boolean {
    if (!this.canEditLayerKeyframes(layerIndex, true)) return false;
    if (!this.hasKeyframeAt(layerIndex, frameIndex)) return false;
    this.#writeLook((doc) => {
      removeLayerKeyframe(doc.layers[layerIndex], frameIndex);
    });
    return true;
  }

  /**
   * Removes keyframes covered by the current timeline selection (or active
   * layer + active frame when nothing is spanned) in one undoable step,
   * without touching drawing frames.
   */
  removeSelectedKeyframes(): boolean {
    if (this.playing) return false;
    const { layers, from, count } = deleteReach(this.selection, this.activeFrame, this.activeLayer);
    const targets: { layer: number; tick: number }[] = [];
    for (const layerIndex of layers) {
      if (!this.canEditLayerKeyframes(layerIndex, layers.length === 1 && count === 1)) continue;
      const layer = this.doc.layers[layerIndex];
      if (!layer) continue;
      for (let tick = from; tick < from + count; tick++) {
        if (hasKeyframe(layer, tick)) targets.push({ layer: layerIndex, tick });
      }
    }
    if (targets.length === 0) return false;
    this.#writeLook((doc) => {
      for (const { layer, tick } of targets) {
        removeLayerKeyframe(doc.layers[layer], tick);
      }
    });
    return true;
  }

  /** At the last key, offer the movement the artist just finished. */
  keyframeTransitionAt(layerIndex = this.activeLayer, frameIndex = this.activeFrame) {
    const keys = this.doc.layers[layerIndex]?.keyframes;
    if (!keys || keys.length < 2 || frameIndex < keys[0].f) return;
    const last = keys.length - 1;
    const end = frameIndex === keys[last].f ? last : keys.findIndex((key) => key.f > frameIndex);
    if (end > 0) return { source: keys[end - 1], end: keys[end].f };
  }

  setKeyframeEaseAt(layerIndex: number, frameIndex: number, ease: KeyframeEase | undefined): boolean {
    if (!this.canEditLayerKeyframes(layerIndex, true)) return false;
    // An explicit key may prepare a future transition. Between keys, edit
    // the outgoing easing of the previous key regardless of auto-key.
    const source = this.keyframeAt(layerIndex, frameIndex) ?? this.keyframeTransitionAt(layerIndex, frameIndex)?.source;
    if (!source) return false;
    this.#writeLook((doc) => {
      setKeyframeEase(doc.layers[layerIndex], source.f, ease);
    });
    return true;
  }

  moveKeyframeAt(layerIndex: number, fromTick: number, toTick: number, merge = false): boolean {
    if (!this.canEditLayerKeyframes(layerIndex, false)) return false;
    const layer = this.doc.layers[layerIndex];
    if (fromTick === toTick || !hasKeyframe(layer, fromTick) || toTick < 0 || toTick >= layer.frames.length) {
      return false;
    }
    this.#writeLook((doc) => {
      moveLayerKeyframe(doc.layers[layerIndex], fromTick, toTick);
    }, merge);
    return true;
  }

  copyKeyframeAt(layerIndex: number, frameIndex: number): boolean {
    const kf = this.keyframeAt(layerIndex, frameIndex);
    if (!kf) return false;
    this.keyframeClipboard = cloneKeyframe(kf);
    return true;
  }

  pasteKeyframeAt(layerIndex: number, frameIndex: number): boolean {
    if (!this.keyframeClipboard || !this.canEditLayerKeyframes(layerIndex, true)) return false;
    const layer = this.doc.layers[layerIndex];
    if (frameIndex < 0 || frameIndex >= layer.frames.length) return false;
    const pasted = cloneKeyframe({ ...this.keyframeClipboard, f: frameIndex });
    this.#writeLook((doc) => {
      setLayerKeyframe(doc.layers[layerIndex], pasted);
    });
    return true;
  }

  resetActiveLayerTransform(): boolean {
    return this.setActiveLayerTransform(IDENTITY_KEYFRAME, false, true);
  }

  clearActiveLayerKeyframes(layerIndex = this.activeLayer): boolean {
    if (!this.canEditLayerKeyframes(layerIndex, true)) return false;
    if (!this.doc.layers[layerIndex]?.keyframes?.length) return false;
    this.#writeLook((doc) => {
      clearLayerKeyframes(doc.layers[layerIndex]);
    });
    return true;
  }

  jumpToPrevKeyframe(): boolean {
    const layer = this.doc.layers[this.activeLayer];
    const prev = layer ? prevKeyframeTick(layer, this.activeFrame) : undefined;
    if (prev === undefined) return false;
    this.selectFrame(prev);
    return true;
  }

  jumpToNextKeyframe(): boolean {
    const layer = this.doc.layers[this.activeLayer];
    const next = layer ? nextKeyframeTick(layer, this.activeFrame) : undefined;
    if (next === undefined) return false;
    this.selectFrame(next);
    return true;
  }

  /** Locks a layer against new edits, or frees it; desk state, kept in the draft. */
  setLayerLocked(index: number, locked: boolean): void {
    if (!this.doc.layers[index]) {
      return;
    }
    while (this.layerLocks.length < this.doc.layers.length) this.layerLocks.push(false);
    this.layerLocks[index] = locked;
    this.touched = true;
  }

  layerLocked(index: number): boolean {
    return this.layerLocks[index] === true;
  }

  setPickSource(source: PickSource): void {
    this.pickSource = source;
    this.persistUiConfig();
  }

  /** Back to the arrangement this preset starts from. */
  resetPanels(): void {
    const next = presetPanels(this.preset);
    if (!this.mayReplacePanels(next)) {
      return;
    }
    this.setPanels(next);
  }

  /**
   * Whether the panels may become `next`. Asked only when that throws away an
   * arrangement made by hand — one that is neither `next` already nor the
   * current preset's own.
   */
  private mayReplacePanels(
    next: PanelLayout,
    id = this.preset,
    question?: string,
    nextPos: Record<string, { x: number; y: number }> = {},
  ): boolean {
    // The windows' places count (owner, 13th audit): the stored ones, and a
    // preset places none of its own.
    return samePanels(this.panels, next, this.floatPos, nextPos)
      || samePanels(this.panels, presetPanels(this.preset), this.floatPos, {})
      // Saved under a name, it is not lost: the list brings it back.
      || this.workspaces.some((w) => samePanels(this.panels, w.panels, this.floatPos, w.floatPos))
      || (question !== undefined
        ? this.confirmed(question)
        : this.confirmed(t('arrange.replace_confirm', { name: presets().find((p) => p.id === id)?.label ?? id })));
  }

  /** Every command the keys reach: the tools the register holds now, then the studio's own. */
  commands = $derived.by(() => {
    void this.pluginsVersion;
    return studioCommands(toolOrder().map((id) => ({ id, keys: toolKeyList(id) })));
  });
  /** What a press means now: the defaults with the person's changes over them. */
  keymap = $derived(buildKeymap(this.commands, this.settings.keymap));

  /** On raster layers, only raster-capable tools answer; otherwise the pen and mega-eraser answer only on the panel. */
  commandHere(id: string): boolean {
    if (id === toolCommand('blur') && !this.activeLayerIsRaster) return false;
    if (id.startsWith('tool:') && this.activeLayerIsRaster) {
      return this.availableTools.includes(id.slice('tool:'.length));
    }
    return id === toolCommand('feather') || id === toolCommand('mega-eraser')
      ? this.availableTools.includes(id.slice('tool:'.length))
      : true;
  }

  /** The keys of a command that work now: with single-letter keys off, its bare ones do not. */
  keysOf(command: string): readonly Chord[] {
    const keys = this.keymap.effective(command, (id) => this.commandHere(id));
    return this.settings.letterKeys ? keys : keys.filter((chord) => !isBare(chord));
  }

  /** The first key a button names on its plate. */
  keyLabel(command: string): string | undefined {
    const first = this.keysOf(command)[0];
    return first === undefined ? undefined : chordLabel(first);
  }

  /** All its keys, for `aria-keyshortcuts`. */
  keyAria(command: string): string | undefined {
    return this.keysOf(command).map(chordAria).join(' ') || undefined;
  }

  /**
   * A key hint as shown: with single-letter keys off, their letters go (owner,
   * 11th audit). Told its command, it names that command's keys if they moved.
   */
  keyHint(text: string, command?: string): string {
    const current = command !== undefined && this.keymap.moved(command)
      ? rewriteHint(text, this.keymap.bindings(command).map(chordLabel))
      : text;
    return this.settings.letterKeys ? current : withoutLetterKeys(current);
  }

  /** The key a frame-menu item names: as the table has it until the person moved it. */
  menuKey(action: FrameMenuAction, quickPalette: boolean): { aria: string; label: string } | null {
    const command = MENU_COMMANDS[action];
    if (!this.keymap.moved(command)) {
      return frameMenuKey(action, this.settings.letterKeys, quickPalette);
    }
    if (action === 'merge' && quickPalette) {
      return null;
    }
    const label = this.keyLabel(command);
    return label === undefined ? null : { aria: this.keyAria(command) ?? '', label };
  }

  /** Gives a command a key, in place of `replacing` or beside its others; whoever held it lets go. */
  assignKey(command: string, chord: Chord, replacing?: Chord): void {
    this.setSetting('keymap', assignChord(this.commands, this.settings.keymap, command, chord, replacing));
  }

  removeKey(command: string, chord: Chord): void {
    this.setSetting('keymap', removeChord(this.commands, this.settings.keymap, command, chord));
  }

  resetKey(command: string): void {
    this.setSetting('keymap', resetCommand(this.settings.keymap, command));
  }

  resetKeys(): void {
    this.setSetting('keymap', {});
  }

  /** The frame that should currently be on the canvas. */
  get displayedFrame(): number {
    return this.playing ? this.playbackFrame : this.activeFrame;
  }

  /** Whether onion-skin layers should currently render. */
  get showOnionSkin(): boolean {
    return onionSkinVisible(this.onionSkin, this.playing, this.mode === 'animate' ? 'pencil' : this.tool);
  }

  /** Onion layers for the canvas: fading neighbors, or Tonio's visited frames. */
  get onionSkinLayers(): OnionLayer[] {
    // In Draw mode neighbours follow the active layer's drawings (holds do not
    // ghost themselves). In Animate mode transforms interpolate per tick even
    // across a single held drawing, so neighbours step by frame ticks.
    const frames = this.doc.layers[this.activeLayer]?.frames ?? [];
    if (this.ux.onionMode === 'sides') {
      return this.mode === 'animate'
        ? onionSideLayers(this.activeFrame, frames.length, this.settings.onion)
        : onionByDrawings(frames, this.activeFrame, (active, count) => onionSideLayers(active, count, this.settings.onion));
    }
    return this.ux.onionMode === 'history'
      ? onionHistoryLayers(this.visitedFrames, this.activeFrame, frameCount(this.doc))
      : this.mode === 'animate'
        ? onionLayers(this.activeFrame, frames.length, ONION_SKIN_ALPHAS, this.ux.onionSides)
        : onionByDrawings(frames, this.activeFrame, (active, count) =>
          onionLayers(active, count, ONION_SKIN_ALPHAS, this.ux.onionSides));
  }

  /**
   * Which layers a ghost frame is drawn from. Tonio flattens every selected
   * layer into one ghost (`bundle:11035-11040`); the neighbor model shows the
   * active layer alone, so a static background is not painted twice.
   */
  get onionHistoryLayerIndices(): number[] {
    return this.ux.onionMode === 'history' ? [...this.selection.layers] : [this.activeLayer];
  }

  /** Toonop's onion window lays the current frame half through over the ghosts. */
  get onionBlends(): boolean {
    return this.showOnionSkin && this.ux.onionMode === 'sides' && this.settings.onion.blend;
  }

  /** One side of the onion window, or the blend, changed and kept. */
  setOnion(patch: Partial<Omit<OnionSettings, 'back' | 'ahead'>> & { back?: Partial<OnionSide>; ahead?: Partial<OnionSide> }): void {
    const onion = this.settings.onion;
    this.setSetting('onion', {
      ...onion,
      ...patch,
      back: { ...onion.back, ...patch.back },
      ahead: { ...onion.ahead, ...patch.ahead },
    });
  }

  toggleOnionSkin(): void {
    this.onionSkin = !this.onionSkin;
  }

  /**
   * Where a ruler laid afresh goes: the canvas tells, it alone knows what part
   * of the sheet is in view (rulerAcross). Null with no canvas mounted.
   */
  rulerPlacer: (() => Ruler) | null = null;

  /** The ruler out on the sheet, or null: never in the document. */
  get ruler(): Ruler | null {
    const ruler = this.settings.ruler;
    return ruler?.on ? ruler : null;
  }

  /**
   * Alt+R: the ruler out or away. Away, it keeps its place; out again, it
   * lies where it was left — unless that is off this sheet (another toon's
   * bigger one), where it is laid afresh across the part in view.
   */
  toggleRuler(): void {
    const ruler = this.settings.ruler;
    if (ruler?.on) {
      this.setSetting('ruler', { ...ruler, on: false });
      return;
    }
    const onSheet = ruler && ruler.x >= 0 && ruler.y >= 0 && ruler.x <= this.doc.width && ruler.y <= this.doc.height;
    const laid = onSheet ? ruler : this.rulerPlacer?.();
    if (laid) {
      this.placeRuler(laid);
    }
  }

  /** The ruler moved or turned by hand, out and kept at once. */
  placeRuler(ruler: Ruler): void {
    const { x, y, angle, length } = ruler;
    this.setSetting('ruler', { on: true, x, y, angle, length });
  }

  /** The zoom window: up with the hand, and for a moment after a wheel zoom. */
  get scaleMenuVisible(): boolean {
    return scaleMenuVisible(this.tool, this.scaleMenuUntil, Date.now());
  }

  /** Raises the zoom window for the reference's two seconds (wheel zoom). */
  flashScaleMenu(): void {
    this.scaleMenuUntil = Date.now() + SCALE_MENU_MS;
    clearTimeout(this.scaleMenuTimer);
    // The deadline alone is not reactive — something has to wake the view up
    // once it passes.
    this.scaleMenuTimer = setTimeout(() => {
      this.scaleMenuUntil = 0;
    }, SCALE_MENU_MS) as unknown as number;
  }

  /** Zoom around the last cursor position, falling back to the canvas centre. */
  /** `snap` false keeps a finer notch the 0.5 snap would round off (Ctrl and plus or minus). */
  zoomBy(delta: number, snap = true): void {
    const { width, height } = this.stage;
    const pivot = this.lastScalePivot ?? { x: width / 2, y: height / 2 };
    this.view = zoomAt(this.view, this.view.zoom + delta, pivot.x, pivot.y, this.stage, snap);
  }

  /** Slides the view by CSS pixels (the hand's arrow keys), never losing the sheet. */
  panBy(dx: number, dy: number): void {
    this.view = clampPan(
      { ...this.view, panX: this.view.panX + dx, panY: this.view.panY + dy },
      this.stage,
    );
  }

  /**
   * Turns the sheet to `angle` degrees about the middle of the table — what
   * is looked at stays there, as in every drawing program. Only the view: the
   * drawing, the export and the film are as upright as they were.
   */
  rotateTo(angle: number): void {
    const { width, height } = this.stage;
    this.view = rotateAt(this.view, angle, width / 2, height / 2, this.stage);
    this.flashScaleMenu();
  }

  /**
   * Opens a saved draft: the full reset of an import, but not an edit — the
   * record already exists, so `touched` stays as it was.
   */
  openDraft(doc: ToonDocument): void {
    this.replaceDoc(doc);
    this.layerCounter = doc.layers.length;
    this.visitedFrames = [0];
    this.edits = [];
    this.touched = false;
  }

  /** A clean sheet in place of the drawing, as the studio opens on: not an edit. */
  newSheet(): void {
    const doc = createDocument({
      frameRate: this.ux.defaultFps,
      layerKind: this.defaultLayerKind === 'raster' ? 'raster' : undefined,
    });
    renameLayer(doc, 0, t('layer.default_name', { n: 1 }));
    this.openDraft(doc);
    this.original = '';
  }

  /**
   * Opens an imported document: like a loaded draft, but it *is* an edit —
   * the local draft must keep it, so the document counts as touched.
   */
  importDoc(doc: ToonDocument): void {
    this.openDraft(doc);
    this.touched = true;
  }

  /**
   * Reference behaviour on opening a file: the grid takes the colours the
   * drawing uses, since the file carries no palette of its own.
   */
  stealPalette(doc: ToonDocument): void {
    this.palette = stealPalette(this.palette, doc, this.settings.paletteLimit);
    savePalette(this.palette);
  }

  /** Where the hand is, for the draft record to carry. */
  sessionState(): DraftState {
    const widths: Record<string, number> = {};
    const smooth: Record<string, number> = {};
    const minDistance: Record<string, number> = {};
    for (const [id, brush] of Object.entries(this.byTool)) {
      widths[id] = brush.width;
      smooth[id] = brush.smooth;
      minDistance[id] = brush.minDistance;
    }
    return {
      frame: this.activeFrame,
      layer: this.activeLayer,
      tool: this.tool,
      widths,
      smooth,
      minDistance,
      outline: this.brushColor,
      fill: this.fillColor,
      palette: this.palette.slice(),
      layerColors: this.layerColors.slice(),
      layerLocks: this.layerLocks.slice(),
      rasterBrushId: this.rasterBrushId,
    };
  }

  /** Puts it back after a draft is opened. Anything missing is left as it is. */
  restoreState(saved: DraftState): void {
    // Whatever brushes the draft wrote down, plus the ones already in hand:
    // a brush met for the first time takes its own defaults.
    const byTool = { ...this.byTool };
    for (const id of new Set([...BRUSH_TOOLS, ...Object.keys(byTool), ...Object.keys(saved.widths ?? {})])) {
      const was = byTool[id] ?? FALLBACK_BRUSH;
      // A draft file is from anywhere: its numbers are held to the scales
      // the settings are held to, or −5 became a line of negative width.
      byTool[id] = brushFromStore(
        { width: saved.widths?.[id], smooth: saved.smooth?.[id], minDistance: saved.minDistance?.[id] },
        was,
      );
    }
    this.byTool = byTool;
    if (saved.outline) {
      this.brushColor = saved.outline;
    }
    if (saved.fill) {
      this.fillColor = saved.fill;
    }
    if (Array.isArray(saved.palette) && saved.palette.length > 0) {
      // A record written by an older build may hold repeats, one from a
      // drafts file any number of colours: repeats out, the grid's limit kept,
      // as a palette file is loaded.
      this.replacePalette(saved.palette);
    }
    this.layerColors = normalizeLayerColors(saved.layerColors, this.doc.layers.length);
    this.layerLocks = normalizeLayerLocks(saved.layerLocks, this.doc.layers.length);
    this.selectFrame(saved.frame ?? 0);
    this.selectLayer(saved.layer ?? 0);
    if (saved.tool) {
      // Put back, not picked afresh: a pipette picked opened the browser's
      // screen eyedropper over the draft that had just been opened.
      this.restoreTool(saved.tool === 'lasso' ? 'loop' : saved.tool as Tool);
    }
    if (typeof saved.rasterBrushId === 'string' && saved.rasterBrushId.trim().length > 0) {
      this.syncPluginsToRasterBrushes();
      const restored = planRestoredRasterBrush(
        saved.tool,
        saved.rasterBrushId,
        this.activeLayerIsRaster,
        rasterBrushes,
        this.isBrushSourceHydrated(saved.rasterBrushId),
        isRasterTool,
        DEFAULT_RASTER_BRUSH_ID,
      );
      this.syncingRasterBrush = true;
      try {
        if (restored.brushType) {
          this.brushType = restored.brushType;
        }
        const explicitPreHydrationTool = restored.pendingHydrationId !== null
          && this.activeLayerIsRaster
          && (saved.tool === 'pencil' || saved.tool === 'eraser' || saved.tool === 'blur')
          && isRasterTool(saved.tool)
          ? saved.tool
          : undefined;
        const targetTool = restored.activateTool ?? explicitPreHydrationTool;
        if (targetTool && this.tool !== targetTool) {
          this.hold(targetTool);
        }
        this.rasterBrushId = restored.brushId;
        this.pendingHydratedBrushId = restored.pendingHydrationId;
        this.pendingHydratedFallbackTool = restored.pendingHydrationId !== null && this.activeLayerIsRaster && !isNonBrushRasterTool(this.tool)
          ? this.tool
          : null;
        this.pendingHydratedPreferredTool = restored.pendingHydrationId !== null
          && (saved.tool === 'pencil' || saved.tool === 'eraser' || saved.tool === 'blur')
          ? saved.tool
          : null;
        const entry = rasterBrushes.get(restored.brushId);
        if (entry) {
          rememberRasterBrushSelection(
            entry,
            this.rasterBrushMemory,
            this.tool === 'pencil' || this.tool === 'eraser' || this.tool === 'blur' ? this.tool : undefined,
          );
        }
      } finally {
        this.syncingRasterBrush = false;
      }
    }
    this.persistUiConfig();
  }

  /** Whether the sheet can still be given another size (`sheet-size.ts`). */
  get sheetOpen(): boolean {
    const history = this.edits.length + this.undone.length + this.rasterRedo.length + this.pendingRasterRedo.length;
    return sheetOpen(this.doc, history)
      && !this.transform
      && !this.rasterStrokePending
      && !this.hasActiveTileUndo
      && !this.hasActiveTileRedo;
  }

  /**
   * Gives an untouched sheet the size picked from the list, and the frame
   * rate chosen beside it. Not an edit: there is nothing on it to keep.
   */
  setSheet(value: string, fps = this.doc.frame_rate): void {
    if (!this.sheetOpen) {
      return;
    }
    if (!this.syncUnmountCleanTileSurface()) {
      return;
    }
    this.#write((doc) => {
      resizeSheet(doc, value);
      setFrameRate(doc, clampPlayerFps(fps, this.ux.fpsRange));
    });
  }

  /** Back to 100% with the sheet centred on the worktable. */
  resetView(): void {
    this.view = fitView(this.stage);
  }

  /** Replaces the document (restored draft); not a user edit, so `touched` stays as is. */
  replaceDoc(doc: ToonDocument): void {
    const wasRaster = this.activeLayerIsRaster;
    // A session open on the old drawing would be applied to this one.
    this.cancelTransform();
    this.disposeTileSurfaceImmediate();
    this.rasterSelectionWrite = null;
    this.doc = doc;
    this.docOpens += 1;
    this.layerColors = defaultLayerColors(doc.layers.length);
    this.layerLocks = normalizeLayerLocks(undefined, doc.layers.length);
    this.resetView();
    this.activeFrame = 0;
    this.activeLayer = 0;
    this.lastVectorTool = 'pencil';
    this.lastRasterTool = null;
    this.playing = false;
    this.mode = 'draw';
    this.playbackFrame = 0;
    this.undone = [];
    this.rasterRedo = [];
    this.clearPendingRasterRedo();
    this.selection = { frames: [0], layers: [0] };
    this.copiedCells = null;
    this.copiedMarks = new Set();
    this.copiedPart = null;
    this.copiedRasterPart = null;
    this.syncToolForLayerKind(wasRaster);
  }

  selectFrame(index: number): void {
    if (this.playing || index < 0 || index >= frameCount(this.doc) || !this.leaveTransform()) {
      return;
    }
    this.visitedFrames = pushVisited(this.visitedFrames, this.activeFrame, index);
    if (!keepsSelection(this.selection, { frame: index, layer: this.activeLayer })) {
      this.selection = { frames: [index], layers: [this.activeLayer] };
    }
    this.activeFrame = index;
    if (this.activeTileState && (this.activeTileState.target.frame !== index || this.activeTileState.target.row !== this.doc.layers[this.activeLayer])) {
      if (!this.syncUnmountCleanTileSurface()) {
        void this.unmountActiveTileSurface();
      }
    }
  }

  /**
   * A press on a frame's number: that frame in every layer, and the active
   * one. Shift spans from the active frame instead, which stays the anchor.
   */
  selectColumn(frame: number, extend = false): void {
    if (this.playing || frame < 0 || frame >= frameCount(this.doc) || !this.leaveTransform()) {
      return;
    }
    if (!extend) {
      this.visitedFrames = pushVisited(this.visitedFrames, this.activeFrame, frame);
      this.activeFrame = frame;
      if (this.activeTileState && this.activeTileState.target.frame !== frame) {
        if (!this.syncUnmountCleanTileSurface()) {
          void this.unmountActiveTileSurface();
        }
      }
    }
    this.selection = columnSelection(this.activeFrame, frame, this.doc.layers.length, extend);
  }

  /**
   * Back to the single active cell. A block left over the frame you have just
   * left would still be what V pastes into, so every frame and layer operation ends here.
   */
  collapseSelection(): void {
    // A layer moved while the preview runs keeps the block being played.
    this.selection = { frames: this.playing ? this.selection.frames : [this.activeFrame], layers: [this.activeLayer] };
  }

  /** The film's time in ticks: where each frame starts, how long the whole runs. */
  get timing(): FilmTiming {
    return filmTiming(undefined, frameCount(this.doc));
  }

  /** Whether «Дублировать» has room for the copies of the frame or the block. */
  get canDuplicateFrames(): boolean {
    return !this.playing && cellsFit(this.doc, this.framesToShift.count);
  }

  /** Whether the schema has room for one more frame. */
  get canAddFrame(): boolean {
    return frameFits(this.doc);
  }

  /**
   * How the shift window answers: what the settings remember, or the window
   * itself (Editor.svelte points this at it). Nothing asks in tests: the
   * whole tail is pushed. Null is the window put away — nothing happens.
   */
  askShift: () => ShiftAnswer | null | Promise<ShiftAnswer | null> = () => ({ shift: 'all', remember: false });

  /** `then` with the shift to make: remembered, or asked; a remembered «Запомнить» goes into the settings. */
  private whenShift(then: (shift: Shift) => void): void {
    const kept = this.settings.whenNextTaken;
    if (kept !== 'ask') {
      then(kept);
      return;
    }
    const go = (answer: ShiftAnswer | null) => {
      if (!answer || this.playing) return;
      if (answer.remember) this.setSetting('whenNextTaken', answer.shift);
      then(answer.shift);
    };
    const answer = this.askShift();
    if (answer instanceof Promise) void answer.then(go);
    else go(answer);
  }

  /**
   * One step of the timeline's structure: undone and redone whole (owner,
   * 2026-10-13: Z takes the frame back). `change` writes and moves the active
   * cell; the frame it left goes into the onion history like any other move.
   */
  private structureStep(change: () => void, ghost = true): void {
    this.syncUnmountCleanTileSurface();
    const left = this.activeFrame;
    const before = this.takeStructure();
    change();
    if (ghost) this.visitedFrames = pushVisited(this.visitedFrames.filter((i) => i < frameCount(this.doc)), left, this.activeFrame);
    before.redo = this.takeStructure();
    this.pushStructure(before);
  }

  /**
   * «+» on the active layer (timeline-exposure-cells): an empty drawing into
   * the continuation it stands on, or into the next cell — and when that cell
   * holds a drawing, the shift window says how the tail makes way. The other
   * layers stand, but for a continuation more at the end when the film grows.
   */
  addFrameAfterActive(make?: (frames: readonly Cell[], i: number) => Cell): void {
    if (this.deferForRasterTransform(() => this.addFrameAfterActive(make))) return;
    if (this.deferForTileSurface(() => this.addFrameAfterActive(make))) return;
    if (!make && this.columnsToKey) {
      this.keyPickedColumns();
      return;
    }
    if (this.playing || !this.canAddFrame || !this.leaveTransform()) {
      return;
    }
    const layers = [this.activeLayer];
    const at = this.activeFrame;
    const put = (shift: Shift) => this.structureStep(() => {
      this.activeFrame = this.#write((doc) => putAfter(doc, layers, at, shift, make));
      this.collapseSelection();
    });
    const frames = this.doc.layers[this.activeLayer].frames;
    if ((make || frames[at] !== null) && nextIsDrawing(this.doc, this.activeLayer, at)) {
      this.whenShift(put);
    } else {
      put('all');
    }
  }

  /** The picked columns «+» keys — whole columns of the selection, unlocked layers — or null (see `columnsToKey`). */
  get columnsToKey(): { layers: number[]; from: number; count: number } | null {
    return this.keyReach(false);
  }

  /** `named`: the number's menu, which names the column even in a film of one layer. */
  private keyReach(named: boolean): { layers: number[]; from: number; count: number } | null {
    return columnsToKey(this.selection, this.doc.layers.length, this.layerLocks, named);
  }

  /** Whether «Новый кадр во всех слоях» (the number's menu) has a continuation to key. */
  get canKeyColumns(): boolean {
    const reach = this.keyReach(true);
    return !this.playing && !!reach && reach.layers.some((l) => this.doc.layers[l].frames
      .slice(reach.from, reach.from + reach.count).includes(null));
  }

  /**
   * «+» on picked columns (new-key-on-all-layers): an empty drawing into each
   * continuation of their ticks, hidden layers too, locked ones not; the
   * drawings there stay and nothing shifts. The selection and the active
   * cell stay; one step of undo, none when there is nothing to key.
   */
  keyPickedColumns(): void {
    if (this.deferForRasterTransform(() => this.keyPickedColumns())) return;
    if (this.deferForTileSurface(() => this.keyPickedColumns())) return;
    const reach = this.keyReach(true);
    if (reach && !reach.layers.length && !this.playing) {
      this.canvasHint = { text: t('canvas.locked_layer') };
      return;
    }
    if (!reach || !this.canKeyColumns || !this.leaveTransform()) {
      return;
    }
    const { layers, from, count } = reach;
    this.structureStep(() => {
      this.#write((doc) => keyColumns(doc, layers, from, count));
    }, false);
  }

  /**
   * The drawing the cell shows, or the selected block, once more right after
   * itself: the next drawing begins from this one (owner, 2026-10-08), and a
   * cycle repeats in one press (owner, 2026-10-24). One cell goes by the rules
   * of «+»; a block's copies push the tails of its layers and become the block.
   */
  duplicateActiveFrame(): void {
    if (!this.canDuplicateFrames || this.deferForRasterTransform(() => this.duplicateActiveFrame())) return;
    this.afterRasterPaint(() => this.duplicateSelection());
  }

  private duplicateSelection(): void {
    if (this.playing || !this.canDuplicateFrames) {
      return;
    }
    const { from, count } = this.framesToShift;
    if (count === 1 && this.selection.layers.length === 1) {
      this.addFrameAfterActive((frames, i) => frames[keyOf(frames, i)]);
      return;
    }
    if (!this.leaveTransform()) return;
    const layers = [...this.selection.layers];
    const inBlock = Math.min(count - 1, Math.max(0, this.activeFrame - from));
    this.structureStep(() => {
      const at = this.#write((doc) => placeCells(doc, layers, from, count, from + count, true));
      this.activeFrame = at + inBlock;
      this.selection = { frames: Array.from({ length: count }, (_, i) => at + i), layers };
    });
  }

  /** Ctrl+«+»: an empty drawing in front of the current cell of the active layer, its tail pushed. */
  addFrameBeforeActive(): void {
    if (this.deferForRasterTransform(() => this.addFrameBeforeActive())) return;
    if (this.deferForTileSurface(() => this.addFrameBeforeActive())) return;
    if (this.playing || !this.canAddFrame || !this.leaveTransform()) {
      return;
    }
    const layers = [this.activeLayer];
    const left = this.activeFrame;
    this.structureStep(() => {
      this.activeFrame = this.#write((doc) => putBefore(doc, layers, left));
      // `AddHistory(prev, ctrl)`: the frame left goes in first, then every
      // entry shifts — the cell that was under `left` now lives at `left + 1`.
      const recorded = pushVisited(this.visitedFrames, left);
      this.visitedFrames = shiftVisited(recorded, this.activeFrame);
      this.collapseSelection();
    }, false);
  }

  /** Delete always has something to do: no cell leaves the film. «Удалить столбец» is asked by `canRemoveColumn`. */
  get canRemoveFrame(): boolean {
    return !this.playing;
  }

  /** What Delete takes: the selected block of frames, or the active frame alone. */
  get framesToRemove(): { from: number; count: number } {
    const frames = this.selection.frames;
    if (frames.length < 2) {
      return { from: this.activeFrame, count: 1 };
    }
    const from = Math.min(...frames);
    return { from, count: Math.max(...frames) - from + 1 };
  }

  /**
   * Delete on the active layer (timeline-exposure-cells): a drawing becomes a
   * continuation of the one before, a continuation leaves the layer and the
   * tail comes left; a block leaves its layers. The film keeps its length.
   * Asked only when a drawing with lines goes.
   */
  removeActiveFrame(): void {
    if (this.deferForRasterTransform(() => this.removeActiveFrame())) return;
    if (this.deferForTileSurface(() => this.removeActiveFrame())) return;
    if (this.playing || !this.leaveTransform()) {
      return;
    }
    const { layers, from, count } = deleteReach(this.selection, this.activeFrame, this.activeLayer);
    const lost = layers.reduce((sum, l) => sum + this.doc.layers[l].frames.slice(from, from + count)
      .filter(cellHasInk).length, 0);
    const go = () => this.structureStep(() => {
      const shifted = layers.map((index) => this.doc.layers[index]).filter(({ frames }) =>
        count > 1 || (frames[from] === null && keyOf(frames, frames.length - 1) > from));
      this.invalidateRemovedRasterHolds(shifted, from);
      this.#write((doc) => (count > 1 ? deleteCells(doc, layers, from, count) : deleteCell(doc, layers, from)));
      this.collapseSelection();
    });
    if (lost === 0) {
      go();
      return;
    }
    const question = count > 1
      ? t('frame.delete_block_confirm', { from: from + 1, to: from + count, count })
      : t('frame.delete_confirm', { n: from + 1 });
    this.whenConfirmed(question, go, t('ask.delete'));
  }

  /**
   * Whether «Удалить столбец» may go. Toonio refuses the last one outright
   * (`bundle:8619-8644`), and so a block that would take every frame; the
   * other presets clear the one left instead.
   */
  get canRemoveColumn(): boolean {
    const { count } = this.framesToRemove;
    return !this.playing && (this.ux.playbackRange === 'selection' ? frameCount(this.doc) > count : true);
  }

  /** «Удалить столбец»: the tick leaves every layer, the film a tick shorter. After one question that names the range. */
  removeColumns(): void {
    if (this.deferForRasterTransform(() => this.removeColumns())) return;
    if (this.deferForTileSurface(() => this.removeColumns())) return;
    if (this.playing || !this.canRemoveColumn || !this.leaveTransform()) {
      return;
    }
    const { from, count } = this.framesToRemove;
    const question = count > 1
      ? t('frame.delete_columns_confirm', { from: from + 1, to: from + count, count })
      : t('frame.delete_column_confirm', { n: from + 1 });
    this.whenConfirmed(question, () => {
      // Taking every frame keeps the first cell object but empties it: its
      // copied mark would outlive what was copied.
      if (count >= frameCount(this.doc)) {
        this.copiedMarks = new Set();
      }
      this.structureStep(() => {
        this.invalidateRemovedRasterHolds(this.doc.layers, from);
        this.#write((doc) => removeFrame(doc, from, count));
        this.activeFrame = activeFrameAfterRemove(from, frameCount(this.doc), this.ux.afterRemove);
        this.collapseSelection();
      });
    }, t('ask.delete'));
  }

  /**
   * The step the drag under way has filed, while it is still the top of the
   * history and the document is what it left. A drag folds only into its own
   * step: one begun before (`beginGesture`) is never reached.
   */
  private gestureStep: StructureEdit | null = null;

  private gestureTop(): StructureEdit | undefined {
    const top = this.edits[this.edits.length - 1];
    return top && top === this.gestureStep && !Array.isArray(top) && top.framesMoved && structureIntact(this.doc, top.snap) ? top : undefined;
  }

  /** A drag of cells begins: nothing it does folds into a step before it. */
  beginGesture(): void {
    this.gestureStep = null;
  }

  /** Escape on a drag: its step taken back, unfiled — everything as the drag found it. */
  withdrawGesture(): void {
    if (this.activeTileState) this.syncUnmountCleanTileSurface();
    const top = this.gestureTop();
    this.gestureStep = null;
    if (!top) return;
    this.timelineRevision++;
    this.invalidateRasterHolds(top.snap);
    this.edits = this.edits.slice(0, -1);
    this.#write((doc) => restoreStructure(doc, top.snap));
    this.activeFrame = top.activeFrame;
    this.activeLayer = top.activeLayer;
    if (top.selection) this.selection = top.selection;
    if (top.visited) this.visitedFrames = top.visited;
    this.touched = true;
  }

  /**
   * The strip's keys (WCAG 2.5.7 for Ctrl+wheel and the pinch): its cells a
   * step wider or narrower; the strip keeps the active frame in view.
   */
  zoomStrip(direction: 1 | -1): void {
    if (this.stripKeys) {
      this.stripKeys(direction);
      return;
    }
    const own = cellSize(this.doc.width, this.doc.height).w + 2;
    this.setSetting('timelineZoom', Math.round(zoomBy(this.settings.timelineZoom || own, -direction * 150) * 100) / 100);
  }

  /** «Весь фильм» (Alt+0): the strip zoomed so the whole film is in it, scrolled to its start. */
  fitStrip(): void {
    this.stripKeys?.(0);
  }

  get activeExposure() {
    return exposureRange(this.doc.layers[this.activeLayer].frames, this.activeFrame);
  }

  /** Both the edge handle and the menu commit one undoable layer edit. */
  setExposureDuration(duration: number): void {
    if (this.deferForRasterTransform(() => this.setExposureDuration(duration))) return;
    if (this.deferForTileSurface(() => this.setExposureDuration(duration))) return;
    if (this.playing || this.layerLocked(this.activeLayer) || !Number.isInteger(duration)) return;
    const range = this.activeExposure;
    if (duration < 1 || duration > range.maxDuration || duration === range.duration || !this.leaveTransform()) return;
    this.structureStep(() => {
      const length = this.filmLength;
      if (duration < range.duration) {
        this.invalidateRemovedRasterHolds([this.doc.layers[this.activeLayer]], range.start + duration);
      }
      this.#write((doc) => resizeExposure(doc, this.activeLayer, this.activeFrame, duration));
      if (this.filmLength !== length) this.filmLengthSets++;
      this.activeFrame = Math.min(this.activeFrame, range.start + duration - 1);
      this.collapseSelection();
    });
  }

  /** The film's length in ticks — «Кадров: N». */
  get filmLength(): number {
    return frameCount(this.doc);
  }

  /**
   * «Кадров: N» and the end mark: the film made `cells` long. A longer film
   * continues every layer's last drawing; a shorter one that would lose
   * drawings asks first, naming how many. One step of undo.
   */
  setFilmLength(cells: number): void {
    if (this.deferForRasterTransform(() => this.setFilmLength(cells))) return;
    if (this.deferForTileSurface(() => this.setFilmLength(cells))) return;
    const to = Math.min(MAX_FRAMES, Math.max(1, Math.round(cells)));
    if (this.playing || !Number.isFinite(cells) || to === frameCount(this.doc) || !this.leaveTransform()) {
      return;
    }
    const go = () => this.structureStep(() => {
      this.filmLengthSets++;
      this.#write((doc) => setFilmLength(doc, to));
      this.activeFrame = Math.min(this.activeFrame, to - 1);
      this.collapseSelection();
    });
    const lost = drawingsPast(this.doc, to);
    if (lost === 0) go();
    else this.whenConfirmed(t('frame.shorten_confirm', { count: lost }), go, t('ask.delete'));
  }

  /**
   * Ctrl+drag: copies of `count` frames from `from`, in every layer, put at
   * `to`; the originals stay and the copies become the block, which the
   * carry puts down afresh at every step (withdrawn first).
   */
  copyFramesTo(from: number, count: number, to: number): void {
    if (this.playing || frameCount(this.doc) + count > MAX_FRAMES
      || !this.leaveTransform() || this.rasterTransformPending) {
      return;
    }
    if (this.activeTileState && !this.syncUnmountCleanTileSurface()) {
      void this.settleRasterStrokes().then((ok) => {
        if (ok) void this.unmountActiveTileSurface();
      });
      return;
    }
    const before = this.takeStructure();
    this.#write((doc) => copyFrames(doc, from, count, to));
    const inBlock = Math.min(count - 1, Math.max(0, this.activeFrame - from));
    this.activeFrame = to + inBlock;
    this.selection = { frames: Array.from({ length: count }, (_, i) => to + i), layers: this.selection.layers };
    this.visitedFrames = this.visitedFrames.map((i) => (i >= to ? i + count : i));
    before.framesMoved = true;
    before.redo = this.takeStructure();
    this.pushStructure(before);
  }

  /**
   * Takes the frame step on top back, unfiled and with no redo: a Ctrl+drag
   * brought back to where it began, or put away by Escape, made no copy.
   */
  withdrawFrames(): void {
    if (this.activeTileState) this.syncUnmountCleanTileSurface();
    const top = this.restorableStructure;
    if (!top?.framesMoved) {
      return;
    }
    this.timelineRevision++;
    this.invalidateRasterHolds(top.snap);
    this.edits = this.edits.slice(0, -1);
    this.#write((doc) => restoreStructure(doc, top.snap));
    this.activeFrame = top.activeFrame;
    this.activeLayer = top.activeLayer;
    if (top.selection) this.selection = top.selection;
    if (top.visited) this.visitedFrames = top.visited;
    this.touched = true;
  }

  /** What «Сдвинуть» carries: the selected block, or the active frame alone. */
  get framesToShift(): { from: number; count: number } {
    return framesToCarry(this.selection, this.activeFrame);
  }

  /** Whether the frame or the block has room one place to the left (-1) or the right (1). */
  canShiftFrames(step: -1 | 1): boolean {
    const { from, count } = this.framesToShift;
    return !this.playing && (step < 0 ? from > 0 : from + count < frameCount(this.doc));
  }

  /** «Сдвинуть столбец влево/вправо»: the move a drag of the number makes, without the drag (WCAG 2.5.7). */
  shiftFrames(step: -1 | 1): void {
    if (this.deferForRasterTransform(() => this.shiftFrames(step))) return;
    if (this.deferForTileSurface(() => this.shiftFrames(step))) return;
    const { from, count } = this.framesToShift;
    if (this.canShiftFrames(step)) this.moveColumnsTo(from, count, from + step);
  }

  readonly selectedPack = $derived.by(() => {
    const { from, count } = this.framesToShift;
    return exposurePack(this.doc, this.selection.layers, from, count);
  });

  /** Replay each drag position from the original clip boundaries, in one undo step. */
  moveCellsInLayer(pack: ExposurePack, by: number, merge = false): number | null {
    return this.carryCells(merge, (doc) => {
      moveExposurePack(doc, pack, by);
      return pack.from + by;
    }, pack.from, pack.count, 'clips');
  }

  /**
   * A column carried by its number (owner, 2026-11-17): in every layer a
   * drawing of the tick goes exactly where it is let go (`placeCells`). As a
   * drag's step it is laid again from where the drag began, as cells are.
   */
  moveColumnsTo(from: number, count: number, to: number, merge = false): number | null {
    return this.carryCells(merge, (doc, layers) => placeCells(doc, layers, from, count, to), from, count, 'columns');
  }

  /** Ctrl+drag of cells: copies put near `to` in the block's layers, their tails pushed — as a drag's step, laid again from its start. */
  copyCellsInLayer(from: number, count: number, to: number, merge = false): number | null {
    if (!cellsFit(this.doc, count)) return null;
    return this.carryCells(merge, (doc, layers) => placeCells(doc, layers, from, count, to, true), from, count);
  }

  /** One step of a carry of cells: the drag's own step undone, then `write` from the start; the block and the active cell ride along. */
  private carryCells(merge: boolean, write: (doc: ToonDocument, layers: number[]) => number, from: number, count: number, target: 'cells' | 'columns' | 'clips' = 'cells'): number | null {
    if (this.playing || !this.leaveTransform() || this.rasterTransformPending) {
      return null;
    }
    if (this.activeTileState && !this.syncUnmountCleanTileSurface()) {
      void this.settleRasterStrokes().then((ok) => {
        if (ok) void this.unmountActiveTileSurface();
      });
      return null;
    }
    const folded = merge ? this.gestureTop() : undefined;
    if (folded) {
      this.invalidateRasterHolds(folded.snap);
      this.edits = this.edits.slice(0, -1);
      this.#write((doc) => restoreStructure(doc, folded.snap));
      this.activeFrame = folded.activeFrame;
      this.activeLayer = folded.activeLayer;
      if (folded.selection) this.selection = folded.selection;
      if (folded.visited) this.visitedFrames = folded.visited;
      this.gestureStep = null;
    }
    const layers = target === 'columns' ? this.doc.layers.map((_, l) => l) : [...this.selection.layers];
    const before = folded ?? this.takeStructure();
    const landed = this.#write((doc) => write(doc, layers));
    this.activeFrame = landed + Math.min(count - 1, Math.max(0, this.activeFrame - from));
    const frames = target === 'clips'
      ? this.selection.frames.map(i => i + landed - from)
      : Array.from({ length: count }, (_, i) => landed + i);
    this.selection = { frames, layers };
    if (sameShape(before.snap, this.doc)) {
      this.touched = true;
      return landed;
    }
    before.framesMoved = true;
    before.redo = this.takeStructure();
    this.pushStructure(before);
    this.gestureStep = before;
    return landed;
  }

  /** Whether the cells of the block have a drawing to step over that way. */
  canShiftCells(step: -1 | 1): boolean {
    const { offsets } = this.selectedPack;
    return !this.playing && (step < 0 ? offsets[0] < 0 : offsets[offsets.length - 1] > 0);
  }

  /** The menu moves to the next complete clip boundary, as a drag does. */
  shiftCells(step: -1 | 1): void {
    if (!this.canShiftCells(step) || this.deferForRasterTransform(() => this.shiftCells(step))) return;
    if (this.deferForTileSurface(() => this.shiftCells(step))) return;
    const pack = this.selectedPack;
    const home = pack.offsets.indexOf(0);
    this.moveCellsInLayer(pack, pack.offsets[home + step]);
  }

  setFps(value: number): void {
    // The preview's clock took the old rate and a tied track the new one; the
    // field stays focusable while it runs, so the refusal is here.
    if (this.playing) {
      return;
    }
    this.#write((doc) => setFrameRate(doc, clampPlayerFps(value, this.ux.fpsRange)));
    this.touched = true;
  }

  /**
   * Copies every selected cell to the timeline clipboard (deep copy) — as the
   * screen shows it: a live move is in the copy and stays live.
   */
  copySelection(): void {
    const source = this.selection;
    if (this.hasRasterTransformEdit) {
      const flash = this.flashTick;
      void this.withRasterTransformSnapshot(async (shown) => {
        if (this.flashTick === flash) this.copyCurrentSelection(source, shown);
        return true;
      });
      return;
    }
    this.afterRasterPaint(() => this.copyCurrentSelection(source, this.docWithTransform()), false);
  }

  private copyCurrentSelection(source: CellSelection, doc: ToonDocument): void {
    this.copiedCells = copyCells(doc, source);
    this.copiedMarks = copiedMarks(this.doc, source);
    this.copiedPart = null;
    this.copiedRasterPart = null;
    this.flashTick++;
  }

  /** Ctrl+X: the selection goes to the clipboard and its cells are emptied, one undo step. */
  cutSelection(): void {
    // A hidden layer is not edited (owner, twelfth audit): paste refuses it,
    // and the cut emptied it.
    if (this.playing || !this.mayEdit(this.selection.layers) || !this.leaveTransform()) {
      return;
    }
    const target = this.selection;
    this.afterRasterPaint(() => this.cutCells(target), false);
  }

  private cutCells(target: CellSelection): void {
    if (this.playing || !this.mayEdit(target.layers)) return;
    if (this.activeTileState && !this.syncUnmountCleanTileSurface()) {
      this.afterRasterPaint(() => this.cutCells(target), false);
      return;
    }
    this.copyCurrentSelection(target, this.doc);
    const snapshots = this.snapshotCells(target);
    // One empty frame per layer: the buffer's frames cycle over the whole range.
    this.#write((doc) => replaceCells(doc, target, target.layers.map(() => [{ strokes: [] }])));
    this.pushEdit(snapshots);
  }

  get canPasteCells(): boolean {
    return !this.playing && this.copiedCells !== null;
  }

  get canPasteSelection(): boolean {
    return !this.playing && (this.canPasteCells || this.canPasteArtwork);
  }

  /** V: the buffer replaces the cells it lands on — or, holding a part of a frame, floats it over the frame. */
  pasteSelection(): void {
    if (this.rasterSelectionLoading) return;
    this.afterRasterPaint(() => {
      if (this.copiedRasterPart) this.pasteRasterPart(this.copiedRasterPart);
      else if (this.copiedPart) this.pastePart();
      else this.applyCopiedCells(replaceCells);
    });
  }

  /** M: the buffer's strokes land on top of what the cells already hold. */
  mergeSelection(): void {
    this.afterRasterPaint(() => this.applyCopiedCells(mergeCells));
  }

  /** One question, asked every time, answered on the same line. */
  private confirmed(message: string): boolean {
    return this.askNow(message);
  }

  /** One question, asked every time; `then` runs when the answer is yes. */
  private whenConfirmed(message: string, then: () => void, yes?: string): void {
    whenYes(this.ask(message, yes), then);
  }

  private applyCopiedCells(write: typeof replaceCells): void {
    if (this.copiedCells && this.deferForRasterTransform(() => this.applyCopiedCells(write))) return;
    if (this.activeTileState && !this.syncUnmountCleanTileSurface()) {
      this.afterRasterPaint(() => this.applyCopiedCells(write));
      return;
    }
    const buffer = this.copiedCells;
    if (!buffer) {
      return;
    }
    if (!this.canPasteCells || !buffer || !this.leaveTransform()) {
      return;
    }
    const target = pasteTargetFromSelection(this.selection, {
      frames: buffer[0]?.length ?? 0,
      layers: buffer.length,
    });
    if (!this.mayEdit(target.layers)) {
      return;
    }
    // The reference asks before it overwrites, and asks a second time once
    // more than one cell is at stake (`bundle:8192-8250`).
    const { nonEmpty, frames, layers } = pasteNeedsConfirm(this.doc, target);
    const paste = () => {
      const snapshots = this.snapshotCells(target);
      try {
        this.#write((doc) => write(doc, target, buffer));
      } catch (err) {
        // At the document point limit — drop the write and say so on the canvas.
        if (err instanceof LayerContentError) {
          this.canvasHint = { text: t('canvas.raster_paste') };
        } else if (!this.refuseAtLimit(err)) {
          console.warn('timeline paste rejected:', err);
        }
        return;
      }
      this.pushEdit(snapshots);
      this.selection = target;
      this.flashTick++;
    };
    if (!nonEmpty) {
      paste();
    } else if (frames > 1 || layers > 1) {
      this.whenConfirmed(t('frame.replace_confirm'), () => this.whenConfirmed(t('frame.affects_confirm', { frames, layers }), paste));
    } else {
      this.whenConfirmed(t('frame.replace_confirm'), paste);
    }
  }

  /** `persist: false` while the divider is dragged; the release writes it once. */
  setPanelHeight(px: number, persist = true): void {
    this.panelHeight = Math.min(PANEL_HEIGHT_MAX, Math.max(PANEL_HEIGHT_MIN, Math.round(px)));
    if (persist) {
      this.persistUiConfig();
    }
  }

  setSideWidth(side: SideId, px: number, persist = true): void {
    this.sides[side].width = Math.min(SIDE_WIDTH_MAX, Math.max(SIDE_WIDTH_MIN[side], Math.round(px)));
    if (persist) {
      this.persistUiConfig();
    }
  }

  togglePanel(): void {
    this.panelCollapsed = !this.panelCollapsed;
    this.persistUiConfig();
  }

  toggleSide(side: SideId): void {
    this.sides[side].collapsed = !this.sides[side].collapsed;
    this.persistUiConfig();
  }

  /** Cell contents as they are now, to be pushed once the edit has run. */
  private snapshotCells(target: CellRange): CellSnapshot[] {
    const snapshots: CellSnapshot[] = [];
    for (const layer of target.layers) {
      for (const frame of target.frames) {
        const cell = this.doc.layers[layer].frames[frame];
        // A continuation is snapshotted as what it shows: that is what the
        // edit is made over, and what an unchanged edit leaves it.
        const shown = resolveCell(this.doc.layers[layer], frame);
        snapshots.push({
          cell: shown,
          was: cell,
          layer,
          frame,
          strokes: shown.strokes.map((s) => ({ points: s.points.slice(), tool_id: s.tool_id, ...pressureOf(s) })),
          ...(shown.raster ? { raster: shown.raster } : {}),
          after: 0,
        });
      }
    }
    return snapshots;
  }

  /**
   * Files a finished block edit as one undo step. The written cells are fresh
   * objects, so the snapshot takes them (and their stroke counts) after the
   * write — that pair is what tells undo the cells are untouched since.
   */
  private pushEdit(snapshots: CellSnapshot[], fromRasterQueue = false): void {
    // An edit that left every cell as it was — Ctrl+X on empty cells, M a
    // second time — is not a step: filed, it undid nothing and threw the redo
    // stack away. The cells it rewrote get their own objects back, so the
    // step below still finds them intact.
    const changed = snapshots.filter((snapshot) => {
      const shown = resolveCell(this.doc.layers[snapshot.layer], snapshot.frame);
      return !sameStrokes(snapshot.strokes, shown.strokes) || !sameRasterCel(snapshot.raster, shown.raster);
    });
    if (!changed.length) {
      this.#write((doc) => {
        for (const snapshot of snapshots) {
          doc.layers[snapshot.layer].frames[snapshot.frame] = snapshot.was;
        }
      });
      return;
    }
    // Only the cells the edit changed are the step: a paste of what a frame
    // already held left it a cell that, taken back alone, undid nothing. Such
    // a cell gets its own object back, like the edit that changed none.
    this.#write((doc) => {
      for (const snapshot of snapshots) {
        if (!changed.includes(snapshot)) {
          doc.layers[snapshot.layer].frames[snapshot.frame] = snapshot.was;
        }
      }
    });
    for (const snapshot of changed) {
      // Changed, the cell is a drawing of its own.
      snapshot.cell = this.doc.layers[snapshot.layer].frames[snapshot.frame]!;
      snapshot.after = snapshot.cell.strokes.length;
      snapshot.last = snapshot.cell.strokes[snapshot.after - 1];
    }
    this.edits = [...this.edits, changed].slice(-EDIT_HISTORY_LIMIT);
    this.undone = [];
    this.redoStructure = null;
    this.rasterRedo = [];
    if (!fromRasterQueue) {
      this.clearPendingRasterRedo();
    }
    this.touched = true;
  }

  /** The document's shape before a delete, with what the studio pointed at. */
  private takeStructure(): StructureEdit {
    return {
      snap: takeStructure(this.doc),
      layerColors: this.layerColors.slice(),
      layerLocks: this.layerLocks.slice(),
      activeFrame: this.activeFrame,
      activeLayer: this.activeLayer,
      selection: { frames: [...this.selection.frames], layers: [...this.selection.layers] },
      visited: [...this.visitedFrames],
    };
  }

  /** Files a frame or layer delete as one undo step, sealed on the shape it left. */
  private pushStructure(edit: StructureEdit): void {
    this.timelineRevision++;
    this.invalidateRasterHolds(edit.snap);
    edit.snap.seal(this.doc);
    this.edits = [...this.edits, edit].slice(-EDIT_HISTORY_LIMIT);
    this.undone = [];
    this.redoStructure = null;
    this.rasterRedo = [];
    this.clearPendingRasterRedo();
    this.touched = true;
  }

  /** A hold can keep its coordinate while the structure changes elsewhere. */
  private invalidateRasterHolds(snapshot: StructureSnapshot): void {
    for (const job of this.rasterJobs) {
      const { cell, frame } = this.rasterStrokeTarget(job);
      if (cell !== null) continue;
      const frames = snapshot.frames[snapshot.layers.indexOf(job.row)];
      const key = frames ? keyOf(frames, frame) : -1;
      if (!frames || frames[frame] !== null || job.row.frames[frame] !== null ||
          key !== keyOf(job.row.frames, frame) || frames[key] !== job.row.frames[key]) job.invalidated = true;
    }
  }

  /** Removing null slots can shift another hold into an indistinguishable position. */
  private invalidateRemovedRasterHolds(rows: readonly Layer[], from: number): void {
    for (const job of this.rasterJobs) {
      const { cell, frame } = this.rasterStrokeTarget(job);
      if (cell === null && frame >= from && rows.includes(job.row)) job.invalidated = true;
    }
  }

  /**
   * The delete undo would put back: the newest step, while the document is
   * still what it left. A stroke drawn since is undone first, as over a block
   * edit; a frame added or a layer moved since closes the way back.
   */
  get restorableStructure(): StructureEdit | undefined {
    const top = this.edits[this.edits.length - 1];
    return top && !Array.isArray(top) && structureIntact(this.doc, top.snap) ? top : undefined;
  }

  /** The cell the next stroke goes into — undo and redo both work on it. */
  get activeCell(): Cell | undefined {
    return this.doc.layers[this.activeLayer]?.frames[this.activeFrame];
  }

  /**
   * The block edit undo would put back: the newest one of the cell the user
   * is standing on, if every cell it wrote is still as it left it.
   */
  get restorableEdit(): CellSnapshot[] | undefined {
    return restorableBlock<CellSnapshot>(this.doc, this.edits, this.activeCell);
  }

  private get activeTileEntry() {
    void this.tileSurfaceVersion;
    const state = this.activeTileState;
    const row = this.doc.layers[this.activeLayer];
    if (!state || !row || state.target.row !== row || state.target.surface.disposed) return null;
    if (this.activeFrame < 0 || this.activeFrame >= row.frames.length) return null;
    if (this.activeFrame !== state.target.frame) return null;
    if (row.frames[this.activeFrame] !== state.target.ownedCell) return null;
    const sheet = rasterSheetSize(this.doc);
    if (state.target.surface.width !== sheet.width || state.target.surface.height !== sheet.height) return null;
    return state;
  }

  get hasMountedTileSurface(): boolean {
    void this.tileSurfaceVersion;
    return this.activeTileState !== null;
  }

  get activeRasterSurfaceView(): ActiveRasterSurfaceView | null {
    const entry = this.activeTileEntry;
    if (!entry) return null;
    const surface = entry.target.surface;
    return {
      revision: this.tileSurfaceVersion,
      image: surface.displayCanvas,
      sync: () => surface.syncDisplaySurface(),
    };
  }

  activeTileSurfaceReady(layerIndex: number, frame: number): boolean {
    const row = this.doc.layers[layerIndex];
    const state = this.activeTileState;
    if (!state || !row || state.target.row !== row || state.target.frame !== frame || state.target.surface.disposed) {
      return false;
    }
    if (row.frames[frame] !== state.target.ownedCell) return false;
    const sheet = rasterSheetSize(this.doc);
    return state.target.surface.width === sheet.width && state.target.surface.height === sheet.height;
  }

  activeTileSurface(layerIndex: number, frame: number): TileWorkingSurface | undefined {
    const row = this.doc.layers[layerIndex];
    const state = this.activeTileState;
    if (!state || !row || state.target.row !== row || state.target.frame !== frame || state.target.surface.disposed) {
      return undefined;
    }
    if (row.frames[frame] !== state.target.ownedCell) return undefined;
    const sheet = rasterSheetSize(this.doc);
    if (state.target.surface.width !== sheet.width || state.target.surface.height !== sheet.height) return undefined;
    return state.target.surface;
  }

  private clearActiveScratchesFor(surface: TileWorkingSurface): void {
    for (const s of this.activeTileScratches) {
      if (s.surface === surface) {
        s.discard(surface);
        this.activeTileScratches.delete(s);
      }
    }
    this.tileFlush.setPaused(this.activeTileScratches.size > 0);
  }

  private bridgeActiveTileHistoryToEdits(state: NonNullable<EditorState['activeTileState']>): void {
    if (!state.hasMutated) return;
    const layerIdx = this.doc.layers.indexOf(state.target.row);
    const frame = state.target.frame;
    if (layerIdx < 0 || frame < 0 || frame >= state.target.row.frames.length) return;
    state.mountBaseline.layer = layerIdx;
    state.mountBaseline.frame = frame;
    this.pushEdit([state.mountBaseline], true);
  }

  private syncUnmountCleanTileSurface(): boolean {
    const state = this.activeTileState;
    if (!state) return true;
    if (
      this.tileSurfaceDirty
      || this.tileFlush.dirty
      || this.tileFlush.flushing
      || this.pendingTileFills > 0
      || this.pendingTileHistoryOp !== null
      || this.activeTileScratches.size > 0
      || this.tileUnmountPromise !== null
    ) {
      return false;
    }
    this.bridgeActiveTileHistoryToEdits(state);
    this.clearActiveScratchesFor(state.target.surface);
    this.tileFlush.cancel();
    this.activeTileState = null;
    this.tileSurfaceDirty = false;
    studioRasterSurface.current = undefined;
    studioRasterSurface.notify();
    state.history.clear();
    state.target.surface.dispose();
    this.tileSurfaceVersion += 1;
    return true;
  }

  private disposeTileSurfaceImmediate(): void {
    this.tileFlush.cancel();
    this.activeTileScratches.clear();
    this.tileMountPromise = null;
    this.tileMountKey = '';
    const prev = this.activeTileState;
    this.activeTileState = null;
    this.tileSurfaceDirty = false;
    studioRasterSurface.current = undefined;
    studioRasterSurface.notify();
    if (prev) {
      prev.history.clear();
      prev.target.surface.dispose();
    }
    this.tileSurfaceVersion += 1;
  }

  /**
   * Ensures the single active `TileWorkingSurface` is mounted for `(layerIndex, frame)`.
   * Preserves continuation holds (`row.frames[frame] === null`) in `doc` until
   * the first actual mutation commits, and unmounts any previously mounted surface first.
   */
  ensureActiveTileSurface(layerIndex = this.activeLayer, frame = this.activeFrame): Promise<TileWorkingSurface | null> {
    if (this.playing) return Promise.resolve(null);
    const row = this.doc.layers[layerIndex];
    if (!row || row.kind !== 'raster' || frame < 0 || frame >= row.frames.length) {
      return Promise.resolve(null);
    }
    const existing = this.activeTileState;
    const sheet = rasterSheetSize(this.doc);
    if (
      existing
      && existing.target.row === row
      && existing.target.frame === frame
      && row.frames[frame] === existing.target.ownedCell
      && !existing.target.surface.disposed
      && existing.target.surface.width === sheet.width
      && existing.target.surface.height === sheet.height
    ) {
      return Promise.resolve(existing.target.surface);
    }
    const key = `${this.docOpens}:${this.doc.layers.indexOf(row)}:${frame}`;
    if (this.tileMountPromise && this.tileMountKey === key) {
      return this.tileMountPromise;
    }
    const promise = this.mountActiveTileSurface(layerIndex, frame).finally(() => {
      if (this.tileMountPromise === promise) {
        this.tileMountPromise = null;
        this.tileMountKey = '';
      }
    });
    this.tileMountKey = key;
    this.tileMountPromise = promise;
    return promise;
  }

  private async mountActiveTileSurface(layerIndex: number, frame: number): Promise<TileWorkingSurface | null> {
    if (this.activeTileState) {
      const unmounted = await this.unmountActiveTileSurface();
      if (!unmounted) return null;
    }
    if (this.rasterJobs.length > 0) {
      await this.rasterQueue.settle();
    }
    const opened = this.docOpens;
    const row = this.doc.layers[layerIndex];
    if (!row || row.kind !== 'raster' || frame < 0 || frame >= row.frames.length || this.playing) {
      return null;
    }
    if (this.rasterQueue.hasPendingFor(row, frame)) {
      return null;
    }
    const shown = resolveCell(row, frame);
    const wasContinuation = row.frames[frame] === null;
    const sheet = rasterSheetSize(this.doc);
    let surface: TileWorkingSurface;
    try {
      surface = await TileWorkingSurface.mount({
        width: sheet.width,
        height: sheet.height,
        cel: shown.raster,
      });
    } catch (err) {
      if (this.docOpens === opened) {
        this.canvasHint = {
          text: err instanceof RasterMemoryLimitError
            ? t('canvas.raster_memory_limit')
            : t('canvas.raster_unavailable'),
        };
      }
      return null;
    }

    if (
      this.docOpens !== opened
      || this.doc.layers.indexOf(row) !== layerIndex
      || this.playing
      || this.activeTileState !== null
      || this.rasterQueue.hasPendingFor(row, frame)
    ) {
      surface.dispose();
      return null;
    }

    const ownedCell = row.frames[frame];
    const [mountBaseline] = this.snapshotCells({ layers: [layerIndex], frames: [frame] });
    const history = new TileHistory(surface.grid, undefined, shown.raster);
    this.activeTileState = {
      target: { surface, row, frame, ownedCell, layerIndex },
      history,
      wasContinuation,
      mountBaseline,
      hasMutated: false,
    };
    this.tileFlush.resetBaseline(surface);
    this.syncTileDirtyFlag();
    this.tileSurfaceVersion += 1;
    studioRasterSurface.current = { row, frame, ownedCell, surface, version: this.tileSurfaceVersion };
    studioRasterSurface.notify();
    return surface;
  }

  /**
   * Flushes any pending tile edits to WebP, pre-seeds `rasterImages` via
   * `seedDecodedRaster` when clean to prevent flicker across unmount, bridges
   * net history into `EditorState.edits`, and releases memory. Preserves the dirty
   * surface without data loss if `tileFlush.settle()` fails on a hard error.
   */
  unmountActiveTileSurface(): Promise<boolean> {
    if (this.tileUnmountPromise) return this.tileUnmountPromise;
    const state = this.activeTileState;
    if (!state) return Promise.resolve(true);

    const task = (async () => {
      if (this.pendingTileHistoryOp) {
        await this.pendingTileHistoryOp.catch(() => undefined);
      }
      if (this.pendingTileFills > 0) {
        await this.tileFillChain.catch(() => undefined);
      }
      this.clearActiveScratchesFor(state.target.surface);
      const settled = await this.tileFlush.settle();
      if (!settled || this.tileFlush.dirty) {
        this.syncTileDirtyFlag();
        return false;
      }
      const { surface } = state.target;
      const cel = surface.mountedCel;
      if (cel && !surface.disposed && typeof createImageBitmap === 'function') {
        const matchedBlob = state.lastFlushed?.hash === cel.hash ? state.lastFlushed.blob : undefined;
        const canvas = surface.syncDisplaySurface();
        if (canvas) {
          try {
            const bitmap = await createImageBitmap(
              canvas as ImageBitmapSource,
              cel.x,
              cel.y,
              cel.width,
              cel.height,
            );
            seedDecodedRaster(cel, bitmap, matchedBlob);
          } catch {
            if (matchedBlob) {
              const bitmap = await createImageBitmap(matchedBlob).catch(() => null);
              if (bitmap) seedDecodedRaster(cel, bitmap, matchedBlob);
            }
          }
        }
      }
      this.bridgeActiveTileHistoryToEdits(state);
      if (this.activeTileState === state) {
        this.activeTileState = null;
      }
      this.syncTileDirtyFlag();
      studioRasterSurface.current = undefined;
      studioRasterSurface.notify();
      state.history.clear();
      state.target.surface.dispose();
      this.tileSurfaceVersion += 1;
      return true;
    })().finally(() => {
      if (this.tileUnmountPromise === task) {
        this.tileUnmountPromise = null;
      }
    });
    this.tileUnmountPromise = task;
    return task;
  }

  private afterTileMutation(surface: TileWorkingSurface, history: TileHistory, clearRedo: boolean): void {
    const state = this.activeTileState;
    if (!state || state.target.surface !== surface || state.history !== history || surface.disposed) {
      return;
    }
    const row = state.target.row;
    const frame = state.target.frame;
    const layerIdx = this.doc.layers.indexOf(row);
    let restoredNullBaseline = false;
    if (layerIdx >= 0 && frame >= 0 && frame < row.frames.length) {
      if (state.wasContinuation && row.frames[frame] === null && history.canUndo) {
        // Materialize continuation hold on first actual committed mutation
        this.#write((doc) => replaceRasterCel(doc, layerIdx, frame, state.mountBaseline.raster));
        state.target.ownedCell = row.frames[frame];
      } else if (!history.canUndo) {
        // Restoring all the way back to mount baseline puts exact pre-mount Frame (or null hold)
        // back and resets flush baseline so earlier CellSnapshots/StructureEdits stay undoable.
        let restoreToBaseline = false;
        if (state.wasContinuation) {
          const prev = frame > 0 ? resolveCell(row, frame - 1) : undefined;
          restoreToBaseline = row.frames[frame] !== null
            && prev !== undefined
            && sameStrokes(state.mountBaseline.strokes, prev.strokes)
            && sameRasterCel(state.mountBaseline.raster, prev.raster);
        } else {
          restoreToBaseline = row.frames[frame] !== state.mountBaseline.was;
        }
        if (restoreToBaseline) {
          this.#write((doc) => {
            doc.layers[layerIdx].frames[frame] = state.mountBaseline.was;
          });
          state.target.ownedCell = state.mountBaseline.was;
        }
        if (!state.wasContinuation || row.frames[frame] === null) {
          surface.setMountedCel(state.mountBaseline.raster);
          this.tileFlush.resetBaseline(surface);
          restoredNullBaseline = true;
        }
      }
    }
    state.hasMutated = state.hasMutated || history.canUndo;
    this.tileSurfaceVersion += 1;
    if (studioRasterSurface.current?.surface === surface) {
      studioRasterSurface.current = {
        ...studioRasterSurface.current,
        ownedCell: state.target.ownedCell,
        version: this.tileSurfaceVersion,
      };
      studioRasterSurface.notify();
    }
    if (clearRedo) {
      this.undone = [];
      this.redoStructure = null;
      this.rasterRedo = [];
      this.clearPendingRasterRedo();
    }
    if (!restoredNullBaseline) {
      this.tileFlush.schedule();
    }
    this.syncTileDirtyFlag();
    this.touched = true;
    if (history.needsCompaction) {
      const opened = this.docOpens;
      void history.compact(async (rgba, bounds) => {
        const imageData = typeof ImageData !== 'undefined'
          ? new ImageData(rgba, bounds.width, bounds.height)
          : ({ data: rgba, width: bounds.width, height: bounds.height } as ImageData);
        const bytes = await encodeRasterPixels(imageData);
        const hash = await hashRasterBytes(bytes.buffer);
        const blob = new Blob([bytes], { type: 'image/webp' });
        await withRasterStorage(() => keepRasterAsset(hash, blob));
        return { ...bounds, hash };
      }).then(() => {
        if (this.docOpens === opened && this.activeTileState === state) {
          this.tileSurfaceVersion += 1;
        }
      }, (err) => {
        console.warn('raster tile history compaction failed:', err);
      });
    }
  }

  beginTileStrokeScratch(
    layerIndex: number,
    frame: number,
    options: Omit<StrokeTileScratchOptions, 'surface'>,
  ): StrokeTileScratch | null {
    const row = this.doc.layers[layerIndex];
    const state = this.activeTileState;
    if (
      !row
      || !state
      || state.target.row !== row
      || state.target.frame !== frame
      || row.frames[frame] !== state.target.ownedCell
      || state.target.surface.disposed
    ) {
      return null;
    }
    const scratch = new StrokeTileScratch({ ...options, surface: state.target.surface });
    this.activeTileScratches.add(scratch);
    this.tileFlush.setPaused(true);
    return scratch;
  }

  notifyLiveTileStroke(_surface: TileWorkingSurface): void {
    // Only bump tileSurfaceVersion for the active FrameComposer canvas view; do NOT
    // broadcast studioRasterSurface.notify() at pointermove frequency across LayerThumbs.
    this.tileSurfaceVersion += 1;
  }

  commitActiveTileStroke(
    layerIndex: number,
    frame: number,
    scratch: StrokeTileScratch | null,
    fallbackDab?: DabStrokeCommitPayload,
  ): void {
    if (scratch) {
      this.activeTileScratches.delete(scratch);
    }
    if (!this.mayEdit([layerIndex])) {
      if (scratch) {
        scratch.discard(scratch.surface);
      }
      this.tileFlush.setPaused(this.activeTileScratches.size > 0);
      return;
    }
    const row = this.doc.layers[layerIndex];
    const state = this.activeTileState;
    if (
      scratch
      && row
      && state
      && state.target.row === row
      && state.target.frame === frame
      && row.frames[frame] === state.target.ownedCell
      && scratch.surface === state.target.surface
      && !state.target.surface.disposed
    ) {
      const entry = scratch.commitTo(state.target.surface, state.history);
      this.tileFlush.setPaused(this.activeTileScratches.size > 0);
      if (entry) {
        this.afterTileMutation(state.target.surface, state.history, true);
      } else {
        this.tileSurfaceVersion += 1;
      }
      return;
    }
    if (scratch) {
      scratch.discard(scratch.surface);
    }
    this.tileFlush.setPaused(this.activeTileScratches.size > 0);
    if (fallbackDab) {
      this.commitRasterDabStroke(layerIndex, fallbackDab, frame);
    }
  }

  discardActiveTileStroke(scratch: StrokeTileScratch | null): void {
    if (!scratch) return;
    this.activeTileScratches.delete(scratch);
    scratch.discard(scratch.surface);
    this.tileFlush.setPaused(this.activeTileScratches.size > 0);
    if (this.activeTileState?.target.surface === scratch.surface && !scratch.surface.disposed) {
      this.tileSurfaceVersion += 1;
    }
  }

  private get hasActiveTileUndo(): boolean {
    return this.activeTileEntry?.history.canUndo ?? false;
  }

  private get hasActiveTileRedo(): boolean {
    return this.activeTileEntry?.history.canRedo ?? false;
  }

  private clearPendingRasterRedo(): void {
    for (const entry of this.pendingRasterRedo) {
      entry.releasePin?.();
    }
    this.pendingRasterRedo = [];
  }

  private get hasPendingActiveRasterJob(): boolean {
    void this.rasterJobs;
    return this.rasterQueue.hasPendingFor(this.doc.layers[this.activeLayer], this.activeFrame);
  }

  private undoPendingRasterJob(): boolean {
    if (!this.hasPendingActiveRasterJob) return false;
    if (!this.mayEdit(undefined, true)) return true;
    const row = this.doc.layers[this.activeLayer];
    const frame = this.activeFrame;
    const cell = this.activeCell;
    if (!row || cell === undefined) return false;
    const cancelled = this.rasterQueue.cancelLastFor(row, frame);
    if (!cancelled) return false;
    if (cancelled.dab) {
      const releasePin = cancelled.dab.pinned ? this.pinRasterStroke(cancelled.dab.pinned) : undefined;
      const next = [...this.pendingRasterRedo, { row, frame, cell, payload: { dab: cancelled.dab }, releasePin }];
      if (next.length > EDIT_HISTORY_LIMIT) {
        const dropped = next.splice(0, next.length - EDIT_HISTORY_LIMIT);
        for (const entry of dropped) entry.releasePin?.();
      }
      this.pendingRasterRedo = next;
    } else if (cancelled.stroke) {
      const next = [...this.pendingRasterRedo, { row, frame, cell, payload: { stroke: cancelled.stroke } }];
      if (next.length > EDIT_HISTORY_LIMIT) {
        const dropped = next.splice(0, next.length - EDIT_HISTORY_LIMIT);
        for (const entry of dropped) entry.releasePin?.();
      }
      this.pendingRasterRedo = next;
    } else {
      this.clearPendingRasterRedo();
    }
    this.undone = [];
    this.redoStructure = null;
    return true;
  }

  get canUndo(): boolean {
    // Inside a transform every undo — key or toolbar — walks the session:
    // the document's would take a stroke from under the live selection.
    if (this.transform) {
      return this.canUndoTransform;
    }
    if (this.playing) return false;
    return this.hasPendingActiveRasterJob
      || this.hasActiveTileUndo
      || (this.activeCell?.strokes.length ?? 0) > 0
      || this.restorableStructure !== undefined
      || this.restorableEdit !== undefined;
  }

  /**
   * Redo is offered only for the cell the stroke was undone from. The entry
   * remembers the cell itself, not its index, so a frame added, removed or
   * pasted over retires its redo entries for free — the cell object is simply
   * no longer the active one.
   */
  get canRedo(): boolean {
    if (this.transform) {
      return this.canRedoTransform;
    }
    const last = this.undone[this.undone.length - 1];
    const here = last !== undefined && last.cell === this.activeCell
      && (!last.at || (last.at.layer === this.activeLayer && last.at.frame === this.activeFrame));
    return !this.playing && (
      this.redoablePendingRaster !== undefined
      || this.hasActiveTileRedo
      || (!this.rasterJobs.length
        && (this.redoableStructure !== undefined || this.redoableRaster !== undefined || here))
    );
  }

  private get redoablePendingRaster(): PendingRasterRedo | undefined {
    const entry = this.pendingRasterRedo.at(-1);
    if (!entry || entry.row !== this.doc.layers[this.activeLayer] || entry.frame !== this.activeFrame) return undefined;
    return this.rasterQueue.cellIndex(entry.row.frames, entry.cell, entry.frame) === entry.frame ? entry : undefined;
  }

  private get redoableRaster(): RasterRedo | undefined {
    const entry = this.rasterRedo.at(-1);
    if (!entry || !entry.snapshots.some(({ layer, frame }) => layer === this.activeLayer && frame === this.activeFrame)) return;
    return entry.snapshots.every(({ layer, frame }, i) =>
      this.doc.layers[layer]?.frames[frame] === entry.restored[i]) ? entry : undefined;
  }

  /** The move redo would put back: while the document is still what undo left. */
  get redoableStructure(): { edit: StructureEdit; back: StructureSnapshot } | undefined {
    const entry = this.redoStructure;
    return entry && structureIntact(this.doc, entry.back) ? entry : undefined;
  }

  /** Undo: drops the last stroke of the active layer's cell and keeps it for redo. */
  undo(): void {
    if (this.transform) {
      this.undoTransform();
      return;
    }
    if (!this.canUndo) {
      return;
    }
    if (this.undoPendingRasterJob()) {
      return;
    }
    if (this.undoActiveTileSurface()) {
      return;
    }
    if (this.rasterJobs.length) {
      this.afterRasterPaint(() => this.undo());
      return;
    }
    if (this.activeTileState && !this.syncUnmountCleanTileSurface()) {
      this.afterRasterPaint(() => this.undo(), false);
      return;
    }
    // ponytail: a block edit or a delete is undoable but not redoable —
    // restoring it retires the redo stack. A layer move has its redo (owner,
    // 14th audit); give the others one if anyone asks.
    const structure = this.restorableStructure;
    if (structure) {
      const wasRaster = this.activeLayerIsRaster;
      this.edits = this.edits.slice(0, -1);
      this.#write((doc) => restoreStructure(doc, structure.snap));
      ({ layerColors: this.layerColors, layerLocks: this.layerLocks } = deskAfter(structure, this));
      this.activeFrame = structure.activeFrame;
      this.activeLayer = structure.activeLayer;
      this.collapseSelection();
      this.undone = [];
      this.redoStructure = null;
      this.rasterRedo = [];
      this.clearPendingRasterRedo();
      if (structure.redo) {
        const back = takeStructure(this.doc);
        back.seal(this.doc);
        this.redoStructure = { edit: structure, back };
      }
      if (structure.moved) {
        this.layerMoved = { layer: structure.moved.from };
      }
      this.syncToolForLayerKind(wasRaster);
      this.touched = true;
      return;
    }
    const edit = this.restorableEdit;
    if (edit) {
      // A frame or a layer added since has moved the cells along.
      placeBlock(this.doc, edit);
      if (!this.mayEdit(edit.map((snapshot) => snapshot.layer), true)) {
        return;
      }
      // What a cut took may not fit any more: lines drawn elsewhere since
      // have filled the mult. Then nothing goes back and the step stays —
      // thrown out of the key, it was gone from the history with its strokes.
      const left = edit.map((snapshot) => this.doc.layers[snapshot.layer].frames[snapshot.frame]);
      try {
        // A continuation the edit was made over comes back a continuation —
        // while one there would show what it showed: moved to the start of
        // the layer or after another drawing, it comes back as that drawing.
        this.#write((doc) => edit.forEach((snapshot) => {
          const frames = doc.layers[snapshot.layer].frames;
          const row = doc.layers[snapshot.layer];
          const previous = snapshot.frame > 0 ? resolveCell(row, snapshot.frame - 1) : undefined;
          const continues = snapshot.was === null && previous !== undefined &&
            sameStrokes(snapshot.strokes, previous.strokes) && sameRasterCel(snapshot.raster, previous.raster);
          if (continues) frames[snapshot.frame] = null;
          else if (row.kind === 'raster' && snapshot.was) frames[snapshot.frame] = snapshot.was;
          else if (row.kind === 'raster') replaceRasterCel(doc, snapshot.layer, snapshot.frame, snapshot.raster);
          else replaceStrokes(doc, snapshot.layer, snapshot.frame, snapshot.strokes);
        }));
      } catch (err) {
        this.#write((doc) => edit.forEach((snapshot, i) => {
          doc.layers[snapshot.layer].frames[snapshot.frame] = left[i];
        }));
        if (!this.refuseAtLimit(err)) {
          throw err;
        }
        return;
      }
      // Not always the top: an edit of another frame may lie over it. And
      // not always the whole step: the cell stood on alone, when another
      // cell of the step was edited since.
      this.edits = dropCells(this.edits, edit);
      if (edit.some(({ layer }) => this.doc.layers[layer].kind === 'raster')) {
        const restored = edit.map(({ layer, frame }) => this.doc.layers[layer].frames[frame]);
        this.rasterRedo = [...this.rasterRedo, { snapshots: edit, restored }].slice(-EDIT_HISTORY_LIMIT);
      }
      for (const snapshot of edit) {
        // The restore is a new cell object, and the steps left in the history
        // — block edits, deletes, layer moves — know the cell by the old one.
        repoint(this.edits, snapshot, this.doc.layers[snapshot.layer].frames[snapshot.frame]);
      }
      this.undone = [];
      this.redoStructure = null;
      this.touched = true;
      return;
    }
    const cell = this.activeCell!;
    if (!this.mayEdit(undefined, true)) {
      return;
    }
    const stroke = cell.strokes[cell.strokes.length - 1];
    if (!this.#write((doc) => removeLastStroke(doc, this.activeLayer, this.activeFrame))) {
      return;
    }
    // Unbounded, like the reference's own buffer: a stroke off the stack is
    // still the one the document held a moment ago, not a second copy of it.
    // The last stroke of a copy of a pause leaves a continuation, which is
    // known by its place: every continuation is the same null.
    const at = this.activeCell === null ? { layer: this.activeLayer, frame: this.activeFrame } : undefined;
    // The strokes undone from that copy before are known by its place too:
    // redo makes a new copy, and they go back onto it.
    const undone = at ? this.undone.map((entry) => (entry.cell === cell ? { cell: null, stroke: entry.stroke, at } : entry)) : this.undone;
    this.undone = [...undone, { cell: at ? null : cell, stroke, ...(at ? { at } : {}) }];
    // The newest undone is this stroke: redo must not jump to a move behind it.
    this.redoStructure = null;
    this.touched = true;
  }

  /** Redo: puts the last undone stroke back where it came from. */
  redo(): void {
    if (this.transform) {
      this.redoTransform();
      return;
    }
    // A move is structure: a hidden active layer does not refuse it.
    if (this.playing) return;
    if (this.redoActiveTileSurface()) {
      return;
    }
    if (this.activeTileState && (this.redoableStructure || this.redoableRaster) && !this.syncUnmountCleanTileSurface()) {
      this.afterRasterPaint(() => this.redo(), false);
      return;
    }
    if (!this.rasterJobs.length) {
      const again = this.redoableStructure;
      if (again) {
        const wasRaster = this.activeLayerIsRaster;
        const { edit } = again;
        const after = edit.redo!;
        this.redoStructure = null;
        this.#write((doc) => restoreStructure(doc, after.snap));
        ({ layerColors: this.layerColors, layerLocks: this.layerLocks } = deskAfter({ ...after, looked: edit.looked }, this));
        this.activeFrame = after.activeFrame;
        this.activeLayer = after.activeLayer;
        this.collapseSelection();
        edit.snap.seal(this.doc);
        this.edits = [...this.edits, edit].slice(-EDIT_HISTORY_LIMIT);
        if (edit.moved) {
          this.layerMoved = { layer: edit.moved.to };
        }
        this.syncToolForLayerKind(wasRaster);
        this.touched = true;
        return;
      }
      const raster = this.redoableRaster;
      if (raster) {
        if (!this.mayEdit(raster.snapshots.map(({ layer }) => layer), true)) return;
        this.#write((doc) => raster.snapshots.forEach(({ layer, frame, cell }) => {
          doc.layers[layer].frames[frame] = cell;
        }));
        this.rasterRedo = this.rasterRedo.slice(0, -1);
        this.edits = [...this.edits, raster.snapshots].slice(-EDIT_HISTORY_LIMIT);
        this.touched = true;
        return;
      }
    }
    if (this.redoablePendingRaster) {
      // pending raster redo handled below
    }
    const pending = this.redoablePendingRaster;
    if (pending) {
      if (!this.mayEdit(undefined, true)) return;
      this.pendingRasterRedo = this.pendingRasterRedo.slice(0, -1);
      const queued = this.queueRasterJob(pending.row, pending.frame, pending.payload, false);
      if (queued && pending.releasePin) {
        this.rasterQueue.after(pending.releasePin);
      } else {
        pending.releasePin?.();
      }
      return;
    }
    if (this.rasterJobs.length) return;
    if (!this.canRedo || !this.mayEdit(undefined, true)) {
      return;
    }
    const { stroke } = this.undone[this.undone.length - 1];
    // The tool is still interned, so this resolves to the same tool_id.
    const tool = this.doc.tools[stroke.tool_id];
    // Lines drawn elsewhere since may have filled the document: then the
    // stroke stays on the stack rather than being taken off it and lost.
    try {
      this.#write((doc) => addStroke(doc, this.activeLayer, this.activeFrame, {
        points: stroke.points,
        tool,
        ...pressureOf(stroke),
      }));
    } catch (err) {
      console.warn('redo rejected:', err);
      this.refuseAtLimit(err);
      return;
    }
    this.undone = this.undone.slice(0, -1);
    // Put back on a continuation, the stroke made a new copy: the strokes
    // undone from this place after it go back onto that copy.
    const made = this.activeCell;
    if (made) {
      this.undone = this.undone.map((entry) => (entry.cell === null && entry.at?.layer === this.activeLayer
        && entry.at.frame === this.activeFrame ? { cell: made, stroke: entry.stroke } : entry));
    }
    this.touched = true;
  }

  private undoActiveTileSurface(): boolean {
    const entry = this.activeTileEntry;
    if (!entry || !entry.history.canUndo) return false;
    if (!this.mayEdit(undefined, true)) return true;
    const { surface } = entry.target;
    const sync = entry.history.undoSync(surface);
    if (sync === 'applied') {
      this.afterTileMutation(surface, entry.history, false);
      return true;
    }
    if (sync === 'needs-async') {
      const opened = this.docOpens;
      const op = entry.history.undo(surface, readRasterAsset).then((ok) => {
        if (ok && this.docOpens === opened && this.activeTileState === entry && !surface.disposed) {
          this.afterTileMutation(surface, entry.history, false);
        }
      }, (err) => {
        console.warn('raster tile undo failed:', err);
        if (this.docOpens === opened) {
          this.canvasHint = { text: t('canvas.raster_unavailable') };
        }
      }).finally(() => {
        if (this.pendingTileHistoryOp === op) {
          this.pendingTileHistoryOp = null;
        }
      });
      this.pendingTileHistoryOp = op;
      return true;
    }
    return false;
  }

  private redoActiveTileSurface(): boolean {
    const entry = this.activeTileEntry;
    if (!entry || !entry.history.canRedo) return false;
    if (!this.mayEdit(undefined, true)) return true;
    const { surface } = entry.target;
    const sync = entry.history.redoSync(surface);
    if (sync === 'applied') {
      this.afterTileMutation(surface, entry.history, false);
      return true;
    }
    if (sync === 'needs-async') {
      const opened = this.docOpens;
      const op = entry.history.redo(surface, readRasterAsset).then((ok) => {
        if (ok && this.docOpens === opened && this.activeTileState === entry && !surface.disposed) {
          this.afterTileMutation(surface, entry.history, false);
        }
      }, (err) => {
        console.warn('raster tile redo failed:', err);
        if (this.docOpens === opened) {
          this.canvasHint = { text: t('canvas.raster_unavailable') };
        }
      }).finally(() => {
        if (this.pendingTileHistoryOp === op) {
          this.pendingTileHistoryOp = null;
        }
      });
      this.pendingTileHistoryOp = op;
      return true;
    }
    return false;
  }

  /**
   * Appends a finished stroke to the frame it was begun on (the active one
   * unless the caller pinned it). The one place strokes
   * enter the document, so it is also the one place a fresh stroke retires
   * the redo stack.
   */
  commitStroke(layerIndex: number, stroke: ResolvedStroke, frame = this.activeFrame): void {
    if (!this.mayEdit([layerIndex])) {
      return;
    }
    const row = this.doc.layers[layerIndex];
    if (row?.kind === 'raster') {
      if (isRasterStrokeTool(stroke.tool)) {
        const state = this.activeTileState;
        if (
          state
          && state.target.row === row
          && state.target.frame === frame
          && row.frames[frame] === state.target.ownedCell
          && !state.target.surface.disposed
        ) {
          const entry = applyGeometryStrokeToSurface(state.target.surface, state.history, stroke);
          if (entry) {
            this.afterTileMutation(state.target.surface, state.history, true);
          }
        } else {
          this.queueRasterStroke(row, frame, stroke);
        }
      }
      return;
    }
    // A frame or a mult at the format's limit drops the stroke, says so on
    // the canvas and keeps the redo stack; anything else is the caller's.
    try {
      this.#write((doc) => addStroke(doc, layerIndex, frame, stroke));
    } catch (err) {
      if (!this.refuseAtLimit(err)) {
        throw err;
      }
      console.warn('stroke rejected:', err);
      return;
    }
    this.undone = [];
    this.rasterRedo = [];
    this.clearPendingRasterRedo();
    // The reference drops the "copied" mark off a cell as soon as it is drawn
    // into (`bundle:8143-8151`); the rest of the block keeps it.
    const drawn = this.doc.layers[layerIndex]?.frames[frame];
    if (drawn && this.copiedMarks.has(drawn)) {
      this.copiedMarks = new Set([...this.copiedMarks].filter((cell) => cell !== drawn));
    }
    this.touched = true;
  }

  /** Ordered pending raster operations for the active layer and frame. */
  get pendingRasterOps(): readonly PendingRasterOp[] {
    void this.rasterJobs;
    return this.rasterQueue.pendingOpsFor(this.doc.layers[this.activeLayer], this.activeFrame);
  }

  get pendingRasterStroke(): RasterStrokeJob | undefined {
    const row = this.doc.layers[this.activeLayer];
    return this.rasterJobs.filter((job) => job.row === row && this.rasterStrokeFrame(job) === this.activeFrame).at(-1);
  }

  /** Commits a finished raster `dab` stroke into the serialized raster queue. */
  commitRasterDabStroke(layerIndex: number, dab: DabStrokeCommitPayload, frame = this.activeFrame): void {
    if (!this.mayEdit([layerIndex])) return;
    const row = this.doc.layers[layerIndex];
    if (row?.kind !== 'raster') return;
    const pinned: PinnedRasterStroke = dab.pinned ?? {
      presetId: dab.preset.id,
      revision: '',
      presetBody: dab.preset,
      assetHashes: referencedAssetHashes(dab.preset),
    };
    const release = this.pinRasterStroke(pinned);
    if (this.queueRasterJob(row, frame, { dab: { ...dab, pinned } })) {
      this.rasterQueue.after(release);
    } else {
      release();
    }
  }

  async settleRasterStrokes(): Promise<boolean> {
    if (this.tileUnmountPromise) {
      await this.tileUnmountPromise;
    }
    if (this.pendingTileHistoryOp) {
      await this.pendingTileHistoryOp.catch(() => undefined);
    }
    if (this.pendingTileFills > 0) {
      await this.tileFillChain.catch(() => undefined);
    }
    const [tileSettled] = await Promise.all([this.tileFlush.settle(), this.rasterQueue.settle()]);
    this.syncTileDirtyFlag();
    return tileSettled && !this.tileSurfaceDirty && this.pendingTileFills === 0 && this.pendingTileHistoryOp === null;
  }

  get rasterStrokePending(): boolean {
    return (
      this.rasterJobs.length > 0
      || this.tileSurfaceDirty
      || this.tileUnmountPromise !== null
      || this.pendingTileFills > 0
      || this.pendingTileHistoryOp !== null
    );
  }

  /** The visible document, open edit history and clipboard can all restore an image. */
  rasterHashesInUse(): Set<string> {
    const hashes = new Set<string>();
    const keep = (cell: { raster?: RasterCel } | null | undefined) => {
      if (cell?.raster) hashes.add(cell.raster.hash);
    };
    const keepStructure = (structure?: StructureSnapshot) => {
      structure?.frames.forEach((frames) => frames.forEach(keep));
    };
    const keepEdit = (snapshot: CellSnapshot) => {
      keep(snapshot);
      keep(snapshot.was);
      keep(snapshot.cell);
    };
    for (const layer of this.doc.layers) if (layer.kind === 'raster') layer.frames.forEach(keep);
    for (const row of this.copiedCells ?? []) row.forEach(keep);
    for (const edit of this.edits) {
      if (Array.isArray(edit)) edit.forEach(keepEdit);
      else {
        keepStructure(edit.snap);
        keepStructure(edit.redo?.snap);
      }
    }
    for (const entry of this.rasterRedo) {
      entry.snapshots.forEach(keepEdit);
      entry.restored.forEach(keep);
    }
    keepStructure(this.redoStructure?.back);
    keepStructure(this.redoStructure?.edit.snap);
    keepStructure(this.redoStructure?.edit.redo?.snap);
    if (this.activeTileState) {
      for (const hash of this.activeTileState.history.referencedHashes()) {
        hashes.add(hash);
      }
    }
    return hashes;
  }

  /** Find the cell version that is actually in the row, including one restored by undo or flushed from a tile surface. */
  rasterCellIndex(frames: readonly Cell[], cell: Cell, frame: number): number {
    const idx = this.rasterQueue.cellIndex(frames, cell, frame);
    if (idx >= 0 || !cell) return idx;
    let cur: NonNullable<Cell> | undefined = cell;
    for (let depth = 0; cur && depth < 16; depth += 1) {
      cur = this.tileCellRevisions.get(cur);
      if (!cur) break;
      if (frame >= 0 && frame < frames.length && frames[frame] === cur) return frame;
      const moved = frames.indexOf(cur);
      if (moved >= 0) return moved;
    }
    return -1;
  }

  private rasterStrokeTarget(job: RasterStrokeJob): { frame: number; cell: Cell } {
    return job.result ?? { frame: job.frame, cell: job.original };
  }

  rasterStrokeFrame(job: RasterStrokeJob): number {
    return this.rasterQueue.jobFrame(job);
  }

  private deferForTileSurface(action: () => void, requireSelection = false): boolean {
    if (!this.activeTileState) return false;
    if (this.syncUnmountCleanTileSurface()) return false;
    this.afterRasterPaint(action, requireSelection);
    return true;
  }

  /** Clipboard and duplication take the selection after its released strokes land. */
  private afterRasterPaint(action: () => void, requireSelection = true): void {
    if (!this.rasterStrokePending && !this.hasMountedTileSurface) {
      action();
      return;
    }
    if (!this.rasterStrokePending && this.syncUnmountCleanTileSurface()) {
      action();
      return;
    }
    const { selection, activeFrame, activeLayer, docOpens, timelineRevision } = this;
    const finish = () => {
      if (this.docOpens !== docOpens || this.timelineRevision !== timelineRevision) return;
      if (requireSelection && (this.selection !== selection ||
          this.activeFrame !== activeFrame || this.activeLayer !== activeLayer)) return;
      action();
    };
    if (this.tileSurfaceDirty || this.tileUnmountPromise !== null || this.pendingTileFills > 0 || this.pendingTileHistoryOp !== null || this.hasMountedTileSurface) {
      void this.settleRasterStrokes().then(async (settled) => {
        if (!settled) return;
        const unmounted = await this.unmountActiveTileSurface();
        if (unmounted) finish();
      }, (err) => console.warn('timeline edit failed:', err));
      return;
    }
    this.rasterQueue.after(finish, (err) => console.warn('timeline edit failed:', err));
  }

  /**
   * Reserves a raster flood-fill slot synchronously in the serialized raster
   * queue at release time so consecutive fills on continuations and subsequent
   * strokes execute in exact release order without overwriting newer edits.
   */
  commitRasterFill(
    resolve: RasterFillJobPayload['resolve'],
    layerIndex = this.activeLayer,
    frame = this.activeFrame,
    preview?: HTMLCanvasElement | null,
    meta?: Pick<RasterFillJobPayload, 'sampledCel' | 'referenceKey' | 'wholeCanvas'>,
  ): void {
    const disposePreview = () => {
      if (preview) {
        preview.width = 0;
        preview.height = 0;
      }
    };
    if (this.playing || !this.mayEdit([layerIndex])) {
      disposePreview();
      return;
    }
    const row = this.doc.layers[layerIndex];
    if (row?.kind !== 'raster') {
      disposePreview();
      return;
    }
    const state = this.activeTileState;
    if (
      state
      && state.target.row === row
      && state.target.frame === frame
      && row.frames[frame] === state.target.ownedCell
      && !state.target.surface.disposed
      && this.rasterJobs.length === 0
    ) {
      const opened = this.docOpens;
      const startRevision = state.target.surface.revision;
      this.pendingTileFills += 1;
      const run = this.tileFillChain.then(async () => {
        try {
          if (this.playing || this.docOpens !== opened || this.activeTileState !== state || state.target.surface.disposed) {
            return;
          }
          const output = await resolve(() => {
            const liveIdx = this.doc.layers.indexOf(row);
            if (
              this.playing
              || this.docOpens !== opened
              || liveIdx < 0
              || row.frames[frame] !== state.target.ownedCell
              || !this.mayEdit([liveIdx])
            ) {
              return null;
            }
            return { layerIndex: liveIdx, frameIndex: frame, cel: resolveCell(row, frame).raster };
          });
          if (!output) return;
          const liveIdx = this.doc.layers.indexOf(row);
          if (
            this.playing
            || this.docOpens !== opened
            || this.activeTileState !== state
            || state.target.surface.disposed
            || liveIdx < 0
            || row.frames[frame] !== state.target.ownedCell
            || !this.mayEdit([liveIdx])
          ) {
            return;
          }
          // Never overwrite newer strokes drawn on the live surface while the fill resolved.
          if (state.target.surface.revision !== startRevision) {
            return;
          }
          const applied = applyFillToSurface(state.target.surface, state.history, output, {
            doc: this.doc,
            frame,
            wholeCanvas: Boolean(meta?.wholeCanvas),
            referenceKey: output.referenceKey ?? meta?.referenceKey,
          });
          if (applied.applied) {
            this.afterTileMutation(state.target.surface, state.history, true);
          }
        } catch (err) {
          console.warn('raster tile fill failed:', err);
          if (this.docOpens === opened) {
            this.canvasHint = {
              text: err instanceof RasterMemoryLimitError
                ? t('canvas.raster_memory_limit')
                : t('canvas.raster_unavailable'),
            };
          }
        } finally {
          disposePreview();
          this.pendingTileFills -= 1;
        }
      });
      this.tileFillChain = run;
      return;
    }
    this.queueRasterJob(row, frame, { fill: { resolve, preview, ...meta } });
  }

  private queueRasterStroke(row: Layer, frame: number, stroke: ResolvedStroke): void {
    this.queueRasterJob(row, frame, { stroke });
  }

  private queueRasterJob(
    row: Layer,
    frame: number,
    payload: Pick<RasterStrokeJob, 'stroke' | 'dab' | 'fill'>,
    clearRedo = true,
  ): boolean {
    const queued = this.rasterQueue.enqueue(row, frame, payload);
    if (queued && clearRedo) {
      this.clearPendingRasterRedo();
      this.undone = [];
      this.redoStructure = null;
      this.rasterRedo = [];
    }
    return queued;
  }

  /** Whether the timeline still marks this cell as copied from. */
  isCopiedCell(frame: number, layer: number): boolean {
    return isMarked(this.doc, this.copiedMarks, frame, layer);
  }

  /** Whether the header still names this frame as copied from. */
  isCopiedFrame(frame: number): boolean {
    return isFrameMarked(this.doc, this.copiedMarks, frame);
  }

  /**
   * Mega eraser: cuts the strokes of the cell the sweep began on (the active
   * one unless the caller pinned it) with the gesture capsule.
   * Records the previous contents for undo and does nothing when the gesture
   * missed everything.
   */
  applyMegaEraser(gesture: readonly number[], radius: number, layer = this.activeLayer, frame = this.activeFrame): void {
    // A sweep over a continuation cuts what it shows, laid on a copy.
    const cell = this.doc.layers[layer] && resolveCell(this.doc.layers[layer], frame);
    if (this.playing || !cell || !this.mayEdit([layer])) {
      return;
    }
    const before = cell.strokes;
    // How a stroke is cut is declared by the tool that lays that primitive
    // down; the eraser knows only the contour, which no tool lays down.
    const after = eraseStrokes(before, gesture, radius, this.doc.tools, (tool) =>
      plugins.tools().find((entry) => entry.stroke?.kind === tool.kind)?.stroke?.cut);
    if (!strokesChanged(before, after)) {
      return;
    }
    const snapshots = this.snapshotCells({ frames: [frame], layers: [layer] });
    // Every cut adds its end points, and a frame at the format's point or
    // stroke limit refuses the result: the cell stays as it was, the way a
    // refused stroke is dropped, instead of throwing out of the release and
    // leaving the sweep to follow the hover.
    try {
      this.#write((doc) => replaceStrokes(doc, layer, frame, after));
    } catch (err) {
      console.warn('erase rejected:', err);
      this.refuseAtLimit(err);
      return;
    }
    this.pushEdit(snapshots);
  }

  /**
   * The bucket: lays `ring` (document units) down as a contour filled with
   * `color` at `slot` of the cell's strokes — under the lines that border it
   * — and takes out the old fills it `replaces` (tools/fill.ts); `slot`
   * counts without them. One step of undo; a frame at the format's limit
   * refuses it, as it refuses a line.
   */
  applyFill(
    ring: readonly number[],
    color: string,
    slot: number,
    replaces: readonly number[] = [],
    layer = this.activeLayer,
    frame = this.activeFrame,
  ): void {
    // A fill on a continuation is laid on a copy of what it shows.
    const cell = this.doc.layers[layer] && resolveCell(this.doc.layers[layer], frame);
    if (this.playing || !cell || !this.mayEdit([layer])) {
      return;
    }
    const snapshots = this.snapshotCells({ frames: [frame], layers: [layer] });
    try {
      this.#write((doc) => {
        const fill = { points: [...ring], tool_id: internTool(doc, { kind: 'contour', geometry: 'line', color }) };
        const kept = cell.strokes.filter((_, i) => !replaces.includes(i));
        replaceStrokes(doc, layer, frame, [...kept.slice(0, slot), fill, ...kept.slice(slot)]);
      });
    } catch (err) {
      console.warn('fill rejected:', err);
      this.refuseAtLimit(err);
      return;
    }
    this.pushEdit(snapshots);
  }

  /**
   * Layers the lasso, the mirror and the distort all work on: the selected
   * layers that are actually visible. Hidden ones are skipped, the way a
   * stroke never lands on one.
   */
  private get visibleSelectedLayers(): number[] {
    return this.selection.layers.filter((layer) => this.doc.layers[layer] && !this.doc.layers[layer].hidden);
  }

  /**
   * H / Shift+H with nothing selected: reflects the current frame on every
   * selected layer about the canvas centre. One snapshot set, so one undo
   * step, and the frame selection collapses the way the reference's does.
   */
  mirrorSelectedLayers(axis: 'horizontal' | 'vertical'): void {
    const layers = this.visibleSelectedLayers
      .filter((layer) => resolveCell(this.doc.layers[layer], this.activeFrame).strokes.length > 0);
    if (this.playing || !this.mayEdit([this.activeLayer, ...layers]) || layers.length === 0) {
      return;
    }
    this.selection = { frames: [this.activeFrame], layers: this.selection.layers };
    const snapshots = this.snapshotCells({ frames: [this.activeFrame], layers });
    for (const layer of layers) {
      this.#write((doc) => mirrorCell(doc, layer, this.activeFrame, axis));
    }
    this.pushEdit(snapshots);
  }

  /**
   * Writes a finished transform into the document: `map` runs against every
   * cell the session covers, between the snapshots and the undo entry, so
   * Enter is one step across all of them and Esc is none.
   */
  applyTransform(
    layers: readonly number[],
    map: (doc: ToonDocument, layer: number, frame: number) => void,
  ): void {
    if (this.playing || layers.length === 0 || !this.mayEdit(layers)) {
      return;
    }
    const snapshots = this.snapshotCells({ frames: [this.activeFrame], layers: [...layers] });
    for (const layer of layers) {
      this.#write((doc) => map(doc, layer, this.activeFrame));
    }
    this.pushEdit(snapshots);
  }

  /** Select all artwork in view on the selected vector layers, or the raster sheet. */
  selectAllArtwork(): void {
    if (this.playing || !this.leaveTransform()) return;
    if (this.availableTools.includes('loop') && this.tool !== 'loop') this.selectTool('loop');
    this.beginTransform();
  }

  deselectArtwork(): void {
    this.stopRasterSelection();
    this.commitTransform();
  }

  beginTransform(): boolean {
    if (this.playing || !this.mayEdit()) return false;
    if (this.activeLayerIsRaster) {
      this.beginRasterTransform({ x: 0, y: 0, width: this.doc.width, height: this.doc.height });
      return true;
    }
    const layers = this.visibleSelectedLayers.filter((layer) => this.doc.layers[layer].kind !== 'raster');
    if (!this.mayEdit(layers)) return false;
    const tools = this.doc.tools;
    const box = selectionBounds(layers.flatMap(
      (layer) => resolveCell(this.doc.layers[layer], this.activeFrame).strokes,
    ), null, (stroke) => markReach(tools[stroke.tool_id]));
    if (!box) {
      this.canvasHint = { text: t('canvas.nothing_to_transform') };
      return false;
    }
    this.selection = { frames: [this.activeFrame], layers: this.selection.layers };
    this.transform = {
      layers,
      box,
      session: { ...EMPTY_TRANSFORM },
      widthWithScale: this.transformWidthWithScale,
      past: [],
      future: [],
    };
    return true;
  }

  /** Close the outline and lift what it encloses without editing the cel. */
  beginLassoTransform(loop: readonly number[], operation?: SelectionAdjustment['operation']): boolean {
    if (loop.length < 6 || this.playing || !this.mayEdit()) return false;
    const bounds = selectionLoopBounds(loop);
    if (bounds.width <= 0 || bounds.height <= 0) return false;
    const previous = operation && this.canAdjustLasso ? this.transform : null;
    if (operation ? !previous?.outline : !this.leaveTransform()) return false;
    const outline: LassoOutline = previous?.outline && operation
      ? { loop: previous.outline.loop, adjustments: [...previous.outline.adjustments, { operation, loop }] }
      : { loop, adjustments: [] };
    if (this.activeLayerIsRaster) {
      const region = selectionLoopBounds(outline.loop, outline.adjustments);
      const x = Math.max(0, region.x);
      const y = Math.max(0, region.y);
      const width = Math.min(this.doc.width, region.x + region.width) - x;
      const height = Math.min(this.doc.height, region.y + region.height) - y;
      if (width <= 0 || height <= 0) return false;
      this.beginRasterTransform({ x, y, width, height }, outline);
      return true;
    }
    const frame = this.activeFrame;
    const tools = this.doc.tools;
    const candidates = this.visibleSelectedLayers.filter((layer) => this.doc.layers[layer].kind !== 'raster');
    if (!this.mayEdit(candidates)) return false;
    const layers: number[] = [];
    const picked: LassoCut[] = [];
    for (const layer of candidates) {
      const cut = lassoCut(resolveCell(this.doc.layers[layer], frame).strokes, outline.loop, tools, (tool) =>
        plugins.tools().find((entry) => entry.stroke?.kind === tool.kind)?.stroke?.cut, outline.adjustments);
      if (cut) {
        layers.push(layer);
        picked.push(cut);
      }
    }
    const box = selectionBounds(
      picked.flatMap((cut) => cut.indices.map((index) => cut.strokes[index])),
      null,
      (stroke) => markReach(tools[stroke.tool_id]),
    );
    if (!box) {
      if (previous) this.cancelTransform();
      this.canvasHint = { text: t('canvas.nothing_in_loop') };
      return false;
    }
    // Every cut adds its end points and its pieces: a frame at the format's
    // limit is refused now, not at Enter with the move already made.
    try {
      bakeTransform(this.doc, frame, { layers, box, session: { ...EMPTY_TRANSFORM, dx: 1 }, widthWithScale: false, picked });
    } catch (err) {
      if (!this.refuseAtLimit(err)) {
        console.warn('lasso rejected:', err);
      }
      return false;
    }
    this.selection = { frames: [frame], layers: this.selection.layers };
    this.transform = {
      layers,
      box,
      session: { ...EMPTY_TRANSFORM },
      widthWithScale: this.transformWidthWithScale,
      picked,
      outline,
      past: [],
      future: [],
    };
    return true;
  }

  get canAdjustLasso(): boolean {
    const open = this.transform;
    return this.tool === 'loop' && !!open?.outline && sameSession(open.session, EMPTY_TRANSFORM)
      && !this.playing && !this.rasterSelectionLoading;
  }

  get lassoOperation(): SelectionAdjustment['operation'] | undefined {
    const adjustment = this.lassoAdjustment;
    return adjustment?.session === this.transform?.session ? adjustment?.operation : undefined;
  }

  toggleLassoOperation(operation: SelectionAdjustment['operation']): void {
    const transform = this.transform;
    if (!transform || !this.canAdjustLasso || this.gestureHeld) return;
    this.lassoAdjustment = this.lassoOperation === operation ? null : { operation, session: transform.session };
  }

  private beginRasterTransform(box: Box, outline?: LassoOutline, paste?: RasterPiece): void {
    const layer = this.activeLayer;
    const frame = this.activeFrame;
    const row = this.doc.layers[layer];
    const opened = this.docOpens;
    const previous = this.transform;
    const ticket = ++this.rasterSelectionSequence;
    this.rasterSelectionLoading = true;
    const stillHere = () => ticket === this.rasterSelectionSequence
      && opened === this.docOpens && this.doc.layers[layer] === row
      && layer === this.activeLayer && frame === this.activeFrame && this.transform === previous && !this.playing;

    void (async () => {
      await this.settleRasterStrokes();
      if (!stillHere() || !this.mayEdit([layer])) return;
      const liveTile = this.activeTileState;
      const usingTile = liveTile
        && liveTile.target.row === row
        && liveTile.target.frame === frame
        && row.frames[frame] === liveTile.target.ownedCell
        && !liveTile.target.surface.disposed;
      const source = resolveCell(row, frame).raster;
      const raster = usingTile
        ? prepareRasterSelectionFromSurface(liveTile.target.surface, box, outline?.loop, paste, outline?.adjustments)
        : await prepareRasterSelection(source, box, outline?.loop, paste, outline?.adjustments);
      // The canvas blocks artwork gestures during refinement but still allows view navigation.
      if (!stillHere() || (!previous && this.gestureHeld) || this.pendingRasterOps.length
        || !sameRasterCel(source, resolveCell(row, frame).raster) || !this.mayEdit([layer])) return;
      if (outline?.adjustments.length) {
        if (!raster.lifted) {
          this.cancelTransform();
          this.canvasHint = { text: t('canvas.nothing_in_loop') };
          return;
        }
        const { x, y, width, height } = raster.lifted.box;
        box = { x: x * FIXED_POINT_SCALE, y: y * FIXED_POINT_SCALE,
          width: width * FIXED_POINT_SCALE, height: height * FIXED_POINT_SCALE };
      }
      this.selection = { frames: [frame], layers: this.selection.layers };
      this.transform = {
        layers: [layer], box, raster, outline, session: { ...EMPTY_TRANSFORM },
        widthWithScale: false, pasted: paste !== undefined, past: [], future: [],
      };
    })().catch((err) => {
      if (stillHere()) this.reportRasterSelectionError(err);
    }).finally(() => {
      if (ticket === this.rasterSelectionSequence) this.rasterSelectionLoading = false;
    });
  }

  private stopRasterSelection(): void {
    this.rasterSelectionSequence++;
    this.rasterSelectionLoading = false;
  }

  private reportRasterSelectionError(err: unknown): void {
    console.warn('raster selection failed:', err);
    this.canvasHint = { text: t(err instanceof RasterMemoryLimitError
      ? 'canvas.raster_memory_limit' : 'canvas.raster_unavailable') };
  }

  private writeRasterSelection(open: TransformState, remove: boolean): boolean {
    const raster = open.raster!;
    if (!raster.lifted) return true;
    const layer = open.layers[0];
    const frame = this.activeFrame;
    const row = this.doc.layers[layer];
    if (!this.mayEdit([layer]) || !sameRasterCel(raster.source, resolveCell(row, frame).raster)) return false;
    const liveTile = this.activeTileState;
    if (
      liveTile
      && liveTile.target.row === row
      && liveTile.target.frame === frame
      && row.frames[frame] === liveTile.target.ownedCell
      && !liveTile.target.surface.disposed
    ) {
      try {
        const matrix = remove ? null : sessionMatrix(open.session, open.box);
        const entry = applySelectionTransformToSurface(liveTile.target.surface, liveTile.history, raster, matrix, remove);
        if (entry) {
          this.afterTileMutation(liveTile.target.surface, liveTile.history, true);
          this.clearPendingRasterRedo();
          const write = this.tileFlush.waitIdle();
          this.rasterSelectionWrite = write;
          void write.then(() => {
            if (this.rasterSelectionWrite === write) this.rasterSelectionWrite = null;
          });
        }
        return true;
      } catch (err) {
        this.reportRasterSelectionError(err);
        return false;
      }
    }
    try {
      const { image: preview, pixels, box: { width, height } } = renderRasterSelection(raster,
        remove ? null : sessionMatrix(open.session, open.box), rasterSheetSize(this.doc));
      const queued = this.rasterQueue.enqueue(row, frame, {
        fill: {
          preview,
          sampledCel: raster.source,
          referenceKey: rasterReferenceStackKey(this.doc, frame, false),
          resolve: async (locate) => {
            const target = locate();
            return target && sameRasterCel(target.cel, raster.source)
              ? { width, height, pixels, changed: true }
              : null;
          },
        },
      });
      if (queued) {
        this.clearPendingRasterRedo();
        const write = this.settleRasterStrokes().then(() => undefined);
        this.rasterSelectionWrite = write;
        void write.then(() => {
          if (this.rasterSelectionWrite === write) this.rasterSelectionWrite = null;
        });
      }
      return queued;
    } catch (err) {
      this.reportRasterSelectionError(err);
      return false;
    }
  }

  /** Structure snapshots must read the cel after any floating pixels have landed. */
  private deferForRasterTransform(action: () => void): boolean {
    if (this.hasRasterTransformEdit && !this.leaveTransform()) return true;
    if (!this.rasterTransformPending) return false;
    this.afterRasterPaint(action);
    return true;
  }

  get rasterTransformPending(): boolean {
    return this.rasterSelectionWrite !== null && this.rasterStrokePending;
  }

  get hasRasterTransformEdit(): boolean {
    const open = this.transform;
    return !!open?.raster?.lifted && this.hasTransformEdit;
  }

  get hasTransformEdit(): boolean {
    const open = this.transform;
    return !!open && (!!open.pasted || !samePlacement(open.session, EMPTY_TRANSFORM));
  }

  /** Store the visible raster result for a draft or clipboard snapshot while the selection stays live. */
  async withRasterTransformSnapshot(consume: (shown: ToonDocument) => Promise<boolean>): Promise<boolean> {
    const open = this.transform;
    const doc = this.doc;
    const frame = this.activeFrame;
    if (!open?.raster || !this.hasRasterTransformEdit) return consume(doc);
    const [layer] = open.layers;
    const stillHere = () => this.doc === doc && this.transform === open && this.activeFrame === frame;
    try {
      const { pixels, box: { width, height } } = bakeRasterSelection(open.raster,
        sessionMatrix(open.session, open.box), rasterSheetSize(doc));
      const painted = await paintRasterPixels(pixels, width, height, open.raster.source);
      if (!stillHere()) return false;
      if (!painted.changed) return consume(doc);
      return await withRasterStorage(async () => {
        if (!stillHere()) return false;
        if (painted.cel && painted.blob) await keepRasterAsset(painted.cel.hash, painted.blob);
        if (!stillHere()) return false;
        const shown = {
          ...doc,
          layers: doc.layers.map((row, index) => index === layer ? { ...row, frames: [...row.frames] } : row),
        };
        replaceRasterCel(shown, layer, frame, painted.cel);
        return consume(shown);
      });
    } catch (err) {
      if (stillHere()) this.reportRasterSelectionError(err);
      return false;
    }
  }

  /**
   * Replaces the accumulated transform — what the fields, the handles and the
   * hotkeys all write, so it is also the one place a session step is recorded.
   * `continuing` is the same gesture going on — a drag's later moves, a number
   * still being typed — and replaces the step it began instead of filing one
   * per event.
   */
  setTransform(session: TransformSession, continuing = false): boolean {
    const open = this.transform;
    // A session that did not change is no step: a pen's pressure on the
    // selection, a scale key at the floor, the same number typed again filed
    // one that undid nothing — and the tab asked before closing over it.
    if (!open || this.rasterSelectionLoading || sameSession(session, open.session)) {
      return false;
    }
    this.lassoAdjustment = null;
    this.transform = {
      ...open,
      session,
      past: continuing && open.past.length > 0
        ? open.past
        : [...open.past, open.session].slice(-TRANSFORM_HISTORY_LIMIT),
      future: [],
    };
    return true;
  }

  get canUndoTransform(): boolean {
    return (this.transform?.past.length ?? 0) > 0;
  }

  get canRedoTransform(): boolean {
    return (this.transform?.future.length ?? 0) > 0;
  }

  /** One step back inside the open session; the document is not touched. */
  undoTransform(): void {
    const open = this.transform;
    const step = open?.past[open.past.length - 1];
    if (!open || !step || this.rasterSelectionLoading) {
      return;
    }
    this.transform = {
      ...open,
      session: step,
      past: open.past.slice(0, -1),
      future: [...open.future, open.session],
    };
  }

  redoTransform(): void {
    const open = this.transform;
    const step = open?.future[open.future.length - 1];
    if (!open || !step || this.rasterSelectionLoading) {
      return;
    }
    this.transform = {
      ...open,
      session: step,
      past: [...open.past, open.session],
      future: open.future.slice(0, -1),
    };
  }

  /** One keyboard step: arrows move, Q/W turn, +/- scale. */
  nudgeTransform(
    what: 'move' | 'rotate' | 'scale',
    dir: 1 | -1,
    shift: boolean,
    axis: 'x' | 'y' = 'x',
  ): void {
    if (this.transform) {
      this.setTransform(nudged(this.transform.session, what, dir, shift, axis));
    }
  }

  /** H / Shift+H inside a transform: mirrors the selection, not the cell. */
  mirrorTransform(axis: 'horizontal' | 'vertical'): void {
    const open = this.transform;
    if (!open) {
      return;
    }
    const { session } = open;
    this.setTransform(axis === 'horizontal'
      ? { ...session, scaleX: -session.scaleX }
      : { ...session, scaleY: -session.scaleY });
  }

  /** "Change width with scale" — remembered for the next selection too. */
  setTransformWidthWithScale(on: boolean): void {
    this.transformWidthWithScale = on;
    if (this.transform) {
      this.transform = { ...this.transform, widthWithScale: on };
    }
  }

  /** Where a selected point sits right now — what the overlay and preview draw. */
  transformPoint(x: number, y: number): [number, number] {
    const open = this.transform;
    return open ? applyMatrix(sessionMatrix(open.session, open.box), x, y) : [x, y];
  }

  /**
   * The drawing with the open transform applied, the transform left open —
   * what the draft takes when the tab goes to the background. Nothing is
   * applied where commitTransform would apply nothing.
   */
  docWithTransform(): ToonDocument {
    const open = this.transform;
    if (!open || open.raster || this.playing || !this.mayEdit(open.layers)) {
      return this.doc;
    }
    return bakeTransform(this.doc, this.activeFrame, open);
  }

  /** Enter / "apply": writes the open transform as one undo step and closes it. */
  commitTransform(): boolean {
    const open = this.transform;
    if (!open) return true;
    if (this.playing || this.rasterSelectionLoading) return false;
    const changed = this.hasTransformEdit;
    if (changed && open.raster && !this.writeRasterSelection(open, false)) return false;
    this.transform = null;
    if (changed && !open.raster) {
      this.applyTransform(open.layers, (doc, layer, frame) => writeTransform(doc, layer, frame, open));
    }
    return true;
  }

  /** Ctrl+C over an open selection: what it holds, as the canvas shows it, to the clipboard. */
  copySelected(): boolean {
    const open = this.transform;
    if (!open || this.playing || this.rasterSelectionLoading) return false;
    if (open.raster) {
      try {
        const part = copyRasterSelection(open.raster, sessionMatrix(open.session, open.box), rasterSheetSize(this.doc));
        if (!part) return false;
        this.copiedRasterPart = part;
        this.copiedPart = null;
      } catch (err) {
        this.reportRasterSelectionError(err);
        return false;
      }
    } else {
      this.copiedPart = copyPart(this.doc, this.activeFrame, open);
      this.copiedRasterPart = null;
    }
    this.copiedCells = null;
    this.copiedMarks = new Set();
    this.flashTick++;
    return true;
  }

  /** Ctrl+X over an open selection: copied, then taken away. */
  cutSelected(): void {
    if (this.copySelected()) this.deleteSelected();
  }

  /**
   * Delete over an open selection: the pieces it holds leave the frame, one
   * undo step across its cells, and the selection closes. A paste not yet
   * applied is simply let go.
   */
  deleteSelected(): void {
    const open = this.transform;
    if (!open || this.playing || this.rasterSelectionLoading) {
      return;
    }
    if (open.raster && !open.pasted && !this.writeRasterSelection(open, true)) return;
    this.transform = null;
    if (!open.raster && !open.pasted) {
      this.applyTransform(open.layers, (doc, layer, frame) => eraseSelected(doc, layer, frame, open));
    }
  }

  get canPasteArtwork(): boolean {
    return this.activeLayerIsRaster ? this.copiedRasterPart !== null : this.copiedPart !== null;
  }

  private pasteRasterPart(part: RasterPiece): void {
    if (this.playing || !this.activeLayerIsRaster || !this.mayEdit() || !this.leaveTransform()) return;
    const { x, y, width, height } = part.box;
    this.beginRasterTransform({
      x: x * FIXED_POINT_SCALE, y: y * FIXED_POINT_SCALE,
      width: width * FIXED_POINT_SCALE, height: height * FIXED_POINT_SCALE,
    }, undefined, part);
  }

  /**
   * V with a part in the clipboard: the open selection is applied, and the
   * part floats over the active frame on the layers it came from — the active
   * one where such a layer is gone or hidden — under handles of its own.
   * Nothing lands until it is applied, moved or not; Esc leaves no trace.
   */
  private pastePart(): void {
    const part = this.copiedPart;
    if (this.playing || this.activeLayerIsRaster || !part || !this.leaveTransform()) {
      return;
    }
    const layerFor = (layer: number) =>
      this.doc.layers[layer] && this.doc.layers[layer].kind !== 'raster' && !this.doc.layers[layer].hidden
        ? layer : this.activeLayer;
    if (!this.mayEdit(part.map(({ layer }) => layerFor(layer)))) {
      return;
    }
    const frame = this.activeFrame;
    const tools = this.doc.tools;
    const pasted = this.#write((doc) => pastePart(doc, frame, part, layerFor));
    const box = selectionBounds(
      pasted.picked.flatMap((cut) => cut.indices.map((index) => cut.strokes[index])),
      null,
      (stroke) => markReach(tools[stroke.tool_id]),
    );
    if (!box) {
      return;
    }
    // The frame may have no room for the copy: refused now, not at Enter.
    try {
      bakeTransform(this.doc, frame, { ...pasted, box, session: { ...EMPTY_TRANSFORM }, widthWithScale: false });
    } catch (err) {
      if (!this.refuseAtLimit(err)) {
        console.warn('paste rejected:', err);
      }
      return;
    }
    this.selection = { frames: [frame], layers: this.selection.layers };
    this.transform = {
      ...pasted,
      box,
      session: { ...EMPTY_TRANSFORM },
      widthWithScale: this.transformWidthWithScale,
      past: [],
      future: [],
    };
    this.flashTick++;
  }

  /**
   * A tool that brought its own gesture (plugins/contract.ts) starts here: the
   * cells it may rewrite are snapshotted once, and whatever it writes by the
   * way becomes one step of undo on release. The plugin never sees the
   * history — a plugin that could spoil it would.
   */
  beginPluginGesture(): boolean {
    const layers = this.visibleSelectedLayers;
    if (this.playing || !this.mayEdit([this.activeLayer, ...layers]) || layers.length === 0) {
      return false;
    }
    this.pluginGesture = { snapshots: this.snapshotCells({ frames: [this.activeFrame], layers }), wrote: false };
    return true;
  }

  /**
   * Pointer up: the whole gesture becomes one undo step — if it wrote
   * anything. An empty step would take the first Ctrl+Z and the redo stack.
   */
  endPluginGesture(): void {
    if (this.pluginGesture) {
      if (this.pluginGesture.wrote) {
        this.pushEdit(this.pluginGesture.snapshots);
      }
      this.pluginGesture = null;
    }
  }

  /**
   * The magnet takes hold at `at`, document units (tools/magnet.ts): the
   * current frame on every selected visible layer is snapshotted, as for a
   * plugin's gesture, so the whole drag is one step of undo — and none if it
   * moved nothing. What the circle holds now is what the drag moves.
   */
  beginMagnet(at: readonly [number, number]): boolean {
    if (!this.beginPluginGesture() || !this.pluginGesture) {
      return false;
    }
    const cells = this.pluginGesture.snapshots.map(({ layer, frame }) => resolveCell(this.doc.layers[layer], frame));
    this.magnet = new MagnetSession(cells, this.doc.tools);
    this.magnet.grab(at, this.settings.magnetRadius * FIXED_POINT_SCALE, this.settings.magnetStrength / 100);
    return true;
  }

  /** One move of the magnet: the points it took follow the pointer to `to`, document units. */
  dragMagnet(to: readonly [number, number]): void {
    const gesture = this.pluginGesture;
    if (!this.magnet || !gesture) {
      return;
    }
    const next = this.magnet.drag(to);
    if (!next) {
      return;
    }
    const before = gesture.snapshots.map(({ layer, frame }) => this.doc.layers[layer].frames[frame]);
    try {
      gesture.snapshots.forEach(({ layer, frame }, i) => {
        // A fresh cell object: that identity change tells the canvas its buffers are stale.
        this.#write((doc) => replaceStrokes(doc, layer, frame, next[i]));
      });
      gesture.wrote = true;
      this.touched = true;
    } catch (err) {
      // The points put in to bend a line can reach the frame's limit: the
      // move is refused whole, and the drag stops writing.
      this.#write((doc) => {
        gesture.snapshots.forEach(({ layer, frame }, i) => {
          doc.layers[layer].frames[frame] = before[i];
        });
      });
      this.magnet = null;
      if (!this.refuseAtLimit(err)) {
        throw err;
      }
    }
  }

  /** Pointer up: one step of undo for the whole drag. */
  endMagnet(): void {
    this.magnet = null;
    this.endPluginGesture();
  }

  /** The strokes a plugin may rewrite: the current frame on the visible selected layers. */
  pluginStrokes(): PluginStroke[] {
    return this.visibleSelectedLayers.flatMap((layer) =>
      resolveCell(this.doc.layers[layer], this.activeFrame).strokes.map(
        (stroke) => ({ ...stroke, points: [...stroke.points] }),
      ));
  }

  /**
   * One write of the running gesture; the editor clamps what comes back. Done
   * outside a gesture — a button in a plugin's own window — it is its own
   * gesture, so that edit is one step of undo as well.
   */
  editPluginCells(fn: (strokes: PluginStroke[]) => void): void {
    const standalone = !this.pluginGesture;
    if (standalone && !this.beginPluginGesture()) {
      return;
    }
    const gesture = this.pluginGesture;
    if (!gesture) {
      return;
    }
    // A plugin that throws from its own window's button would otherwise leave
    // this gesture open: the next edit joined a stale one, on a frame since
    // left, and never became a step of undo.
    // Put back whole if a write is refused: no half-written step.
    const before = gesture.snapshots.map(({ layer, frame }) => this.doc.layers[layer].frames[frame]);
    // A plugin sees a continuation as the drawing it shows; its edit lands on a copy.
    const cells = gesture.snapshots.map(({ layer, frame }) => resolveCell(this.doc.layers[layer], frame));
    try {
      const next = editCells(cells, fn, this.doc.tools);
      gesture.snapshots.forEach(({ layer, frame }, i) => {
        // A fresh cell object, not a rewrite in place: that identity change is
        // what tells the canvas its buffers are stale.
        this.#write((doc) => replaceStrokes(doc, layer, frame, next[i]));
      });
      gesture.wrote = true;
      this.touched = true;
    } catch (err) {
      // A full frame is the document's word: thrown into the plugin, its guard switched it off.
      this.#write((doc) => {
        gesture.snapshots.forEach(({ layer, frame }, i) => {
          doc.layers[layer].frames[frame] = before[i];
        });
      });
      if (!this.refuseAtLimit(err)) {
        throw err;
      }
    } finally {
      if (standalone) {
        this.endPluginGesture();
      }
    }
  }

  /**
   * The start of the plugins: what is installed comes up from the cache first,
   * so drawing never waits on the network, and only then does the catalog get
   * asked whether any of it has a newer version.
   */
  async startPlugins(): Promise<void> {
    try {
      await loadInstalled(plugins);
    } finally {
      this.pluginsLoaded = true;
      this.refreshPlugins();
      this.resolvePendingHydratedBrush();
    }
    const address = this.settings.pluginCatalog;
    if (!address.trim()) {
      return;
    }
    const catalog = await readCatalog(address);
    if (catalog.error) {
      console.warn(catalog.error);
      return;
    }
    // A check that finds nothing new must be invisible.
    if (!(await this.hasUpdates(catalog.plugins))) {
      return;
    }
    // Locked only for the swap: the downloads run with the studio open.
    try {
      await updateInstalled(catalog.plugins, plugins, undefined, () => (this.updating = true));
    } finally {
      this.updating = false;
      this.refreshPlugins();
    }
  }

  /** Whether anything installed has a newer version in the catalog. */
  private async hasUpdates(catalog: readonly CatalogEntry[]): Promise<boolean> {
    const installed = await listInstalled();
    return installed.some((plugin) => plugin.source === 'catalog'
      && catalog.some((entry) => entry.id === plugin.id && reviewed(entry) && compareVersions(entry.version, plugin.version) > 0));
  }

  /** The saved arrangements, without the keys of tools the register does not have. */
  private dropGhostKeys(): void {
    // From storage, as every change to the list: the one in memory may be
    // older than another tab's, and writing it back erased that tab's saves.
    const stored = $state.snapshot(loadWorkspaces(this.workspaces));
    const workspaces = stored.map((w) => ({ ...w, panels: normalizePanels(w.panels) }));
    if (JSON.stringify(workspaces) !== JSON.stringify(stored)) {
      this.workspaces = workspaces;
      saveWorkspaces(this.workspaces);
    }
  }

  /**
   * The register changed. The arrangement is read again — a tool that arrived
   * takes the place its preset has for it, and one that is gone leaves without
   * taking the rest of the layout with it — and a tool that is no longer there
   * cannot stay in hand.
   */
  refreshPlugins(): void {
    // A preset whose plugin was not there when the config was read: the
    // choice was kept, so the moment the plugin arrives the editor opens the
    // way it was left.
    if (this.presetPending && presetExists(this.preset)) {
      this.presetPending = false;
      // The arrangement and the brush are the ones that were left, not the
      // preset's start: a reload is not a pick of the preset.
      const kept = this.panels;
      const keptBrush = this.defaultBrush;
      const keptType = this.brushType;
      this.applyPreset(this.preset, false);
      this.panels = kept;
      this.defaultBrush = keptBrush;
      this.brushType = keptType;
      this.persistUiConfig();
    }
    // Keys read while their plugin was still loading kept their place; now
    // the register is what it is, and a key without a tool goes — from the
    // saved arrangements as well, so the list does not keep ghosts.
    this.panels = normalizePanels(this.panels);
    this.dropGhostKeys();
    this.syncPluginsToRasterBrushes();
    if (!this.pendingHydratedBrushId && !rasterBrushes.get(this.rasterBrushId)) {
      this.fallbackRemovedRasterBrush(this.rasterBrushId);
    }
    this.pluginsVersion++;
    this.rasterBrushesVersion++;
    // The way back from a help tool must not lead to a tool that is gone.
    if (!plugins.tool(this.previousDrawingTool)) {
      this.previousDrawingTool = 'pencil';
    }
    if (!plugins.tool(this.tool)) {
      // Its window goes with it; and the pencil comes back even with its key
      // taken off the panel — the hand has to hold something that exists.
      this.closePluginWindow();
      this.selectTool('pencil', 'outline', [...this.availableTools, 'pencil']);
    }
  }

  /**
   * Installs one plugin of the catalog; the reason comes back when it did not.
   * `code` is the bundle the plugins window already downloaded and checked.
   */
  async installPlugin(entry: CatalogEntry, code?: string): Promise<string | null> {
    const failed = await installFromCatalog(entry, plugins, undefined, code);
    this.refreshPlugins();
    return failed;
  }

  /** Installs a bundle picked from disk. */
  async installPluginFile(code: string): Promise<string | null> {
    const failed = await installFromFile(code, plugins);
    this.refreshPlugins();
    return failed;
  }

  /** Takes a plugin off: out of storage, off the panel, and out of the hand. */
  async removePlugin(id: string): Promise<boolean> {
    // Storage never had it: out of the register is out for good.
    const session = sessionPlugins(plugins).some((plugin) => plugin.id === id);
    plugins.remove(id);
    // `false`: storage refused, and the plugin is back after a reload.
    const kept = (await removeInstalled(id)) || session;
    this.refreshPlugins();
    return kept;
  }

  /** Switches a plugin that broke back on — the button beside it in the list. */
  enablePlugin(id: string): void {
    plugins.enable(id);
    this.refreshPlugins();
  }

  /**
   * What a plugin is handed — never this object, which carries the runes state.
   * The words in it are the ones the tool's own plugin shipped, so the host is
   * built for whatever is in hand at the moment it is asked for.
   */
  pluginHost(plugin = toolSpec(this.tool)?.plugin ?? ''): PluginHost {
    return makeHost(this, plugin);
  }

  /** The node a plugin draws its own controls into, inside a window of the editor. */
  openPluginWindow(title: string): HTMLElement {
    const el = document.createElement('div');
    this.pluginWindow = { title, el };
    return el;
  }

  closePluginWindow(): void {
    this.pluginWindow = null;
  }

  /**
   * Called before anything that would take the user off the open transform —
   * a frame, a layer or a tool change. The reference applies the transform
   * (`ApplyTransformFast`); with the lock on it refuses the move instead, and
   * returns false so the caller does nothing.
   */
  leaveTransform(): boolean {
    this.stopRasterSelection();
    if (!this.transform) {
      return true;
    }
    if (this.transformLock) {
      this.canvasHint = { text: t('canvas.transform_locked') };
      return false;
    }
    return this.commitTransform();
  }

  /** Esc / "cancel": drops the session, leaving no undo entry behind. */
  cancelTransform(): void {
    this.stopRasterSelection();
    this.transform = null;
  }

  /** Grows the brush by the profile's step (+ hotkey), up to its maximum; the magnet's circle while it is in hand. */
  increaseBrushSize(): void {
    this.brushSizeLogical = nudgeBrushSize(this.brushSizeLogical, 1, this.ux);
  }

  /** Shrinks the brush by the profile's step (- hotkey), down to the minimum; the magnet's circle while it is in hand. */
  decreaseBrushSize(): void {
    this.brushSizeLogical = nudgeBrushSize(this.brushSizeLogical, -1, this.ux);
  }

  /** The magnet's radius of influence, logical pixels, held to its range. */
  setMagnetRadius(value: number): void {
    if (Number.isFinite(value)) {
      this.setSetting('magnetRadius', Math.min(MAGNET_RADIUS_MAX, Math.max(MAGNET_RADIUS_MIN, Math.round(value))));
    }
  }

  /** The magnet's strength, percent 1–100. */
  setMagnetStrength(value: number): void {
    if (Number.isFinite(value)) {
      this.setSetting('magnetStrength', Math.min(100, Math.max(1, Math.round(value))));
    }
  }

  /** One settings option, applied and persisted at once. */
  setSetting<K extends keyof EditorSettings>(key: K, value: EditorSettings[K]): void {
    this.settings = { ...this.settings, [key]: value };
    this.persistUiConfig();
  }

  /** M hotkey / `enablePalette` in the reference: expand or collapse the full color picker. */
  togglePalette(): void {
    this.paletteExpanded = !this.paletteExpanded;
    this.keepColourRules();
  }

  /**
   * The preset's colour rules over what is in hand. Collapsing the palette
   * takes the pipette away with it (reference hides btnPicker) — for the tool
   * the colour asks for: a white outline under Multator is the eraser, never
   * a white pencil. A preset switched in brings the same rules.
   */
  private keepColourRules(): void {
    if (this.tool === 'pencil' || (this.tool === 'pipette' && this.ux.pipetteNeedsPalette && !this.paletteExpanded)) {
      this.hold(toolAfterColorChange(this.brushColor, this.ux) ?? 'pencil');
    }
  }

  /**
   * Only the windows that are actually floating: a drag that passed over the
   * canvas must not leave a position behind for ever.
   */
  private floatingPos(): Record<string, { x: number; y: number }> {
    return Object.fromEntries(
      this.panels.float.map((id) => [id, this.floatPos[id]]).filter(([, pos]) => pos),
    ) as Record<string, { x: number; y: number }>;
  }

  /** The arrangement as this tab last read or wrote it (owner, 16th audit). */
  private layoutSeen = '';
  private layoutKey(): string {
    // Which window is in front is only the last one pressed (samePanels): a
    // raise is not a rearrangement, and must not overwrite another tab's.
    const panels = $state.snapshot(this.panels);
    return JSON.stringify([
      { ...panels, float: [...panels.float].sort() },
      Object.entries(this.floatingPos()).sort(),
    ]);
  }

  private persistUiConfig(): void {
    // Unchanged here, the stored arrangement stays: another tab may have
    // rearranged since, and the last tab that rearranged wins.
    const key = this.layoutKey();
    const own = key !== this.layoutSeen;
    this.layoutSeen = key;
    const paintDabOverrides = cloneDabOverrides($state.snapshot(this.paintDabOverrides));
    const smudgeDabOverrides = cloneDabOverrides($state.snapshot(this.smudgeDabOverrides));
    const geometryStabilizers = { ...$state.snapshot(this.geometryStabilizers) };
    saveUiConfig({
      preset: this.preset,
      panels: $state.snapshot(this.panels),
      floatPos: this.floatingPos(),
      drawing: {
        defaultBrush: this.defaultBrush,
        byTool: copyBrushes(this.byTool),
        brushType: this.brushType,
        rasterBrushId: this.rasterBrushId,
        ...(Object.keys(paintDabOverrides).length > 0 ? { paintDabOverrides } : {}),
        ...(Object.keys(smudgeDabOverrides).length > 0 ? { smudgeDabOverrides } : {}),
        ...(Object.keys(geometryStabilizers).length > 0 ? { geometryStabilizers } : {}),
        ...(this.defaultLayerKind === 'raster' ? { defaultLayerKind: 'raster' as const } : {}),
        pickSource: this.pickSource,
        panelHeight: this.panelHeight,
        sides: $state.snapshot(this.sides),
        panelCollapsed: this.panelCollapsed,
      },
      settings: this.settings,
      tourDone: !this.presetAsk,
    }, own);
  }
}
