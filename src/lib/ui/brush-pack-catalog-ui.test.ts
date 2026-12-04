import { describe, expect, it } from 'bun:test';
import {
  CatalogLoadCoordinator,
  brushPackCatalogSections,
  stepBrushManagerTab,
  type BrushManagerTab,
} from './brush-pack-catalog-ui';
import type { BrushPackCatalogEntry } from '../raster-brushes/catalog';
import type { StoredBrushPack } from '../raster-brushes/store';

const makeCatalogEntry = (id: string, version: string): BrushPackCatalogEntry => ({
  id,
  version,
  schema: 1,
  name: id,
  description: '',
  url: `https://brushes.example/${id}.toonbrush`,
  catalog: 'https://brushes.example/',
});

const makeStoredPack = (id: string, version: string): StoredBrushPack => ({
  id,
  version,
  name: id,
  description: '',
  catalogUrl: 'https://brushes.example/',
  entryUrl: `https://brushes.example/${id}.toonbrush`,
  installedAt: 1,
  updatedAt: 1,
});

describe('Brush pack catalog UI model & accessibility wiring (Seam 5, Task 3.2)', () => {
  it('lists each pack once and offers updates on the installed cards', () => {
    const previewUrl = 'https://brushes.example/wash.png';
    const wash = { ...makeCatalogEntry('wash', '1.0.0'), previewUrl };
    const inkUpdate = makeCatalogEntry('ink', '1.10.0');
    const chalk = makeCatalogEntry('chalk', '1.0.0');
    const catalog = [chalk, wash, inkUpdate, makeCatalogEntry('marker', '1.0.0')];
    const installed = [
      makeStoredPack('wash', '1.0.0'),
      makeStoredPack('ink', '1.9.0'),
      makeStoredPack('marker', '2.0.0'),
      makeStoredPack('local', '1.0.0'),
    ];

    const sections = brushPackCatalogSections(catalog, installed);
    expect(sections.available).toEqual([chalk]);
    expect(sections.installed.map(({ pack }) => pack.id)).toEqual(['wash', 'ink', 'marker', 'local']);
    expect(sections.installed[0].previewUrl).toBe(previewUrl);
    expect(sections.installed.map(({ update }) => update)).toEqual([undefined, inkUpdate, undefined, undefined]);

    const afterRemovingInk = brushPackCatalogSections(catalog, installed.filter(({ id }) => id !== 'ink'));
    expect(afterRemovingInk.available).toEqual([chalk, inkUpdate]);
  });

  it('cycles manager tabs with ArrowLeft, ArrowRight, Home, and End for keyboard navigation', () => {
    const cases: Array<[BrushManagerTab, string, BrushManagerTab | null]> = [
      ['import', 'ArrowRight', 'catalog'],
      ['catalog', 'ArrowRight', 'export'],
      ['export', 'ArrowRight', 'import'],
      ['import', 'ArrowLeft', 'export'],
      ['catalog', 'ArrowLeft', 'import'],
      ['export', 'Home', 'import'],
      ['import', 'End', 'export'],
      ['catalog', 'Enter', null],
    ];
    for (const [cur, key, expected] of cases) {
      expect(stepBrushManagerTab(cur, key)).toBe(expected);
    }
  });

  it('wires data-only catalog tab into BrushImportDialog, RasterBrushPicker, and SettingsSheet without JS trust prompt', async () => {
    const dialogSrc = await Bun.file(new URL('./BrushImportDialog.svelte', import.meta.url)).text();
    const pickerSrc = await Bun.file(new URL('./RasterBrushPicker.svelte', import.meta.url)).text();
    const settingsSrc = await Bun.file(new URL('./SettingsSheet.svelte', import.meta.url)).text();

    // BrushImportDialog has catalog tab, URL input, installed packs list, 5-status preview handoff, and no JS trust warning
    expect(dialogSrc).toContain('readBrushPackCatalog(');
    expect(dialogSrc).toContain('analyzeCatalogBrushPack(');
    expect(dialogSrc).toContain('installCatalogBrushPack(');
    expect(dialogSrc).toContain('removeCatalogBrushPack(');
    expect(dialogSrc).toContain('brushPackCatalog');
    expect(dialogSrc).not.toContain('OFFICIAL_BRUSH_PACK_CATALOG');
    expect(dialogSrc).not.toContain('isOfficialBrushPackCatalog');
    expect(dialogSrc).not.toContain('<details class="dev-source">');
    expect(dialogSrc).not.toContain('type="url"');
    expect(dialogSrc).toContain('retainedStandalonePngFiles.length > 0');
    expect(dialogSrc).toContain('ondrop');
    expect(dialogSrc).toContain('class="catalog-state"');
    expect(dialogSrc).toContain('class="pack-card"');
    expect(dialogSrc).not.toContain('class="catalog-trust"');
    expect(dialogSrc).toContain('requiresPreview');
    expect(dialogSrc).toContain('min-height: var(--key-h');
    expect(dialogSrc).not.toContain('plugins.warn_title');
    expect(dialogSrc).not.toContain('plugins.warn_body');

    // RasterBrushPicker exposes catalog entry point & user copy duplication
    expect(pickerSrc).toContain("openBrushManager('catalog')");
    expect(pickerSrc).toContain('duplicateRasterBrushAsUser(');

    // SettingsSheet exposes configurable brushPackCatalog URL
    expect(settingsSrc).toContain("setSetting('brushPackCatalog'");
  });

  it('recovers cleanly when switching away from Catalog tab before a delayed fetch settles (F11)', async () => {
    const coordinator = new CatalogLoadCoordinator<{ readonly packs: readonly string[]; readonly aborted?: boolean }>();
    let loading = false;
    let settledPacks: readonly string[] = [];
    let fetchCalls = 0;

    let resolveFirst!: (val: { readonly packs: readonly string[]; readonly aborted?: boolean }) => void;
    let firstAborted = false;

    const cleanup1 = coordinator.start(
      '0\0https://brushes.example/',
      (signal) => {
        fetchCalls += 1;
        signal.addEventListener('abort', () => {
          firstAborted = true;
        });
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      },
      {
        onLoading: (next) => {
          loading = next;
        },
        onSettled: (res) => {
          settledPacks = res.packs;
        },
      },
    );
    expect(loading).toBe(true);
    expect(fetchCalls).toBe(1);

    // User switches to Import/Export tab before first fetch settles -> aborts and clears loading
    cleanup1();
    expect(firstAborted).toBe(true);
    expect(loading).toBe(false);
    // Late resolution of aborted fetch must not mutate state
    resolveFirst({ packs: ['stale'], aborted: true });
    await Promise.resolve();
    expect(settledPacks).toEqual([]);

    // User switches back to Catalog tab with the SAME key -> fetches cleanly and settles
    let resolveSecond!: (val: { readonly packs: readonly string[]; readonly aborted?: boolean }) => void;
    const cleanup2 = coordinator.start(
      '0\0https://brushes.example/',
      () => {
        fetchCalls += 1;
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      },
      {
        onLoading: (next) => {
          loading = next;
        },
        onSettled: (res) => {
          settledPacks = res.packs;
        },
      },
    );
    expect(fetchCalls).toBe(2);
    expect(loading).toBe(true);
    resolveSecond({ packs: ['pack-a'] });
    await Promise.resolve();
    await Promise.resolve();
    expect(loading).toBe(false);
    expect(settledPacks).toEqual(['pack-a']);

    // Revisiting or blurring input with the SAME already-completed key does NOT re-fetch
    cleanup2();
    coordinator.start(
      '0\0https://brushes.example/',
      async () => {
        fetchCalls += 1;
        return { packs: ['unexpected'] };
      },
      {
        onLoading: (next) => {
          loading = next;
        },
        onSettled: (res) => {
          settledPacks = res.packs;
        },
      },
    );
    expect(fetchCalls).toBe(2);
    expect(loading).toBe(false);
    expect(settledPacks).toEqual(['pack-a']);
  });
});
