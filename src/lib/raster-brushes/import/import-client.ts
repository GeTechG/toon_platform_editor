import type {
  BrushImportAnalysis,
  BrushImportOptions,
  BrushImportWorkerRequest,
  BrushImportWorkerResponse,
  ImportFileInput,
} from './types';
import { analyzeBrushImportFiles } from './worker-core';

/**
 * Host-side client for the editor-owned Import Web Worker.
 * Runs all untrusted brush file parsing off the main thread in browsers,
 * with a clean direct fallback when `Worker` is unavailable (e.g. unit tests).
 */
export class BrushImportWorkerClient {
  #worker: Worker | null = null;
  #nextId = 1;
  readonly #pending = new Map<
    number,
    { resolve: (value: BrushImportAnalysis) => void; reject: (err: Error) => void }
  >();

  #ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    if (this.#worker) return this.#worker;

    // Keep the worker path stable and bypass old cached CSP headers.
    const worker = new Worker(
      new URL('./import-worker.ts', import.meta.url).href + (import.meta.env.PROD ? '?wasm-csp=1' : ''),
      { type: 'module' },
    );
    worker.onmessage = (event: MessageEvent<BrushImportWorkerResponse>) => {
      const msg = event.data;
      const waiter = this.#pending.get(msg.id);
      if (!waiter) return;
      this.#pending.delete(msg.id);
      if (msg.type === 'result') {
        waiter.resolve(msg.analysis);
      } else {
        waiter.reject(new Error(msg.message));
      }
    };
    worker.onerror = (event) => {
      const err = new Error(event.message || 'Brush import worker crashed');
      for (const waiter of this.#pending.values()) {
        waiter.reject(err);
      }
      this.#pending.clear();
      this.#worker?.terminate();
      this.#worker = null;
    };
    this.#worker = worker;
    return worker;
  }

  async analyzeFiles(
    files: readonly ImportFileInput[],
    options: BrushImportOptions & { readonly transfer?: boolean } = {},
  ): Promise<BrushImportAnalysis> {
    const worker = this.#ensureWorker();
    if (!worker) {
      return analyzeBrushImportFiles(files, options);
    }

    const id = this.#nextId++;
    const payloadFiles: { name: string; buffer: ArrayBuffer }[] = [];
    const transfers: Transferable[] = [];
    const transferredBuffers = new Set<ArrayBuffer>();

    for (const f of files) {
      let buffer: ArrayBuffer;
      if (
        options.transfer
        && f.bytes.buffer instanceof ArrayBuffer
        && f.bytes.byteOffset === 0
        && f.bytes.byteLength === f.bytes.buffer.byteLength
        && !transferredBuffers.has(f.bytes.buffer)
      ) {
        // Transfer caller-owned buffer without allocating a duplicate copy (F2)
        buffer = f.bytes.buffer;
      } else {
        const copy = new Uint8Array(f.bytes.byteLength);
        copy.set(f.bytes);
        buffer = copy.buffer;
      }
      transferredBuffers.add(buffer);
      payloadFiles.push({ name: f.name, buffer });
      transfers.push(buffer);
    }

    const workerOptions: BrushImportOptions = options.pngMode ? { pngMode: options.pngMode } : {};
    return new Promise<BrushImportAnalysis>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      const req: BrushImportWorkerRequest = { id, type: 'analyze', files: payloadFiles, options: workerOptions };
      worker.postMessage(req, transfers);
    });
  }

  dispose(): void {
    for (const waiter of this.#pending.values()) {
      waiter.reject(new Error('Brush import worker disposed'));
    }
    this.#pending.clear();
    this.#worker?.terminate();
    this.#worker = null;
  }
}
