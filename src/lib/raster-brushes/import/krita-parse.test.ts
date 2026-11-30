import { describe, expect, it } from 'bun:test';
import { decodeGbrV2, encodeGbrV2 } from './gbr';
import { importKritaFiles, parseKppFile } from './krita';
import { BrushImportError } from './limits';
import { md5Hex } from './md5';
import { encodePngRgba } from './png';
import { writeZip } from './zip';

const enc = (s: string) => new TextEncoder().encode(s);

async function makeKpp(
  version: string | string[] | null,
  presetXml: string | string[],
  dims: [number, number] = [1, 1],
): Promise<Uint8Array> {
  const [w, h] = dims;
  const textChunks: { kind: 'tEXt' | 'zTXt' | 'iTXt'; keyword: string; text: string }[] = [];
  if (typeof version === 'string') {
    textChunks.push({ kind: 'tEXt', keyword: 'version', text: version });
  } else if (Array.isArray(version)) {
    for (const v of version) textChunks.push({ kind: 'tEXt', keyword: 'version', text: v });
  }
  if (typeof presetXml === 'string') {
    textChunks.push({ kind: 'iTXt', keyword: 'preset', text: presetXml });
  } else {
    for (const p of presetXml) textChunks.push({ kind: 'tEXt', keyword: 'preset', text: p });
  }
  return encodePngRgba(w, h, new Uint8ClampedArray(w * h * 4).fill(180), { textChunks });
}

describe('Internal GBR v2 decoder (Seam 4)', () => {
  it('decodes 1-byte grayscale and 4-byte RGBA GBR v2 and rejects v1/v3', () => {
    const gray = new Uint8Array([0, 128, 255, 64]);
    const gbrGray = encodeGbrV2({ name: 'Dot', width: 2, height: 2, bpp: 1, spacing: 25, pixels: gray });
    const decGray = decodeGbrV2(gbrGray);
    expect(decGray.name).toBe('Dot');
    expect(decGray.width).toBe(2);
    expect(decGray.height).toBe(2);
    expect(decGray.colorMode).toBe('alpha');
    expect(decGray.spacing).toBeCloseTo(0.25, 4);
    expect(decGray.rgba[3]).toBe(0);
    expect(decGray.rgba[7]).toBe(128);
    expect(decGray.rgba[11]).toBe(255);

    const rgba = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 128]);
    const gbrRgba = encodeGbrV2({ name: 'Color', width: 2, height: 1, bpp: 4, spacing: 15, pixels: rgba });
    const decRgba = decodeGbrV2(gbrRgba);
    expect(decRgba.colorMode).toBe('rgba');
    expect([...decRgba.rgba]).toEqual([10, 20, 30, 255, 40, 50, 60, 128]);

    // Tamper version to 3 -> rejected with GBR_UNSUPPORTED_VERSION
    const badVer = new Uint8Array(gbrGray);
    new DataView(badVer.buffer).setUint32(4, 3, false);
    expect(() => decodeGbrV2(badVer)).toThrow(BrushImportError);
    try {
      decodeGbrV2(badVer);
    } catch (err) {
      expect((err as BrushImportError).code).toBe('GBR_UNSUPPORTED_VERSION');
    }
  });
});

describe('Krita .kpp v2.2/v5.0 & .bundle parser (Seam 4)', () => {
  it('parses .kpp v2.2 and v5.0 including 1x1 preview PNG and rejects conflicting or unsupported versions', async () => {
    const xml50 = `<Preset name="Round Ink" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator radius="10" ratio="1" hfade="0.8" vfade="0.8" type="circle" shape="circle"/></Brush>]]></param>
    </Preset>`;
    const kpp50 = await makeKpp('5.0', xml50, [1, 1]);
    const parsed50 = await parseKppFile('round.kpp', kpp50);
    expect(parsed50.version).toBe('5.0');
    expect(parsed50.paintOpId).toBe('paintbrush');
    expect(parsed50.name).toBe('Round Ink');
    expect(parsed50.previewWidth).toBe(1);
    expect(parsed50.previewHeight).toBe(1);

    const xml22 = `<Preset name="Legacy Round" paintopid="paintbrush" version="2.2">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.15"><MaskGenerator radius="8" ratio="1" hfade="0.5" vfade="0.5" type="circle"/></Brush>]]></param>
    </Preset>`;
    const kpp22 = await makeKpp('2.2', xml22, [4, 4]);
    const parsed22 = await parseKppFile('legacy.kpp', kpp22);
    expect(parsed22.version).toBe('2.2');

    // Conflicting duplicate PNG version chunks
    const conflictVer = await makeKpp(['2.2', '5.0'], xml50);
    await expect(parseKppFile('conflict.kpp', conflictVer)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'KPP_VERSION_CONFLICT',
    });

    // PNG version vs XML version mismatch
    const mismatchXml = await makeKpp('2.2', xml50);
    await expect(parseKppFile('mismatch.kpp', mismatchXml)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'KPP_VERSION_CONFLICT',
    });

    // Missing PNG version key (even if XML has version="5.0" -> NO silent fallback!)
    const missingVer = await makeKpp(null, xml50);
    await expect(parseKppFile('nover.kpp', missingVer)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'KPP_INVALID_METADATA',
    });

    // Unsupported version outside {'2.2', '5.0'}
    const badVer = await makeKpp('6.0', `<Preset name="Future" paintopid="paintbrush" version="6.0"/>`);
    await expect(parseKppFile('future.kpp', badVer)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'KPP_UNSUPPORTED_VERSION',
    });

    // Conflicting duplicate preset chunks
    const conflictPreset = await makeKpp('5.0', [xml50, '<Preset name="Other" paintopid="paintbrush" version="5.0"/>']);
    await expect(parseKppFile('dup-preset.kpp', conflictPreset)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'KPP_INVALID_METADATA',
    });

    // Empty XML version="" conflicts with PNG version="5.0" (F8)
    const emptyXmlVer = await makeKpp('5.0', `<Preset name="EmptyVer" paintopid="paintbrush" version=""/>`);
    await expect(parseKppFile('empty-ver.kpp', emptyXmlVer)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'KPP_VERSION_CONFLICT',
    });

    // Duplicate XML version attribute on <Preset> is rejected (F8)
    const dupXmlAttr = await makeKpp('5.0', `<Preset name="DupAttr" paintopid="paintbrush" version="2.2" version="5.0"/>`);
    await expect(parseKppFile('dup-attr.kpp', dupXmlAttr)).rejects.toMatchObject({
      name: 'BrushImportError',
      code: 'XML_MALFORMED',
    });
  });

  it('resolves .gbr v2 and .png resources from .bundle (name/MD5) and multi-file companion selection, while marking .gih as Missing resources', async () => {
    const tipGbr = encodeGbrV2({
      name: 'Bristle Tip',
      width: 4,
      height: 4,
      bpp: 1,
      spacing: 20,
      pixels: new Uint8Array(16).fill(220),
    });
    const tipMd5 = md5Hex(tipGbr);

    const kppWithGbr = await makeKpp(
      '5.0',
      `<Preset name="Gbr Brush" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="chalk.gbr" md5sum="${tipMd5}" spacing="0.2" scale="1"/>]]></param>
      </Preset>`,
    );

    const kppWithGih = await makeKpp(
      '5.0',
      `<Preset name="Pipe Brush" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gih_brush" filename="leaves.gih" spacing="0.25"/>]]></param>
      </Preset>`,
    );

    // 1. Multi-file selection: .kpp + companion .gbr resolves cleanly
    const multi = await importKritaFiles([
      { name: 'gbr-brush.kpp', bytes: kppWithGbr },
      { name: 'chalk.gbr', bytes: tipGbr },
    ]);
    expect(multi.errors).toHaveLength(0);
    expect(multi.items).toHaveLength(1);
    expect(multi.items[0].status).toBe('supported');
    expect(multi.items[0].preset?.tip.kind).toBe('bitmap');

    // 2. Without companion .gbr -> Missing resources
    const missing = await importKritaFiles([{ name: 'gbr-brush.kpp', bytes: kppWithGbr }]);
    expect(missing.items).toHaveLength(1);
    expect(missing.items[0].status).toBe('missing-resources');
    expect(missing.items[0].missingResources).toContain('chalk.gbr');

    // 3. .bundle with META-INF/manifest.xml containing .gbr v2 + unsupported .gih
    const manifest = `<?xml version="1.0" encoding="UTF-8"?>
      <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <manifest:file-entry manifest:media-type="application/x-krita-resourcebundle" manifest:full-path="/"/>
        <manifest:file-entry manifest:media-type="brushes" manifest:full-path="brushes/renamed-by-md5.gbr" manifest:md5sum="${tipMd5}"/>
        <manifest:file-entry manifest:media-type="brushes" manifest:full-path="brushes/leaves.gih"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/gbr-brush.kpp"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/pipe-brush.kpp"/>
      </manifest:manifest>`;

    const bundle = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(manifest), compress: true },
      { path: 'brushes/renamed-by-md5.gbr', bytes: tipGbr, compress: false },
      { path: 'brushes/leaves.gih', bytes: enc('fake gih pipe'), compress: false },
      { path: 'paintoppresets/gbr-brush.kpp', bytes: kppWithGbr, compress: false },
      { path: 'paintoppresets/pipe-brush.kpp', bytes: kppWithGih, compress: false },
    ]);

    const bundleRes = await importKritaFiles([{ name: 'pack.bundle', bytes: bundle }]);
    expect(bundleRes.errors).toHaveLength(0);
    expect(bundleRes.items).toHaveLength(2);
    const byName = new Map(bundleRes.items.map((x) => [x.name, x]));
    expect(byName.get('Gbr Brush')?.status).toBe('supported');
    expect(byName.get('Pipe Brush')?.status).toBe('missing-resources');
    expect(byName.get('Pipe Brush')?.reasons.join(' ')).toContain('.gih');

    // 4. Embedded base64 PNG resource inside .kpp v5.0 resolves cleanly
    const embeddedPng = await encodePngRgba(2, 2, new Uint8ClampedArray([
      255, 255, 255, 255, 255, 255, 255, 128,
      255, 255, 255, 64, 255, 255, 255, 0,
    ]));
    const embeddedB64 = Buffer.from(embeddedPng).toString('base64');
    const embeddedMd5 = md5Hex(embeddedPng);
    const kppEmbedded = await makeKpp(
      '5.0',
      `<Preset name="Embedded Tip" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="png_brush" filename="stamp.png" md5sum="${embeddedMd5}" spacing="0.1"/>]]></param>
        <resources><resource type="brushes" filename="stamp.png" md5sum="${embeddedMd5}">${embeddedB64}</resource></resources>
      </Preset>`,
    );
    const embRes = await importKritaFiles([{ name: 'embedded.kpp', bytes: kppEmbedded }]);
    expect(embRes.errors).toHaveLength(0);
    expect(embRes.items).toHaveLength(1);
    expect(embRes.items[0].status).toBe('supported');
    expect(embRes.items[0].preset?.tip.kind).toBe('bitmap');

    // 5. Unsupported .gbr v3 inside companion/bundle -> Missing resources (not silently accepted)
    const badGbrV3 = new Uint8Array(tipGbr);
    new DataView(badGbrV3.buffer).setUint32(4, 3, false);
    const kppV3 = await makeKpp(
      '5.0',
      `<Preset name="GbrV3 Brush" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="v3.gbr" spacing="0.2"/>]]></param>
      </Preset>`,
    );
    const v3Res = await importKritaFiles([
      { name: 'v3.kpp', bytes: kppV3 },
      { name: 'v3.gbr', bytes: badGbrV3 },
    ]);
    expect(v3Res.items).toHaveLength(1);
    expect(v3Res.items[0].status).toBe('missing-resources');
    expect(v3Res.items[0].reasons.join(' ')).toContain('v2');

    // 6. MD5 match in companion/bundle pool beats a conflicting basename match in embedded resources (F10)
    const wrongEmbedded = encodeGbrV2({ name: 'Wrong', width: 2, height: 2, bpp: 1, spacing: 10, pixels: new Uint8Array([1, 2, 3, 4]) });
    const rightPool = encodeGbrV2({ name: 'Right', width: 4, height: 4, bpp: 1, spacing: 20, pixels: new Uint8Array(16).fill(250) });
    const rightMd5 = md5Hex(rightPool);
    const kppMd5Wins = await makeKpp(
      '5.0',
      `<Preset name="MD5 Wins" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="shared.gbr" md5sum="${rightMd5}" spacing="0.2"/>]]></param>
        <resources><resource type="brushes" filename="shared.gbr">${Buffer.from(wrongEmbedded).toString('base64')}</resource></resources>
      </Preset>`,
    );
    const md5Res = await importKritaFiles([
      { name: 'md5.kpp', bytes: kppMd5Wins },
      { name: 'other-name.gbr', bytes: rightPool },
    ]);
    expect(md5Res.items[0].status).toBe('supported');
    const resolvedAssetHash = md5Res.items[0].preset?.tip.kind === 'bitmap' ? md5Res.items[0].preset.tip.assetHash : '';
    expect(md5Res.assets[resolvedAssetHash]?.width).toBe(4);

    // 7. Ambiguous name-only match (two distinct files with same basename, no MD5) -> Missing resources (F10)
    const kppAmbig = await makeKpp(
      '5.0',
      `<Preset name="Ambiguous" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="dup.gbr" spacing="0.2"/>]]></param>
      </Preset>`,
    );
    const ambigRes = await importKritaFiles([
      { name: 'ambig.kpp', bytes: kppAmbig },
      { name: 'a/dup.gbr', bytes: wrongEmbedded },
      { name: 'b/dup.gbr', bytes: rightPool },
    ]);
    expect(ambigRes.items[0].status).toBe('missing-resources');
    expect(ambigRes.items[0].reasons.join(' ').toLowerCase()).toContain('ambiguous');

    // 8. Computed MD5 ALWAYS beats a stale declared MD5 alias (F10)
    const kppStaleDeclared = await makeKpp(
      '5.0',
      `<Preset name="Computed Beats Declared" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="real.gbr" md5sum="${rightMd5}" spacing="0.2"/>]]></param>
        <resources>
          <resource type="brushes" filename="stale.gbr" md5sum="${rightMd5}">${Buffer.from(wrongEmbedded).toString('base64')}</resource>
          <resource type="brushes" filename="actual.gbr">${Buffer.from(rightPool).toString('base64')}</resource>
        </resources>
      </Preset>`,
    );
    const staleRes = await importKritaFiles([{ name: 'stale-declared.kpp', bytes: kppStaleDeclared }]);
    expect(staleRes.items[0].status).toBe('supported');
    const staleAssetHash = staleRes.items[0].preset?.tip.kind === 'bitmap' ? staleRes.items[0].preset.tip.assetHash : '';
    expect(staleRes.assets[staleAssetHash]?.width).toBe(4);
  });
});
