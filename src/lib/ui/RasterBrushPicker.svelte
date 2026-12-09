<script lang="ts">
  import { tick } from 'svelte';
  import BrushImportDialog from './BrushImportDialog.svelte';
  import { brushPreview, PREVIEW_BOX } from './brush-preview';
  import type { BrushManagerTab } from './brush-pack-catalog-ui';
  import Icon from './Icon.svelte';
  import type { EditorState } from './editor-state.svelte';
  import { isCustomRasterBrushEntry } from '../raster-brushes/pack-install';
  import {
    buildRasterBrushCategories,
    buildRasterBrushForms,
    filterRasterBrushForms,
    getRasterBrushLabel,
    loadRecentBrushIds,
    loadSelectedBrushCategory,
    pushRecentBrushId,
    removeRecentBrushId,
    resolveActiveFormId,
    saveSelectedBrushCategory,
    type RasterBrushCategoryId,
    type RasterBrushForm,
  } from './raster-brush-library';
  import {
    DAB_PREVIEW_HEIGHT,
    DAB_PREVIEW_WIDTH,
    dabPreviewQueue,
    renderDabStrokePreviewDataUrl,
  } from './raster-brush-preview';
  import type { RasterBrushPresetBodyV1 } from '../raster-brushes/schema';
  import { t } from '../i18n';

  let {
    editor,
    activeView = 'forms',
    onViewChange,
    onPickForm,
  }: {
    editor: EditorState;
    activeView?: 'forms' | 'settings';
    onViewChange?: (view: 'forms' | 'settings') => void;
    onPickForm?: () => void;
  } = $props();

  const listId = $props.id();
  let list = $state<HTMLDivElement | null>(null);
  let cardsEl = $state<HTMLDivElement | null>(null);
  let trigger = $state<HTMLButtonElement | null>(null);
  let visiblePreviewIds = $state<Set<string>>(new Set());
  let picking = $state(false);
  let at = $state<{ x: number; y: number; room: number | null }>({ x: 0, y: 0, room: null });
  let importDialogOpen = $state(false);
  let importDialogTab = $state<BrushManagerTab>('import');

  let selectedCategory = $state<RasterBrushCategoryId>(loadSelectedBrushCategory());
  let query = $state('');
  let recentIds = $state<string[]>(loadRecentBrushIds());
  let packNames = $state<Map<string, string>>(new Map());
  let catRail = $state<HTMLDivElement | null>(null);

  const options = $derived(editor.rasterBrushList);
  const active = $derived(editor.activeRasterBrush);
  const forms = $derived(buildRasterBrushForms(options, editor.tool));
  const activeFormId = $derived(resolveActiveFormId(active?.id, forms));
  const activeForm = $derived(forms.find((f) => f.id === activeFormId) ?? null);
  const categories = $derived(buildRasterBrushCategories(forms, recentIds, packNames)
    .filter((category) => editor.tool !== 'blur' || category.id !== 'classic'));
  const effectiveCategory = $derived(
    categories.some((c) => c.id === selectedCategory) ? selectedCategory : 'all',
  );
  const visibleForms = $derived(
    filterRasterBrushForms(forms, {
      category: effectiveCategory,
      query,
      recentIds,
    }),
  );
  const liveDab = $derived(editor.activeDabPreset);
  const activeIsCustom = $derived(isCustomRasterBrushEntry(active));

  $effect(() => {
    void editor.rasterBrushesVersion;
    let cancelled = false;
    void editor.listInstalledBrushPacks().then((packs) => {
      if (cancelled) return;
      const next = new Map<string, string>();
      for (const pack of packs) next.set(pack.id, pack.name);
      packNames = next;
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (activeView !== 'forms' || !catRail) return;
    void effectiveCategory;
    void categories.length;
    catRail.querySelector<HTMLElement>('.cat.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  });

  function openBrushManager(tab: BrushManagerTab): void {
    close();
    importDialogTab = tab;
    importDialogOpen = true;
  }

  async function duplicateActiveBrush(): Promise<void> {
    if (!active || active.hostOp !== 'dab') return;
    close();
    const saved = await editor.duplicateRasterBrushAsUser(active.id);
    recentIds = pushRecentBrushId(saved.id, recentIds);
  }

  $effect(() => {
    const root = cardsEl;
    // Touch visibleForms so newly filtered/added cards register for viewport-gated thumbnails
    void visibleForms;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        let next: Set<string> | null = null;
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.brushId;
          if (!id) continue;
          if (entry.isIntersecting) {
            if (!visiblePreviewIds.has(id)) {
              next ??= new Set(visiblePreviewIds);
              next.add(id);
            }
          } else if (visiblePreviewIds.has(id) || next?.has(id)) {
            next ??= new Set(visiblePreviewIds);
            next.delete(id);
          }
        }
        if (next) visiblePreviewIds = next;
      },
      { root, rootMargin: '160px' },
    );
    for (const child of root.querySelectorAll<HTMLElement>('[data-brush-id]')) {
      observer.observe(child);
    }
    return () => observer.disconnect();
  });

  async function renameBrush(
    id: string,
    currentName: string,
    expectedRevision?: string,
    expectedRecordToken?: string | null,
  ): Promise<void> {
    close();
    const next = (await editor.askText(t('brush.rename_prompt'), currentName))?.trim();
    if (!next || next === currentName) return;
    await editor.renameRasterBrush(id, next, expectedRevision, expectedRecordToken);
  }

  async function deleteBrush(
    id: string,
    label: string,
    expectedRevision?: string,
    expectedRecordToken?: string | null,
  ): Promise<void> {
    close();
    if (!(await editor.ask(t('brush.delete_confirm', { name: label }), t('ask.delete'), true))) return;
    const res = await editor.deleteRasterBrush(id, expectedRevision, expectedRecordToken);
    if (res.deleted) {
      recentIds = removeRecentBrushId(id, recentIds);
    }
  }

  function selectForm(form: RasterBrushForm): void {
    editor.setRasterBrush(form.id);
    recentIds = pushRecentBrushId(form.id, recentIds);
    onPickForm?.();
  }

  function dabPreviewSrc(preset: RasterBrushPresetBodyV1, inverse: boolean): string | null {
    void editor.rasterTipsVersion;
    return dabPreviewQueue.getOrEnqueue(preset, inverse ? 'inverse' : 'ink', {
      peekCachedTipPixels: (p) => editor.peekCachedDabTipPixels(p),
      peekCachedExtraAssets: (p) => editor.peekDabExtraAssets(p),
      ensureTipReady: (p) => editor.ensureRasterBrushTipReady(p),
      renderWithTip: renderDabStrokePreviewDataUrl,
    }).dataUrl;
  }

  function geometrySample(toolId: string, live = false) {
    const width = live ? Math.min(editor.brushSizeLogical, 10) : 6;
    return brushPreview(toolId, editor.defaultBrush, width, {
      width: live ? editor.brushSizeLogical : 6,
      smooth: editor.brushSmooth,
      minDistance: editor.brushMinDistance,
    }, live ? editor.rasterStabilizerPct / 100 : 0);
  }

  const popoverWorks = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;

  function place(): void {
    if (!list || !trigger) return;
    const anchor = trigger.getBoundingClientRect();
    list.style.width = `${Math.max(anchor.width, 210)}px`;
    const box = list.getBoundingClientRect();
    const tall = list.scrollHeight;
    const below = anchor.bottom + 4;
    const under = window.innerHeight - 8 - below;
    const over = anchor.top - 4 - 8;
    const up = tall > under && over > under;
    const room = up ? over : under;
    const x = Math.max(8, Math.min(anchor.right - box.width, window.innerWidth - box.width - 8));
    if (room < 120) at = { x, y: 8, room: null };
    else at = { x, y: up ? anchor.top - 4 - Math.min(tall, over) : below, room };
  }

  async function opened(open: boolean): Promise<void> {
    picking = open;
    if (!open) return;
    if (!popoverWorks) await tick();
    place();
    list?.querySelector<HTMLButtonElement>('.type')?.focus();
  }

  function close(): void {
    if (popoverWorks) list?.hidePopover();
    else if (picking) {
      const inside = list?.contains(document.activeElement);
      opened(false);
      if (inside) trigger?.focus();
    }
  }

  function walk(e: KeyboardEvent): void {
    const keys = [...(list?.querySelectorAll<HTMLButtonElement>('.type') ?? [])];
    const from = keys.indexOf(document.activeElement as HTMLButtonElement);
    const next = ({ ArrowDown: from + 1, ArrowUp: from - 1, Home: 0, End: keys.length - 1 } as Record<string, number>)[e.key];
    if (e.key === 'Escape' && !popoverWorks) {
      e.preventDefault();
      close();
      trigger?.focus();
      return;
    }
    if (next === undefined) return;
    e.preventDefault();
    keys[(next + keys.length) % keys.length]?.focus();
  }

  function walkCategories(e: KeyboardEvent): void {
    const keys = [...(catRail?.querySelectorAll<HTMLButtonElement>('.cat') ?? [])];
    const from = keys.indexOf(document.activeElement as HTMLButtonElement);
    const map: Record<string, number> = {
      ArrowDown: from + 1,
      ArrowRight: from + 1,
      ArrowUp: from - 1,
      ArrowLeft: from - 1,
      Home: 0,
      End: keys.length - 1,
    };
    const next = map[e.key];
    if (next === undefined || keys.length === 0) return;
    e.preventDefault();
    const target = keys[(next + keys.length) % keys.length];
    target?.focus();
  }

  function pressedElsewhere(e: PointerEvent): void {
    const on = e.target as Node;
    if (!popoverWorks && picking && !list?.contains(on) && !trigger?.contains(on)) close();
  }
</script>

<svelte:window onresize={() => picking && place()} onscrollcapture={() => picking && place()} onpointerdown={pressedElsewhere} />

{#if options.length > 0 && active}
  <div class="raster-picker" class:forms-mode={activeView === 'forms'}>
    <div class="picker-head">
      <div class="view-switch" role="group" aria-label={t('brush.box')}>
        <button
          class="view-tab"
          class:active={activeView === 'forms'}
          type="button"
          aria-pressed={activeView === 'forms'}
          onclick={() => onViewChange?.('forms')}
        >{t('brush.tab_forms')}</button>
        <button
          class="view-tab"
          class:active={activeView === 'settings'}
          type="button"
          aria-pressed={activeView === 'settings'}
          onclick={() => onViewChange?.('settings')}
        >
          <Icon name="sliders" size={16} />
          <span>{t('brush.tab_settings')}</span>
        </button>
      </div>

      <button
        class="plus-btn"
        type="button"
        bind:this={trigger}
        popovertarget={listId}
        aria-expanded={popoverWorks ? undefined : picking}
        aria-label={t('brush.more_actions')}
        title={t('brush.more_actions')}
        onclick={() => !popoverWorks && opened(!picking)}
      >
        <Icon name="plus" size={18} />
      </button>

      <div
        class="types"
        id={listId}
        popover
        class:fallback={!popoverWorks}
        class:open={!popoverWorks && picking}
        bind:this={list}
        style:left="{at.x}px"
        style:top="{at.y}px"
        style:max-height={at.room === null ? null : `${at.room}px`}
        onbeforetoggle={(e) => {
          if ((e as ToggleEvent).newState === 'open') requestAnimationFrame(place);
        }}
        ontoggle={(e) => opened((e as ToggleEvent).newState === 'open')}
      >
        {#if active.hostOp === 'dab'}
          <button
            class="type"
            type="button"
            onkeydown={walk}
            onfocusout={(e) => {
              const to = e.relatedTarget as Node | null;
              if (to && !list?.contains(to) && !trigger?.contains(to)) close();
            }}
            onclick={() => void duplicateActiveBrush()}
          >
            <span class="name">{t('brush.duplicate_as_user')}</span>
          </button>
        {/if}
        {#if activeIsCustom}
          <button
            class="type"
            type="button"
            onkeydown={walk}
            onfocusout={(e) => {
              const to = e.relatedTarget as Node | null;
              if (to && !list?.contains(to) && !trigger?.contains(to)) close();
            }}
            onclick={() => void renameBrush(active.id, active.label, active.hostOp === 'dab' ? active.revision : undefined, active.hostOp === 'dab' ? (active.recordToken ?? null) : undefined)}
          >
            <span class="name">{t('brush.rename')}</span>
          </button>
          <button
            class="type danger"
            type="button"
            onkeydown={walk}
            onfocusout={(e) => {
              const to = e.relatedTarget as Node | null;
              if (to && !list?.contains(to) && !trigger?.contains(to)) close();
            }}
            onclick={() => void deleteBrush(active.id, active.label, active.hostOp === 'dab' ? active.revision : undefined, active.hostOp === 'dab' ? (active.recordToken ?? null) : undefined)}
          >
            <span class="name">{t('brush.delete')}</span>
          </button>
        {/if}
        <button
          class="type"
          type="button"
          onkeydown={walk}
          onfocusout={(e) => {
            const to = e.relatedTarget as Node | null;
            if (to && !list?.contains(to) && !trigger?.contains(to)) close();
          }}
          onclick={() => openBrushManager('import')}
        >
          <span class="name">{t('brush.import_open')}</span>
        </button>
        <button
          class="type"
          type="button"
          onkeydown={walk}
          onfocusout={(e) => {
            const to = e.relatedTarget as Node | null;
            if (to && !list?.contains(to) && !trigger?.contains(to)) close();
          }}
          onclick={() => openBrushManager('catalog')}
        >
          <span class="name">{t('brush.catalog_open')}</span>
        </button>
        <button
          class="type"
          type="button"
          onkeydown={walk}
          onfocusout={(e) => {
            const to = e.relatedTarget as Node | null;
            if (to && !list?.contains(to) && !trigger?.contains(to)) close();
          }}
          onclick={() => openBrushManager('export')}
        >
          <span class="name">{t('brush.export_tab')}</span>
        </button>
      </div>
    </div>

    {#if activeView === 'forms'}
      <div class="search-row">
        <span class="search-icon" aria-hidden="true"><Icon name="search" size={16} /></span>
        <input
          class="search-input"
          type="search"
          bind:value={query}
          placeholder={t('brush.search_placeholder')}
          aria-label={t('brush.search_placeholder')}
        />
        {#if query.length > 0}
          <button
            class="search-clear"
            type="button"
            aria-label={t('brush.search_clear')}
            onclick={() => (query = '')}
          >
            <Icon name="x" size={16} />
          </button>
        {/if}
      </div>

      <div class="library-body">
        <div
          class="cats"
          class:dimmed={query.trim().length > 0}
          bind:this={catRail}
          role="group"
          aria-label={t('brush.raster_preset')}
        >
          {#each categories as cat (cat.id)}
            {@const isCatActive = query.trim().length === 0 && effectiveCategory === cat.id}
            <button
              class="cat"
              class:active={isCatActive}
              type="button"
              aria-pressed={isCatActive}
              onkeydown={walkCategories}
              onclick={() => {
                query = '';
                selectedCategory = cat.id;
                saveSelectedBrushCategory(cat.id);
              }}
            >
              <Icon name={cat.icon} size={16} />
              <span class="cat-label">{cat.label}</span>
            </button>
          {/each}
        </div>

        <div class="cards" bind:this={cardsEl}>
          {#if visibleForms.length === 0}
            <div class="empty-state">
              {#if query.trim().length > 0}
                <p>{t('brush.empty_search')}</p>
                <button class="empty-action" type="button" onclick={() => (query = '')}>
                  {t('brush.reset_search')}
                </button>
              {:else if effectiveCategory === 'recent'}
                <p>{t('brush.empty_recent')}</p>
              {:else}
                <p>{t('brush.empty_custom')}</p>
                <div class="empty-actions">
                  <button class="empty-action" type="button" onclick={() => openBrushManager('import')}>
                    {t('brush.import_open')}
                  </button>
                  <button class="empty-action" type="button" onclick={() => openBrushManager('catalog')}>
                    {t('brush.catalog_open')}
                  </button>
                </div>
              {/if}
            </div>
          {:else}
            {#snippet cardContent(form: RasterBrushForm, isSelected: boolean)}
              <span class="card-name">{form.label}</span>
              {#if form.entry.hostOp === 'dab'}
                {@const shouldRenderPreview = typeof IntersectionObserver === 'undefined' || isSelected || visiblePreviewIds.has(form.id)}
                {@const src = shouldRenderPreview ? dabPreviewSrc(form.entry.preset, isSelected) : null}
                {#if src}
                  <img
                    class="card-preview"
                    width={DAB_PREVIEW_WIDTH}
                    height={DAB_PREVIEW_HEIGHT}
                    src={src}
                    alt=""
                  />
                {:else}
                  <span class="card-preview card-preview-fallback" aria-hidden="true"></span>
                {/if}
              {:else}
                {@const shape = geometrySample(form.previewToolId)}
                <svg class="card-preview card-svg" viewBox="0 0 {PREVIEW_BOX.width} {PREVIEW_BOX.height}" aria-hidden="true">
                  <path
                    d={shape.d}
                    fill={shape.fill ? 'currentColor' : 'none'}
                    stroke={shape.fill ? 'none' : 'currentColor'}
                    stroke-width={shape.width}
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              {/if}
            {/snippet}

            {#each visibleForms as form (form.id)}
              {@const isSelected = activeFormId === form.id}
              {#if isCustomRasterBrushEntry(form.entry)}
                <div class="brush-card-row" class:active={isSelected} data-brush-id={form.id}>
                  <button
                    class="brush-card brush-card-main"
                    class:active={isSelected}
                    type="button"
                    aria-pressed={isSelected}
                    onclick={() => selectForm(form)}
                  >
                    {@render cardContent(form, isSelected)}
                  </button>
                  <div class="card-actions">
                    <button
                      class="card-act"
                      type="button"
                      aria-label={t('brush.rename_named', { name: form.label })}
                      title={t('brush.rename')}
                      onclick={() => void renameBrush(form.id, form.label, form.entry.hostOp === 'dab' ? form.entry.revision : undefined, form.entry.hostOp === 'dab' ? (form.entry.recordToken ?? null) : undefined)}
                    >
                      <Icon name="edit" size={16} />
                    </button>
                    <button
                      class="card-act danger"
                      type="button"
                      aria-label={t('brush.delete_named', { name: form.label })}
                      title={t('brush.delete')}
                      onclick={() => void deleteBrush(form.id, form.label, form.entry.hostOp === 'dab' ? form.entry.revision : undefined, form.entry.hostOp === 'dab' ? (form.entry.recordToken ?? null) : undefined)}
                    >
                      <Icon name="trash" size={16} />
                    </button>
                  </div>
                </div>
              {:else}
                <button
                  class="brush-card"
                  class:active={isSelected}
                  type="button"
                  aria-pressed={isSelected}
                  data-brush-id={form.id}
                  onclick={() => selectForm(form)}
                >
                  {@render cardContent(form, isSelected)}
                </button>
              {/if}
            {/each}
          {/if}
        </div>
      </div>
    {:else}
      <figure class="live-dab" aria-label={t('brush.dab_live_sample')}>
        <div class="live-head">
          <span class="live-name">{activeForm?.label ?? getRasterBrushLabel(active)}</span>
          {#if editor.hasDabOverrides}
            <button
              class="reset-btn"
              type="button"
              onclick={() => editor.resetDabOverrides()}
            >{t('brush.reset_overrides')}</button>
          {/if}
        </div>
        {#if liveDab}
          {@const liveSrc = dabPreviewSrc(liveDab, false)}
          {#if liveSrc}
            <img
              class="live-img"
              width={DAB_PREVIEW_WIDTH}
              height={DAB_PREVIEW_HEIGHT}
              src={liveSrc}
              alt=""
            />
          {/if}
        {:else if activeForm}
          {@const shape = geometrySample(activeForm.previewToolId, true)}
          {#if shape.d}
            <svg class="live-svg" viewBox="0 0 {PREVIEW_BOX.width} {PREVIEW_BOX.height}" aria-hidden="true">
              <path
                d={shape.d}
                fill={shape.fill ? 'currentColor' : 'none'}
                stroke={shape.fill ? 'none' : 'currentColor'}
                stroke-width={shape.width}
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          {/if}
        {/if}
      </figure>
    {/if}
  </div>
{/if}

{#if importDialogOpen}
  <BrushImportDialog
    {editor}
    initialTab={importDialogTab}
    onClose={() => (importDialogOpen = false)}
  />
{/if}

<style>
  .raster-picker {
    grid-column: 1 / -1;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    flex: none;
  }

  .raster-picker.forms-mode {
    flex: 1 1 auto;
    min-height: 0;
  }

  .picker-head {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .view-switch {
    flex: 1 1 auto;
    min-width: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 3px;
    border-radius: var(--r-pill);
    background: var(--well);
  }

  .view-tab {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 0;
    min-height: var(--key-h, 2.75rem);
    padding: 0 10px;
    border: none;
    border-radius: var(--r-pill);
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .view-tab:not(.active):hover {
      background: var(--sub);
      color: var(--ink);
    }
  }

  .view-tab.active {
    background: var(--accent);
    color: var(--canvas);
  }

  .plus-btn {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--key-h, 2.75rem);
    min-height: var(--key-h, 2.75rem);
    padding: 0;
    border: none;
    border-radius: var(--r-pill);
    background: var(--sub);
    color: var(--ink);
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .plus-btn:hover {
      background: var(--paper);
    }
  }

  .search-row {
    position: relative;
    display: flex;
    align-items: center;
    min-width: 0;
  }

  .search-icon {
    position: absolute;
    left: 12px;
    display: inline-flex;
    color: var(--ink-2);
    pointer-events: none;
  }

  .search-input {
    width: 100%;
    min-width: 0;
    min-height: var(--key-h, 2.75rem);
    box-sizing: border-box;
    padding: 0 38px 0 36px;
    border: none;
    border-radius: var(--r-pill);
    background: var(--paper);
    color: var(--ink);
    font: inherit;
    font-size: 0.84rem;
    transition: background-color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .search-input:hover {
      background: var(--sub);
    }
  }

  .search-input:focus {
    background: var(--canvas);
  }

  .search-input::placeholder {
    color: var(--ink-2);
  }

  .search-input::-webkit-search-cancel-button {
    -webkit-appearance: none;
    appearance: none;
  }

  .search-clear {
    position: absolute;
    right: 2px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--key-h, 2.75rem);
    min-height: var(--key-h, 2.75rem);
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--ink-2);
    cursor: pointer;
  }

  .library-body {
    display: grid;
    grid-template-columns: 7.25rem minmax(0, 1fr);
    gap: 6px;
    align-items: stretch;
    min-width: 0;
    flex: 1 1 auto;
    min-height: 0;
  }

  .cats {
    display: flex;
    flex-direction: column;
    gap: 3px;
    max-height: min(21rem, calc(var(--room, 100dvh) - 9.5rem));
    overflow-y: auto;
    overscroll-behavior: contain;
    min-width: 0;
    min-height: 0;
  }

  .cats.dimmed {
    opacity: 0.55;
  }

  .cat {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    min-height: var(--key-h, 2.75rem);
    padding: 0 8px;
    border: none;
    border-radius: var(--r-sm);
    background: var(--well);
    color: var(--ink-2);
    font: inherit;
    font-size: 0.8rem;
    font-weight: 600;
    text-align: left;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .cat:not(.active):hover {
      background: var(--sub);
      color: var(--ink);
    }
  }

  .cat.active {
    background: var(--accent);
    color: var(--canvas);
  }

  .cat-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cards {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: min(21rem, calc(var(--room, 100dvh) - 9.5rem));
    overflow-y: auto;
    overscroll-behavior: contain;
    min-width: 0;
    min-height: 0;
    padding-right: 2px;
  }

  .brush-card {
    flex: none;
    display: grid;
    gap: 1px;
    align-content: center;
    min-width: 0;
    min-height: 3.05rem;
    padding: 4px 10px;
    border: none;
    border-radius: var(--r-sm);
    background: var(--well);
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .brush-card:not(.active):hover {
      background: var(--sub);
    }
  }

  .brush-card.active {
    background: var(--accent);
    color: var(--canvas);
  }

  .brush-card-row {
    flex: none;
    display: flex;
    align-items: stretch;
    min-width: 0;
    min-height: 3.05rem;
    border-radius: var(--r-sm);
    background: var(--well);
    color: var(--ink);
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .brush-card-row:not(.active):hover {
      background: var(--sub);
    }
  }

  .brush-card-row.active {
    background: var(--accent);
    color: var(--canvas);
  }

  .brush-card.brush-card-main,
  .brush-card.brush-card-main.active {
    flex: 1 1 auto;
    min-width: 0;
    padding: 4px 4px 4px 10px;
    background: transparent;
    color: inherit;
  }

  @media (hover: hover) {
    .brush-card.brush-card-main:not(.active):hover {
      background: transparent;
    }
  }

  .card-actions {
    flex: none;
    display: flex;
    align-items: center;
    padding-right: 2px;
  }

  .card-act {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--key-h, 2.75rem);
    min-height: var(--key-h, 2.75rem);
    padding: 0;
    border: none;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--ink-2);
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }

  .card-act.danger {
    color: var(--accent-ink);
  }

  .brush-card-row.active .card-act,
  .brush-card-row.active .card-act.danger {
    color: var(--canvas);
  }

  @media (hover: hover) {
    .card-act:hover {
      background: var(--paper);
      color: var(--ink);
    }
    .card-act.danger:hover {
      background: var(--paper);
      color: var(--accent-ink);
    }
    .brush-card-row.active .card-act:hover,
    .brush-card-row.active .card-act.danger:hover {
      background: var(--accent-ink);
      color: var(--canvas);
    }
  }

  .card-name {
    min-width: 0;
    font-size: 0.78rem;
    font-weight: 600;
    line-height: 1.15;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .card-preview {
    display: block;
    width: 100%;
    height: 1.5rem;
    object-fit: contain;
    pointer-events: none;
  }

  .card-svg {
    color: currentColor;
    overflow: visible;
  }

  .empty-state {
    display: grid;
    gap: 8px;
    padding: 14px 10px;
    border-radius: var(--r-md);
    background: var(--well);
    color: var(--ink-2);
    font-size: 0.84rem;
    line-height: 1.35;
  }

  .empty-state p {
    margin: 0;
  }

  .empty-actions {
    display: grid;
    gap: 6px;
  }

  .empty-action {
    min-height: var(--key-h, 2.75rem);
    padding: 0 12px;
    border: none;
    border-radius: var(--r-pill);
    background: var(--sub);
    color: var(--ink);
    font: inherit;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .empty-action:hover {
      background: var(--paper);
    }
  }

  .live-dab {
    display: grid;
    gap: 2px;
    margin: 0;
    padding: 6px 10px;
    border-radius: var(--r-md);
    background: var(--well);
    color: var(--ink);
  }

  .live-head {
    position: relative;
    display: flex;
    align-items: center;
    min-height: 1.5rem;
    min-width: 0;
  }

  .live-name {
    min-width: 0;
    padding-right: 5.5rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.82rem;
    font-weight: 700;
    color: var(--ink-2);
  }

  .reset-btn {
    position: absolute;
    right: -4px;
    top: 50%;
    transform: translateY(-50%);
    min-height: var(--key-h, 2.75rem);
    margin: 0;
    padding: 0 10px;
    border: none;
    border-radius: var(--r-pill);
    background: transparent;
    color: var(--accent-ink);
    font: inherit;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .reset-btn:hover {
      background: var(--sub);
    }
  }

  .live-img,
  .live-svg {
    display: block;
    width: 100%;
    height: 1.75rem;
    object-fit: contain;
  }

  .live-svg {
    color: var(--ink);
    overflow: visible;
  }

  .types {
    position: fixed;
    margin: 0;
    width: 210px;
    max-width: calc(100% - 16px);
    max-height: calc(100% - 16px);
    overflow-y: auto;
    padding: 6px;
    border: none;
    border-radius: var(--r-md);
    background: var(--canvas);
    box-shadow: var(--shadow-menu);
    --pop-from: 0px;
    animation: studio-pop var(--dur-enter) var(--ease-out);
  }

  .types:popover-open {
    display: grid;
    gap: 4px;
  }

  .types.fallback {
    display: none;
    z-index: var(--z-menu);
  }

  .types.fallback.open {
    display: grid;
    gap: 4px;
  }

  .type {
    display: grid;
    align-content: center;
    min-height: var(--key-h, 2.75rem);
    padding: 6px 10px;
    border: none;
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
    font-size: 0.88rem;
    text-align: left;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out);
  }

  @media (hover: hover) {
    .type:hover {
      background: var(--paper);
    }
  }

  .type .name {
    font-weight: 600;
  }

  .type.danger {
    color: var(--accent-ink);
  }

  .view-tab:focus-visible,
  .plus-btn:focus-visible,
  .search-input:focus-visible,
  .search-clear:focus-visible,
  .cat:focus-visible,
  .brush-card:focus-visible,
  .card-act:focus-visible,
  .empty-action:focus-visible,
  .reset-btn:focus-visible,
  .type:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }

  .brush-card-row.active .brush-card-main:focus-visible,
  .brush-card-row.active .card-act:focus-visible {
    outline-color: var(--canvas);
    outline-offset: -3px;
  }

  @media (forced-colors: active) {
    .search-input {
      border: 1px solid CanvasText;
    }
    .view-tab.active,
    .cat.active,
    .brush-card.active,
    .brush-card-row.active {
      background: Highlight;
      color: HighlightText;
    }
    .card-svg,
    .live-svg {
      color: CanvasText;
    }
  }

  /* Inside fixed-height pop-plate, cats & cards fill available height and scroll independently */
  :global(.studio .pop-plate) .cats,
  :global(.studio .pop-plate) .cards {
    max-height: none;
  }

  /* Narrow docked sidebar or phone: stack category chips horizontally above the stroke list */
  :global(:where(.studio > aside > .box)) .library-body,
  :global(:where(.studio.phone)) .library-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    gap: 6px;
  }

  :global(:where(.studio > aside > .box)) .cats,
  :global(:where(.studio.phone)) .cats {
    display: flex;
    flex-direction: row;
    flex-wrap: nowrap;
    overflow-x: auto;
    overflow-y: hidden;
    max-height: none;
    padding-bottom: 2px;
  }

  :global(:where(.studio > aside > .box)) .cat,
  :global(:where(.studio.phone)) .cat {
    flex: none;
  }

  :global(:where(.studio.phone)) .cards {
    gap: 3px;
  }

  :global(:where(.studio > aside > .box)) .cards {
    max-height: min(15rem, calc(var(--room, 100dvh) - 12.5rem));
  }

  @media (max-width: 26rem) {
    .library-body {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr);
      gap: 6px;
    }
    .cats {
      display: flex;
      flex-direction: row;
      flex-wrap: nowrap;
      overflow-x: auto;
      overflow-y: hidden;
      max-height: none;
      padding-bottom: 2px;
    }
    .cat {
      flex: none;
    }
  }
</style>
