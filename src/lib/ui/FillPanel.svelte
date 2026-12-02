<script lang="ts">
  /**
   * The bucket's own box, under its key pressed again (owner, 2026-10-16: the
   * brush's box came up there): where the colour is looked at, how far a colour
   * may be from the one pressed, and how wide a break in a line still holds the
   * fill. The settings sheet keeps both numbers too, as the other way to them.
   */
  import type { EditorState } from './editor-state.svelte';
  import { FILL_GAP_MAX, type FillSource } from './presets';
  import { t } from '../i18n';

  let { editor }: { editor: EditorState } = $props();

  const SOURCES: readonly [FillSource, string][] = [
    ['layer', t('fill.layer')],
    ['canvas', t('fill.canvas')],
  ];

  function setTolerance(value: number): void {
    if (Number.isFinite(value)) {
      editor.setSetting('fillTolerance', Math.min(100, Math.max(0, Math.round(value))));
    }
  }

  function setGap(value: number): void {
    if (Number.isFinite(value)) {
      editor.setSetting('fillGap', Math.min(FILL_GAP_MAX, Math.max(0, Math.round(value))));
    }
  }
</script>

<div class="fill-box" role="group" aria-label={t('fill.box')}>
  <h2 id="fill-source">{t('fill.source')}</h2>
  <div class="choice" role="group" aria-labelledby="fill-source">
    {#each SOURCES as [id, label] (id)}
      <button
        type="button"
        class:active={editor.settings.fillSource === id}
        aria-pressed={editor.settings.fillSource === id}
        onclick={() => editor.setSetting('fillSource', id)}
      >{label}</button>
    {/each}
  </div>
  <h2>{t('fill.tolerance')}</h2>
  <input
    type="range"
    min="0"
    max="100"
    value={editor.settings.fillTolerance}
    aria-label={t('fill.tolerance')}
    aria-valuetext={t('settings.fill_tolerance_value', { n: editor.settings.fillTolerance })}
    oninput={(e) => setTolerance(e.currentTarget.valueAsNumber)}
  />
  <input
    type="number"
    inputmode="numeric"
    min="0"
    max="100"
    value={editor.settings.fillTolerance}
    aria-label={t('fill.tolerance_number')}
    onchange={(e) => {
      setTolerance(e.currentTarget.valueAsNumber);
      e.currentTarget.value = String(editor.settings.fillTolerance);
    }}
  />
  <p class="hint">{t(editor.activeLayerIsRaster ? 'fill.tolerance_raster_hint' : 'settings.fill_tolerance_hint')}</p>
  <h2>{t('fill.gap')}</h2>
  <input
    type="range"
    min="0"
    max={FILL_GAP_MAX}
    value={editor.settings.fillGap}
    aria-label={t('fill.gap')}
    aria-valuetext={t('settings.fill_gap_value', { n: editor.settings.fillGap })}
    oninput={(e) => setGap(e.currentTarget.valueAsNumber)}
  />
  <input
    type="number"
    inputmode="numeric"
    min="0"
    max={FILL_GAP_MAX}
    value={editor.settings.fillGap}
    aria-label={t('fill.gap_number')}
    onchange={(e) => {
      setGap(e.currentTarget.valueAsNumber);
      e.currentTarget.value = String(editor.settings.fillGap);
    }}
  />
  <p class="hint">{t('settings.fill_gap_hint')}</p>
</div>

<style>
  /* The brush box's frame (BrushPanel): the same width, the same grid. Not
     `.box`: a column stretches those to its width (Editor.svelte), and in a
     pop the long warning then widened the plate across the studio. */
  .fill-box {
    width: 225px;
    max-width: 100%;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(44px, 3.1rem);
    gap: 4px 8px;
    align-items: center;
    padding: 10px;
    border-radius: var(--r-md);
    background: var(--canvas);
    overflow: auto;
  }
  h2,
  .choice,
  .hint {
    grid-column: 1 / 3;
    margin: 0;
  }
  h2 {
    text-align: start;
    font-size: 0.86rem;
    font-weight: 500;
    color: var(--ink-2);
  }
  .choice {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 3px;
    border-radius: var(--r-sm);
    background: var(--sub);
  }
  .choice button {
    min-height: var(--key-h, 2.75rem);
    padding: 0 6px;
    border: none;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: 0.86rem;
    cursor: pointer;
  }
  .choice button.active {
    background: var(--canvas);
    color: var(--accent);
  }
  .choice button:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  .hint {
    font-size: 0.8rem;
    color: var(--ink-2);
  }
  /* The brush box's track and number, a finger deep (DESIGN §5). */
  input[type='range'] {
    width: 100%;
    height: var(--key-h, 2.75rem);
    margin: 0;
  }
  input[type='number'] {
    width: 100%;
    min-height: var(--key-h, 2.75rem);
    box-sizing: border-box;
    padding: 0 0.2rem;
    border: none;
    border-radius: var(--r-sm);
    background: var(--paper);
    color: var(--ink);
    font: inherit;
    font-size: 0.86rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: center;
    transition: background-color var(--dur) var(--ease-out);
  }
  @media (hover: hover) {
    input[type='number']:hover {
      background: var(--sub);
    }
  }
  input[type='number']:focus {
    background: var(--canvas);
  }
  @media (forced-colors: active) {
    input[type='number'] {
      border: 1px solid CanvasText;
    }
  }
  input:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
</style>
