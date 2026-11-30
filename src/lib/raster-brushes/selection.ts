import type { BrushType } from '../plugins/brush-types';
import { DEFAULT_RASTER_BRUSH_ID } from './builtins';
import type { DabRasterBrushEntry, RasterBrushEntry, RasterBrushRegistry } from './registry';

type Tool = string;

export interface RasterBrushToolMemory {
  lastPaintId: string;
  lastEraseId: string;
}

const GEOMETRY_ERASER_TOOLS = new Set(['eraser', 'multator-eraser', 'oldschool-eraser']);
const GEOMETRY_PAINT_TOOLS = new Set(['pencil', 'multator-pencil', 'oldschool']);

export function isGeometryEraserToolId(toolId: string): boolean {
  return GEOMETRY_ERASER_TOOLS.has(toolId);
}

export function isGeometryPaintToolId(toolId: string): boolean {
  return GEOMETRY_PAINT_TOOLS.has(toolId);
}

/**
 * Maps a `geometry` raster brush `toolId` to the studio `Tool` and optional
 * `BrushType` (`normal`, `multator`, `old`) so selecting ANY listed
 * geometry brush in the raster picker activates the exact matching tool.
 */
export function mapGeometryToolSelection(toolId: string): { tool: Tool; brushType?: BrushType } {
  switch (toolId) {
    case 'pencil':
      return { tool: 'pencil', brushType: 'normal' };
    case 'eraser':
      return { tool: 'eraser', brushType: 'normal' };
    case 'multator-pencil':
      return { tool: 'pencil', brushType: 'multator' };
    case 'multator-eraser':
      return { tool: 'eraser', brushType: 'multator' };
    case 'oldschool':
      return { tool: 'pencil', brushType: 'old' };
    case 'oldschool-eraser':
      return { tool: 'eraser', brushType: 'old' };
    case 'feather':
      return { tool: 'feather' };
    case 'pixel':
      return { tool: 'pixel' };
    default:
      return { tool: toolId as Tool };
  }
}

/**
 * Records the active paint or erase brush ID in memory when the user explicitly
 * selects a raster brush entry.
 */
export function rememberRasterBrushSelection(
  entry: RasterBrushEntry,
  memory: RasterBrushToolMemory,
): void {
  if (entry.hostOp === 'dab') {
    if (entry.erase) {
      memory.lastEraseId = entry.id;
    } else {
      memory.lastPaintId = entry.id;
    }
    return;
  }
  if (isGeometryEraserToolId(entry.toolId)) {
    memory.lastEraseId = entry.id;
  } else if (isGeometryPaintToolId(entry.toolId)) {
    memory.lastPaintId = entry.id;
  }
}

/**
 * Resolves the authoritative `rasterBrushId` when the studio tool changes via
 * toolbar click, keyboard shortcut, help-tool return, or stylus pen-eraser flip.
 */
export function syncRasterBrushForToolChange(
  tool: Tool,
  currentBrushId: string,
  brushType: BrushType,
  memory: RasterBrushToolMemory,
  registry: RasterBrushRegistry,
): string {
  const current = registry.resolve(currentBrushId, DEFAULT_RASTER_BRUSH_ID);
  if (current) {
    rememberRasterBrushSelection(current, memory);
  }
  if (tool === 'eraser') {
    const alreadyErase = current !== undefined && (
      (current.hostOp === 'dab' && current.erase)
      || (current.hostOp === 'geometry' && isGeometryEraserToolId(current.toolId))
    );
    if (alreadyErase) return current.id;
    const fallbackEraser = brushType === 'multator'
      ? 'geometry:multator-eraser'
      : brushType === 'old'
        ? 'geometry:oldschool-eraser'
        : 'geometry:eraser';
    return registry.resolve(memory.lastEraseId, fallbackEraser)?.id
      ?? registry.resolve(fallbackEraser, 'geometry:eraser')?.id
      ?? 'geometry:eraser';
  }
  if (tool === 'pencil') {
    const alreadyPaint = current !== undefined && (
      (current.hostOp === 'dab' && !current.erase)
      || (current.hostOp === 'geometry' && isGeometryPaintToolId(current.toolId))
    );
    if (alreadyPaint) return current.id;
    return registry.resolve(memory.lastPaintId, DEFAULT_RASTER_BRUSH_ID)?.id ?? DEFAULT_RASTER_BRUSH_ID;
  }
  const geometryId = `geometry:${tool}`;
  if (registry.get(geometryId)) {
    return geometryId;
  }
  // Help tools (`pipette`, `drag`, `bucket`, `shapes`, etc.) preserve the active brush selection.
  return current?.id ?? DEFAULT_RASTER_BRUSH_ID;
}

/**
 * Updates `rasterBrushId` when `brushType` changes while a classic geometry
 * pencil or eraser is selected.
 */
export function syncRasterBrushForBrushType(
  brushType: BrushType,
  currentBrushId: string,
  registry: RasterBrushRegistry,
): string {
  const current = registry.get(currentBrushId);
  if (!current || current.hostOp !== 'geometry') return currentBrushId;
  if (isGeometryPaintToolId(current.toolId)) {
    const target = brushType === 'multator'
      ? 'geometry:multator-pencil'
      : brushType === 'old'
        ? 'geometry:oldschool'
        : 'geometry:pencil';
    return registry.get(target)?.id ?? currentBrushId;
  }
  if (isGeometryEraserToolId(current.toolId)) {
    const target = brushType === 'multator'
      ? 'geometry:multator-eraser'
      : brushType === 'old'
        ? 'geometry:oldschool-eraser'
        : 'geometry:eraser';
    return registry.get(target)?.id ?? currentBrushId;
  }
  return currentBrushId;
}

/**
 * Resolves a restored `rasterBrushId` (from draft or UI config) without
 * prematurely discarding a custom IndexedDB preset before async hydration settles,
 * and preserving exact stored IDs (including surrounding whitespace permitted by schema).
 *
 * - Whitespace-only / empty IDs fall back immediately.
 * - Before hydration finishes (`hydrated === false`), unknown IDs are preserved
 *   verbatim (`pendingHydrationId = requestedId`) so hydration can activate them once loaded.
 * - After hydration settles (`hydrated === true`), unknown IDs fall back safely
 *   to `fallbackId`.
 */
export function resolveRestoredRasterBrushId(
  requestedId: string,
  registry: RasterBrushRegistry,
  hydrated: boolean,
  fallbackId = DEFAULT_RASTER_BRUSH_ID,
): { brushId: string; pendingHydrationId: string | null } {
  if (requestedId.trim().length === 0) {
    return { brushId: fallbackId, pendingHydrationId: null };
  }
  const exact = registry.get(requestedId);
  if (exact) {
    return { brushId: exact.id, pendingHydrationId: null };
  }
  if (!hydrated) {
    return { brushId: requestedId, pendingHydrationId: requestedId };
  }
  return {
    brushId: registry.resolve(requestedId, fallbackId)?.id ?? fallbackId,
    pendingHydrationId: null,
  };
}

/**
 * Computes the atomic activation plan for selecting a raster brush entry in the
 * picker (independent of whether a geometry tool sits on the visible toolbar or
 * the hidden shelf in the active panel layout).
 */
export function planRasterBrushActivation(
  entry: RasterBrushEntry,
  isEligibleRasterTool: (tool: string) => boolean,
): { ok: true; tool: Tool; brushType?: BrushType } | { ok: false } {
  if (entry.hostOp === 'dab') {
    const tool: Tool = entry.erase ? 'eraser' : 'pencil';
    return isEligibleRasterTool(tool) ? { ok: true, tool } : { ok: false };
  }
  const mapped = mapGeometryToolSelection(entry.toolId);
  if (!isEligibleRasterTool(mapped.tool)) {
    return { ok: false };
  }
  return { ok: true, tool: mapped.tool, brushType: mapped.brushType };
}

const NON_BRUSH_RASTER_TOOLS = new Set(['bucket', 'shapes', 'pipette', 'drag', 'lasso', 'zoom', 'ruler', 'magnet', 'distort', 'loop']);

export function isNonBrushRasterTool(tool: string): boolean {
  return NON_BRUSH_RASTER_TOOLS.has(tool);
}

/**
 * Restores a draft's `rasterBrushId` and matching drawing tool atomically so
 * shelf-hidden raster brushes (e.g. `geometry:pixel` in the default desktop
 * Toonop layout) restore with their exact drawing tool in hand while non-brush
 * tools (e.g. `bucket`, `shapes`, `pipette`) stay preserved.
 */
export function planRestoredRasterBrush(
  savedTool: string | undefined,
  savedBrushId: string,
  isRasterLayer: boolean,
  registry: RasterBrushRegistry,
  hydrated: boolean,
  isEligibleRasterTool: (tool: string) => boolean,
  fallbackId = DEFAULT_RASTER_BRUSH_ID,
): {
  readonly brushId: string;
  readonly pendingHydrationId: string | null;
  readonly activateTool?: Tool;
  readonly brushType?: BrushType;
} {
  const restored = resolveRestoredRasterBrushId(savedBrushId, registry, hydrated, fallbackId);
  if (!isRasterLayer || restored.pendingHydrationId !== null) {
    return restored;
  }
  if (savedTool && NON_BRUSH_RASTER_TOOLS.has(savedTool)) {
    return restored;
  }
  const entry = registry.get(restored.brushId);
  if (!entry) {
    return restored;
  }
  const plan = planRasterBrushActivation(entry, isEligibleRasterTool);
  if (!plan.ok) {
    return restored;
  }
  return {
    ...restored,
    activateTool: plan.tool,
    brushType: plan.brushType,
  };
}

/**
 * Resolves the authoritative tool, brushType, and rasterBrushId after a layer
 * switch (`syncToolForLayerKind`), handling:
 * 1. Raster → raster switches (retains picker-activated shelf-hidden tools like Pixel/Eraser),
 * 2. Vector → raster switches with a remembered raster tool OR a stored non-default rasterBrushId
 *    (e.g. draft reopened on a vector layer with `dab-soft-eraser` or `geometry:pixel`),
 * 3. First raster entry with default brush (keeps shared vector tool and syncs `rasterBrushId`).
 */
export function resolveLayerSwitchRasterBrush(params: {
  readonly wasRaster: boolean;
  readonly isRaster: boolean;
  readonly currentTool: Tool;
  readonly fallbackTool: Tool;
  readonly prevLastRasterTool: Tool | null;
  readonly currentBrushId: string;
  readonly currentBrushType: BrushType;
  readonly pendingHydrationFallbackTool?: Tool | null;
  readonly memory: RasterBrushToolMemory;
  readonly registry: RasterBrushRegistry;
  readonly hydrated: boolean;
  readonly isEligibleRasterTool: (tool: string) => boolean;
}): {
  readonly tool: Tool;
  readonly brushType?: BrushType;
  readonly brushId: string;
  readonly preserveBrushId: boolean;
  /** Non-null when a stored brush is awaiting hydration and should replace this fallback tool once loaded. */
  readonly pendingHydrationFallbackTool: Tool | null;
} {
  const {
    wasRaster,
    isRaster,
    currentTool,
    fallbackTool,
    prevLastRasterTool,
    currentBrushId,
    currentBrushType,
    pendingHydrationFallbackTool,
    memory,
    registry,
    hydrated,
    isEligibleRasterTool,
  } = params;

  // Leaving a raster layer for a vector layer: never mutate `rasterBrushId`.
  if (!isRaster) {
    return { tool: fallbackTool, brushId: currentBrushId, preserveBrushId: true, pendingHydrationFallbackTool: null };
  }

  // Raster → raster switch: keep any eligible raster tool (including shelf-hidden Pixel/Eraser)
  // and carry through any pending deferred hydration fallback tool unchanged.
  if (wasRaster && isEligibleRasterTool(currentTool)) {
    return {
      tool: currentTool,
      brushId: currentBrushId,
      preserveBrushId: true,
      pendingHydrationFallbackTool: pendingHydrationFallbackTool ?? null,
    };
  }

  // Vector → raster switch: if returning with a remembered raster tool OR if a non-default
  // rasterBrushId is already stored (e.g. from a restored draft), activate that brush atomically.
  if (!wasRaster && (prevLastRasterTool !== null || currentBrushId !== DEFAULT_RASTER_BRUSH_ID)) {
    const savedOrNonBrushTool = prevLastRasterTool ?? (NON_BRUSH_RASTER_TOOLS.has(fallbackTool) ? fallbackTool : undefined);
    const restored = planRestoredRasterBrush(
      savedOrNonBrushTool,
      currentBrushId,
      true,
      registry,
      hydrated,
      isEligibleRasterTool,
      DEFAULT_RASTER_BRUSH_ID,
    );
    if (restored.activateTool) {
      return {
        tool: restored.activateTool,
        brushType: restored.brushType,
        brushId: restored.brushId,
        preserveBrushId: true,
        pendingHydrationFallbackTool: null,
      };
    }
    const wantsDeferredActivation = restored.pendingHydrationId !== null
      && (!savedOrNonBrushTool || !NON_BRUSH_RASTER_TOOLS.has(savedOrNonBrushTool));
    return {
      tool: fallbackTool,
      brushId: restored.brushId,
      preserveBrushId: true,
      pendingHydrationFallbackTool: wantsDeferredActivation ? fallbackTool : null,
    };
  }

  // First entry into a raster layer with default brush: keep shared tool and sync `rasterBrushId`.
  const syncedBrushId = syncRasterBrushForToolChange(
    fallbackTool,
    currentBrushId,
    currentBrushType,
    memory,
    registry,
  );
  return { tool: fallbackTool, brushId: syncedBrushId, preserveBrushId: true, pendingHydrationFallbackTool: null };
}

/**
 * Resolves whether a newly hydrated preset should activate its matching tool
 * without overriding a deliberate user tool change made while hydration was pending.
 */
export function shouldActivateHydratedRasterBrush(
  isRasterLayer: boolean,
  currentTool: Tool,
  pendingFallbackTool: Tool | null,
): boolean {
  if (!isRasterLayer) return false;
  if (pendingFallbackTool !== null) {
    return currentTool === pendingFallbackTool;
  }
  return currentTool === 'pencil' || currentTool === 'eraser';
}

/**
 * Defense-in-depth invariant: a `dab` preset is active ONLY when the studio tool
 * in hand agrees with its paint/erase operation.
 */
export function isDabEntryCompatibleWithTool(
  entry: RasterBrushEntry | null | undefined,
  tool: Tool,
): entry is DabRasterBrushEntry {
  if (!entry || entry.hostOp !== 'dab') return false;
  if (tool === 'eraser') return entry.erase;
  if (tool === 'pencil') return !entry.erase;
  return false;
}
