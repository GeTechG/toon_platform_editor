import { describe, expect, test } from 'bun:test';
import { PLUGIN_API } from '../plugins/contract';
import { plugins } from '../plugins';
import { TOONOP_UX } from './ux-profile';
import {
  FEATURE_ITEM,
  toolSpec,
  anyToolVisible,
  visibleTools,
  toolItem,
  toolOfItem,
  kindLabel,
  slotLabel,
  slotsOf,
  allPlaced,
  itemsOf,
  panelItems,
  defaultPanels,
  hidePanelItem,
  movePanelItem,
  normalizePanels,
  panelItem,
  showPanelItem,
  addPanelItem,
  toolSlot,
  samePanels,
  itemDrawn,
  toolOpensBrush,
  columnDraws,
} from './panels';
import { phoneLayout } from './small-screen';
import * as presets from './presets';

const ids = () => panelItems().map((item) => item.id);

describe('the item registry', () => {
  test('every item has a unique id, a kind and a label', () => {
    expect(new Set(ids()).size).toBe(panelItems().length);
    for (const item of panelItems()) {
      expect(['tool', 'action', 'widget']).toContain(item.kind);
      expect(item.label.length).toBeGreaterThan(0);
    }
  });

  test('panelItem finds an item by id and refuses an unknown one', () => {
    expect(panelItem('history')?.kind).toBe('action');
    expect(panelItem('nothing-like-this')).toBeUndefined();
  });

  test('every flag an old config could carry names a real item', () => {
    for (const id of Object.values(FEATURE_ITEM)) {
      expect(ids()).toContain(id);
    }
  });
});

/**
 * A preset of somebody else's editor, as a plugin brings one: a smaller
 * toolset and its own rows. It stands in for the shipped parity presets —
 * what the editor is tested on here is the machinery, not their layout.
 */
plugins.register({
  id: 'test.bar',
  api: PLUGIN_API,
  presets: {
    bar: {
      label: 'Bar',
      brush: 'toonop-brush',
      ux: { ...TOONOP_UX, tools: ['pencil', 'eraser', 'pipette'] },
      panels: {
        base: {
          rows: [
            ['add-frame', 'delete-frame', 'timeline'],
            ['transport', 'fullscreen', 'settings', 'saved', 'publish'],
            [toolItem('pencil'), toolItem('eraser'), toolItem('pipette'), 'brush-sizes', 'color'],
          ],
        },
      },
    },
  },
});

describe('every tool is its own item', () => {
  test('the registry carries one item per selectable tool, with its key', () => {
    // Only what the register actually holds: a profile may name a tool of a
    // plugin that is not installed, and no panel places what is not there.
    for (const tool of TOONOP_UX.tools.filter((id) => toolSpec(id))) {
      const item = panelItem(toolItem(tool));
      expect(item?.kind).toBe('tool');
      expect(item?.label).toBe(toolSpec(tool)?.label);
    }
  });

  test('a tool item names the tool it selects, and nothing else does', () => {
    expect(toolOfItem(toolItem('pencil'))).toBe('pencil');
    expect(toolOfItem('history')).toBeNull();
  });

  test('the studio rail is the tools, one after another, then the save key', () => {
    const left = defaultPanels().left;
    expect(left.slice(0, 4)).toEqual([toolItem('pencil'), toolItem('eraser'), toolItem('blur'), toolItem('feather')]);
    expect(left).toContain('save');
  });

  test('a tool the profile does not draw simply draws nothing, wherever it sits', () => {
    // No per-preset arrangement decides this any more: the key is placed
    // like every other, and ToolKey renders nothing under a profile that
    // has no such tool (see ToolKey.svelte).
    expect(defaultPanels().left).toContain(toolItem('loop'));
  });
});

describe('the transport is one item', () => {
  test('the step keys travel with play, not as items of their own', () => {
    expect(panelItem('steps-back')).toBeUndefined();
    expect(panelItem('steps-forward')).toBeUndefined();
    expect(panelItem('transport')?.label).toBe('Управление воспроизведением');
  });

  test('a layout saved when they were separate loses them, keeping play', () => {
    const stored = { ...defaultPanels(), rows: [['steps-back', 'transport', 'steps-forward']] };
    expect(normalizePanels(stored).rows[0][0]).toBe('transport');
  });
});

describe('the gear and the publish key', () => {
  test('both are items like everything else, placed like the rest', () => {
    expect(panelItem('settings')?.kind).toBe('action');
    expect(panelItem('publish')?.kind).toBe('action');
    expect(defaultPanels().rows[0]).toContain('settings');
    expect(defaultPanels().left).toContain('publish');
  });

  test('the gear can be moved but never put away — it is the way back', () => {
    const hidden = hidePanelItem(defaultPanels(), 'settings');
    expect(hidden.hidden).not.toContain('settings');
    expect(hidden.rows.flat()).toContain('settings');
    // …even when a stored layout claims otherwise.
    const stored = { ...defaultPanels(), rows: [], hidden: ['settings'] };
    expect(normalizePanels(stored).hidden).not.toContain('settings');
  });

  test('the gear moves to another panel like any item', () => {
    expect(movePanelItem(defaultPanels(), 'settings', 'left', 0).left[0]).toBe('settings');
  });
});

describe('the tool keys as a group', () => {
  test('«есть ли вообще инструменты» is any tool key still placed', () => {
    expect(anyToolVisible(defaultPanels())).toBe(true);
    let bare = defaultPanels();
    for (const item of panelItems()) {
      if (toolOfItem(item.id)) {
        bare = hidePanelItem(bare, item.id);
      }
    }
    expect(anyToolVisible(bare)).toBe(false);
  });

  test('the arrangement decides which tools the editor offers', () => {
    // A preset only chooses what the arrangement starts with: put a key back
    // and the editor has that tool, take it away and it does not.
    const bar = presets.presetPanels('bar');
    expect(visibleTools(bar)).toEqual(['pencil', 'eraser', 'pipette']);

    const withFeather = showPanelItem(bar, toolItem('feather'));
    expect(visibleTools(withFeather)).toContain('feather');

    expect(visibleTools(hidePanelItem(defaultPanels(), toolItem('loop'))))
      .not.toContain('loop');
  });
});

describe('one arrangement for everybody', () => {
  test('there is a single default layout — no second setup per preset', () => {
    const panels = defaultPanels();
    expect(panels.left).toContain(toolItem('pencil'));
    expect(panels.rows[1]).toEqual(['timeline']);
  });

  test('colour and thickness each come in two widgets: the box and the plain one', () => {
    expect(panelItem('palette')?.label).toBe('Палитра');
    expect(panelItem('color')?.label).toBe('Цвет');
    expect(panelItem('brush')?.label).toBe('Кисть');
    expect(panelItem('brush-sizes')?.label).toBe('Толщина кисти');
    // The boxes are what the editor opens with; the plain pair waits on the
    // shelf for whoever wants it.
    const panels = defaultPanels();
    expect(panels.right).toContain('palette');
    expect(panels.right).toContain('brush');
    expect(panels.hidden).toContain('color');
    expect(panels.hidden).toContain('brush-sizes');
  });

  test('a preset starts from its own set, on the same machinery', () => {
    // The editor's own preset has an arrangement of its own too (owner):
    // the same items as the default, placed its way, the pixel on the shelf.
    const toonop = presets.presetPanels('toonop');
    expect(allPlaced(toonop).sort()).toEqual(allPlaced(defaultPanels()).sort());
    expect(toonop.hidden).toContain(toolItem('pixel'));

    const bar = presets.presetPanels('bar');
    // Every item is accounted for in both, just placed differently.
    expect(allPlaced(bar).sort()).toEqual(allPlaced(toonop).sort());
    expect(bar.hidden.length).toBeGreaterThan(toonop.hidden.length);
  });

  test('a preset hides the editor tools its own profile leaves out', () => {
    const bar = presets.presetPanels('bar');
    expect(bar.hidden).toContain(toolItem('feather'));
    expect(bar.hidden).toContain(toolItem('magnet'));
    expect(bar.rows[2][0]).toBe(toolItem('pencil'));
  });

});

describe('the default layouts', () => {
  test('the studio opens with the arrangement the owner set for toonop', () => {
    const studio = presets.presetPanels('toonop');
    // A desk's (owner, 2026-10-10): the tools down the left, undo and redo under them.
    expect(studio.left).toEqual([...['pencil', 'eraser', 'feather', 'mega-eraser', 'pipette', 'drag', 'loop', 'magnet'].map(toolItem), 'history']);
    // Toonop's own colours, open: no window over the sheet.
    // …and nothing else: the brush, its thickness too, is behind its tool's key.
    expect(studio.right).toEqual(['colours']);
    // No bar over the canvas (owner, 2026-10-10: it stood mostly empty): the
    // transport's row holds its keys at the far end, «Отправить» last.
    expect(studio.top).toEqual([]);
    expect(studio.rows).toEqual([
      ['fps', 'add-frame', 'transport', 'onion', 'ruler', 'audio', 'spring', 'saved', 'save', 'export', 'settings', 'manual', 'fullscreen', 'publish'],
      ['timeline'],
    ]);
    expect(studio.float).toEqual([]);
    expect(studio.hidden.slice().sort()).toEqual([
      'color', 'brush-sizes', 'delete-frame', 'copy', 'paste', 'merge',
      toolItem('pixel'), toolItem('distort'), toolItem('bucket'), toolItem('shapes'), toolItem('blur'), 'drafts', 'palette', 'brush', 'brush-key', 'brush-rail', 'tool-box', 'color-key',
    ].sort());
  });

  test('a drawing tool pressed again opens its brush — where no brush control is placed', () => {
    // Toonop's desk keeps the brush box in its right column; without it, as on a phone:
    const studio = presets.presetPanels('toonop');
    expect(toolOpensBrush(studio, 'pencil')).toBe(true);
    expect(toolOpensBrush(studio, 'eraser')).toBe(true);
    // A help tool has no brush: the hand, the lasso, the pipette.
    expect(toolOpensBrush(studio, 'drag')).toBe(false);
    expect(toolOpensBrush(studio, 'pipette')).toBe(false);
    // The box, its key or the row of dots on a panel: the brush is already there.
    expect(toolOpensBrush(defaultPanels(), 'pencil')).toBe(false);
    expect(toolOpensBrush(movePanelItem(studio, 'brush-key', 'top'), 'pencil')).toBe(false);
    expect(toolOpensBrush(movePanelItem(studio, 'brush-sizes', 'left'), 'pencil')).toBe(false);
    expect(toolOpensBrush(movePanelItem(studio, 'brush-sizes', 'left'), 'blur')).toBe(true);
  });

  test('the sliders beside the canvas are not the brush box: a tool pressed again still opens it', () => {
    expect(toolOpensBrush(presets.presetPanels('toonop'), 'pencil')).toBe(true);
  });

  test('a spring draws nothing: a bar holding only it is not drawn, a phone keeps it out of «⋯»', () => {
    const has = { pipette: true, publish: true, fullscreen: true };
    expect(columnDraws(['spring'], has)).toBe(false);
    expect(columnDraws(['spring', 'save'], has)).toBe(true);
    const toonop = presets.presetPanels('toonop');
    expect(phoneLayout(toonop, toonop, { tools: [], tall: true, room: 4, drawn: () => true }).more.flatMap((group) => group.items)).not.toContain('spring');
  });

  test('the top bar is a slot like the columns: it takes a drop, is read back, and is offered', () => {
    const base = defaultPanels();
    expect(base.top).toEqual([]);
    expect(base.hidden).toEqual(expect.arrayContaining(['brush-key', 'color-key']));
    const moved = movePanelItem(base, 'onion', 'top');
    expect(moved.top).toEqual(['onion']);
    expect(moved.rows.flat()).not.toContain('onion');
    expect(itemsOf(moved, 'top')).toEqual(['onion']);
    expect(slotsOf(moved)).toContain('top');
    expect(slotLabel('top')).toBe('Сверху');
    expect(normalizePanels(JSON.parse(JSON.stringify(moved))).top).toEqual(['onion']);
    expect(samePanels(moved, base)).toBe(false);
    expect(itemDrawn(moved, 'onion', { left: true, right: true, rows: true })).toBe(true);
  });

  test('the one arrangement the reference presets start from is not toonop\'s', () => {
    const base = defaultPanels();
    expect(base.rows[0]).toEqual(['fps', 'transport', 'add-frame', 'onion', 'audio', 'settings', 'drafts', 'saved']);
    expect(base.left).toContain(toolItem('distort'));
  });

  test('every item is placed or hidden, exactly once', () => {
    expect(allPlaced(defaultPanels()).slice().sort()).toEqual(ids().slice().sort());
    expect(defaultPanels().hidden).toContain('tool-box');
  });
});

describe('reading a stored layout', () => {
  test('nothing stored is the layout default', () => {
    expect(normalizePanels(null)).toEqual(defaultPanels());
  });

  test('unknown ids and repeats are dropped', () => {
    const stored = { ...defaultPanels(), left: ['history', 'history', 'not-an-item'] };
    const left = normalizePanels(stored).left;
    expect(left.filter((id) => id === 'history')).toHaveLength(1);
    expect(left).not.toContain('not-an-item');
  });

  test('an item the stored layout never heard of returns to its default slot', () => {
    const stored = defaultPanels();
    const without = { ...stored, right: stored.right.filter((id) => id !== 'brush') };
    expect(normalizePanels(without).right).toContain('brush');
  });

  test('an item stored as hidden stays hidden', () => {
    const stored = hidePanelItem(defaultPanels(), 'onion');
    const back = normalizePanels(stored);
    expect(back.hidden).toContain('onion');
    expect(back.rows.flat()).not.toContain('onion');
  });
});

describe('rows are made and unmade', () => {
  test('a drop between rows makes a row there and pushes the rest down', () => {
    const start = defaultPanels();
    const next = movePanelItem(start, 'onion', 'newrow:1');
    expect(next.rows).toHaveLength(start.rows.length + 1);
    expect(next.rows[1]).toEqual(['onion']);
    expect(next.rows[2][0]).toBe(start.rows[1][0]);
  });

  test('a row left empty goes away instead of sitting there unhittable', () => {
    const start = defaultPanels();
    // The last row is the strip alone: moving it out empties that row.
    const next = movePanelItem(start, 'timeline', 'row:0', 0);
    expect(next.rows).toHaveLength(start.rows.length - 1);
    expect(next.rows[0][0]).toBe('timeline');
  });

  test('a row past the end is a new row at the end', () => {
    const start = defaultPanels();
    const next = movePanelItem(start, 'onion', `row:${start.rows.length + 5}`);
    expect(next.rows.at(-1)).toEqual(['onion']);
  });

  test('a stored layout never keeps an empty row', () => {
    const stored = { ...defaultPanels(), rows: [[], ['onion'], []] };
    expect(normalizePanels(stored).rows.every((row) => row.length > 0)).toBe(true);
  });
});

describe('a layout saved before rows could be made', () => {
  test('the drawing row of the old bar setup goes back to the columns', () => {
    // That row held the tool keys and the two boxes; as a row of the bottom
    // panel the boxes do not fit, so they return to where the arrangement
    // keeps them.
    const legacy = {
      bottom: ['timeline'],
      bar: ['transport'],
      draw: [toolItem('pencil'), 'brush', 'palette'],
    };
    const panels = normalizePanels(legacy);
    expect(panels.rows).toHaveLength(2);
    expect(panels.left).toContain(toolItem('pencil'));
    expect(panels.right).toContain('brush');
    expect(panels.right).toContain('palette');
  });

  test('its two bottom rows become the first two rows', () => {
    const legacy = {
      left: [toolItem('pencil')],
      right: ['palette'],
      bottom: ['timeline'],
      bar: ['transport'],
      float: [],
      hidden: [],
    };
    const panels = normalizePanels(legacy);
    expect(panels.rows[0][0]).toBe('timeline');
    expect(panels.rows[1]).toEqual(['transport']);
    expect(panels.left[0]).toBe(toolItem('pencil'));
  });
});

describe('moving an item', () => {
  test('it leaves the slot it came from and lands at the index given', () => {
    const next = movePanelItem(defaultPanels(), 'onion', 'left', 0);
    expect(next.left[0]).toBe('onion');
    expect(next.rows.flat()).not.toContain('onion');
  });

  test('no index means the end of the slot', () => {
    const next = movePanelItem(defaultPanels(), 'onion', 'left');
    expect(next.left.at(-1)).toBe('onion');
  });

  test('moving inside a slot reorders instead of duplicating', () => {
    const start = defaultPanels();
    const next = movePanelItem(start, start.rows[0][2], 'row:0', 0);
    expect(next.rows[0][0]).toBe(start.rows[0][2]);
    expect(next.rows[0]).toHaveLength(start.rows[0].length);
  });

  test('hiding an item is a move to the hidden slot', () => {
    expect(hidePanelItem(defaultPanels(), 'fps').hidden).toContain('fps');
  });
});

describe('showing an item again', () => {
  test('it goes back where its layout has it', () => {
    const hidden = hidePanelItem(defaultPanels(), 'fps');
    expect(showPanelItem(hidden, 'fps').rows.flat()).toContain('fps');
  });

  test('there is no layers popup any more — the strip carries the rows', () => {
    expect(panelItem('layers')).toBeUndefined();
    expect(allPlaced(defaultPanels())).not.toContain('layers');
  });
});

describe('the slots a layout offers', () => {
  test('the slots are the two columns, the rows, the canvas and the shelf', () => {
    const slots = slotsOf(defaultPanels());
    expect(slots).toContain('left');
    expect(slots).toContain('right');
    expect(slots).toContain('float');
    expect(slots.at(-1)).toBe('hidden');
  });

  test('itemsOf reads a slot, and a row to be made is empty', () => {
    const studio = defaultPanels();
    expect(itemsOf(studio, 'row:1')).toEqual(['timeline']);
    expect(itemsOf(studio, 'left')).toEqual(studio.left);
    expect(itemsOf(studio, 'newrow:1')).toEqual([]);
    expect(itemsOf(studio, 'row:99')).toEqual([]);
  });

  test('every row the layout has is a slot, and there is one more to make', () => {
    const studio = defaultPanels();
    const slots = slotsOf(studio);
    expect(slots).toContain('row:0');
    expect(slots).toContain('row:1');
    expect(slots).toContain(`newrow:${studio.rows.length}`);
    expect(slotLabel('row:0')).toBe('Строка 1');
    expect(slotLabel('newrow:2')).toBe('Новая строка');
  });

  test('every kind of item has a word for it', () => {
    for (const item of panelItems()) {
      expect(kindLabel(item.kind).length).toBeGreaterThan(0);
    }
  });
});

// --- Wiring ---------------------------------------------------------------
// The state class and the sheets are runes/Svelte, so they are asserted as
// source (same contract style as layers-panel.test.ts).
const state = await Bun.file(new URL('./editor-state.svelte.ts', import.meta.url)).text();
const editorUi = await Bun.file(new URL('./Editor.svelte', import.meta.url)).text();
const sheet = await Bun.file(new URL('./SettingsSheet.svelte', import.meta.url)).text();

describe('the editor is arranged from the config', () => {
  test('the state holds the arrangement, moves items and writes it down', () => {
    expect(state).toContain('panels = $state');
    expect(state).toContain('movePanelItem(');
    expect(state).toContain('panels: $state.snapshot(this.panels)');
  });

  test('what a button does is still read off the arrangement', () => {
    // `features` is no longer a second switch beside placement: an item is
    // offered exactly when it sits in a panel.
    expect(state).toContain('panelItemVisible(this.panels');
  });

  test('every panel draws the items the config puts in it', () => {
    expect(editorUi).toContain('{#snippet slot(');
    expect(editorUi).toContain('{#snippet panelItem(');
    expect(editorUi).toContain('{@render slot(panels.left');
    expect(editorUi).toContain('{@render slot(panels.right');
    // The bottom panel is as many rows as the arrangement has.
    expect(editorUi).toContain('{#each panels.rows as row, i (i)}');
    expect(editorUi).toContain('data-slot="row:{i}"');
  });

  test('the settings sheet only sends you to the arranger — the list is gone', () => {
    expect(sheet).toContain('Расположение');
    expect(sheet).toContain('editor.arranging = true');
    expect(sheet).not.toContain('editor.movePanelItem');
  });
});

describe('the «+» by the tools', () => {
  const layout = {
    left: [toolItem('pencil'), toolItem('eraser'), 'history'],
    right: [],
    top: [],
    rows: [['fps']],
    float: [],
    hidden: [toolItem('feather'), 'copy'],
  };

  test('the tools live in the panel of the first one placed', () => {
    expect(toolSlot(layout)).toBe('left');
    expect(toolSlot({ ...layout, left: ['history'], top: [toolItem('eraser')] })).toBe('top');
    expect(toolSlot({ ...layout, left: ['history'] })).toBeNull();
  });

  test('a tool comes off the shelf right after the last tool, before the rest', () => {
    const next = addPanelItem(layout, toolItem('feather'));
    expect(next.left).toEqual([toolItem('pencil'), toolItem('eraser'), toolItem('feather'), 'history']);
    expect(next.hidden).toEqual(['copy']);
  });

  test('anything else goes where the preset keeps it', () => {
    const preset = { ...layout, hidden: [], rows: [['fps', 'copy']] };
    expect(addPanelItem(layout, 'copy', preset).rows).toEqual([['fps', 'copy']]);
  });
});
