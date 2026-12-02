/**
 * Data-only raster brush pack catalog (`index.json` -> `.toonbrush` / `.bundle`).
 *
 * Strictly data-only: no JS evaluation, no `import()`, no `eval`. Reading a
 * catalog never throws and never blocks the editor — an empty address makes
 * zero network requests, and an unreachable catalog returns a localized reason
 * while locally installed packs continue working offline from `toonop-brushes`.
 */

import { pluginNamespace, pluginText, type PluginText } from '../plugins/contract';
import { seconds, timedOut, withDeadline } from '../plugins/deadline';
import { t } from '../i18n';
import { BUILTIN_DAB_PRESETS } from './builtins';
import { BRUSH_IMPORT_LIMITS } from './import/limits';

export const BRUSH_PACK_CATALOG_SCHEMA = 1 as const;
export const BRUSH_PACK_CATALOG_TIMEOUT_MS = 15_000;
export const BRUSH_PACK_DOWNLOAD_TIMEOUT_MS = 30_000;
export const BRUSH_PACK_INDEX_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Official data-only brush pack catalog (same GitHub raw build-branch
 * convention as the official plugin catalog).
 */
export const OFFICIAL_BRUSH_PACK_CATALOG =
  'https://raw.githubusercontent.com/GeTechG/toonop_plugins/build/brushes/';

export function isOfficialBrushPackCatalog(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replace(/\/index\.json$/i, '/').replace(/\/+$/, '') + '/';
  return normalized === OFFICIAL_BRUSH_PACK_CATALOG;
}

export class ResponseTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`Response exceeded ${limitBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

export interface BoundedResponseLike {
  readonly ok?: boolean;
  readonly status?: number;
  readonly headers?: { get(name: string): string | null };
  readonly body?: ReadableStream<Uint8Array> | null;
  readonly arrayBuffer?: () => Promise<ArrayBuffer>;
  readonly json?: () => Promise<unknown>;
}

/**
 * Reads an HTTP response body into a `Uint8Array` with a hard byte ceiling.
 * Cancels the stream immediately if `Content-Length` or streamed bytes exceed
 * `maxBytes`, preventing multi-hundred-MB responses from buffering into RAM.
 */
export async function readResponseBytesBounded(
  response: BoundedResponseLike,
  maxBytes: number,
): Promise<Uint8Array> {
  const declaredLen = response.headers?.get('content-length');
  if (declaredLen !== null && declaredLen !== undefined) {
    const parsed = Number(declaredLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  if (typeof response.arrayBuffer === 'function') {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new ResponseTooLargeError(maxBytes);
    }
    return new Uint8Array(buf);
  }

  throw new Error('Response does not provide a readable body or arrayBuffer');
}

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PACK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ALLOWED_PACK_EXTENSIONS = ['.toonbrush', '.bundle'] as const;
const SAFE_HTTP_PROTOCOLS = new Set(['http:', 'https:']);

const RESERVED_BUILTIN_PACK_IDS = new Set<string>([
  'toonop',
  'builtin',
  'core',
  'geometry',
  'default',
  ...BUILTIN_DAB_PRESETS.map((p) => p.id),
]);

export interface BrushPackCatalogRecordRaw {
  readonly id: string;
  readonly version: string;
  readonly schema: number;
  readonly name: PluginText;
  readonly description?: PluginText;
  readonly preview?: string;
  readonly entry: string;
  readonly sha256?: string;
  readonly size?: number;
}

export interface BrushPackCatalogEntry {
  readonly id: string;
  readonly version: string;
  readonly schema: typeof BRUSH_PACK_CATALOG_SCHEMA;
  readonly name: string;
  readonly description: string;
  readonly url: string;
  readonly previewUrl?: string;
  readonly sha256?: string;
  readonly size?: number;
  readonly catalog: string;
}

export interface BrushPackCatalog {
  readonly packs: readonly BrushPackCatalogEntry[];
  readonly error?: string;
  readonly aborted?: true;
}

export interface BrushPackCatalogPorts {
  readonly fetch: (
    url: string,
    init?: { signal?: AbortSignal },
  ) => Promise<BoundedResponseLike>;
  readonly base?: string;
  readonly timeout?: number;
}

const DEFAULT_PORTS: BrushPackCatalogPorts = {
  fetch: (url, init) => globalThis.fetch(url, init),
};

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function localized(value: unknown, id: string): string {
  return pluginText(value, pluginNamespace(`brush-pack:${id}`)) ?? '';
}

function hasAllowedPackExtension(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return ALLOWED_PACK_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function resolveSafeHttpUrl(raw: string, base: string): URL | null {
  try {
    const url = new URL(raw, base);
    if (!SAFE_HTTP_PROTOCOLS.has(url.protocol)) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function isReservedBuiltinPackId(id: string): boolean {
  return RESERVED_BUILTIN_PACK_IDS.has(id);
}

function readPackEntry(value: unknown, base: string): BrushPackCatalogEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  const id = asString(rec.id);
  const version = asString(rec.version);
  const entryRaw = asString(rec.entry);

  if (!id || !PACK_ID_RE.test(id) || isReservedBuiltinPackId(id)) {
    return null;
  }
  if (!SEMVER_RE.test(version)) {
    return null;
  }
  if (rec.schema !== BRUSH_PACK_CATALOG_SCHEMA) {
    return null;
  }
  if (!entryRaw) {
    return null;
  }

  const resolvedEntry = resolveSafeHttpUrl(entryRaw, base);
  if (!resolvedEntry || !hasAllowedPackExtension(resolvedEntry.pathname)) {
    return null;
  }

  let sha256: string | undefined;
  if (rec.sha256 !== undefined) {
    if (typeof rec.sha256 !== 'string' || !SHA256_RE.test(rec.sha256)) {
      return null;
    }
    sha256 = rec.sha256;
  }

  let size: number | undefined;
  if (rec.size !== undefined) {
    if (
      typeof rec.size !== 'number'
      || !Number.isInteger(rec.size)
      || rec.size <= 0
      || rec.size > BRUSH_IMPORT_LIMITS.maxUncompressedBytes
    ) {
      return null;
    }
    size = rec.size;
  }

  let previewUrl: string | undefined;
  if (rec.preview !== undefined) {
    const previewRaw = asString(rec.preview);
    if (previewRaw) {
      const resolvedPreview = resolveSafeHttpUrl(previewRaw, base);
      if (resolvedPreview) {
        previewUrl = resolvedPreview.href;
      }
    }
  }

  const name = localized(rec.name, id) || id;
  const description = localized(rec.description, id);

  return {
    id,
    version,
    schema: BRUSH_PACK_CATALOG_SCHEMA,
    name,
    description,
    url: resolvedEntry.href,
    ...(previewUrl ? { previewUrl } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(size !== undefined ? { size } : {}),
    catalog: base,
  };
}

/**
 * Fetches and parses a data-only brush pack catalog `index.json`.
 * Empty address returns immediately with zero network requests.
 */
export async function readBrushPackCatalog(
  address: string,
  ports: BrushPackCatalogPorts = DEFAULT_PORTS,
  signal?: AbortSignal,
): Promise<BrushPackCatalog> {
  const trimmed = address.trim();
  if (!trimmed) {
    return { packs: [], error: t('brush.catalog_no_url') };
  }

  let base: string;
  try {
    const url = new URL(trimmed, ports.base ?? globalThis.location?.href);
    if (!SAFE_HTTP_PROTOCOLS.has(url.protocol)) {
      return { packs: [], error: t('brush.catalog_bad_url', { address: trimmed }) };
    }
    if (!url.pathname.endsWith('/') && !url.pathname.endsWith('/index.json')) {
      url.pathname += '/';
    }
    base = url.href;
  } catch {
    return { packs: [], error: t('brush.catalog_bad_url', { address: trimmed }) };
  }

  let index: unknown;
  const timeout = ports.timeout ?? BRUSH_PACK_CATALOG_TIMEOUT_MS;
  try {
    const response = await withDeadline(timeout, signal, async (deadline) => {
      const answer = await ports.fetch(new URL('index.json', base).href, { signal: deadline });
      if (answer.ok === false) {
        return answer;
      }
      if (answer.body || typeof answer.arrayBuffer === 'function') {
        const bytes = await readResponseBytesBounded(answer, BRUSH_PACK_INDEX_MAX_BYTES);
        index = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
      } else if (typeof answer.json === 'function') {
        index = await answer.json();
      } else {
        throw new SyntaxError('Missing JSON body');
      }
      return answer;
    });
    if (response.ok === false) {
      return { packs: [], error: t('brush.catalog_missing', { status: response.status ?? '' }) };
    }
  } catch (error) {
    if (signal?.aborted) {
      return { packs: [], aborted: true };
    }
    if (error instanceof ResponseTooLargeError) {
      return { packs: [], error: t('brush.catalog_too_large') };
    }
    if (timedOut(error)) {
      return { packs: [], error: t('brush.catalog_timeout', { count: seconds(timeout) }) };
    }
    if (error instanceof SyntaxError) {
      return { packs: [], error: t('brush.catalog_not_one') };
    }
    return { packs: [], error: t('brush.catalog_unreadable', { reason: reason(error) }) };
  }

  const body = typeof index === 'object' && index !== null && !Array.isArray(index)
    ? (index as Record<string, unknown>)
    : null;
  if (!body || !Array.isArray(body.packs)) {
    return { packs: [], error: t('brush.catalog_not_one') };
  }
  if (body.schema !== undefined && body.schema !== BRUSH_PACK_CATALOG_SCHEMA) {
    return { packs: [], error: t('brush.catalog_foreign_schema', { schema: String(body.schema) }) };
  }

  const packs: BrushPackCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const raw of body.packs) {
    const entry = readPackEntry(raw, base);
    if (entry && !seen.has(entry.id)) {
      seen.add(entry.id);
      packs.push(entry);
    }
  }
  return { packs };
}
