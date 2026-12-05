import { expect, it } from 'bun:test';
import { createDocument } from '../model/operations';
import { Canvas2DSheetComposer } from './sheet-composer';
import { PlaybackFrames } from '../ui/playback-frames';
import type { FrameComposer, FrameScene } from './frame-compose';

it('presents a prepared frame directly and drops it across document changes and stop', () => {
  const displayed: unknown[] = [];
  const context = {
    setTransform() {}, clearRect() {}, fillRect() {}, save() {}, beginPath() {}, rect() {}, clip() {}, restore() {},
    drawImage(source: unknown) { displayed.push(source); },
  };
  const canvas = { width: 48, height: 32, getContext: () => context } as unknown as HTMLCanvasElement;
  const stills = new PlaybackFrames<ImageBitmap>();
  const composer = new Canvas2DSheetComposer(canvas, { playback: {
    get: (doc, width, height, key) => stills.get(doc, { width, height }, key),
    keep() {},
    release: () => stills.release(),
  } });
  const sheet = { width: 24, height: 16 };
  const doc = createDocument();
  const bitmap = { close() {} } as ImageBitmap;
  const present = { stageWidth: 48, stageHeight: 32, sheetX: 0, sheetY: 0, sheetW: 48, sheetH: 32,
    angle: 0, stretch: 2, paper: '#fff', gridStep: 0 };
  const key = { doc, key: 2, total: 8 };
  stills.keep(doc, sheet, key.key, bitmap, key.total);
  expect(composer.presentPlaybackStill(sheet.width, sheet.height, key, present)).toBe(true);
  expect(displayed).toEqual([bitmap]);
  expect(composer.presentPlaybackStill(sheet.width, sheet.height, { ...key, doc: createDocument() }, present)).toBe(false);
  stills.keep(doc, sheet, key.key, bitmap, key.total);
  composer.clearPlayback();
  expect(composer.presentPlaybackStill(sheet.width, sheet.height, key, present)).toBe(false);
});

it('clears just the affected stage pixels when a raster dab is appended at a fixed view', () => {
  const clears: number[][] = [];
  const context = {
    setTransform() {}, clearRect(...rect: number[]) { clears.push(rect); }, fillRect() {}, save() {},
    beginPath() {}, rect() {}, clip() {}, restore() {}, drawImage() {},
  };
  const canvas = { width: 100, height: 100, getContext: () => context } as unknown as HTMLCanvasElement;
  const composer = new Canvas2DSheetComposer(canvas, {
    composer: { directLayerSource: () => canvas, invalidate() {} } as unknown as FrameComposer,
  });
  const doc = createDocument();
  doc.layers[0].kind = 'raster';
  const stage = { stageWidth: 100, stageHeight: 100, sheetX: 10, sheetY: 10, sheetW: 80, sheetH: 80,
    angle: 0, stretch: 1, paper: '#fff', gridStep: 0 };
  const scene: FrameScene = { doc, activeLayer: 0, frame: 0, viewport: { scale: 1, dpr: 1 }, tools: doc.tools,
    ghosts: { frames: [], layers: [0] } };
  const withDabs = (count: number): FrameScene => ({ ...scene, live: { id: 3, incremental: {
    count, paintRange() {}, dirtyRect: () => ({ x: 25, y: 33, width: 6, height: 8 }),
  } } });
  composer.composeAndPresent(80, 80, withDabs(1), stage);
  composer.composeAndPresent(80, 80, withDabs(2), stage);
  composer.invalidate();
  composer.composeAndPresent(80, 80, withDabs(3), stage);
  expect(clears).toEqual([[0, 0, 100, 100], [33, 41, 10, 12], [0, 0, 100, 100]]);
});
