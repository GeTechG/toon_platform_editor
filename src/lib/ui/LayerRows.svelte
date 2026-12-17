<script lang="ts">
  // The layer list itself, in the reference's shape: an «+ Слой» header over
  // rows of eye · name · ⇕ · ×, every control acting on its own row. The
  // timeline's own column renders it. Layers are stored bottom-up and
  // shown top-down (topmost row first) — the order you see on the canvas.
  // A row shows the layer's stored name, or its position when it has none,
  // so moving an unnamed layer renumbers its row. The colour tag is a display
  // aid — six of them, picked per layer, never written to the document.
  import { flushSync, onDestroy, tick, untrack } from 'svelte';
  import { MAX_FRAMES, MAX_LAYER_NAME, MAX_LAYERS } from '../format/constants';
  import { nextKeyframeTick, prevKeyframeTick } from '../model/keyframes';
  import { budgetLabel } from './format-limit';
  import type { EditorState } from './editor-state.svelte';
  import type { Layer } from '../format/types';
  import { dragTargetIndex, layerGridStep } from './frame-selection';
  import { rowHeight, rowHeightCss } from './thumb-size';
  import Icon from './Icon.svelte';
  import PopKey from './PopKey.svelte';
  import Dropdown from './Dropdown.svelte';
  import { BLEND_MODES, type BlendMode } from '../format/types';
  import { createLostRelease, mainUp } from './lost-release';
  import { formatPercent, t } from '../i18n';

  // No thumbnail per row: the timeline beside it already shows every cell.
  let { editor }: { editor: EditorState } = $props();

  /**
   * Row height in px — one number for the whole list, so a drag converts
   * travel into whole rows. In the studio the rows line up with the timeline's
   * cells, so both follow the frame the canvas asks for.
   */
  const ROW_HEIGHT = $derived(rowHeight(editor.doc));
  /** Distance from a list edge, in px, where the list auto-scrolls during a drag. */
  const AUTOSCROLL_EDGE = 32;

  let listEl: HTMLDivElement;
  /** Position announcement for assistive technologies after a keyboard move. */
  let announcement = $state('');

  // Rows top-down: row 0 is the topmost layer. Layer index = count - 1 - row.
  const rows = $derived(
    editor.doc.layers.map((_, index) => editor.doc.layers.length - 1 - index),
  );
  // The layer that has just come fades in, as its row of cells does
  // (Timeline). By the count growing by one: the list itself, built on load
  // or when the panel is moved, stands still.
  // Raw: a proxy of the layer would never equal the layer it stands for.
  let arrived = $state.raw<Layer | null>(null);
  let counted = -1;
  $effect(() => {
    const now = editor.doc.layers.length;
    if (counted >= 0 && now === counted + 1 && !editor.playing) {
      arrived = untrack(() => editor.doc.layers[editor.activeLayer]);
    }
    counted = now;
  });
  const canAdd = $derived(editor.doc.layers.length < MAX_LAYERS);
  const addDisabled = $derived(!canAdd || editor.playing);
  const budget = $derived(budgetLabel(editor.budgetShare));
  const canRemove = $derived(editor.doc.layers.length > 1);

  // --- One Tab stop ---------------------------------------------------------
  // The list is a layout grid (WAI-ARIA APG): only one control of it is in the
  // Tab order — the active layer's, in the column the arrows last left — so
  // twenty layers are one stop, not eighty. ↑/↓ pick a layer, ←/→ walk the
  // row's eye · tag · name · bin, Home/End the top and the bottom layer.
  const NAME_COL = 2;
  let col = $state(NAME_COL);
  /** Columns a row can focus: the bin is disabled, so unreachable, on the last layer. */
  const cols = $derived(canRemove ? 5 : 4);
  const SETTINGS_COL = 3;
  const BIN_COL = 4;

  // --- Settings -------------------------------------------------------------
  // The layer's look and its lock behind one key, the letter of its blend mode
  // as Procreate has it (layer-settings): pressed, a white box under the key.
  /** The modes in the order the list shows them: normal, then darken, lighten, contrast, difference, colour. */
  const blendOptions = $derived(
    (['normal', ...BLEND_MODES] as const).map((mode) => ({ value: mode as BlendMode | 'normal', label: t(`layer.blend_name.${mode}`) })),
  );

  /**
   * Inside one drag of the opacity slider: every value after the first folds
   * into the same step of undo. `change` ends the drag; a key's step is a
   * drag of its own (it fires both).
   */
  let sliding = false;

  function blendOf(layerIndex: number): BlendMode | 'normal' {
    return editor.doc.layers[layerIndex]?.blend ?? 'normal';
  }

  function opacityOf(layerIndex: number): number {
    return editor.doc.layers[layerIndex]?.opacity ?? 100;
  }

  /** The key's name: the layer, its mode and how strongly it shows. */
  function settingsLabel(layerIndex: number): string {
    const name = t('layer.settings', {
      name: editor.layerLabel(layerIndex),
      blend: t(`layer.blend_name.${blendOf(layerIndex)}`),
      opacity: formatPercent(opacityOf(layerIndex) / 100),
    });
    return editor.layerLocked(layerIndex) ? `${name}, ${t('layer.locked_mark')}` : name;
  }

  /** Whether the layer is laid otherwise than plainly: its letter stands out. */
  function looked(layerIndex: number): boolean {
    return blendOf(layerIndex) !== 'normal' || opacityOf(layerIndex) < 100;
  }
  function animated(layerIndex: number): boolean {
    return Boolean(editor.doc.layers[layerIndex]?.keyframes?.length);
  }

  function stop(layerIndex: number, c: number): 0 | -1 {
    return layerIndex === editor.activeLayer && c === Math.min(col, cols - 1) ? 0 : -1;
  }

  /** Row number shown to the user: 1 for the topmost layer. */
  function rowNumber(layerIndex: number): number {
    return editor.doc.layers.length - layerIndex;
  }

  // --- Renaming -------------------------------------------------------------
  /**
   * Layer being renamed — by number and by the layer itself — and the text in
   * its field. A file dropped mid-rename replaces the document: the number
   * alone opened the field in the new drawing's row and named its layer.
   */
  // Raw: the document is raw too, and a layer put into deep state came back
  // as a proxy that never equalled the document's own — the field never opened.
  let renaming = $state.raw<{ layer: number; ref: Layer; text: string } | null>(null);

  /**
   * A double click on the row opens its name — but the row is also where the
   * eye, the colour tag, the handle and the delete live, and pressing one of
   * those twice quickly is two presses, not a rename.
   */
  function startRename(e: MouseEvent | null, layerIndex: number): void {
    if (e && (e.target as HTMLElement).closest('button:not(.name), .handle, .pop-plate')) {
      return;
    }
    // A double click inside the open field selects a word; reopening it threw
    // the typing away for the stored name.
    if (renaming?.layer === layerIndex && renaming.ref === editor.doc.layers[layerIndex]) {
      return;
    }
    // The state refuses a rename while the preview runs; a field opened then
    // took the typing and threw it away.
    if (editor.playing) {
      return;
    }
    renaming = { layer: layerIndex, ref: editor.doc.layers[layerIndex], text: editor.layerLabel(layerIndex) };
  }

  // --- Renaming under a finger ------------------------------------------------
  // iOS takes a double tap for a zoom, not a dblclick, and F2 needs a keyboard:
  // a finger or a pen held on the row opens its name (owner, after the
  // sixteenth audit). The field opens on the lift, inside the gesture: a focus
  // from a timer gets no keyboard on iOS.
  const HOLD_MS = 500;
  let rowHold = 0;
  let held: number | null = null;

  function onRowDown(e: PointerEvent, layerIndex: number): void {
    cancelRowHold();
    // A mouse has the double click; the row's own keys are presses of their own.
    if (e.pointerType === 'mouse' || e.button !== 0 || !e.isPrimary || (e.target as HTMLElement).closest('button:not(.name), .handle, .pop-plate')) {
      return;
    }
    rowHold = window.setTimeout(() => {
      rowHold = 0;
      held = layerIndex;
    }, HOLD_MS);
  }

  function onRowUp(e: PointerEvent, layerIndex: number): void {
    const due = held === layerIndex;
    cancelRowHold();
    if (!due) {
      return;
    }
    e.preventDefault();
    editor.selectLayer(layerIndex);
    startRename(null, layerIndex);
    flushSync();
    listEl?.querySelector<HTMLElement>('.rename')?.focus();
  }

  function cancelRowHold(): void {
    clearTimeout(rowHold);
    rowHold = 0;
    held = null;
  }

  function commitRename(): void {
    if (!renaming) {
      return;
    }
    // Unchanged, an unnamed layer's «Слой 2» is its place, not a name: kept,
    // it stopped following the row when the layer moved.
    if (editor.doc.layers[renaming.layer] === renaming.ref && renaming.text !== editor.layerLabel(renaming.layer)) {
      editor.renameActiveLayer(renaming.layer, renaming.text);
    }
    renaming = null;
  }

  function onRenameKeydown(e: KeyboardEvent): void {
    // The editor's own hotkeys must not fire while a name is being typed.
    e.stopPropagation();
    // Enter and Esc inside an IME composition pick or drop the candidate:
    // they closed the field with half a word in it.
    if (e.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const layer = renaming?.layer ?? editor.activeLayer;
      commitRename();
      focusName(layer);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const layer = renaming?.layer ?? editor.activeLayer;
      renaming = null;
      focusName(layer);
    }
  }

  /**
   * Puts the keyboard back on a row's name. The field that closed, the row
   * that was deleted and the row Svelte moved to reorder the list all take
   * their focus with them, which leaves it on <body> — the top of the page
   * for the next Tab.
   */
  function focusName(layerIndex: number): Promise<void> {
    col = NAME_COL;
    return focusCell(layerIndex);
  }

  /** The keyboard onto a row's control in the current column. */
  async function focusCell(layerIndex: number): Promise<void> {
    await tick();
    listEl
      ?.querySelector<HTMLElement>(`[data-layer="${layerIndex}"] [data-col="${Math.min(col, cols - 1)}"]`)
      ?.focus();
  }

  function announce(layerIndex: number): void {
    announcement = t('layer.moved', { n: rowNumber(layerIndex), total: editor.doc.layers.length });
  }

  // Undo and redo of a move say where the layer went, like the move itself
  // (owner, 14th audit); one made before this panel mounted is not repeated.
  // Svelte moves the row to reorder the list and the focus in it drops to
  // <body>: asked before the rows move, put back after.
  let hadFocus = false;
  $effect.pre(() => {
    void editor.layerMoved;
    // …the keyboard's focus only: a row dragged by the mouse leaves a focus
    // nobody sees on its handle, and brought back after an undo it gave Space
    // to a layer's tag instead of the film.
    hadFocus = !!listEl?.contains(document.activeElement) && !!document.activeElement?.matches(':focus-visible');
  });
  let heard: { layer: number } | null | undefined;
  $effect(() => {
    const moved = editor.layerMoved;
    if (heard === undefined) {
      heard = moved;
      return;
    }
    if (moved && moved !== heard) {
      heard = moved;
      announce(moved.layer);
      if (hadFocus) focusCell(moved.layer);
    }
  });

  function moveBy(layerIndex: number, delta: 1 | -1): void {
    const to = layerIndex + delta;
    if (to < 0 || to >= editor.doc.layers.length) {
      return;
    }
    const layer = editor.doc.layers[layerIndex];
    if (editor.hasRasterTransformEdit && !editor.leaveTransform()) return;
    if (editor.rasterTransformPending) {
      const opened = editor.docOpens;
      void editor.settleRasterStrokes().then(() => {
        if (editor.docOpens === opened && editor.doc.layers[layerIndex] === layer) moveBy(layerIndex, delta);
      });
      return;
    }
    editor.moveLayerTo(layerIndex, to);
    // A move the state refused (a locked transform) has no position to say.
    if (editor.doc.layers[to] !== layer) {
      return;
    }
    announce(to);
    focusCell(to);
  }

  function removeLayer(layerIndex: number): void {
    if (!canRemove) {
      return;
    }
    // Undo brings a deleted layer back; the state still asks by name through the
    // editor's one `ask`.
    editor.selectLayer(layerIndex);
    const count = editor.doc.layers.length;
    editor.removeActiveLayer();
    // A refused delete leaves the row, and the bin under the keyboard, where they were.
    if (editor.doc.layers.length < count) {
      focusName(editor.activeLayer);
    }
  }

  async function mergeDown(button: HTMLButtonElement, layerIndex: number): Promise<void> {
    if (await editor.mergeLayerDown(layerIndex)) {
      announcement = t('layer.merged', { name: editor.layerLabel(editor.activeLayer) });
      if (document.activeElement === button || document.activeElement === document.body) {
        await focusName(editor.activeLayer);
      }
    }
  }

  /**
   * The grid's keys, from whichever control of a row holds the focus. Every
   * key it owns is kept from the editor's hotkeys — an arrow at an edge would
   * otherwise walk the frames, and Delete would take a frame.
   */
  function onGridKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>('[data-layer]');
    // A layer in the hand is carried by its number: Alt+↑ or Delete now moved
    // or took a row from under it, and the drag went on with someone else's.
    if (drag) {
      return;
    }
    if (!row || target.dataset.col === undefined) {
      return;
    }
    const layerIndex = Number(row.dataset.layer);
    // Alt+↑/↓ reorders without dragging (WCAG 2.2 AA 2.5.7); focus stays put.
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      editor.selectLayer(layerIndex);
      moveBy(layerIndex, e.key === 'ArrowUp' ? 1 : -1);
      return;
    }
    // F2 is the platform's rename key — the keyboard way in, since a double
    // click has none (WCAG 2.1.1).
    if (e.key === 'F2') {
      e.preventDefault();
      editor.selectLayer(layerIndex);
      startRename(null, layerIndex);
      // autofocus only takes the focus from the name button the field replaces.
      tick().then(() => listEl?.querySelector<HTMLElement>('.rename')?.focus());
      return;
    }
    // The bin's key; the state asks «Удалить «Слой N»?» before it takes the layer.
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeLayer(layerIndex);
      return;
    }
    if (!/^(Arrow(Up|Down|Left|Right)|Home|End)$/.test(e.key) || e.altKey || e.ctrlKey || e.metaKey) {
      return;
    }
    e.preventDefault();
    const count = editor.doc.layers.length;
    const next = layerGridStep(count - 1 - layerIndex, Number(target.dataset.col), e.key, count, cols);
    if (!next) {
      return;
    }
    const to = count - 1 - next.row;
    editor.selectLayer(to);
    // A refused pick (a transform that will not let go) leaves the keyboard where it was.
    if (editor.activeLayer !== to) {
      return;
    }
    col = next.col;
    focusCell(to);
  }

  // --- Drag by the handle ---------------------------------------------------
  // Native HTML5 drag-and-drop does not work on touch, so this is Pointer
  // Events. Only the handle starts a drag (`touch-action: none` on it alone),
  // so a gesture anywhere else in the list still scrolls it.
  type Drag = {
    pointerId: number;
    startY: number;
    /** Scroll offset when the drag began: auto-scroll moves rows under a still pointer. */
    startScroll: number;
    startRow: number;
    /** Last pointer position, so auto-scroll can re-evaluate without a new event. */
    lastY: number;
    /**
     * A row's height on screen: the keys in it grow with the text, so the
     * row can be taller than the frame's number (`rowHeightCss`).
     */
    rowPx: number;
    currentLayer: number;
    fromLayer: number;
    waitingForRaster?: boolean;
    released?: boolean;
  };
  let drag = $state<Drag | null>(null);
  const lostRelease = createLostRelease();
  let autoscroll = 0;
  let autoscrollDirection: -1 | 0 | 1 = 0;

  function onHandleDown(e: PointerEvent, layerIndex: number): void {
    // The main button only: a right press on the handle is a context menu.
    if (!e.isPrimary || e.button !== 0 || drag) {
      return;
    }
    editor.selectLayer(layerIndex); // grabbing a layer selects it
    // A refused pick (a transform under the lock) refuses the move as well:
    // the row followed the pointer and a reader heard of a move never made.
    if (editor.activeLayer !== layerIndex) {
      return;
    }
    const row = editor.doc.layers.length - 1 - layerIndex;
    lostRelease.reset();
    drag = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startScroll: listEl?.scrollTop ?? 0,
      startRow: row,
      lastY: e.clientY,
      rowPx: listEl?.querySelector('.row')?.getBoundingClientRect().height || ROW_HEIGHT,
      currentLayer: layerIndex,
      fromLayer: layerIndex,
    };
    // The studio's keys wait too, as they do for a stroke: Ctrl+Z or
    // Shift+Delete mid-drag changed the stack the drag counts in.
    editor.gestureHeld = true;
  }

  function onHandleMove(e: PointerEvent): void {
    if (!drag || drag.released || e.pointerId !== drag.pointerId) {
      return;
    }
    // A release outside the window (Alt+Tab mid-drag) sends no pointerup:
    // every move after it carried the layer on with no button held.
    if (lostRelease(e, mainUp)) {
      endDrag(e);
      return;
    }
    drag.lastY = e.clientY;
    edgeScroll(e.clientY);
    updateTarget();
  }

  /**
   * Target row from the travel since the drag began — pointer movement *plus*
   * however far the list auto-scrolled, since scrolled rows move under a
   * pointer that is standing still at the edge.
   */
  function updateTarget(): void {
    if (!drag) {
      return;
    }
    const scrolled = (listEl?.scrollTop ?? 0) - drag.startScroll;
    const count = editor.doc.layers.length;
    const targetRow = dragTargetIndex(drag.startRow, drag.lastY - drag.startY + scrolled, drag.rowPx, count);
    const targetLayer = count - 1 - targetRow;
    if (targetLayer !== drag.currentLayer && !drag.waitingForRaster) {
      if (editor.rasterTransformPending) {
        const pending = drag;
        const opened = editor.docOpens;
        pending.waitingForRaster = true;
        void editor.settleRasterStrokes().then(() => {
          if (drag !== pending) return;
          pending.waitingForRaster = false;
          if (editor.docOpens !== opened || !listEl?.isConnected) {
            finishDrag();
            return;
          }
          updateTarget();
          if (pending.released && !pending.waitingForRaster) finishDrag();
        });
        return;
      }
      // Reorder for real on each index change: the canvas rebuilds once per
      // step, not once per pointermove.
      const moved = editor.doc.layers[drag.currentLayer];
      editor.moveLayerTo(drag.currentLayer, targetLayer, drag.currentLayer !== drag.fromLayer);
      if (editor.doc.layers[targetLayer] !== moved) {
        return; // refused: the layer is still where it was
      }
      drag.currentLayer = targetLayer;
    }
  }

  function edgeScroll(clientY: number): void {
    if (!listEl) {
      return;
    }
    const box = listEl.getBoundingClientRect();
    const direction: -1 | 0 | 1 =
      clientY - box.top < AUTOSCROLL_EDGE ? -1 : box.bottom - clientY < AUTOSCROLL_EDGE ? 1 : 0;
    if (direction === autoscrollDirection) {
      return;
    }
    // Direction changed (including to "none"): the running timer scrolls the
    // wrong way, so it is always replaced rather than left in place.
    stopAutoscroll();
    if (direction === 0) {
      return;
    }
    autoscrollDirection = direction;
    autoscroll = setInterval(() => {
      listEl.scrollBy({ top: (direction * (drag?.rowPx ?? ROW_HEIGHT)) / 2 });
      // The pointer may not move again, so the target is re-evaluated here.
      updateTarget();
    }, 80) as unknown as number;
  }

  function stopAutoscroll(): void {
    clearInterval(autoscroll);
    autoscroll = 0;
    autoscrollDirection = 0;
  }

  function endDrag(e: PointerEvent): void {
    if (!drag || e.pointerId !== drag.pointerId) {
      return; // another finger's pointerup must not finish this drag
    }
    stopAutoscroll();
    if (drag.waitingForRaster) {
      drag.released = true;
      return;
    }
    finishDrag();
  }

  function finishDrag(): void {
    if (!drag) return;
    // A press on the handle that moved nothing has nothing to say.
    if (drag.currentLayer !== drag.fromLayer) {
      announce(drag.currentLayer);
    }
    drag = null;
    editor.gestureHeld = false;
  }

  /** `e` is absent for the Escape path, which cancels whatever drag is running. */
  function cancelDrag(e?: PointerEvent): void {
    if (!drag || (e && e.pointerId !== drag.pointerId)) {
      return;
    }
    stopAutoscroll();
    // Back to where the gesture started — the document is restored, not patched.
    editor.moveLayerTo(drag.currentLayer, drag.fromLayer, true);
    drag = null;
    editor.gestureHeld = false;
  }

  function onPanelKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && drag) {
      e.preventDefault();
      cancelDrag();
    }
  }

  // A drag interrupted by the panel closing would leave its timer running
  // against a detached list.
  onDestroy(stopAutoscroll);
  onDestroy(cancelRowHold);
  // Gone mid-drag (the layout stepped down): the keys must not wait for a
  // release this list will never hear.
  onDestroy(() => {
    if (drag) editor.gestureHeld = false;
    drag = null;
  });
</script>

<!-- The gesture belongs to the window once it starts: reordering moves the
     handle's node, which drops its pointer capture, so a release delivered
     anywhere else would leave the drag — and its auto-scroll interval —
     running. All three handlers bail out when no drag is up. -->
<svelte:window
  onkeydown={onPanelKeydown}
  onpointermove={onHandleMove}
  onpointerup={endDrag}
  onpointercancel={cancelDrag}
/>

<div class="head">
  <div class="add-layer-group">
    <button
      class="add-layer"
      aria-disabled={addDisabled || undefined}
      onclick={(e) => editor.addLayerAtActive(e.ctrlKey || e.metaKey)}
      title={editor.defaultLayerKind === 'raster'
        ? (canAdd ? editor.keyHint(t('layer.add_raster_title'), 'add-layer') : t('layer.full', { max: MAX_LAYERS }))
        : (canAdd ? editor.keyHint(t('layer.add_title'), 'add-layer') : t('layer.full', { max: MAX_LAYERS }))}
    >
      <Icon name="plus" size={16} /> <span class="add-word">{t('layer.add')}</span>{#if editor.defaultLayerKind === 'raster'}<Icon name="pixel" size={14} />{/if}
    </button>
    <PopKey
      label={t('layer.add_kind')}
      title={canAdd ? t('layer.add_kind') : t('layer.full', { max: MAX_LAYERS })}
      attrs={{ 'aria-disabled': addDisabled || undefined }}
      shutOn={addDisabled}
      menu
    >
      {#snippet face()}<Icon name="chevron-down" size={16} />{/snippet}
      {#snippet children(close)}
        {#each [{ kind: 'vector' as const, label: t('layer.vector') }, { kind: 'raster' as const, label: t('layer.raster') }] as option (option.label)}
          <button
            class="layer-kind"
            class:active={editor.defaultLayerKind === option.kind}
            role="menuitem"
            aria-current={editor.defaultLayerKind === option.kind ? 'true' : undefined}
            tabindex="-1"
            onclick={(e) => {
              close();
              editor.addLayerAtActive(e.ctrlKey || e.metaKey, option.kind);
            }}
          >
            <Icon name={option.kind === 'raster' ? 'pixel' : 'plus'} size={16} />
            {option.label}
          </button>
        {/each}
      {/snippet}
    </PopKey>
  </div>
  <!-- The film's length in ticks (Clip Studio, Harmony): typed here, or the
       strip's end mark dragged. Shorter, it asks before drawings go. -->
  <label class="length" title={t('timeline.length_title')}>
    <span class="length-word">{t('timeline.length')}</span>
    <input
      type="number"
      inputmode="numeric"
      min="1"
      max={MAX_FRAMES}
      value={editor.filmLength}
      aria-disabled={editor.playing || undefined}
      onchange={(e) => {
        const field = e.currentTarget;
        editor.setFilmLength(Number(field.value));
        // Until a question is answered the film is as long as it was.
        field.value = String(editor.filmLength);
      }}
      onkeydown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        e.stopPropagation();
      }}
    />
  </label>
  <!-- The one limit of a mult, where its frames and layers are counted. It
       limits publishing, not drawing, so it is said only from 80 %, where it
       warns: a bare «0 %» beside «+ Слой» read as the layer's opacity. -->
  {#if budget.tight}
    <span class="budget" title={budget.title}>
      <span class="sr-only">{budget.title}</span><span aria-hidden="true">{budget.text}</span>
    </span>
  {/if}
</div>

<!-- A layout grid (WAI-ARIA APG): one Tab stop, the arrows inside. Each cell
     holds one button, so every control stays a control — an option role
     would have flattened them into the row's text. -->
<div
  class="list"
  data-layer-list
  bind:this={listEl}
  role="grid"
  aria-label={t('layer.list')}
  tabindex="-1"
  onkeydown={onGridKey}
>
    {#each rows as layerIndex (editor.doc.layers[layerIndex])}
      {@const settings = { current: undefined as ReturnType<typeof PopKey> | undefined }}
      <!-- A click anywhere on the row picks the layer, as the reference does;
           the keyboard's way to the same thing is the arrows. -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_interactive_supports_focus -->
      <div
        class="row"
        class:animate-row={editor.mode === 'animate'}
        style:height={rowHeightCss(editor.doc)}
        class:active={layerIndex === editor.activeLayer}
        class:dragging={drag?.currentLayer === layerIndex}
        class:arrived={arrived === editor.doc.layers[layerIndex]}
        onanimationend={() => (arrived = null)}
        role="row"
        data-layer={layerIndex}
        onclick={() => editor.selectLayer(layerIndex)}
        oncontextmenu={(e) => {
          if (e.defaultPrevented || e.button !== 2 || drag || ('pointerType' in e && e.pointerType === 'touch')
            || (e.target as Element).closest('.pop-plate, .rename')) return;
          e.preventDefault();
          settings.current?.focusAndOpen();
        }}
        ondblclick={(e) => startRename(e, layerIndex)}
        onpointerdown={(e) => onRowDown(e, layerIndex)}
        onpointerup={(e) => onRowUp(e, layerIndex)}
        onpointercancel={cancelRowHold}
        onpointerleave={cancelRowHold}
      >
        <span class="cell" role="gridcell">
        <button
          class="eye"
          data-col="0"
          tabindex={stop(layerIndex, 0)}
          aria-label={editor.doc.layers[layerIndex].hidden
            ? t('layer.show', { name: editor.layerLabel(layerIndex) })
            : t('layer.hide', { name: editor.layerLabel(layerIndex) })}
          title={editor.doc.layers[layerIndex].hidden
            ? t('layer.show', { name: editor.layerLabel(layerIndex) })
            : t('layer.hide', { name: editor.layerLabel(layerIndex) })}
          onclick={(e) => {
            e.stopPropagation();
            editor.toggleLayerHidden(layerIndex);
          }}
        >
          <Icon name={editor.doc.layers[layerIndex].hidden ? 'eye-off' : 'eye'} size={16} />
        </button>
        </span>

        <span class="cell" role="gridcell">
        <button
          class="tag"
          data-col="1"
          tabindex={stop(layerIndex, 1)}
          style="background: var(--layer-tag-{editor.layerColor(layerIndex)})"
          title={t('layer.colour_title')}
          aria-label={t('layer.colour', { name: editor.layerLabel(layerIndex) })}
          onclick={(e) => {
            e.stopPropagation();
            editor.cycleLayerColor(layerIndex);
          }}
        ></button>
        </span>

        <span class="cell" role="gridcell">
        {#if renaming?.ref === editor.doc.layers[layerIndex]}
          <!-- svelte-ignore a11y_autofocus -->
          <input
            class="name rename"
            autofocus
            maxlength={MAX_LAYER_NAME}
            value={renaming.text}
            oninput={(e) => (renaming = { ...renaming!, text: e.currentTarget.value })}
            onclick={(e) => e.stopPropagation()}
            onfocus={(e) => e.currentTarget.select()}
            onkeydown={onRenameKeydown}
            onblur={commitRename}
            aria-label={t('layer.name_field')}
          />
        {:else}
          <button
            class="name"
            data-col="2"
            tabindex={stop(layerIndex, 2)}
            aria-keyshortcuts="F2 Alt+ArrowUp Alt+ArrowDown"
            aria-pressed={layerIndex === editor.activeLayer}
            aria-label={editor.doc.layers[layerIndex].kind === 'raster'
              ? t('layer.raster_label', { name: editor.layerLabel(layerIndex) })
              : undefined}
            title={`${editor.layerLabel(layerIndex)}\n${t('layer.rename_hint')}`}
            onclick={() => editor.selectLayer(layerIndex)}
          >{#if editor.doc.layers[layerIndex].kind === 'raster'}<Icon name="pixel" size={12} />{/if}<span class="name-text">{editor.layerLabel(layerIndex)}</span>{#if editor.mode !== 'animate' && animated(layerIndex)}<span class="kf-inline" aria-hidden="true"><Icon name="diamond" size={10} /></span>{/if}</button>
        {/if}
        </span>

        <span class="cell set" role="gridcell">
        <PopKey
          bind:this={() => settings.current, (component) => (settings.current = component)}
          label={settingsLabel(layerIndex)}
          title={t('layer.settings_title')}
          attrs={{ 'data-col': String(SETTINGS_COL), tabindex: stop(layerIndex, SETTINGS_COL) }}
        >
          {#snippet face()}
            <span class="letter" class:looked={looked(layerIndex)} aria-hidden="true">{t(`layer.blend_short.${blendOf(layerIndex)}`)}</span>
            {#if editor.layerLocked(layerIndex)}
              <span class="lock" aria-hidden="true"><Icon name="lock" size={10} /></span>
            {/if}
          {/snippet}
          <div class="layer-box">
            <label class="field" for="layer-opacity-{layerIndex}">
              <span>{t('layer.opacity')}</span>
              <output>{formatPercent(opacityOf(layerIndex) / 100)}</output>
            </label>
            <input
              id="layer-opacity-{layerIndex}"
              type="range"
              min="0"
              max="100"
              step="1"
              value={opacityOf(layerIndex)}
              aria-valuetext={formatPercent(opacityOf(layerIndex) / 100)}
              onpointerdown={() => (sliding = false)}
              oninput={(e) => {
                editor.setLayerOpacity(layerIndex, e.currentTarget.valueAsNumber, sliding);
                sliding = true;
              }}
              onchange={() => (sliding = false)}
            />
            <Dropdown
              label={t('layer.blend')}
              value={blendOf(layerIndex)}
              options={blendOptions}
              onpick={(mode) => editor.setLayerBlend(layerIndex, mode)}
            />
            <label class="check">
              <input
                type="checkbox"
                checked={editor.layerLocked(layerIndex)}
                onchange={(e) => editor.setLayerLocked(layerIndex, e.currentTarget.checked)}
              />
              <span>{t('layer.lock')}</span>
            </label>
            {#if editor.mode === 'animate' && animated(layerIndex)}
              <button
                type="button"
                class="key merge-layer"
                disabled={editor.playing || editor.layerLocked(layerIndex)}
                onclick={(e) => {
                  e.stopPropagation();
                  editor.clearActiveLayerKeyframes(layerIndex);
                }}
              >{t('keyframes.clear_all')}</button>
            {/if}
            {#if layerIndex > 0}
              {@const refusal = editor.layerMergeRefusal(layerIndex)}
              <button
                type="button"
                class="key merge-layer"
                aria-disabled={!!refusal || editor.playing || editor.layerMergePending}
                aria-describedby={refusal ? `layer-merge-reason-${layerIndex}` : undefined}
                onclick={(e) => {
                  e.stopPropagation();
                  void mergeDown(e.currentTarget, layerIndex);
                }}
              >{t(editor.layerMergePending ? 'layer.merging' : 'layer.merge_down')}</button>
              {#if refusal}
                <p class="merge-reason" id="layer-merge-reason-{layerIndex}">{t(`layer.merge_${refusal}`)}</p>
              {/if}
            {/if}
          </div>
        </PopKey>
        </span>

        <!-- The pointer's way to reorder; the keyboard's is Alt+↑/↓ on any cell. -->
        <span
          class="handle"
          aria-hidden="true"
          title={t('layer.drag')}
          onpointerdown={(e) => onHandleDown(e, layerIndex)}
        ><Icon name="move-vertical" size={16} /></span>

        <span class="cell" role="gridcell">
        <button
          class="kill"
          data-col={BIN_COL}
          tabindex={stop(layerIndex, BIN_COL)}
          aria-keyshortcuts="Delete Backspace"
          disabled={!canRemove}
          aria-disabled={editor.playing || undefined}
          aria-label={t('layer.remove', { name: editor.layerLabel(layerIndex) })}
          title={t('layer.remove_title')}
          onclick={(e) => {
            e.stopPropagation();
            removeLayer(layerIndex);
          }}
        >
          <Icon name="x" size={14} />
        </button>
        </span>

        {#if editor.mode === 'animate'}
          {@const layer = editor.doc.layers[layerIndex]}
          {@const hasKey = editor.hasKeyframeAt(layerIndex, editor.activeFrame)}
          {@const prevTick = prevKeyframeTick(layer, editor.activeFrame)}
          {@const nextTick = nextKeyframeTick(layer, editor.activeFrame)}
          {@const keyDisabled = editor.playing || editor.layerLocked(layerIndex)}
          <span
            class="kf-subbar"
            role="gridcell"
            ondblclick={(e) => e.stopPropagation()}
            onpointerdown={(e) => e.stopPropagation()}
          >
            <span class="kf-subbar-label">{t('keyframes.track_label')}</span>
            <span class="kf-subbar-actions">
              <button
                type="button"
                class="kf-mini"
                tabindex="-1"
                disabled={prevTick === undefined || editor.playing}
                aria-label={t('keyframes.prev')}
                title={t('keyframes.prev')}
                onclick={(e) => {
                  e.stopPropagation();
                  if (prevTick !== undefined) {
                    editor.selectLayer(layerIndex);
                    editor.selectFrame(prevTick);
                  }
                }}
              >
                <Icon name="chevron-left" size={11} />
              </button>
              <button
                type="button"
                class="kf-mini kf-mini-key"
                class:active={hasKey}
                tabindex="-1"
                disabled={keyDisabled}
                aria-pressed={hasKey}
                aria-label={hasKey ? t('keyframes.remove') : t('keyframes.add')}
                title={hasKey ? t('keyframes.remove') : t('keyframes.add')}
                onclick={(e) => {
                  e.stopPropagation();
                  editor.selectLayer(layerIndex);
                  editor.toggleKeyframeAt(layerIndex, editor.activeFrame);
                }}
              >
                <Icon name="diamond" size={10} />
              </button>
              <button
                type="button"
                class="kf-mini"
                tabindex="-1"
                disabled={nextTick === undefined || editor.playing}
                aria-label={t('keyframes.next')}
                title={t('keyframes.next')}
                onclick={(e) => {
                  e.stopPropagation();
                  if (nextTick !== undefined) {
                    editor.selectLayer(layerIndex);
                    editor.selectFrame(nextTick);
                  }
                }}
              >
                <Icon name="chevron-right" size={11} />
              </button>
            </span>
          </span>
        {/if}
      </div>
  {/each}
</div>

<p class="sr-only" role="status" aria-live="polite">{announcement}</p>

<style>
  .list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }
  .row {
    display: flex;
    align-items: center;
    /* In px, though the eye, the handle and the bin are in rem (their glyphs
       grow with the text): rem gaps doubled with 200 % text as well and
       pushed the bin out of the column. 4, not 6: with 28–30 px keys round
       16 px glyphs the icons stood 19 px apart (owner). */
    gap: 4px;
    box-sizing: border-box;
    min-height: 32px;
    padding: 0 5px 0 8px;
    position: relative;
    cursor: pointer;
    /* A held finger renames the layer, not the system callout. */
    -webkit-touch-callout: none;
    /* The picked row takes its tone rather than snapping to it. A dozen rows
       at most, and the preview never changes the layer. */
    transition: background-color var(--dur) var(--ease-out);
  }
  /* Opacity alone, so reduced motion has nothing to take away. */
  .row.arrived {
    animation: row-in var(--dur-enter) var(--ease-out);
  }
  @keyframes row-in {
    from {
      opacity: 0;
    }
  }
  /* The active row, in the tool keys' language — a light red fill and red
     ink — plus what is not colour: a bar at the left edge (the accent, 3.5:1
     on the fill) and a heavier name. The fill stays 12 %: every layer tag
     keeps its 3:1 on it. No ring round the row: plates part by tone here. */
  .row.active {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }
  .row.active::before {
    content: '';
    position: absolute;
    left: 0;
    top: 4px;
    bottom: 4px;
    width: 3px;
    border-radius: 0 2px 2px 0;
    background: var(--accent);
  }
  .row.active .name {
    font-weight: 700;
    color: var(--accent-ink);
  }
  .row.dragging {
    opacity: 0.7;
  }
  /* A cell is only a role for the grid; its button stays the row's flex item. */
  .cell {
    display: contents;
  }
  /* The name button carries the keyboard; its ring sits inside, where the
     scrolling list cannot shave it off. */
  .name:focus-visible {
    outline-offset: -3px;
  }
  .eye {
    display: grid;
    place-items: center;
    flex: none;
    /* The glyph and the 24 px press floor (WCAG 2.5.8), as the handle and
       the bin: wider keys only put air between the icons. */
    width: calc(1rem + 8px);
    height: calc(1rem + 8px);
    /* A button's own padding left 12 px for the 16 px glyph. */
    padding: 0;
    border: 0;
    border-radius: var(--r-sm, 7px);
    background: transparent;
    cursor: pointer;
  }
  .name {
    flex: 1;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    /* The name is what gives way when the column is squeezed. A floor of 3rem
       under it held the name and pushed the handle and the bin out of the
       column instead (owner); the column's own floor (Timeline) is the keys. */
    min-width: 0;
    align-self: stretch;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 0.85rem;
    text-align: left;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
  }
  .name-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kf-inline {
    flex: none;
    display: inline-grid;
    place-items: center;
    color: var(--onion-ink);
    opacity: 0.48;
  }
  .rename {
    border: 1px solid var(--accent);
    border-radius: var(--r-sm, 7px);
    padding: 0 0.25rem;
    background: var(--canvas);
    color: inherit;
    font: inherit;
    font-size: 0.85rem;
  }
  /* Safari on an iPhone zooms the page onto a field under 16 px and does not
     zoom back: the studio stayed magnified after a rename. */
  @media (pointer: coarse) {
    .rename {
      font-size: max(16px, 0.85rem);
    }
  }
  /* Six tags, in the theme rather than in the document; a click walks them.
     A 4px stripe would be a 4px tap target: the button is 14px wide with the
     stripe painted in its middle, so the pointer and the finger both hit it. */
  .tag {
    position: relative;
    flex: none;
    box-sizing: content-box;
    width: 4px;
    height: 24px;
    padding: 0 5px;
    /* The 24 px press circle reaches 5 px past the key: a pixel each side
       keeps it off the eye and the name across the 4 px gap. */
    margin-inline: 1px;
    border: 0;
    border-radius: 2px;
    background-clip: content-box;
    cursor: pointer;
  }
  /* The stripe is 4px wide on purpose — a column of them reads as a margin
     beside the names, not as a row of buttons. The thing being pressed is not
     the stripe, though: 14px was the narrowest target in the editor. The press
     target grows to the 24px floor without the drawing growing with it, and
     stays inside the 6px gap to the eye, so no neighbour loses its own press. */
  .tag::after {
    content: '';
    position: absolute;
    left: 50%;
    top: 50%;
    width: 24px;
    height: 100%;
    transform: translate(-50%, -50%);
  }
  .tag:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  /* The handle is the only drag surface, so the list still scrolls by touch. */
  .handle {
    display: grid;
    place-items: center;
    flex: none;
    width: calc(1rem + 8px);
    align-self: stretch;
    touch-action: none;
    cursor: grab;
    -webkit-user-select: none;
    user-select: none;
    color: var(--ink-2);
  }
  /* As tall as the strip's head beside it — its seconds' ruler over the
     frame numbers: the rows under both start level. */
  .head {
    container: layer-head / inline-size;
    display: flex;
    align-items: center;
    flex: none;
    box-sizing: border-box;
    height: 2.75rem;
    padding: 0 0.3rem;
    border-bottom: 1px solid var(--hairline);
  }
  .length {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    margin-left: auto;
    min-width: 0;
    font-size: 0.75rem;
    color: var(--ink-2);
    white-space: nowrap;
  }
  .length input {
    box-sizing: border-box;
    width: 4.2em;
    min-width: 0;
    height: 1.625rem;
    padding: 0 0.25rem;
    border: 1px solid var(--edge);
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
    font-variant-numeric: tabular-nums;
  }
  .length input[aria-disabled='true'] {
    opacity: 0.5;
  }
  .budget {
    margin-left: 0.3rem;
    padding: 0 0.3rem;
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    font-weight: 700;
    color: var(--accent-ink);
  }
  .add-layer-group {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: none;
  }
  .add-layer,
  .add-layer-group :global(.pop-key > .key) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    height: 2rem;
    min-height: 0;
    padding: 0 0.4rem;
    border: 0;
    border-radius: var(--r-sm, 7px);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 0.8rem;
    cursor: pointer;
  }
  .add-layer {
    border-start-end-radius: 0;
    border-end-end-radius: 0;
  }
  .add-layer-group :global(.pop-key > .key.icon[aria-expanded]) {
    width: 2rem;
    min-width: 0;
    border-start-start-radius: 0;
    border-end-start-radius: 0;
    background: transparent;
    color: var(--text-2);
  }
  /* aria-disabled rather than disabled while the preview runs (as the
     strip's cells): a key that loses `disabled` under the focus drops it.
     So at the twentieth layer too: Enter added it and the key went out. */
  .add-layer[aria-disabled='true'],
  .add-layer-group :global(.pop-key > .key[aria-disabled='true']) {
    opacity: 0.4;
    cursor: default;
  }
  .add-layer-group :global(.pop-plate) {
    padding: 4px;
  }
  .layer-kind {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    min-height: var(--key-h, 2.75rem);
    padding: 0 0.65rem;
    border: 0;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--ink);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .layer-kind:focus-visible,
  .layer-kind.active,
  .add-layer-group :global(.pop-key > .key.icon[aria-expanded='true']) {
    background: var(--well);
  }
  .layer-kind.active {
    font-weight: 600;
  }
  @media (hover: hover) {
    .layer-kind:hover,
    .add-layer:hover:not([aria-disabled='true']),
    .add-layer-group :global(.pop-key > .key.icon:hover:not([aria-disabled='true'])) {
      background: var(--well);
    }
  }
  /* The settings key: the letter of the mode in the eye's size and press floor.
     Heavier than the studio's shared key vocabulary (Editor.svelte), which
     would make it a 44 px pill. */
  .list .row .set :global(.key.icon) {
    flex: none;
    width: calc(1rem + 8px);
    min-width: 0;
    height: calc(1rem + 8px);
    padding: 0;
    border-radius: var(--r-sm, 7px);
    background: transparent;
    color: var(--ink-2);
    font-weight: 500;
  }
  .letter {
    font-size: 0.7rem;
    line-height: 1;
  }
  /* Laid otherwise than plainly: the letter in ink and heavy — by weight, not
     by the signal red, which is for drawing. */
  .letter.looked {
    font-weight: 800;
    color: var(--ink);
  }
  .lock {
    position: absolute;
    right: 0;
    bottom: 0;
    display: grid;
    color: var(--ink);
  }
  .row.animate-row {
    box-sizing: content-box;
    padding-bottom: 22px;
  }
  .row.animate-row.active::before {
    bottom: 24px;
  }
  .kf-subbar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 22px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    padding: 0 5px 0 34px;
    border-top: 1px solid var(--hairline-soft);
    background: var(--well);
    color: var(--ink-2);
    font-size: 0.72rem;
    font-weight: 500;
    cursor: default;
  }
  .kf-subbar-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    letter-spacing: 0.01em;
  }
  .kf-subbar-actions {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 1px;
  }
  .kf-mini {
    display: inline-grid;
    place-items: center;
    width: 20px;
    height: 18px;
    padding: 0;
    border: 0;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--ink-2);
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  .kf-mini:disabled {
    opacity: 0.28;
    cursor: default;
  }
  .kf-mini-key {
    color: var(--ink-2);
  }
  .kf-mini-key.active {
    color: var(--onion-ink);
  }
  .kf-mini-key.active :global(svg) {
    fill: currentColor;
  }
  @media (hover: hover) and (pointer: fine) {
    .kf-mini:hover:not(:disabled) {
      background: var(--canvas);
      color: var(--ink);
    }
    .kf-mini-key.active:hover:not(:disabled) {
      background: var(--ghost-2);
      color: var(--onion-ink);
    }
  }
  .layer-box {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 10px;
    align-items: center;
    width: 225px;
    max-width: 100%;
    box-sizing: border-box;
    padding: 10px;
    cursor: default;
  }
  .layer-box .field {
    display: contents;
    color: var(--ink-2);
  }
  .layer-box output {
    font-variant-numeric: tabular-nums;
  }
  .layer-box input[type='range'],
  .layer-box :global(.trigger),
  .layer-box :global(select),
  .layer-box .check {
    grid-column: 1 / 3;
  }
  .layer-box .check {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    cursor: pointer;
  }
  .merge-layer,
  .merge-reason {
    grid-column: 1 / -1;
  }
  .layer-box .key.merge-layer {
    height: auto;
    min-height: var(--key-h, 2.75rem);
    padding: 0.35rem 0.5rem;
    background: var(--sub);
    font-size: 0.875rem;
  }
  @media (hover: hover) {
    .layer-box .key.merge-layer:hover:not([aria-disabled='true']) {
      background: color-mix(in oklab, var(--sub), var(--text) 8%);
    }
  }
  .merge-reason {
    margin: -4px 0 0;
    color: var(--ink-2);
    font-size: 0.8125rem;
  }
  .kill {
    display: grid;
    place-items: center;
    width: calc(1rem + 8px);
    height: calc(1rem + 8px);
    flex: none;
    padding: 0;
    border: 0;
    border-radius: var(--r-sm, 7px);
    background: transparent;
    color: var(--ink-2);
    cursor: pointer;
  }
  .kill:disabled,
  .kill[aria-disabled='true'] {
    opacity: 0.3;
    cursor: default;
  }
  /* Phone: the column is 10rem, and the row's desktop furniture (137 px)
     plus the name's floor asked for 178 — the handle and the bin sat past
     the edge. Every key here keeps the 24 px floor (WCAG 2.5.8). */
  :global(:where(.studio.phone)) .row {
    gap: 4px;
    padding: 0 3px;
  }
  /* The 16px glyph (in rem) and 8px: the 24 px floor at 100 % text, and at
     200 % 40 rather than 48 — the column has the least room here. */
  :global(:where(.studio.phone)) .eye,
  :global(:where(.studio.phone)) .handle,
  :global(:where(.studio.phone)) .kill {
    width: calc(1rem + 8px);
  }
  :global(:where(.studio.phone)) .eye,
  :global(:where(.studio.phone)) .kill {
    height: calc(1rem + 8px);
  }
  /* The tag's 24 px press circle reaches 5 px past its 14 px key: with the
     4 px gap it ran over the eye and the name. A pixel each side, and the
     row still fits the column. */
  :global(:where(.studio.phone)) .tag {
    margin-inline: 1px;
  }
  /* The keys first, the name after them (the owner, after the thirteenth
     audit): at 360 px the row asked 155 of a 137 px column and the bin went
     off into a sideways scroll. The column never goes under the keys
     (Timeline.svelte); the name takes what is left, down to nothing. */
  :global(:where(.studio.phone)) .name {
    min-width: 0;
  }
  /* One layer: nothing to move it past, nothing to delete (Timeline.svelte). */
  :global(:where(.studio.phone .layer-col.single)) .handle,
  :global(:where(.studio.phone .layer-col.single)) .kill {
    display: none;
  }
  /* Where the keys would take more than half the strip (200 % text on a
     phone standing up), the drag handle folds away: the bin and the eye stay
     in reach, and the frames keep a cell. Alt+↑/↓ still moves a layer. */
  @container strip (width < calc(8rem + 150px)) {
    .handle {
      display: none;
    }
    /* «+ Слой» ran past the column over the frames' numbers: the plus stays,
       the word stays the key's name for a reader. */
    .add-word,
    .length-word {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
  }
  @container layer-head (width < 13rem) {
    .length-word {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
  }
  @container layer-head (width < 9rem) {
    .add-word {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
  }
  @media (forced-colors: active) {
    .row.active::before {
      forced-color-adjust: none;
      background: Highlight;
    }
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  /* Safari 16.0 and 16.1 have no color-mix(): with a var() in it the value is
     invalid when computed and the tint went to nothing. The nearest token. */
  @supports not (color: color-mix(in srgb, red, red)) {
    .row.active {
      background: var(--accent-tint);
    }
  }
</style>
