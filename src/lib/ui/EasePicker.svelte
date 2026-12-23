<script lang="ts">
  import { t } from '../i18n';
  import type { LayerKeyframe, KeyframeEase } from '../format/types';
  import { EASE_PRESETS, easePresetName, type EasePresetId } from '../model/keyframes';

  let { source, end, disabled, menu = false, onchange }: {
    source: LayerKeyframe;
    end: number;
    disabled: boolean;
    menu?: boolean;
    onchange: (ease: KeyframeEase | undefined) => void;
  } = $props();

  const names: Record<EasePresetId | 'custom', string> = {
    linear: 'ease_linear',
    'ease-in': 'ease_in',
    'ease-out': 'ease_out',
    'ease-in-out': 'ease_in_out',
    hold: 'ease_hold',
    custom: 'ease_custom',
  };
  const curves: { id: EasePresetId; path: string }[] = [
    { id: 'linear', path: 'M3 20L21 4' },
    { id: 'ease-in', path: 'M3 20Q19 20 21 4' },
    { id: 'ease-out', path: 'M3 20Q5 4 21 4' },
    { id: 'ease-in-out', path: 'M3 20C14 20 10 4 21 4' },
    { id: 'hold', path: 'M3 20H21V4' },
  ];
  const current = $derived(easePresetName(source.ease));
  const range = $derived(t('keyframes.segment', { from: source.f + 1, to: end + 1 }));
</script>

<div class="picker" role="group" aria-label={t('keyframes.ease') + ' · ' + range}>
  <div class="heading">
    <strong aria-live="polite">{t('keyframes.' + names[current])}</strong>
    <span>{range}</span>
  </div>
  <div class="curves">
    {#each curves as { id, path } (id)}
      {@const label = t('keyframes.' + names[id])}
      <button type="button" class:chosen={id === current} {disabled}
        role={menu ? 'menuitemradio' : undefined}
        aria-checked={menu ? id === current : undefined}
        aria-pressed={menu ? undefined : id === current}
        title={label} aria-label={label}
        onclick={() => id !== current && onchange(EASE_PRESETS[id])}>
        <svg width="23" height="23" viewBox="0 0 24 24" aria-hidden="true">
          <path d={path} fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
          <circle cx="3" cy="20" r="2" />
          <circle cx="21" cy="4" r="2" />
        </svg>
      </button>
    {/each}
  </div>
</div>

<style>
  .picker { min-width: 0; }
  .heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.125rem 0.5rem;
    margin: 0 0.25rem 0.3rem;
    font-size: 0.8125rem;
    line-height: 1.35;
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }
  .heading strong { color: var(--text); font-weight: 700; }
  .curves {
    display: grid;
    grid-template-columns: repeat(5, minmax(var(--tap), 1fr));
    overflow-x: auto;
    background: var(--canvas);
    border-radius: var(--r-md);
  }
  .curves button {
    display: grid;
    place-items: center;
    min-height: var(--tap);
    padding: 0;
    border: 0;
    border-radius: var(--r-md);
    color: var(--text-2);
    background: transparent;
    cursor: pointer;
    transition: transform var(--dur-fast) var(--ease-out);
  }
  svg { fill: currentColor; }
  .curves button.chosen {
    background: var(--accent-wash);
    color: var(--accent-ink);
    box-shadow: inset 0 0 0 1.5px currentColor;
  }
  .curves button:disabled { cursor: default; }
  .curves button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  @media (hover: hover) {
    .curves button:hover:not(:disabled, .chosen) { background: var(--sub); color: var(--text); }
  }
  @media (prefers-reduced-motion: no-preference) {
    .curves button:active:not(:disabled) { transform: scale(0.96); }
  }
</style>
