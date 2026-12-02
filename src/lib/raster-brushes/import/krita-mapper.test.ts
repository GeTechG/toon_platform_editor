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

  it('parses <ChildSensor> inside sensorslist, honors UseSameCurve, and flags unsupported curveMode (F1, F2)', async () => {
    // 1. UseSameCurve=true overrides child curves with commonCurve
    const sameCurveKpp = await makeKpp(`<Preset name="UseSameCurve True" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeUseCurve">true</param>
      <param name="SizeUseSameCurve">true</param>
      <param name="SizeValue">0.9</param>
      <param name="SizecurveMode">0</param>
      <param name="SizecommonCurve"><![CDATA[0,0.7;1,1;]]></param>
      <param name="SizeSensor"><![CDATA[<!DOCTYPE params> <params id="sensorslist"><ChildSensor id="speed"/><ChildSensor id="pressure"><curve>0,0.1;1,1;</curve></ChildSensor></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);

    const sameRes = await importKritaFiles([{ name: 'same-curve.kpp', bytes: sameCurveKpp }]);
    expect(sameRes.errors).toHaveLength(0);
    expect(sameRes.items[0].status).toBe('supported');
    expect(sameRes.items[0].preset?.dynamics?.size?.combine).toBe('multiply');
    expect(sameRes.items[0].preset?.dynamics?.size?.strength).toBeCloseTo(0.9, 4);
    expect(sameRes.items[0].preset?.dynamics?.size?.bindings).toEqual([
      { sensor: 'velocity', curve: [[0, 0.7], [1, 1]] },
      { sensor: 'pressure', curve: [[0, 0.7], [1, 1]] },
    ]);

    // 2. UseSameCurve=false uses child curves and gives a child without <curve> default [0,0;1,1] (NOT commonCurve)
    const diffCurveKpp = await makeKpp(`<Preset name="UseSameCurve False" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeUseCurve">true</param>
      <param name="SizeUseSameCurve">false</param>
      <param name="SizeValue">0.9</param>
      <param name="SizecurveMode">0</param>
      <param name="SizecommonCurve"><![CDATA[0,0.7;1,1;]]></param>
      <param name="SizeSensor"><![CDATA[<!DOCTYPE params> <params id="sensorslist"><ChildSensor id="speed"/><ChildSensor id="pressure"><curve>0,0.1;1,1;</curve></ChildSensor></params>]]></param>
      <param name="PressureFlow">true</param>
      <param name="FlowUseCurve">true</param>
      <param name="FlowUseSameCurve">false</param>
      <param name="FlowValue">1</param>
      <param name="FlowcurveMode">2</param>
      <param name="FlowSensor"><![CDATA[<!DOCTYPE params> <params id="sensorslist"><ChildSensor id="pressure"><curve>0,0.2;1,1;</curve></ChildSensor><ChildSensor id="tilt"><curve>0,0.5;1,1;</curve></ChildSensor></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);

    const diffRes = await importKritaFiles([{ name: 'diff-curve.kpp', bytes: diffCurveKpp }]);
    expect(diffRes.items[0].status).toBe('supported');
    expect(diffRes.items[0].preset?.dynamics?.size?.bindings).toEqual([
      { sensor: 'velocity', curve: [[0, 0], [1, 1]] },
      { sensor: 'pressure', curve: [[0, 0.1], [1, 1]] },
    ]);
    expect(diffRes.items[0].preset?.dynamics?.flow?.combine).toBe('max');
    expect(diffRes.items[0].preset?.dynamics?.flow?.bindings.map((b) => b.sensor)).toEqual(['pressure', 'tiltMagnitude']);

    // 3. curveMode 3 -> min; curveMode 1 (Add) and 4 (Difference) -> Approximated omission when multi-sensor
    const minModeKpp = await makeKpp(`<Preset name="MinMode" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizecurveMode">3</param>
      <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="pressure"><curve>0,0.1;1,1;</curve></ChildSensor></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const minRes = await importKritaFiles([{ name: 'min-mode.kpp', bytes: minModeKpp }]);
    expect(minRes.items[0].preset?.dynamics?.size?.combine).toBe('min');

    for (const [mode, label] of [['1', 'add'], ['4', 'difference']] as const) {
      const unsupModeKpp = await makeKpp(`<Preset name="Mode-${label}" paintopid="paintbrush" version="5.0">
        <param name="PressureSize">true</param>
        <param name="SizeUseSameCurve">false</param>
        <param name="SizecurveMode">${mode}</param>
        <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="speed"/><ChildSensor id="pressure"/></params>]]></param>
        <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
      </Preset>`);
      const modeRes = await importKritaFiles([{ name: `mode-${label}.kpp`, bytes: unsupModeKpp }]);
      expect(modeRes.items[0].status).toBe('approximated');
      expect(modeRes.items[0].omittedFeatures).toContain(`Size:curveMode(${label})`);
    }

    // 4. Legacy shared curve without commonCurve: explicit UseSameCurve=true and omitted UseSameCurve both default to shared curve seeded from last sensor with <curve>
    for (const [tag, useSameParam] of [['explicit-true', '<param name="SizeUseSameCurve">true</param>'], ['omitted-flag', '']] as const) {
      const legacySharedKpp = await makeKpp(`<Preset name="LegacyShared-${tag}" paintopid="paintbrush" version="5.0">
        <param name="PressureSize">true</param>
        <param name="SizeUseCurve">true</param>
        ${useSameParam}
        <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="speed"/><ChildSensor id="pressure"><curve>0,0.2;1,1;</curve></ChildSensor></params>]]></param>
        <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
      </Preset>`);
      const legacyRes = await importKritaFiles([{ name: `legacy-${tag}.kpp`, bytes: legacySharedKpp }]);
      expect(legacyRes.items[0].status).toBe('supported');
      expect(legacyRes.items[0].preset?.dynamics?.size?.bindings).toEqual([
        { sensor: 'velocity', curve: [[0, 0.2], [1, 1]] },
        { sensor: 'pressure', curve: [[0, 0.2], [1, 1]] },
      ]);
    }

    // 5. Legacy shared curve seeded from final sensor's effective curve even when final sensor omits <curve> (F1)
    const legacyFinalDefaultKpp = await makeKpp(`<Preset name="LegacyFinalDefault" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeUseCurve">true</param>
      <param name="SizeUseSameCurve">true</param>
      <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="pressure"><curve>0,0.2;1,1;</curve></ChildSensor><ChildSensor id="speed"/></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const finalDefRes = await importKritaFiles([{ name: 'legacy-final-default.kpp', bytes: legacyFinalDefaultKpp }]);
    expect(finalDefRes.items[0].status).toBe('supported');
    expect(finalDefRes.items[0].preset?.dynamics?.size?.bindings).toEqual([
      { sensor: 'pressure', curve: [[0, 0], [1, 1]] },
      { sensor: 'velocity', curve: [[0, 0], [1, 1]] },
    ]);

    // 6. Legacy CurveSize / CustomSize precedence: ignored when sensor XML already carries an embedded <curve>, used only when no embedded <curve> and CustomSize is enabled (F1)
    const legacyIgnoredKpp = await makeKpp(`<Preset name="LegacyIgnored" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeUseCurve">true</param>
      <param name="SizeUseSameCurve">true</param>
      <param name="CustomSize">true</param>
      <param name="CurveSize">0,0.8;1,1;</param>
      <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="pressure"><curve>0,0.2;1,1;</curve></ChildSensor><ChildSensor id="speed"/></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const legIgnRes = await importKritaFiles([{ name: 'legacy-ignored.kpp', bytes: legacyIgnoredKpp }]);
    expect(legIgnRes.items[0].preset?.dynamics?.size?.bindings).toEqual([
      { sensor: 'pressure', curve: [[0, 0], [1, 1]] },
      { sensor: 'velocity', curve: [[0, 0], [1, 1]] },
    ]);

    for (const useSame of ['true', 'false'] as const) {
      const legacyActiveKpp = await makeKpp(`<Preset name="LegacyActive-${useSame}" paintopid="paintbrush" version="5.0">
        <param name="PressureSize">true</param>
        <param name="SizeUseCurve">true</param>
        <param name="SizeUseSameCurve">${useSame}</param>
        <param name="CustomSize">true</param>
        <param name="CurveSize">0,0.8;1,1;</param>
        <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="pressure"/><ChildSensor id="speed"/></params>]]></param>
        <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
      </Preset>`);
      const legActRes = await importKritaFiles([{ name: `legacy-active-${useSame}.kpp`, bytes: legacyActiveKpp }]);
      expect(legActRes.items[0].preset?.dynamics?.size?.bindings).toEqual([
        { sensor: 'pressure', curve: [[0, 0.8], [1, 1]] },
        { sensor: 'velocity', curve: [[0, 0.8], [1, 1]] },
      ]);
    }

    const legacyDisabledKpp = await makeKpp(`<Preset name="LegacyDisabled" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeUseCurve">true</param>
      <param name="SizeUseSameCurve">true</param>
      <param name="CustomSize">false</param>
      <param name="CurveSize">0,0.8;1,1;</param>
      <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="pressure"/><ChildSensor id="speed"/></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const legDisRes = await importKritaFiles([{ name: 'legacy-disabled.kpp', bytes: legacyDisabledKpp }]);
    expect(legDisRes.items[0].preset?.dynamics?.size?.bindings).toEqual([
      { sensor: 'pressure', curve: [[0, 0], [1, 1]] },
      { sensor: 'velocity', curve: [[0, 0], [1, 1]] },
    ]);
  });

  it('honors <Opt>UseCurve="false" for Opacity, Flow, and Size and retains static SizeValue multiplier (F4)', async () => {
    const washDisabledCurves = await makeKpp(`<Preset name="Wash Static Opacity Flow" paintopid="paintbrush" version="5.0">
      <param name="PaintOpAction">2</param>
      <param name="OpacityValue">1</param>
      <param name="OpacityUseCurve">false</param>
      <param name="OpacitySensor"><![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params>]]></param>
      <param name="FlowValue">0.6</param>
      <param name="FlowUseCurve">false</param>
      <param name="FlowSensor"><![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params>]]></param>
      <param name="PressureSize">true</param>
      <param name="SizeUseCurve">false</param>
      <param name="SizeValue">0.5</param>
      <param name="SizeSensor"><![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);

    const staticRes = await importKritaFiles([{ name: 'wash-static.kpp', bytes: washDisabledCurves }]);
    const staticItem = staticRes.items[0];
    expect(staticItem.status).toBe('supported');
    expect(staticItem.omittedFeatures).not.toContain('Wash dynamic opacity');
    expect(staticItem.preset?.dynamics?.opacity).toBeUndefined();
    expect(staticItem.preset?.dynamics?.flow).toBeUndefined();
    expect(staticItem.preset?.dynamics?.size).toBeUndefined();
    expect(staticItem.preset?.size.default).toBeCloseTo(10, 4);
    expect(staticItem.preset?.paint.mode).toBe('wash');
    expect(staticItem.preset?.paint.flow).toBeCloseTo(0.6, 4);

    // Oversized source tip (1200) scaled by static SizeValue=0.5 fits schema ceiling (600, not clamped-then-halved 512) (F6)
    const oversizedScaled = await makeKpp(`<Preset name="Oversized Static Scaled" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizeUseCurve">false</param>
      <param name="SizeValue">0.5</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="1200" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const overRes = await importKritaFiles([{ name: 'oversized-scaled.kpp', bytes: oversizedScaled }]);
    expect(overRes.items[0].status).toBe('supported');
    expect(overRes.items[0].preset?.size.default).toBeCloseTo(600, 4);

    const washEnabledOpacity = await makeKpp(`<Preset name="Wash OpacityUseCurve True" paintopid="paintbrush" version="5.0">
      <param name="PaintOpAction">2</param>
      <param name="OpacityValue">0.9</param>
      <param name="OpacityUseCurve">true</param>
      <param name="OpacitySensor"><![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);

    const enabledRes = await importKritaFiles([{ name: 'wash-enabled.kpp', bytes: washEnabledOpacity }]);
    const enabledItem = enabledRes.items[0];
    expect(enabledItem.status).toBe('approximated');
    expect(enabledItem.omittedFeatures).toContain('Wash dynamic opacity');
    expect(enabledItem.preset?.dynamics?.opacity).toBeUndefined();
  });

  it('maps PressureRotation fuzzy/fuzzydab and drawingangle sensors, honors disabled flags, and propagates XXE', async () => {
    const fuzzyFull = await makeKpp(`<Preset name="Fuzzy Full" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationUseCurve">true</param>
      <param name="RotationValue">1</param>
      <param name="RotationSensor"><![CDATA[<!DOCTYPE params> <params id="fuzzy"> <curve>0,0;1,1;</curve> </params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const fuzzyFullRes = await importKritaFiles([{ name: 'fuzzy-full.kpp', bytes: fuzzyFull }]);
    expect(fuzzyFullRes.items[0].status).toBe('supported');
    expect(fuzzyFullRes.items[0].preset?.stroke.rotationMode).toBe('random');
    expect(fuzzyFullRes.items[0].preset?.stroke.rotationJitterDeg).toBe(0);

    const fuzzyHalf = await makeKpp(`<Preset name="Fuzzy Half" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationUseCurve">true</param>
      <param name="RotationValue">0.5</param>
      <param name="RotationSensor"><![CDATA[<params id="fuzzydab"><curve>0,0;1,1;</curve></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const fuzzyHalfRes = await importKritaFiles([{ name: 'fuzzy-half.kpp', bytes: fuzzyHalf }]);
    expect(fuzzyHalfRes.items[0].preset?.stroke.rotationMode).toBe('fixed');
    expect(fuzzyHalfRes.items[0].preset?.stroke.rotationJitterDeg).toBeCloseTo(90, 4);

    const followKpp = await makeKpp(`<Preset name="Follow Angle" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationSensor"><![CDATA[<params id="drawingangle"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const followRes = await importKritaFiles([{ name: 'follow.kpp', bytes: followKpp }]);
    expect(followRes.items[0].preset?.stroke.rotationMode).toBe('follow');

    const disabledRot = await makeKpp(`<Preset name="Disabled Rotation" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">false</param>
      <param name="RotationSensor"><![CDATA[<params id="fuzzy"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const disRes = await importKritaFiles([{ name: 'dis-rot.kpp', bytes: disabledRot }]);
    expect(disRes.items[0].preset?.stroke.rotationMode).toBe('fixed');
    expect(disRes.items[0].preset?.stroke.rotationJitterDeg).toBe(0);

    const disabledUseCurve = await makeKpp(`<Preset name="Disabled Rotation UseCurve" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationUseCurve">false</param>
      <param name="RotationSensor"><![CDATA[<params id="fuzzy"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const disCurveRes = await importKritaFiles([{ name: 'dis-rot-curve.kpp', bytes: disabledUseCurve }]);
    expect(disCurveRes.items[0].preset?.stroke.rotationMode).toBe('fixed');
    expect(disCurveRes.items[0].preset?.stroke.rotationJitterDeg).toBe(0);

    const xxeRot = await makeKpp(`<Preset name="XXE Rotation" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationSensor"><![CDATA[<!DOCTYPE x [<!ENTITY e "boom">]><params id="fuzzy"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const xxeRes = await importKritaFiles([{ name: 'xxe-rot.kpp', bytes: xxeRot }]);
    expect(xxeRes.items).toHaveLength(0);
    expect(xxeRes.errors[0]?.code).toBe('XML_FORBIDDEN_DECLARATION');

    // Non-identity curve, drawingangle settings, multi-sensor rotation, and unsupported rotation sensors -> Approximated (F3)
    const fuzzyCustomCurve = await makeKpp(`<Preset name="Fuzzy Custom Curve" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationUseCurve">true</param>
      <param name="RotationValue">1</param>
      <param name="RotationSensor"><![CDATA[<params id="fuzzy"><curve>0,0.5;1,0.5;</curve></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const fuzzyCurveRes = await importKritaFiles([{ name: 'fuzzy-curve.kpp', bytes: fuzzyCustomCurve }]);
    expect(fuzzyCurveRes.items[0].status).toBe('approximated');
    expect(fuzzyCurveRes.items[0].omittedFeatures).toContain('Rotation:curve');

    // Legacy shared rotation curve: RotationUseSameCurve=true without RotationcommonCurve must still read sensor <curve> (F3)
    const fuzzyLegacySharedCurve = await makeKpp(`<Preset name="Fuzzy Legacy Shared Curve" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationUseCurve">true</param>
      <param name="RotationUseSameCurve">true</param>
      <param name="RotationValue">1</param>
      <param name="RotationSensor"><![CDATA[<params id="fuzzy"><curve>0,0.5;1,0.5;</curve></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const fuzzyLegacyRes = await importKritaFiles([{ name: 'fuzzy-legacy-curve.kpp', bytes: fuzzyLegacySharedCurve }]);
    expect(fuzzyLegacyRes.items[0].status).toBe('approximated');
    expect(fuzzyLegacyRes.items[0].omittedFeatures).toContain('Rotation:curve');

    const lockedDrawingAngle = await makeKpp(`<Preset name="Locked Drawing Angle" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationSensor"><![CDATA[<params id="drawingangle" lockedAngleMode="1" angleOffset="90"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const lockedRes = await importKritaFiles([{ name: 'locked-angle.kpp', bytes: lockedDrawingAngle }]);
    expect(lockedRes.items[0].status).toBe('approximated');
    expect(lockedRes.items[0].omittedFeatures).toContain('Rotation:drawingangle-settings');

    const unsupRotSensor = await makeKpp(`<Preset name="Ascension Rotation" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationSensor"><![CDATA[<params id="ascension"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const unsupRotRes = await importKritaFiles([{ name: 'ascension.kpp', bytes: unsupRotSensor }]);
    expect(unsupRotRes.items[0].status).toBe('approximated');
    expect(unsupRotRes.items[0].omittedFeatures).toContain('Rotation:ascension');
  });
});
