import { t } from '../i18n';
import type { IconName } from './Icon.svelte';
import { BASIC_RASTER_BRUSH_IDS } from '../raster-brushes/builtins';
import type { DabRasterBrushEntry, GeometryRasterBrushEntry, RasterBrushEntry } from '../raster-brushes/registry';
import type { RasterBrushSource } from '../raster-brushes/schema';
import { isDabEntryCompatibleWithTool } from '../raster-brushes/selection';

export type RasterBrushCategoryId =
  | 'recent'
  | 'all'
  | 'basic'
  | 'classic'
  | 'custom'
  | 'plugin'
  | `pack:${string}`;

export interface RasterBrushForm {
  readonly id: string;
  readonly label: string;
  readonly hostOp: 'dab' | 'geometry';
  readonly source: RasterBrushSource;
  readonly builtin: boolean;
  readonly category: 'basic' | 'classic' | 'custom' | 'plugin' | `pack:${string}`;
  readonly packId?: string;
  readonly tags: readonly string[];
  readonly previewToolId: string;
  readonly entry: RasterBrushEntry;
}

export interface RasterBrushCategory {
  readonly id: RasterBrushCategoryId;
  readonly label: string;
  readonly icon: IconName;
  readonly count: number;
}

export const RECENT_BRUSHES_STORAGE_KEY = 'toon-editor:recent-raster-brushes';
export const SELECTED_BRUSH_CATEGORY_STORAGE_KEY = 'toon-editor:selected-raster-brush-category';
const MAX_RECENT_BRUSHES = 8;
const STATIC_CATEGORY_IDS: ReadonlySet<string> = new Set(['recent', 'all', 'basic', 'classic', 'custom', 'plugin']);

export function isRasterBrushCategoryId(value: unknown): value is RasterBrushCategoryId {
  if (typeof value !== 'string') return false;
  if (STATIC_CATEGORY_IDS.has(value)) return true;
  return value.startsWith('pack:') && value.slice(5).trim().length > 0;
}

export function loadSelectedBrushCategory(storage: StorageReader | null = defaultStorage()): RasterBrushCategoryId {
  if (!storage) return 'all';
  try {
    const raw = storage.getItem(SELECTED_BRUSH_CATEGORY_STORAGE_KEY);
    return isRasterBrushCategoryId(raw) ? raw : 'all';
  } catch {
    return 'all';
  }
}

export function saveSelectedBrushCategory(
  category: RasterBrushCategoryId,
  storage: StorageWriter | null = defaultStorage(),
): void {
  if (!storage || !isRasterBrushCategoryId(category)) return;
  try {
    storage.setItem(SELECTED_BRUSH_CATEGORY_STORAGE_KEY, category);
  } catch {
    // ignore blocked/full storage
  }
}

const EXCLUDED_GEOMETRY_TOOLS = new Set(['feather', 'pixel']);
const HIDDEN_DUPLICATE_DAB_IDS = new Set(['dab-soft-eraser']);
const BASIC_BRUSH_LABELS = new Map<string, string>([
  ['dab-soft-round', 'brush.basic_soft_round'],
  ['dab-hard-round', 'brush.basic_hard_round'],
  ['dab-wash-marker', 'brush.basic_wash_marker'],
  ['dab-soft-eraser', 'brush.basic_soft_eraser'],
  [BASIC_RASTER_BRUSH_IDS.airbrush, 'brush.basic_airbrush'],
  [BASIC_RASTER_BRUSH_IDS.graphite, 'brush.basic_graphite'],
  [BASIC_RASTER_BRUSH_IDS.inkPen, 'brush.basic_ink_pen'],
  [BASIC_RASTER_BRUSH_IDS.chalk, 'brush.basic_chalk'],
  [BASIC_RASTER_BRUSH_IDS.blur, 'brush.basic_blur'],
]);

export function getRasterBrushLabel(entry: RasterBrushEntry): string {
  const labelKey = entry.hostOp === 'dab' && entry.builtin ? BASIC_BRUSH_LABELS.get(entry.id) : undefined;
  return labelKey ? t(labelKey) : entry.label;
}

const CLASSIC_PAINT_TOOLS: Record<string, { labelKey: string; previewToolId: string }> = {
  pencil: { labelKey: 'brush_type.normal.label', previewToolId: 'pencil' },
  'multator-pencil': { labelKey: 'brush_type.multator.label', previewToolId: 'multator-pencil' },
  oldschool: { labelKey: 'brush_type.oldschool.label', previewToolId: 'oldschool' },
};

const CLASSIC_ERASE_TOOLS: Record<string, { labelKey: string; previewToolId: string }> = {
  eraser: { labelKey: 'brush_type.normal.label', previewToolId: 'pencil' },
  'multator-eraser': { labelKey: 'brush_type.multator.label', previewToolId: 'multator-pencil' },
  'oldschool-eraser': { labelKey: 'brush_type.oldschool.label', previewToolId: 'oldschool' },
};

function classifyDabForm(entry: DabRasterBrushEntry): RasterBrushForm['category'] {
  if (entry.builtin || entry.source === 'builtin') return 'basic';
  if ((entry.source === 'catalog' || entry.source === 'pack') && entry.packId) {
    return `pack:${entry.packId}`;
  }
  if (entry.source === 'plugin') return 'plugin';
  return 'custom';
}

function classifyGeometryForm(entry: GeometryRasterBrushEntry): RasterBrushForm['category'] {
  return entry.source === 'plugin' ? 'plugin' : 'classic';
}

/**
 * Builds the deduplicated list of brush forms for the active drawing tool
 * (`pencil`, `eraser`, or `blur`). Each classic `(Кисть, Ластик)` twin pair collapses
 * into one shape mapped to the active tool, and built-in dab shapes work for
 * both painting and erasing without duplicate entries.
 */
export function buildRasterBrushForms(
  entries: readonly RasterBrushEntry[],
  tool: string,
): readonly RasterBrushForm[] {
  const isEraser = tool === 'eraser';
  const activeClassic = isEraser ? CLASSIC_ERASE_TOOLS : CLASSIC_PAINT_TOOLS;
  const oppositeClassic = isEraser ? CLASSIC_PAINT_TOOLS : CLASSIC_ERASE_TOOLS;
  const forms: RasterBrushForm[] = [];

  for (const entry of entries) {
    if (entry.hostOp === 'dab') {
      if (HIDDEN_DUPLICATE_DAB_IDS.has(entry.id)) continue;
      if (!isDabEntryCompatibleWithTool(entry, tool)) continue;
      forms.push({
        id: entry.id,
        label: getRasterBrushLabel(entry),
        hostOp: 'dab',
        source: entry.source,
        builtin: entry.builtin,
        category: classifyDabForm(entry),
        ...(entry.packId ? { packId: entry.packId } : {}),
        tags: entry.tags ?? [],
        previewToolId: entry.id,
        entry,
      });
      continue;
    }

    if (tool === 'blur' || EXCLUDED_GEOMETRY_TOOLS.has(entry.toolId)) continue;
    if (Object.hasOwn(oppositeClassic, entry.toolId)) continue;

    const classicMeta = Object.hasOwn(activeClassic, entry.toolId)
      ? activeClassic[entry.toolId]
      : undefined;

    if (!classicMeta && entry.erase !== isEraser) continue;

    forms.push({
      id: entry.id,
      label: classicMeta ? t(classicMeta.labelKey) : entry.label,
      hostOp: 'geometry',
      source: entry.source,
      builtin: entry.builtin,
      category: classifyGeometryForm(entry),
      tags: [],
      previewToolId: classicMeta ? classicMeta.previewToolId : entry.toolId,
      entry,
    });
  }

  const categoryOrder = (cat: RasterBrushForm['category']): number => {
    if (cat === 'basic') return 0;
    if (cat === 'classic') return 1;
    if (cat === 'custom') return 2;
    if (cat.startsWith('pack:')) return 3;
    return 4;
  };
  return forms
    .map((form, index) => ({ form, index }))
    .sort((a, b) => categoryOrder(a.form.category) - categoryOrder(b.form.category) || a.index - b.index)
    .map((item) => item.form);
}

/**
 * Maps legacy `dab-soft-eraser` (or other hidden alias) to the active
 * unified form ID in the brush library.
 */
export function resolveActiveFormId(
  activeBrushId: string | null | undefined,
  forms: readonly RasterBrushForm[],
): string | null {
  if (!activeBrushId) return null;
  if (forms.some((f) => f.id === activeBrushId)) return activeBrushId;
  if (activeBrushId === 'dab-soft-eraser' && forms.some((f) => f.id === 'dab-soft-round')) {
    return 'dab-soft-round';
  }
  return null;
}

/**
 * Builds the ordered category rail for the brush library: core categories
 * (`recent`, `all`, `basic`, `classic`, `custom`) plus dynamic pack/plugin
 * categories when present.
 */
export function buildRasterBrushCategories(
  forms: readonly RasterBrushForm[],
  recentIds: readonly string[],
  packNames?: ReadonlyMap<string, string>,
): readonly RasterBrushCategory[] {
  const formIds = new Set(forms.map((f) => f.id));
  const recentCount = recentIds.filter((id) => formIds.has(id)).length;

  let basicCount = 0;
  let classicCount = 0;
  let customCount = 0;
  let pluginCount = 0;
  const packCounts = new Map<string, number>();

  for (const form of forms) {
    if (form.category === 'basic') basicCount += 1;
    else if (form.category === 'classic') classicCount += 1;
    else if (form.category === 'custom') customCount += 1;
    else if (form.category === 'plugin') pluginCount += 1;
    else if (form.packId) {
      packCounts.set(form.packId, (packCounts.get(form.packId) ?? 0) + 1);
    }
  }

  const categories: RasterBrushCategory[] = [
    { id: 'recent', label: t('brush.cat_recent'), icon: 'clock', count: recentCount },
    { id: 'all', label: t('brush.cat_all'), icon: 'gallery', count: forms.length },
    { id: 'basic', label: t('brush.cat_basic'), icon: 'brush', count: basicCount },
    { id: 'classic', label: t('brush.cat_classic'), icon: 'pencil', count: classicCount },
    { id: 'custom', label: t('brush.cat_custom'), icon: 'bookmark', count: customCount },
  ];

  for (const [packId, count] of packCounts) {
    categories.push({
      id: `pack:${packId}`,
      label: packNames?.get(packId) || packId,
      icon: 'archive',
      count,
    });
  }

  if (pluginCount > 0) {
    categories.push({
      id: 'plugin',
      label: t('brush.cat_plugins'),
      icon: 'tools',
      count: pluginCount,
    });
  }

  return categories;
}

/**
 * Filters brush forms by active search query (across all categories) or by
 * selected category when query is empty.
 */
export function filterRasterBrushForms(
  forms: readonly RasterBrushForm[],
  options: {
    readonly category: RasterBrushCategoryId;
    readonly query: string;
    readonly recentIds: readonly string[];
  },
): readonly RasterBrushForm[] {
  const q = options.query.trim().toLowerCase();
  if (q.length > 0) {
    return forms.filter(
      (form) =>
        form.label.toLowerCase().includes(q)
        || (form.hostOp === 'dab' && form.builtin && form.entry.label.toLowerCase().includes(q))
        || form.id.toLowerCase().includes(q)
        || form.tags.some((tag) => tag.toLowerCase().includes(q)),
    );
  }

  if (options.category === 'all') return forms;

  if (options.category === 'recent') {
    const byId = new Map(forms.map((f) => [f.id, f]));
    const out: RasterBrushForm[] = [];
    for (const id of options.recentIds) {
      const form = byId.get(id);
      if (form) out.push(form);
    }
    return out;
  }

  return forms.filter((form) => form.category === options.category);
}

export interface StorageReader {
  getItem(key: string): string | null;
}

export interface StorageWriter {
  setItem(key: string, value: string): void;
}

function defaultStorage(): (StorageReader & StorageWriter) | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadRecentBrushIds(storage: StorageReader | null = defaultStorage()): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_BRUSHES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0 && !out.includes(item)) {
        out.push(item);
        if (out.length >= MAX_RECENT_BRUSHES) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function pushRecentBrushId(
  id: string,
  current: readonly string[],
  storage: StorageWriter | null = defaultStorage(),
): string[] {
  const normalized = id === 'dab-soft-eraser' ? 'dab-soft-round' : id;
  if (!normalized) return [...current];
  const next = [normalized, ...current.filter((item) => item !== normalized)].slice(0, MAX_RECENT_BRUSHES);
  if (storage) {
    try {
      storage.setItem(RECENT_BRUSHES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore blocked/full storage
    }
  }
  return next;
}

export function removeRecentBrushId(
  id: string,
  current: readonly string[],
  storage: StorageWriter | null = defaultStorage(),
): string[] {
  const next = current.filter((item) => item !== id);
  if (next.length !== current.length && storage) {
    try {
      storage.setItem(RECENT_BRUSHES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore blocked/full storage
    }
  }
  return next;
}
