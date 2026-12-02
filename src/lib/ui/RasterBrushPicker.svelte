<script lang="ts">
  import { tick } from 'svelte';
  import BrushImportDialog from './BrushImportDialog.svelte';
  import type { BrushManagerTab } from './brush-pack-catalog-ui';
  import Icon from './Icon.svelte';
  import type { EditorState } from './editor-state.svelte';
  import { t } from '../i18n';

  let { editor }: { editor: EditorState } = $props();

  const listId = $props.id();
  let list = $state<HTMLDivElement | null>(null);
  let trigger = $state<HTMLButtonElement | null>(null);
  let picking = $state(false);
  let at = $state<{ x: number; y: number; room: number | null }>({ x: 0, y: 0, room: null });
  let importDialogOpen = $state(false);
  let importDialogTab = $state<BrushManagerTab>('import');

  function openBrushManager(tab: BrushManagerTab): void {
    close();
    importDialogTab = tab;
    importDialogOpen = true;
  }

  async function duplicateActiveBrush(): Promise<void> {
    if (!active || active.hostOp !== 'dab') return;
    close();
    await editor.duplicateRasterBrushAsUser(active.id);
  }

  const options = $derived(editor.rasterBrushList);
  const active = $derived(editor.activeRasterBrush);

  const popoverWorks = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;

  function place(): void {
    if (!list || !trigger) return;
    const anchor = trigger.getBoundingClientRect();
    list.style.width = `${Math.max(anchor.width, 200)}px`;
    const box = list.getBoundingClientRect();
    const tall = list.scrollHeight;
    const below = anchor.bottom + 4;
    const under = window.innerHeight - 8 - below;
    const over = anchor.top - 4 - 8;
    const up = tall > under && over > under;
    const room = up ? over : under;
    const x = Math.max(8, Math.min(anchor.left, window.innerWidth - box.width - 8));
    if (room < 120) at = { x, y: 8, room: null };
    else at = { x, y: up ? anchor.top - 4 - Math.min(tall, over) : below, room };
  }

  async function opened(open: boolean): Promise<void> {
    picking = open;
    if (!open) return;
    if (!popoverWorks) await tick();
    place();
    list?.querySelector<HTMLButtonElement>('.type.active')?.focus();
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

  function pressedElsewhere(e: PointerEvent): void {
    const on = e.target as Node;
    if (!popoverWorks && picking && !list?.contains(on) && !trigger?.contains(on)) close();
  }
</script>

<svelte:window onresize={() => picking && place()} onscrollcapture={() => picking && place()} onpointerdown={pressedElsewhere} />

{#if options.length > 0 && active}
  <h2 class="type-title">{t('brush.raster_preset')}</h2>
  <button
    class="trigger"
    type="button"
    bind:this={trigger}
    popovertarget={listId}
    aria-expanded={popoverWorks ? undefined : picking}
    aria-label={t('brush.raster_preset_of', { label: active.label })}
    onclick={() => !popoverWorks && opened(!picking)}
  >
    <span class="name">{active.label}</span>
    <span class="caret"><Icon name={picking ? 'chevron-up' : 'chevron-down'} /></span>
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
    {#each options as option (option.id)}
      <button
        class="type"
        type="button"
        class:active={active.id === option.id}
        aria-pressed={active.id === option.id}
        onkeydown={walk}
        onfocusout={(e) => {
          const to = e.relatedTarget as Node | null;
          if (to && !list?.contains(to) && !trigger?.contains(to)) close();
        }}
        onclick={() => {
          editor.setRasterBrush(option.id);
          close();
        }}
      >
        <span class="name">{option.label}</span>
        {#if option.hostOp === 'dab'}
          <span class="hint">{option.preset.paint.mode === 'wash' ? t('brush.dab_mode_wash') : t('brush.dab_mode_buildup')}</span>
        {/if}
      </button>
    {/each}
    <div class="picker-actions">
      {#if active.hostOp === 'dab'}
        <button
          class="type action"
          type="button"
          onkeydown={walk}
          onclick={() => void duplicateActiveBrush()}
        >
          <span class="name">{t('brush.duplicate_as_user')}</span>
        </button>
      {/if}
      <button
        class="type action"
        type="button"
        onkeydown={walk}
        onclick={() => openBrushManager('catalog')}
      >
        <span class="name">{t('brush.catalog_open')}</span>
      </button>
      <button
        class="type action"
        type="button"
        onkeydown={walk}
        onclick={() => openBrushManager('import')}
      >
        <span class="name">{t('brush.import_open')}</span>
      </button>
      <button
        class="type action"
        type="button"
        onkeydown={walk}
        onclick={() => openBrushManager('export')}
      >
        <span class="name">{t('brush.export_tab')}</span>
      </button>
    </div>
  </div>
  <button
    class="import-btn"
    type="button"
    onclick={() => openBrushManager('import')}
  >{t('brush.import_open')}</button>
{/if}

{#if importDialogOpen}
  <BrushImportDialog
    {editor}
    initialTab={importDialogTab}
    onClose={() => (importDialogOpen = false)}
  />
{/if}

<style>
  .type-title {
    grid-column: 1 / 3;
    margin: 0;
    text-align: start;
    font-size: 1rem;
    font-weight: 400;
    color: var(--ink-2);
  }
  .trigger {
    grid-column: 1 / 3;
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    min-height: var(--key-h, 2.75rem);
    padding: 0 8px;
    border: none;
    border-radius: var(--r-sm);
    background: var(--sub);
    color: var(--ink);
    font: inherit;
    cursor: pointer;
  }
  .trigger .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .caret {
    margin-left: auto;
    display: flex;
    color: var(--ink-2);
  }
  .types {
    position: fixed;
    margin: 0;
    width: 240px;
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
    gap: 2px;
    min-height: var(--key-h, 2.75rem);
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out);
  }
  @media (hover: hover) {
    .type:hover {
      background: var(--paper);
    }
  }
  .type.active {
    border-color: var(--accent);
  }
  .type .name {
    font-weight: 600;
  }
  .type.active .name {
    color: var(--accent-ink);
  }
  .hint {
    font-size: 0.75rem;
    color: var(--ink-2);
  }
  .trigger:focus-visible,
  .type:focus-visible,
  .import-btn:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  .picker-actions {
    display: grid;
    gap: 4px;
    margin-top: 4px;
    padding-top: 4px;
    border-top: 1px solid var(--hairline);
  }
  .import-btn {
    grid-column: 1 / -1;
    min-height: var(--key-h, 2.75rem);
    padding: 0 10px;
    border: 1px solid var(--edge);
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    text-align: center;
  }
  @media (hover: hover) {
    .import-btn:hover {
      background: var(--paper);
    }
  }
</style>
