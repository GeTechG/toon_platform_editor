/**
 * Document validation: JSON Schema (draft 2020-12) plus semantic checks the
 * schema cannot express. The schema is the single source of structural
 * validation, shared with the future Rust implementation (phase 2).
 *
 * The validator is generated from that schema at build time
 * (`scripts/build-schema-validator.ts`, `bun run schema`) rather than compiled
 * by ajv on import: compiling cost 33ms before the editor could draw anything,
 * put the compiler itself in the browser's chunk, and did its work through
 * `new Function`, which a strict CSP does not allow.
 */

import validateSchema from './schema/toon-v8.validate.js';
import { SCHEMA_VERSION, wellFormed } from './constants';
import type { ToolDescriptor, ToonDocument } from './types';
import { FormatError } from './format-error';
import { fromV7 } from './v7';

export type ValidationCategory = 'unsupported-version' | 'schema' | 'semantic';

export interface ValidationIssue {
  category: ValidationCategory;
  /** JSON Pointer to the invalid value ('' — the whole document). */
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

// Its own module, so the player's unpacking does not carry the validator.
export { FormatError } from './format-error';

export function validateDocument(data: unknown): ValidationResult {
  // 1. Schema version — before interpreting any content.
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return failure('schema', '', 'document must be a JSON object');
  }
  const version = (data as Record<string, unknown>).schema_version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return failure('schema', '/schema_version', 'schema_version must be an integer ≥ 1');
  }
  // One version: a document of any other version is not this format, and
  // guessing at it would draw a picture nobody made. Version 7 is translated
  // by `loadDocument` before it gets here.
  if (version !== SCHEMA_VERSION) {
    return failure(
      'unsupported-version',
      '/schema_version',
      `version ${version} is not supported (this editor reads ${SCHEMA_VERSION} only)`,
    );
  }

  // 2. Structure — JSON Schema.
  if (!validateSchema(data)) {
    const issues: ValidationIssue[] = (validateSchema.errors ?? []).map((err) => ({
      category: 'schema',
      path: err.instancePath,
      message: err.message ?? 'schema violation',
    }));
    return { ok: false, issues };
  }

  // 3. Semantics on top of the schema.
  const issues = semanticIssues(data as unknown as ToonDocument);
  return { ok: issues.length === 0, issues };
}

/**
 * Validates and types already-parsed JSON; throws FormatError. The document
 * comes back as a copy, unless the caller `owns` the tree — one just parsed
 * from bytes that nobody else holds (a draft opened, 2026-11-15): copying a
 * heavy one cost a third of opening it.
 */
export function loadDocument(data: unknown, { owned = false }: { owned?: boolean } = {}): ToonDocument {
  if ((data as { schema_version?: unknown } | null)?.schema_version === 7) {
    data = fromV7(owned ? data : structuredClone(data));
    owned = true;
  }
  const result = validateDocument(data);
  if (!result.ok) {
    const version = result.issues.some((issue) => issue.category === 'unsupported-version')
      ? (data as { schema_version: number }).schema_version : undefined;
    throw new FormatError(result.issues, version);
  }
  const doc = (owned ? data : structuredClone(data)) as ToonDocument;
  // A name cut through an emoji by an older build (in its drafts, in its
  // .toonop) opened fine and never published: the API refuses a lone half.
  for (const layer of doc.layers) {
    if (layer.name !== undefined) {
      layer.name = wellFormed(layer.name);
    }
  }
  return doc;
}

function failure(category: ValidationCategory, path: string, message: string): ValidationResult {
  return { ok: false, issues: [{ category, path, message }] };
}

function semanticIssues(doc: ToonDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const toolCount = doc.tools.length;

  const cells = doc.layers.map((layer, l) => ({
    path: `/layers/${l}/frames`,
    frames: layer.frames,
  }));

  // The schema cannot express "every layer has the same number of frames".
  const expected = doc.layers[0].frames.length;
  doc.layers.forEach((layer, l) => {
    if (layer.frames.length !== expected) {
      issues.push({
        category: 'semantic',
        path: `/layers/${l}/frames`,
        message: `layer has ${layer.frames.length} frames; every layer must have ${expected}`,
      });
    }
  });

  // A continuation shows the drawing before it, so a layer cannot open with
  // one: "empty from the start" is an empty drawing, one spelling only.
  doc.layers.forEach((layer, l) => {
    if (layer.frames[0] === null) {
      issues.push({
        category: 'semantic',
        path: `/layers/${l}/frames/0`,
        message: 'a layer opens with a drawing, not a continuation',
      });
    }
    if (layer.keyframes) {
      let prevF = -1;
      layer.keyframes.forEach((kf, k) => {
        const base = `/layers/${l}/keyframes/${k}`;
        if (kf.f >= layer.frames.length) {
          issues.push({
            category: 'semantic',
            path: `${base}/f`,
            message: `keyframe tick ${kf.f} exceeds layer length ${layer.frames.length}`,
          });
        }
        if (kf.f <= prevF) {
          issues.push({
            category: 'semantic',
            path: `${base}/f`,
            message: `keyframe tick ${kf.f} must be strictly greater than previous ${prevF}`,
          });
        }
        prevF = kf.f;
        if (
          Array.isArray(kf.ease) &&
          kf.ease[0] === 0 &&
          kf.ease[1] === 0 &&
          kf.ease[2] === 1000 &&
          kf.ease[3] === 1000
        ) {
          issues.push({
            category: 'semantic',
            path: `${base}/ease`,
            message: 'linear cubic-bezier [0,0,1000,1000] must be omitted',
          });
        }
      });
    }
  });

  for (const { path, frames } of cells) {
    frames.forEach((frame, f) => {
      frame?.strokes.forEach((stroke, s) => {
        const base = `${path}/${f}/strokes/${s}`;
        if (stroke.points.length % 2 !== 0) {
          issues.push({
            category: 'semantic',
            path: `${base}/points`,
            message: `coordinate count must be even (x,y pairs), got ${stroke.points.length}`,
          });
          return;
        }
        if (stroke.pressure && stroke.pressure.length !== stroke.points.length / 2) {
          issues.push({
            category: 'semantic',
            path: `${base}/pressure`,
            message: `pressure needs one value per point (${stroke.points.length / 2}), got ${stroke.pressure.length}`,
          });
        }
        // A cubic stroke is a start point plus whole segments of six numbers;
        // anything else would leave the reader with half a curve in hand.
        const tool: ToolDescriptor | undefined = doc.tools[stroke.tool_id];
        if (tool?.geometry === 'cubic' && (stroke.points.length - 2) % 6 !== 0) {
          issues.push({
            category: 'semantic',
            path: `${base}/points`,
            message: `cubic geometry needs 2 + 6n coordinates, got ${stroke.points.length}`,
          });
        }
        if (stroke.tool_id !== undefined && stroke.tool_id >= toolCount) {
          issues.push({
            category: 'semantic',
            path: `${base}/tool_id`,
            message: `tool_id ${stroke.tool_id} does not reference an existing tool`,
          });
        }
        stroke.points.forEach((coord, i) => {
          // The schema enforces integers and the int16 range for JSON
          // input; Number.isInteger guards NaN in documents built in
          // memory, bypassing the operations module. Points may lie
          // outside the canvas: strokes can leave it and come back.
          if (!Number.isInteger(coord)) {
            issues.push({
              category: 'semantic',
              path: `${base}/points/${i}`,
              message: `coordinate must be an integer, got ${coord}`,
            });
          }
        });
      });
    });
  }

  // The weight budget is not checked here: a mult heavier than what may be
  // published is still a document — its draft has to open (`overBudget`).

  return issues;
}
