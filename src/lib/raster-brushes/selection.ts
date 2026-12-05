import type { BrushType } from '../plugins/brush-types';
import { BASIC_RASTER_BRUSH_IDS, DEFAULT_RASTER_BRUSH_ID, DEFAULT_SMUDGE_BRUSH_ID } from './builtins';
import type { DabRasterBrushEntry, RasterBrushEntry, RasterBrushRegistry } from './registry';

type Tool = string;

export interface RasterBrushToolMemory {
  lastPaintId: string;
  lastEraseId: string;
  lastBlurId?: string;
}

const GEOMETRY_ERASER_TOOLS = new Set(['eraser', 'multator-eraser', 'oldschool-eraser']);
const GEOMETRY_PAINT_TOOLS = new Set(['pencil', 'multator-pencil', 'oldschool']);

function isPureBlurBrush(entry: RasterBrushEntry | null | undefined): boolean {
  return entry?.hostOp === 'dab' && entry.preset.paint.op === 'blur' && !entry.preset.paint.blurColor;
}

export function isLegacyBuiltinBlurBrush(entry: RasterBrushEntry): boolean {
  return entry.builtin && entry.id === BASIC_RASTER_BRUSH_IDS.blur;
}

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
  activeTool?: Tool,
): void {
  if (activeTool === 'blur') {
    if (isDabEntryCompatibleWithTool(entry, 'blur')) memory.lastBlurId = entry.id;
    return;
  }
  if (isPureBlurBrush(entry)) return;
  if (activeTool === 'eraser') {
    memory.lastEraseId = entry.id;
    return;
  }
  if (activeTool === 'pencil') {
    memory.lastPaintId = entry.id;
    return;
  }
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
  prevTool?: Tool,
): string {
  const current = registry.resolve(currentBrushId, DEFAULT_RASTER_BRUSH_ID);
  const leavingDrawingTool = prevTool === 'pencil' || prevTool === 'eraser' || prevTool === 'blur';
  const leavingOtherTool = prevTool !== undefined && !leavingDrawingTool;
  if (current && !leavingOtherTool) {
    rememberRasterBrushSelection(
      current,
      memory,
      leavingDrawingTool ? prevTool : undefined,
    );
  }
  if (tool === 'blur') {
    const remembered = memory.lastBlurId === undefined ? undefined : registry.get(memory.lastBlurId);
    return isDabEntryCompatibleWithTool(remembered, tool) ? remembered.id : DEFAULT_SMUDGE_BRUSH_ID;
  }
  if (tool === 'eraser') {
    if (prevTool !== 'pencil' && prevTool !== 'blur') {
      const alreadyErase = current !== undefined && (
        (current.hostOp === 'dab' && current.preset.paint.op !== 'blur' && (
          current.id === memory.lastEraseId
          || (!leavingOtherTool && current.erase)
        ))
        || (current.hostOp === 'geometry' && isGeometryEraserToolId(current.toolId))
      );
      if (alreadyErase) return current.id;
    }
    const fallbackEraser = brushType === 'multator'
      ? 'geometry:multator-eraser'
      : brushType === 'old'
        ? 'geometry:oldschool-eraser'
        : 'geometry:eraser';
    const remembered = registry.get(memory.lastEraseId);
    if (remembered && !(remembered.hostOp === 'dab' && remembered.preset.paint.op === 'blur')) return remembered.id;
    return registry.resolve(fallbackEraser, 'geometry:eraser')?.id ?? 'geometry:eraser';
  }
  if (tool === 'pencil') {
    if (prevTool !== 'eraser' && prevTool !== 'blur') {
      const alreadyPaint = current !== undefined && (
        (current.hostOp === 'dab' && !isPureBlurBrush(current) && (
          current.id === memory.lastPaintId
          || (!leavingOtherTool && !current.erase)
        ))
        || (current.hostOp === 'geometry' && isGeometryPaintToolId(current.toolId))
      );
      if (alreadyPaint) return current.id;
    }
    const remembered = registry.get(memory.lastPaintId);
    return remembered && !isPureBlurBrush(remembered) ? remembered.id : DEFAULT_RASTER_BRUSH_ID;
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
    const tool: Tool = isPureBlurBrush(entry) ? 'blur' : entry.erase ? 'eraser' : 'pencil';
    return isEligibleRasterTool(tool) ? { ok: true, tool } : { ok: false };
  }
  const mapped = mapGeometryToolSelection(entry.toolId);
  if (!isEligibleRasterTool(mapped.tool)) {
    return { ok: false };
  }
  return { ok: true, tool: mapped.tool, brushType: mapped.brushType };
}

/**
 * Selects a brush form for the current drawing tool (`pencil` or `eraser`):
 * any `dab` form works as a paint brush under `pencil` and as a soft/textured
 * eraser under `eraser`, keeping the toolbar's tool choice intact.
 */
export function planRasterBrushFormActivation(
  entry: RasterBrushEntry,
  activeTool: Tool,
  isEligibleRasterTool: (tool: string) => boolean,
): { ok: true; tool: Tool; brushType?: BrushType } | { ok: false } {
  if (isDabEntryCompatibleWithTool(entry, activeTool)) {
    return isEligibleRasterTool(activeTool) ? { ok: true, tool: activeTool } : { ok: false };
  }
  return planRasterBrushActivation(entry, isEligibleRasterTool);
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
  const fallback = isRasterLayer && savedTool === 'blur' ? DEFAULT_SMUDGE_BRUSH_ID : fallbackId;
  const restored = resolveRestoredRasterBrushId(savedBrushId, registry, hydrated, fallback);
  if (!isRasterLayer || restored.pendingHydrationId !== null) {
    return restored;
  }
  if (savedTool && NON_BRUSH_RASTER_TOOLS.has(savedTool)) {
    return restored;
  }
  const restoredEntry = registry.get(restored.brushId);
  const targetTool = isPureBlurBrush(restoredEntry) ? 'blur' : savedTool;
  const brushId = targetTool === 'blur' && !isDabEntryCompatibleWithTool(restoredEntry, 'blur')
    ? DEFAULT_SMUDGE_BRUSH_ID
    : restored.brushId;
  const entry = registry.get(brushId);
  if (!entry) {
    return restored;
  }
  const plan = targetTool === 'pencil' || targetTool === 'eraser' || targetTool === 'blur'
    ? planRasterBrushFormActivation(entry, targetTool, isEligibleRasterTool)
    : planRasterBrushActivation(entry, isEligibleRasterTool);
  if (!plan.ok) {
    return restored;
  }
  return {
    ...restored,
    brushId,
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
 * Computes the next `pendingHydratedPreferredTool` across a layer transition,
 * keeping explicit raster tool choices (`eraser` / `pencil`) across
 * raster-to-raster switches before IndexedDB hydration settles.
 */
export function nextPendingHydratedPreferredTool(params: {
  readonly wasRaster: boolean;
  readonly isRaster: boolean;
  readonly pendingHydrationFallbackTool: Tool | null;
  readonly prevLastRasterTool: Tool | null;
  readonly currentPreferredTool: Tool | null;
}): Tool | null {
  if (!params.isRaster || params.pendingHydrationFallbackTool === null) {
    return null;
  }
  if (params.wasRaster) {
    return params.currentPreferredTool;
  }
  return params.prevLastRasterTool === 'pencil' || params.prevLastRasterTool === 'eraser' || params.prevLastRasterTool === 'blur'
    ? params.prevLastRasterTool
    : null;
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
  return currentTool === 'pencil' || currentTool === 'eraser' || currentTool === 'blur';
}

/**
 * Computes how a newly hydrated brush resolves its tool and memory role while
 * respecting a saved/preferred drawing tool (even if temporarily represented
 * by a shelf-visible fallback like `pencil`) unless the user switched tools.
 */
export function planHydratedRasterBrushActivation(params: {
  readonly entry: RasterBrushEntry;
  readonly isRasterLayer: boolean;
  readonly currentTool: Tool;
  readonly pendingFallbackTool: Tool | null;
  readonly pendingPreferredTool: Tool | null;
  readonly isEligibleRasterTool: (tool: string) => boolean;
}): {
  readonly activate: boolean;
  readonly plan?: { readonly tool: Tool; readonly brushType?: BrushType };
  readonly memoryTool?: Tool;
} {
  if (!shouldActivateHydratedRasterBrush(params.isRasterLayer, params.currentTool, params.pendingFallbackTool)) {
    return { activate: false, memoryTool: undefined };
  }
  const hasPreferred = params.pendingPreferredTool === 'pencil' || params.pendingPreferredTool === 'eraser'
    || params.pendingPreferredTool === 'blur';
  const plan = hasPreferred
    ? planRasterBrushFormActivation(params.entry, params.pendingPreferredTool, params.isEligibleRasterTool)
    : planRasterBrushActivation(params.entry, params.isEligibleRasterTool);
  if (!plan.ok) {
    return { activate: false, memoryTool: undefined };
  }
  return {
    activate: true,
    plan: { tool: plan.tool, brushType: plan.brushType },
    memoryTool: plan.tool,
  };
}

/**
 * Smudge uses the same dab tips as Paint. The old filter preset is migrated on restore.
 */
export function isDabEntryCompatibleWithTool(
  entry: RasterBrushEntry | null | undefined,
  tool: Tool,
): entry is DabRasterBrushEntry {
  if (!entry || entry.hostOp !== 'dab') return false;
  if (tool === 'blur') return !isLegacyBuiltinBlurBrush(entry);
  if (tool === 'pencil') return !isPureBlurBrush(entry);
  return tool === 'eraser' && entry.preset.paint.op !== 'blur';
}
