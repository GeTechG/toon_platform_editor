#!/usr/bin/env node
/**
 * Real-Chromium E2E verification for `import-raster-brush-packs` (Task 3.2):
 * - Launches the standalone `editor/` Vite dev server.
 * - Opens Chromium via `playwright-cli`, adds a raster layer, opens «Импорт кисти...».
 * - Verifies keyboard navigation (ArrowRight/ArrowLeft tabs, Escape close).
 * - Tests real Web Worker parsing of:
 *   1) Krita mixed `.bundle` (5-status preview + opt-in install into IndexedDB `toonop-brushes`),
 *   2) Multi-file `.kpp` + companion `.gbr` v2 pairing,
 *   3) Photoshop `.abr` v6.2 (Supported / Approximated / Unsupported engine),
 *   4) Hostile conflicting-version `.kpp` (alert shown, IndexedDB untouched),
 *   5) Export to `.toonbrush` download & re-import round-trip.
 * - Verifies mobile viewport (`375x667`): zero horizontal overflow & >=44px touch targets.
 */

import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const editorDir = path.resolve(__dirname, '..');
const fixturesDir = path.resolve(editorDir, 'src/lib/raster-brushes/import/fixtures');
const PORT = 4175;
const URL = `http://localhost:${PORT}/`;
const SESSION = 'verify-brush-import';

function pw(...args) {
  return execFileSync('playwright-cli', [`-s=${SESSION}`, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Dev server at ${url} did not respond within ${timeoutMs}ms`);
}

function cleanupSession() {
  try {
    pw('close');
  } catch {
    // ignore
  }
}

const server = spawn('bunx', ['--bun', 'vite', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
  cwd: editorDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitForServer(URL);
  cleanupSession();
  pw('open', URL);

  const e2eCode = `async (page) => {
    const f = (name) => ${JSON.stringify(fixturesDir)} + '/' + name;

    // 1. Wait for editor to mount and create a raster layer via the Add Layer kind picker
    await page.waitForSelector('.editor', { timeout: 10000 });
    const kindBtn = page.locator('button[aria-label*="Выбрать тип слоя"], button[aria-label*="Choose layer type"]').first();
    await kindBtn.click();
    const rasterOpt = page.locator('button:has-text("Растровый слой"), button:has-text("Raster layer")').first();
    await rasterOpt.click();

    // 2. Open Brush panel if hidden behind pop button, then click "Импорт кисти..."
    const importBtn = page.locator('button.import-btn');
    if (!(await importBtn.isVisible().catch(() => false))) {
      const brushToggle = page.locator('button[aria-label*="Кисть"], button[aria-label*="Brush"]').first();
      if (await brushToggle.isVisible().catch(() => false)) {
        await brushToggle.click();
      }
    }
    await importBtn.waitFor({ state: 'visible', timeout: 8000 });
    await importBtn.click();

    const dialog = page.locator('dialog.brush-import-dialog');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    // 3. Keyboard navigation between tabs (ArrowRight -> Export, ArrowLeft -> Import)
    const importTab = dialog.locator('.tabs button').nth(0);
    const exportTab = dialog.locator('.tabs button').nth(1);
    await importTab.focus();
    await page.keyboard.press('ArrowRight');
    const exportPressed = await exportTab.getAttribute('aria-pressed');
    if (exportPressed !== 'true') throw new Error('ArrowRight did not activate Export tab');
    await page.keyboard.press('ArrowLeft');
    const importPressed = await importTab.getAttribute('aria-pressed');
    if (importPressed !== 'true') throw new Error('ArrowLeft did not return to Import tab');

    const fileInput = dialog.locator('input[type="file"]');

    // 4. Case A: Krita mixed .bundle (4 presets across statuses + opt-in + install into IndexedDB)
    await fileInput.setInputFiles(f('krita-v50-mixed.bundle'));
    await dialog.locator('.preview-list .preview-row').first().waitFor({ state: 'visible', timeout: 10000 });
    const bundleRowCount = await dialog.locator('.preview-list .preview-row').count();
    if (bundleRowCount !== 4) throw new Error('Expected 4 bundle rows, got ' + bundleRowCount);

    // Only Supported (1) checked by default
    const installBtn = dialog.locator('footer .key.primary');
    const initialInstallText = (await installBtn.textContent())?.trim() ?? '';
    if (!initialInstallText.includes('(1)')) throw new Error('Expected (1) pre-selected, got: ' + initialInstallText);

    // Opt-in to Tip recovered only ("Bundle Smudge")
    const smudgeRow = dialog.locator('.preview-row', { hasText: 'Bundle Smudge' });
    await smudgeRow.locator('input[type="checkbox"]').check();
    const afterOptInText = (await installBtn.textContent())?.trim() ?? '';
    if (!afterOptInText.includes('(2)')) throw new Error('Expected (2) after opt-in, got: ' + afterOptInText);

    await installBtn.click();
    await dialog.locator('.report', { hasText: '2' }).waitFor({ state: 'visible', timeout: 8000 });

    // Verify IndexedDB toonop-brushes has 2 stored presets
    const dbCountAfterInstall = await page.evaluate(async () => {
      return await new Promise((resolve, reject) => {
        const req = indexedDB.open('toonop-brushes', 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('presets', 'readonly');
          const all = tx.objectStore('presets').getAll();
          all.onsuccess = () => { db.close(); resolve(all.result.length); };
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      });
    });
    if (dbCountAfterInstall < 2) throw new Error('Expected >=2 presets in toonop-brushes, got ' + dbCountAfterInstall);

    // 5. Case B: Multi-file paired .kpp + .gbr resolves to Supported
    await fileInput.setInputFiles([f('krita-v50-external-tip.kpp'), f('external-chalk.gbr')]);
    await dialog.locator('.preview-row.status-supported', { hasText: 'Krita External Chalk' }).waitFor({ state: 'visible', timeout: 8000 });

    // 6. Case C: Photoshop .abr v6.2 shows Supported, Approximated, Unsupported engine
    await fileInput.setInputFiles(f('ps-v62-pack.abr'));
    await dialog.locator('.preview-row.status-supported', { hasText: 'Studio Ink' }).waitFor({ state: 'visible', timeout: 8000 });
    await dialog.locator('.preview-row.status-approximated', { hasText: 'Dual Grain' }).waitFor({ state: 'visible', timeout: 8000 });
    await dialog.locator('.preview-row.status-unsupported-engine', { hasText: 'Round Bristle' }).waitFor({ state: 'visible', timeout: 8000 });

    // 7. Case D: Hostile conflicting KPP shows alert and leaves IndexedDB untouched
    await fileInput.setInputFiles(f('krita-v50-version-conflict.kpp'));
    await dialog.locator('.error-list').waitFor({ state: 'visible', timeout: 8000 });
    const dbCountAfterError = await page.evaluate(async () => {
      return await new Promise((resolve, reject) => {
        const req = indexedDB.open('toonop-brushes', 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('presets', 'readonly');
          const all = tx.objectStore('presets').getAll();
          all.onsuccess = () => { db.close(); resolve(all.result.length); };
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      });
    });
    if (dbCountAfterError !== dbCountAfterInstall) throw new Error('Hostile file mutated IndexedDB!');

    // 8. Case E: Export .toonbrush download and re-import round-trip
    await exportTab.click();
    await dialog.locator('.preview-list .preview-row').first().waitFor({ state: 'visible', timeout: 5000 });
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 8000 }),
      installBtn.click(),
    ]);
    const exportedName = download.suggestedFilename();
    if (!exportedName.endsWith('.toonbrush')) throw new Error('Expected .toonbrush download, got ' + exportedName);
    const savedPath = '/tmp/verify-' + Date.now() + '-' + exportedName;
    await download.saveAs(savedPath);

    await importTab.click();
    await fileInput.setInputFiles(savedPath);
    await dialog.locator('.preview-row.status-supported').first().waitFor({ state: 'visible', timeout: 8000 });

    // 9. Keyboard Escape closes dialog
    await page.keyboard.press('Escape');
    const openAfterEsc = await dialog.evaluate((el) => el.open).catch(() => false);
    if (openAfterEsc) throw new Error('Escape did not close dialog');

    // 10. Mobile viewport (375x667): zero horizontal overflow & >=44px touch targets
    await page.setViewportSize({ width: 375, height: 667 });
    if (!(await importBtn.isVisible().catch(() => false))) {
      const brushToggle = page.locator('button[aria-label*="Кисть"], button[aria-label*="Brush"]').first();
      if (await brushToggle.isVisible().catch(() => false)) {
        await brushToggle.click();
      }
    }
    await importBtn.waitFor({ state: 'visible', timeout: 8000 });
    await importBtn.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const mobileAudit = await dialog.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const buttons = [...el.querySelectorAll('button')];
      const minBtnHeight = Math.min(...buttons.map((b) => Math.round(b.getBoundingClientRect().height)));
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        fitsViewport: rect.right <= window.innerWidth + 1 && rect.left >= -1,
        minBtnHeight,
      };
    });
    if (mobileAudit.scrollWidth > mobileAudit.clientWidth + 1) {
      throw new Error('Mobile dialog horizontal overflow: ' + JSON.stringify(mobileAudit));
    }
    if (!mobileAudit.fitsViewport) {
      throw new Error('Mobile dialog exceeds viewport: ' + JSON.stringify(mobileAudit));
    }
    if (mobileAudit.minBtnHeight < 44) {
      throw new Error('Mobile dialog button below 44px touch floor: ' + JSON.stringify(mobileAudit));
    }

    return {
      ok: true,
      dbCountAfterInstall,
      exportedName,
      mobileAudit,
    };
  }`;

  const output = pw('run-code', e2eCode);
  console.log(output);
  console.log('✓ Real-Chromium E2E brush import/export verification PASSED');
} finally {
  cleanupSession();
  server.kill('SIGTERM');
}
