/**
 * Generates the version-pinned, redistributable (CC0-1.0, clean-room) Krita &
 * Photoshop ABR fixture corpus under `editor/src/lib/raster-brushes/import/fixtures/`.
 *
 * Run with: `bun run editor/scripts/gen-brush-import-fixtures.ts`
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashBrushAssetBytes } from '../src/lib/raster-brushes/store';
import { encodeGbrV2 } from '../src/lib/raster-brushes/import/gbr';
import { md5Hex } from '../src/lib/raster-brushes/import/md5';
import { encodePackBitsRow } from '../src/lib/raster-brushes/import/packbits';
import { encodePngRgba } from '../src/lib/raster-brushes/import/png';
import { writeZip } from '../src/lib/raster-brushes/import/zip';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, '../src/lib/raster-brushes/import/fixtures');
const enc = (s: string) => new TextEncoder().encode(s);

class BinWriter {
  private readonly parts: Uint8Array[] = [];
  private len = 0;
  u8(v: number): this { return this.push(new Uint8Array([v & 0xff])); }
  u16(v: number): this { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, false); return this.push(b); }
  i16(v: number): this { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, v, false); return this.push(b); }
  u32(v: number): this { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, false); return this.push(b); }
  i32(v: number): this { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, false); return this.push(b); }
  f64(v: number): this { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, false); return this.push(b); }
  ascii(s: string): this { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return this.push(b); }
  pascal(s: string): this { return this.u8(s.length).ascii(s); }
  unicodeStr(s: string): this { this.u32(s.length + 1); for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i)); return this.u16(0); }
  keyStr(k: string): this { return k.length === 4 ? this.u32(0).ascii(k) : this.u32(k.length).ascii(k); }
  zeros(n: number): this { return this.push(new Uint8Array(n)); }
  bytes(b: Uint8Array): this { return this.push(b); }
  private push(b: Uint8Array): this { this.parts.push(b); this.len += b.byteLength; return this; }
  toBytes(): Uint8Array {
    const out = new Uint8Array(this.len);
    let off = 0;
    for (const p of this.parts) { out.set(p, off); off += p.byteLength; }
    return out;
  }
}

async function makeKpp(
  version: string | string[],
  xml: string,
  dims: [number, number] = [8, 8],
): Promise<Uint8Array> {
  const [w, h] = dims;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 32;
      rgba[i + 1] = 36;
      rgba[i + 2] = 44;
      rgba[i + 3] = 255;
    }
  }
  const versions = Array.isArray(version) ? version : [version];
  return encodePngRgba(w, h, rgba, {
    textChunks: [
      ...versions.map((v) => ({ kind: 'tEXt' as const, keyword: 'version', text: v })),
      { kind: 'iTXt' as const, keyword: 'preset', text: xml },
    ],
  });
}

function makeSoftCircleGray(size: number): Uint8Array {
  const out = new Uint8Array(size * size);
  const c = (size - 1) / 2;
  const r = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c) / r;
      out[y * size + x] = d >= 1 ? 0 : Math.round((1 - d * d) * 255);
    }
  }
  return out;
}

function buildAbrV1OrV2(version: 1 | 2, useRle: boolean): Uint8Array {
  const w = new BinWriter();
  w.u16(version).u16(2);

  // Computed round brush
  const b1 = new BinWriter();
  b1.u32(0).u16(15);
  if (version === 2) b1.unicodeStr('Fixture Round');
  b1.u16(24).u16(100).i16(0).u16(80);
  const b1Bytes = b1.toBytes();
  w.u16(1).u32(b1Bytes.byteLength).bytes(b1Bytes);

  // Sampled 8x8 grayscale tip
  const gray = makeSoftCircleGray(8);
  const b2 = new BinWriter();
  b2.u32(0).u16(20);
  if (version === 2) b2.unicodeStr('Fixture Stamp');
  b2.u8(1);
  b2.i16(0).i16(0).i16(8).i16(8);
  b2.i32(0).i32(0).i32(8).i32(8);
  b2.u16(8);
  if (!useRle) {
    b2.u8(0).bytes(gray);
  } else {
    b2.u8(1);
    const rows = Array.from({ length: 8 }, (_, y) => encodePackBitsRow(gray.subarray(y * 8, y * 8 + 8)));
    for (const r of rows) b2.u16(r.byteLength);
    for (const r of rows) b2.bytes(r);
  }
  const b2Bytes = b2.toBytes();
  w.u16(2).u32(b2Bytes.byteLength).bytes(b2Bytes);
  return w.toBytes();
}

function buildAbrV6(subVersion: 1 | 2, withDesc: boolean): Uint8Array {
  const id1 = '$aaaaaaaa-1111-2222-3333-444444444444';
  const id2 = '$bbbbbbbb-1111-2222-3333-444444444444';
  const gray = makeSoftCircleGray(8);

  const makeEntry = (uuid: string, rle: boolean): Uint8Array => {
    const inner = new BinWriter();
    inner.pascal(uuid).zeros(subVersion === 1 ? 9 : 263);
    inner.i32(0).i32(0).i32(8).i32(8).u16(8);
    if (!rle) {
      inner.u8(0).bytes(gray);
    } else {
      inner.u8(1);
      const rows = Array.from({ length: 8 }, (_, y) => encodePackBitsRow(gray.subarray(y * 8, y * 8 + 8)));
      for (const r of rows) inner.u16(r.byteLength);
      for (const r of rows) inner.bytes(r);
    }
    const raw = inner.toBytes();
    const out = new BinWriter();
    out.u32(raw.byteLength).bytes(raw);
    const pad = (4 - (raw.byteLength % 4)) % 4;
    if (pad) out.zeros(pad);
    return out.toBytes();
  };

  const samp = new BinWriter().bytes(makeEntry(id1, true)).bytes(makeEntry(id2, false)).toBytes();
  const file = new BinWriter().u16(6).u16(subVersion).ascii('8BIM').ascii('samp').u32(samp.byteLength).bytes(samp);

  if (withDesc) {
    const desc = new BinWriter();
    desc.u32(16).unicodeStr('').keyStr('null').u32(1);
    desc.keyStr('Brsh').ascii('VlLs').u32(3);

    // 1. Simple Ink (Supported)
    desc.ascii('Objc').unicodeStr('').keyStr('brushPreset').u32(2);
    desc.keyStr('Nm  ').ascii('TEXT').unicodeStr('Studio Ink');
    desc.keyStr('Brsh').ascii('Objc').unicodeStr('').keyStr('sampledBrush').u32(4);
    desc.keyStr('sampledData').ascii('TEXT').unicodeStr(id1);
    desc.keyStr('Dmtr').ascii('UntF').ascii('#Pxl').f64(24);
    desc.keyStr('Spcn').ascii('UntF').ascii('#Prc').f64(12);
    desc.keyStr('Rndn').ascii('UntF').ascii('#Prc').f64(100);

    // 2. Textured Dual (Approximated)
    desc.ascii('Objc').unicodeStr('').keyStr('brushPreset').u32(4);
    desc.keyStr('Nm  ').ascii('TEXT').unicodeStr('Dual Grain');
    desc.keyStr('Brsh').ascii('Objc').unicodeStr('').keyStr('sampledBrush').u32(3);
    desc.keyStr('sampledData').ascii('TEXT').unicodeStr(id2);
    desc.keyStr('Dmtr').ascii('UntF').ascii('#Pxl').f64(36);
    desc.keyStr('Spcn').ascii('UntF').ascii('#Prc').f64(18);
    desc.keyStr('useTexture').ascii('bool').u8(1);
    desc.keyStr('useDualBrush').ascii('bool').u8(1);

    // 3. Bristle (Unsupported engine)
    desc.ascii('Objc').unicodeStr('').keyStr('brushPreset').u32(2);
    desc.keyStr('Nm  ').ascii('TEXT').unicodeStr('Round Bristle');
    desc.keyStr('Brsh').ascii('Objc').unicodeStr('').keyStr('bristleBrush').u32(1);
    desc.keyStr('Dmtr').ascii('UntF').ascii('#Pxl').f64(28);

    const descBytes = desc.toBytes();
    file.ascii('8BIM').ascii('desc').u32(descBytes.byteLength).bytes(descBytes);
  }
  return file.toBytes();
}

async function main(): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });

  const chalkGbr = encodeGbrV2({
    name: 'External Chalk',
    width: 16,
    height: 16,
    bpp: 1,
    spacing: 18,
    pixels: makeSoftCircleGray(16),
  });
  const chalkMd5 = md5Hex(chalkGbr);

  const files: Record<string, Uint8Array> = {};

  // 1. KPP v2.2 Supported build-up brush (PaintOpAction=1 = BUILDUP in Krita) with pressure size + flow
  files['krita-v22-soft-round.kpp'] = await makeKpp(
    '2.2',
    `<Preset name="Krita v2.2 Soft Round" paintopid="paintbrush" version="2.2">
      <param name="CompositeOp">normal</param>
      <param name="PaintOpAction">1</param>
      <param name="OpacityValue">0.6</param>
      <param name="FlowValue">0.5</param>
      <param name="PressureSize">true</param>
      <param name="SizeSensor"><![CDATA[<!DOCTYPE params> <params id="pressure"><curve>0,0.25;1,1;</curve></params>]]></param>
      <param name="SizeUseCurve">true</param>
      <param name="PressureFlow">true</param>
      <param name="FlowSensor"><![CDATA[<!DOCTYPE params> <params id="pressure"><curve>0,0.2;1,1;</curve></params>]]></param>
      <param name="FlowUseCurve">true</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.12" useAutoSpacing="0"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5" spikes="2" antialiasEdges="1"/></Brush>]]></param>
    </Preset>`,
    [8, 8],
  );

  // 2. KPP v5.0 Supported wash marker (PaintOpAction=2 = WASH in Krita) with 1x1 preview PNG
  files['krita-v50-wash-marker.kpp'] = await makeKpp(
    '5.0',
    `<Preset name="Krita v5.0 Wash Marker" paintopid="paintbrush" version="5.0">
      <param name="CompositeOp">normal</param>
      <param name="PaintOpAction">2</param>
      <param name="OpacityValue">0.5</param>
      <param name="FlowValue">0.8</param>
      <param name="PressureSize">false</param>
      <param name="PressureFlow">false</param>
      <param name="PressureOpacity">false</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1" useAutoSpacing="0"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.9" vfade="0.9" spikes="2" antialiasEdges="1"/></Brush>]]></param>
    </Preset>`,
    [1, 1],
  );

  // 3. KPP v5.0 CompositeOp="normal" + EraserMode="true" -> Supported erase
  files['krita-v50-eraser-mode.kpp'] = await makeKpp(
    '5.0',
    `<Preset name="Krita v5.0 EraserMode" paintopid="paintbrush" version="5.0">
      <param name="CompositeOp">normal</param>
      <param name="EraserMode">true</param>
      <param name="PaintOpAction">1</param>
      <param name="OpacityValue">1</param>
      <param name="FlowValue">1</param>
      <param name="PressureSize">false</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1" useAutoSpacing="0"><MaskGenerator id="default" type="circle" diameter="16" ratio="1" hfade="0.85" vfade="0.85" spikes="2" antialiasEdges="1"/></Brush>]]></param>
    </Preset>`,
    [4, 4],
  );

  // 4. KPP conflicting PNG version chunks
  files['krita-v50-version-conflict.kpp'] = await makeKpp(
    ['2.2', '5.0'],
    `<Preset name="Conflict" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="6" ratio="1" hfade="0.8" vfade="0.8"/></Brush>]]></param>
    </Preset>`,
    [2, 2],
  );

  // 5. KPP referencing external .gbr v2 + companion .gbr
  files['krita-v50-external-tip.kpp'] = await makeKpp(
    '5.0',
    `<Preset name="Krita External Chalk" paintopid="paintbrush" version="5.0">
      <param name="PaintOpAction">2</param>
      <param name="OpacityValue">0.8</param>
      <param name="FlowValue">0.7</param>
      <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="external-chalk.gbr" md5sum="${chalkMd5}" spacing="0.15" scale="1"/>]]></param>
    </Preset>`,
    [4, 4],
  );
  files['external-chalk.gbr'] = chalkGbr;

  // 6. Mixed Krita .bundle with .gbr v2, unsupported .gih, colorsmudge+tip, and sketchbrush
  const bundleGihKpp = await makeKpp(
    '5.0',
    `<Preset name="Bundle GIH Pipe" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="gih_brush" filename="foliage.gih" spacing="0.2"/>]]></param>
    </Preset>`,
    [2, 2],
  );
  const bundleSmudgeKpp = await makeKpp(
    '5.0',
    `<Preset name="Bundle Smudge" paintopid="colorsmudge" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="external-chalk.gbr" md5sum="${chalkMd5}" spacing="0.15"/>]]></param>
    </Preset>`,
    [2, 2],
  );
  const bundleSketchKpp = await makeKpp(
    '5.0',
    `<Preset name="Bundle Sketch" paintopid="sketchbrush" version="5.0"><param name="lineWidth">1</param></Preset>`,
    [2, 2],
  );
  const bundleManifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
  <manifest:file-entry manifest:media-type="application/x-krita-resourcebundle" manifest:full-path="/"/>
  <manifest:file-entry manifest:media-type="brushes" manifest:full-path="brushes/external-chalk.gbr" manifest:md5sum="${chalkMd5}"/>
  <manifest:file-entry manifest:media-type="brushes" manifest:full-path="brushes/foliage.gih"/>
  <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/chalk.kpp"/>
  <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/foliage.kpp"/>
  <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/smudge.kpp"/>
  <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/sketch.kpp"/>
</manifest:manifest>`;
  files['krita-v50-mixed.bundle'] = await writeZip([
    { path: 'META-INF/manifest.xml', bytes: enc(bundleManifest), compress: true },
    { path: 'brushes/external-chalk.gbr', bytes: chalkGbr, compress: false },
    { path: 'brushes/foliage.gih', bytes: enc('GIMP brush pipe stub'), compress: false },
    { path: 'paintoppresets/chalk.kpp', bytes: files['krita-v50-external-tip.kpp'], compress: false },
    { path: 'paintoppresets/foliage.kpp', bytes: bundleGihKpp, compress: false },
    { path: 'paintoppresets/smudge.kpp', bytes: bundleSmudgeKpp, compress: false },
    { path: 'paintoppresets/sketch.kpp', bytes: bundleSketchKpp, compress: false },
  ]);

  // 7. ABR fixtures: v1, v2, v6.1, v6.2, unsupported v10
  files['ps-v1-basic.abr'] = buildAbrV1OrV2(1, false);
  files['ps-v2-named.abr'] = buildAbrV1OrV2(2, true);
  files['ps-v61-tips.abr'] = buildAbrV6(1, false);
  files['ps-v62-pack.abr'] = buildAbrV6(2, true);
  files['ps-v10-unsupported.abr'] = new Uint8Array([0, 10, 0, 2]);

  const manifestEntries: Record<string, { sha256: string; bytes: number }> = {};
  for (const [name, bytes] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    await writeFile(join(OUT_DIR, name), bytes);
    manifestEntries[name] = {
      sha256: await hashBrushAssetBytes(bytes),
      bytes: bytes.byteLength,
    };
  }

  const corpusManifest = {
    corpusVersion: '1.0.0',
    license: 'CC0-1.0',
    kritaSpecPin: 'Krita 5.2 (KPP v2.2 & v5.0, GBR v2)',
    abrSpecPin: 'Adobe Photoshop ABR v1, v2, v6.1, v6.2',
    files: manifestEntries,
  };
  await writeFile(join(OUT_DIR, 'manifest.json'), JSON.stringify(corpusManifest, null, 2) + '\n');
  console.log(`Generated ${Object.keys(files).length} brush import fixtures in ${OUT_DIR}`);
}

await main();
