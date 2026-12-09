export interface PopKeyHandle {
  isOpen: () => boolean;
  open: () => void;
  close: () => void;
  toggle: () => void;
}

/**
 * Toggles the active tool's context menu (`quickPop`) when triggered via `F6`
 * (`tool-box`). Closes any already-open click popup or `quickPop` first.
 */
export function toggleActiveToolBox(opts: {
  readonly hasBox: boolean;
  readonly arranging: boolean;
  readonly quickPop: PopKeyHandle | null | undefined;
  readonly openToolPops: readonly PopKeyHandle[];
}): 'opened' | 'closed' | 'noop' {
  if (opts.arranging) {
    return 'noop';
  }
  let closed = false;
  if (opts.quickPop?.isOpen()) {
    opts.quickPop.close();
    closed = true;
  }
  for (const handle of opts.openToolPops) {
    if (handle.isOpen()) {
      handle.close();
      closed = true;
    }
  }
  if (closed) {
    return 'closed';
  }
  if (!opts.hasBox || !opts.quickPop) {
    return 'noop';
  }
  opts.quickPop.open();
  return 'opened';
}
