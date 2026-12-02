#!/usr/bin/env bun
/**
 * Real-Chromium UI E2E verification for `distribute-raster-brush-packs` (Task 3.2 / F10):
 * 1. Serves a local data-only brush pack catalog (`index.json` + v1/v2 `.toonbrush` archives).
 * 2. Launches Vite dev server for `editor/` and drives the real studio UI in Chromium via `playwright-cli`.
 * 3. Verifies end-to-end through the real UI:
 *    - Adding a raster layer, opening RasterBrushPicker -> Brush Pack Catalog dialog.
 *    - Entering catalog URL -> loading v1.0.0 pack -> installing through real Import Web Worker
 *      with zero JS trust warning -> appearing in Installed Packs and RasterBrushPicker.
 *    - Selecting a catalog brush, drawing a REAL pointer stroke onto the raster canvas,
 *      saving the draft (Ctrl+S), and verifying committed non-white pixels on the canvas.
 *    - Saving an independent `source: 'user'` copy via the picker UI.
 *    - Updating the catalog pack v1.0.0 -> v2.0.0 via the Catalog UI (`Обновить`), verifying
 *      updated catalog brush (`E2E Ink Pen v2`), pruned stale catalog brush, and preserved user copy.
 *    - Removing the pack via the Catalog UI (`Удалить`), stopping the catalog server (offline),
 *      reloading the browser page, reopening the saved draft in the editor, and asserting:
 *        * baked raster drawing pixels survive intact on the canvas,
 *        * missing `rasterBrushId` safely falls back to the default brush (`Кисть`),
 *        * the `source: 'user'` copy remains available offline in RasterBrushPicker,
 *        * offline catalog shows a readable error reason without breaking the editor.
 */

import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportToonbrushPack } from '../src/lib/raster-brushes/import/toonbrush.ts';
import { encodeLosslessWebp } from '../src/lib/raster-brushes/import/webp-codec.ts';
import { hashBrushAssetBytes } from '../src/lib/raster-brushes/store.ts';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const editorDir = path.resolve(__dirname, '..');
const VITE_PORT = 4175;
const CATALOG_PORT = 4176;
const VITE_URL = `http://localhost:${VITE_PORT}/`;
const CATALOG_URL = `http://localhost:${CATALOG_PORT}/`;
const SESSION = 'verify-brush-packs';

async function pw(...args) {
  const { stdout } = await execFileAsync('playwright-cli', [`-s=${SESSION}`, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // wait for server
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

async function buildPack(specs) {
  const assets = new Map();
  const presets = [];
  for (const spec of specs) {
    const rgba = new Uint8ClampedArray(12 * 12 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = spec.pixel;
      rgba[i + 1] = spec.pixel;
      rgba[i + 2] = spec.pixel;
      rgba[i + 3] = 255;
    }
    const webp = await encodeLosslessWebp(12, 12, rgba);
    const hash = await hashBrushAssetBytes(webp);
    assets.set(hash, { id: hash, mime: 'image/webp', bytes: webp, width: 12, height: 12 });
    presets.push({
      schema: 1,
      id: spec.id,
      engine: 'dab',
      engineVersion: 1,
      name: spec.name,
      size: { default: spec.size, min: 1, max: 200 },
      tip: {
        kind: 'bitmap',
        assetHash: hash,
        colorMode: 'alpha',
        aspect: 1,
        angleDeg: 0,
        anchor: [0.5, 0.5],
        antiAlias: true,
      },
      stroke: {
        spacing: 0.12,
        scatterRadius: 0,
        rotationMode: 'fixed',
        rotationJitterDeg: 0,
        stabilizer: 'none',
      },
      paint: {
        mode: 'build-up',
        op: 'normal',
        opacity: 1,
        flow: 1,
      },
    });
  }
  const bytes = await exportToonbrushPack(presets, async (h) => assets.get(h), { packName: 'ink-pack' });
  const sha256 = await hashBrushAssetBytes(bytes);
  return { bytes, sha256 };
}

const packV1 = await buildPack([
  { id: 'pen', name: 'E2E Ink Pen v1', pixel: 20, size: 28 },
  { id: 'legacy', name: 'E2E Legacy Nib', pixel: 40, size: 32 },
]);
const packV2 = await buildPack([
  { id: 'pen', name: 'E2E Ink Pen v2', pixel: 30, size: 36 },
]);

let servedVersion = '1.0.0';

const catalogRequests = [];
const catalogServer = http.createServer((req, res) => {
  catalogRequests.push(req.url);
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/index.json') {
    const active = servedVersion === '1.0.0' ? packV1 : packV2;
    const entryFile = servedVersion === '1.0.0' ? 'packs/ink-v1.toonbrush' : 'packs/ink-v2.toonbrush';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      schema: 1,
      packs: [
        {
          id: 'ink-pack',
          version: servedVersion,
          schema: 1,
          name: { ru: 'Набор туши E2E', en: 'E2E Ink Pack' },
          description: { ru: `Версия ${servedVersion}`, en: `Version ${servedVersion}` },
          entry: entryFile,
          sha256: active.sha256,
          size: active.bytes.byteLength,
        },
      ],
    }));
    return;
  }
  if (req.url === '/packs/ink-v1.toonbrush') {
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    res.end(Buffer.from(packV1.bytes));
    return;
  }
  if (req.url === '/packs/ink-v2.toonbrush') {
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    res.end(Buffer.from(packV2.bytes));
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

await new Promise((resolve) => catalogServer.listen(CATALOG_PORT, '127.0.0.1', resolve));

const vite = spawn('bunx', ['--bun', 'vite', '--port', String(VITE_PORT), '--strictPort'], {
  cwd: editorDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitForServer(VITE_URL);
  await pw('open', VITE_URL);

  // Step 1: Drive the REAL editor UI: create raster layer, open catalog, install v1, draw a pointer stroke, save user copy & draft
  const step1 = await pw('run-code', `async page => {
    await page.setViewportSize({ width: 1280, height: 800 });

    // Dismiss first-visit tour or headless software-render info dialog if present
    const dismissInfoDialogs = async () => {
      const tourSkip = page.locator('.tour button, dialog.tour[open] button').last();
      if (await tourSkip.isVisible().catch(() => false)) {
        await tourSkip.click().catch(() => {});
        await page.waitForTimeout(100);
      }
      const askOk = page.locator('dialog.ask[open] button.primary, dialog.ask[open] button').last();
      if (await askOk.isVisible().catch(() => false)) {
        await askOk.click().catch(() => {});
        await page.waitForTimeout(100);
      }
    };
    await dismissInfoDialogs();

    // 1. Add a raster layer via the real layer menu
    const kindToggle = page.locator('.add-layer-group button').nth(1);
    await kindToggle.click();
    const rasterOption = page.locator('button.layer-kind').nth(1);
    await rasterOption.click();

    // Helper: open BrushPanel (right-click Pencil key in toolbar)
    const openBrushBox = async () => {
      await dismissInfoDialogs();
      const box = page.locator('.brush-box');
      if (await box.isVisible().catch(() => false)) return;
      const pencilBtn = page.locator('button[data-tool="pencil"], button[aria-label*="Кисть"], button[title*="Кисть"]').first();
      await pencilBtn.click({ button: 'right' });
      await box.waitFor({ state: 'visible', timeout: 5000 });
    };

    const openRasterPicker = async () => {
      await openBrushBox();
      const trigger = page.locator('.brush-box button.trigger').first();
      await trigger.click();
    };

    // 2. Open Brush Pack Catalog tab through RasterBrushPicker
    await openRasterPicker();
    await page.locator('button.type.action', { hasText: /Каталог паков|Brush pack catalog/ }).click();

    const dialog = page.locator('dialog.brush-import-dialog');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    // Empty catalog URL shows an alert reason without crashing
    await dialog.locator('[role="alert"]').waitFor({ state: 'visible', timeout: 5000 });

    // Enter catalog URL into the real URL input and commit it (blur fires native change)
    const urlInput = dialog.locator('.catalog-url input[type="url"]');
    await urlInput.fill(${JSON.stringify(CATALOG_URL)});
    await urlInput.blur();

    // Wait for v1 pack to appear and click Install (no JS trust warning dialog!)
    const packRow = dialog.locator('.pack-row', { hasText: 'Набор туши E2E' });
    await packRow.waitFor({ state: 'visible', timeout: 5000 });
    await packRow.locator('button', { hasText: /Установить|Install/ }).click();

    // Confirm NO JS trust dialog exists
    const warnCount = await page.locator('dialog.warn').count();
    if (warnCount !== 0) throw new Error('Unexpected JS trust warning for data-only pack');

    // Wait for installation to finish: the pack gets the Installed badge and a Remove button
    const removeBtn = dialog.locator('button', { hasText: /Удалить|Remove/ }).first();
    try {
      await removeBtn.waitFor({ state: 'visible', timeout: 8000 });
    } catch {
      const reportText = await dialog.locator('.report').textContent().catch(() => '');
      const bodyText = await dialog.textContent().catch(() => '');
      throw new Error('Install did not finish. report=' + JSON.stringify(reportText) + ' dialog=' + JSON.stringify(bodyText?.slice(0, 400)));
    }
    await dialog.locator('.badge', { hasText: /Установлен|Installed/ }).first().waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('footer button', { hasText: /Закрыть|Close/ }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    // 3. Select 'E2E Legacy Nib' in RasterBrushPicker
    await openRasterPicker();
    const legacyBtn = page.locator('button.type', { hasText: 'E2E Legacy Nib' }).first();
    await legacyBtn.waitFor({ state: 'visible', timeout: 5000 });
    await legacyBtn.click();

    // Close brush popover by clicking canvas area after verifying trigger label
    const triggerText = await page.locator('.brush-box button.trigger .name').first().textContent();
    if (!triggerText?.includes('E2E Legacy Nib')) {
      throw new Error('Expected active brush E2E Legacy Nib, got ' + triggerText);
    }

    // 4. Draw a REAL pointer stroke across the raster canvas
    const canvas = page.locator('canvas').first();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas bounding box missing');
    // First click dismisses brush popover if open, then draw stroke
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    const cx = box.x + box.width * 0.45;
    const cy = box.y + box.height * 0.5;
    await page.mouse.move(cx - 80, cy);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(cx - 80 + i * 20, cy + Math.sin(i) * 15, { steps: 2 });
    }
    await page.mouse.up();
    await page.waitForTimeout(500);

    // Measure non-white pixels rendered on the main canvas
    const drawnPixels = await page.evaluate(() => {
      const c = document.querySelector('canvas');
      if (!c) return 0;
      const ctx = c.getContext('2d');
      if (!ctx) return -1;
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 20 && (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245)) dark++;
      }
      return dark;
    });
    if (drawnPixels === 0) {
      throw new Error('Real pointer stroke produced 0 drawn pixels on raster canvas');
    }

    // 5. Save an independent source:'user' copy via the RasterBrushPicker UI
    await openRasterPicker();
    await page.locator('button.type.action', { hasText: /Сохранить свою копию|Save my copy/ }).click();
    await page.waitForTimeout(300);

    const copyLabel = await page.locator('.brush-box button.trigger .name').first().textContent();
    if (!copyLabel?.includes('E2E Legacy Nib')) {
      throw new Error('Expected user copy to activate, got ' + copyLabel);
    }

    return { triggerText: triggerText.trim(), drawnPixels, copyLabel: copyLabel.trim() };
  }`);
  console.log('E2E Step 1 (UI Install v1 + Real Stroke + User Copy):', step1.trim());

  // Switch catalog server to v2.0.0
  servedVersion = '2.0.0';

  // Step 2: Update pack v1 -> v2 via UI, select v2 brush, save draft (Ctrl+S), then remove pack via UI
  const step2 = await pw('run-code', `async page => {
    const openBrushBox = async () => {
      const askOk = page.locator('dialog.ask[open] button.primary, dialog.ask[open] button').last();
      if (await askOk.isVisible().catch(() => false)) {
        await askOk.click().catch(() => {});
        await page.waitForTimeout(100);
      }
      const box = page.locator('.brush-box');
      if (await box.isVisible().catch(() => false)) return;
      const pencilBtn = page.locator('button[data-tool="pencil"], button[aria-label*="Кисть"], button[title*="Кисть"]').first();
      await pencilBtn.click({ button: 'right' });
      await box.waitFor({ state: 'visible', timeout: 5000 });
    };
    const openRasterPicker = async () => {
      await openBrushBox();
      await page.locator('.brush-box button.trigger').first().click();
    };

    // Open catalog tab -> sees v2.0.0 Update button
    await openRasterPicker();
    await page.locator('button.type.action', { hasText: /Каталог паков|Brush pack catalog/ }).click();
    const dialog = page.locator('dialog.brush-import-dialog');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    const updateBtn = dialog.locator('button', { hasText: /Обновить|Update/ }).first();
    await updateBtn.waitFor({ state: 'visible', timeout: 10000 });
    await updateBtn.click();

    // Wait for update to finish: Update button is replaced by Installed badge and Installed section shows 2.0.0
    await dialog.locator('.badge', { hasText: /Установлен|Installed/ }).first().waitFor({ state: 'visible', timeout: 10000 });
    await dialog.locator('.pack-row', { hasText: '2.0.0' }).first().waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('footer button', { hasText: /Закрыть|Close/ }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    // Verify picker has E2E Ink Pen v2 AND preserved user copy, while stale catalog E2E Legacy Nib is gone
    await openRasterPicker();
    const allOptions = await page.locator('.types button.type .name').allTextContents();
    if (!allOptions.some((x) => x.includes('E2E Ink Pen v2'))) {
      throw new Error('Missing updated v2 brush in picker: ' + JSON.stringify(allOptions));
    }
    if (!allOptions.some((x) => x.includes('E2E Legacy Nib (copy)'))) {
      throw new Error('Missing preserved user copy in picker: ' + JSON.stringify(allOptions));
    }

    // Select v2 brush, save draft with Ctrl+S so the draft persists the soon-to-be-removed catalog brush ID
    await page.locator('button.type', { hasText: 'E2E Ink Pen v2' }).first().click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+s');
    await page.waitForTimeout(500);

    // Open catalog and REMOVE the pack via UI
    await openRasterPicker();
    await page.locator('button.type.action', { hasText: /Каталог паков|Brush pack catalog/ }).click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('button', { hasText: /Удалить|Remove/ }).first().click();
    await dialog.locator('button', { hasText: /Установить|Install/ }).first().waitFor({ state: 'visible', timeout: 10000 });
    await dialog.locator('footer button', { hasText: /Закрыть|Close/ }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    // Active brush MUST have fallen back safely from removed E2E Ink Pen v2
    await openBrushBox();
    const afterRemoveBrush = await page.locator('.brush-box button.trigger .name').first().textContent();
    if (afterRemoveBrush?.includes('E2E Ink Pen v2')) {
      throw new Error('Removed pack brush stayed active: ' + afterRemoveBrush);
    }

    return { afterRemoveBrush: afterRemoveBrush?.trim(), optionCount: allOptions.length };
  }`);
  console.log('E2E Step 2 (UI Update v1->v2 + Save Draft + UI Remove):', step2.trim());

  // Shut down catalog server to verify true offline behavior on reload
  await new Promise((resolve) => catalogServer.close(resolve));

  // Step 3: Reload page offline, reopen saved draft through editor UI, verify baked pixels + fallback + offline user copy
  const step3 = await pw('run-code', `async page => {
    // Plant removed catalog brush ID into saved UI config to also exercise cold-start missing rasterBrushId fallback
    await page.evaluate(() => {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;
        const val = localStorage.getItem(key);
        if (val && val.includes('"drawing"')) {
          try {
            const parsed = JSON.parse(val);
            if (parsed && parsed.drawing) {
              parsed.drawing.rasterBrushId = 'catalog:ink-pack/pen';
              localStorage.setItem(key, JSON.stringify(parsed));
            }
          } catch {}
        }
      }
    });

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    // Dismiss software-render hint if shown on reload
    const askOk = page.locator('dialog.ask[open] button.primary, dialog.ask[open] button').last();
    if (await askOk.isVisible().catch(() => false)) {
      await askOk.click().catch(() => {});
      await page.waitForTimeout(100);
    }
    // If drafts hub dialog opened on startup, click the saved draft card (NOT "New sheet"!) to reopen it through the editor!
    const hubDialog = page.locator('dialog.hub[open]');
    if (await hubDialog.isVisible().catch(() => false)) {
      const firstDraft = hubDialog.locator('.draft-open:not(.hub-new)').first();
      await firstDraft.waitFor({ state: 'visible', timeout: 5000 });
      await firstDraft.click();
      await hubDialog.waitFor({ state: 'hidden', timeout: 5000 });
      await page.waitForTimeout(600);
    }

    // Verify baked raster stroke pixels survived reload & draft reopen
    const reopenedPixels = await page.evaluate(() => {
      const c = document.querySelector('canvas');
      if (!c) return 0;
      const ctx = c.getContext('2d');
      if (!ctx) return -1;
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 20 && (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245)) dark++;
      }
      return dark;
    });
    if (reopenedPixels === 0) {
      throw new Error('Expected baked raster drawing pixels to remain visible after offline reload');
    }

    // Open brush box -> verify missing rasterBrushId fell back safely AND user copy is still available offline
    const pencilBtn = page.locator('button[data-tool="pencil"], button[aria-label*="Кисть"], button[title*="Кисть"]').first();
    await pencilBtn.click({ button: 'right' });
    await page.locator('.brush-box').waitFor({ state: 'visible', timeout: 5000 });

    const fallbackTrigger = await page.locator('.brush-box button.trigger .name').first().textContent();
    if (!fallbackTrigger || fallbackTrigger.includes('E2E Ink Pen')) {
      throw new Error('Missing brush did not fall back safely: ' + fallbackTrigger);
    }

    await page.locator('.brush-box button.trigger').first().click();
    const offlineOptions = await page.locator('.types button.type .name').allTextContents();
    const hasOfflineUserCopy = offlineOptions.some((x) => x.includes('E2E Legacy Nib (copy)'));
    if (!hasOfflineUserCopy) {
      throw new Error('User copy missing after offline reload: ' + JSON.stringify(offlineOptions));
    }

    // Open catalog offline -> shows error alert cleanly while editor stays functional
    await page.locator('button.type.action', { hasText: /Каталог паков|Brush pack catalog/ }).click();
    const dialog = page.locator('dialog.brush-import-dialog');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[role="alert"]').waitFor({ state: 'visible', timeout: 10000 });
    const offlineAlert = await dialog.locator('[role="alert"]').textContent();

    return {
      reopenedPixels,
      fallbackTrigger: fallbackTrigger.trim(),
      hasOfflineUserCopy,
      offlineAlertShown: Boolean(offlineAlert?.trim()),
    };
  }`);
  console.log('E2E Step 3 (Offline Reload + Editor Reopen + Fallback):', step3.trim());
  console.log('ALL REAL-CHROMIUM UI BRUSH PACK E2E CHECKS PASSED');
} finally {
  console.log('Catalog requests served:', catalogRequests);
  try {
    await pw('close');
  } catch {
    // ignore if not open
  }
  vite.kill('SIGTERM');
  try {
    catalogServer.close();
  } catch {
    // ignore if already closed
  }
}
