import { describe, expect, it } from 'bun:test';
import { decodeGbrV2, encodeGbrV2 } from './gbr';
import { decodeGih, encodeGih } from './gih';
import { importKritaFiles, parseKppFile } from './krita';
import { DAB_ANGLE, DAB_HARDNESS, DAB_FLOW, DAB_OPACITY, DAB_SIZE, DAB_STRIDE, DAB_X, DAB_Y } from '../interpolator';
import { renderDabsToRgba } from '../renderer';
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

  it('decodes internal multi-dim .gih pipes safely with bounded limits and imports .bundle/.kpp .gih brushes as Supported (Task 5.2)', async () => {
    // 1. 2D .gih: dim:2 rank0:2 sel0:pressure rank1:3 sel1:incremental (6 total 4x4 frames, 1-bpp)
    const frames = Array.from({ length: 6 }, (_, i) => ({
      name: `frame-${i}`,
      width: 4,
      height: 4,
      bpp: 1 as const,
      spacing: 25,
      pixels: new Uint8Array(16).fill(40 + i * 35),
    }));
    const gihBytes = encodeGih({
      name: 'MultiPipe',
      ncells: 6,
      axes: [
        { rank: 2, select: 'pressure' },
        { rank: 3, select: 'incremental' },
      ],
      frames,
    });
    const dec = decodeGih(gihBytes);
    expect(dec.frameCount).toBe(6);
    expect(dec.frameWidth).toBe(4);
    expect(dec.frameHeight).toBe(4);
    expect(dec.width).toBe(24);
    expect(dec.height).toBe(4);
    expect(dec.colorMode).toBe('alpha');
    expect(dec.axes).toEqual([
      { rank: 2, select: 'pressure' },
      { rank: 3, select: 'incremental' },
    ]);
    // Verify frame 0 alpha=40, frame 5 alpha=215
    expect(dec.rgba[3]).toBe(40);
    expect(dec.rgba[(5 * 4) * 4 + 3]).toBe(215);

    // 2. Rejects > 64 frames BEFORE allocation
    const tooManyFrames = encodeGih({
      name: 'TooMany',
      ncells: 65,
      axes: [{ rank: 65, select: 'incremental' }],
      frames: Array.from({ length: 65 }, (_, i) => ({
        name: `f${i}`,
        width: 1,
        height: 1,
        bpp: 1 as const,
        spacing: 10,
        pixels: new Uint8Array([255]),
      })),
    });
    expect(() => decodeGih(tooManyFrames)).toThrow(BrushImportError);

    // 3. Rejects total RGBA > 16 MiB BEFORE allocation (e.g. 2 frames of 1600x1600 = 20.48 MiB)
    const hugeHeadersOnly = (() => {
      const h = encodeGbrV2({ name: 'Big', width: 1600, height: 1600, bpp: 1, spacing: 10, pixels: new Uint8Array(0) });
      // Patch out truncated size check in encoder isn't needed: header-only fake frames
      const hdr = new TextEncoder().encode('Huge\n2 ncells:2 dim:1 rank0:2 sel0:incremental\n');
      const gbr1 = h.slice(0, 32);
      const out = new Uint8Array(hdr.length + gbr1.length * 2);
      out.set(hdr, 0);
      out.set(gbr1, hdr.length);
      out.set(gbr1, hdr.length + gbr1.length);
      return out;
    })();
    expect(() => decodeGih(hugeHeadersOnly)).toThrow(BrushImportError);

    // 4. Imports valid .gih + .kpp as Supported pipe preset with 2D axes
    const kppWithGih = await makeKpp(
      '5.0',
      `<Preset name="Valid GIH" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gih_brush" filename="multi.gih" spacing="0.2"/>]]></param>
      </Preset>`,
    );
    const res = await importKritaFiles([
      { name: 'valid-gih.kpp', bytes: kppWithGih },
      { name: 'multi.gih', bytes: gihBytes },
    ]);
    expect(res.errors).toHaveLength(0);
    expect(res.items[0].status).toBe('supported');
    expect(res.items[0].preset?.tip.kind).toBe('pipe');
    if (res.items[0].preset?.tip.kind === 'pipe') {
      expect(res.items[0].preset.tip.frameCount).toBe(6);
      expect(res.items[0].preset.tip.select).toBe('pressure');
      expect(res.items[0].preset.tip.axes).toEqual([
        { rank: 2, select: 'pressure' },
        { rank: 3, select: 'incremental' },
      ]);
      expect(res.assets[res.items[0].preset.tip.assetHash]?.width).toBe(24);
    }

    // 5. Wide .gih strip (>2048px wide, e.g. 8 x 300x2 = 2400x2 within 16MiB) and EOF-short ncells match Krita
    const wideFrames = Array.from({ length: 8 }, (_, i) => ({
      name: `w${i}`,
      width: 300,
      height: 2,
      bpp: 1 as const,
      spacing: 15,
      pixels: new Uint8Array(300 * 2).fill(100 + i * 15),
    }));
    const wideGih = encodeGih({
      name: 'WidePipe',
      ncells: 8,
      axes: [{ rank: 8, select: 'random' }],
      frames: wideFrames,
    });
    const wideDec = decodeGih(wideGih);
    expect(wideDec.width).toBe(2400);
    expect(wideDec.height).toBe(2);

    const kppWide = await makeKpp(
      '5.0',
      `<Preset name="Wide Pipe" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="wide.gih" spacing="0.2"/>]]></param>
      </Preset>`,
    );
    const wideRes = await importKritaFiles([
      { name: 'wide.kpp', bytes: kppWide },
      { name: 'wide.gih', bytes: wideGih },
    ]);
    expect(wideRes.errors).toHaveLength(0);
    expect(wideRes.items[0]?.status).toBe('supported');
    expect(wideRes.assets[wideRes.items[0]!.preset!.tip.kind === 'pipe' ? wideRes.items[0]!.preset!.tip.assetHash : '']?.width).toBe(2400);

    // Declared ncells:4 with only 1 serialized GBR frame cleanly stops at EOF -> frameCount=1
    const shortGihHdr = new TextEncoder().encode('Fairy\n4 ncells:4 dim:1 rank0:4 sel0:random\n');
    const oneFrame = encodeGbrV2({ name: 'f0', width: 4, height: 4, bpp: 1, spacing: 20, pixels: new Uint8Array(16).fill(200) });
    const shortGih = new Uint8Array(shortGihHdr.length + oneFrame.length);
    shortGih.set(shortGihHdr, 0);
    shortGih.set(oneFrame, shortGihHdr.length);
    expect(decodeGih(shortGih).frameCount).toBe(1);

    // 6. Krita .bundle containing brushes/vector.svg ignores non-raster SVG while still rejecting hostile .js
    const svgBundle = await writeZip([
      {
        path: 'META-INF/manifest.xml',
        bytes: enc(`<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
          <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/wide.kpp"/>
          <manifest:file-entry manifest:media-type="brushes" manifest:full-path="brushes/wide.gih"/>
          <manifest:file-entry manifest:media-type="brushes" manifest:full-path="brushes/vector.svg"/>
        </manifest:manifest>`),
      },
      { path: 'paintoppresets/wide.kpp', bytes: kppWide },
      { path: 'brushes/wide.gih', bytes: wideGih },
      { path: 'brushes/vector.svg', bytes: enc('<svg xmlns="http://www.w3.org/2000/svg"/>') },
    ]);
    const svgRes = await importKritaFiles([{ name: 'with-svg.bundle', bytes: svgBundle }]);
    expect(svgRes.errors).toHaveLength(0);
    expect(svgRes.items[0]?.status).toBe('supported');

    const hostileBundle = await writeZip([
      {
        path: 'META-INF/manifest.xml',
        bytes: enc('<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>'),
      },
      { path: 'seexpr_scripts/evil.js', bytes: enc('alert(1)') },
    ]);
    const hostileRes = await importKritaFiles([{ name: 'hostile.bundle', bytes: hostileBundle }]);
    expect(hostileRes.errors[0]?.code).toBe('ZIP_EXECUTABLE_CONTENT');

    // 7. Portrait .gih frames (8x32) normalize portrait->landscape (32x8) with angleOffsetDeg=90 (F15)
    const portraitFrames = [0, 1].map((i) => ({
      name: `p${i}`,
      width: 8,
      height: 32,
      bpp: 1 as const,
      spacing: 20,
      pixels: new Uint8Array(8 * 32).fill(255),
    }));
    const portraitGih = encodeGih({
      name: 'PortraitPipe',
      ncells: 2,
      axes: [{ rank: 2, select: 'incremental' }],
      frames: portraitFrames,
    });
    const portraitDec = decodeGih(portraitGih);
    expect(portraitDec.frameWidth).toBe(32);
    expect(portraitDec.frameHeight).toBe(8);
    expect(portraitDec.width).toBe(64);
    expect(portraitDec.height).toBe(8);
    expect(portraitDec.angleOffsetDeg).toBe(90);

    const kppPortrait = await makeKpp(
      '5.0',
      `<Preset name="Portrait Pipe" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="portrait.gih" spacing="0.2" angle="0" scale="1"/>]]></param>
      </Preset>`,
    );
    const portraitRes = await importKritaFiles([
      { name: 'portrait.kpp', bytes: kppPortrait },
      { name: 'portrait.gih', bytes: portraitGih },
    ]);
    expect(portraitRes.errors).toHaveLength(0);
    const portraitPreset = portraitRes.items[0]!.preset!;
    expect(portraitPreset.tip.kind).toBe('pipe');
    if (portraitPreset.tip.kind === 'pipe') {
      expect(portraitPreset.tip.aspect).toBeCloseTo(0.25, 4);
      expect(portraitPreset.tip.angleDeg).toBe(90);
      expect(portraitPreset.size.default).toBe(32);
    }

    const dabs = new Float32Array(DAB_STRIDE);
    dabs[DAB_X] = 20;
    dabs[DAB_Y] = 20;
    dabs[DAB_SIZE] = portraitPreset.size.default;
    dabs[DAB_OPACITY] = 1;
    dabs[DAB_FLOW] = 1;
    dabs[DAB_HARDNESS] = 1;
    dabs[DAB_ANGLE] = (portraitPreset.tip.kind === 'pipe' ? portraitPreset.tip.angleDeg : 0) * Math.PI / 180;
    const out = new Uint8ClampedArray(40 * 40 * 4);
    renderDabsToRgba(out, 40, 40, dabs, 0, 1, portraitPreset, '#000000', {
      width: portraitDec.width,
      height: portraitDec.height,
      rgba: portraitDec.rgba,
    });
    // Vertical 8x32 footprint centered at (20, 20): opaque near (20, 8) and (20, 32), transparent at (10, 20) & (30, 20)
    expect(out[(8 * 40 + 20) * 4 + 3]).toBeGreaterThan(200);
    expect(out[(32 * 40 + 20) * 4 + 3]).toBeGreaterThan(200);
    expect(out[(20 * 40 + 10) * 4 + 3]).toBe(0);
    expect(out[(20 * 40 + 30) * 4 + 3]).toBe(0);

    // 8. Multi-frame portrait GIH (64 frames of 32x300 = 2048x300 unrotated, 19200x32 rotated) stays in-bounds (F17)
    const manyPortraitFrames = Array.from({ length: 64 }, (_, i) => ({
      name: `mp${i}`,
      width: 32,
      height: 300,
      bpp: 1 as const,
      spacing: 25,
      pixels: new Uint8Array(32 * 300).fill(220),
    }));
    const manyPortraitGih = encodeGih({
      name: 'ManyPortrait',
      ncells: 64,
      axes: [{ rank: 64, select: 'incremental' }],
      frames: manyPortraitFrames,
    });
    const manyDec = decodeGih(manyPortraitGih);
    expect(manyDec.frameCount).toBe(64);
    expect(manyDec.frameWidth).toBe(300);
    expect(manyDec.frameHeight).toBe(32);
    expect(manyDec.angleOffsetDeg).toBe(90);
    expect(manyDec.width).toBeLessThanOrEqual(16384);
    expect(manyDec.height).toBeLessThanOrEqual(32);

    const kppManyPortrait = await makeKpp(
      '5.0',
      `<Preset name="Many Portrait Pipe" paintopid="paintbrush" version="5.0">
        <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="many-portrait.gih" spacing="0.25" angle="0" scale="1"/>]]></param>
      </Preset>`,
    );
    const manyRes = await importKritaFiles([
      { name: 'many-portrait.kpp', bytes: kppManyPortrait },
      { name: 'many-portrait.gih', bytes: manyPortraitGih },
    ]);
    expect(manyRes.errors).toHaveLength(0);
    expect(manyRes.items[0]?.status).toBe('supported');
    const manyPreset = manyRes.items[0]!.preset!;
    expect(manyPreset.size.default).toBe(300);
    if (manyPreset.tip.kind === 'pipe') {
      expect(manyPreset.tip.aspect).toBeCloseTo(32 / 300, 3);
      expect(manyPreset.tip.angleDeg).toBe(90);
    }
  });
});
