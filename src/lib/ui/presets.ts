/**
 * UI presets: which toolbar buttons/sections the editor shows. A preset is
 * just a named map of feature flags. The user can start from a preset, toggle
 * individual buttons, and reset back to the preset's defaults. Persisted to
 * localStorage, best-effort (never throws).
 *
 * The gear (settings) button is intentionally NOT a feature — it is the escape
 * hatch that always holds the customization controls, so a config can never
 * hide the way back.
 */

import { readOverrides, type KeyOverrides } from './keymap';
import { CANVAS_LOGICAL_WIDTH, MAX_BRUSH_SIZE_LOGICAL } from '../format/constants';
import { NORMAL_BRUSH_TYPE, type BrushType } from '../plugins/brush-types';
import { DEFAULT_RASTER_BRUSH_ID } from '../raster-brushes/builtins';
import { OFFICIAL_BRUSH_PACK_CATALOG } from '../raster-brushes/catalog';
import { MAX_RASTER_BRUSH_SIZE_LOGICAL } from '../raster-brushes/schema';
import { MAX_STABILIZER_PERCENT } from '../tools/stabilizer';
import { plugins } from '../plugins';
import { FORMER_TOONOP_PANELS } from '../plugins/builtins';
import { OFFICIAL_CATALOG } from '../plugins/catalog';
import type { RegisteredPreset } from '../plugins/registry';
import { ONION_SIDE_MAX_FRAMES, type OnionSettings, type OnionSide, type PickSource } from './frame-selection';
import {
  FEATURE_ITEM,
  panelItems,
  hidePanelItem,
  normalizePanels,
  panelsFrom,
  samePanels,
  toolOfItem,
  toolSpec,
  type PanelLayout,
} from './panels';
import { movesOf, readMoves, withMoves, type PanelMove } from './panel-moves';
import type { PickerModel } from './picker-model';
import { clampSides, type ShapeKind } from '../tools/shapes';
import type { Ruler } from '../tools/ruler';
import { type UxProfile } from './ux-profile';
import { t } from '../i18n';


/** Tools that keep their own Tonio brush (reference: one record per tool). */
export type BrushToolId = string;
/** The brushes a fresh config writes records for; the rest are filled in as they are used. */
export const BRUSH_TOOLS: readonly string[] = ['pencil', 'eraser', 'feather', 'mega-eraser'];

/**
 * Whose brush record a tool uses. Every tool that lays down a stroke has its
 * own — two brushes of one canvas are two brushes — and anything that draws no
 * line (the pipette, the hand) takes the pencil's, because a slider still has
 * to show something.
 */
export function brushToolOf(tool: string): BrushToolId {
  if (BRUSH_TOOLS.includes(tool)) {
    return tool;
  }
  return plugins.tool(tool)?.stroke ? tool : 'pencil';
}

/**
 * Whether the smoothing pair reaches a brush at all: the brush says so itself.
 * A tool without rules of its own follows the brush the preset named.
 */
export function brushUsesSmoothing(tool: string, brush: string): boolean {
  return !drawsNoLine(tool) && brushRulesOf(tool, brush)?.smoothing === true;
}

/**
 * A brush with a width record of its own and no stroke — the mega-eraser: it
 * erases along the raw gesture, so no smoothing reaches it and no sample line
 * pictures it. A help tool is not one: it edits the pencil's record.
 */
export function drawsNoLine(tool: string): boolean {
  return BRUSH_TOOLS.includes(tool) && !plugins.tool(tool)?.stroke;
}

/** The rules the tool in hand draws by: its own, else the preset's brush. */
export function brushRulesOf(tool: string, brush: string) {
  return plugins.probeRules(tool) ?? plugins.probeRules(brush);
}

/**
 * A copy of the brush records, to hand over or to store. Only the records
 * somebody set are in it: a brush nobody touched reads its own defaults, and
 * an empty record written for it would pin it to the editor's fallback
 * instead. A record of a brush the register no longer holds rides along — a
 * plugin taken away and put back finds its width where it left it.
 */
export function copyBrushes(source: Record<BrushToolId, BrushRecord>): Record<BrushToolId, BrushRecord> {
  return Object.fromEntries(Object.entries(source).map(([tool, brush]) => [tool, { ...brush }]));
}

/** What a brush starts at when it declares nothing of its own. */
export const FALLBACK_BRUSH: BrushRecord = { width: 4, smooth: 3, minDistance: 3 };

/** What a brush of this canvas starts at, as the brush itself says. */
export function defaultBrushOf(brush: string): BrushRecord {
  // Through the same frame as a stored record: a plugin's defaults arrive
  // unchecked, and −3 or «толсто» went into the brush as they were.
  const rules = plugins.probeRules(brush);
  const defaults: unknown = rules?.defaults;
  const record = brushFromStore(typeof defaults === 'object' && defaults !== null ? defaults : {}, FALLBACK_BRUSH);
  // And inside the brush's own track: one that stops at 20 and starts at 50
  // showed 50 in the field and drew it, a width its slider cannot reach.
  const { min, max } = widthRange(rules?.range, MAX_BRUSH_SIZE_LOGICAL);
  return { ...record, width: Math.min(max, Math.max(min, record.width)) };
}

/**
 * The widths a brush may take: its own range under the preset's ceiling,
 * whole, inside the format and never inside out. A plugin's range arrives
 * unchecked — NaN left the setter mute, min over max turned the track over.
 */
export function widthRange(
  range: { readonly min?: unknown; readonly max?: unknown } | undefined,
  ceiling: number,
): { min: number; max: number } {
  const max = clampNumber(range?.max, 1, ceiling, ceiling);
  return { min: clampNumber(range?.min, 1, max, 1), max };
}

/** The same record for each brush a fresh config writes down. */
function byTool(brush: BrushRecord): Record<BrushToolId, BrushRecord> {
  return Object.fromEntries(BRUSH_TOOLS.map((tool) => [tool, { ...brush }]));
}

export interface BrushRecord {
  width: number;
  smooth: number;
  minDistance: number;
  /** How strongly the brush paints, percent 1–100. Absent — opaque. */
  opacity?: number;
  buildup?: boolean;
}

export type DefaultLayerKind = 'vector' | 'raster';

export interface DabOverride {
  size?: number;
  opacity?: number;
  flow?: number;
  hardness?: number;
  spacing?: number;
  stabilizerStrength?: number;
}

export type DabOverrides = Record<string, DabOverride>;

export interface DrawingUiConfig {
  /** The brush the preset named: the tool whose rules an unopinionated one follows. */
  defaultBrush: string;
  /**
   * Width, smoothing and minimum per brush. Every brush measures on the one
   * logical canvas, so the key is the tool and nothing else: five pixels are
   * five pixels whoever's line they are.
   */
  byTool: Record<BrushToolId, BrushRecord>;
  /** The type picked in the brush box; the preset's own until one is picked. */
  brushType: BrushType;
  /** Active raster brush ID from `RasterBrushRegistry` on raster layers (absent = default). */
  rasterBrushId?: string;
  /** Quick slider overrides per dab preset ID (paint/erase tools). */
  paintDabOverrides?: DabOverrides;
  /** Quick slider overrides per dab preset ID (blur/smudge tool). */
  smudgeDabOverrides?: DabOverrides;
  /** Stabilizer percent (1..MAX_STABILIZER_PERCENT) per geometry raster brush ID. */
  geometryStabilizers?: Record<string, number>;
  /** Last explicitly chosen layer kind for new layers / blank documents (absent = vector). */
  defaultLayerKind?: 'raster';
  /** Where the pipette reads its color from: the visible composite or the active layer. */
  pickSource: PickSource;
  /** Studio bottom-panel height in CSS px, set by dragging its divider; null until it is — the bar then stands by its layers. */
  panelHeight: number | null;
  /** The two studio side columns, each resizable from its inner edge. */
  sides: Record<SideId, SidePanelConfig>;
  /** The bottom bar folded away to its strip. */
  panelCollapsed: boolean;
}

export type SideId = 'left' | 'right';
export const SIDE_IDS: readonly SideId[] = ['left', 'right'];

export interface SidePanelConfig {
  /** Width in CSS px, or null while the column still sizes to its contents. */
  width: number | null;
  /** Folded away to a strip with an arrow on it. */
  collapsed: boolean;
}

/**
 * Bottom-panel divider range. The floor is the panel's chrome (transport row
 * 44 + row gap 9 + padding 10) plus a timeline showing one layer: its 32px
 * frame-number header, one 44px row and the two borders. The ceiling is also
 * capped at 75vh where it is used.
 */
export const PANEL_HEIGHT_MIN = 151;
/**
 * What a soundtrack adds to that floor: the wave lane under the cells (the
 * file and its credits live in the note key's panel, off the timeline).
 * Without it, attaching a track at the floor pushes the lane out of view.
 */
export const PANEL_HEIGHT_AUDIO = 22;
/**
 * What one more row of the bottom panel adds to that floor: a 44px row plus
 * the gap above it. An arrangement with three rows cannot live in the height
 * two rows need — the last one would be cut off at the bottom edge.
 */
export const PANEL_ROW_STEP = 53;
export const PANEL_HEIGHT_MAX = 2000;
/**
 * Side-column range. Each side has its own floor: the tool keys reflow down
 * to a single narrow column, while the right one keeps room for a box that
 * is drawn as a grid of swatches — though a column holding only the plain
 * widgets (Multator's colour pair, the row of dots) may be narrowed further
 * than the box would like. The ceiling keeps the canvas the widest thing on
 * the table.
 */
export const SIDE_WIDTH_MIN: Record<SideId, number> = { left: 56, right: 120 };
export const SIDE_WIDTH_MAX = 480;

export const DEFAULT_PRESET = 'toonop';
/** The editor's own brush; a preset names its own, which may be another. */
const DEFAULT_BRUSH_TOOL = 'toonop-brush';

export const DEFAULT_DRAWING_UI_CONFIG: Readonly<DrawingUiConfig> = {
  defaultBrush: DEFAULT_BRUSH_TOOL,
  byTool: {},
  brushType: NORMAL_BRUSH_TYPE,
  pickSource: 'canvas',
  panelHeight: null,
  sides: {
    left: { width: null, collapsed: false },
    right: { width: null, collapsed: false },
  },
  panelCollapsed: false,
};

/**
 * The reference's cookie-backed settings window (`index.html #settings`).
 * Every option applies immediately and is stored with the rest of the UI
 * config; a corrupted value falls back to the reference default.
 */
export interface EditorSettings {
  /** One point per pointer event: the coalesced batch is not unpacked. */
  mouseMode: boolean;
  /** A pen's pressure changes the width of its line (mouse and finger never do). */
  penPressure: boolean;
  /** Crosshair on the brush cursor at very thin and very thick widths. */
  crossCursor: boolean;
  /**
   * Picking the pipette opens the browser's own eyedropper, where there is
   * one. Off unless asked for (owner, 2026-10-10: it works badly over the
   * canvas). It was `chromePicker` and on by default; that key is not read,
   * or everyone's stored default would have kept it on.
   */
  browserPipette: boolean;
  /** Reference "paranoid mode": an unfinished transform blocks the editor. */
  lockTransform: boolean;
  /** A picked colour joins the saved grid. */
  paletteAutoAdd: boolean;
  /** Grid capacity, 30..300 in steps of 10. */
  paletteLimit: number;
  /** Autosave interval in ms; 0 is "never" (Ctrl+S only). */
  autosaveMs: number;
  /** Offer the saved drafts on start when there are any. */
  showDraftsOnStart: boolean;
  /** Colour model the picker opens in (reference `toonio_picker_mode`). */
  pickerModel: PickerModel;
  /** Panels left of the canvas, tool rail on the right (wide screens only). */
  altLayout: boolean;
  /** Use hardware-accelerated WebGL2 rendering for the studio canvas when available. */
  hardwareRender: boolean;
  /**
   * Bare letters, digits and signs are hotkeys (B, E, +, …), as in the
   * reference editors. Off, only chords and non-character keys act — the way
   * out for speech input, which types letters at the page (WCAG 2.1.4).
   */
  letterKeys: boolean;
  /** Commands whose keys the person changed, over the defaults (keymap.ts). */
  keymap: KeyOverrides;
  /** The one-off hint on first entering the palette's remover mode has been shown. */
  /** The mega-eraser warns on its first pick of a session, until «Больше не показывать». */
  megaEraserWarning: boolean;
  /**
   * What «+» does when the next cell holds a drawing: ask, or the answer the
   * shift window was told to remember — push the next drawing alone, or the
   * whole tail of the layer (timeline-exposure-cells).
   */
  whenNextTaken: 'ask' | 'next' | 'all';
  /** The strip's cell width, px, as Ctrl+wheel or a pinch left it on this device; 0 is the cell's own. */
  timelineZoom: number;
  /** The one fading word on a continuation — «here frame N shows» — has been said. */
  continuationTipShown: boolean;
  removerTipShown: boolean;
  /** The bucket's tolerance: a break in a line this many logical pixels wide holds it, 0..`FILL_GAP_MAX`. */
  fillGap: number;
  /** Where the bucket looks at the colour: the active layer, or every visible one. */
  fillSource: FillSource;
  /** How far a colour may be from the one pressed and still be its area: percent, 0..100. */
  fillTolerance: number;
  /** The bucket warns on its first pick of a session, until «Больше не показывать». */
  fillWarning: boolean;
  /** The magnet's radius of influence, logical pixels, `MAGNET_RADIUS_MIN`..`MAGNET_RADIUS_MAX`. */
  magnetRadius: number;
  /** How much of the cursor's step the middle of the magnet passes on: percent, 1..100. */
  magnetStrength: number;
  /** The shape the shapes tool draws. */
  shapeKind: ShapeKind;
  /** Sides of its polygon, 3..12. */
  shapeSides: number;
  /** A shape is laid filled (a feather) rather than outlined (a pencil); a line never is. */
  shapeFilled: boolean;
  /** The press is the shape's centre, as with Alt held: a finger has no Alt (owner, 2026-11-16). */
  shapeFromCentre: boolean;
  /**
   * The ruler on the sheet, the studio's alone (never in the document): where
   * it was left and whether it is out. Null until it is first laid.
   */
  ruler: StoredRuler | null;
  /**
   * Where the plugin catalog is read from (see `plugin-catalog`). Empty means
   * there is no catalog: nothing can be installed from one and not a single
   * request goes out — what is already installed goes on working from its
   * cache either way.
   */
  pluginCatalog: string;
  /**
   * Where the data-only raster brush pack catalog is read from (`index.json`).
   * Empty means no catalog: zero network requests, installed packs stay offline.
   */
  brushPackCatalog: string;
  /** Toonop's onion window: each side's depth, opacity and tint, and the blend. */
  onion: OnionSettings;
}

const PICKER_MODELS: readonly PickerModel[] = ['hsv', 'rgb', 'wheel'];

/** The catalog the editor opens with: ours (`../plugins/catalog`). */
export const PLUGIN_CATALOG = OFFICIAL_CATALOG;

/** The data-only brush pack catalog the editor opens with (`../raster-brushes/catalog`). */
export const BRUSH_PACK_CATALOG = OFFICIAL_BRUSH_PACK_CATALOG;

/** The settings sheet's categories, in the order its tabs stand. */
export const SETTINGS_TABS = ['drawing', 'palette', 'view', 'saving', 'more'] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/**
 * Where a key takes the tab list from `current`: the arrows walk it round —
 * either pair, the list lies down on a phone and stands up beside the panel —
 * Home and End jump to its ends. Any other key is not the list's: null.
 */
export function stepTab(current: SettingsTab, key: string): SettingsTab | null {
  const at = SETTINGS_TABS.indexOf(current);
  const last = SETTINGS_TABS.length - 1;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return SETTINGS_TABS[at === last ? 0 : at + 1];
    case 'ArrowLeft':
    case 'ArrowUp':
      return SETTINGS_TABS[at === 0 ? last : at - 1];
    case 'Home':
      return SETTINGS_TABS[0];
    case 'End':
      return SETTINGS_TABS[last];
    default:
      return null;
  }
}

/** Offered autosave intervals, reference order; 0 is "never". */
export const AUTOSAVE_INTERVALS: readonly number[] = [
  10_000, 30_000, 60_000, 300_000, 600_000, 1_800_000, 3_600_000, 0,
];

/** What the sheet calls each interval. */
const AUTOSAVE_KEYS: Record<number, string> = {
  10_000: 'autosave.s10',
  30_000: 'autosave.s30',
  60_000: 'autosave.m1',
  300_000: 'autosave.m5',
  600_000: 'autosave.m10',
  1_800_000: 'autosave.m30',
  3_600_000: 'autosave.h1',
  0: 'autosave.never',
};

export function autosaveLabel(ms: number): string {
  const key = AUTOSAVE_KEYS[ms];
  return key ? t(key) : String(ms);
}

export const PALETTE_LIMIT_MIN = 30;
export const PALETTE_LIMIT_MAX = 300;
export const PALETTE_LIMIT_STEP = 10;

export type FillSource = 'layer' | 'canvas';
const FILL_SOURCES: readonly FillSource[] = ['layer', 'canvas'];

/** The widest break in a line the bucket can be told to hold at, logical px. */
export const FILL_GAP_MAX = 20;
/** The magnet's circle, logical pixels: a few pixels to most of the sheet's height. */
export const MAGNET_RADIUS_MIN = 5;
export const MAGNET_RADIUS_MAX = 500;

/** The ruler as the settings keep it: where it lies, and whether it is out. */
export interface StoredRuler extends Ruler {
  readonly on: boolean;
}

const SHAPE_KINDS: readonly ShapeKind[] = ['line', 'rect', 'ellipse', 'polygon'];

/** A stored ruler with every number in it, or null: a broken one is laid afresh. */
function readRuler(value: unknown): StoredRuler | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const { on, x, y, angle, length } = value as Record<string, unknown>;
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
  if (!finite(x) || !finite(y) || !finite(angle) || !finite(length) || length <= 0) {
    return null;
  }
  return { on: on === true, x, y, angle, length };
}

export const DEFAULT_SETTINGS: Readonly<EditorSettings> = {
  mouseMode: false,
  penPressure: true,
  crossCursor: true,
  browserPipette: false,
  lockTransform: false,
  paletteAutoAdd: true,
  paletteLimit: 50,
  autosaveMs: 60_000,
  showDraftsOnStart: true,
  pickerModel: 'hsv',
  altLayout: false,
  hardwareRender: false,
  letterKeys: true,
  keymap: {},
  removerTipShown: false,
  megaEraserWarning: true,
  whenNextTaken: 'ask',
  timelineZoom: 0,
  continuationTipShown: false,
  fillGap: 4,
  fillSource: 'layer',
  fillTolerance: 10,
  fillWarning: true,
  magnetRadius: 40,
  magnetStrength: 50,
  shapeKind: 'rect',
  shapeSides: 3,
  shapeFilled: false,
  shapeFromCentre: false,
  ruler: null,
  pluginCatalog: PLUGIN_CATALOG,
  brushPackCatalog: BRUSH_PACK_CATALOG,
  // Two frames each way at 0.3 and 0.15: near the 0.3 / 0.1 Toonop had.
  // Tinted from the start, blue behind and green ahead (owner, 2026-10-18).
  onion: {
    back: { frames: 2, opacity: 30, tinted: true, colour: '#1b5cff' },
    ahead: { frames: 2, opacity: 30, tinted: true, colour: '#1f9d55' },
    blend: false,
  },
};

/** The nearest ghost is never set fainter than this, or the side looks switched off. */
export const ONION_MIN_OPACITY = 5;

export interface UiConfig {
  preset: string;
  /** What sits in each panel, in what order (see panels.ts). */
  panels: PanelLayout;
  /** Where each floating item sits, in stage coordinates. */
  floatPos: Record<string, { x: number; y: number }>;
  drawing: DrawingUiConfig;
  settings: EditorSettings;
  /**
   * The first visit's tour is over (owner, 2026-10-12). A config written
   * before there was a tour says nothing: whoever wrote it has been here, and
   * it counts as taken. Only `false` — written mid-tour — brings it back.
   */
  tourDone?: boolean;
}



// A preset owns toolbar visibility, the brush drawn with next, and the UX
// profile (palette, eraser rule, onion side, frame and playback behavior).
// The editor holds its own, `toonop`, and nothing else: any other preset
// arrives as a register record, brought by the plugin that also brings its
// brushes.

/** Every preset on offer: the editor's own and whatever the register holds. */
export function presets(): readonly RegisteredPreset[] {
  return plugins.presets();
}

/**
 * Presets the editor once shipped and no plugin will bring back (owner,
 * 2026-10-31), each with the type its hand goes on drawing with: the multator
 * line is a type of its own; the toonio one was the everyday brush with two
 * faults, so that brush is what it becomes.
 */
const RETIRED_PRESETS: Readonly<Record<string, BrushType>> = { multator: 'multator', toonio: NORMAL_BRUSH_TYPE };

/**
 * A config left under a retired preset, as toonop's. The arrangement went with
 * the preset: moves are moves over a start that is no more, so the panels, the
 * windows' places and the sizes of the columns all start afresh. The brushes,
 * the settings and the tour are the hand's and stay. A type picked by hand
 * stays picked.
 */
function leaveRetiredPreset(data: Record<string, unknown>, line: BrushType): Record<string, unknown> {
  const drawing = record(data.drawing);
  const picked = typeof drawing.brushType === 'string' && drawing.brushType !== NORMAL_BRUSH_TYPE;
  return {
    ...data,
    preset: DEFAULT_PRESET,
    panels: undefined,
    moves: undefined,
    features: undefined,
    floatPos: undefined,
    drawing: {
      ...drawing,
      brushType: picked ? drawing.brushType : line,
      panelHeight: undefined,
      panelCollapsed: undefined,
      sides: undefined,
    },
  };
}

/**
 * The preset behind an id. One whose plugin has not arrived (or has been
 * taken away) falls back to the editor's own rather than leaving it without
 * behaviour; the choice itself is not rewritten, so the plugin coming back
 * brings the preset back with it.
 */
function presetById(id: string): RegisteredPreset {
  return plugins.preset(id) ?? plugins.preset(DEFAULT_PRESET)!;
}

/** Whether the register actually holds this preset. */
export function presetExists(id: string): boolean {
  return plugins.preset(id) !== undefined;
}


/**
 * The brush a preset hands to a tool that named none of its own. A tool with
 * an opinion never asks.
 */
export function presetDefaultBrush(id: string): string {
  return presetById(id).brush;
}

/** The brush type a preset opens with. */
export function presetBrushType(id: string): BrushType {
  return presetById(id).brushType ?? NORMAL_BRUSH_TYPE;
}

/**
 * The arrangement a preset starts from: the one default, minus what this
 * preset does not offer — including the tools its profile never draws.
 */
export function presetPanels(id: string): PanelLayout {
  return startOf(presetById(id));
}

/** `presetPanels` for a start the preset has, or had: `patch` in place of its own. */
function startOf(preset: RegisteredPreset, patch = preset.panels): PanelLayout {
  let panels = panelsFrom(patch);
  const ux = preset.ux;
  for (const item of panelItems()) {
    const tool = toolOfItem(item.id);
    if (!tool || (ux.tools as readonly string[]).includes(tool)) {
      continue;
    }
    // Its own and the editor's, never a stranger's: a preset describes the
    // editor it reproduces, and hiding a tool the user installed themselves
    // would be hiding a tool nobody could ever find again.
    const spec = toolSpec(tool);
    if (spec && (spec.builtin || spec.plugin === preset.plugin)) {
      panels = hidePanelItem(panels, item.id);
    }
  }
  return panels;
}

/** UX profile owned by a preset, falling back to the Toonop behavior. */
export function presetUx(id: string): UxProfile {
  return presetById(id).ux;
}

/**
 * A word about a preset for whoever picks one first: the editor's own line for
 * the presets it knows, the count of tools for one a plugin brought.
 */
export function presetAbout(id: string): string {
  const key = `intro.about.${id}`;
  const own = t(key);
  return own === key ? t('intro.tools', { count: presetUx(id).tools.length }) : own;
}

/** Parses a stored config string into a normalized UiConfig, or null if invalid. */
/**
 * The catalog address of a saved config.
 *
 * Before there was a catalog the setting was the address of a register, and
 * its default was empty — there was nothing to point at. Such a config says
 * nothing about a catalog, so it gets ours; an address someone actually typed
 * is kept, and an emptied `pluginCatalog` stays empty, which is how one says
 * «no catalog» now.
 */
function readCatalogAddress(raw: Record<string, unknown>): string {
  if (typeof raw.pluginCatalog === 'string') {
    return raw.pluginCatalog.trim();
  }
  const register = typeof raw.pluginRegistry === 'string' ? raw.pluginRegistry.trim() : '';
  return register || PLUGIN_CATALOG;
}

/** Migrates the legacy empty default to `BRUSH_PACK_CATALOG` while preserving custom URLs. */
function readBrushPackCatalogAddress(raw: Record<string, unknown>): string {
  if (typeof raw.brushPackCatalog !== 'string') {
    return DEFAULT_SETTINGS.brushPackCatalog;
  }
  return raw.brushPackCatalog.trim() || DEFAULT_SETTINGS.brushPackCatalog;
}

export function parseUiConfig(raw: string | null): UiConfig | null {
  if (!raw) {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  if (typeof (data as Record<string, unknown>).preset !== 'string') {
    return null;
  }
  const line = (data as { preset: string }).preset;
  if (Object.hasOwn(RETIRED_PRESETS, line)) {
    data = leaveRetiredPreset(data as Record<string, unknown>, RETIRED_PRESETS[line]);
  }
  const { preset, features, drawing } = data as { preset: string; features?: unknown; drawing?: unknown };
  // A config written before panels existed carried visibility in flags
  // instead: start from the arrangement and put away what was turned off.
  const storedPanels = (data as Record<string, unknown>).panels;
  const moves = (data as Record<string, unknown>).moves;
  let panels = storedPanels === undefined
    // Moves over today's start (panel-moves.ts); none stored, the start itself.
    ? (Array.isArray(moves) ? normalizePanels(withMoves(presetPanels(preset), readMoves(moves)), true) : presetPanels(preset))
    // Read before the installed plugins are: their keys wait for them.
    : normalizePanels(storedPanels, true);
  // Stored whole while it was the preset's start (until 2026-10-10 a config
  // always held one): nobody arranged it, so it follows today's start.
  if (storedPanels !== undefined && preset === DEFAULT_PRESET) {
    // A key younger than the stored arrangement (a tool added since) is in
    // neither: the former start is read the way the stored one just was, or
    // every new tool would make an untouched arrangement look arranged.
    const raw = JSON.stringify(storedPanels);
    const known = (ids: readonly string[]): string[] => ids.filter((id) => raw.includes(JSON.stringify(id)));
    const asStored = (start: PanelLayout): PanelLayout => normalizePanels({
      left: known(start.left), right: known(start.right), top: known(start.top),
      rows: start.rows.map(known), float: known(start.float), hidden: known(start.hidden),
    }, true);
    if (FORMER_TOONOP_PANELS.some((former) => samePanels(panels, asStored(startOf(presetById(preset), former))))) {
      panels = presetPanels(preset);
    }
  }
  if (storedPanels === undefined && typeof features === 'object' && features !== null) {
    for (const [key, id] of Object.entries(FEATURE_ITEM)) {
      if ((features as Record<string, unknown>)[key] === false) {
        panels = hidePanelItem(panels, id);
      }
    }
  }
  return {
    preset,
    panels,
    floatPos: normalizeFloatPos((data as Record<string, unknown>).floatPos),
    drawing: normalizeDrawingConfig(drawing, presetDefaultBrush(preset), presetBrushType(preset)),
    settings: normalizeSettings((data as Record<string, unknown>).settings),
    tourDone: (data as Record<string, unknown>).tourDone !== false,
  };
}

/** Stored float positions: finite numbers only, anything else dropped. */
function normalizeFloatPos(value: unknown): Record<string, { x: number; y: number }> {
  const stored = record(value);
  const out: Record<string, { x: number; y: number }> = {};
  for (const [id, pos] of Object.entries(stored)) {
    const { x, y } = record(pos);
    if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
      out[id] = { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
    }
  }
  return out;
}

/** A stored number, whole and held to its range; anything else is the default. */
function wholeIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

function normalizeSettings(value: unknown): EditorSettings {
  const raw = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  const flag = (key: keyof EditorSettings): boolean =>
    typeof raw[key] === 'boolean' ? raw[key] as boolean : DEFAULT_SETTINGS[key] as boolean;
  return {
    mouseMode: flag('mouseMode'),
    penPressure: flag('penPressure'),
    crossCursor: flag('crossCursor'),
    browserPipette: flag('browserPipette'),
    lockTransform: flag('lockTransform'),
    paletteAutoAdd: flag('paletteAutoAdd'),
    paletteLimit: snapPaletteLimit(raw.paletteLimit),
    // An interval the UI cannot offer would be unchangeable from the sheet.
    autosaveMs: AUTOSAVE_INTERVALS.includes(raw.autosaveMs as number)
      ? raw.autosaveMs as number
      : DEFAULT_SETTINGS.autosaveMs,
    showDraftsOnStart: flag('showDraftsOnStart'),
    pickerModel: PICKER_MODELS.includes(raw.pickerModel as PickerModel)
      ? raw.pickerModel as PickerModel
      : DEFAULT_SETTINGS.pickerModel,
    altLayout: flag('altLayout'),
    hardwareRender: flag('hardwareRender'),
    letterKeys: flag('letterKeys'),
    keymap: readOverrides(raw.keymap),
    removerTipShown: flag('removerTipShown'),
    megaEraserWarning: flag('megaEraserWarning'),
    whenNextTaken: raw.whenNextTaken === 'next' || raw.whenNextTaken === 'all' ? raw.whenNextTaken : 'ask',
    timelineZoom: typeof raw.timelineZoom === 'number' && raw.timelineZoom >= 1 && raw.timelineZoom <= 96
      ? Math.round(raw.timelineZoom * 100) / 100
      : 0,
    continuationTipShown: flag('continuationTipShown'),
    fillGap: typeof raw.fillGap === 'number' && Number.isFinite(raw.fillGap)
      ? Math.min(FILL_GAP_MAX, Math.max(0, Math.round(raw.fillGap)))
      : DEFAULT_SETTINGS.fillGap,
    fillTolerance: typeof raw.fillTolerance === 'number' && Number.isFinite(raw.fillTolerance)
      ? Math.min(100, Math.max(0, Math.round(raw.fillTolerance)))
      : DEFAULT_SETTINGS.fillTolerance,
    fillWarning: flag('fillWarning'),
    magnetRadius: wholeIn(raw.magnetRadius, MAGNET_RADIUS_MIN, MAGNET_RADIUS_MAX, DEFAULT_SETTINGS.magnetRadius),
    magnetStrength: wholeIn(raw.magnetStrength, 1, 100, DEFAULT_SETTINGS.magnetStrength),
    shapeKind: SHAPE_KINDS.includes(raw.shapeKind as ShapeKind) ? raw.shapeKind as ShapeKind : DEFAULT_SETTINGS.shapeKind,
    shapeSides: typeof raw.shapeSides === 'number' ? clampSides(raw.shapeSides) : DEFAULT_SETTINGS.shapeSides,
    shapeFilled: flag('shapeFilled'),
    shapeFromCentre: flag('shapeFromCentre'),
    ruler: readRuler(raw.ruler),
    fillSource: FILL_SOURCES.includes(raw.fillSource as FillSource) ? raw.fillSource as FillSource : DEFAULT_SETTINGS.fillSource,
    pluginCatalog: readCatalogAddress(raw),
    brushPackCatalog: readBrushPackCatalogAddress(raw),
    onion: normalizeOnion(raw.onion),
  };
}

function normalizeOnion(value: unknown): OnionSettings {
  const raw = record(value);
  const fallback = DEFAULT_SETTINGS.onion;
  return {
    back: normalizeOnionSide(raw.back, fallback.back),
    ahead: normalizeOnionSide(raw.ahead, fallback.ahead),
    blend: typeof raw.blend === 'boolean' ? raw.blend : fallback.blend,
  };
}

function normalizeOnionSide(value: unknown, fallback: OnionSide): OnionSide {
  if (typeof value !== 'object' || value === null) {
    return { ...fallback };
  }
  const raw = value as Record<string, unknown>;
  const clamp = (n: unknown, min: number, max: number, or: number) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : or;
  return {
    frames: clamp(raw.frames, 0, ONION_SIDE_MAX_FRAMES, fallback.frames),
    opacity: clamp(raw.opacity, ONION_MIN_OPACITY, 100, fallback.opacity),
    // `tinted` is a choice (since 2026-10-18). The `tint` stored before then
    // was the default of its day unless switched on, so only «on» is kept.
    tinted: typeof raw.tinted === 'boolean' ? raw.tinted : raw.tint === true || fallback.tinted,
    colour: typeof raw.colour === 'string' && /^#[0-9a-f]{6}$/i.test(raw.colour) ? raw.colour : fallback.colour,
  };
}

/** Clamps to the slider range and snaps to its step, so the sheet can show the value. */
export function snapPaletteLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SETTINGS.paletteLimit;
  }
  const stepped = Math.round(value / PALETTE_LIMIT_STEP) * PALETTE_LIMIT_STEP;
  return Math.min(PALETTE_LIMIT_MAX, Math.max(PALETTE_LIMIT_MIN, stepped));
}

/**
 * Brush records as they come back from storage: what a brush was left at,
 * falling back to what the whole canvas shared before the split, and then to
 * the default. Records of brushes the register no longer holds ride along —
 * a plugin taken away and put back finds its width where it left it.
 */
function normalizeBrushes(
  value: unknown,
  shared: Record<string, unknown>,
  fallbacks: Record<BrushToolId, BrushRecord>,
): Record<BrushToolId, BrushRecord> {
  const stored = record(value);
  const result: Record<BrushToolId, BrushRecord> = {};
  for (const tool of new Set([...BRUSH_TOOLS, ...Object.keys(stored)])) {
    const brush = record(stored[tool]);
    const pick = (key: keyof BrushRecord) => brush[key] ?? shared[key];
    result[tool] = brushFromStore(
      { width: pick('width'), smooth: pick('smooth'), minDistance: pick('minDistance'), opacity: brush.opacity, buildup: brush.buildup },
      fallbacks[tool] ?? fallbacks.pencil,
    );
  }
  return result;
}

/**
 * One brush record as it comes back from anywhere it was written down — the
 * settings, a draft, a file: each number whole and in its own scale, and what
 * is not a number is what the brush was before.
 */
export function brushFromStore(
  stored: { width?: unknown; smooth?: unknown; minDistance?: unknown; opacity?: unknown; buildup?: unknown },
  was: BrushRecord,
): BrushRecord {
  const opacity = clampNumber(stored.opacity, 1, 100, was.opacity ?? 100);
  const buildup = typeof stored.buildup === 'boolean' ? stored.buildup : was.buildup;
  return {
    width: clampNumber(stored.width, 1, MAX_BRUSH_SIZE_LOGICAL, was.width),
    smooth: clampNumber(stored.smooth, 1, 100, was.smooth),
    minDistance: clampNumber(stored.minDistance, 0, 30, was.minDistance),
    ...(opacity < 100 ? { opacity } : {}),
    ...(buildup === false ? { buildup } : {}),
  };
}

/**
 * A config written when the brush records were keyed by the name of the
 * editor each reference brush came from, and then by the width of its canvas.
 * Nothing else here turns a name into a number; this is the migration, and it
 * ends the moment the config is written back.
 */
const LEGACY: readonly { canvas: string; byTool: string; shared: string }[] = [
  { canvas: '1280', byTool: 'tonioByTool', shared: 'tonio' },
  { canvas: '600', byTool: 'multatorByTool', shared: 'multatorWidth' },
];

/** One canvas bucket of a config from before the one canvas, unnormalised. */
interface CanvasBucket {
  canvas: number;
  /** Stored brushes, each still as it was written down. */
  brushes: Record<BrushToolId, Record<string, unknown>>;
}

/**
 * The buckets of a config keyed by canvas width, brought to the one canvas:
 * a width measured on a 600-wide canvas is 1280/600 of ours. Buckets are read
 * widest last, so where two of them held a tool the record of the editor's
 * own canvas is the one that stands.
 */
function fromCanvasBuckets(buckets: readonly CanvasBucket[]): Record<BrushToolId, Record<string, unknown>> {
  const merged: Record<BrushToolId, Record<string, unknown>> = {};
  for (const { canvas, brushes } of [...buckets].sort((a, b) => a.canvas - b.canvas)) {
    const scale = canvas > 0 ? CANVAS_LOGICAL_WIDTH / canvas : 1;
    for (const [tool, brush] of Object.entries(brushes)) {
      merged[tool] = typeof brush.width === 'number'
        ? { ...brush, width: Math.round(brush.width * scale) }
        : { ...brush };
    }
  }
  return merged;
}

/**
 * The brushes of one bucket as they were written. `shared` is the one record
 * a config from before the per-tool split held for the whole canvas: every
 * tool starts from it, so nobody's width jumps on the upgrade. Without one,
 * only the tools actually stored are taken — a bucket MUST NOT overwrite
 * another one's record with a default nobody chose.
 */
function storedBrushes(value: unknown, shared?: Record<string, unknown>): Record<BrushToolId, Record<string, unknown>> {
  const stored = record(value);
  const tools = shared ? new Set([...BRUSH_TOOLS, ...Object.keys(stored)]) : new Set(Object.keys(stored));
  return Object.fromEntries([...tools].map((tool) => [tool, { ...shared, ...record(stored[tool]) }]));
}

/**
 * Nothing written down stays nothing: a brush met for the first time reads
 * its own defaults, and filling the set here would hand it somebody else's.
 */
function brushRecords(stored: Record<string, unknown>): Record<BrushToolId, BrushRecord> {
  return Object.keys(stored).length > 0 ? normalizeBrushes(stored, {}, byTool(FALLBACK_BRUSH)) : {};
}

const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function clampPercentFraction(value: unknown, minPct: number, maxPct: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const pct = Math.min(maxPct, Math.max(minPct, Math.round(value * 100)));
  return pct / 100;
}

export function normalizeDabOverrides(value: unknown): DabOverrides | undefined {
  const stored = record(value);
  const out: DabOverrides = {};
  for (const [id, rawOverride] of Object.entries(stored)) {
    if (UNSAFE_RECORD_KEYS.has(id) || id.trim().length === 0) continue;
    const raw = record(rawOverride);
    const next: DabOverride = {};
    if (typeof raw.size === 'number' && Number.isFinite(raw.size)) {
      next.size = Math.min(MAX_RASTER_BRUSH_SIZE_LOGICAL, Math.max(1, Math.round(raw.size)));
    }
    const opacity = clampPercentFraction(raw.opacity, 1, 100);
    if (opacity !== undefined) next.opacity = opacity;
    const flow = clampPercentFraction(raw.flow, 1, 100);
    if (flow !== undefined) next.flow = flow;
    const hardness = clampPercentFraction(raw.hardness, 0, 100);
    if (hardness !== undefined) next.hardness = hardness;
    const spacing = clampPercentFraction(raw.spacing, 2, 500);
    if (spacing !== undefined) next.spacing = spacing;
    const stabilizerStrength = clampPercentFraction(raw.stabilizerStrength, 0, MAX_STABILIZER_PERCENT);
    if (stabilizerStrength !== undefined) next.stabilizerStrength = stabilizerStrength;
    if (Object.keys(next).length > 0) out[id] = next;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeGeometryStabilizers(value: unknown): Record<string, number> | undefined {
  const stored = record(value);
  const out: Record<string, number> = {};
  for (const [id, rawPct] of Object.entries(stored)) {
    if (UNSAFE_RECORD_KEYS.has(id) || id.trim().length === 0) continue;
    if (typeof rawPct !== 'number' || !Number.isFinite(rawPct)) continue;
    const pct = Math.min(MAX_STABILIZER_PERCENT, Math.max(0, Math.round(rawPct)));
    if (pct > 0) out[id] = pct;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeDrawingConfig(value: unknown, defaultBrush: string, brushType: BrushType): DrawingUiConfig {
  const drawing = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  const buckets: CanvasBucket[] = Object.entries(record(drawing.byCanvas))
    .map(([canvas, stored]) => ({ canvas: Number(canvas), brushes: storedBrushes(stored) }));
  for (const { canvas, byTool: legacy, shared } of LEGACY) {
    if (drawing[legacy] === undefined && drawing[shared] === undefined) {
      continue;
    }
    const one = shared === 'tonio' ? record(drawing.tonio) : { width: drawing.multatorWidth };
    buckets.push({ canvas: Number(canvas), brushes: storedBrushes(drawing[legacy], one) });
  }
  const rasterBrushId = typeof drawing.rasterBrushId === 'string' && drawing.rasterBrushId.trim().length > 0
    ? drawing.rasterBrushId
    : undefined;
  const paintDabOverrides = normalizeDabOverrides(drawing.paintDabOverrides);
  const smudgeDabOverrides = normalizeDabOverrides(drawing.smudgeDabOverrides);
  const geometryStabilizers = normalizeGeometryStabilizers(drawing.geometryStabilizers);
  const defaultLayerKind = drawing.defaultLayerKind === 'raster' ? 'raster' : undefined;
  return {
    defaultBrush,
    byTool: brushRecords(drawing.byTool !== undefined ? record(drawing.byTool) : fromCanvasBuckets(buckets)),
    brushType: typeof drawing.brushType === 'string' ? drawing.brushType : brushType,
    ...(rasterBrushId && rasterBrushId !== DEFAULT_RASTER_BRUSH_ID ? { rasterBrushId } : {}),
    ...(paintDabOverrides ? { paintDabOverrides } : {}),
    ...(smudgeDabOverrides ? { smudgeDabOverrides } : {}),
    ...(geometryStabilizers ? { geometryStabilizers } : {}),
    ...(defaultLayerKind ? { defaultLayerKind } : {}),
    pickSource: drawing.pickSource === 'layer' ? 'layer' : DEFAULT_DRAWING_UI_CONFIG.pickSource,
    panelHeight: storedPanelHeight(drawing.panelHeight),
    sides: parseSides(drawing.sides),
    panelCollapsed: drawing.panelCollapsed === true,
  };
}

/**
 * A height at the floor is the old default, written into every config before
 * 2026-10-07, not a choice. ponytail: a hand that drags the bar to its very
 * floor reads the same after a reload; a stored flag if that is ever missed.
 */
function storedPanelHeight(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const px = clampNumber(value, PANEL_HEIGHT_MIN, PANEL_HEIGHT_MAX, PANEL_HEIGHT_MIN);
  return px > PANEL_HEIGHT_MIN ? px : null;
}

function parseSides(value: unknown): Record<SideId, SidePanelConfig> {
  const stored = record(value);
  return Object.fromEntries(SIDE_IDS.map((side) => {
    const saved = record(stored[side]);
    return [side, {
      width: typeof saved.width === 'number' && Number.isFinite(saved.width)
        ? clampNumber(saved.width, SIDE_WIDTH_MIN[side], SIDE_WIDTH_MAX, SIDE_WIDTH_MIN[side])
        : null,
      collapsed: saved.collapsed === true,
    }];
  })) as Record<SideId, SidePanelConfig>;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

const STORAGE_KEY = 'toon-editor:ui';

/** Loads the saved UI config, or null if none / on any failure. */
export function loadUiConfig(): UiConfig | null {
  try {
    return parseUiConfig(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * Persists the UI config. Best-effort — never throws.
 *
 * `ownLayout` false: the arrangement here has not changed since this tab
 * last saw it, so the stored one stays — another tab may have rearranged
 * since, and a brush change here wrote the stale copy over it. The last tab
 * that actually rearranged wins (owner, 16th audit).
 */
export function saveUiConfig(config: UiConfig, ownLayout = true): void {
  // The arrangement is written as moves over the preset's start (owner,
  // 2026-10-10: «override»; panel-moves.ts), never whole: a stored copy of
  // the start stayed as it was when the start changed, and only «Сбросить»
  // brought the new one. Untouched, it is no moves at all.
  let out: Omit<UiConfig, 'panels'> & { panels?: PanelLayout; moves?: PanelMove[] } = config;
  try {
    out = { ...config, panels: undefined, moves: movesOf(config.panels, presetPanels(config.preset)) };
  } catch {
    // Not an arrangement the editor can compare: written as it is.
  }
  if (!ownLayout) {
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Record<string, unknown> | null;
      // Whatever shape it was stored in — moves, or whole before there were moves — it stays that.
      if (stored && typeof stored === 'object' && !Object.hasOwn(RETIRED_PRESETS, String(stored.preset)) && (stored.panels !== undefined || stored.moves !== undefined)) {
        out = {
          ...config,
          panels: stored.panels as PanelLayout | undefined,
          moves: stored.moves as PanelMove[] | undefined,
          floatPos: (stored.floatPos ?? {}) as UiConfig['floatPos'],
        };
      }
    } catch {
      // Nothing readable there: this tab's arrangement is the one to keep.
    }
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
  } catch {
    // private mode / blocked storage — degrade to no-op.
  }
}
