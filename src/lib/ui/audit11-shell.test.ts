import { afterEach, describe, expect, it, mock } from 'bun:test';
import { t } from '../i18n';
import { buildKeymap, chordOf, studioCommands } from './keymap';
import { duplicateDraft, listDrafts, saveDraft } from '../draft/store';
import { FakeReq, fakeIndexedDB, setIndexedDB } from '../test-support/fake-idb';

// The drafts hub is its own component since 2026-10-05.
const hubUi = await Bun.file(new URL('./DraftsHub.svelte', import.meta.url)).text();

// Eleventh audit, the studio shell. Editor.svelte is asserted as source, like
// shell-audit.test.ts; what can run for real (the key rule, the store) does.
const editorUi = await Bun.file(new URL('./Editor.svelte', import.meta.url)).text();

function fn(name: string): string {
  const match = editorUi.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n  }\\n`));
  if (!match) throw new Error(`missing ${name}`);
  return match[0];
}

describe('a held key', () => {
  const keys = buildKeymap(studioCommands([]), {});
  // A live transform: outside one nothing holds W and Q only picks a tool.
  const repeats = (key: string): boolean => {
    const chord = chordOf({ key, code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: /^[A-Z]$/.test(key) });
    const command = chord === null ? null : keys.resolve(chord, { transform: true });
    return command !== null && keys.repeats(command);
  };

  it('repeats only what is meant to run on: steps, size, zoom, undo, new frames', () => {
    for (const key of ['ArrowLeft', 'ArrowDown', '+', '-', 'z', 'Z', 'y', 'a', 'A', 'F7', 'q', 'w', 'Delete']) {
      expect(repeats(key)).toBe(true);
    }
  });

  it('does not flip a toggle over and over: Space, K, X, M, F, H', () => {
    // Held for half a second, K flipped the onion skin a dozen times and
    // stopped wherever the auto-repeat did; Space started and stopped the
    // preview, and a held Space on a transform applied it and then played.
    for (const key of [' ', 'k', 'K', 'x', 'm', 'f', 'h', 'H', 'Enter', 'c', 'v']) {
      expect(repeats(key)).toBe(false);
    }
  });

  it('is dropped by the handler once the editor owns it', () => {
    const handler = fn('onKeydown');
    expect(handler).toMatch(/if \(e\.repeat && !\(command !== null && editor\.keymap\.repeats\(command\)\)\) \{\s*e\.preventDefault\(\);\s*return;/);
    // Before the transform's Enter and Esc and before the command runs.
    const held = handler.indexOf('editor.keymap.repeats(command)');
    expect(held).toBeLessThan(handler.indexOf('if ((editor.transform &&'));
    expect(held).toBeLessThan(handler.lastIndexOf('runCommand(command, e, fromPointer)'));
  });

  it('with Ctrl or Alt does its thing once: one save, one log file', () => {
    // A held Alt+L downloaded a log file per auto-repeat.
    const handler = fn('onKeydown');
    // Ctrl+S applies a live transform first (owner-fourteenth-shell).
    expect(handler).toMatch(/if \(!e\.repeat\) \{\s*saveByHand\(\);/);
    // Every Alt command, Alt+L among them, goes through the one branch.
    expect(handler).toMatch(/if \(e\.altKey\) \{\s*if \(command\) \{[^]*?if \(!e\.repeat && !blocked\) \{\s*runCommand\(command, e\);/);
    expect(editorUi).toMatch(/case 'error-log':\s*downloadErrorLog\(\);/);
  });
});

describe('Alt+E and Alt+S under an open sheet', () => {
  it('open nothing on top of it', () => {
    // With the settings open, Alt+S stacked the export over them and Alt+E
    // the mega-eraser warning over both — three modals deep.
    const handler = fn('onKeydown');
    expect(handler).toMatch(/const modalOpen = document\.querySelector\(SHEET_UP\) !== null;/);
    // Alt+L alone goes on under a sheet: its file opens nothing on top.
    expect(handler).toContain("const blocked = (modalOpen && command !== 'error-log') || (editor.gestureHeld && command.startsWith('tool:'));");
    expect(handler).toMatch(/if \(!e\.repeat && !blocked\) \{\s*runCommand\(command, e\);/);
  });
});

describe('a drawing replaced by another', () => {
  it('does not keep the old one’s «сохранено локально»', () => {
    // An opened file read «сохранено локально 22:38» before a byte of it was
    // written — the time and size were the previous drawing’s.
    expect(fn('adoptOpenedDoc')).toContain('editor.lastSavedAt = null;');
    expect(fn('openDraft')).toMatch(/draftId = entry\.id;\s*editor\.lastSavedAt = null;/);
  });
});

describe('the drafts sheet', () => {
  it('says the list is empty in the same live region that counted it', () => {
    // Deleting the last draft swapped the counting region for a plain
    // paragraph, so the one deletion that empties the list was not heard.
    expect(hubUi).toMatch(
      /<div class="drafts-said" aria-live="polite">\s*\{#if drafts\.length === 0\}\s*<p class="empty">\{t\('editor\.drafts_empty'\)\}<\/p>\s*\{:else\}\s*<p class="hub-hint">/,
    );
  });

  it('a copy that did not fit says so instead of doing nothing', () => {
    expect(fn('copyDrafts')).toMatch(/if \(failed && sources\.every\(\(id\) => drafts\.some\(\(d\) => d\.id === id\)\)\) \{\s*void tell\(t\('editor\.draft_copy_failed'\)\);/);
    expect(t('editor.draft_copy_failed')).toContain('места');
  });
});

describe('duplicating a draft into full storage', () => {
  afterEach(() => {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  });

  it('answers null, not the id of a copy that was never written', async () => {
    const inner = fakeIndexedDB() as { open(): FakeReq };
    let full = false;
    setIndexedDB({
      open() {
        const req = inner.open();
        const db = req.result as { transaction(): { onerror: (() => void) | null; objectStore(n: string): { put: unknown } } };
        const open = db.transaction.bind(db);
        db.transaction = () => {
          const tx = open();
          if (full) {
            const store = tx.objectStore.bind(tx);
            tx.objectStore = (n: string) => {
              const s = store(n);
              s.put = () => {
                queueMicrotask(() => tx.onerror?.());
                return new FakeReq();
              };
              return s;
            };
          }
          return tx;
        };
        return req;
      },
    });
    await saveDraft('a', { schema_version: 1 });
    full = true;
    const warn = console.warn;
    console.warn = mock(() => {});
    try {
      expect(await duplicateDraft('a')).toBeNull();
    } finally {
      console.warn = warn;
    }
    expect(await listDrafts()).toHaveLength(1);
  });
});

describe('the update lock', () => {
  it('comes back if the browser lets a second Esc close it', () => {
    // Chrome makes `cancel` uncancellable on a repeated Esc without a click.
    expect(editorUi).toMatch(/class="updating"[^]*?onclose=\{\(\) => editor\.updating && updatingEl\?\.showModal\(\)\}/);
  });
});

describe('copy', () => {
  it('a refused drop names the drafts file it would have taken too', () => {
    expect(t('editor.file_unsupported')).toContain('.toonops');
  });
});
