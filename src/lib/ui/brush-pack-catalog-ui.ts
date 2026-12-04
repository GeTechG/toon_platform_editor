import { compareVersions } from '../plugins/catalog';
import type { BrushPackCatalogEntry } from '../raster-brushes/catalog';
import type { StoredBrushPack } from '../raster-brushes/store';

export const BRUSH_MANAGER_TABS = ['import', 'catalog', 'export'] as const;
export type BrushManagerTab = (typeof BRUSH_MANAGER_TABS)[number];

export function brushPackCatalogSections(
  catalog: readonly BrushPackCatalogEntry[],
  installed: readonly StoredBrushPack[],
) {
  const installedIds = new Set(installed.map(({ id }) => id));
  const catalogById = new Map(catalog.map((entry) => [entry.id, entry]));
  return {
    installed: installed.map((pack) => {
      const entry = catalogById.get(pack.id);
      return {
        pack,
        previewUrl: entry?.version === pack.version && entry.catalog === pack.catalogUrl ? entry.previewUrl : undefined,
        update: entry && compareVersions(entry.version, pack.version) > 0 ? entry : undefined,
      };
    }),
    available: catalog.filter(({ id }) => !installedIds.has(id)),
  };
}

/** Keyboard tab cycling for BrushImportDialog (`ArrowLeft`, `ArrowRight`, `Home`, `End`). */
export function stepBrushManagerTab(current: BrushManagerTab, key: string): BrushManagerTab | null {
  const index = BRUSH_MANAGER_TABS.indexOf(current);
  const last = BRUSH_MANAGER_TABS.length - 1;
  switch (key) {
    case 'ArrowRight':
      return BRUSH_MANAGER_TABS[index === last ? 0 : index + 1];
    case 'ArrowLeft':
      return BRUSH_MANAGER_TABS[index === 0 ? last : index - 1];
    case 'Home':
      return BRUSH_MANAGER_TABS[0];
    case 'End':
      return BRUSH_MANAGER_TABS[last];
    default:
      return null;
  }
}

/**
 * Coordinates catalog fetches in `BrushImportDialog`:
 * - Deduplicates only COMPLETED loads so blurring the URL input or revisiting
 *   the Catalog tab does not re-fetch an already-loaded catalog.
 * - Cancelling an in-flight load (e.g. switching tabs before the fetch settles)
 *   clears the loading state without recording the key as completed, so
 *   returning to the Catalog tab fetches cleanly instead of stranding (F11).
 */
export class CatalogLoadCoordinator<T extends { readonly aborted?: boolean }> {
  #completedKey = '';
  #active: { readonly key: string; readonly controller: AbortController } | null = null;

  start(
    key: string,
    load: (signal: AbortSignal) => Promise<T>,
    callbacks: {
      readonly onLoading: (loading: boolean) => void;
      readonly onSettled: (result: T) => void;
    },
  ): () => void {
    if (key === this.#completedKey) {
      callbacks.onLoading(false);
      return () => {};
    }
    this.#active?.controller.abort();
    const controller = new AbortController();
    const token = { key, controller };
    this.#active = token;
    callbacks.onLoading(true);

    void load(controller.signal).then(
      (result) => {
        if (this.#active !== token) return;
        this.#active = null;
        if (result.aborted) {
          callbacks.onLoading(false);
          return;
        }
        this.#completedKey = key;
        callbacks.onSettled(result);
        callbacks.onLoading(false);
      },
      () => {
        if (this.#active !== token) return;
        this.#active = null;
        callbacks.onLoading(false);
      },
    );

    return () => {
      if (this.#active === token) {
        this.#active = null;
        controller.abort();
        callbacks.onLoading(false);
      }
    };
  }
}
