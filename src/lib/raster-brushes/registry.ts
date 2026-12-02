import type { RegisteredRasterBrush, RegisteredTool } from '../plugins/registry';
import {
  canonicalizePresetJson,
  validateRasterBrushPresetBodyV1,
  type RasterBrushPresetBodyV1,
  type RasterBrushSource,
  type ValidationResult,
} from './schema';

export type RasterBrushHostOp = 'geometry' | 'dab';

export interface GeometryRasterBrushEntry {
  readonly id: string;
  readonly hostOp: 'geometry';
  readonly toolId: string;
  readonly label: string;
  readonly source: 'builtin' | 'plugin';
  readonly builtin: boolean;
  readonly erase: boolean;
  readonly pluginId?: string;
}

export interface DabRasterBrushEntry {
  readonly id: string;
  readonly hostOp: 'dab';
  readonly label: string;
  readonly source: RasterBrushSource;
  readonly builtin: boolean;
  readonly erase: boolean;
  readonly revision: string;
  readonly recordToken?: string;
  readonly packId?: string;
  readonly originId?: string;
  readonly tags?: readonly string[];
  readonly preset: RasterBrushPresetBodyV1;
  readonly pluginId?: string;
}

export type RasterBrushEntry = GeometryRasterBrushEntry | DabRasterBrushEntry;

export interface RegisterDabMeta {
  readonly source: RasterBrushSource;
  readonly label?: string;
  readonly revision?: string;
  readonly recordToken?: string;
  readonly packId?: string;
  readonly originId?: string;
  readonly tags?: readonly string[];
  readonly pluginId?: string;
  readonly builtin?: boolean;
}

export interface RegisterGeometrySpec {
  readonly id: string;
  readonly toolId: string;
  readonly label: string;
  readonly source: 'builtin' | 'plugin';
  readonly erase?: boolean;
  readonly pluginId?: string;
  readonly builtin?: boolean;
}

export interface RasterBrushFilter {
  readonly hostOp?: RasterBrushHostOp;
  readonly erase?: boolean;
  readonly source?: RasterBrushSource;
}

export function geometryBrushId(toolId: string): string {
  return `geometry:${toolId}`;
}

/**
 * Unified register for all raster-layer brushes, built-in and external alike.
 *
 * Every brush registers through the same contract (`registerGeometry` /
 * `registerDab`). Existing vector/contour brushes (`pencil`, `eraser`, `pixel`,
 * `multator-*`, `oldschool`, `feather`, and third-party `PluginPrimitive`
 * tools) keep `hostOp: 'geometry'`; declarative raster presets run on
 * `hostOp: 'dab'` after strict `RasterBrushPresetBodyV1` validation.
 */
export class RasterBrushRegistry {
  readonly #entries = new Map<string, RasterBrushEntry>();
  readonly #listeners = new Set<() => void>();
  #version = 0;
  #defaultId: string;

  constructor(defaultId = 'geometry:pencil') {
    this.#defaultId = defaultId;
  }

  get version(): number {
    return this.#version;
  }

  get defaultId(): string {
    return this.#defaultId;
  }

  setDefaultId(id: string): void {
    this.#defaultId = id;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(): void {
    this.#version += 1;
    for (const listener of this.#listeners) {
      listener();
    }
  }

  registerGeometry(spec: RegisterGeometrySpec): boolean {
    if (!spec.id || !spec.toolId || !spec.label) return false;
    const entry: GeometryRasterBrushEntry = {
      id: spec.id,
      hostOp: 'geometry',
      toolId: spec.toolId,
      label: spec.label,
      source: spec.source,
      builtin: spec.builtin ?? spec.source === 'builtin',
      erase: spec.erase ?? false,
      ...(spec.pluginId ? { pluginId: spec.pluginId } : {}),
    };
    this.#entries.set(entry.id, entry);
    this.#notify();
    return true;
  }

  registerDab(rawPreset: unknown, meta: RegisterDabMeta): ValidationResult<DabRasterBrushEntry> {
    const validated = validateRasterBrushPresetBodyV1(rawPreset);
    if (!validated.ok) {
      return validated;
    }
    const preset = validated.value;
    const entry: DabRasterBrushEntry = {
      id: preset.id,
      hostOp: 'dab',
      label: meta.label ?? preset.name,
      source: meta.source,
      builtin: meta.builtin ?? meta.source === 'builtin',
      erase: preset.paint.op === 'erase',
      revision: meta.revision ?? '',
      ...(meta.recordToken ? { recordToken: meta.recordToken } : {}),
      ...(meta.packId ? { packId: meta.packId } : {}),
      ...(meta.originId ? { originId: meta.originId } : {}),
      ...(meta.tags ? { tags: [...meta.tags] } : {}),
      ...(meta.pluginId ? { pluginId: meta.pluginId } : {}),
      preset,
    };
    this.#entries.set(entry.id, entry);
    this.#notify();
    return { ok: true, value: entry };
  }

  /**
   * Synchronizes all stroke-bearing `PluginPrimitive` tools from the plugin
   * registry as `hostOp: 'geometry'` entries, removing entries whose tools
   * were uninstalled or disabled.
   */
  syncPluginPrimitives(tools: readonly RegisteredTool[]): void {
    const liveIds = new Set<string>();
    let changed = false;

    for (const tool of tools) {
      if (!tool.stroke) continue;
      if (tool.id === 'toonop-brush') continue;
      const id = geometryBrushId(tool.id);
      liveIds.add(id);
      const erase = tool.stroke.kind === 'eraser';
      const source: 'builtin' | 'plugin' = tool.builtin || tool.plugin === 'core' ? 'builtin' : 'plugin';
      const next: GeometryRasterBrushEntry = {
        id,
        hostOp: 'geometry',
        toolId: tool.id,
        label: tool.label,
        source,
        builtin: source === 'builtin',
        erase,
        pluginId: tool.plugin,
      };
      const prev = this.#entries.get(id);
      if (
        !prev
        || prev.hostOp !== 'geometry'
        || prev.label !== next.label
        || prev.erase !== next.erase
        || prev.pluginId !== next.pluginId
      ) {
        this.#entries.set(id, next);
        changed = true;
      }
    }

    for (const [id, entry] of [...this.#entries]) {
      if (entry.hostOp === 'geometry' && !liveIds.has(id)) {
        this.#entries.delete(id);
        changed = true;
      }
    }

    if (changed) {
      this.#notify();
    }
  }

  /**
   * Synchronizes declarative `Plugin.rasterBrushes` from the plugin registry as
   * `source: 'plugin'` `hostOp: 'dab'` entries, removing entries whose plugin
   * was uninstalled or disabled without touching `builtin`, `catalog`, or `user` presets.
   */
  syncPluginRasterBrushes(brushes: readonly RegisteredRasterBrush[]): void {
    const liveIds = new Set<string>();
    let changed = false;

    for (const brush of brushes) {
      const checked = validateRasterBrushPresetBodyV1(brush.preset);
      if (!checked.ok) continue;
      const id = checked.value.id;
      const existing = this.#entries.get(id);
      if (existing && (existing.builtin || existing.source !== 'plugin')) {
        continue;
      }
      liveIds.add(id);
      const canonical = canonicalizePresetJson(checked.value);
      let h = 2166136261;
      for (let i = 0; i < canonical.length; i++) {
        h ^= canonical.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      const revision = `plugin:${(h >>> 0).toString(16).padStart(8, '0')}`;
      const tags = brush.category ? [brush.category] : undefined;
      const next: DabRasterBrushEntry = {
        id,
        hostOp: 'dab',
        label: brush.label,
        source: 'plugin',
        builtin: false,
        erase: checked.value.paint.op === 'erase',
        revision,
        originId: brush.originId,
        pluginId: brush.plugin,
        ...(tags ? { tags } : {}),
        preset: checked.value,
      };
      if (
        !existing
        || existing.hostOp !== 'dab'
        || existing.revision !== next.revision
        || existing.label !== next.label
        || existing.pluginId !== next.pluginId
      ) {
        this.#entries.set(id, next);
        changed = true;
      }
    }

    for (const [id, entry] of [...this.#entries]) {
      if (entry.hostOp === 'dab' && entry.source === 'plugin' && !liveIds.has(id)) {
        this.#entries.delete(id);
        changed = true;
      }
    }

    if (changed) {
      this.#notify();
    }
  }

  unregister(id: string, opts: { force?: boolean } = {}): boolean {
    const existing = this.#entries.get(id);
    if (!existing) return false;
    if (existing.builtin && !opts.force) return false;
    this.#entries.delete(id);
    this.#notify();
    return true;
  }

  removeByPack(packId: string): string[] {
    const removed: string[] = [];
    for (const [id, entry] of [...this.#entries]) {
      if (
        entry.hostOp === 'dab'
        && entry.packId === packId
        && !entry.builtin
        && (entry.source === 'catalog' || entry.source === 'pack')
      ) {
        this.#entries.delete(id);
        removed.push(id);
      }
    }
    if (removed.length > 0) this.#notify();
    return removed;
  }

  removeByPlugin(pluginId: string): string[] {
    const removed: string[] = [];
    for (const [id, entry] of [...this.#entries]) {
      if (entry.pluginId === pluginId && !entry.builtin && entry.source === 'plugin') {
        this.#entries.delete(id);
        removed.push(id);
      }
    }
    if (removed.length > 0) this.#notify();
    return removed;
  }

  get(id: string): RasterBrushEntry | undefined {
    return this.#entries.get(id);
  }

  /**
   * Resolves a brush by id, falling back to `fallbackId` (or `defaultId`, or
   * the first registered entry) when the requested brush was removed or never
   * existed.
   */
  resolve(id: string | null | undefined, fallbackId = this.#defaultId): RasterBrushEntry | undefined {
    if (id) {
      const found = this.#entries.get(id);
      if (found) return found;
    }
    const fallback = this.#entries.get(fallbackId) ?? this.#entries.get(this.#defaultId);
    if (fallback) return fallback;
    return this.#entries.values().next().value;
  }

  list(filter: RasterBrushFilter = {}): readonly RasterBrushEntry[] {
    const out: RasterBrushEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (filter.hostOp !== undefined && entry.hostOp !== filter.hostOp) continue;
      if (filter.erase !== undefined && entry.erase !== filter.erase) continue;
      if (filter.source !== undefined && entry.source !== filter.source) continue;
      out.push(entry);
    }
    return out;
  }
}
