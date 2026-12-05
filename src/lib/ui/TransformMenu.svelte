<script lang="ts">
  /**
   * The reference transform window (toonio.bundle.js `Lasso`): one numeric
   * field per parameter, the two mirrors, the width checkbox, a step back and
   * forth inside the session, and apply / cancel.
   *
   * Every control writes through the state, which is also where the hotkeys
   * and the canvas handles land — so the fields and the drag never disagree.
   */
  import type { EditorState } from './editor-state.svelte';
  import Icon from './Icon.svelte';
  import { draggable } from './draggable';
  import { t } from '../i18n';
  import { scaleFromField, withRotation } from '../tools/lasso';
  import { FIXED_POINT_SCALE } from '../format/constants';

  let { editor, docked }: { editor: EditorState; docked?: 'bottom' | 'side' } = $props();

  const session = $derived(editor.transform?.session);
  const selectionLoading = $derived(editor.rasterSelectionLoading);

  /**
   * A field edit is an absolute value, not a step — it replaces that one axis.
   * An emptied field, or a lone "-" on the way to a negative one, is NaN and
   * writes nothing: read as 0 it threw the selection to the edge.
   *
   * A number typed key by key is one step of the session, not one per key:
   * the field being typed into replaces its own step until it is left
   * (`change`). A spinner click is an input and a change, so a step each.
   */
  type Field = 'dx' | 'dy' | 'rotate' | 'scaleX' | 'scaleY' | 'originX' | 'originY';
  let typing: Field | null = null;
  function set(field: Field, value: number): void {
    if (session && Number.isFinite(value)) {
      // Only a value that was filed began the step the next key replaces.
      const next = field === 'rotate' ? withRotation(session, value) : { ...session, [field]: value };
      if (editor.setTransform(next, typing === field)) {
        typing = field;
      }
    }
  }

  /**
   * On a small screen the window sits under the canvas, in the same column,
   * and the whole of it took the stage from the selection it transforms.
   * There the fingers do the work and the numbers wait folded; the studio's
   * step at opening decides (small-screen.ts, not a width query — a phone
   * lying down is wider than one), the reader's toggle after that.
   */
  function foldOnSmallScreen(details: HTMLDetailsElement): void {
    details.open = !details.closest('.studio.compact');
  }

  /** Scales are typed as percentages, the way the reference window shows them. */
  function percent(value: number): number {
    return Math.round(value * 1000) / 10;
  }

  /**
   * An emptied field wrote nothing and stayed empty while the selection kept
   * its number: left, it shows that number again. The field is the one whose
   * id matches, so the value is read from the same place the markup reads it.
   */
  function restore(e: Event): void {
    typing = null;
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.type !== 'number' || Number.isFinite(input.valueAsNumber) || !session) {
      return;
    }
    const shown: Record<string, number> = {
      'tf-dx': Math.round(session.dx / FIXED_POINT_SCALE),
      'tf-dy': Math.round(session.dy / FIXED_POINT_SCALE),
      'tf-rotate': Math.round(session.rotate),
      'tf-origin-x': Math.round((session.originX ?? 0) / FIXED_POINT_SCALE),
      'tf-origin-y': Math.round((session.originY ?? 0) / FIXED_POINT_SCALE),
      'tf-scale-x': percent(session.scaleX),
      'tf-scale-y': percent(session.scaleY),
    };
    if (input.id in shown) {
      input.value = String(shown[input.id]);
    }
  }

  /**
   * Apply, cancel or Esc pressed inside the window unmounts the control that
   * had the focus, and it fell to <body>: the next Tab began at the top of
   * the page. It goes to the key of the tool in hand instead — the lasso,
   * which is where the selection was opened from.
   */
  function keepFocus(node: HTMLElement): () => void {
    let inside = false;
    const enter = () => (inside = true);
    // Only a move to somewhere else counts. Chrome sends a focusout for the
    // control it removes as well, the window still in the page: whether it
    // was a removal is known only once the removal is over.
    const leave = (e: FocusEvent) => {
      if (node.contains(e.relatedTarget as Node | null)) return;
      queueMicrotask(() => {
        if (node.isConnected) inside = false;
      });
    };
    node.addEventListener('focusin', enter);
    node.addEventListener('focusout', leave);
    return () => {
      node.removeEventListener('focusin', enter);
      node.removeEventListener('focusout', leave);
      if (!inside) return;
      queueMicrotask(() => {
        const active = document.activeElement;
        if (!active || active === document.body) {
          document.querySelector<HTMLElement>(`[data-tool="${CSS.escape(editor.tool)}"]`)?.focus();
        }
      });
    };
  }
</script>

{#if session}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="transform-menu"
    class:docked={!!docked}
    class:bottom={docked === 'bottom'}
    role="group"
    aria-label={t('transform.title')}
    use:draggable={docked ? undefined : 'transform'}
    {@attach keepFocus}
    onkeydown={(e) => {
      // Escape inside the fields still cancels (WCAG 2.1.2: no keyboard trap).
      if (e.key === 'Escape') {
        e.stopPropagation();
        editor.cancelTransform();
      }
    }}
  >
    <div class="menu-body">
      <p class="title" data-drag-handle={docked ? undefined : ''}>{t('transform.title')}</p>
      <details class="numbers" inert={selectionLoading} {@attach foldOnSmallScreen}>
        <summary>{t('transform.numbers')}<Icon name="chevron-down" size={16} /></summary>
        <div class="fields" onchange={restore} onfocusout={() => (typing = null)}>
          <span class="axis first-axis" aria-hidden="true">X</span>
          <span class="axis" aria-hidden="true">Y</span>

          <span class="field-label">{t('transform.move')}</span>
          <input id="tf-dx" type="number" step="1" aria-label={t('transform.move') + ' X'} value={Math.round(session.dx / FIXED_POINT_SCALE)} oninput={(e) => set('dx', e.currentTarget.valueAsNumber * FIXED_POINT_SCALE)} />
          <input id="tf-dy" type="number" step="1" aria-label={t('transform.move') + ' Y'} value={Math.round(session.dy / FIXED_POINT_SCALE)} oninput={(e) => set('dy', e.currentTarget.valueAsNumber * FIXED_POINT_SCALE)} />

          <span class="field-label">{t('transform.origin')}</span>
          <input id="tf-origin-x" type="number" step="1" aria-label={t('transform.origin') + ' X'} value={Math.round((session.originX ?? 0) / FIXED_POINT_SCALE)} oninput={(e) => set('originX', e.currentTarget.valueAsNumber * FIXED_POINT_SCALE)} />
          <input id="tf-origin-y" type="number" step="1" aria-label={t('transform.origin') + ' Y'} value={Math.round((session.originY ?? 0) / FIXED_POINT_SCALE)} oninput={(e) => set('originY', e.currentTarget.valueAsNumber * FIXED_POINT_SCALE)} />

          <span class="field-label">{t('transform.scale')}</span>
          <input id="tf-scale-x" type="number" step="10" aria-label={t('transform.scale_x')} value={percent(session.scaleX)} oninput={(e) => set('scaleX', scaleFromField(e.currentTarget.valueAsNumber))} />
          <input id="tf-scale-y" type="number" step="10" aria-label={t('transform.scale_y')} value={percent(session.scaleY)} oninput={(e) => set('scaleY', scaleFromField(e.currentTarget.valueAsNumber))} />

          <label class="field-label" for="tf-rotate">{t('transform.rotate')}</label>
          <input id="tf-rotate" class="angle" type="number" step="1" value={Math.round(session.rotate)} oninput={(e) => set('rotate', e.currentTarget.valueAsNumber)} />
        </div>
        {#if !editor.transform?.raster}
          <label class="check">
            <input
              type="checkbox"
              checked={editor.transformWidthWithScale}
              onchange={(e) => editor.setTransformWidthWithScale(e.currentTarget.checked)}
            />
            {t('transform.width_with_scale')}
          </label>
        {/if}
      </details>

      <div class="actions">
        {#if editor.tool === 'loop' && editor.transform?.outline}
          <div class="row" role="group" aria-label={t('tool.selection.adjust')} aria-busy={selectionLoading}>
            {#each ['add', 'subtract'] as const as operation (operation)}
              {@const label = t(`tool.selection.${operation}`)}
              {@const shortcut = operation === 'add' ? 'Shift' : 'Ctrl / Cmd'}
              <button
                class="key"
                class:active={editor.lassoOperation === operation}
                aria-pressed={editor.lassoOperation === operation}
                aria-label={label}
                title={t('tool.selection.adjust_title', { label, shortcut })}
                disabled={!editor.canAdjustLasso}
                onkeydown={(e) => {
                  if (e.key === 'Enter' || e.code === 'Space') e.stopPropagation();
                }}
                onclick={() => editor.toggleLassoOperation(operation)}
              >{t(`tool.selection.${operation}_short`)}</button>
            {/each}
          </div>
        {/if}
        <div class="row">
          <button class="key icon" disabled={selectionLoading} onclick={() => editor.mirrorTransform('horizontal')} aria-keyshortcuts={editor.keyAria('mirror-h')} aria-label={editor.keyHint(t('transform.flip_h'), 'mirror-h')} title={editor.keyHint(t('transform.flip_h'), 'mirror-h')}><Icon name="flip-h" /></button>
          <button class="key icon" disabled={selectionLoading} onclick={() => editor.mirrorTransform('vertical')} aria-keyshortcuts={editor.keyAria('mirror-v')} aria-label={editor.keyHint(t('transform.flip_v'), 'mirror-v')} title={editor.keyHint(t('transform.flip_v'), 'mirror-v')}><Icon name="flip-v" /></button>
          <button class="key icon step" disabled={selectionLoading} onclick={() => editor.undoTransform()} aria-disabled={!editor.canUndoTransform} aria-keyshortcuts={editor.keyAria('undo')} aria-label={editor.keyHint(t('transform.undo'), 'undo')} title={editor.keyHint(t('transform.undo'), 'undo')}><Icon name="undo" /></button>
          <button class="key icon step" disabled={selectionLoading} onclick={() => editor.redoTransform()} aria-disabled={!editor.canRedoTransform} aria-keyshortcuts={editor.keyAria('redo')} aria-label={editor.keyHint(t('transform.redo'), 'redo')} title={editor.keyHint(t('transform.redo'), 'redo')}><Icon name="redo" /></button>
        </div>

        <!-- The selection's own clipboard, for a hand with no keyboard. -->
        <div class="row">
          <button class="key icon" disabled={selectionLoading} onclick={() => editor.copySelected()} aria-keyshortcuts={editor.keyAria('copy')} aria-label={t('transform.copy')} title={editor.keyHint(t('transform.copy'), 'copy')}><Icon name="copy" /></button>
          <button class="key icon" onclick={() => editor.pasteSelection()} disabled={selectionLoading || !editor.canPasteArtwork} aria-keyshortcuts={editor.keyAria('paste')} aria-label={t('transform.paste')} title={editor.keyHint(t('transform.paste'), 'paste')}><Icon name="paste" /></button>
          <button class="key icon" disabled={selectionLoading} onclick={() => editor.deleteSelected()} aria-keyshortcuts={editor.keyAria('delete-frame')} aria-label={t('transform.delete')} title={editor.keyHint(t('transform.delete'), 'delete-frame')}><Icon name="trash" /></button>
        </div>
      </div>
    </div>

    <div class="row end">
      <button class="key primary" onclick={() => editor.commitTransform()} disabled={selectionLoading} aria-label={t('transform.apply_label')}>{t('transform.apply')}</button>
      <button class="key" onclick={() => editor.cancelTransform()} aria-label={t('transform.cancel_label')}>{t('transform.cancel')}</button>
    </div>
  </div>
{/if}

<style>
  .title {
    margin: 0;
    font-weight: 600;
    /* One long word: on the same phone it was cut at «Трансформ». */
    overflow-wrap: anywhere;
    -webkit-user-select: none;
    user-select: none;
  }
  .title[data-drag-handle] {
    cursor: move;
    touch-action: none;
  }
  .transform-menu {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.6rem;
    border: none;
    border-radius: var(--r-md);
    /* Paper, as every window over the stage (DESIGN §4): white on the white
       sheet had no edge to be seen by. */
    background: var(--paper);
    font-size: 0.8125rem;
    /* The window scrolls, not the column that holds it: the holder is shorter
       than the window at 1024×768 and on a phone lying down, and dragged out
       of it the window has only the screen to end at. The floor keeps the
       title and the last row when another tool window shares the column. */
    min-height: 7.5rem;
    max-height: 100dvh;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--edge) transparent;
    /* For the fields, which stack where the window is narrow. */
    container: transform / inline-size;
  }
  .transform-menu.docked {
    flex: 1;
    min-width: 0;
    min-height: 0;
    max-height: none;
    border-radius: var(--r-lg);
    overflow: hidden;
  }
  .menu-body {
    display: contents;
  }
  .docked .menu-body {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-height: 0;
    margin-inline: -0.375rem;
    padding: 0.25rem 0.375rem;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--edge) transparent;
  }
  @supports selector(:has(*)) {
    @container transform (width >= 19rem) {
      .bottom .menu-body:has(.numbers:not([open])) {
        display: grid;
        grid-template-columns: 1fr auto;
        align-items: center;
      }
      .bottom .menu-body .actions {
        grid-column: 1 / -1;
      }
      .bottom .numbers summary {
        gap: 0.4rem;
      }
    }
  }
  /* A row of the window's own height, like its keys: it is pressed too. */
  summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: var(--key-h, 2.75rem);
    list-style: none;
    cursor: pointer;
  }
  /* Flex already took the marker away; the chevron says it folds instead. */
  summary::-webkit-details-marker {
    display: none;
  }
  .numbers[open] summary :global(svg) {
    transform: rotate(180deg);
  }
  .numbers[open] summary {
    margin-bottom: 0.3rem;
  }
  .fields {
    display: grid;
    grid-template-columns: auto repeat(2, minmax(0, 1fr));
    align-items: center;
    gap: 0.25rem 0.375rem;
  }
  .axis {
    color: var(--text-2);
    font-weight: 600;
    text-align: center;
  }
  .first-axis {
    grid-column: 2;
  }
  .angle {
    grid-column: 2 / -1;
  }
  /* At narrow widths leave both inputs the full row beneath their label. */
  @container transform (width < 10rem) {
    .fields {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    }
    .first-axis {
      grid-column: 1;
    }
    .field-label,
    .angle {
      grid-column: 1 / -1;
    }
  }
  input[type='number'] {
    width: 100%;
    min-width: 0;
    min-height: var(--key-h, 2.75rem);
    padding: 0 0.375rem;
    /* The boundary of a control, not a divider: white field on a white plate
       drawn with the hairline is 1.36:1, where 1.4.11 asks three. */
    border: 1px solid var(--edge);
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: inherit;
    font: inherit;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }
  .actions {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .bottom .actions {
    flex-flow: row wrap;
  }
  .bottom .actions .row {
    flex: 1 0 auto;
  }
  .row {
    display: flex;
    gap: 0.35rem;
  }
  .row .key {
    flex: 1;
    /* The product's floor, not the standard's. 2.5.8 asks 24 and this asked 24;
       DESIGN §5 asks 44 of everything outside the montage grid, and a floating
       transform window is outside it. A standard is a floor under a floor. */
    min-height: var(--key-h, 2.75rem);
  }
  /* Four 88 px keys at 200 % text do not fit a phone's 168 px window:
     unwrapped, the window scrolled sideways. (The desktop's 13rem squeezes
     its four into one row, as before.) */
  @container transform (width < 10rem) {
    .row {
      flex-wrap: wrap;
    }
    /* «Применить» is 99 px there and the key's own padding left it 85. */
    .row .key {
      padding-inline: 0.3rem;
    }
    /* «трансформации» in the label is wider than the line beside the box. */
    .check {
      overflow-wrap: anywhere;
    }
  }
  /* «Применить» and «Отмена» end the mode, so they never scroll away: the
     row stands at the window's bottom edge over whatever runs under it, on
     the window's own tone and out to its sides. */
  .row.end {
    position: sticky;
    /* Sticky stops at the scroller's padding, not its edge: at 0 the row
       stood 0.6rem up and the keys under it showed in the strip below. */
    bottom: -0.6rem;
    margin: -0.3rem -0.6rem -0.6rem;
    padding: 0.3rem 0.6rem 0.6rem;
    background: var(--paper);
  }
  .docked .row.end {
    position: static;
    flex: none;
    flex-wrap: wrap;
    margin: 0;
    padding: 0;
  }
  .docked .row.end .key {
    flex-basis: max-content;
    height: auto;
    padding-block: 0.25rem;
    overflow-wrap: anywhere;
  }
  /* The same for the session's step keys: at the first or the last step
     they keep the focus (a step with none left does nothing by itself). */
  .row .step[aria-disabled='true'] {
    opacity: 0.4;
    cursor: default;
  }
  /* The whole label is the target, a key tall: the box alone is 13 px. */
  .check {
    display: flex;
    align-items: center;
    min-height: var(--key-h, 2.75rem);
    gap: 0.4rem;
    line-height: 1.25;
  }
</style>
