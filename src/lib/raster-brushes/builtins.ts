import type { PluginRegistry } from '../plugins/registry';
import { plugins } from '../plugins';
import { RasterBrushRegistry, geometryBrushId } from './registry';
import type { RasterBrushPresetBodyV1 } from './schema';

export const DEFAULT_RASTER_BRUSH_ID = geometryBrushId('pencil');
export const DEFAULT_SMUDGE_BRUSH_ID = 'dab-soft-round';

// This namespace was allocated for the new built-ins. Plain IDs such as
// `dab-blur` may already belong to imported brushes in existing profiles.
const BASIC_BRUSH_NAMESPACE = 'builtin:toonop:cabb4d4e-5dac-44cb-ab5a-f455dec7fe3d';
export const BASIC_RASTER_BRUSH_IDS = {
  blur: `${BASIC_BRUSH_NAMESPACE}:blur`,
  airbrush: `${BASIC_BRUSH_NAMESPACE}:airbrush`,
  graphite: `${BASIC_BRUSH_NAMESPACE}:graphite`,
  inkPen: `${BASIC_BRUSH_NAMESPACE}:ink-pen`,
  chalk: `${BASIC_BRUSH_NAMESPACE}:chalk`,
} as const;

const BASIC_DAB = { schema: 1, engine: 'dab', engineVersion: 1 } as const;
const ROUND_TIP = {
  kind: 'procedural', shape: 'circle', aspect: 1, angleDeg: 0, anchor: [0.5, 0.5], antiAlias: true,
} as const;
const FIXED_STROKE = {
  scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none',
} as const;

/**
 * Starter set of built-in `dab` raster brush presets.
 * Registered through the exact same `RasterBrushRegistry.registerDab()` path as
 * external presets so schema validation is exercised on every startup.
 */
export const BUILTIN_DAB_PRESETS: readonly RasterBrushPresetBodyV1[] = [
  {
    schema: 1,
    id: DEFAULT_SMUDGE_BRUSH_ID,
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
  {
    ...BASIC_DAB,
    id: BASIC_RASTER_BRUSH_IDS.blur,
    name: 'Blur',
    size: { default: 36, min: 2, max: 160 },
    tip: { ...ROUND_TIP, hardness: 0.25 },
    stroke: { ...FIXED_STROKE, spacing: 0.24 },
    paint: { mode: 'build-up', op: 'blur', opacity: 0.85, flow: 0.75 },
    dynamics: {
      flow: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.12], [1, 1]] }] },
    },
  },
  {
    ...BASIC_DAB,
    id: BASIC_RASTER_BRUSH_IDS.airbrush,
    name: 'Airbrush',
    size: { default: 48, min: 2, max: 300 },
    tip: { ...ROUND_TIP, hardness: 0, falloff: 'gauss' },
    stroke: { ...FIXED_STROKE, spacing: 0.13, airbrush: { rateHz: 24 } },
    paint: { mode: 'build-up', op: 'normal', opacity: 0.85, flow: 0.24 },
    dynamics: {
      flow: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.12], [1, 1]] }] },
    },
  },
  {
    ...BASIC_DAB,
    id: BASIC_RASTER_BRUSH_IDS.graphite,
    name: 'Graphite Pencil',
    size: { default: 7, min: 1, max: 100 },
    tip: { ...ROUND_TIP, shape: 'ellipse', aspect: 0.65, angleDeg: 335, hardness: 0.35, density: 0.82, randomness: 0.55 },
    stroke: { ...FIXED_STROKE, spacing: 0.18 },
    paint: { mode: 'wash', op: 'normal', opacity: 0.78, flow: 0.58 },
    dynamics: {
      size: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.42], [1, 1]] }] },
      flow: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.16], [1, 1]] }] },
    },
  },
  {
    ...BASIC_DAB,
    id: BASIC_RASTER_BRUSH_IDS.inkPen,
    name: 'Ink Pen',
    size: { default: 11, min: 1, max: 180 },
    tip: { ...ROUND_TIP, hardness: 1 },
    stroke: { ...FIXED_STROKE, spacing: 0.08, stabilizer: 'ema', stabilizerStrength: 0.22 },
    paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    dynamics: {
      size: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.08], [0.5, 0.35], [1, 1]] }] },
    },
  },
  {
    ...BASIC_DAB,
    id: BASIC_RASTER_BRUSH_IDS.chalk,
    name: 'Chalk',
    size: { default: 26, min: 2, max: 180 },
    tip: { ...ROUND_TIP, shape: 'square', aspect: 0.7, hardness: 0.6, density: 0.46, randomness: 0.72 },
    stroke: { ...FIXED_STROKE, spacing: 0.29, scatterRadius: 0.08, rotationMode: 'random' },
    paint: { mode: 'build-up', op: 'normal', opacity: 0.82, flow: 0.5 },
    dynamics: {
      flow: { combine: 'multiply', strength: 1, bindings: [{ sensor: 'pressure', curve: [[0, 0.24], [1, 1]] }] },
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
