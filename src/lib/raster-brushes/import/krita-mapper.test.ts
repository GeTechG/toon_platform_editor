import { describe, expect, it } from 'bun:test';
import { validateRasterBrushPresetBodyV1 } from '../schema';
import { encodeGbrV2 } from './gbr';
import { importKritaFiles } from './krita';
import { encodePngRgba } from './png';
import { writeZip } from './zip';

const enc = (s: string) => new TextEncoder().encode(s);

async function makeKpp(xml: string, version = '5.0'): Promise<Uint8Array> {
  return encodePngRgba(2, 2, new Uint8ClampedArray(16).fill(200), {
    textChunks: [
      { kind: 'tEXt', keyword: 'version', text: version },
      { kind: 'iTXt', keyword: 'preset', text: xml },
    ],
  });
}

describe('Krita paintbrush mapper & 5-status classifier (Seam 4, Task 2.2)', () => {
  it('classifies CompositeOp="normal" + EraserMode=true as erase (J1-O6)', async () => {
    const kpp = await makeKpp(`<Preset name="Soft Eraser" paintopid="paintbrush" version="5.0">
      <param name="CompositeOp">normal</param>
      <param name="EraserMode">true</param>
      <param name="PaintOpAction">1</param>
      <param name="OpacityValue">0.85</param>
      <param name="FlowValue">0.6</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.12"><MaskGenerator id="default" type="circle" diameter="28" ratio="1" hfade="0.4" vfade="0.4"/></Brush>]]></param>
    </Preset>`);

    const res = await importKritaFiles([{ name: 'eraser.kpp', bytes: kpp }]);
    expect(res.errors).toHaveLength(0);
    expect(res.items).toHaveLength(1);
    const item = res.items[0];
    expect(item.status).toBe('supported');
    expect(item.preset?.paint.op).toBe('erase');
    expect(item.preset?.paint.mode).toBe('build-up');
    expect(item.preset?.paint.opacity).toBeCloseTo(0.85, 4);
    // Krita 5.2.2 Build-up mode ignores FlowValue and paints each dab directly at OpacityValue (flow=1)
    expect(item.preset?.paint.flow).toBe(1);
    expect(validateRasterBrushPresetBodyV1(item.preset).ok).toBe(true);
  });

  it('maps MaskGenerator type="rect" to square, enforces symmetric fade for Supported, and downgrades asymmetric fade or soft id to Approximated (J1-O6)', async () => {
    const symSquare = await makeKpp(`<Preset name="Chisel Square" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1" angle="45"><MaskGenerator id="default" type="rect" radius="10" ratio="0.5" hfade="0.9" vfade="0.9"/></Brush>]]></param>
    </Preset>`);
    const sqRes = await importKritaFiles([{ name: 'square.kpp', bytes: symSquare }]);
    expect(sqRes.items[0].status).toBe('supported');
    expect(sqRes.items[0].preset?.tip.kind).toBe('procedural');
    if (sqRes.items[0].preset?.tip.kind === 'procedural') {
      expect(sqRes.items[0].preset.tip.shape).toBe('square');
      expect(sqRes.items[0].preset.tip.aspect).toBeCloseTo(0.5, 4);
      expect(sqRes.items[0].preset.tip.hardness).toBeCloseTo(0.9, 4);
      expect(sqRes.items[0].preset.tip.angleDeg).toBe(45);
    }

    const asymFade = await makeKpp(`<Preset name="Asym Soft" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="10" ratio="1" hfade="0.9" vfade="0.2"/></Brush>]]></param>
    </Preset>`);
    const asymRes = await importKritaFiles([{ name: 'asym.kpp', bytes: asymFade }]);
    expect(asymRes.items[0].status).toBe('approximated');
    expect(asymRes.items[0].requiresOptIn).toBe(true);
    expect(asymRes.items[0].defaultSelected).toBe(false);
    expect(asymRes.items[0].omittedFeatures.some((f) => f.includes('AsymmetricFade'))).toBe(true);
    expect(validateRasterBrushPresetBodyV1(asymRes.items[0].preset).ok).toBe(true);

    const softCurveMask = await makeKpp(`<Preset name="Soft Curve Mask" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="soft" type="circle" radius="10" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const softRes = await importKritaFiles([{ name: 'soft.kpp', bytes: softCurveMask }]);
    expect(softRes.items[0].status).toBe('approximated');
    expect(softRes.items[0].omittedFeatures.some((f) => f.includes('MaskId:soft'))).toBe(true);
  });

  it('classifies dynamic Opacity in Wash mode as opt-in Approximated without emitting forbidden dynamics.opacity', async () => {
    const washDynOpacity = await makeKpp(`<Preset name="Wash Dynamic Opacity" paintopid="paintbrush" version="5.0">
      <param name="PaintOpAction">2</param>
      <param name="OpacityValue">0.7</param>
      <param name="FlowValue">0.5</param>
      <param name="PressureOpacity">true</param>
      <param name="PressureFlow">true</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="24" ratio="1" hfade="0.6" vfade="0.6"/></Brush>]]></param>
    </Preset>`);

    const res = await importKritaFiles([{ name: 'wash-dyn.kpp', bytes: washDynOpacity }]);
    const item = res.items[0];
    expect(item.status).toBe('approximated');
    expect(item.requiresOptIn).toBe(true);
    expect(item.defaultSelected).toBe(false);
    expect(item.omittedFeatures).toContain('Wash dynamic opacity');
    expect(item.preset?.paint.mode).toBe('wash');
    expect(item.preset?.dynamics?.opacity).toBeUndefined();
    expect(item.preset?.dynamics?.flow?.bindings[0].sensor).toBe('pressure');
    expect(validateRasterBrushPresetBodyV1(item.preset).ok).toBe(true);
  });

  it('never silently substitutes 1.0 for unsupported active sensors (Fade, Time, Perspective)', async () => {
    const fadeSensorKpp = await makeKpp(`<Preset name="Fade Pencil" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeSensor"><![CDATA[<params id="fade"><param name="curve">0,0;1,1;</param></params>]]></param>
      <param name="PressureFlow">true</param>
      <param name="FlowSensor"><![CDATA[<params id="sensorslist"><params id="time"/><params id="perspective"/></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="8" ratio="1" hfade="0.9" vfade="0.9"/></Brush>]]></param>
    </Preset>`);

    const res = await importKritaFiles([{ name: 'fade.kpp', bytes: fadeSensorKpp }]);
    const item = res.items[0];
    expect(item.status).toBe('approximated');
    expect(item.requiresOptIn).toBe(true);
    expect(item.omittedFeatures).toContain('Size:fade');
    expect(item.omittedFeatures).toContain('Flow:time');
    expect(item.omittedFeatures).toContain('Flow:perspective');
    // Crucially: no bogus pressure or constant 1.0 channel was fabricated!
    expect(item.preset?.dynamics?.size).toBeUndefined();
    expect(item.preset?.dynamics?.flow).toBeUndefined();
    expect(validateRasterBrushPresetBodyV1(item.preset).ok).toBe(true);
  });

  it('honors PressureSize=false with stale sensor XML, flags unrecognized sensor XML as omission, and propagates XML security errors (F9)', async () => {
    // 1. Disabled option with stale SizeSensor must NOT activate size dynamics
    const disabledKpp = await makeKpp(`<Preset name="Disabled Sensor" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">false</param>
      <param name="SizeSensor"><![CDATA[<params id="pressure"><param name="curve">0,0;1,1;</param></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="8" ratio="1" hfade="0.9" vfade="0.9"/></Brush>]]></param>
    </Preset>`);
    const disRes = await importKritaFiles([{ name: 'disabled.kpp', bytes: disabledKpp }]);
    expect(disRes.items[0].status).toBe('supported');
    expect(disRes.items[0].preset?.dynamics?.size).toBeUndefined();

    // 2. Enabled option with unrecognized sensor XML structure -> Approximated omission, NEVER silently pressure
    const unknownXmlKpp = await makeKpp(`<Preset name="Unknown Sensor" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeSensor"><![CDATA[<customSensor mode="weird"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="8" ratio="1" hfade="0.9" vfade="0.9"/></Brush>]]></param>
    </Preset>`);
    const unkRes = await importKritaFiles([{ name: 'unk.kpp', bytes: unknownXmlKpp }]);
    expect(unkRes.items[0].status).toBe('approximated');
    expect(unkRes.items[0].preset?.dynamics?.size).toBeUndefined();
    expect(unkRes.items[0].omittedFeatures).toContain('Size:unrecognized-sensor');

    // 2b. Enabled option with explicit EMPTY SizeSensor="" -> Approximated omission, NEVER silently pressure (F9)
    const emptySensorKpp = await makeKpp(`<Preset name="Empty Sensor" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeSensor"></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="8" ratio="1" hfade="0.9" vfade="0.9"/></Brush>]]></param>
    </Preset>`);
    const emptyRes = await importKritaFiles([{ name: 'empty-sensor.kpp', bytes: emptySensorKpp }]);
    expect(emptyRes.items[0].status).toBe('approximated');
    expect(emptyRes.items[0].preset?.dynamics?.size).toBeUndefined();
    expect(emptyRes.items[0].omittedFeatures).toContain('Size:unrecognized-sensor');

    // 3. XXE inside SizeSensor must fail the file with XML_FORBIDDEN_DECLARATION, never downgrade to installable Approximated
    const xxeSensorKpp = await makeKpp(`<Preset name="XXE Sensor" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeSensor"><![CDATA[<!DOCTYPE x [<!ENTITY e "boom">]><params id="pressure"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="8" ratio="1" hfade="0.9" vfade="0.9"/></Brush>]]></param>
    </Preset>`);
    const xxeRes = await importKritaFiles([{ name: 'xxe-sensor.kpp', bytes: xxeSensorKpp }]);
    expect(xxeRes.items).toHaveLength(0);
    expect(xxeRes.errors[0]?.code).toBe('XML_FORBIDDEN_DECLARATION');
  });

  it('classifies a mixed .bundle with paintbrush, colorsmudge+tip, and sketchbrush accurately across the 5-status scale', async () => {
    const tipGbr = encodeGbrV2({
      name: 'Bristle',
      width: 4,
      height: 4,
      bpp: 1,
      spacing: 20,
      pixels: new Uint8Array(16).fill(210),
    });

    const paintKpp = await makeKpp(`<Preset name="Clean Ink" paintopid="paintbrush" version="5.0">
      <param name="PaintOpAction">2</param>
      <param name="PressureSize">true</param>
      <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="bristle.gbr" spacing="0.12"/>]]></param>
    </Preset>`);

    const smudgeKpp = await makeKpp(`<Preset name="Oil Smudge" paintopid="colorsmudge" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="bristle.gbr" spacing="0.15"/>]]></param>
    </Preset>`);

    const sketchKpp = await makeKpp(`<Preset name="Web Sketch" paintopid="sketchbrush" version="5.0">
      <param name="lineWidth">2</param>
    </Preset>`);

    const manifest = `<?xml version="1.0"?>
      <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <manifest:file-entry manifest:media-type="brushes" manifest:full-path="brushes/bristle.gbr"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/ink.kpp"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/smudge.kpp"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/sketch.kpp"/>
      </manifest:manifest>`;

    const bundle = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(manifest), compress: true },
      { path: 'brushes/bristle.gbr', bytes: tipGbr, compress: false },
      { path: 'paintoppresets/ink.kpp', bytes: paintKpp, compress: false },
      { path: 'paintoppresets/smudge.kpp', bytes: smudgeKpp, compress: false },
      { path: 'paintoppresets/sketch.kpp', bytes: sketchKpp, compress: false },
    ]);

    const res = await importKritaFiles([{ name: 'mixed.bundle', bytes: bundle }]);
    expect(res.errors).toHaveLength(0);
    expect(res.items).toHaveLength(3);

    const byName = new Map(res.items.map((x) => [x.name, x]));
    expect(byName.get('Clean Ink')?.status).toBe('supported');
    expect(byName.get('Oil Smudge')?.status).toBe('tip-recovered-only');
    expect(byName.get('Oil Smudge')?.preset?.tip.kind).toBe('bitmap');
    expect(byName.get('Oil Smudge')?.requiresOptIn).toBe(true);
    expect(byName.get('Web Sketch')?.status).toBe('unsupported-engine');
    expect(byName.get('Web Sketch')?.preset).toBeUndefined();
  });
});
