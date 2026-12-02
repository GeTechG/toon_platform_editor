import { describe, expect, test } from 'bun:test';

import {
  BRUSH_PACK_CATALOG_SCHEMA,
  isOfficialBrushPackCatalog,
  OFFICIAL_BRUSH_PACK_CATALOG,
  readBrushPackCatalog,
} from './catalog';
import { DEFAULT_SETTINGS, parseUiConfig } from '../ui/presets';

const SHA_A = 'a'.repeat(64);

const packRecord = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  version: '1.2.0',
  schema: BRUSH_PACK_CATALOG_SCHEMA,
  name: { ru: `Пак ${id}`, en: `Pack ${id}` },
  description: { ru: `Описание ${id}`, en: `Description ${id}` },
  entry: `packs/${id}.toonbrush`,
  preview: `previews/${id}.png`,
  sha256: SHA_A,
  size: 4096,
  ...overrides,
});

function fakeFetch(body: unknown, calls: string[] = [], opts: { ok?: boolean; status?: number } = {}) {
  return async (url: string) => {
    calls.push(url);
    return {
      ok: opts.ok ?? true,
      status: opts.status ?? 200,
      json: async () => body,
    };
  };
}

describe('Data-only brush pack catalog client (Seam 1, Task 1.1)', () => {
  test('empty or whitespace address makes zero network requests', async () => {
    const calls: string[] = [];
    const empty = await readBrushPackCatalog('', { fetch: fakeFetch({}, calls) });
    const spaces = await readBrushPackCatalog('   ', { fetch: fakeFetch({}, calls) });

    expect(calls).toEqual([]);
    expect(empty.packs).toEqual([]);
    expect(empty.error).toBeTruthy();
    expect(spaces.packs).toEqual([]);
    expect(spaces.error).toBeTruthy();
  });

  test('reads index.json, resolves relative .toonbrush/.bundle/preview URLs and localizes text', async () => {
    const calls: string[] = [];
    const catalog = await readBrushPackCatalog('https://brushes.example/v1', {
      fetch: fakeFetch(
        {
          schema: BRUSH_PACK_CATALOG_SCHEMA,
          packs: [
            packRecord('ink-set'),
            packRecord('krita-chalk', {
              entry: 'packs/chalk.bundle',
              name: 'Chalk Bundle',
              description: 'Textured chalks',
              preview: undefined,
              sha256: undefined,
              size: undefined,
            }),
          ],
        },
        calls,
      ),
    });

    expect(calls).toEqual(['https://brushes.example/v1/index.json']);
    expect(catalog.error).toBeUndefined();
    expect(catalog.packs).toHaveLength(2);

    expect(catalog.packs[0]).toMatchObject({
      id: 'ink-set',
      version: '1.2.0',
      schema: 1,
      name: 'Пак ink-set',
      description: 'Описание ink-set',
      url: 'https://brushes.example/v1/packs/ink-set.toonbrush',
      previewUrl: 'https://brushes.example/v1/previews/ink-set.png',
      sha256: SHA_A,
      size: 4096,
      catalog: 'https://brushes.example/v1/',
    });

    expect(catalog.packs[1]).toMatchObject({
      id: 'krita-chalk',
      name: 'Chalk Bundle',
      description: 'Textured chalks',
      url: 'https://brushes.example/v1/packs/chalk.bundle',
    });
    expect(catalog.packs[1].previewUrl).toBeUndefined();
    expect(catalog.packs[1].sha256).toBeUndefined();
    expect(catalog.packs[1].size).toBeUndefined();
  });

  test('skips foreign schema, JS/non-pack entries, invalid semver/sha256/size, duplicates, and built-in IDs', async () => {
    const catalog = await readBrushPackCatalog('https://brushes.example/', {
      fetch: fakeFetch({
        schema: BRUSH_PACK_CATALOG_SCHEMA,
        packs: [
          packRecord('good-pack'),
          packRecord('good-pack', { version: '2.0.0' }), // duplicate id -> first wins
          packRecord('future-pack', { schema: 2 }), // foreign schema
          packRecord('js-trap', { entry: 'packs/trap.js' }), // executable extension rejected
          packRecord('bad-scheme', { entry: 'javascript:alert(1)' }),
          packRecord('bad-version', { version: 'v1' }),
          packRecord('bad-sha', { sha256: 'not-a-hash' }),
          packRecord('huge-pack', { size: 999_999_999 }),
          packRecord('toonop'), // built-in reserved id
          packRecord('builtin'), // built-in reserved id
          packRecord('dab-soft-round'), // built-in preset id
          packRecord('bad-preview', { preview: 'javascript:alert(1)' }), // unsafe preview dropped, pack still valid
        ],
      }),
    });

    expect(catalog.error).toBeUndefined();
    expect(catalog.packs.map((p) => p.id)).toEqual(['good-pack', 'bad-preview']);
    expect(catalog.packs[0].version).toBe('1.2.0');
    expect(catalog.packs[1].previewUrl).toBeUndefined();
  });

  test('reports errors cleanly on HTTP failure, foreign top-level schema, bad JSON, bad URL, timeout, and abort', async () => {
    const missing = await readBrushPackCatalog('https://brushes.example/', {
      fetch: fakeFetch({}, [], { ok: false, status: 404 }),
    });
    expect(missing.packs).toEqual([]);
    expect(missing.error).toContain('404');

    const foreign = await readBrushPackCatalog('https://brushes.example/', {
      fetch: fakeFetch({ schema: 99, packs: [packRecord('x')] }),
    });
    expect(foreign.packs).toEqual([]);
    expect(foreign.error).toContain('99');

    const notJson = await readBrushPackCatalog('https://brushes.example/', {
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    });
    expect(notJson.packs).toEqual([]);
    expect(notJson.error).toBeTruthy();

    const badUrl = await readBrushPackCatalog('http://', {
      fetch: fakeFetch({}),
      base: 'https://toonop.example/',
    });
    expect(badUrl.packs).toEqual([]);
    expect(badUrl.error).toContain('http://');

    const controller = new AbortController();
    controller.abort();
    const aborted = await readBrushPackCatalog(
      'https://brushes.example/',
      {
        fetch: async (_url, init) => {
          if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          return { ok: true, status: 200, json: async () => ({ schema: 1, packs: [] }) };
        },
      },
      controller.signal,
    );
    expect(aborted.aborted).toBe(true);
    expect(aborted.error).toBeUndefined();
  });

  test('EditorSettings defaults brushPackCatalog to official catalog and round-trips through parseUiConfig', () => {
    expect(DEFAULT_SETTINGS.brushPackCatalog).toBe(OFFICIAL_BRUSH_PACK_CATALOG);
    expect(DEFAULT_SETTINGS.brushPackCatalog).toContain('toonop_plugins/build/brushes/');
    expect(isOfficialBrushPackCatalog(OFFICIAL_BRUSH_PACK_CATALOG)).toBe(true);
    expect(isOfficialBrushPackCatalog(OFFICIAL_BRUSH_PACK_CATALOG.slice(0, -1))).toBe(true);
    expect(isOfficialBrushPackCatalog(`${OFFICIAL_BRUSH_PACK_CATALOG}index.json`)).toBe(true);
    expect(isOfficialBrushPackCatalog('')).toBe(false);
    expect(isOfficialBrushPackCatalog('https://brushes.example/')).toBe(false);

    const parsed = (settings: Record<string, unknown>) =>
      parseUiConfig(JSON.stringify({ preset: 'toonop', settings }))?.settings.brushPackCatalog;

    expect(parsed({})).toBe(OFFICIAL_BRUSH_PACK_CATALOG);
    expect(parsed({ brushPackCatalog: ' https://brushes.example/ ' })).toBe('https://brushes.example/');
    expect(parsed({ brushPackCatalog: '' })).toBe(OFFICIAL_BRUSH_PACK_CATALOG);
    expect(parsed({ brushPackCatalog: 42 })).toBe(OFFICIAL_BRUSH_PACK_CATALOG);
  });

  test('cancels oversized streaming catalog index before buffering full response (F3)', async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024); // 512 KiB per chunk; limit is 2 MiB
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 20) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    const res = await readBrushPackCatalog('https://brushes.example/', {
      fetch: async () => ({ ok: true, status: 200, body }),
    });
    expect(res.packs).toEqual([]);
    expect(res.error).toBeTruthy();
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(6);
  });
});
