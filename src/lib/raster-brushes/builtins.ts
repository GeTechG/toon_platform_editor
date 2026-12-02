import type { PluginRegistry } from '../plugins/registry';
import { plugins } from '../plugins';
import { RasterBrushRegistry, geometryBrushId } from './registry';
import type { RasterBrushPresetBodyV1 } from './schema';

export const DEFAULT_RASTER_BRUSH_ID = geometryBrushId('pencil');

/**
 * Starter set of built-in `dab` raster brush presets.
 * Registered through the exact same `RasterBrushRegistry.registerDab()` path as
 * external presets so schema validation is exercised on every startup.
 */
export const BUILTIN_DAB_PRESETS: readonly RasterBrushPresetBodyV1[] = [
  {
    schema: 1,
    id: 'dab-soft-round',
    engine: 'dab',
    engineVersion: 1,
    name: 'Soft Round',
    size: { default: 20, min: 1, max: 300 },
    tip: {
      kind: 'procedural',
      shape: 'circle',
      hardness: 0.2,
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.12,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'ema',
      stabilizerStrength: 0.25,
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 0.9,
      flow: 0.45,
    },
    dynamics: {
      size: {
        combine: 'multiply',
        strength: 1,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.25], [1, 1]] }],
      },
      opacity: {
        combine: 'multiply',
        strength: 0.8,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
      },
    },
  },
  {
    schema: 1,
    id: 'dab-hard-round',
    engine: 'dab',
    engineVersion: 1,
    name: 'Hard Round',
    size: { default: 12, min: 1, max: 300 },
    tip: {
      kind: 'procedural',
      shape: 'circle',
      hardness: 0.95,
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.08,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'normal',
      opacity: 1,
      flow: 1,
    },
    dynamics: {
      size: {
        combine: 'multiply',
        strength: 1,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
      },
    },
  },
  {
    schema: 1,
    id: 'dab-wash-marker',
    engine: 'dab',
    engineVersion: 1,
    name: 'Wash Marker',
    size: { default: 28, min: 2, max: 300 },
    tip: {
      kind: 'procedural',
      shape: 'ellipse',
      hardness: 0.7,
      aspect: 0.45,
      angleDeg: 30,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.1,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'ema',
      stabilizerStrength: 0.2,
    },
    paint: {
      mode: 'wash',
      op: 'normal',
      opacity: 0.55,
      flow: 0.4,
    },
    dynamics: {
      flow: {
        combine: 'multiply',
        strength: 0.85,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.3], [1, 1]] }],
      },
    },
  },
  {
    schema: 1,
    id: 'dab-soft-eraser',
    engine: 'dab',
    engineVersion: 1,
    name: 'Soft Eraser',
    size: { default: 24, min: 1, max: 300 },
    tip: {
      kind: 'procedural',
      shape: 'circle',
      hardness: 0.15,
      aspect: 1,
      angleDeg: 0,
      anchor: [0.5, 0.5],
      antiAlias: true,
    },
    stroke: {
      spacing: 0.12,
      scatterRadius: 0,
      rotationMode: 'fixed',
      rotationJitterDeg: 0,
      stabilizer: 'none',
    },
    paint: {
      mode: 'build-up',
      op: 'erase',
      opacity: 1,
      flow: 0.55,
    },
    dynamics: {
      size: {
        combine: 'multiply',
        strength: 1,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.3], [1, 1]] }],
      },
      flow: {
        combine: 'multiply',
        strength: 0.85,
        bindings: [{ sensor: 'pressure', curve: [[0, 0.2], [1, 1]] }],
      },
    },
  },
];

export function createDefaultRasterBrushRegistry(pluginRegistry: PluginRegistry = plugins): RasterBrushRegistry {
  const registry = new RasterBrushRegistry(DEFAULT_RASTER_BRUSH_ID);
  registry.syncPluginPrimitives(pluginRegistry.tools());
  registry.syncPluginRasterBrushes(pluginRegistry.rasterBrushes());
  for (const preset of BUILTIN_DAB_PRESETS) {
    const res = registry.registerDab(preset, { source: 'builtin', builtin: true });
    if (!res.ok) {
      throw new Error(`Invalid built-in raster dab preset ${preset.id}: ${res.issues.map((i) => i.message).join('; ')}`);
    }
  }
  return registry;
}

/** Shared singleton raster brush registry used by the studio. */
export const rasterBrushes = createDefaultRasterBrushRegistry(plugins);
