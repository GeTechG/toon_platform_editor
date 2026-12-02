/**
 * What a plugin hands the editor, and what the editor hands back.
 *
 * A plugin is one ES module with a `export default` manifest — data, not a
 * registration call, so a reviewer can see what it adds by reading it rather
 * than by running it. There is no field saying what a plugin "is written in":
 * Svelte, plain DOM or anything else is inside its bundle and not observable
 * from here, so the loader stays one loader.
 */

import type { LineToolDescriptor } from '../format/types';
import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
import type { StrokeRules } from '../tools/profiles';
import { BASE_LOCALE, i18n } from '../i18n';

export type { StrokeRules };

/**
 * The contract major. A manifest asking for another one is not loaded.
 *
 * A plugin of the catalog writes this number out rather than importing it —
 * a substituted major reflects the contract instead of declaring anything.
 * The editor's own tools and the plugin of its delivery may read it: they are
 * changed by the same commit as the contract and cannot drift from it.
 *
 * It holds where it is while the contract is still being shaped: a breaking
 * change arrives without a new number, because there is nothing out there to
 * break — the plugins are ours and there is one of them. Moving it earns its
 * keep the day the editor can read an older manifest and bring it to the
 * current shape; a number without that promises a compatibility that is not
 * there.
 */
export const PLUGIN_API = 1;

/**
 * The editor's own brush type, «Обычная»: no twins, the tool in hand. It is
 * never a register record, so no plugin may bring a type under this id.
 */
export const NORMAL_BRUSH_TYPE = 'normal';

/**
 * Text a manifest shows a person: one string, or one per locale.
 *
 * A plugin is a bundle of its own, compiled apart from the editor, so it
 * cannot reach the editor's catalogue — and it should not: our keys are
 * renamed by the week, and a plugin that could write into them could rewrite
 * the editor's own words. It hands over the text instead, in whatever
 * languages it has; where it keeps them (its own JSON, its own i18n) is its
 * business.
 */
export type PluginText =
  /** The same words for everyone. */
  | string
  /** A key of the plugin's own catalogue (`locales`), the way the editor writes its own. */
  | { readonly t: string }
  /** One string per locale, for a plugin too small to carry a catalogue. */
  | Readonly<Record<string, string>>;

/**
 * Where a plugin's catalogue lives inside the editor's i18next.
 *
 * Namespaced by id and prefixed, so a plugin cannot answer for the editor's
 * keys or for another plugin's — even one calling itself `editor`.
 */
export function pluginNamespace(id: string): string {
  return `plugin:${id}`;
}

/**
 * The one string a reader gets, out of whichever of the three shapes the
 * manifest used. A key is looked up in the plugin's own namespace; a map is
 * read in the language in hand, then the base language, then whatever it does
 * have — a plugin that knows only German still says something rather than
 * nothing. `null` when there is no text at all, which the register refuses
 * over: a raw key on the tool rail is worse than a refused record.
 */
export function pluginText(value: unknown, ns: string): string | null {
  if (typeof value === 'string') {
    return value || null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const key = (value as { t?: unknown }).t;
  if (typeof key === 'string') {
    if (!key) return null;
    if (!i18n.exists(key, { ns, nsSeparator: false })) return null;
    const text = i18n.t(key, { ns, nsSeparator: false });
    return text || null;
  }
  const map = value as Record<string, unknown>;
  for (const locale of [i18n.language, BASE_LOCALE, ...Object.keys(map)]) {
    const text = map[locale];
    if (typeof text === 'string' && text) {
      return text;
    }
  }
  return null;
}

/** Removes all locale bundles registered for a plugin i18next namespace. */
export function clearPluginLocales(ns: string): void {
  for (const locale of Object.keys(i18n.store?.data ?? {})) {
    i18n.removeResourceBundle(locale, ns);
  }
}

/**
 * Loads a plugin manifest's `locales` into the given i18next namespace,
 * replacing any previous bundles so dropped keys never linger. Shared by both
 * live `PluginRegistry` registration and pre-activation staging so both apply
 * identical translation resolution rules (F2).
 */
export function loadPluginLocales(ns: string, locales: unknown): void {
  clearPluginLocales(ns);
  if (typeof locales !== 'object' || locales === null) {
    return;
  }
  const bundles = Object.entries(locales as Record<string, unknown>).filter(
    ([, resources]) => typeof resources === 'object' && resources !== null,
  );
  for (const [locale, resources] of bundles) {
    i18n.addResourceBundle(locale, ns, resources as object, true, true);
  }
  // A catalogue without the editor's own language — an author who wrote only
  // English — answered nothing in it: every tool was refused «без label» and
  // its window showed raw keys. It answers in the language it has instead.
  if (bundles.length > 0 && !bundles.some(([locale]) => locale === BASE_LOCALE)) {
    i18n.addResourceBundle(BASE_LOCALE, ns, bundles[0][1] as object, true, true);
  }
}

/** A point of the gesture, in document units. */
export interface PluginPoint {
  readonly x: number;
  readonly y: number;
}

/** A stroke of the frame, as the plugin may rewrite it. */
export interface PluginStroke {
  points: number[];
  [field: string]: unknown;
}

/**
 * The plugin's only way into the editor: data out, edits in. The editor's
 * runes state is deliberately not here — reactivity does not cross the plugin
 * boundary (plugins share a runtime with each other, not with the editor), so
 * the contract says it in words rather than leaving it to be discovered.
 */
export interface PluginHost {
  /**
   * The plugin's own words, by key, out of the catalogue it shipped in
   * `locales`. Another plugin's keys and the editor's are not its to read.
   */
  t(key: string, params?: Record<string, unknown>): string;
  /** A node inside a floating window of the editor; it lives until the tool is left. */
  window(opts: { title: string }): HTMLElement;
  /** The strokes of the current frame on the selected, visible layers. */
  strokes(): readonly PluginStroke[];
  /** One edit of the document. Undo is the editor's business, never the plugin's. */
  edit(fn: (strokes: PluginStroke[]) => void): void;
}

/**
 * The brush record the editor holds for the tool in hand. The two thinning
 * numbers are in it because they are the brush's own knobs, not a channel of
 * their own: a brush that uses neither simply says so (`smoothing`).
 */
export interface PluginBrush {
  /**
   * Logical pixels, as the sliders hold it, when `rules()` reads the record;
   * document units — the width the stroke is stored with — in `descriptor()`.
   */
  readonly width: number;
  readonly color: string;
  readonly fill: string;
  readonly smooth: number;
  readonly minDistance: number;
}

/**
 * What a drawing tool lays down, and how.
 *
 * `kind` is one of the primitives the format already has and the renderer
 * already draws — a plugin MUST NOT invent one. That is the whole reason a
 * plugin runs in the editor only: the player, the export and a published
 * cartoon get the raw document and draw it with the same renderer, with no
 * plugin code anywhere near them.
 *
 * Everything else here is the tool's own business and the editor holds none of
 * it: which canvas its numbers are on, how the pointer's points are collected,
 * how they are thinned when the gesture ends, and what the mega eraser does to
 * the result.
 */
export interface PluginPrimitive {
  readonly kind: LineToolDescriptor['kind'];
  /**
   * The brush's own rules, when it has them. A tool that declares none is
   * drawn by the rules of the brush its preset picked — that is what "the
   * everyday pencil follows the panel" means.
   *
   * `canvas`, `range`, `defaults` and `smoothing` of what comes back MUST NOT
   * depend on the argument: the editor reads them with a neutral brush to
   * work out which record to hand over, and a dependency would make that a
   * chicken and an egg.
   */
  rules?(brush: PluginBrush): StrokeRules | undefined;
  /** It lands on a grid: the canvas draws one, and the cursor is a cell. */
  readonly grid?: boolean;
  /**
   * What the mega eraser does to such a stroke: cut the polyline into the
   * pieces that survive, take the marks the capsule covered, or cut it around
   * its ring and close each piece again (a closed filled shape). Default `line`.
   */
  readonly cut?: 'line' | 'cells' | 'closed';
  /** The descriptor frozen into the session, built from the brush in hand. */
  descriptor(brush: PluginBrush): LineToolDescriptor;
}

/** A tool a plugin adds: how it is drawn, and what the gesture does. */
export interface PluginTool {
  readonly label: PluginText;
  readonly title: PluginText;
  /**
   * The shortcut it asks for: one printable Latin character. Dropped when
   * something already holds it, or when it is anything else (Tab, F5, a chord).
   */
  readonly key: string;
  /** SVG markup, drawn at the size of the editor's own icons. */
  readonly icon: string;
  /**
   * A tool that interrupts drawing instead of replacing it (the pipette, the
   * hand): leaving it hands the previous drawing tool back.
   */
  readonly help?: boolean;
  /** The CSS cursor over the canvas while this tool is in hand. */
  readonly cursor?: string;
  /**
   * A tool the arrangement never offers: it is in the register like any other,
   * but no panel and no shelf holds it, and something else takes it in hand —
   * the old brushes, picked as a type in the brush box, are the editor's own.
   */
  readonly offPanel?: boolean;
  /** What it lays down, for a tool that draws rather than reshapes. */
  readonly stroke?: PluginPrimitive;
  readonly press?: (host: PluginHost, point: PluginPoint) => void;
  readonly move?: (host: PluginHost, point: PluginPoint) => void;
  readonly release?: (host: PluginHost) => void;
  readonly activate?: (host: PluginHost) => void;
  readonly deactivate?: (host: PluginHost) => void;
}

/**
 * The UX profile of a preset: everything it changes about how the editor
 * behaves beyond the line the brush draws. Pure data, so a preset can bring
 * its own without the editor holding a table of them.
 */
export interface UxProfile {
  /** Two-swatch quick palette shown while the full picker is collapsed; null = always the full picker. */
  readonly quickPalette: readonly string[] | null;
  /** White is the eraser marker: choosing it (or the pencil while white) arms the eraser. */
  readonly whiteIsEraser: boolean;
  /** The pipette is only offered while the full palette is expanded. */
  readonly pipetteNeedsPalette: boolean;
  /**
   * The pipette is not a rail button: the reference keeps it in the palette's
   * foot alone (`E:205-208`). It stays reachable by P and by that button.
   */
  readonly pipetteOffRail: boolean;
  /** Which neighbors the onion skin shows (only read in the 'neighbors' mode). */
  readonly onionSides: 'both' | 'previous';
  /**
   * Onion model: fading neighbors, Tonio's last visited frames, or each side
   * as the user's onion window sets it (toonop, after Procreate Dreams).
   */
  readonly onionMode: 'neighbors' | 'history' | 'sides';
  /** A persistent grid of saved colors next to the picker (Tonio). */
  readonly colorGrid: boolean;
  /** Allowed player fps range. */
  readonly fpsRange: readonly [number, number];
  /** The pipette follows the pointer with a live color swatch (Tonio). */
  readonly livePipettePreview: boolean;
  /** Cursor draws a crosshair for very thin and very thick brushes (Tonio). */
  readonly crossCursor: boolean;
  /** Tools the preset's starting arrangement places, in toolbar order. */
  readonly tools: readonly string[];
  /** Opacity the active frame (with its live stroke) is composited at. */
  readonly activeFrameAlpha: number;
  /** Which neighbor becomes active after deleting a frame. */
  readonly afterRemove: 'next' | 'previous';
  /** Playback starts from the first frame instead of the active one. */
  readonly playFromStart: boolean;
  /**
   * What Space plays: the whole document, or (Tonio) the frame selection when
   * it spans more than one frame — with a one-frame document refusing to play.
   */
  readonly playbackRange: 'document' | 'selection';
  /** Where a new layer lands relative to the active one; Ctrl inverts it. */
  readonly newLayerPosition: 'above' | 'below';
  /** Frame rate a fresh document gets under this preset. */
  readonly defaultFps: number;
  /** Upper bound for the +/- brush nudge (logical px). */
  readonly brushSizeMax: number;
  /**
   * The +/- step: flat 1 (`false`), Multator's adaptive one (`true`: 2/10/20
   * at 20 and 100), or Photoshop's ladder (`'ladder'`: 1/5/10/25/50/100 at
   * 10/50/100/200/300, snapping an odd size onto the next rung).
   */
  readonly adaptiveBrushStep: boolean | 'ladder';
  /**
   * How the editor's canvas is rasterised. `device` takes the screen's
   * `devicePixelRatio`; `document` takes one bitmap pixel per document pixel,
   * the way toonio.ru draws into a fixed 1280×720 bitmap the browser then
   * scales. It is the preset's, not the brush's: a document has one bitmap.
   */
  readonly canvasDensity: 'device' | 'document';
  /** Alt+S downloads the project as a file instead of opening the export. */
  readonly projectFile: boolean;
  /**
   * What the transport draws: the reference's ⏮ ⏴ ▶ ⏵ ⏭ (`'full'`, and what
   * a profile that says nothing gets), ⏴ ▶ ⏵ without the ends — those are
   * a press on the strip, or Home and End — or ▶ alone (`'play'`): a frame is
   * picked on the strip.
   */
  readonly transport?: 'full' | 'steps' | 'play';
  /**
   * The left column is a sidebar: always open, at its own width — no seam to
   * drag and no tab to fold it by. A profile that says nothing keeps both.
   */
  readonly leftFixed?: boolean;
  /**
   * The frame rate on a bar is its value as a word — «12 к/с» — and the
   * slider comes up under it on a press. A profile that says nothing keeps
   * the reference's slider and box on the bar.
   */
  readonly fpsKey?: boolean;
}

/**
 * A preset: what the editor behaves like. Everything in it is data — the UX
 * profile whole, not the name of one kept in a table here.
 */
export interface PluginPreset {
  readonly label: PluginText;
  /** Default brush: the tool whose rules a tool without its own follows. */
  readonly brush: string;
  /** The brush type it opens with; the everyday one when it names none. */
  readonly brushType?: string;
  readonly ux: UxProfile;
  /** What it starts with, as a patch on the one arrangement. */
  readonly panels?: PluginPanels;
}

/** A patch on the editor's one arrangement (see `ui/panels.ts`). */
export interface PluginPanels {
  readonly base?: { left?: string[]; right?: string[]; top?: string[]; rows?: string[][]; float?: string[] };
  readonly hide?: readonly string[];
  readonly swap?: readonly (readonly [string, string])[];
}

/**
 * A type the brush in hand can be switched to: the everyday tool and the one
 * that stands in for it. "Обычная" is the editor's own and means "no twins".
 */
export interface PluginBrushType {
  readonly label: PluginText;
  /** One line on what it draws, for the list that offers it. */
  readonly hint?: PluginText;
  readonly twins: Readonly<Record<string, string>>;
}

/**
 * What the editor draws a cell onto: the renderer's own commands, the subset
 * of Canvas 2D it speaks. A plugin that wants another format translates
 * these rather than reading the geometry itself — a second reader of
 * `smooth` and `cubic` is a second renderer, and it would drift from the first.
 *
 * An eraser arrives as `globalCompositeOperation = 'destination-out'` and
 * cuts only what was drawn before it in the same cell.
 */
export interface PluginCanvas {
  /** Optional for command sinks: draw a group opaque, then composite it at alpha (0–1). */
  withOpacityGroup?(alpha: number, draw: () => void): void;
  /** Legacy command sinks without groups receive opacity per stroke. */
  globalAlpha?: number;
  globalCompositeOperation: string;
  lineWidth: number;
  strokeStyle: string;
  fillStyle: string;
  lineCap: string;
  lineJoin: string;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  fill(): void;
  stroke(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
}

/** The document as a format reads it: read-only, and drawn by the editor. */
export interface PluginScene {
  /** The canvas, in document units (`1 / FIXED_POINT_SCALE` of a logical pixel). */
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly frames: number;
  /** The frame in hand. */
  readonly frame: number;
  /** What an opaque picture is laid on. */
  readonly background: string;
  /** Visible layers, bottom-up; hidden ones are not here at all. */
  readonly layers: number;
  /** Draws one cell of a visible layer, in document units; out of range draws nothing. */
  draw(layer: number, frame: number, target: PluginCanvas): void;
}

/** The file a format hands back, and the name it is saved under. */
export interface PluginExport {
  readonly blob: Blob;
  readonly name: string;
}

/** A format of the export window. */
export interface PluginExporter {
  readonly label: PluginText;
  /** One line on what it writes. */
  readonly hint?: PluginText;
  /**
   * Builds the file. `signal` is aborted when the person presses «Отменить»:
   * a long format checks it (`signal.throwIfAborted()`, or hands it to its
   * own `fetch`/workers) and stops. Throwing on an aborted signal is a
   * cancel, not a fault — the plugin stays on. A format that ignores it
   * still works: its file is simply not saved once the export is called off.
   */
  run(scene: PluginScene, signal: AbortSignal): PluginExport | Promise<PluginExport>;
}

/** A declarative raster dab brush contributed by a JS plugin (`api: 1`). */
export interface PluginRasterBrush {
  readonly label: PluginText;
  readonly category?: PluginText;
  readonly preset: RasterBrushPresetBodyV1;
  /** Content-addressed lossless WebP tip assets keyed by 64-char lowercase SHA-256 hex. */
  readonly assets?: Readonly<Record<string, Uint8Array>>;
}

export interface Plugin {
  readonly id: string;
  readonly api: number;
  /**
   * What the list calls it. A plugin from the catalog is described by the
   * catalog record; these are read from the manifest only for a bundle put in
   * from disk, which has no record anywhere.
   */
  readonly name?: PluginText;
  readonly version?: string;
  readonly description?: PluginText;
  /**
   * The plugin's own catalogue: locale → resources, in i18next's shape. The
   * register hands it over under `pluginNamespace(id)` before it reads a
   * single record, so the keys in the manifest already answer.
   */
  readonly locales?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** SVG markup on the 24-unit grid, drawn beside the name in the list. */
  readonly icon?: string;
  /**
   * The tools it brings, keyed by the id each takes in the register. One
   * plugin may bring several; a manifest that brings no tool, no preset and
   * no brush type is not loaded.
   */
  readonly tools?: Readonly<Record<string, PluginTool>>;
  readonly presets?: Readonly<Record<string, PluginPreset>>;
  readonly brushTypes?: Readonly<Record<string, PluginBrushType>>;
  /** Formats it adds to the export window, keyed by id. */
  readonly exporters?: Readonly<Record<string, PluginExporter>>;
  /** Declarative raster dab brush presets validated through `RasterBrushPresetBodyV1`. */
  readonly rasterBrushes?: Readonly<Record<string, PluginRasterBrush>>;
}
