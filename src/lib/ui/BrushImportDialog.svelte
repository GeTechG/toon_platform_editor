<script lang="ts">
  /**
   * Brush Import & Export Manager dialog:
   * - Native <dialog class="sheet sheet-dialog"> with showModal() focus trap & Esc.
   * - Multi-file picker with `pickerAccept(...)` for iOS WKFileUploadPanel compatibility.
   * - Runs untrusted parsing in the editor-owned Import Web Worker.
   * - Shows honest 5-status preview with explicit opt-in for Approximated / Tip recovered only.
   * - Exports selected dab presets to an open `.toonbrush` ZIP container.
   */
  import Icon from './Icon.svelte';
  import type { EditorState } from './editor-state.svelte';
  import { pickerAccept } from './file-accept';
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
    initialTab?: 'import' | 'export';
    onClose: () => void;
  } = $props();

  let dialogEl = $state<HTMLDialogElement | undefined>();
  let fileInputEl = $state<HTMLInputElement | undefined>();
  let importTabBtn = $state<HTMLButtonElement | undefined>();
  let exportTabBtn = $state<HTMLButtonElement | undefined>();
  let chosenTab = $state<'import' | 'export' | null>(null);
  const tab = $derived(chosenTab ?? initialTab);

  let pngMode = $state<PngImportMode>('auto');
  /** Retain standalone `.png` File handles (never raw buffers of huge archives) so PNG mode can re-run in solo or mixed selections (F2, F15). */
  let retainedStandalonePngFiles = $state<File[]>([]);
  /** Preserved non-PNG portion of a mixed batch so PNG mode changes re-analyze only standalone PNGs (F15). */
  let retainedNonPngAnalysis = $state<BrushImportAnalysis | null>(null);
  let analysis = $state<BrushImportAnalysis | null>(null);
  let selectedImportKeys = $state<Set<string>>(new Set());
  let analyzing = $state(false);
  let installing = $state(false);
  let exporting = $state(false);
  let report = $state('');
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
    const currentAnalysis = analysis;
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
    report = '';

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
    report = '';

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
    const gen = ++analysisGen;
    await readAndAnalyzeFiles(chosen, pngMode, gen);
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
    report = '';
    try {
      const result = await editor.installImportedBrushes(installableSelection, analysis.assets);
      // F16: Never let a stale install completion mutate a newer batch's selection or report
      if (installGen !== analysisGen) return;
      if (result.failed.length > 0) {
        report = t('brush.import_installed_partial', {
          installed: result.installed.length,
          failed: result.failed.length,
          reason: result.failed[0].message,
        });
        // F13: Keep ONLY failed items selected so user can retry without duplicating succeeded items
        selectedImportKeys = new Set(result.failed.map((f) => f.key));
      } else if (result.installed.length === 0 && result.skipped.length > 0) {
        report = t('brush.import_skipped_identical', { count: result.skipped.length });
        selectedImportKeys = new Set();
      } else {
        report = t('brush.import_installed_report', { count: result.installed.length });
        selectedImportKeys = new Set();
      }
    } catch (err) {
      if (installGen !== analysisGen) return;
      report = err instanceof Error ? err.message : String(err);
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
    report = '';
    try {
      const { bytes, fileName } = await editor.exportRasterBrushes(ids);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      saveFile(new Blob([copy], { type: 'application/zip' }), fileName);
      report = t('brush.export_done', { name: fileName });
    } catch (err) {
      report = err instanceof Error ? err.message : String(err);
    } finally {
      exporting = false;
    }
  }

  function onPrimaryAction(): void {
    if (tab === 'import') {
      void onInstallSelected();
    } else {
      void onExportSelected();
    }
  }

  function onTabKeydown(e: KeyboardEvent): void {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      chosenTab = tab === 'import' ? 'export' : 'import';
      (chosenTab === 'import' ? importTabBtn : exportTabBtn)?.focus();
    }
  }

  const acceptAttr = pickerAccept(BRUSH_IMPORT_ACCEPT);
  const primaryDisabled = $derived(
    tab === 'import'
      ? (installableSelection.length === 0 || installing || analyzing)
      : (selectedExportIds.size === 0 || exporting),
  );
</script>

<dialog
  bind:this={dialogEl}
  class="sheet sheet-dialog brush-import-dialog"
  aria-labelledby="brush-import-title"
  onclose={onClose}
>
  <header class="sheet-head">
    <h2 id="brush-import-title">{t('brush.import_dialog_title')}</h2>
    <button
      class="icon"
      type="button"
      aria-label={t('brush.import_close')}
      onclick={() => dialogEl?.close()}
    ><Icon name="x" /></button>
  </header>

  <div class="tabs" role="group" aria-label={t('brush.import_dialog_title')}>
    <button
      bind:this={importTabBtn}
      class="key"
      class:active={tab === 'import'}
      type="button"
      aria-pressed={tab === 'import'}
      onclick={() => (chosenTab = 'import')}
      onkeydown={onTabKeydown}
    >{t('brush.import_tab')}</button>
    <button
      bind:this={exportTabBtn}
      class="key"
      class:active={tab === 'export'}
      type="button"
      aria-pressed={tab === 'export'}
      onclick={() => (chosenTab = 'export')}
      onkeydown={onTabKeydown}
    >{t('brush.export_tab')}</button>
  </div>

  <div class="sheet-body">
    {#if tab === 'import'}
      <div class="import-controls">
        <input
          bind:this={fileInputEl}
          type="file"
          multiple
          hidden
          accept={acceptAttr}
          onchange={onFilesChosen}
        />
        <button
          class="key"
          type="button"
          disabled={analyzing || installing}
          onclick={() => fileInputEl?.click()}
        >{t('brush.import_choose_files')}</button>
        <label class="png-mode">
          <span>{t('brush.import_png_mode')}</span>
          <select
            value={pngMode}
            disabled={installing || (analyzing && retainedNonPngAnalysis === null)}
            onchange={(e) => onPngModeChange(e.currentTarget.value as PngImportMode)}
          >
            <option value="auto">{t('brush.import_png_auto')}</option>
            <option value="alpha">{t('brush.import_png_alpha')}</option>
            <option value="luminance">{t('brush.import_png_luminance')}</option>
            <option value="rgba">{t('brush.import_png_rgba')}</option>
          </select>
        </label>
      </div>
      <p class="hint">{t('brush.import_formats_hint')}</p>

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
              <li class="preview-row status-{item.status}">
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
                      <span class="opt-in-note">{t('brush.import_opt_in')}</span>
                    {/if}
                    {#if item.omittedFeatures.length > 0}
                      <span class="detail">{t('brush.import_omitted_label')} {item.omittedFeatures.join(', ')}</span>
                    {/if}
                    {#if item.missingResources.length > 0}
                      <span class="detail">{t('brush.import_missing_label')} {item.missingResources.join(', ')}</span>
                    {/if}
                    {#if item.reasons.length > 0}
                      <span class="detail">{item.reasons.join(' ')}</span>
                    {/if}
                  </span>
                </label>
              </li>
            {/each}
          </ul>
        {:else if analysis.errors.length === 0}
          <p class="empty">{t('brush.import_empty')}</p>
        {/if}
      {:else}
        <p class="empty">{t('brush.import_empty')}</p>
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
                    <span class="name">{entry.label}</span>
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
    <p class="report" role="status">{report}</p>
    <button
      class="key primary"
      type="button"
      disabled={primaryDisabled}
      onclick={onPrimaryAction}
    >
      {tab === 'import'
        ? t('brush.import_install_btn', { count: installableSelection.length })
        : t('brush.export_btn', { count: selectedExportIds.size })}
    </button>
    <button class="key" type="button" onclick={() => dialogEl?.close()}>{t('brush.import_close')}</button>
  </footer>
</dialog>

<style>
  .sheet-dialog {
    margin: auto;
    padding: 0;
    width: min(34rem, calc(100% - 16px));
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
    gap: 0.4rem;
    padding: 0.6rem 1rem 0;
  }
  .tabs .key {
    flex: 1;
    min-height: var(--key-h);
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
  .sheet-head .icon {
    min-width: var(--key-h);
    min-height: var(--key-h);
  }
  .png-mode {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.85rem;
    color: var(--ink-2);
  }
  .png-mode select {
    min-height: var(--key-h);
    padding: 0 0.5rem;
    border: 1px solid var(--edge);
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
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
    gap: 0.4rem;
  }
  .preview-row {
    border-top: 1px solid var(--hairline);
    padding: 0.45rem 0.2rem;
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
    border: 1px solid var(--edge);
    background: var(--paper);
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
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.1rem 0.45rem;
    border-radius: var(--r-sm);
    border: 1px solid var(--edge);
    background: var(--sub);
    color: var(--ink);
    white-space: nowrap;
  }
  .badge-supported {
    border-color: var(--accent);
    color: var(--accent-ink);
  }
  .badge-approximated,
  .badge-tip-recovered-only {
    border-style: dashed;
  }
  .badge-missing-resources,
  .badge-unsupported-engine {
    opacity: 0.75;
  }
  .opt-in-note {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--accent-ink);
  }
  .detail {
    font-size: 0.78rem;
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
</style>
