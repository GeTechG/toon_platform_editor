<script lang="ts">
  /**
   * Pro non-destructive layer transform & keyframe inspector for Animate mode.
   * Inspired by Figma / Rive / After Effects: layer+frame context header,
   * unified keyframe strip, scrubbable compound numeric inputs, inline aspect
   * lock, 3×3 anchor snap grid, opacity slider, and visual cubic-Bézier
   * easing curve selector — built strictly on toonop DESIGN.md tokens.
   */
  import type { EditorState } from './editor-state.svelte';
  import Icon from './Icon.svelte';
  import { draggable } from './draggable';
  import { t } from '../i18n';
  import { FIXED_POINT_SCALE, KEYFRAME_SCALE_DEFAULT } from '../format/constants';
  import { resolveCell } from '../model/cells';
  import { layerGizmoBox } from './layer-gizmo';
  import {
    EASE_PRESETS,
    easePresetName,
    governingKeyframeTick,
    nextKeyframeTick,
    prevKeyframeTick,
    type EasePresetId,
  } from '../model/keyframes';

  let { editor, docked }: { editor: EditorState; docked?: 'bottom' | 'side' } = $props();

  const layer = $derived(editor.doc.layers[editor.activeLayer]);
  const editTick = $derived(editor.editableKeyframeTick(editor.activeLayer, editor.activeFrame));
  const state = $derived(editor.layerKeyframeState(editor.activeLayer, editTick));
  const atKey = $derived(editor.hasKeyframeAt(editor.activeLayer, editor.activeFrame));
  const prevTick = $derived.by(() => {
    const cur = editor.doc.layers[editor.activeLayer];
    return cur ? prevKeyframeTick(cur, editor.activeFrame) : undefined;
  });
  const nextTick = $derived.by(() => {
    const cur = editor.doc.layers[editor.activeLayer];
    return cur ? nextKeyframeTick(cur, editor.activeFrame) : undefined;
  });
  const editable = $derived.by(() => {
    const cur = editor.doc.layers[editor.activeLayer];
    return Boolean(cur && !cur.hidden && !editor.layerLocked(editor.activeLayer) && !editor.playing);
  });
  const keyCount = $derived(editor.doc.layers[editor.activeLayer]?.keyframes?.length ?? 0);

  const currentEase = $derived.by((): EasePresetId => {
    const cur = editor.doc.layers[editor.activeLayer];
    if (!cur) return 'linear';
    const own = editor.keyframeAt(editor.activeLayer, editor.activeFrame);
    const tick = own ? own.f : governingKeyframeTick(cur, editor.activeFrame);
    const kf = tick !== undefined ? editor.keyframeAt(editor.activeLayer, tick) : undefined;
    const preset = easePresetName(kf?.ease);
    return preset === 'custom' ? 'ease-in-out' : preset;
  });

  const EASE_ITEMS: ReadonlyArray<{ id: EasePresetId; key: string; path: string }> = [
    { id: 'linear', key: 'keyframes.ease_linear', path: 'M3 15 L17 3' },
    { id: 'ease-in-out', key: 'keyframes.ease_in_out', path: 'M3 15 C10 15 10 3 17 3' },
    { id: 'ease-in', key: 'keyframes.ease_in', path: 'M3 15 C12 15 17 10 17 3' },
    { id: 'ease-out', key: 'keyframes.ease_out', path: 'M3 15 C3 8 8 3 17 3' },
    { id: 'hold', key: 'keyframes.ease_hold', path: 'M3 15 H10 V3 H17' },
  ];

  const currentEaseLabel = $derived(
    t(EASE_ITEMS.find((item) => item.id === currentEase)?.key ?? 'keyframes.ease_linear'),
  );

  type Field = 'x' | 'y' | 'px' | 'py' | 'sx' | 'sy' | 'r' | 'o';
  let typing: Field | null = null;
  let opacitySliding = false;

  const scalePercent = (bp: number) => Math.round((bp / KEYFRAME_SCALE_DEFAULT) * 1000) / 10;

  function fieldDisplayValue(field: Field): number {
    switch (field) {
      case 'x': return Math.round(state.x / FIXED_POINT_SCALE);
      case 'y': return Math.round(state.y / FIXED_POINT_SCALE);
      case 'px': return Math.round(state.px / FIXED_POINT_SCALE);
      case 'py': return Math.round(state.py / FIXED_POINT_SCALE);
      case 'sx': return scalePercent(state.sx);
      case 'sy': return scalePercent(state.sy);
      case 'r': return Math.round(state.r / 10) / 10;
      case 'o': return Math.round(state.o);
    }
  }

  function setNumeric(field: Field, raw: number, forceMerge?: boolean): void {
    if (!Number.isFinite(raw) || !editable) return;
    const merge = forceMerge ?? (typing === field);
    let ok = false;
    if (field === 'x' || field === 'y') {
      ok = editor.setActiveLayerTransform({ [field]: raw * FIXED_POINT_SCALE }, merge, true);
    } else if (field === 'px' || field === 'py') {
      const nextPx = field === 'px' ? raw * FIXED_POINT_SCALE : state.px;
      const nextPy = field === 'py' ? raw * FIXED_POINT_SCALE : state.py;
      ok = editor.moveActiveLayerPivot(nextPx, nextPy, merge, true);
    } else if (field === 'sx' || field === 'sy') {
      const nextVal = Math.round(raw * 100);
      if (editor.layerTransformLockAspect) {
        const curAxis = field === 'sx' ? state.sx : state.sy;
        const otherAxis = field === 'sx' ? state.sy : state.sx;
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
  const ANCHOR_POINTS: ReadonlyArray<{ ax: number; ay: number; idx: number }> = [
    { ax: 0, ay: 0, idx: 0 },
    { ax: 0.5, ay: 0, idx: 1 },
    { ax: 1, ay: 0, idx: 2 },
    { ax: 0, ay: 0.5, idx: 3 },
    { ax: 0.5, ay: 0.5, idx: 4 },
    { ax: 1, ay: 0.5, idx: 5 },
    { ax: 0, ay: 1, idx: 6 },
    { ax: 0.5, ay: 1, idx: 7 },
    { ax: 1, ay: 1, idx: 8 },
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
    return Math.abs(state.px - px) <= FIXED_POINT_SCALE && Math.abs(state.py - py) <= FIXED_POINT_SCALE;
  }

  function snapAnchor(ax: number, ay: number): void {
    if (!editable) return;
    const [px, py] = anchorCoords(ax, ay);
    editor.moveActiveLayerPivot(px, py, false, true);
  }
</script>

{#if layer}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="layer-transform-menu"
    class:docked={!!docked}
    class:bottom={docked === 'bottom'}
    role="group"
    aria-label={t('keyframes.title')}
    use:draggable={docked ? undefined : 'layer-transform'}
  >
    <div class="menu-body">
      <!-- Header: active layer identity + frame badge -->
      <div class="insp-head" data-drag-handle={docked ? undefined : ''}>
        <span class="layer-chip">
          <span
            class="layer-dot"
            style="background: var(--layer-tag-{editor.layerColor(editor.activeLayer)})"
            aria-hidden="true"
          ></span>
          <span class="layer-name">{editor.layerLabel(editor.activeLayer)}</span>
        </span>
        <span class="frame-badge" class:on-key={atKey}>
          {t('keyframes.frame_badge', { frame: editor.activeFrame + 1 })}
        </span>
      </div>

      <!-- Keyframe action bar + Auto-Key switch -->
      <div class="kf-section">
        <div class="kf-bar" role="group" aria-label={t('keyframes.controls')}>
          <button
            type="button"
            class="kf-step"
            aria-disabled={prevTick === undefined || editor.playing}
            onclick={() => { if (prevTick !== undefined) editor.jumpToPrevKeyframe(); }}
            title={t('keyframes.prev')}
            aria-label={t('keyframes.prev')}
          >
            <Icon name="chevron-left" size={14} />
          </button>
          <button
            type="button"
            class="kf-toggle"
            class:is-key={atKey}
            aria-pressed={atKey}
            disabled={!editable}
            onclick={() => editor.toggleKeyframeAt()}
            data-key={editor.keyLabel('toggle-keyframe')}
            aria-keyshortcuts={editor.keyAria('toggle-keyframe')}
            title={editor.keyHint(atKey ? t('keyframes.remove') : t('keyframes.add'), 'toggle-keyframe')}
            aria-label={atKey ? t('keyframes.remove') : t('keyframes.add')}
          >
            <Icon name="diamond" size={13} />
            <span>{atKey ? t('keyframes.key_on') : t('keyframes.key_off')}</span>
          </button>
          <button
            type="button"
            class="kf-step"
            aria-disabled={nextTick === undefined || editor.playing}
            onclick={() => { if (nextTick !== undefined) editor.jumpToNextKeyframe(); }}
            title={t('keyframes.next')}
            aria-label={t('keyframes.next')}
          >
            <Icon name="chevron-right" size={14} />
          </button>
        </div>

        <label class="autokey-row" title={t('keyframes.auto_key_title')}>
          <span class="autokey-label">
            <span class="rec-dot" class:on={editor.autoKey} aria-hidden="true"></span>
            <span>{t('keyframes.auto_key')}</span>
          </span>
          <input
            type="checkbox"
            role="switch"
            class="autokey-switch"
            checked={editor.autoKey}
            disabled={editor.playing}
            onchange={(e) => { editor.autoKey = e.currentTarget.checked; }}
          />
        </label>
      </div>

      <!-- Transform numeric controls -->
      <div class="prop-sections" onchange={restoreField} onfocusout={() => (typing = null)}>
        <!-- Position -->
        <div class="prop-block">
          <div class="sec-head">
            <span class="sec-title">{t('keyframes.position')}</span>
          </div>
          <div class="pair-grid">
            <div class="num-field">
              <span
                class="scrub-label"
                role="presentation"
                aria-hidden="true"
                title={t('keyframes.scrub_hint')}
                onpointerdown={(e) => startScrub(e, 'x', 1)}
                onpointermove={moveScrub}
                onpointerup={endScrub}
                onpointercancel={endScrub}
                ondblclick={() => resetField('x')}
              >X</span>
              <input
                id="kf-x"
                type="number"
                step="1"
                disabled={!editable}
                aria-label={t('transform.move') + ' X'}
                value={Math.round(state.x / FIXED_POINT_SCALE)}
                oninput={(e) => setNumeric('x', e.currentTarget.valueAsNumber)}
              />
            </div>
            <div class="num-field">
              <span
                class="scrub-label"
                role="presentation"
                aria-hidden="true"
                title={t('keyframes.scrub_hint')}
                onpointerdown={(e) => startScrub(e, 'y', 1)}
                onpointermove={moveScrub}
                onpointerup={endScrub}
                onpointercancel={endScrub}
                ondblclick={() => resetField('y')}
              >Y</span>
              <input
                id="kf-y"
                type="number"
                step="1"
                disabled={!editable}
                aria-label={t('transform.move') + ' Y'}
                value={Math.round(state.y / FIXED_POINT_SCALE)}
                oninput={(e) => setNumeric('y', e.currentTarget.valueAsNumber)}
              />
            </div>
          </div>
        </div>

        <!-- Scale + inline aspect ratio lock -->
        <div class="prop-block">
          <div class="sec-head">
            <span class="sec-title">{t('keyframes.scale')}</span>
          </div>
          <div class="scale-grid">
            <div class="num-field has-unit" data-unit="%">
              <span
                class="scrub-label"
                role="presentation"
                aria-hidden="true"
                title={t('keyframes.scrub_hint')}
                onpointerdown={(e) => startScrub(e, 'sx', 1)}
                onpointermove={moveScrub}
                onpointerup={endScrub}
                onpointercancel={endScrub}
                ondblclick={() => resetField('sx')}
              >W</span>
              <input
                id="kf-sx"
                type="number"
                step="5"
                disabled={!editable}
                aria-label={t('transform.scale_x')}
                value={scalePercent(state.sx)}
                oninput={(e) => setNumeric('sx', e.currentTarget.valueAsNumber)}
              />
            </div>
            <button
              type="button"
              class="link-btn"
              class:locked={editor.layerTransformLockAspect}
              aria-pressed={editor.layerTransformLockAspect}
              disabled={!editable}
              onclick={() => { editor.layerTransformLockAspect = !editor.layerTransformLockAspect; }}
              title={editor.layerTransformLockAspect ? t('keyframes.lock_aspect') : t('keyframes.unlock_aspect')}
              aria-label={t('keyframes.lock_aspect')}
            >
              <Icon name={editor.layerTransformLockAspect ? 'link' : 'unlink'} size={14} />
            </button>
            <div class="num-field has-unit" data-unit="%">
              <span
                class="scrub-label"
                role="presentation"
                aria-hidden="true"
                title={t('keyframes.scrub_hint')}
                onpointerdown={(e) => startScrub(e, 'sy', 1)}
                onpointermove={moveScrub}
                onpointerup={endScrub}
                onpointercancel={endScrub}
                ondblclick={() => resetField('sy')}
              >H</span>
              <input
                id="kf-sy"
                type="number"
                step="5"
                disabled={!editable}
                aria-label={t('transform.scale_y')}
                value={scalePercent(state.sy)}
                oninput={(e) => setNumeric('sy', e.currentTarget.valueAsNumber)}
              />
            </div>
          </div>
        </div>

        <!-- Rotation + Opacity -->
        <div class="prop-block">
          <div class="sec-head">
            <span class="sec-title">{t('keyframes.rotation')}</span>
          </div>
          <div class="rot-row">
            <div class="num-field has-unit rot-field" data-unit="°">
              <span
                class="scrub-label scrub-icon"
                role="presentation"
                aria-hidden="true"
                title={t('keyframes.scrub_hint')}
                onpointerdown={(e) => startScrub(e, 'r', 1)}
                onpointermove={moveScrub}
                onpointerup={endScrub}
                onpointercancel={endScrub}
                ondblclick={() => resetField('r')}
              >
                <Icon name="rotate" size={12} />
              </span>
              <input
                id="kf-r"
                type="number"
                step="1"
                disabled={!editable}
                aria-label={t('keyframes.rotation')}
                value={Math.round(state.r / 10) / 10}
                oninput={(e) => setNumeric('r', e.currentTarget.valueAsNumber)}
              />
            </div>
            <div class="flip-group">
              <button
                type="button"
                class="mini-tool"
                disabled={!editable}
                onclick={() => editor.setActiveLayerTransform({ sx: -state.sx }, false, true)}
                title={t('keyframes.flip_h')}
                aria-label={t('keyframes.flip_h')}
              >
                <Icon name="flip-h" size={14} />
              </button>
              <button
                type="button"
                class="mini-tool"
                disabled={!editable}
                onclick={() => editor.setActiveLayerTransform({ sy: -state.sy }, false, true)}
                title={t('keyframes.flip_v')}
                aria-label={t('keyframes.flip_v')}
              >
                <Icon name="flip-v" size={14} />
              </button>
            </div>
          </div>
        </div>

        <!-- Anchor / Pivot with interactive 3×3 snap grid -->
        <div class="prop-block">
          <div class="sec-head">
            <span class="sec-title">{t('keyframes.anchor')}</span>
          </div>
          <div class="anchor-row">
            <div class="anchor-grid" role="group" aria-label={t('keyframes.anchor_preset')}>
              {#each ANCHOR_POINTS as pt (pt.idx)}
                {@const active = isAnchorActive(pt.ax, pt.ay)}
                <button
                  type="button"
                  class="anchor-dot"
                  class:active
                  disabled={!editable}
                  aria-pressed={active}
                  aria-label={`${t('keyframes.anchor_preset')} ${pt.idx + 1}`}
                  onclick={() => snapAnchor(pt.ax, pt.ay)}
                ></button>
              {/each}
            </div>
            <div class="anchor-fields">
              <div class="num-field">
                <span
                  class="scrub-label"
                  role="presentation"
                  aria-hidden="true"
                  title={t('keyframes.scrub_hint')}
                  onpointerdown={(e) => startScrub(e, 'px', 1)}
                  onpointermove={moveScrub}
                  onpointerup={endScrub}
                  onpointercancel={endScrub}
                  ondblclick={() => resetField('px')}
                >X</span>
                <input
                  id="kf-px"
                  type="number"
                  step="1"
                  disabled={!editable}
                  aria-label={t('transform.origin') + ' X'}
                  value={Math.round(state.px / FIXED_POINT_SCALE)}
                  oninput={(e) => setNumeric('px', e.currentTarget.valueAsNumber)}
                />
              </div>
              <div class="num-field">
                <span
                  class="scrub-label"
                  role="presentation"
                  aria-hidden="true"
                  title={t('keyframes.scrub_hint')}
                  onpointerdown={(e) => startScrub(e, 'py', 1)}
                  onpointermove={moveScrub}
                  onpointerup={endScrub}
                  onpointercancel={endScrub}
                  ondblclick={() => resetField('py')}
                >Y</span>
                <input
                  id="kf-py"
                  type="number"
                  step="1"
                  disabled={!editable}
                  aria-label={t('transform.origin') + ' Y'}
                  value={Math.round(state.py / FIXED_POINT_SCALE)}
                  oninput={(e) => setNumeric('py', e.currentTarget.valueAsNumber)}
                />
              </div>
            </div>
          </div>
        </div>

        <!-- Opacity slider + field -->
        <div class="prop-block">
          <div class="sec-head">
            <label class="sec-title" for="kf-o">{t('keyframes.opacity')}</label>
          </div>
          <div class="opacity-row">
            <input
              type="range"
              class="opacity-slider"
              style:--pct="{Math.round(state.o)}%"
              min="0"
              max="100"
              step="1"
              disabled={!editable}
              aria-label={t('keyframes.opacity')}
              value={Math.round(state.o)}
              onpointerdown={() => (opacitySliding = false)}
              oninput={(e) => {
                setNumeric('o', e.currentTarget.valueAsNumber, opacitySliding);
                opacitySliding = true;
              }}
              onchange={() => {
                opacitySliding = false;
                typing = null;
              }}
            />
            <div class="num-field has-unit opacity-num" data-unit="%">
              <input
                id="kf-o"
                type="number"
                min="0"
                max="100"
                step="5"
                disabled={!editable}
                value={Math.round(state.o)}
                oninput={(e) => setNumeric('o', e.currentTarget.valueAsNumber)}
              />
            </div>
          </div>
        </div>
      </div>

      <!-- Visual Easing Curve Picker -->
      <div class="prop-block ease-block">
        <div class="sec-head">
          <span class="sec-title">{t('keyframes.ease')}</span>
          <span class="ease-name">{currentEaseLabel}</span>
        </div>
        <div class="ease-grid" role="group" aria-label={t('keyframes.ease')}>
          {#each EASE_ITEMS as item (item.id)}
            {@const active = currentEase === item.id}
            <button
              type="button"
              class="ease-tile"
              class:active
              disabled={!editable}
              aria-pressed={active}
              title={t(item.key)}
              aria-label={t(item.key)}
              onclick={() => {
                editor.setKeyframeEaseAt(editor.activeLayer, editor.activeFrame, EASE_PRESETS[item.id]);
              }}
            >
              <svg viewBox="0 0 20 18" width="20" height="18" fill="none" aria-hidden="true">
                <path class="curve-axis" d="M3 3 V15 H17" stroke-width="1" />
                <path class="curve-line" d={item.path} stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                <circle class="curve-dot" cx="3" cy="15" r="1.5" />
                <circle class="curve-dot" cx="17" cy="3" r="1.5" />
              </svg>
            </button>
          {/each}
        </div>
      </div>

      <!-- Utility footer -->
      <div class="insp-footer">
        <button
          type="button"
          class="foot-btn"
          disabled={!editable}
          onclick={() => editor.resetActiveLayerTransform()}
          title={t('keyframes.reset_title')}
        >
          <Icon name="reset" size={13} />
          <span>{t('keyframes.reset')}</span>
        </button>
        {#if keyCount > 0}
          <button
            type="button"
            class="foot-btn"
            disabled={!editable}
            onclick={() => editor.clearActiveLayerKeyframes()}
            title={t('keyframes.clear_all_title')}
          >
            <Icon name="trash" size={13} />
            <span>{t('keyframes.clear_all')}</span>
          </button>
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .layer-transform-menu {
    display: flex;
    flex-direction: column;
    width: 100%;
    padding: 0.65rem;
    border-radius: var(--r-md);
    background: var(--paper);
    color: var(--text);
    font-size: 0.8rem;
    container-type: inline-size;
    container-name: transform;
  }
  .layer-transform-menu.docked {
    border-radius: 0;
    padding: 0;
    background: transparent;
  }
  .layer-transform-menu.docked.bottom {
    padding: 0.6rem 0.7rem;
    border-radius: var(--r-lg);
    background: var(--paper);
  }
  .menu-body {
    display: flex;
    flex-direction: column;
    gap: 0.36rem;
  }

  /* ---- Header ---- */
  .insp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
    cursor: grab;
    -webkit-user-select: none;
    user-select: none;
  }
  .docked .insp-head {
    cursor: default;
  }
  .layer-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
  }
  .layer-dot {
    flex: none;
    width: 0.5rem;
    height: 0.85rem;
    border-radius: 2px;
  }
  .layer-name {
    font-weight: 700;
    font-size: 0.84rem;
    color: var(--ink);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .frame-badge {
    flex: none;
    padding: 0.16rem 0.48rem;
    border-radius: var(--r-pill);
    background: var(--well);
    color: var(--text-2);
    font-size: 0.72rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .frame-badge.on-key {
    background: var(--ghost-2);
    color: var(--onion-ink);
  }

  /* ---- Keyframe bar + Auto-Key ---- */
  .kf-section {
    display: flex;
    flex-direction: column;
    gap: 0.28rem;
    padding-bottom: 0.38rem;
    border-bottom: 1px solid var(--hairline-soft);
  }
  .kf-bar {
    display: grid;
    grid-template-columns: 1.85rem minmax(0, 1fr) 1.85rem;
    gap: 0.22rem;
  }
  .kf-step,
  .kf-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.3rem;
    height: 1.85rem;
    padding: 0;
    border: 0;
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: var(--ink);
    font: inherit;
    font-size: 0.78rem;
    font-weight: 700;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  .kf-step[aria-disabled='true'],
  .kf-toggle:disabled {
    opacity: 0.36;
    cursor: default;
  }
  .kf-toggle.is-key {
    background: var(--onion-ink);
    color: var(--canvas);
  }
  .kf-toggle.is-key :global(svg) {
    fill: currentColor;
  }
  @media (hover: hover) and (pointer: fine) {
    .kf-step:hover:not([aria-disabled='true']),
    .kf-toggle:hover:not(:disabled):not(.is-key) {
      background: var(--sub);
    }
    .kf-toggle.is-key:hover:not(:disabled) {
      opacity: 0.92;
    }
  }
  .autokey-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
    padding: 0.1rem 0.1rem 0;
    cursor: pointer;
  }
  .autokey-label {
    display: inline-flex;
    align-items: center;
    gap: 0.38rem;
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--ink-2);
  }
  .rec-dot {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: var(--r-pill);
    background: var(--edge);
    transition: background-color var(--dur) var(--ease-out);
  }
  .rec-dot.on {
    background: var(--accent);
  }
  .autokey-switch {
    transform: scale(0.84);
    transform-origin: right center;
  }

  /* ---- Property sections ---- */
  .prop-sections {
    display: flex;
    flex-direction: column;
    gap: 0.34rem;
  }
  .prop-block {
    display: flex;
    flex-direction: column;
    gap: 0.16rem;
  }
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.3rem;
  }
  .sec-title {
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--text-2);
    letter-spacing: 0.01em;
  }
  .pair-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.3rem;
  }
  .scale-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 1.65rem minmax(0, 1fr);
    align-items: center;
    gap: 0.2rem;
  }

  /* ---- Compound Scrubbable Number Field ---- */
  .num-field {
    position: relative;
    display: flex;
    align-items: center;
    height: 1.75rem;
    border: 1px solid var(--edge);
    border-radius: var(--r-sm);
    background: var(--canvas);
    overflow: hidden;
    transition: border-color var(--dur) var(--ease-out), background-color var(--dur) var(--ease-out);
  }
  .num-field:focus-within {
    border-color: var(--onion-ink);
    box-shadow: inset 0 0 0 1px var(--onion-ink);
  }
  .num-field.has-unit::after {
    content: attr(data-unit);
    flex: none;
    padding-right: 0.35rem;
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--text-2);
    pointer-events: none;
  }
  .scrub-label {
    flex: none;
    display: inline-grid;
    place-items: center;
    width: 1.35rem;
    height: 100%;
    font-size: 0.7rem;
    font-weight: 700;
    color: var(--text-2);
    cursor: ew-resize;
    -webkit-user-select: none;
    user-select: none;
    touch-action: none;
  }
  .scrub-label.scrub-icon {
    width: 1.55rem;
  }
  @media (hover: hover) and (pointer: fine) {
    .scrub-label:hover {
      background: var(--well);
      color: var(--onion-ink);
    }
  }
  .num-field input[type='number'] {
    flex: 1;
    width: 100%;
    min-width: 0;
    height: 100%;
    padding: 0 0.3rem 0 0.1rem;
    border: 0;
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: 0.78rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: right;
  }
  .num-field input[type='number']:focus-visible {
    outline: 2px solid var(--onion-ink);
    outline-offset: -2px;
  }
  .num-field input[type='number']:disabled {
    opacity: 0.45;
  }
  .opacity-num input[type='number'] {
    padding-left: 0.3rem;
  }

  /* ---- Aspect Lock & Flip tools ---- */
  .link-btn,
  .mini-tool {
    display: inline-grid;
    place-items: center;
    height: 1.75rem;
    padding: 0;
    border: 0;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-2);
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  .link-btn {
    width: 1.65rem;
  }
  .link-btn.locked {
    background: var(--ghost-2);
    color: var(--onion-ink);
  }
  .mini-tool {
    width: 1.75rem;
    background: var(--canvas);
    color: var(--ink-2);
  }
  .link-btn:disabled,
  .mini-tool:disabled {
    opacity: 0.36;
    cursor: default;
  }
  @media (hover: hover) and (pointer: fine) {
    .link-btn:hover:not(:disabled) {
      background: var(--sub);
      color: var(--ink);
    }
    .link-btn.locked:hover:not(:disabled) {
      background: var(--ghost-2);
      color: var(--onion-ink);
    }
    .mini-tool:hover:not(:disabled) {
      background: var(--sub);
      color: var(--ink);
    }
  }

  /* ---- Rotation row ---- */
  .rot-row {
    display: flex;
    align-items: center;
    gap: 0.3rem;
  }
  .rot-field {
    flex: 1;
    min-width: 0;
  }
  .flip-group {
    flex: none;
    display: inline-flex;
    gap: 0.2rem;
  }

  /* ---- 3×3 Anchor Grid ---- */
  .anchor-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .anchor-grid {
    flex: none;
    display: grid;
    grid-template-columns: repeat(3, 0.6rem);
    grid-template-rows: repeat(3, 0.6rem);
    gap: 2px;
    padding: 3px;
    border: 0;
    border-radius: var(--r-sm);
    background: var(--canvas);
  }
  .anchor-dot {
    position: relative;
    display: grid;
    place-items: center;
    width: 100%;
    height: 100%;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: transparent;
    cursor: pointer;
  }
  .anchor-dot::before {
    content: '';
    width: 5px;
    height: 5px;
    border-radius: var(--r-pill);
    background: var(--edge);
    transition: transform var(--dur) var(--ease-out), background-color var(--dur) var(--ease-out);
  }
  .anchor-dot.active::before {
    background: var(--onion-ink);
    transform: scale(1.45);
  }
  .anchor-dot:disabled {
    opacity: 0.36;
    cursor: default;
  }
  @media (hover: hover) and (pointer: fine) {
    .anchor-dot:hover:not(:disabled)::before {
      background: var(--onion-ink);
      transform: scale(1.3);
    }
  }
  .anchor-fields {
    flex: 1;
    min-width: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.25rem;
  }

  /* ---- Opacity slider ---- */
  .opacity-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .opacity-slider {
    flex: 1;
    min-width: 0;
    height: 1.75rem;
  }
  .opacity-slider::-webkit-slider-runnable-track {
    background: linear-gradient(
      to right,
      var(--onion-ink) 0%,
      var(--onion-ink) var(--pct, 100%),
      var(--sub) var(--pct, 100%),
      var(--sub) 100%
    );
  }
  .opacity-slider::-moz-range-track {
    background: linear-gradient(
      to right,
      var(--onion-ink) 0%,
      var(--onion-ink) var(--pct, 100%),
      var(--sub) var(--pct, 100%),
      var(--sub) 100%
    );
  }
  .opacity-slider::-webkit-slider-thumb {
    background: var(--onion-ink);
  }
  .opacity-slider::-moz-range-thumb {
    background: var(--onion-ink);
  }
  .opacity-num {
    flex: 0 0 3.85rem;
  }

  /* ---- Visual Easing Curves ---- */
  .ease-block {
    padding-top: 0.36rem;
    border-top: 1px solid var(--hairline-soft);
  }
  .ease-name {
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--onion-ink);
  }
  .ease-grid {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 0.22rem;
  }
  .ease-tile {
    display: inline-grid;
    place-items: center;
    height: 1.8rem;
    padding: 0;
    border: 0;
    border-radius: var(--r-sm);
    background: var(--canvas);
    color: var(--ink-2);
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  .ease-tile .curve-axis {
    stroke: var(--hairline);
  }
  .ease-tile .curve-line {
    stroke: currentColor;
  }
  .ease-tile .curve-dot {
    fill: currentColor;
  }
  .ease-tile.active {
    background: var(--ghost-2);
    box-shadow: inset 0 0 0 1px var(--onion-ink);
    color: var(--onion-ink);
  }
  .ease-tile:disabled {
    opacity: 0.36;
    cursor: default;
  }
  @media (hover: hover) and (pointer: fine) {
    .ease-tile:hover:not(:disabled):not(.active) {
      background: var(--sub);
      color: var(--ink);
    }
  }

  /* ---- Footer actions ---- */
  .insp-footer {
    display: flex;
    gap: 0.28rem;
    padding-top: 0.36rem;
    border-top: 1px solid var(--hairline-soft);
  }
  .foot-btn {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.28rem;
    height: 1.8rem;
    padding: 0 0.45rem;
    border: 0;
    border-radius: var(--r-sm);
    background: var(--well);
    color: var(--ink-2);
    font: inherit;
    font-size: 0.74rem;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  }
  .foot-btn:disabled {
    opacity: 0.36;
    cursor: default;
  }
  @media (hover: hover) and (pointer: fine) {
    .foot-btn:hover:not(:disabled) {
      background: var(--sub);
      color: var(--ink);
    }
  }

  /* ---- Coarse pointer / compact touch floor ---- */
  @media (pointer: coarse) {
    .kf-step,
    .kf-toggle,
    .num-field,
    .link-btn,
    .mini-tool,
    .ease-tile,
    .foot-btn {
      min-height: var(--key-h, 2.75rem);
      height: auto;
    }
    .opacity-slider {
      height: var(--key-h, 2.75rem);
    }
  }
</style>
