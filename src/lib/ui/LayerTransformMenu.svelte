<script lang="ts">
  import type { EditorState } from './editor-state.svelte';
  import Icon from './Icon.svelte';
  import { t } from '../i18n';
  import { FIXED_POINT_SCALE, KEYFRAME_SCALE_DEFAULT } from '../format/constants';
  import { resolveCell } from '../model/cells';
  import { layerGizmoBox } from './layer-gizmo';
  import EasePicker from './EasePicker.svelte';
  import {
    nextKeyframeTick,
    prevKeyframeTick,
  } from '../model/keyframes';

  let { editor, docked }: { editor: EditorState; docked?: 'bottom' | 'side' } = $props();

  const layer = $derived(editor.doc.layers[editor.activeLayer]);
  const editTick = $derived(editor.editableKeyframeTick(editor.activeLayer, editor.activeFrame));
  const pose = $derived(editor.layerKeyframeState(editor.activeLayer, editTick));
  const atKey = $derived(editor.hasKeyframeAt(editor.activeLayer, editor.activeFrame));
  const prevTick = $derived.by(() => {
    const cur = editor.doc.layers[editor.activeLayer];
    return cur ? prevKeyframeTick(cur, editor.activeFrame) : undefined;
  });
  const nextTick = $derived.by(() => {
    const cur = editor.doc.layers[editor.activeLayer];
    return cur ? nextKeyframeTick(cur, editor.activeFrame) : undefined;
  });
  const editable = $derived(editor.canEditLayerKeyframes());
  const keyCount = $derived(layer?.keyframes?.length ?? 0);

  const transition = $derived(editor.keyframeTransitionAt());
  const bottom = $derived(docked === 'bottom');
  let section = $state<'transition' | 'properties' | null>(null);
  const propertiesId = $props.id();
  let propertiesOpen = $state(true);
  const frame = $derived(t('keyframes.frame_badge', { frame: editor.activeFrame + 1 }));

  type Field = 'x' | 'y' | 'px' | 'py' | 'sx' | 'sy' | 'r' | 'o';
  let typing: Field | null = null;
  let opacitySliding = false;

  const scalePercent = (bp: number) => Math.round((bp / KEYFRAME_SCALE_DEFAULT) * 1000) / 10;

  function fieldDisplayValue(field: Field): number {
    switch (field) {
      case 'x': return Math.round(pose.x / FIXED_POINT_SCALE);
      case 'y': return Math.round(pose.y / FIXED_POINT_SCALE);
      case 'px': return Math.round(pose.px / FIXED_POINT_SCALE);
      case 'py': return Math.round(pose.py / FIXED_POINT_SCALE);
      case 'sx': return scalePercent(pose.sx);
      case 'sy': return scalePercent(pose.sy);
      case 'r': return Math.round(pose.r / 10) / 10;
      case 'o': return Math.round(pose.o);
    }
  }

  function setNumeric(field: Field, raw: number, forceMerge?: boolean): void {
    if (!Number.isFinite(raw) || !editable) return;
    const merge = forceMerge ?? (typing === field);
    let ok = false;
    if (field === 'x' || field === 'y') {
      ok = editor.setActiveLayerTransform({ [field]: raw * FIXED_POINT_SCALE }, merge, true);
    } else if (field === 'px' || field === 'py') {
      const nextPx = field === 'px' ? raw * FIXED_POINT_SCALE : pose.px;
      const nextPy = field === 'py' ? raw * FIXED_POINT_SCALE : pose.py;
      ok = editor.moveActiveLayerPivot(nextPx, nextPy, merge, true);
    } else if (field === 'sx' || field === 'sy') {
      const nextVal = Math.round(raw * 100);
      if (editor.layerTransformLockAspect) {
        const curAxis = field === 'sx' ? pose.sx : pose.sy;
        const otherAxis = field === 'sx' ? pose.sy : pose.sx;
        const ratio = Math.abs(curAxis) >= 1 ? nextVal / curAxis : 1;
        const otherNext = Math.abs(curAxis) >= 1 ? Math.round(otherAxis * ratio) : nextVal;
        ok = editor.setActiveLayerTransform(
          field === 'sx' ? { sx: nextVal, sy: otherNext } : { sx: otherNext, sy: nextVal },
          merge,
          true,
        );
      } else {
        ok = editor.setActiveLayerTransform({ [field]: nextVal }, merge, true);
      }
    } else if (field === 'r') {
      ok = editor.setActiveLayerTransform({ r: Math.round(raw * 100) }, merge, true);
    } else if (field === 'o') {
      ok = editor.setActiveLayerTransform({ o: Math.min(100, Math.max(0, Math.round(raw))) }, merge, true);
    }
    if (ok) typing = field;
  }

  function restoreField(e: Event): void {
    typing = null;
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.type !== 'number' || Number.isFinite(input.valueAsNumber)) {
      return;
    }
    const map: Record<string, Field> = {
      'kf-x': 'x',
      'kf-y': 'y',
      'kf-px': 'px',
      'kf-py': 'py',
      'kf-sx': 'sx',
      'kf-sy': 'sy',
      'kf-r': 'r',
      'kf-o': 'o',
    };
    const field = map[input.id];
    if (field) input.value = String(fieldDisplayValue(field));
  }

  // Horizontal pointer scrubbing on parameter prefixes (After Effects / Figma / Cavalry style).
  let scrub: {
    pointerId: number;
    field: Field;
    startX: number;
    startVal: number;
    step: number;
    moved: boolean;
  } | null = null;

  function startScrub(e: PointerEvent, field: Field, step: number): void {
    if (!editable || e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    scrub = {
      pointerId: e.pointerId,
      field,
      startX: e.clientX,
      startVal: fieldDisplayValue(field),
      step,
      moved: false,
    };
    typing = null;
  }

  function moveScrub(e: PointerEvent): void {
    if (!scrub || e.pointerId !== scrub.pointerId) return;
    const dx = e.clientX - scrub.startX;
    if (!scrub.moved && Math.abs(dx) < 2) return;
    const speed = e.shiftKey ? 5 : e.altKey ? 0.2 : 1;
    const raw = scrub.startVal + Math.round((dx * 0.5 * speed) / scrub.step) * scrub.step;
    const next = scrub.field === 'o' ? Math.min(100, Math.max(0, raw)) : Math.round(raw * 10) / 10;
    setNumeric(scrub.field, next, scrub.moved);
    scrub.moved = true;
  }

  function endScrub(e: PointerEvent): void {
    if (!scrub || e.pointerId !== scrub.pointerId) return;
    if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    }
    scrub = null;
    typing = null;
  }

  function resetField(field: Field): void {
    if (!editable) return;
    const defaults: Record<Field, number> = { x: 0, y: 0, px: 0, py: 0, sx: 100, sy: 100, r: 0, o: 100 };
    typing = null;
    setNumeric(field, defaults[field], false);
    typing = null;
  }

  // 3×3 Anchor / Pivot snap points relative to the layer's artwork bounding box.
  const ANCHOR_POINTS: ReadonlyArray<{ ax: number; ay: number; label: string }> = [
    { ax: 0, ay: 0, label: 'keyframes.anchor_top_left' },
    { ax: 0.5, ay: 0, label: 'keyframes.anchor_top' },
    { ax: 1, ay: 0, label: 'keyframes.anchor_top_right' },
    { ax: 0, ay: 0.5, label: 'keyframes.anchor_left' },
    { ax: 0.5, ay: 0.5, label: 'keyframes.anchor_center' },
    { ax: 1, ay: 0.5, label: 'keyframes.anchor_right' },
    { ax: 0, ay: 1, label: 'keyframes.anchor_bottom_left' },
    { ax: 0.5, ay: 1, label: 'keyframes.anchor_bottom' },
    { ax: 1, ay: 1, label: 'keyframes.anchor_bottom_right' },
  ];

  const gizmoBox = $derived.by(() => {
    const cur = editor.doc.layers[editor.activeLayer];
    if (!cur) return { x: 0, y: 0, width: editor.doc.width, height: editor.doc.height };
    const cell = editor.activeFrame < cur.frames.length ? resolveCell(cur, editor.activeFrame) : undefined;
    return layerGizmoBox(cell, editor.doc.width, editor.doc.height);
  });

  function anchorCoords(ax: number, ay: number): [number, number] {
    const px = Math.round(gizmoBox.x + ax * gizmoBox.width - editor.doc.width / 2);
    const py = Math.round(gizmoBox.y + ay * gizmoBox.height - editor.doc.height / 2);
    return [px, py];
  }

  function isAnchorActive(ax: number, ay: number): boolean {
    const [px, py] = anchorCoords(ax, ay);
    return Math.abs(pose.px - px) <= FIXED_POINT_SCALE && Math.abs(pose.py - py) <= FIXED_POINT_SCALE;
  }

  function snapAnchor(ax: number, ay: number): void {
    if (!editable) return;
    const [px, py] = anchorCoords(ax, ay);
    editor.moveActiveLayerPivot(px, py, false, true);
  }
</script>

{#snippet field(id: Field, prefix: string, label: string, unit = '', step = 1)}
  <div class="number" class:with-unit={!!unit}>
    {#if prefix}
      <span class="scrub" role="presentation" aria-hidden="true" title={t('keyframes.scrub_hint')}
        onpointerdown={(e) => startScrub(e, id, 1)} onpointermove={moveScrub}
        onpointerup={endScrub} onpointercancel={endScrub} ondblclick={() => resetField(id)}>
        {#if id === 'r'}<Icon name="rotate" size={16} />{:else}{prefix}{/if}
      </span>
    {/if}
    <input id="kf-{id}" type="number" {step} disabled={!editable}
      min={id === 'o' ? 0 : undefined} max={id === 'o' ? 100 : undefined}
      aria-label={label} value={fieldDisplayValue(id)}
      oninput={(e) => setNumeric(id, e.currentTarget.valueAsNumber)} />
    {#if unit}<span aria-hidden="true" class="unit">{unit}</span>{/if}
  </div>
{/snippet}

{#snippet history()}
  <button class="key icon" disabled={!editor.canUndo} onclick={() => editor.undo()}
    title={editor.keyHint(t('editor.undo_title'), 'undo')} aria-label={t('editor.undo')}>
    <Icon name="undo" size={18} />
  </button>
  <button class="key icon" disabled={!editor.canRedo} onclick={() => editor.redo()}
    title={editor.keyHint(t('editor.redo_title'), 'redo')} aria-label={t('editor.redo')}>
    <Icon name="redo" size={18} />
  </button>
{/snippet}

{#snippet autoKey()}
  <label class="automatic" title={t('keyframes.auto_key_title')}>
    <span>{t('keyframes.auto_short')}</span>
    <input type="checkbox" role="switch" aria-label={t('keyframes.auto_key')}
      checked={editor.autoKey} disabled={editor.playing} onchange={(e) => editor.autoKey = e.currentTarget.checked} />
  </label>
{/snippet}

{#if layer}
  {@const action = t(atKey ? 'keyframes.remove' : 'keyframes.add')}
  <div class="layer-transform-menu" class:bottom class:desk={!docked} role="group" aria-label={t('keyframes.title')}>
    {#if !bottom}
      <div class="identity">
        <strong><i style="background: var(--layer-tag-{editor.layerColor(editor.activeLayer)})"></i>{editor.layerLabel(editor.activeLayer)}</strong>
        <span>{frame}</span>
      </div>
    {/if}
    <div class="keybar" role="group" aria-label={t('keyframes.controls')}>
      <button class="key icon" aria-disabled={prevTick === undefined || editor.playing}
        onclick={() => prevTick !== undefined && !editor.playing && editor.jumpToPrevKeyframe()}
        title={t('keyframes.prev')} aria-label={t('keyframes.prev')}>
        <Icon name="chevron-left" size={20} />
      </button>
      <button class="key kf-toggle" class:active={atKey} aria-pressed={atKey} disabled={!editable}
        onclick={() => editor.toggleKeyframeAt()} data-key={editor.keyLabel('toggle-keyframe')}
        aria-keyshortcuts={editor.keyAria('toggle-keyframe')} title={editor.keyHint(action, 'toggle-keyframe')}
        aria-label={action}>
        <Icon name={bottom && !atKey ? 'add-key' : 'diamond'} size={bottom ? 22 : 16} />
        {#if !bottom}
          <span class="long">{action}</span>
          <span class="short">{t(atKey ? 'keyframes.key_on' : 'keyframes.key_off')}</span>
        {/if}
      </button>
      <button class="key icon" aria-disabled={nextTick === undefined || editor.playing}
        onclick={() => nextTick !== undefined && !editor.playing && editor.jumpToNextKeyframe()}
        title={t('keyframes.next')} aria-label={t('keyframes.next')}>
        <Icon name="chevron-right" size={20} />
      </button>
      {#if bottom}
        {#each (['transition', 'properties'] as const) as id}
          {@const label = t('keyframes.' + id)}
          <button class="key icon" class:active={section === id} aria-expanded={section === id}
            title={label} aria-label={label} onclick={() => section = section === id ? null : id}>
            <Icon name={id === 'transition' ? 'motion-curve' : 'sliders'} size={21} />
          </button>
        {/each}
        {@render history()}
      {:else if !docked}
        {@render autoKey()}
      {/if}
    </div>
    {#if docked === 'side'}
      <div class="auto-row">
        {@render autoKey()}
        <div class="history" role="group" aria-label={t('panel.item.history')}>{@render history()}</div>
      </div>
    {/if}
    {#if !bottom || section || (!editable && !editor.playing)}
      <div class="content">
        {#if !editable && !editor.playing}
          <p>{layer.hidden ? t('canvas.hidden_layer') : t('canvas.locked_layer')}</p>
        {/if}
        {#if !bottom || section === 'transition'}
          {#if transition}
            <EasePicker {...transition} disabled={!editable}
              onchange={(ease) => transition && editor.setKeyframeEaseAt(editor.activeLayer, transition.source.f, ease)} />
          {:else if editable}
            <p>{t(!keyCount ? 'keyframes.first_step' : keyCount === 1 ? 'keyframes.add_step' : 'keyframes.new_step')}</p>
          {/if}
        {/if}
        {#if !bottom || section === 'properties'}
          <div class="props" onchange={restoreField} onfocusout={() => (typing = null)}>
            <div class="heading">
              {#if bottom}
                <strong>{editor.layerLabel(editor.activeLayer)}</strong>
                {@render autoKey()}
              {:else}
                <button type="button" class="property-toggle" aria-expanded={propertiesOpen}
                  aria-controls={propertiesId} onclick={() => propertiesOpen = !propertiesOpen}>
                  <Icon name={propertiesOpen ? 'chevron-down' : 'chevron-right'} size={16} />
                  {t('keyframes.properties')}
                </button>
              {/if}
              {#if editTick !== editor.activeFrame}
                <span>{t('keyframes.target', { frame: editTick + 1 })}</span>
              {/if}
              <button class="key icon" disabled={!editable} onclick={() => editor.resetActiveLayerTransform()}
                title={t('keyframes.reset_title')} aria-label={t('keyframes.reset_pose')}>
                <Icon name="reset" size={17} />
              </button>
            </div>
            <div class="fields" id={propertiesId} hidden={!bottom && !propertiesOpen}>
              <div class="row">
                <span>{t('keyframes.position')}</span>
                <div class="pair">
                  {@render field('x', 'X', t('transform.move') + ' X')}
                  {@render field('y', 'Y', t('transform.move') + ' Y')}
                </div>
              </div>
              <div class="row">
                <span>{t('keyframes.scale')}</span>
                <div class="pair">
                  {@render field('sx', 'X', t('transform.scale_x'), '%', 5)}
                  <button class="key icon" class:active={editor.layerTransformLockAspect}
                    aria-pressed={editor.layerTransformLockAspect} disabled={!editable}
                    onclick={() => editor.layerTransformLockAspect = !editor.layerTransformLockAspect}
                    title={t(editor.layerTransformLockAspect ? 'keyframes.unlock_aspect' : 'keyframes.lock_aspect')}
                    aria-label={t('keyframes.lock_aspect')}>
                    <Icon name={editor.layerTransformLockAspect ? 'link' : 'unlink'} size={17} />
                  </button>
                  {@render field('sy', 'Y', t('transform.scale_y'), '%', 5)}
                </div>
              </div>
              <div class="row">
                <span>{t('keyframes.rotation')}</span>
                <div class="pair">
                  {@render field('r', 'r', t('keyframes.rotation'), '°')}
                  <button class="key icon" disabled={!editable} title={t('keyframes.flip_h')} aria-label={t('keyframes.flip_h')}
                    onclick={() => editor.setActiveLayerTransform({ sx: -pose.sx }, false, true)}>
                    <Icon name="flip-h" size={18} />
                  </button>
                  <button class="key icon" disabled={!editable} title={t('keyframes.flip_v')} aria-label={t('keyframes.flip_v')}
                    onclick={() => editor.setActiveLayerTransform({ sy: -pose.sy }, false, true)}>
                    <Icon name="flip-v" size={18} />
                  </button>
                </div>
              </div>
              <div class="row opacity">
                <span>{t('keyframes.opacity')}</span>
                <div class="pair">
                  <input type="range" min="0" max="100" step="1" disabled={!editable} aria-label={t('keyframes.opacity')}
                    value={Math.round(pose.o)} onpointerdown={() => opacitySliding = false}
                    oninput={(e) => {
                      setNumeric('o', e.currentTarget.valueAsNumber, opacitySliding);
                      opacitySliding = true;
                    }}
                    onchange={() => { opacitySliding = false; typing = null; }} />
                  {@render field('o', '', t('keyframes.opacity'), '%', 5)}
                </div>
              </div>
              <details>
                <summary>{t('keyframes.anchor')}</summary>
                <div class="pivot">
                  <div class="anchor-grid" role="group" aria-label={t('keyframes.anchor_preset')}>
                    {#each ANCHOR_POINTS as pt (pt.label)}
                      {@const active = isAnchorActive(pt.ax, pt.ay)}
                      <button type="button" class:active disabled={!editable}
                        aria-pressed={active} aria-label={t(pt.label)} title={t(pt.label)}
                        onclick={() => snapAnchor(pt.ax, pt.ay)}></button>
                    {/each}
                  </div>
                  <div class="axis">
                    {@render field('px', 'X', t('transform.origin') + ' X')}
                    {@render field('py', 'Y', t('transform.origin') + ' Y')}
                  </div>
                </div>
              </details>
            </div>
          </div>
        {/if}
        {#if !bottom || section === 'properties'}
          <details class="actions">
            <summary>{t('keyframes.key_actions')}</summary>
            <button class="key" disabled={!atKey || editor.playing}
              onclick={() => editor.copyKeyframeAt(editor.activeLayer, editor.activeFrame)}>
              <Icon name="copy" size={17} />{t('keyframes.copy')}
            </button>
            <button class="key" disabled={!editable || !editor.keyframeClipboard}
              onclick={() => editor.pasteKeyframeAt(editor.activeLayer, editor.activeFrame)}>
              <Icon name="paste" size={17} />{t('keyframes.paste')}
            </button>
            <button class="key" disabled={!editable || !keyCount} title={t('keyframes.clear_all_title')}
              onclick={() => editor.clearActiveLayerKeyframes()}>
              <Icon name="trash" size={17} />{t('keyframes.clear_all')}
            </button>
          </details>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .layer-transform-menu {
    --key-h: var(--tap);
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    font-size: 0.875rem;
    font-variant-numeric: tabular-nums;
    color: var(--text);
    line-height: 1.35;
    container: inspector / inline-size;
  }
  .bottom { padding: 0.375rem 0; gap: 0.25rem; }
  .identity, .auto-row, .automatic, .heading, .pair, .pivot {
    display: flex;
    gap: 0.375rem;
    align-items: center;
  }
  .identity, .auto-row, .heading { justify-content: space-between; }
  .identity {
    padding: 0 0.25rem 0.5rem;
    font-size: 1rem;
  }
  strong {
    font-weight: 800;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .identity i {
    display: inline-block;
    width: 0.625rem;
    height: 0.875rem;
    border-radius: 3px;
    margin-right: 0.45rem;
    vertical-align: middle;
  }
  .identity span, .heading span, p {
    color: var(--text-2);
    font-size: 0.8125rem;
    margin: 0;
  }
  .identity span { flex: none; font-weight: 700; }
  .automatic { min-height: var(--tap); cursor: pointer; font-weight: 700; }
  .auto-row { flex-wrap: wrap; padding: 0.25rem 0 0.25rem 0.25rem; }
  .history { display: flex; gap: 0.25rem; }
  .keybar {
    display: grid;
    align-items: center;
    gap: 0.25rem;
    grid-template-columns: var(--tap) minmax(0,1fr) var(--tap);
  }
  .desk .keybar {
    grid-template-columns: var(--tap) minmax(var(--tap), 1fr) var(--tap) auto;
    margin-bottom: 0.5rem;
  }
  .desk .automatic { margin-left: 0.25rem; font-size: 0.8125rem; white-space: nowrap; }
  .bottom .keybar {
    grid-template-columns: repeat(7, var(--tap));
    justify-content: space-evenly;
    gap: 0;
  }
  .bottom .keybar .key:not(.active, .kf-toggle, [aria-expanded]) {
    background: transparent;
  }
  @media (hover: hover) {
    .bottom .keybar .key:not(.active, :disabled):hover { background: var(--sub); }
  }
  .keybar .key.kf-toggle { padding: 0; white-space: nowrap; }
  .kf-toggle.active :global(svg) { fill: currentColor; }
  .short, .desk .long { display: none; }
  .desk .short { display: inline; }
  .content {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-height: 0;
    padding: 0.5rem 3px 3px;
    border-top: 1px solid var(--hairline);
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  .bottom .content {
    padding: 0.375rem 0.625rem 0.125rem;
    gap: 0.375rem;
  }
  .content > * { flex-shrink: 0; }
  .props, .fields:not([hidden]), .axis {
    display: grid;
    gap: 0.4rem;
  }
  .layer-transform-menu:not(.bottom) .props:not(:first-child), details { border-top: 1px solid var(--hairline); }
  .heading { flex-wrap: wrap; font-size: 0.875rem; }
  .bottom .heading strong { flex: 1; }
  .heading button.key { background: transparent; }
  .property-toggle {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 0.375rem;
    min-height: var(--tap);
    padding: 0;
    border: 0;
    border-radius: var(--r-sm);
    background: transparent;
    color: inherit;
    font: inherit;
    font-weight: 800;
    cursor: pointer;
  }
  .property-toggle:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .row {
    display: grid;
    grid-template-columns: 5rem minmax(0,1fr);
    align-items: center;
    gap: 0.375rem;
  }
  .row > span, summary { font-size: 0.825rem; font-weight: 700; }
  .opacity { grid-template-columns: auto minmax(0,1fr); }
  .opacity .number { flex: 0 0 4rem; }
  input[type='range'] { min-width: 0; width: 100%; min-height: var(--tap); margin: 0; }
  .number {
    flex: 1;
    display: flex;
    align-items: center;
    min-width: 0;
    height: var(--tap);
    border: 1px solid var(--edge);
    border-radius: var(--r-md);
    background: var(--canvas);
    overflow: hidden;
  }
  .number:focus-within {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .number input {
    width: 100%;
    min-width: 0;
    height: 100%;
    padding: 0 0.375rem;
    color: var(--ink);
    font: inherit;
    font-weight: 700;
    text-align: right;
    border: 0;
    background: transparent;
    appearance: textfield;
  }
  .number input:disabled { opacity: 0.55; }
  .number input::-webkit-inner-spin-button { appearance: none; }
  .scrub, .unit {
    color: var(--text-2);
    font-size: 0.75rem;
    font-weight: 700;
    -webkit-user-select: none;
    user-select: none;
  }
  .scrub {
    display: grid;
    place-items: center;
    height: 100%;
    min-width: 1.5rem;
    cursor: ew-resize;
    touch-action: none;
  }
  .scrub + input { padding-left: 0; }
  .unit { padding-right: 0.375rem; }
  .number.with-unit input { padding-right: 0.125rem; }
  summary {
    cursor: pointer;
    padding: 0.75rem 0.25rem;
    min-height: var(--tap);
  }
  .actions button.key { width: 100%; margin-bottom: 0.25rem; }
  .pivot { gap: 0.75rem; }
  .axis { flex: 1; min-width: 0; }
  .anchor-grid {
    display: grid;
    grid-template-columns: repeat(3,var(--tap));
    background: var(--canvas);
    border-radius: var(--r-md);
  }
  .anchor-grid button {
    display: grid;
    place-items: center;
    height: var(--tap);
    padding: 0;
    border: 0;
    border-radius: var(--r-pill);
    background: transparent;
    cursor: pointer;
  }
  .anchor-grid button::before {
    content: '';
    width: 0.5rem;
    height: 0.5rem;
    background: var(--text-2);
    border-radius: var(--r-pill);
  }
  .anchor-grid button.active::before {
    background: var(--accent);
    width: 0.875rem;
    height: 0.875rem;
  }
  @media (hover: hover) and (pointer: fine) {
    .anchor-grid button:hover:not(:disabled), .scrub:hover { background: var(--sub); }
    .property-toggle:hover, summary:hover { color: var(--accent-ink); }
  }
  /* On very short screens let the entire inspector scroll under the transport. */
  @media (max-height: 23rem) {
    .identity { padding-block: 0 0.25rem; }
    .auto-row { padding-block: 0.125rem; }
    .layer-transform-menu:not(.bottom) {
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
    }
    .layer-transform-menu:not(.bottom) .content {
      flex: none;
      padding-top: 0.375rem;
      overflow: visible;
    }
  }
  @container inspector (max-width: 307px) {
    .bottom .keybar { display: flex; justify-content: flex-start; overflow-x: auto; }
  }
  @container inspector (max-width: 17.5rem) {
    .desk .keybar { gap: 2px; }
    .desk .kf-toggle :global(svg) { display: none; }
    .row { grid-template-columns: minmax(0,1fr); }
    .long { display: none; }
    .short { display: inline; }
    .keybar { font-size: 0.79rem; }
  }
  @container inspector (max-width: 14rem) {
    .desk .keybar { grid-template-columns: var(--tap) minmax(0, 1fr) var(--tap); }
    .desk .automatic { grid-column: 1 / -1; justify-content: space-between; }
    .pivot { flex-direction: column; }
    .axis { width: 100%; }
    .bottom .automatic span { display: none; }
  }
</style>
