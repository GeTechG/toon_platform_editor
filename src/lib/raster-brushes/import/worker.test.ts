import { describe, expect, it } from 'bun:test';
import { encodePngRgba } from './png';
import { analyzeBrushImportFiles } from './worker-core';
import { writeZip } from './zip';

const enc = (s: string) => new TextEncoder().encode(s);

describe('Import Web Worker core & security boundaries (Seam 5)', () => {
  it('contains zero DOMParser or dynamic JS evaluation in the worker module tree', async () => {
    const workerSrc = await Bun.file(new URL('./import-worker.ts', import.meta.url)).text();
    const coreSrc = await Bun.file(new URL('./worker-core.ts', import.meta.url)).text();
    const xmlSrc = await Bun.file(new URL('./xml.ts', import.meta.url)).text();
    const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    for (const src of [workerSrc, coreSrc, xmlSrc]) {
      const code = stripComments(src);
      expect(code).not.toMatch(/\bDOMParser\b/);
      expect(code).not.toContain('new Function');
      expect(code).not.toContain('eval(');
    }
  });

  it('rejects standalone GIMP formats (.gbr/.gih/.vbr/.gdyn) explicitly', async () => {
    for (const ext of ['.gbr', '.gih', '.vbr', '.gdyn']) {
      const result = await analyzeBrushImportFiles([{ name: `tip${ext}`, bytes: new Uint8Array([1, 2, 3, 4]) }]);
      expect(result.items).toHaveLength(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].code).toBe('UNSUPPORTED_STANDALONE_FORMAT');
    }
  });

  it('rejects hostile .bundle with XXE <!ENTITY> or oversized PNG without crashing', async () => {
    const xxeXml = `<?xml version="1.0"?><!DOCTYPE manifest [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><manifest:manifest>&xxe;</manifest:manifest>`;
    const xxeBundle = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(xxeXml), compress: true },
    ]);
    const xxeRes = await analyzeBrushImportFiles([{ name: 'evil.bundle', bytes: xxeBundle }]);
    expect(xxeRes.items).toHaveLength(0);
    expect(xxeRes.errors).toHaveLength(1);
    expect(xxeRes.errors[0].code).toBe('XML_FORBIDDEN_DECLARATION');

    // Oversized PNG > 2048 px
    const validPng = await encodePngRgba(2, 2, new Uint8ClampedArray(16).fill(255));
    const oversizedPng = new Uint8Array(validPng);
    new DataView(oversizedPng.buffer).setUint32(16, 4096, false);
    const pngRes = await analyzeBrushImportFiles([{ name: 'huge.png', bytes: oversizedPng }]);
    expect(pngRes.items).toHaveLength(0);
    expect(pngRes.errors).toHaveLength(1);
    expect(pngRes.errors[0].code).toBe('PNG_DIMENSIONS_OUT_OF_RANGE');
  });

  it('rejects hostile .abr claiming > 512 brushes before allocating', async () => {
    // ABR v1 header: version=1, count=513
    const abr = new Uint8Array(4);
    const dv = new DataView(abr.buffer);
    dv.setUint16(0, 1, false);
    dv.setUint16(2, 513, false);

    const res = await analyzeBrushImportFiles([{ name: 'many.abr', bytes: abr }]);
    expect(res.items).toHaveLength(0);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].code).toBe('ABR_TOO_MANY_BRUSHES');
  });
});
