<script lang="ts">
  import { t } from '../i18n';
  import type { SelectionMode } from '../tools/lasso';
  import type { EditorState } from './editor-state.svelte';
  import Icon from './Icon.svelte';

  const { editor }: { editor: EditorState } = $props();
  const modes = [
    ['freehand', 'lasso'],
    ['rect', 'shape-rect'],
    ['ellipse', 'shape-ellipse'],
  ] as const satisfies ReadonlyArray<readonly [SelectionMode, string]>;
</script>

<div class="selection-modes" role="group" aria-label={t('tool.selection.label')} aria-busy={editor.rasterSelectionLoading}>
  {#each modes as [mode, icon] (mode)}
    {@const label = t(`tool.selection.${mode}`)}
    <button
      class="key icon"
      class:active={editor.selectionMode === mode}
      aria-pressed={editor.selectionMode === mode}
      aria-label={label}
      title={label}
      onclick={() => {
        editor.cancelTransform();
        editor.selectionMode = mode;
      }}
    ><Icon name={icon} /></button>
  {/each}
  <button
    class="key icon"
    aria-label={t('key.select_all')}
    aria-keyshortcuts={editor.keyAria('select-all')}
    title={editor.keyHint(t('key.select_all') + ' (Ctrl+A)', 'select-all')}
    onclick={() => editor.selectAllArtwork()}
  ><Icon name="transform" /></button>
</div>

<style>
  .selection-modes {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    padding: 0.35rem;
    border-radius: var(--r-md);
    background: var(--paper);
    width: fit-content;
    max-width: 100%;
  }

  .selection-modes .key {
    min-width: var(--key-h, 2.75rem);
    min-height: var(--key-h, 2.75rem);
  }
</style>
