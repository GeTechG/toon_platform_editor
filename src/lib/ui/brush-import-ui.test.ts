import { describe, expect, it } from 'bun:test';
import {
  BRUSH_IMPORT_ACCEPT,
  createInitialImportSelection,
  describeImportError,
  getInstallableSelectedItems,
  isItemSelectable,
  preflightSelectedBrushFiles,
  toggleImportSelection,
} from './brush-import-ui';
import { pickerAccept } from './file-accept';
import { analyzeBrushImportFiles } from '../raster-brushes/import/worker-core';
import type { ImportBrushItem } from '../raster-brushes/import/types';

const makeItem = (key: string, status: ImportBrushItem['status']): ImportBrushItem => ({
  key,
  name: key,
  sourceFile: 'test.bundle',
  sourceFormat: 'bundle',
  status,
  reasons: [],
  omittedFeatures: status === 'approximated' ? ['Texture'] : [],
  missingResources: status === 'missing-resources' ? ['tip.gih'] : [],
  preset: (status === 'missing-resources' || status === 'unsupported-engine')
    ? undefined
    : {
      schema: 1,
      id: key,
      engine: 'dab',
      engineVersion: 1,
      name: key,
      size: { default: 16, min: 1, max: 300 },
      tip: {
        kind: 'procedural',
        shape: 'circle',
        hardness: 0.8,
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
      stroke: { spacing: 0.12, scatterRadius: 0, rotationMode: 'fixed', rotationJitterDeg: 0, stabilizer: 'none' },
      paint: { mode: 'build-up', op: 'normal', opacity: 1, flow: 1 },
    },
  defaultSelected: status === 'supported',
  requiresOptIn: status === 'approximated' || status === 'tip-recovered-only',
});

describe('Brush import UI model & iOS pickerAccept (Seam 6, Task 3.1)', () => {
  it('exposes all supported import extensions on desktop and omits accept on iOS/iPadOS via pickerAccept', () => {
    expect(BRUSH_IMPORT_ACCEPT).toContain('.toonbrush');
    expect(BRUSH_IMPORT_ACCEPT).toContain('.kpp');
    expect(BRUSH_IMPORT_ACCEPT).toContain('.bundle');
    expect(BRUSH_IMPORT_ACCEPT).toContain('.abr');
    expect(BRUSH_IMPORT_ACCEPT).toContain('.png');
    expect(BRUSH_IMPORT_ACCEPT).toContain('.gbr');
    expect(BRUSH_IMPORT_ACCEPT).toContain('.gih');
    expect(BRUSH_IMPORT_ACCEPT).toContain('.pat');

    const desktopNav = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', maxTouchPoints: 0 };
    expect(pickerAccept(BRUSH_IMPORT_ACCEPT, desktopNav)).toBe(BRUSH_IMPORT_ACCEPT);

    const iphoneNav = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)', platform: 'iPhone', maxTouchPoints: 5 };
    expect(pickerAccept(BRUSH_IMPORT_ACCEPT, iphoneNav)).toBeUndefined();

    const ipadNav = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', platform: 'MacIntel', maxTouchPoints: 5 };
    expect(pickerAccept(BRUSH_IMPORT_ACCEPT, ipadNav)).toBeUndefined();
  });

  it('pre-selects Supported only, requires explicit opt-in for Approximated / Tip recovered only, and blocks non-installable statuses', () => {
    const items: ImportBrushItem[] = [
      makeItem('sup', 'supported'),
      makeItem('app', 'approximated'),
      makeItem('tip', 'tip-recovered-only'),
      makeItem('mis', 'missing-resources'),
      makeItem('uns', 'unsupported-engine'),
    ];

    expect(isItemSelectable(items[0])).toBe(true);
    expect(isItemSelectable(items[1])).toBe(true);
    expect(isItemSelectable(items[2])).toBe(true);
    expect(isItemSelectable(items[3])).toBe(false);
    expect(isItemSelectable(items[4])).toBe(false);

    let selected = createInitialImportSelection(items);
    expect([...selected]).toEqual(['sup']);

    // Trying to toggle non-installable items must be ignored
    selected = toggleImportSelection(selected, items[3]);
    selected = toggleImportSelection(selected, items[4]);
    expect([...selected]).toEqual(['sup']);

    // Opting into Approximated and Tip recovered only includes them
    selected = toggleImportSelection(selected, items[1]);
    selected = toggleImportSelection(selected, items[2]);
    const installable = getInstallableSelectedItems(items, selected);
    expect(installable.map((i) => i.key)).toEqual(['sup', 'app', 'tip']);
  });

  it('produces localized user-facing error descriptions for hostile/unsupported files', () => {
    const xxeMsg = describeImportError({ fileName: 'bad.bundle', code: 'XML_FORBIDDEN_DECLARATION', message: 'raw' });
    expect(xxeMsg.length).toBeGreaterThan(5);
    const abrMsg = describeImportError({ fileName: 'v10.abr', code: 'ABR_UNSUPPORTED_VERSION', message: 'raw', params: { version: '10.2' } });
    expect(abrMsg).toContain('10.2');
  });

  it('wires BrushImportDialog into RasterBrushPicker and EditorState with iOS pickerAccept and multi-file input', async () => {
    const pickerSrc = await Bun.file(new URL('./RasterBrushPicker.svelte', import.meta.url)).text();
    const dialogSrc = await Bun.file(new URL('./BrushImportDialog.svelte', import.meta.url)).text();
    const stateSrc = await Bun.file(new URL('./editor-state.svelte.ts', import.meta.url)).text();

    expect(pickerSrc).toContain('BrushImportDialog');
    expect(pickerSrc).toContain("t('brush.import_open')");
    expect(dialogSrc).toContain('pickerAccept(BRUSH_IMPORT_ACCEPT)');
    expect(dialogSrc).toContain('multiple');
    expect(dialogSrc).toContain('showModal()');
    expect(dialogSrc).toContain('exportRasterBrushes');
    expect(stateSrc).toContain('analyzeImportedBrushes(');
    expect(stateSrc).toContain('installImportedBrushes(');
    expect(stateSrc).toContain('exportRasterBrushes(');
  });

  it('enforces file count, format allowlist, and 64 MiB batch limits BEFORE reading bytes (F2)', () => {
    // Rejects unsupported extension and oversized file without reading bytes
    const pre = preflightSelectedBrushFiles([
      { name: 'video.mp4', size: 100 * 1024 * 1024 },
      { name: 'huge.abr', size: 65 * 1024 * 1024 },
      { name: 'ok.kpp', size: 2048 },
    ]);
    expect(pre.accepted.map((f) => f.name)).toEqual(['ok.kpp']);
    expect(pre.errors.map((e) => e.code)).toEqual([
      'UNSUPPORTED_FILE_FORMAT',
      'ZIP_BOMB',
    ]);

    // Standalone .gbr without any .kpp is rejected before reading
    const soloGbr = preflightSelectedBrushFiles([{ name: 'solo.gbr', size: 1024 }]);
    expect(soloGbr.accepted).toHaveLength(0);
    expect(soloGbr.errors[0]?.code).toBe('UNSUPPORTED_STANDALONE_FORMAT');

    // Companion .gbr, .gih, and .pat ARE allowed when .kpp is also in the selection (F7)
    const paired = preflightSelectedBrushFiles([
      { name: 'ink.kpp', size: 1024 },
      { name: 'tip.gbr', size: 1024 },
      { name: 'pipe.gih', size: 1024 },
      { name: 'paper.pat', size: 1024 },
    ]);
    expect(paired.errors).toHaveLength(0);
    expect(paired.accepted).toHaveLength(4);

    // Standalone .gih and .pat without .kpp remain rejected
    const soloGih = preflightSelectedBrushFiles([{ name: 'pipe.gih', size: 1024 }]);
    expect(soloGih.accepted).toHaveLength(0);
    expect(soloGih.errors[0]?.code).toBe('UNSUPPORTED_STANDALONE_FORMAT');
    const soloPat = preflightSelectedBrushFiles([{ name: 'paper.pat', size: 1024 }]);
    expect(soloPat.accepted).toHaveLength(0);
    expect(soloPat.errors[0]?.code).toBe('UNSUPPORTED_FILE_FORMAT');

    // Aggregate batch > 64 MiB rejected

    // Aggregate batch > 64 MiB rejected
    const agg = preflightSelectedBrushFiles([
      { name: 'a.bundle', size: 40 * 1024 * 1024 },
      { name: 'b.bundle', size: 40 * 1024 * 1024 },
    ]);
    expect(agg.accepted.map((f) => f.name)).toEqual(['a.bundle']);
    expect(agg.errors[0]?.code).toBe('ZIP_BOMB');
  });

  it('forwards .gih and .pat companions alongside .kpp in worker-core while rejecting them standalone (F7)', async () => {
    const dispatched: string[] = [];
    await analyzeBrushImportFiles(
      [
        { name: 'ink.kpp', bytes: new Uint8Array(4) },
        { name: 'pipe.gih', bytes: new Uint8Array(4) },
        { name: 'grain.pat', bytes: new Uint8Array(4) },
      ],
      {},
      {
        importKrita: async (kritaFiles) => {
          dispatched.push(...kritaFiles.map((f) => f.name));
          return { items: [], assets: {}, errors: [] };
        },
      },
    );
    expect(dispatched).toEqual(['ink.kpp', 'pipe.gih', 'grain.pat']);

    const soloRes = await analyzeBrushImportFiles([{ name: 'solo.gih', bytes: new Uint8Array(4) }]);
    expect(soloRes.errors[0]?.code).toBe('UNSUPPORTED_STANDALONE_FORMAT');
  });

  it('renders explicit opt-in selection guidance in BrushImportDialog and defines matching ru/en i18n keys', async () => {
    const dialogSrc = await Bun.file(new URL('./BrushImportDialog.svelte', import.meta.url)).text();
    const ru = await Bun.file(new URL('../i18n/ru.json', import.meta.url)).json() as { brush: Record<string, string> };
    const en = await Bun.file(new URL('../i18n/en.json', import.meta.url)).json() as { brush: Record<string, string> };

    expect(dialogSrc).toContain("t('brush.import_opt_in_hint')");
    expect(dialogSrc).toContain("t('brush.import_opt_in_checked')");
    expect(dialogSrc).toContain("t('brush.import_select_to_install')");
    expect(dialogSrc).toContain('needs-opt-in');
    // F5: footerNote must hide selection guidance while analyzing/busy and scope reports per tab
    expect(dialogSrc).toMatch(/!analyzing\s*&&\s*analysis/);
    expect(dialogSrc).toContain('reports[tab]');

    for (const key of ['import_opt_in_hint', 'import_opt_in_checked', 'import_select_to_install']) {
      expect(typeof ru.brush[key]).toBe('string');
      expect(ru.brush[key].length).toBeGreaterThan(5);
      expect(ru.brush[key]).not.toMatch(/…|клик|щёлк|щелк/i);
      expect(typeof en.brush[key]).toBe('string');
      expect(en.brush[key].length).toBeGreaterThan(5);
    }
  });
});
