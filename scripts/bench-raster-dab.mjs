#!/usr/bin/env node
/**
 * Runs the raster `dab` benchmark scenarios (`1280×720` and `1920×1920`,
 * `build-up` and `wash`) in headless Chromium via `playwright-cli` under
 * 4× CPU throttling (approximating a 2 GiB Android mobile CPU).
 */

import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const editorDir = path.resolve(__dirname, '..');
const PORT = 4175;
const BASE_URL = `http://localhost:${PORT}/bench.html`;
const SESSION = 'bench-raster-dab';
const CPU_THROTTLE = Number(process.env.CPU_THROTTLE ?? 4);

const SCENARIOS = [
  { name: '1280x720 build-up (400 dabs, 2 GiB tier)', query: '?profile=raster-dab&sheetWidth=1280&sheetHeight=720&dabMode=build-up&dabCount=400&dabStrokes=6&deviceMemory=2&playbackMs=1500' },
  { name: '1280x720 wash (400 dabs, 2 GiB tier)', query: '?profile=raster-dab&sheetWidth=1280&sheetHeight=720&dabMode=wash&dabCount=400&dabStrokes=6&deviceMemory=2&playbackMs=1500' },
  { name: '1920x1920 build-up (400 dabs, 2 GiB tier)', query: '?profile=raster-dab&sheetWidth=1920&sheetHeight=1920&dabMode=build-up&dabCount=400&dabStrokes=4&deviceMemory=2&playbackMs=1500' },
  { name: '1920x1920 wash (400 dabs, 2 GiB tier)', query: '?profile=raster-dab&sheetWidth=1920&sheetHeight=1920&dabMode=wash&dabCount=400&dabStrokes=4&deviceMemory=2&playbackMs=1500' },
];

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
      // Wait for Vite to boot.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for Vite at ${url}`);
}

const vite = spawn('bunx', ['--bun', 'vite', '--port', String(PORT), '--strictPort'], {
  cwd: editorDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitForServer(BASE_URL);
  pw('open', `${BASE_URL}${SCENARIOS[0].query}`);

  const results = [];
  for (const scenario of SCENARIOS) {
    const url = `${BASE_URL}${scenario.query}`;
    const code = `async page => {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: ${CPU_THROTTLE} });
      await page.goto(${JSON.stringify(url)}, { waitUntil: 'load' });
      await page.waitForFunction(() => {
        const el = document.getElementById('bench');
        return el && (el.dataset.benchState === 'done' || el.dataset.benchState === 'error');
      }, { timeout: 60000 });
      const state = await page.evaluate(() => ({
        state: document.getElementById('bench')?.dataset.benchState,
        status: document.querySelector('.bench-status')?.textContent,
        result: window.__BENCH_RESULT__,
      }));
      return state;
    }`;
    const raw = pw('--raw', 'run-code', code).trim();
    const parsed = JSON.parse(raw);
    results.push({ scenario: scenario.name, cpuThrottle: CPU_THROTTLE, ...parsed });
  }
  console.log(JSON.stringify({ cpuThrottle: CPU_THROTTLE, results }, null, 2));
} finally {
  try { pw('close'); } catch { /* already closed */ }
  vite.kill('SIGTERM');
}
