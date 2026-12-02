/**
 * The register of what the editor can draw with.
 *
 * Built-in tools go in the same way external ones do — a separate door "for
 * ours" would leave the contract untested by the only people who use it every
 * day. A manifest that does not pass is skipped with a reason and never throws:
 * one bad plugin must not stop the editor from drawing.
 */

import { LINE_PRIMITIVES } from '../render/dispatch';
import { untilAborted } from '../export/rasterize';
import { BRUSH_IMPORT_LIMITS } from '../raster-brushes/import/limits';
import { parseLosslessWebpHeader } from '../raster-brushes/import/webp-codec';
import {
  namespacedBrushId,
  referencedAssetHashes,
  validateRasterBrushPresetBodyV1,
  type RasterBrushPresetBodyV1,
} from '../raster-brushes/schema';
import {
  NORMAL_BRUSH_TYPE,
  PLUGIN_API,
  loadPluginLocales,
  pluginNamespace,
  pluginText,
  type Plugin,
  type PluginBrush,
  type PluginBrushType,
  type PluginExport,
  type PluginExporter,
  type PluginPreset,
  type PluginRasterBrush,
  type PluginTool,
  type StrokeRules,
} from './contract';
import { t } from '../i18n';

/**
 * Hands a plugin's own catalogue to i18next, under a namespace of its own.
 *
 * Before any record is read, so the keys in the manifest already answer. A
 * bundle is replaced rather than merged on a re-register: what the plugin
 * ships now is what it means now.
 */
function addLocales(id: string, locales: unknown): void {
  loadPluginLocales(pluginNamespace(id), locales);
}

/**
 * What a call into a plugin gives back when the plugin threw instead: the
 * gesture ends as if a plain pencil had drawn it. The plugin is off by then,
 * so this is the one call that degrades, not a second way of drawing.
 */
type AnyFn = (...args: never[]) => unknown;


export interface RegisteredTool extends Omit<PluginTool, 'label' | 'title'> {
  /** Resolved out of the manifest for the language in hand. */
  readonly label: string;
  readonly title: string;
  readonly id: string;
  /** The plugin that brought it — who may hide it is decided by this. */
  readonly plugin: string;
  readonly builtin: boolean;
}

export interface RegisteredPreset extends Omit<PluginPreset, 'label'> {
  readonly label: string;
  readonly id: string;
  readonly plugin: string;
}

export interface RegisteredExporter extends Omit<PluginExporter, 'label' | 'hint'> {
  readonly label: string;
  readonly hint?: string;
  readonly id: string;
  readonly plugin: string;
}

export interface RegisteredBrushType extends Omit<PluginBrushType, 'label' | 'hint'> {
  readonly label: string;
  readonly hint?: string;
  readonly id: string;
  readonly plugin: string;
}

export interface RegisteredRasterBrush {
  /** Namespaced ID (`plugin:<pluginId>/<originId>`). */
  readonly id: string;
  readonly originId: string;
  readonly plugin: string;
  readonly label: string;
  readonly category?: string;
  readonly preset: RasterBrushPresetBodyV1;
  readonly assets?: ReadonlyMap<string, Uint8Array>;
}

/** The brush a rule set is probed with: its canvas and ranges MUST NOT read it. */
const PROBE: PluginBrush = { width: 1, color: '#000000', fill: '#ffffff', smooth: 1, minDistance: 0 };

export interface PluginFailure {
  readonly id: string;
  readonly reason: string;
}

/** A manifest record, or undefined when the field is absent or not an object. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && Object.keys(value).length > 0
    ? value as Record<string, unknown>
    : undefined;
}

/** A key is the same key whatever case it was written in. */
function keyId(key: string): string {
  return key.trim().toLowerCase();
}

function readTool(value: unknown, ns: string): RegisteredText<PluginTool> | null {
  const tool = typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  const label = tool && pluginText(tool.label, ns);
  const title = tool && pluginText(tool.title, ns);
  if (!tool || !label || !title || typeof tool.icon !== 'string') {
    return null;
  }
  return { ...tool, label, title, key: typeof tool.key === 'string' ? tool.key : '' } as RegisteredText<PluginTool>;
}

/** The same shape with its text resolved: what the rest of the editor reads. */
type RegisteredText<T> = Omit<T, 'label' | 'title' | 'hint'> & {
  label: string;
  title: string;
  hint?: string;
};

export class PluginRegistry {
  private readonly byId = new Map<string, RegisteredTool>();
  private readonly presetById = new Map<string, RegisteredPreset>();
  private readonly typeById = new Map<string, RegisteredBrushType>();
  private readonly exporterById = new Map<string, RegisteredExporter>();
  private readonly rasterBrushById = new Map<string, RegisteredRasterBrush>();
  private readonly keys = new Set<string>();
  /** Plugins switched off by their own exception: id → why. */
  private readonly broken = new Map<string, string>();
  /**
   * What came in the editor's own delivery. Such a plugin goes through every
   * check the others do and breaks the same way, but the user cannot take it
   * off: it is not a choice they made, it is what the editor is.
   */
  private readonly delivered = new Set<string>();
  /** What did not load, for the settings list. */
  readonly failures: PluginFailure[] = [];
  /**
   * Told when a plugin breaks, so whoever holds its tool can drop it. The
   * register itself knows nothing of hands, windows or the pencil.
   */
  onBreak: ((id: string, reason: string) => void) | null = null;

  /** `reserved` — the keys the editor itself holds (Space, Ctrl+S and the rest). */
  constructor(reserved: Iterable<string> = []) {
    for (const key of reserved) {
      this.keys.add(keyId(key));
    }
  }

  /** The reason it did not load, or null when it did. */
  register(value: unknown, opts: { builtin?: boolean; bundled?: boolean } = {}): string | null {
    const manifest = typeof value === 'object' && value !== null ? value as Partial<Plugin> : null;
    if (!manifest || typeof manifest.id !== 'string' || !manifest.id) {
      return this.refuse(t('plugin.unnamed'), t('plugin.no_manifest'));
    }
    if (manifest.api !== PLUGIN_API) {
      return this.refuse(manifest.id, t('plugin.foreign_api', { api: manifest.api }));
    }
    const tools = record(manifest.tools);
    const presets = record(manifest.presets);
    const types = record(manifest.brushTypes);
    const exporters = record(manifest.exporters);
    const rasterBrushes = record(manifest.rasterBrushes);
    if (!tools && !presets && !types && !exporters && !rasterBrushes) {
      return this.refuse(manifest.id, t('plugin.brings_nothing'));
    }
    // One plugin per id: a second one under it — a file named after the
    // editor's own tools — piled its records into theirs. Whoever replaces a
    // plugin takes the old one out first (see `install.ts`).
    if (this.holds(manifest.id)) {
      return this.refuse(manifest.id, t('plugin.id_taken', { id: manifest.id }));
    }
    const plugin = manifest.id;
    // Its words first: every record below may be nothing but keys into them.
    addLocales(plugin, manifest.locales);
    // A record that does not pass costs itself, not the manifest: a plugin of
    // seven tools must not lose six because one asked for a taken id. A
    // manifest of which nothing at all passed is a refused install, though,
    // so the first reason comes back to whoever was installing it.
    // The editor's own tools cannot be taken off any more than the delivery.
    if (opts.bundled || opts.builtin) {
      this.delivered.add(manifest.id);
    }
    const was = this.failures.length;
    let accepted = 0;
    for (const [id, value] of Object.entries(tools ?? {})) {
      accepted += this.addTool(plugin, id, value, opts.builtin ?? false) ? 1 : 0;
    }
    for (const [id, value] of Object.entries(presets ?? {})) {
      accepted += this.addPreset(plugin, id, value) ? 1 : 0;
    }
    for (const [id, value] of Object.entries(types ?? {})) {
      accepted += this.addBrushType(plugin, id, value) ? 1 : 0;
    }
    for (const [id, value] of Object.entries(exporters ?? {})) {
      accepted += this.addExporter(plugin, id, value) ? 1 : 0;
    }
    for (const [id, value] of Object.entries(rasterBrushes ?? {})) {
      accepted += this.addRasterBrush(plugin, id, value) ? 1 : 0;
    }
    return accepted === 0 ? this.failures[was]?.reason ?? t('plugin.nothing_worked') : null;
  }

  private addTool(plugin: string, id: string, value: unknown, builtin: boolean): boolean {
    if (this.byId.has(id)) {
      this.fail(plugin, t('plugin.id_taken', { id }));
      return false;
    }
    const ns = pluginNamespace(plugin);
    const tool = readTool(value, ns);
    if (!tool) {
      this.fail(plugin, t('plugin.tool_incomplete', { id }));
      return false;
    }
    if (tool.stroke) {
      if (!(LINE_PRIMITIVES as readonly string[]).includes(tool.stroke.kind)) {
        this.fail(plugin, t('plugin.unknown_primitive', { kind: tool.stroke.kind }));
        return false;
      }
      if (typeof tool.stroke.descriptor !== 'function') {
        this.fail(plugin, t('plugin.tool_no_descriptor', { id }));
        return false;
      }
    }
    // A taken key costs the key, not the tool: the drawing still works, and the
    // one that already had it keeps doing what it did.
    let key = tool.key;
    // A plugin's key is one printable Latin character: the table reads every
    // layout as Latin (latinKey), a chord never reaches it, and a named key —
    // Tab, F5, PageDown — is the page's. Given Tab, the canvas kept the focus.
    if (key && !builtin && !/^[\x21-\x7e]$/.test(key.trim())) {
      this.fail(plugin, t('plugin.key_refused', { key }));
      key = '';
    }
    if (key && this.keys.has(keyId(key))) {
      this.fail(plugin, t('plugin.key_taken', { key }));
      key = '';
    }
    if (key) {
      this.keys.add(keyId(key));
    }
    // A built-in tool is not wrapped: its exception is a bug of the editor,
    // and switching the pencil off would hide it rather than survive it.
    const guarded = builtin ? tool : this.guard(plugin, tool);
    this.byId.set(id, { ...guarded, key, id, plugin, builtin });
    return true;
  }

  private addPreset(plugin: string, id: string, value: unknown): boolean {
    const preset = value as PluginPreset | null;
    const label = preset && pluginText(preset.label, pluginNamespace(plugin));
    if (!preset || !label || typeof preset.brush !== 'string' || !preset.ux) {
      this.fail(plugin, t('plugin.preset_incomplete', { id }));
      return false;
    }
    if (this.presetById.has(id)) {
      this.fail(plugin, t('plugin.preset_taken', { id }));
      return false;
    }
    this.presetById.set(id, { ...preset, label, id, plugin });
    return true;
  }

  private addBrushType(plugin: string, id: string, value: unknown): boolean {
    const type = value as PluginBrushType | null;
    const ns = pluginNamespace(plugin);
    const label = type && pluginText(type.label, ns);
    if (!type || !label || typeof type.twins !== 'object' || !type.twins) {
      this.fail(plugin, t('plugin.brush_type_incomplete', { id }));
      return false;
    }
    // «Обычная» is the editor's own and is not in the register: a plugin's
    // `normal` stood beside it in the list under the same key, and the list
    // threw.
    if (this.typeById.has(id) || id === NORMAL_BRUSH_TYPE) {
      this.fail(plugin, t('plugin.brush_type_taken', { id }));
      return false;
    }
    this.typeById.set(id, { ...type, label, hint: pluginText(type.hint, ns) ?? undefined, id, plugin });
    return true;
  }

  private addExporter(plugin: string, id: string, value: unknown): boolean {
    const format = value as PluginExporter | null;
    const ns = pluginNamespace(plugin);
    const label = format && pluginText(format.label, ns);
    if (!format || !label || typeof format.run !== 'function') {
      this.fail(plugin, t('plugin.exporter_incomplete', { id }));
      return false;
    }
    if (this.exporterById.has(id)) {
      this.fail(plugin, t('plugin.exporter_taken', { id }));
      return false;
    }
    // A format has no fallback to degrade to: its exception switches the
    // plugin off and still reaches the export window, which says it failed —
    // unless the window called it off, and stopping is what was asked.
    const run: PluginExporter['run'] = async (scene, signal) => {
      try {
        // A format that neither hears the signal nor answers held the sheet
        // on «Отменить» for good, every key off, even after it was closed and
        // opened again: the cancel is the race's, not the format's.
        const file: Partial<PluginExport> | null = await untilAborted(format.run(scene, signal), signal);
        // What comes back is handed to the browser as a download: a thing
        // that is not a file is the format's fault, not the editor's.
        if (!(file?.blob instanceof Blob)) {
          throw new Error(`format ${id} returned no Blob`);
        }
        return { blob: file.blob, name: typeof file.name === 'string' && file.name.trim() ? file.name : 'toonop' };
      } catch (error) {
        if (!signal?.aborted) {
          this.breakDown(plugin, error);
        }
        throw error;
      }
    };
    this.exporterById.set(id, { ...format, run, label, hint: pluginText(format.hint, ns) ?? undefined, id, plugin });
    return true;
  }

  private addRasterBrush(plugin: string, originId: string, value: unknown): boolean {
    const brush = typeof value === 'object' && value !== null ? (value as Partial<PluginRasterBrush>) : null;
    const ns = pluginNamespace(plugin);
    const label = brush && pluginText(brush.label, ns);
    const reject = (reason: string): false => {
      this.fail(plugin, reason);
      console.warn(`plugin ${plugin}: ${reason}`);
      return false;
    };
    if (!brush || !label || !brush.preset) {
      return reject(t('plugin.raster_brush_incomplete', { id: originId }));
    }
    const checked = validateRasterBrushPresetBodyV1(brush.preset);
    if (!checked.ok) {
      const details = checked.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
      return reject(t('plugin.raster_brush_invalid', { id: originId, reason: details }));
    }
    const neededHashes = referencedAssetHashes(checked.value);
    const validatedAssets = new Map<string, Uint8Array>();
    if (neededHashes.length > 0) {
      const rawAssets = typeof brush.assets === 'object' && brush.assets !== null
        ? (brush.assets as Record<string, unknown>)
        : null;
      for (const hash of neededHashes) {
        const bytes = rawAssets?.[hash];
        if (
          !(bytes instanceof Uint8Array)
          || bytes.byteLength === 0
          || bytes.byteLength > BRUSH_IMPORT_LIMITS.maxUncompressedBytes
        ) {
          return reject(t('plugin.raster_brush_invalid', { id: originId, reason: `missing or invalid Uint8Array asset ${hash}` }));
        }
        try {
          const header = parseLosslessWebpHeader(bytes);
          if (
            checked.value.tip.kind === 'pipe'
            && (header.width < checked.value.tip.frameCount || header.width % checked.value.tip.frameCount !== 0)
          ) {
            return reject(
              t('plugin.raster_brush_invalid', {
                id: originId,
                reason: `pipe tip width ${header.width} is not divisible by frameCount ${checked.value.tip.frameCount}`,
              }),
            );
          }
        } catch (err) {
          return reject(
            t('plugin.raster_brush_invalid', {
              id: originId,
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        validatedAssets.set(hash, copy);
      }
    }
    const id = namespacedBrushId('plugin', plugin, originId);
    if (this.rasterBrushById.has(id)) {
      return reject(t('plugin.id_taken', { id }));
    }
    const preset: RasterBrushPresetBodyV1 = { ...checked.value, id };
    const category = pluginText(brush.category, ns) ?? undefined;
    this.rasterBrushById.set(id, {
      id,
      originId,
      plugin,
      label,
      ...(category ? { category } : {}),
      preset,
      ...(validatedAssets.size > 0 ? { assets: validatedAssets } : {}),
    });
    return true;
  }

  /** Wraps every door into the plugin, so one exception costs the plugin only. */
  private guard(id: string, tool: RegisteredText<PluginTool>): RegisteredText<PluginTool> {
    const wrap = <F extends AnyFn>(fn: F, fallback: F): F =>
      ((...args: never[]) => {
        try {
          return fn(...args);
        } catch (error) {
          this.breakDown(id, error);
          return fallback(...args);
        }
      }) as F;
    const nothing = () => {};
    /** Every function of a rule set, guarded the same way the manifest is. */
    const guardRules = (
      rules: StrokeRules | undefined,
      guardFn: <F extends AnyFn>(fn: F, fallback: F) => F,
    ): StrokeRules | undefined => {
      if (!rules) return undefined;
      const keep = (line: readonly number[]) => [...line];
      // A rule returns what it adds, so a fallback for a broken one adds the
      // batch as it came — and a broken release adds nothing.
      const nothingAdded = () => [];
      return {
        ...rules,
        capture: guardFn(rules.capture, (_line, batch) => [...batch]),
        ...(rules.release ? { release: guardFn(rules.release, nothingAdded) } : {}),
        ...(rules.preview ? { preview: guardFn(rules.preview, keep) } : {}),
        ...(rules.prepare ? { prepare: guardFn(rules.prepare, keep) } : {}),
        ...(rules.path ? { path: guardFn(rules.path, keep) } : {}),
        ...(rules.commit
          ? {
              commit: guardFn(rules.commit, (points, descriptor) => ({
                points: [...points],
                tool: descriptor,
              })),
            }
          : {}),
      };
    };
    const stroke = tool.stroke;
    return {
      ...tool,
      ...(stroke
        ? {
            stroke: {
              ...stroke,
              // A pencil of the brush in hand: whatever the tool meant to lay
              // down, this much the format knows and the renderer draws.
              // No object back is a break as well: the session read `.width`
              // off `undefined` in the canvas's pointerdown and the brush box.
              // So is one without a width: every line descriptor has one, and
              // the sample was drawn NaN thick.
              descriptor: wrap((brush) => {
                const made = stroke.descriptor(brush);
                if (typeof made !== 'object' || made === null || !Number.isFinite(made.width)) {
                  throw new TypeError(t('plugin.tool_no_descriptor', { id: tool.label }));
                }
                return made;
              }, (brush) => ({
                kind: 'pencil',
                geometry: 'smooth',
                width: brush.width,
                color: brush.color,
              })),
              // Rules that throw cost the plugin its own rules, not the
              // gesture: the brush the preset picked takes over instead.
              ...(stroke.rules
                ? {
                    rules: wrap(
                      (brush: PluginBrush) => guardRules(stroke.rules!(brush), wrap),
                      () => undefined,
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(tool.press ? { press: wrap(tool.press, nothing) } : {}),
      ...(tool.move ? { move: wrap(tool.move, nothing) } : {}),
      ...(tool.release ? { release: wrap(tool.release, nothing) } : {}),
      ...(tool.activate ? { activate: wrap(tool.activate, nothing) } : {}),
      ...(tool.deactivate ? { deactivate: wrap(tool.deactivate, nothing) } : {}),
    };
  }

  /**
   * A plugin threw: it is off for the rest of the session, with the whole
   * error in the console — the list only points there. Installed it stays, and
   * the next start gives it another chance: the failure may have been a one-off.
   */
  private breakDown(id: string, error: unknown): void {
    if (this.broken.has(id)) {
      return;
    }
    const reason = error instanceof Error ? error.message : String(error);
    this.broken.set(id, reason);
    console.error(t('plugin.broken', { id }), error);
    this.onBreak?.(id, reason);
  }

  /** Why a plugin is off, or undefined when it is not. */
  brokenReason(id: string): string | undefined {
    return this.broken.get(id);
  }

  /** Switches a broken plugin back on — the button beside it in the list. */
  enable(id: string): void {
    this.broken.delete(id);
  }

  private refuse(id: string, reason: string): string {
    this.fail(id, reason);
    return reason;
  }

  /** Writes down something that did not load, for the settings list and the log. */
  fail(id: string, reason: string): void {
    this.failures.push({ id, reason });
  }

  /** Whether anything of this plugin is in the register, working or switched off. */
  holds(plugin: string): boolean {
    return [this.byId, this.presetById, this.typeById, this.exporterById, this.rasterBrushById].some((map) =>
      [...map.values()].some((entry) => entry.plugin === plugin),
    );
  }

  /**
   * Why an installed plugin is not in the register — refused at the start, a
   * bundle for another editor — or undefined when it is in. The list showed
   * such a plugin as working, its tools simply nowhere.
   */
  loadFailure(plugin: string): string | undefined {
    return this.holds(plugin) ? undefined : [...this.failures].reverse().find((failure) => failure.id === plugin)?.reason;
  }

  /** Whether a plugin came in the editor's delivery, and so cannot be taken off. */
  isBundled(id: string): boolean {
    return this.delivered.has(id);
  }

  /**
   * Takes a plugin out with everything it brought, freeing its keys. What
   * came in the delivery stays: it changes with the editor, not past it.
   */
  remove(plugin: string): void {
    if (this.delivered.has(plugin)) {
      return;
    }
    this.broken.delete(plugin);
    for (const [id, tool] of [...this.byId]) {
      if (tool.plugin !== plugin) continue;
      if (tool.key) {
        this.keys.delete(keyId(tool.key));
      }
      this.byId.delete(id);
    }
    for (const [id, preset] of [...this.presetById]) {
      if (preset.plugin === plugin) this.presetById.delete(id);
    }
    for (const [id, type] of [...this.typeById]) {
      if (type.plugin === plugin) this.typeById.delete(id);
    }
    for (const [id, format] of [...this.exporterById]) {
      if (format.plugin === plugin) this.exporterById.delete(id);
    }
    for (const [id, brush] of [...this.rasterBrushById]) {
      if (brush.plugin === plugin) this.rasterBrushById.delete(id);
    }
  }

  tool(id: string): RegisteredTool | undefined {
    const tool = this.byId.get(id);
    return tool && this.broken.has(tool.plugin) ? undefined : tool;
  }

  /** The tool a pressed key selects, if any holds it. */
  toolByKey(key: string): RegisteredTool | undefined {
    const wanted = keyId(key);
    return wanted ? this.tools().find((tool) => keyId(tool.key) === wanted) : undefined;
  }

  /** Every tool that works, in the order it was registered. */
  tools(): readonly RegisteredTool[] {
    return [...this.byId.values()].filter((tool) => !this.broken.has(tool.plugin));
  }

  preset(id: string): RegisteredPreset | undefined {
    const preset = this.presetById.get(id);
    return preset && this.broken.has(preset.plugin) ? undefined : preset;
  }

  presets(): readonly RegisteredPreset[] {
    return [...this.presetById.values()].filter((preset) => !this.broken.has(preset.plugin));
  }

  brushType(id: string): RegisteredBrushType | undefined {
    const type = this.typeById.get(id);
    return type && this.broken.has(type.plugin) ? undefined : type;
  }

  brushTypes(): readonly RegisteredBrushType[] {
    return [...this.typeById.values()].filter((type) => !this.broken.has(type.plugin));
  }

  /** Every export format whose plugin works, in the order it was registered. */
  exporters(): readonly RegisteredExporter[] {
    return [...this.exporterById.values()].filter((format) => !this.broken.has(format.plugin));
  }

  rasterBrush(id: string): RegisteredRasterBrush | undefined {
    const brush = this.rasterBrushById.get(id);
    return brush && this.broken.has(brush.plugin) ? undefined : brush;
  }

  /** Every declarative raster dab brush whose plugin works, in registration order. */
  rasterBrushes(): readonly RegisteredRasterBrush[] {
    return [...this.rasterBrushById.values()].filter((brush) => !this.broken.has(brush.plugin));
  }

  /** Looks up an embedded tip asset provided by a live, non-broken plugin. */
  rasterBrushAsset(hash: string): Uint8Array | undefined {
    for (const brush of this.rasterBrushById.values()) {
      if (this.broken.has(brush.plugin)) continue;
      const bytes = brush.assets?.get(hash);
      if (bytes) return bytes;
    }
    return undefined;
  }

  /** The rules of a brush, read with a neutral record (see `PROBE`). */
  probeRules(id: string): StrokeRules | undefined {
    return this.tool(id)?.stroke?.rules?.(PROBE);
  }
}
