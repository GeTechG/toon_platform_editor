<script lang="ts">
  /**
   * Brush Import & Export Manager dialog:
   * - Native <dialog class="sheet sheet-dialog"> with showModal() focus trap & Esc.
   * - Multi-file picker with `pickerAccept(...)` for iOS WKFileUploadPanel compatibility.
   * - Runs untrusted parsing in the editor-owned Import Web Worker.
   * - Shows honest 5-status preview with explicit opt-in for Approximated / Tip recovered only.
   * - Exports selected dab presets to an open `.toonbrush` ZIP container.
   */
  import { tick, type Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import type { EditorState } from './editor-state.svelte';
  import { pickerAccept } from './file-accept';
  import { getRasterBrushLabel } from './raster-brush-library';
  import { saveFile } from './save-file';
  import {
    BRUSH_IMPORT_ACCEPT,
    createInitialImportSelection,
    describeImportError,
    getInstallableSelectedItems,
    isItemSelectable,
    preflightSelectedBrushFiles,
    statusLabelKey,
    toggleImportSelection,
  } from './brush-import-ui';
  import {
    CatalogLoadCoordinator,
    brushPackCatalogSections,
    stepBrushManagerTab,
    type BrushManagerTab,
  } from './brush-pack-catalog-ui';
  import {
    readBrushPackCatalog,
    type BrushPackCatalog,
    type BrushPackCatalogEntry,
  } from '../raster-brushes/catalog';
  import type { StoredBrushPack } from '../raster-brushes/store';
  import type {
    BrushImportAnalysis,
    ImportBrushItem,
    ImportFileError,
    ImportFileInput,
    PngImportMode,
  } from '../raster-brushes/import/types';
  import { t } from '../i18n';

  let {
    editor,
    initialTab = 'import',
    onClose,
  }: {
    editor: EditorState;
    initialTab?: BrushManagerTab;
    onClose: () => void;
  } = $props();

  let dialogEl = $state<HTMLDialogElement | undefined>();
  let fileInputEl = $state<HTMLInputElement | undefined>();
  let importTabBtn = $state<HTMLButtonElement | undefined>();
  let catalogTabBtn = $state<HTMLButtonElement | undefined>();
  let exportTabBtn = $state<HTMLButtonElement | undefined>();
  let chosenTab = $state<BrushManagerTab | null>(null);
  const tab = $derived(chosenTab ?? initialTab);

  // Data-only brush pack catalog state
  let installedPacks = $state<StoredBrushPack[] | null>(null);
  let catalogPacks = $state<readonly BrushPackCatalogEntry[]>([]);
  let catalogError = $state('');
  let catalogLoading = $state(false);
  const catalogSections = $derived(brushPackCatalogSections(
    catalogLoading ? [] : catalogPacks,
    installedPacks ?? [],
  ));
  let catalogAttempt = $state(0);
  const catalogLoader = new CatalogLoadCoordinator<BrushPackCatalog>();
  let catalogAction = $state<{ id: string; kind: 'install' | 'remove' } | null>(null);
  let pendingCatalogPreview = $state<{
    readonly entry: BrushPackCatalogEntry;
    readonly analysis: BrushImportAnalysis;
    readonly isUpdate: boolean;
    readonly expectedPrevVersion?: string;
  } | null>(null);
  let catalogPreviewKeys = $state<Set<string>>(new Set());
  const leaving = new AbortController();
  $effect(() => () => leaving.abort());

  let pngMode = $state<PngImportMode>('auto');
  const PNG_MODES: readonly { readonly value: PngImportMode; readonly labelKey: string }[] = [
    { value: 'auto', labelKey: 'brush.import_png_auto' },
    { value: 'alpha', labelKey: 'brush.import_png_alpha' },
    { value: 'luminance', labelKey: 'brush.import_png_luminance' },
    { value: 'rgba', labelKey: 'brush.import_png_rgba' },
  ];
  let dragOver = $state(false);
  /** Retain standalone `.png` File handles (never raw buffers of huge archives) so PNG mode can re-run in solo or mixed selections (F2, F15). */
  let retainedStandalonePngFiles = $state<File[]>([]);
  /** Preserved non-PNG portion of a mixed batch so PNG mode changes re-analyze only standalone PNGs (F15). */
  let retainedNonPngAnalysis = $state<BrushImportAnalysis | null>(null);
  let analysis = $state<BrushImportAnalysis | null>(null);
  let selectedImportKeys = $state<Set<string>>(new Set());
  let analyzing = $state(false);
  let installing = $state(false);
  let exporting = $state(false);
  let reports = $state<Record<BrushManagerTab, string>>({ import: '', catalog: '', export: '' });
  function setReport(target: BrushManagerTab, text: string): void {
    reports = { ...reports, [target]: text };
  }
  /** Monotonic generation counter preventing stale async analyses from overwriting newer state (F12). */
  let analysisGen = 0;

  // Preview object URLs keyed by item.key — revoked whenever analysis changes or dialog closes
  let previewUrls = $state<Map<string, string>>(new Map());

  const dabEntries = $derived(
    editor.rasterBrushList.filter((e) => e.hostOp === 'dab'),
  );
  let selectedExportIds = $state<Set<string>>(new Set());

  const installableSelection = $derived(
    analysis ? getInstallableSelectedItems(analysis.items, selectedImportKeys) : [],
  );
  const catalogInstallableSelection = $derived(
    pendingCatalogPreview
      ? getInstallableSelectedItems(pendingCatalogPreview.analysis.items, catalogPreviewKeys)
      : [],
  );
  const footerNote = $derived.by(() => {
    const activeReport = reports[tab];
    if (activeReport) return activeReport;
    if (
      tab === 'import'
      && !analyzing
      && analysis
      && installableSelection.length === 0
      && analysis.items.some(isItemSelectable)
    ) {
      return t('brush.import_select_to_install');
    }
    if (
      tab === 'catalog'
      && !catalogAction
      && pendingCatalogPreview
      && catalogInstallableSelection.length === 0
      && pendingCatalogPreview.analysis.items.some(isItemSelectable)
    ) {
      return t('brush.import_select_to_install');
    }
    return '';
  });

  async function refreshInstalledPacks(): Promise<void> {
    installedPacks = await editor.listInstalledBrushPacks();
  }

  async function keepFocus(): Promise<void> {
    await tick();
    if (!dialogEl?.contains(document.activeElement)) {
      const target = tab === 'import' ? importTabBtn : tab === 'catalog' ? catalogTabBtn : exportTabBtn;
      target?.focus();
    }
  }

  $effect(() => {
    void refreshInstalledPacks().catch(() => { installedPacks = []; });
  });

  $effect(() => {
    const attempt = catalogAttempt;
    const address = editor.settings.brushPackCatalog;
    if (tab !== 'catalog') return;
    const key = `${attempt}\0${address}`;
    return catalogLoader.start(
      key,
      (signal) => readBrushPackCatalog(address, undefined, signal),
      {
        onLoading: (loading) => {
          catalogLoading = loading;
        },
        onSettled: (read) => {
          catalogPacks = read.packs;
          catalogError = read.error ?? '';
        },
      },
    );
  });

  $effect(() => {
    if (dialogEl && !dialogEl.open) {
      dialogEl.showModal();
    }
  });

  // Pre-select active dab brush (or all user dab brushes) when switching to export tab
  $effect(() => {
    if (tab === 'export' && selectedExportIds.size === 0 && dabEntries.length > 0) {
      const active = editor.activeDabEntry;
      const userOnes = dabEntries.filter((e) => !e.builtin).map((e) => e.id);
      if (userOnes.length > 0) {
        selectedExportIds = new Set(userOnes);
      } else if (active) {
        selectedExportIds = new Set([active.id]);
      } else {
        selectedExportIds = new Set([dabEntries[0].id]);
      }
    }
  });

  // Manage preview Blob URLs cleanly without leaking memory
  $effect(() => {
    const currentAnalysis = tab === 'catalog' ? pendingCatalogPreview?.analysis ?? null : analysis;
    const next = new Map<string, string>();
    if (currentAnalysis) {
      for (const item of currentAnalysis.items) {
        if (item.previewPng && item.previewPng.byteLength > 0) {
          const copy = new Uint8Array(item.previewPng.byteLength);
          copy.set(item.previewPng);
          next.set(item.key, URL.createObjectURL(new Blob([copy], { type: 'image/png' })));
        }
      }
    }
    previewUrls = next;
    return () => {
      for (const url of next.values()) {
        URL.revokeObjectURL(url);
      }
    };
  });

  function splitNonPngAnalysis(
    full: BrushImportAnalysis,
    standalonePngNames: ReadonlySet<string>,
  ): BrushImportAnalysis {
    const nonPngItems = full.items.filter((item) => item.sourceFormat !== 'png');
    const keptHashes = new Set<string>();
    for (const item of nonPngItems) {
      if (item.preset && (item.preset.tip.kind === 'bitmap' || item.preset.tip.kind === 'pipe')) {
        keptHashes.add(item.preset.tip.assetHash);
      }
    }
    const nonPngAssets: Record<string, (typeof full.assets)[string]> = {};
    for (const [hash, asset] of Object.entries(full.assets)) {
      if (keptHashes.has(hash)) nonPngAssets[hash] = asset;
    }
    const nonPngErrors = full.errors.filter((err) => !standalonePngNames.has(err.fileName));
    return { items: nonPngItems, assets: nonPngAssets, errors: nonPngErrors };
  }

  async function readAndAnalyzeFiles(
    chosenFiles: readonly File[],
    mode: PngImportMode,
    gen: number,
  ): Promise<void> {
    analyzing = true;
    setReport('import', '');

    // F2: Validate count, format allowlist, per-file size, and aggregate size BEFORE reading bytes
    const preflight = preflightSelectedBrushFiles(chosenFiles);
    const hasKpp = preflight.accepted.some((f) => f.name.toLowerCase().endsWith('.kpp'));
    const standalonePngs = hasKpp
      ? []
      : preflight.accepted.filter((f) => f.name.toLowerCase().endsWith('.png'));
    const standalonePngNames = new Set(standalonePngs.map((f) => f.name));
    retainedStandalonePngFiles = standalonePngs;
    retainedNonPngAnalysis = null;

    const errors: ImportFileError[] = [...preflight.errors];
    const inputs: ImportFileInput[] = [];

    for (const f of preflight.accepted) {
      if (gen !== analysisGen) return;
      try {
        const buf = await f.arrayBuffer();
        if (gen !== analysisGen) return;
        inputs.push({ name: f.name, bytes: new Uint8Array(buf) });
      } catch (err) {
        errors.push({
          fileName: f.name,
          code: 'UNSUPPORTED_FILE_FORMAT',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (gen !== analysisGen) return;

    if (inputs.length === 0) {
      analysis = { items: [], assets: {}, errors };
      selectedImportKeys = new Set();
      analyzing = false;
      return;
    }

    try {
      // Transfer owned ArrayBuffers straight to the worker without duplicating memory (F2)
      const res = await editor.analyzeImportedBrushes(inputs, { pngMode: mode, transfer: true });
      if (gen !== analysisGen) return;
      const merged: BrushImportAnalysis = {
        items: res.items,
        assets: res.assets,
        errors: [...errors, ...res.errors],
      };
      analysis = merged;
      retainedNonPngAnalysis = standalonePngs.length > 0
        ? splitNonPngAnalysis(merged, standalonePngNames)
        : null;
      selectedImportKeys = createInitialImportSelection(res.items);
    } catch (err) {
      if (gen !== analysisGen) return;
      analysis = {
        items: [],
        assets: {},
        errors: [
          ...errors,
          {
            fileName: inputs[0]?.name ?? 'brush',
            code: 'UNSUPPORTED_FILE_FORMAT',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      };
      selectedImportKeys = new Set();
    } finally {
      if (gen === analysisGen) {
        analyzing = false;
      }
    }
  }

  /** Re-analyzes ONLY standalone PNG files in solo or mixed selections when pngMode changes (F15). */
  async function reanalyzeStandalonePngs(
    pngFiles: readonly File[],
    mode: PngImportMode,
    gen: number,
  ): Promise<void> {
    analyzing = true;
    setReport('import', '');

    const base = retainedNonPngAnalysis ?? { items: [], assets: {}, errors: [] };
    const pngReadErrors: ImportFileError[] = [];
    const inputs: ImportFileInput[] = [];

    for (const f of pngFiles) {
      if (gen !== analysisGen) return;
      try {
        const buf = await f.arrayBuffer();
        if (gen !== analysisGen) return;
        inputs.push({ name: f.name, bytes: new Uint8Array(buf) });
      } catch (err) {
        pngReadErrors.push({
          fileName: f.name,
          code: 'UNSUPPORTED_FILE_FORMAT',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (gen !== analysisGen) return;

    try {
      const pngRes = inputs.length > 0
        ? await editor.analyzeImportedBrushes(inputs, { pngMode: mode, transfer: true })
        : { items: [], assets: {}, errors: [] };
      if (gen !== analysisGen) return;

      const mergedItems = [...base.items, ...pngRes.items];
      const mergedAssets = { ...base.assets, ...pngRes.assets };
      const mergedErrors = [...base.errors, ...pngReadErrors, ...pngRes.errors];
      analysis = { items: mergedItems, assets: mergedAssets, errors: mergedErrors };

      // Preserve user's existing selection for non-PNG items and apply default selection to updated PNG items
      const nonPngKeys = new Set(base.items.map((item) => item.key));
      const nextSelected = new Set<string>();
      for (const key of selectedImportKeys) {
        if (nonPngKeys.has(key)) nextSelected.add(key);
      }
      for (const key of createInitialImportSelection(pngRes.items)) {
        nextSelected.add(key);
      }
      selectedImportKeys = nextSelected;
    } catch (err) {
      if (gen !== analysisGen) return;
      analysis = {
        items: [...base.items],
        assets: { ...base.assets },
        errors: [
          ...base.errors,
          ...pngReadErrors,
          {
            fileName: inputs[0]?.name ?? 'brush.png',
            code: 'UNSUPPORTED_FILE_FORMAT',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    } finally {
      if (gen === analysisGen) {
        analyzing = false;
      }
    }
  }

  async function handleChosenFiles(chosen: readonly File[]): Promise<void> {
    if (installing || chosen.length === 0) return;
    pngMode = 'auto';
    const gen = ++analysisGen;
    await readAndAnalyzeFiles(chosen, 'auto', gen);
  }

  async function onFilesChosen(event: Event): Promise<void> {
    if (installing) return;
    const input = event.currentTarget as HTMLInputElement;
    const fileList = input.files;
    if (!fileList || fileList.length === 0) return;
    const chosen: File[] = [];
    for (let i = 0; i < fileList.length; i++) {
      chosen.push(fileList[i]);
    }
    input.value = '';
    await handleChosenFiles(chosen);
  }

  function onDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = installing ? 'none' : 'copy';
    }
    if (!installing) dragOver = true;
  }

  function onDragLeave(event: DragEvent): void {
    const current = event.currentTarget as HTMLElement | null;
    const related = event.relatedTarget as Node | null;
    if (!current || !related || !current.contains(related)) {
      dragOver = false;
    }
  }

  function onDrop(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    dragOver = false;
    if (installing) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    void handleChosenFiles([...files]);
  }

  async function onPngModeChange(nextMode: PngImportMode): Promise<void> {
    if (installing) return;
    pngMode = nextMode;
    if (retainedStandalonePngFiles.length > 0) {
      const gen = ++analysisGen;
      await reanalyzeStandalonePngs(retainedStandalonePngFiles, nextMode, gen);
    }
  }

  function onToggleItem(item: ImportBrushItem): void {
    if (installing) return;
    selectedImportKeys = toggleImportSelection(selectedImportKeys, item);
  }

  async function onInstallSelected(): Promise<void> {
    if (!analysis || installableSelection.length === 0 || installing || analyzing) return;
    const installGen = analysisGen;
    installing = true;
    setReport('import', '');
    try {
      const result = await editor.installImportedBrushes(installableSelection, analysis.assets);
      // F16: Never let a stale install completion mutate a newer batch's selection or report
      if (installGen !== analysisGen) return;
      if (result.failed.length > 0) {
        setReport('import', t('brush.import_installed_partial', {
          installed: result.installed.length,
          failed: result.failed.length,
          reason: result.failed[0].message,
        }));
        // F13: Keep ONLY failed items selected so user can retry without duplicating succeeded items
        selectedImportKeys = new Set(result.failed.map((f) => f.key));
      } else if (result.installed.length === 0 && result.skipped.length > 0) {
        setReport('import', t('brush.import_skipped_identical', { count: result.skipped.length }));
        selectedImportKeys = new Set();
      } else {
        setReport('import', t('brush.import_installed_report', { count: result.installed.length }));
        selectedImportKeys = new Set();
      }
    } catch (err) {
      if (installGen !== analysisGen) return;
      setReport('import', err instanceof Error ? err.message : String(err));
    } finally {
      installing = false;
    }
  }

  function onToggleExport(id: string): void {
    const next = new Set(selectedExportIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selectedExportIds = next;
  }

  async function onExportSelected(): Promise<void> {
    const ids = [...selectedExportIds];
    if (ids.length === 0 || exporting) return;
    exporting = true;
    setReport('export', '');
    try {
      const { bytes, fileName } = await editor.exportRasterBrushes(ids);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      saveFile(new Blob([copy], { type: 'application/zip' }), fileName);
      setReport('export', t('brush.export_done', { name: fileName }));
    } catch (err) {
      setReport('export', err instanceof Error ? err.message : String(err));
    } finally {
      exporting = false;
    }
  }

  function onPrimaryAction(): void {
    if (tab === 'import') {
      void onInstallSelected();
    } else if (tab === 'catalog') {
      void onConfirmCatalogPreview();
    } else {
      void onExportSelected();
    }
  }

  async function onInstallCatalogPack(entry: BrushPackCatalogEntry, isUpdate: boolean): Promise<void> {
    if (catalogAction) return;
    const expectedPrevVersion = isUpdate
      ? installedPacks?.find((p) => p.id === entry.id)?.version
      : undefined;
    catalogAction = { id: entry.id, kind: 'install' };
    setReport('catalog', '');
    try {
      const inspected = await editor.analyzeCatalogBrushPack(entry, leaving.signal);
      if (leaving.signal.aborted) return;
      if (!inspected.ok) {
        setReport('catalog', t('brush.catalog_failed_report', { name: entry.name, reason: inspected.error }));
        await refreshInstalledPacks();
        return;
      }
      if (inspected.requiresPreview) {
        pendingCatalogPreview = { entry, analysis: inspected.analysis, isUpdate, expectedPrevVersion };
        catalogPreviewKeys = createInitialImportSelection(inspected.analysis.items);
        return;
      }
      const committed = await editor.installCatalogBrushPack(entry, inspected.analysis, undefined, {
        expectedPrevVersion,
      });
      if (!committed.ok) {
        setReport('catalog', t('brush.catalog_failed_report', { name: entry.name, reason: committed.error }));
        await refreshInstalledPacks();
        return;
      }
      setReport('catalog', isUpdate
        ? t('brush.catalog_updated_report', { name: entry.name, version: entry.version })
        : t('brush.catalog_installed_report', { name: entry.name, count: committed.presets.length }));
      await refreshInstalledPacks();
    } catch (err) {
      if (!leaving.signal.aborted) {
        setReport('catalog', t('brush.catalog_failed_report', {
          name: entry.name,
          reason: err instanceof Error ? err.message : String(err),
        }));
      }
    } finally {
      catalogAction = null;
      await keepFocus();
    }
  }

  async function onConfirmCatalogPreview(): Promise<void> {
    if (!pendingCatalogPreview || catalogInstallableSelection.length === 0 || catalogAction) return;
    const { entry, analysis: packAnalysis, isUpdate, expectedPrevVersion } = pendingCatalogPreview;
    catalogAction = { id: entry.id, kind: 'install' };
    setReport('catalog', '');
    try {
      const committed = await editor.installCatalogBrushPack(entry, packAnalysis, catalogPreviewKeys, {
        expectedPrevVersion,
      });
      if (!committed.ok) {
        setReport('catalog', t('brush.catalog_failed_report', { name: entry.name, reason: committed.error }));
        await refreshInstalledPacks();
        return;
      }
      pendingCatalogPreview = null;
      catalogPreviewKeys = new Set();
      setReport('catalog', isUpdate
        ? t('brush.catalog_updated_report', { name: entry.name, version: entry.version })
        : t('brush.catalog_installed_report', { name: entry.name, count: committed.presets.length }));
      await refreshInstalledPacks();
    } catch (err) {
      if (!leaving.signal.aborted) {
        setReport('catalog', t('brush.catalog_failed_report', {
          name: entry.name,
          reason: err instanceof Error ? err.message : String(err),
        }));
      }
    } finally {
      catalogAction = null;
      await keepFocus();
    }
  }

  function onToggleCatalogPreviewItem(item: ImportBrushItem): void {
    if (catalogAction) return;
    catalogPreviewKeys = toggleImportSelection(catalogPreviewKeys, item);
  }

  async function onRemoveInstalledPack(pack: StoredBrushPack): Promise<void> {
    if (catalogAction) return;
    catalogAction = { id: pack.id, kind: 'remove' };
    setReport('catalog', '');
    try {
      await editor.removeCatalogBrushPack(pack.id);
      setReport('catalog', t('brush.catalog_removed_report', { name: pack.name }));
      await refreshInstalledPacks();
    } catch (err) {
      if (!leaving.signal.aborted) {
        setReport('catalog', t('brush.catalog_failed_report', {
          name: pack.name,
          reason: err instanceof Error ? err.message : String(err),
        }));
      }
    } finally {
      catalogAction = null;
      await keepFocus();
    }
  }

  function onTabKeydown(e: KeyboardEvent): void {
    const next = stepBrushManagerTab(tab, e.key);
    if (!next) return;
    e.preventDefault();
    chosenTab = next;
    const btn = next === 'import' ? importTabBtn : next === 'catalog' ? catalogTabBtn : exportTabBtn;
    btn?.focus();
  }

  const acceptAttr = pickerAccept(BRUSH_IMPORT_ACCEPT);
  const primaryDisabled = $derived(
    tab === 'import'
      ? (installableSelection.length === 0 || installing || analyzing)
      : tab === 'catalog'
        ? (!pendingCatalogPreview || catalogInstallableSelection.length === 0 || catalogAction !== null)
        : (selectedExportIds.size === 0 || exporting),
  );
</script>

{#snippet packCard(
  pack: Pick<StoredBrushPack, 'name' | 'version' | 'description'>,
  previewUrl: string | undefined,
  placeholder: 'archive' | 'brush',
  actions: Snippet,
)}
  <li class="pack-card">
    {#if previewUrl}
      <img class="pack-thumb" src={previewUrl} alt="" />
    {:else}
      <span class="pack-thumb pack-thumb-placeholder" aria-hidden="true"><Icon name={placeholder} size={20} /></span>
    {/if}
    <span class="row-info">
      <span class="row-head">
        <span class="name">{pack.name}</span>
        <span class="version-pill">v{pack.version}</span>
      </span>
      {#if pack.description}
        <span class="detail">{pack.description}</span>
      {/if}
    </span>
    <div class="pack-actions">{@render actions()}</div>
  </li>
{/snippet}

<dialog
  bind:this={dialogEl}
  class="sheet sheet-dialog brush-import-dialog"
  aria-labelledby="brush-import-title"
  onclose={onClose}
  ondragover={tab === 'import' ? onDragOver : undefined}
  ondragleave={tab === 'import' ? onDragLeave : undefined}
  ondrop={tab === 'import' ? onDrop : undefined}
>
  <header class="sheet-head">
    <h2 id="brush-import-title">{t('brush.import_dialog_title')}</h2>
    <button
      class="key icon"
      type="button"
      aria-label={t('brush.import_close')}
      onclick={() => dialogEl?.close()}
    ><Icon name="x" /></button>
  </header>

  <div class="tabs" role="group" aria-label={t('brush.import_dialog_title')}>
    <button
      bind:this={importTabBtn}
      class="tab-btn import-tab"
      class:active={tab === 'import'}
      type="button"
      aria-pressed={tab === 'import'}
      onclick={() => (chosenTab = 'import')}
      onkeydown={onTabKeydown}
    >
      <span>{t('brush.import_tab')}</span>
      <span class="badge badge-beta">{t('brush.import_beta')}</span>
    </button>
    <button
      bind:this={catalogTabBtn}
      class="tab-btn"
      class:active={tab === 'catalog'}
      type="button"
      aria-pressed={tab === 'catalog'}
      onclick={() => (chosenTab = 'catalog')}
      onkeydown={onTabKeydown}
    >{t('brush.catalog_tab')}</button>
    <button
      bind:this={exportTabBtn}
      class="tab-btn"
      class:active={tab === 'export'}
      type="button"
      aria-pressed={tab === 'export'}
      onclick={() => (chosenTab = 'export')}
      onkeydown={onTabKeydown}
    >{t('brush.export_tab')}</button>
  </div>

  <div class="sheet-body">
    {#if tab === 'import'}
      <input
        bind:this={fileInputEl}
        type="file"
        multiple
        hidden
        accept={acceptAttr}
        onchange={onFilesChosen}
      />
      {#if !analyzing && (!analysis || (analysis.items.length === 0 && analysis.errors.length === 0))}
        <button
          class="drop-zone"
          class:drag-over={dragOver}
          type="button"
          disabled={installing}
          onclick={() => fileInputEl?.click()}
        >
          <Icon name="brush" size={24} />
          <span class="drop-title">{t('brush.import_choose_files')}</span>
          <span class="drop-sub">{t('brush.import_drop_hint')}</span>
          <span class="drop-formats">{t('brush.import_formats_hint')}</span>
        </button>
      {:else}
        <div class="import-controls" class:drag-over={dragOver}>
          <button
            class="key"
            type="button"
            disabled={analyzing || installing}
            onclick={() => fileInputEl?.click()}
          >{t('brush.import_choose_more')}</button>
        </div>

        {#if retainedStandalonePngFiles.length > 0}
          <div class="png-mode-bar" role="group" aria-label={t('brush.import_png_mode')}>
            <span class="png-mode-label">{t('brush.import_png_mode')}</span>
            <div class="png-pills">
              {#each PNG_MODES as option (option.value)}
                <button
                  class="png-pill"
                  class:active={pngMode === option.value}
                  type="button"
                  aria-pressed={pngMode === option.value}
                  disabled={installing || (analyzing && retainedNonPngAnalysis === null)}
                  onclick={() => void onPngModeChange(option.value)}
                >{t(option.labelKey)}</button>
              {/each}
            </div>
          </div>
        {/if}

        {#if analyzing}
          <p class="status-note" role="status">{t('brush.import_analyzing')}</p>
        {:else if analysis}
          {#if analysis.errors.length > 0}
            <ul class="error-list" role="alert">
              {#each analysis.errors as err, idx (`${err.fileName}-${idx}`)}
                <li>{describeImportError(err)}</li>
              {/each}
            </ul>
          {/if}

          {#if analysis.items.length > 0}
            <ul class="preview-list">
              {#each analysis.items as item (item.key)}
                {@const selectable = isItemSelectable(item)}
                {@const checked = selectedImportKeys.has(item.key)}
                {@const thumb = previewUrls.get(item.key)}
                <li class="preview-row status-{item.status}" class:needs-opt-in={item.requiresOptIn && !checked}>
                  <label class="row-check">
                    <input
                      type="checkbox"
                      disabled={!selectable || installing}
                      {checked}
                      aria-label={item.requiresOptIn ? `${item.name} — ${t('brush.import_opt_in')}` : item.name}
                      onchange={() => onToggleItem(item)}
                    />
                    {#if thumb}
                      <img class="thumb" src={thumb} alt="" />
                    {:else}
                      <span class="thumb thumb-placeholder" aria-hidden="true"><Icon name="brush" /></span>
                    {/if}
                    <span class="row-info">
                      <span class="row-head">
                        <span class="name">{item.name}</span>
                        <span class="badge badge-{item.status}">{t(statusLabelKey(item.status))}</span>
                      </span>
                      {#if item.requiresOptIn}
                        <span class="opt-in-note">{checked ? t('brush.import_opt_in_checked') : t('brush.import_opt_in_hint')}</span>
                      {/if}
                      {#if item.omittedFeatures.length > 0}
                        <span class="detail">{t('brush.import_omitted_label')} {item.omittedFeatures.join(', ')}</span>
                      {/if}
                      {#if item.missingResources.length > 0}
                        <span class="detail">{t('brush.import_missing_label')} {item.missingResources.join(', ')}</span>
                      {/if}
                      {#if item.reasons.length > 0}
                        <span class="detail">{item.reasons.join(' · ')}</span>
                      {/if}
                    </span>
                  </label>
                </li>
              {/each}
            </ul>
          {/if}
        {/if}
      {/if}
    {:else if tab === 'catalog'}
      {#if pendingCatalogPreview}
        <div class="catalog-preview-head">
          <h3 class="section-title">{t('brush.catalog_preview_heading', { name: pendingCatalogPreview.entry.name })}</h3>
          <button
            class="key"
            type="button"
            disabled={catalogAction !== null}
            onclick={() => {
              pendingCatalogPreview = null;
              catalogPreviewKeys = new Set();
            }}
          >{t('brush.catalog_back')}</button>
        </div>
        {#if pendingCatalogPreview.analysis.errors.length > 0}
          <ul class="error-list" role="alert">
            {#each pendingCatalogPreview.analysis.errors as err, idx (`${err.fileName}-${idx}`)}
              <li>{describeImportError(err)}</li>
            {/each}
          </ul>
        {/if}
        <ul class="preview-list">
          {#each pendingCatalogPreview.analysis.items as item (item.key)}
            {@const selectable = isItemSelectable(item)}
            {@const checked = catalogPreviewKeys.has(item.key)}
            {@const thumb = previewUrls.get(item.key)}
            <li class="preview-row status-{item.status}" class:needs-opt-in={item.requiresOptIn && !checked}>
              <label class="row-check">
                <input
                  type="checkbox"
                  disabled={!selectable || catalogAction !== null}
                  {checked}
                  aria-label={item.requiresOptIn ? `${item.name} — ${t('brush.import_opt_in')}` : item.name}
                  onchange={() => onToggleCatalogPreviewItem(item)}
                />
                {#if thumb}
                  <img class="thumb" src={thumb} alt="" />
                {:else}
                  <span class="thumb thumb-placeholder" aria-hidden="true"><Icon name="brush" /></span>
                {/if}
                <span class="row-info">
                  <span class="row-head">
                    <span class="name">{item.name}</span>
                    <span class="badge badge-{item.status}">{t(statusLabelKey(item.status))}</span>
                  </span>
                  {#if item.requiresOptIn}
                    <span class="opt-in-note">{checked ? t('brush.import_opt_in_checked') : t('brush.import_opt_in_hint')}</span>
                  {/if}
                  {#if item.omittedFeatures.length > 0}
                    <span class="detail">{t('brush.import_omitted_label')} {item.omittedFeatures.join(', ')}</span>
                  {/if}
                  {#if item.missingResources.length > 0}
                    <span class="detail">{t('brush.import_missing_label')} {item.missingResources.join(', ')}</span>
                  {/if}
                  {#if item.reasons.length > 0}
                    <span class="detail">{item.reasons.join(' · ')}</span>
                  {/if}
                </span>
              </label>
            </li>
          {/each}
        </ul>
      {:else}
        {#if catalogSections.installed.length > 0}
          <div class="section-head">
            <h3 class="section-title">{t('brush.catalog_installed_heading')}</h3>
            <span class="count-pill">{catalogSections.installed.length}</span>
          </div>
          <ul class="pack-list">
            {#each catalogSections.installed as { pack, previewUrl, update } (pack.id)}
              {#snippet actions()}
                {#if update}
                  <button
                    class="pack-btn"
                    type="button"
                    disabled={catalogAction !== null}
                    onclick={() => void onInstallCatalogPack(update, true)}
                  >{catalogAction?.kind === 'install' && catalogAction.id === pack.id
                      ? t('brush.catalog_downloading')
                      : t('brush.catalog_update')}</button>
                {/if}
                <button
                  class="pack-btn danger"
                  type="button"
                  disabled={catalogAction !== null}
                  onclick={() => void onRemoveInstalledPack(pack)}
                >{t('brush.catalog_remove')}</button>
              {/snippet}
              {@render packCard(pack, previewUrl, 'archive', actions)}
            {/each}
          </ul>
        {/if}

        {#if catalogLoading || installedPacks === null}
          <div class="catalog-state catalog-loading" role="status">
            <div class="skeleton-list" aria-hidden="true">
              <div class="pack-skeleton"></div>
              <div class="pack-skeleton"></div>
            </div>
            <p class="state-sub">{t('brush.catalog_loading')}</p>
          </div>
        {:else if catalogError}
          <div class="catalog-state">
            <span class="state-icon" aria-hidden="true"><Icon name="archive" size={22} /></span>
            <h3 class="state-title">{t('brush.catalog_unavailable_title')}</h3>
            <p class="state-sub" role="alert">{catalogError}</p>
            <div class="state-actions">
              {#if editor.settings.brushPackCatalog.trim()}
                <button class="pack-btn" type="button" onclick={() => catalogAttempt++}>{t('brush.catalog_retry')}</button>
              {:else}
                <button class="pack-btn" type="button" onclick={() => editor.resetBrushPackCatalog()}>{t('brush.catalog_reset_official')}</button>
              {/if}
              <button class="pack-btn quiet" type="button" onclick={() => (chosenTab = 'import')}>{t('brush.catalog_go_import')}</button>
            </div>
          </div>
        {:else if catalogPacks.length === 0}
          <div class="catalog-state">
            <span class="state-icon" aria-hidden="true"><Icon name="brush" size={22} /></span>
            <h3 class="state-title">{t('brush.catalog_empty_title')}</h3>
            <p class="state-sub">{t('brush.catalog_empty_hint')}</p>
            <div class="state-actions">
              <button class="pack-btn" type="button" onclick={() => (chosenTab = 'import')}>{t('brush.catalog_go_import')}</button>
            </div>
          </div>
        {:else if catalogSections.available.length > 0}
          <div class="section-head">
            <h3 class="section-title">{t('brush.catalog_available_heading')}</h3>
            <span class="count-pill">{catalogSections.available.length}</span>
          </div>
          <ul class="pack-list">
            {#each catalogSections.available as entry (entry.id)}
              {#snippet actions()}
                <button
                  class="pack-btn"
                  type="button"
                  disabled={catalogAction !== null}
                  onclick={() => void onInstallCatalogPack(entry, false)}
                >{catalogAction?.id === entry.id ? t('brush.catalog_downloading') : t('brush.catalog_install')}</button>
              {/snippet}
              {@render packCard(entry, entry.previewUrl, 'brush', actions)}
            {/each}
          </ul>
        {/if}

      {/if}
    {:else}
      <p class="hint">{t('brush.export_hint')}</p>
      {#if dabEntries.length === 0}
        <p class="empty">{t('brush.export_empty')}</p>
      {:else}
        <ul class="preview-list">
          {#each dabEntries as entry (entry.id)}
            <li class="preview-row">
              <label class="row-check">
                <input
                  type="checkbox"
                  checked={selectedExportIds.has(entry.id)}
                  onchange={() => onToggleExport(entry.id)}
                />
                <span class="row-info">
                  <span class="row-head">
                    <span class="name">{getRasterBrushLabel(entry)}</span>
                    <span class="badge badge-supported">
                      {entry.hostOp === 'dab' && entry.preset.paint.mode === 'wash'
                        ? t('brush.dab_mode_wash')
                        : t('brush.dab_mode_buildup')}
                    </span>
                  </span>
                </span>
              </label>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </div>

  <footer class="sheet-foot">
    <p class="report" role="status">{footerNote}</p>
    {#if tab !== 'catalog' || pendingCatalogPreview}
      <button
        class="key primary"
        type="button"
        disabled={primaryDisabled}
        onclick={onPrimaryAction}
      >
        {tab === 'import'
          ? t('brush.import_install_btn', { count: installableSelection.length })
          : tab === 'catalog'
            ? t('brush.import_install_btn', { count: catalogInstallableSelection.length })
            : t('brush.export_btn', { count: selectedExportIds.size })}
      </button>
    {/if}
    <button class="key" type="button" onclick={() => dialogEl?.close()}>{t('brush.import_close')}</button>
  </footer>
</dialog>

<style>
  :global(.editor) .sheet-dialog.brush-import-dialog {
    margin: auto;
    width: min(32rem, calc(100% - 1rem));
    max-width: calc(100% - 1rem);
  }
  .sheet-dialog {
    margin: auto;
    padding: 0;
    width: min(32rem, calc(100% - 16px));
    max-width: calc(100% - 16px);
    max-height: calc(100dvh - 16px);
    border: none;
    color: var(--ink);
    --pop-from: 0px;
    animation: studio-pop var(--dur-enter) var(--ease-out);
  }
  .sheet-dialog::backdrop {
    background: var(--scrim);
  }
  .tabs {
    display: flex;
    gap: 4px;
    margin: 0.35rem 1rem 0.25rem;
    padding: 4px;
    border-radius: var(--r-pill);
    background: var(--well);
  }
  .tab-btn {
    flex: 1;
    min-width: 0;
    min-height: var(--key-h);
    padding: 0 0.75rem;
    border: none;
    border-radius: var(--r-pill);
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 0.88rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  @media (hover: hover) {
    .tab-btn:not(.active):hover {
      background: var(--sub);
      color: var(--ink);
    }
  }
  .tab-btn.active {
    background: var(--canvas);
    color: var(--ink);
    font-weight: 700;
  }
  .tab-btn:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  .import-tab {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    align-content: center;
    justify-content: center;
    gap: 0.1rem 0.25rem;
  }
  .drop-zone {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.3rem;
    width: 100%;
    min-height: 9rem;
    padding: 1.25rem 1rem;
    border: 2px dashed var(--edge);
    border-radius: var(--r-md);
    background: var(--well);
    color: var(--ink);
    font: inherit;
    text-align: center;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), border-color var(--dur) var(--ease-out);
  }
  @media (hover: hover) {
    .drop-zone:not(:disabled):hover {
      background: var(--sub);
      border-color: var(--accent);
    }
  }
  .drop-zone.drag-over {
    background: var(--sub);
    border-color: var(--accent);
  }
  .drop-zone:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  .drop-title {
    font-size: 0.95rem;
    font-weight: 650;
  }
  .drop-sub {
    font-size: 0.82rem;
    color: var(--ink-2);
  }
  .drop-formats {
    margin-top: 0.35rem;
    font-size: 0.76rem;
    color: var(--ink-2);
  }
  .import-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }
  .import-controls .key {
    min-height: var(--key-h);
  }
  .png-mode-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
    margin-bottom: 0.6rem;
  }
  .png-mode-label {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--ink-2);
  }
  .png-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
  }
  .png-pill {
    min-height: var(--key-h);
    padding: 0 0.75rem;
    border: none;
    border-radius: var(--r-pill);
    background: var(--well);
    color: var(--ink-2);
    font: inherit;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  @media (hover: hover) {
    .png-pill:not(.active):not(:disabled):hover {
      background: var(--sub);
      color: var(--ink);
    }
  }
  .png-pill.active {
    background: var(--accent);
    color: var(--canvas);
  }
  .png-pill:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  .hint,
  .empty,
  .status-note {
    margin: 0.4rem 0 0.6rem;
    font-size: 0.85rem;
    color: var(--ink-2);
  }
  .error-list {
    margin: 0 0 0.6rem;
    padding: 0.6rem 0.8rem;
    list-style: none;
    border-radius: var(--r-sm);
    border: 1px solid var(--accent);
    background: var(--sub);
    color: var(--ink);
    font-size: 0.85rem;
    display: grid;
    gap: 0.35rem;
  }
  .preview-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 0.45rem;
  }
  .preview-row {
    border-radius: var(--r-md);
    background: var(--well);
    padding: 0.55rem 0.7rem;
  }
  .preview-row.needs-opt-in {
    outline: 1.5px dashed var(--accent);
    outline-offset: -1.5px;
  }
  .row-check {
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
    cursor: pointer;
    min-height: var(--key-h);
  }
  .row-check input[type='checkbox'] {
    flex: none;
    width: 1.25rem;
    height: 1.25rem;
    margin-top: 0.2rem;
  }
  .thumb {
    flex: none;
    width: 2.5rem;
    height: 2.5rem;
    border-radius: var(--r-sm);
    background: var(--canvas);
    object-fit: contain;
  }
  .thumb-placeholder {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--ink-2);
  }
  .row-info {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
    flex: 1;
  }
  .row-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }
  .name {
    font-weight: 650;
    overflow-wrap: anywhere;
  }
  .badge {
    font-size: 0.74rem;
    font-weight: 600;
    padding: 0.15rem 0.5rem;
    border: none;
    border-radius: var(--r-pill);
    background: var(--canvas);
    color: var(--ink-2);
    white-space: nowrap;
  }
  .badge-supported {
    background: var(--sub);
    color: var(--accent-ink);
  }
  .badge-beta {
    padding-inline: 0.35rem;
  }
  .badge-beta,
  .badge-approximated,
  .badge-tip-recovered-only {
    background: var(--sub);
    color: var(--ink);
  }
  .badge-missing-resources,
  .badge-unsupported-engine {
    opacity: 0.72;
  }
  .opt-in-note {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--accent-ink);
  }
  .detail {
    font-size: 0.8rem;
    line-height: 1.35;
    color: var(--ink-2);
    overflow-wrap: anywhere;
  }
  .report {
    flex: 1 1 8rem;
    align-self: center;
    margin: 0;
    font-size: 0.85rem;
    color: var(--ink-2);
  }
  .sheet-foot {
    flex-wrap: wrap;
    gap: 0.4rem;
  }
  .sheet-foot .key {
    min-height: var(--key-h);
  }
  .section-head {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    margin: 0.15rem 0 0.5rem;
  }
  .section-title {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 700;
    color: var(--ink-2);
  }
  .count-pill,
  .version-pill {
    font-size: 0.74rem;
    font-weight: 600;
    padding: 0.12rem 0.5rem;
    border-radius: var(--r-pill);
    background: var(--well);
    color: var(--ink-2);
    white-space: nowrap;
  }
  .pack-card .version-pill {
    background: var(--canvas);
  }
  .catalog-preview-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }
  .catalog-preview-head .key {
    min-height: var(--key-h);
  }
  .pack-list {
    margin: 0 0 0.75rem;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 0.5rem;
  }
  .pack-card {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.65rem 0.75rem;
    border-radius: var(--r-md);
    background: var(--well);
    min-width: 0;
  }
  .pack-thumb {
    flex: none;
    width: 3rem;
    height: 3rem;
    border-radius: var(--r-sm);
    background: var(--canvas);
    object-fit: contain;
  }
  .pack-thumb-placeholder {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--ink-2);
  }
  .pack-actions {
    flex: none;
    display: grid;
    gap: 0.35rem;
  }
  .pack-btn {
    flex: none;
    min-height: var(--key-h);
    padding: 0 0.9rem;
    border: none;
    border-radius: var(--r-pill);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
    font-size: 0.84rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  .pack-btn.danger {
    color: var(--accent-ink);
  }
  @media (hover: hover) {
    .pack-btn:not(:disabled):hover {
      background: var(--sub);
    }
  }
  .pack-btn:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .pack-btn:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  .catalog-state {
    display: grid;
    justify-items: center;
    gap: 0.45rem;
    padding: 1.5rem 1.1rem;
    border-radius: var(--r-md);
    background: var(--well);
    text-align: center;
  }
  .catalog-loading {
    justify-items: stretch;
  }
  .skeleton-list {
    display: grid;
    gap: 0.5rem;
  }
  .pack-skeleton {
    height: 4.3rem;
    border-radius: var(--r-md);
    background: var(--paper);
  }
  .state-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 3rem;
    height: 3rem;
    border-radius: 50%;
    background: var(--canvas);
    color: var(--ink-2);
    margin-bottom: 0.15rem;
  }
  .state-title {
    margin: 0;
    font-size: 0.96rem;
    font-weight: 700;
    color: var(--ink);
  }
  .state-sub {
    margin: 0;
    max-width: 24rem;
    font-size: 0.83rem;
    line-height: 1.4;
    color: var(--ink-2);
  }
  .state-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.45rem;
    margin-top: 0.45rem;
  }
  .pack-btn.quiet {
    background: transparent;
    color: var(--ink-2);
  }
  @media (hover: hover) {
    .pack-btn.quiet:not(:disabled):hover {
      background: var(--sub);
      color: var(--ink);
    }
  }
  @media (forced-colors: active) {
    .tab-btn.active {
      outline: 2px solid Highlight;
    }
    .pack-card,
    .catalog-state,
    .preview-row {
      outline: 1px solid CanvasText;
    }
  }
</style>
