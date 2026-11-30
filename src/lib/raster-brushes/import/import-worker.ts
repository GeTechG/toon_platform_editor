/// <reference lib="webworker" />
/**
 * Editor-owned Import Web Worker for untrusted brush files
 * (`.toonbrush`, `.kpp`, `.bundle`, `.abr`, `.png`).
 * Zero DOMParser, zero dynamic JS execution, strict memory/size ceilings.
 */

import type { BrushImportWorkerRequest, BrushImportWorkerResponse } from './types';
import { analyzeBrushImportFiles } from './worker-core';

declare const self: DedicatedWorkerGlobalScope;

function collectTransferables(analysis: import('./types').BrushImportAnalysis): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const out: Transferable[] = [];
  for (const asset of Object.values(analysis.assets)) {
    const buf = asset.bytes.buffer;
    if (buf instanceof ArrayBuffer && !seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  }
  for (const item of analysis.items) {
    const buf = item.previewPng?.buffer;
    if (buf instanceof ArrayBuffer && !seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  }
  return out;
}

self.onmessage = async (event: MessageEvent<BrushImportWorkerRequest>) => {
  const req = event.data;
  if (!req || req.type !== 'analyze') return;
  try {
    const inputs = req.files.map((f) => ({ name: f.name, bytes: new Uint8Array(f.buffer) }));
    const analysis = await analyzeBrushImportFiles(inputs, req.options);
    const resp: BrushImportWorkerResponse = { id: req.id, type: 'result', analysis };
    self.postMessage(resp, collectTransferables(analysis));
  } catch (err) {
    const resp: BrushImportWorkerResponse = {
      id: req.id,
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(resp);
  }
};
