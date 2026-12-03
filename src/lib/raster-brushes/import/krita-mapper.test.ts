import { describe, expect, it } from 'bun:test';
import { DAB_SIZE, DAB_STRIDE, StrokeInterpolator } from '../interpolator';
import { renderDabsToRgba } from '../renderer';
import { validateRasterBrushPresetBodyV1 } from '../schema';
import { encodeGbrV2 } from './gbr';
import { importKritaFiles } from './krita';
import { md5Hex } from './md5';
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

  it('maps MaskGenerator type="rect" and Stage 1 features (asymmetric fade, soft/gauss falloff, spikes, density/randomness) as Supported', async () => {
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
      expect(sqRes.items[0].preset.tip.falloff).toBe('default');
    }

    const asymFade = await makeKpp(`<Preset name="Asym Soft" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" radius="10" ratio="1" hfade="0.9" vfade="0.2"/></Brush>]]></param>
    </Preset>`);
    const asymRes = await importKritaFiles([{ name: 'asym.kpp', bytes: asymFade }]);
    expect(asymRes.items[0].status).toBe('supported');
    expect(asymRes.items[0].omittedFeatures).toEqual([]);
    if (asymRes.items[0].preset?.tip.kind === 'procedural') {
      expect(asymRes.items[0].preset.tip.falloff).toBe('default');
      expect(asymRes.items[0].preset.tip.fadeX).toBeCloseTo(0.9, 4);
      expect(asymRes.items[0].preset.tip.fadeY).toBeCloseTo(0.2, 4);
    }
    expect(validateRasterBrushPresetBodyV1(asymRes.items[0].preset).ok).toBe(true);

    const softCurveMask = await makeKpp(`<Preset name="Soft Curve Mask" paintopid="paintbrush" version="5.0">
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1" density="0.7" randomness="0.3"><MaskGenerator id="soft" type="circle" radius="10" ratio="1" hfade="0.5" vfade="0.5" spikes="5" softness_curve="0,1;0.5,0.4;1,0;"/></Brush>]]></param>
    </Preset>`);
    const softRes = await importKritaFiles([{ name: 'soft.kpp', bytes: softCurveMask }]);
    expect(softRes.items[0].status).toBe('supported');
    expect(softRes.items[0].omittedFeatures).toEqual([]);
    if (softRes.items[0].preset?.tip.kind === 'procedural') {
      expect(softRes.items[0].preset.tip.falloff).toBe('soft');
      expect(softRes.items[0].preset.tip.spikes).toBe(5);
      expect(softRes.items[0].preset.tip.density).toBeCloseTo(0.7, 4);
      expect(softRes.items[0].preset.tip.randomness).toBeCloseTo(0.3, 4);
      expect(softRes.items[0].preset.tip.softnessCurve).toEqual([[0, 1], [0.5, 0.4], [1, 0]]);
    }
    expect(validateRasterBrushPresetBodyV1(softRes.items[0].preset).ok).toBe(true);
  });

  it('supports dynamic Opacity in Wash mode via ALPHA_DARKEN without omitted features', async () => {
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
    expect(item.status).toBe('supported');
    expect(item.requiresOptIn).toBe(false);
    expect(item.defaultSelected).toBe(true);
    expect(item.omittedFeatures).toEqual([]);
    expect(item.preset?.paint.mode).toBe('wash');
    expect(item.preset?.dynamics?.opacity?.bindings[0].sensor).toBe('pressure');
    expect(item.preset?.dynamics?.flow?.bindings[0].sensor).toBe('pressure');
    expect(validateRasterBrushPresetBodyV1(item.preset).ok).toBe(true);
  });

  it('maps fade and time sensors natively while still omitting unsupported Perspective without substituting 1.0', async () => {
    const fadeSensorKpp = await makeKpp(`<Preset name="Fade Pencil" paintopid="paintbrush" version="5.0">
      <param name="PaintOpAction">2</param>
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
    expect(item.preset?.dynamics?.size?.bindings[0]?.sensor).toBe('fade');
    expect(item.preset?.dynamics?.flow?.bindings.map((b) => b.sensor)).toEqual(['time']);
    expect(item.omittedFeatures).toEqual(['Flow:perspective']);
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
      <param name="PaintOpAction">2</param>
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

    // 3. curveMode 3 -> min; curveMode 1 (Add) and 4 (Difference) -> Supported in Stage 1
    const minModeKpp = await makeKpp(`<Preset name="MinMode" paintopid="paintbrush" version="5.0">
      <param name="PressureSize">true</param>
      <param name="SizecurveMode">3</param>
      <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="pressure"><curve>0,0.1;1,1;</curve></ChildSensor></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const minRes = await importKritaFiles([{ name: 'min-mode.kpp', bytes: minModeKpp }]);
    expect(minRes.items[0].preset?.dynamics?.size?.combine).toBe('min');

    for (const [mode, label] of [['1', 'add'], ['4', 'difference']] as const) {
      const supModeKpp = await makeKpp(`<Preset name="Mode-${label}" paintopid="paintbrush" version="5.0">
        <param name="PressureSize">true</param>
        <param name="SizeUseSameCurve">false</param>
        <param name="SizecurveMode">${mode}</param>
        <param name="SizeSensor"><![CDATA[<params id="sensorslist"><ChildSensor id="speed"/><ChildSensor id="pressure"/></params>]]></param>
        <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
      </Preset>`);
      const modeRes = await importKritaFiles([{ name: `mode-${label}.kpp`, bytes: supModeKpp }]);
      expect(modeRes.items[0].status).toBe('supported');
      expect(modeRes.items[0].preset?.dynamics?.size?.combine).toBe(label);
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
    expect(enabledItem.status).toBe('supported');
    expect(enabledItem.omittedFeatures).toEqual([]);
    expect(enabledItem.preset?.dynamics?.opacity?.bindings[0]?.sensor).toBe('pressure');
    expect(enabledItem.preset?.dynamics?.opacity?.strength).toBeCloseTo(0.9, 4);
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

    // Custom rotation curve, drawingangle settings, multi-sensor rotation, and extra rotation sensors -> Supported via Stage 1 fields
    const fuzzyCustomCurve = await makeKpp(`<Preset name="Fuzzy Custom Curve" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationUseCurve">true</param>
      <param name="RotationValue">1</param>
      <param name="RotationSensor"><![CDATA[<params id="fuzzy"><curve>0,0.5;1,0.5;</curve></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const fuzzyCurveRes = await importKritaFiles([{ name: 'fuzzy-curve.kpp', bytes: fuzzyCustomCurve }]);
    expect(fuzzyCurveRes.items[0].status).toBe('supported');
    expect(fuzzyCurveRes.items[0].preset?.dynamics?.rotation?.bindings[0]?.sensor).toBe('random');
    expect(fuzzyCurveRes.items[0].preset?.dynamics?.rotation?.bindings[0]?.curve).toEqual([[0, 0.5], [1, 0.5]]);

    const fuzzyLegacySharedCurve = await makeKpp(`<Preset name="Fuzzy Legacy Shared Curve" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationUseCurve">true</param>
      <param name="RotationUseSameCurve">true</param>
      <param name="RotationValue">0.75</param>
      <param name="RotationSensor"><![CDATA[<params id="fuzzy"><curve>0,0.5;1,0.5;</curve></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const fuzzyLegacyRes = await importKritaFiles([{ name: 'fuzzy-legacy-curve.kpp', bytes: fuzzyLegacySharedCurve }]);
    expect(fuzzyLegacyRes.items[0].status).toBe('supported');
    expect(fuzzyLegacyRes.items[0].preset?.dynamics?.rotation?.strength).toBeCloseTo(0.75, 4);
    expect(fuzzyLegacyRes.items[0].preset?.dynamics?.rotation?.bindings[0]?.curve).toEqual([[0, 0.5], [1, 0.5]]);

    const lockedDrawingAngle = await makeKpp(`<Preset name="Locked Drawing Angle" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationSensor"><![CDATA[<params id="drawingangle" lockedAngleMode="1" angleOffset="90" fanCornersEnabled="1" fanCornersStep="45"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const lockedRes = await importKritaFiles([{ name: 'locked-angle.kpp', bytes: lockedDrawingAngle }]);
    expect(lockedRes.items[0].status).toBe('supported');
    expect(lockedRes.items[0].preset?.stroke.rotationMode).toBe('follow');
    expect(lockedRes.items[0].preset?.stroke.drawingAngle).toEqual({
      offsetDeg: 90,
      locked: true,
      fanCorners: true,
      fanCornersStepDeg: 45,
    });

    const ascensionRot = await makeKpp(`<Preset name="Ascension Rotation" paintopid="paintbrush" version="5.0">
      <param name="PressureRotation">true</param>
      <param name="RotationSensor"><![CDATA[<params id="ascension"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="0.35" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const ascRes = await importKritaFiles([{ name: 'ascension.kpp', bytes: ascensionRot }]);
    expect(ascRes.items[0].status).toBe('supported');
    expect(ascRes.items[0].preset?.dynamics?.rotation?.bindings[0]?.sensor).toBe('tiltAngle');
  });

  it('maps Stage 1 AutoSpacing, Sharpness, Mirror, Scatter X/Y, Ratio/Softness/Spacing, cubic corner points, and Krita velocityNorm=30 (Task 4.1)', async () => {
    const kpp = await makeKpp(`<Preset name="Full Stage 1" paintopid="paintbrush" version="5.0">
      <param name="PaintOpAction">2</param>
      <param name="Spacing/Isotropic">true</param>
      <param name="PressureSharpness">true</param>
      <param name="SharpnessUseCurve">true</param>
      <param name="SharpnessValue">0.22</param>
      <param name="Sharpness/softness">35</param>
      <param name="Sharpness/alignoutline">true</param>
      <param name="SharpnessSensor"><![CDATA[<params id="speed"><curve>0,1;0.5,0.5,true;1,0;</curve></params>]]></param>
      <param name="HorizontalMirrorEnabled">true</param>
      <param name="VerticalMirrorEnabled">false</param>
      <param name="PressureMirror">true</param>
      <param name="MirrorSensor"><![CDATA[<params id="pressure"/>]]></param>
      <param name="PressureScatter">true</param>
      <param name="ScatterUseCurve">true</param>
      <param name="ScatterValue">2.5</param>
      <param name="Scattering/AxisX">true</param>
      <param name="Scattering/AxisY">false</param>
      <param name="ScatterSensor"><![CDATA[<params id="fuzzystroke"/>]]></param>
      <param name="PressureRatio">true</param>
      <param name="RatioSensor"><![CDATA[<params id="xtilt"/>]]></param>
      <param name="PressureSoftness">true</param>
      <param name="SoftnessSensor"><![CDATA[<params id="ytilt"/>]]></param>
      <param name="PressureSpacing">true</param>
      <param name="SpacingSensor"><![CDATA[<params id="distance" length="250" isPeriodic="true" isAdditiveMode="true"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1" useAutoSpacing="1" autoSpacingCoeff="0.05"><MaskGenerator id="gauss" type="circle" diameter="24" ratio="0.5" hfade="0.6" vfade="0.6"/></Brush>]]></param>
    </Preset>`);

    const res = await importKritaFiles([{ name: 'stage1.kpp', bytes: kpp }]);
    expect(res.errors).toHaveLength(0);
    const item = res.items[0];
    expect(item.status).toBe('supported');
    expect(item.omittedFeatures).toEqual([]);
    const p = item.preset!;
    expect(validateRasterBrushPresetBodyV1(p).ok).toBe(true);
    expect(p.curveInterpolation).toBe('cubic');
    expect(p.strengthMode).toBe('scale');
    expect(p.velocityNormPxPerMs).toBe(30);
    expect(p.stroke.autoSpacing).toEqual({ enabled: true, coeff: 0.05, isotropic: true });
    expect(p.sharpness).toEqual({ softness: 35, alignOutline: true, threshold: 0.22 });
    expect(p.dynamics?.sharpness?.bindings[0]?.curve).toEqual([[0, 1], [0.5, 0.5, true], [1, 0]]);
    if (p.tip.kind === 'procedural') {
      expect(p.tip.falloff).toBe('gauss');
      expect(p.tip.mirrorX).toBe(true);
      expect(p.tip.mirrorY ?? false).toBe(false);
    }
    expect(p.dynamics?.mirror?.bindings[0]?.sensor).toBe('pressure');
    expect(p.stroke.scatterAxisX).toBe(true);
    expect(p.stroke.scatterAxisY).toBe(false);
    expect(p.stroke.scatterRadius).toBeCloseTo(2.5, 4);
    expect(p.dynamics?.scatter?.bindings[0]?.sensor).toBe('randomStroke');
    expect(p.dynamics?.ratio?.bindings[0]?.sensor).toBe('tiltX');
    expect(p.dynamics?.softness?.bindings[0]?.sensor).toBe('tiltY');
    expect(p.dynamics?.spacing?.bindings[0]).toEqual({
      sensor: 'distance',
      curve: [[0, 0], [1, 1]],
      length: 250,
      periodic: true,
      additiveMode: true,
    });
  });

  it('imports Ink_Pen_Texturized as Supported with crisp thresholded stroke rendering and proper speed taper (Task 4.2)', async () => {
    const inkPenKpp = await makeKpp(`<Preset name="d) Ink Pen Texturized" embedded_resources="0" paintopid="paintbrush">
      <param name="CompositeOp" type="string"><![CDATA[normal]]></param>
      <param name="EraserMode" type="internal">false</param>
      <param name="PaintOpAction" type="internal">2</param>
      <param name="OpacityValue" type="internal">1</param>
      <param name="OpacityUseCurve" type="internal">false</param>
      <param name="FlowValue" type="internal">0.6</param>
      <param name="FlowUseCurve" type="internal">false</param>
      <param name="PressureSize" type="internal">true</param>
      <param name="SizeUseCurve" type="internal">true</param>
      <param name="SizeUseSameCurve" type="internal">false</param>
      <param name="SizeValue" type="internal">0.9</param>
      <param name="SizecurveMode" type="internal">0</param>
      <param name="SizeSensor"><![CDATA[<!DOCTYPE params> <params id="sensorslist"><ChildSensor id="speed"><curve>0,1;0.102174,0.0150754;</curve></ChildSensor><ChildSensor id="pressure"><curve>0,0.331658;0.576744,0.557789;0.739535,1;1,0.236181;</curve></ChildSensor></params>]]></param>
      <param name="PressureRotation" type="internal">true</param>
      <param name="RotationUseCurve" type="internal">true</param>
      <param name="RotationUseSameCurve" type="internal">false</param>
      <param name="RotationValue" type="internal">1</param>
      <param name="RotationSensor"><![CDATA[<!DOCTYPE params> <params id="fuzzy"><curve>0,0;1,1;</curve></params>]]></param>
      <param name="PressureSharpness" type="internal">true</param>
      <param name="SharpnessUseCurve" type="internal">false</param>
      <param name="SharpnessValue" type="internal">0.22</param>
      <param name="Sharpness/softness" type="internal">35</param>
      <param name="Sharpness/alignoutline" type="internal">false</param>
      <param name="Spacing/Isotropic" type="internal">false</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" angle="0" BrushVersion="2" autoSpacingCoeff="0.05" density="1" spacing="0.1" randomness="0" useAutoSpacing="1"><MaskGenerator vfade="0.5" type="circle" diameter="20" ratio="0.35" antialiasEdges="0" hfade="0.5" spikes="2" id="default"/></Brush>]]></param>
    </Preset>`);

    const res = await importKritaFiles([{ name: 'Ink_Pen_Texturized.kpp', bytes: inkPenKpp }]);
    expect(res.errors).toHaveLength(0);
    const item = res.items[0];
    expect(item.status).toBe('supported');
    expect(item.omittedFeatures).toEqual([]);
    expect(item.requiresOptIn).toBe(false);
    const preset = item.preset!;
    expect(validateRasterBrushPresetBodyV1(preset).ok).toBe(true);
    expect(preset.velocityNormPxPerMs).toBe(30);
    expect(preset.curveInterpolation).toBe('cubic');
    expect(preset.strengthMode).toBe('scale');
    expect(preset.sharpness).toEqual({ softness: 35, alignOutline: false, threshold: 0.22 });
    expect(preset.stroke.autoSpacing).toEqual({ enabled: true, coeff: 0.05, isotropic: false });

    // Normal drawing stroke (~1 px/ms, pressure=0.7): size stays healthy (> 8px, no collapse to 2px)
    // and AutoSpacing enforces Krita MIN_DISTANCE_SPACING = 0.5px -> 64px / 0.5 + 1 = 129 dabs
    const normalStroke = new StrokeInterpolator(preset, { seed: 101 });
    normalStroke.pushBatch([
      { x: 20, y: 40, pressure: 0.7, timeStamp: 0, pointerType: 'pen' },
      { x: 36, y: 40, pressure: 0.7, timeStamp: 16, pointerType: 'pen' },
      { x: 52, y: 40, pressure: 0.7, timeStamp: 32, pointerType: 'pen' },
      { x: 68, y: 40, pressure: 0.7, timeStamp: 48, pointerType: 'pen' },
      { x: 84, y: 40, pressure: 0.7, timeStamp: 64, pointerType: 'pen' },
    ]);
    expect(normalStroke.count).toBe(129);
    expect(normalStroke.dabs()[1 * DAB_STRIDE] - normalStroke.dabs()[0]).toBeCloseTo(0.5, 4);
    const lastNormalSize = normalStroke.dabs()[(normalStroke.count - 1) * DAB_STRIDE + DAB_SIZE];
    expect(lastNormalSize).toBeGreaterThan(8);

    // Render normal stroke: crisp high-contrast ink core & sharp thresholded edge
    const rgba = new Uint8ClampedArray(110 * 80 * 4);
    renderDabsToRgba(rgba, 110, 80, normalStroke.dabs(), 0, normalStroke.count, preset, '#111111');
    let fullCorePixels = 0;
    let softEdgePixels = 0;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] === 255) fullCorePixels++;
      else if (rgba[i] > 0 && rgba[i] < 200) softEdgePixels++;
    }
    expect(fullCorePixels).toBeGreaterThan(150);
    expect(fullCorePixels).toBeGreaterThan(softEdgePixels);

    // Mouse stroke defaults inactive pressure to 1.0 -> 20 * 0.9 * 0.236181 ≈ 4.25px, vs pen at 0.739535 -> 18px
    const mouseStroke = new StrokeInterpolator(preset, { seed: 103 });
    mouseStroke.push({ x: 10, y: 10, timeStamp: 0, pointerType: 'mouse' });
    expect(mouseStroke.dabs()[DAB_SIZE]).toBeCloseTo(20 * 0.9 * 0.236181, 3);
    const peakPenStroke = new StrokeInterpolator(preset, { seed: 103 });
    peakPenStroke.push({ x: 10, y: 10, pressure: 0.739535, timeStamp: 0, pointerType: 'pen' });
    expect(peakPenStroke.dabs()[DAB_SIZE]).toBeCloseTo(18, 3);

    // viewScale=4 tapers identically to viewScale=1 at equivalent screen speed
    const zoom1 = new StrokeInterpolator(preset, { seed: 104, viewScale: 1 });
    const zoom4 = new StrokeInterpolator(preset, { seed: 104, viewScale: 4 });
    for (let i = 0; i <= 6; i++) {
      zoom1.push({ x: i * 16, y: 10, timeStamp: i * 10, pointerType: 'mouse' });
      zoom4.push({ x: i * 4, y: 10, timeStamp: i * 10, pointerType: 'mouse' });
    }
    expect(zoom4.dabs()[(zoom4.count - 1) * DAB_STRIDE + DAB_SIZE]).toBeCloseTo(
      zoom1.dabs()[(zoom1.count - 1) * DAB_STRIDE + DAB_SIZE],
      3,
    );

    // Fast flick (> 15 px/ms) tapers below 0.5px (no artificial 0.5px floor)
    const flickStroke = new StrokeInterpolator(preset, { seed: 102 });
    flickStroke.pushBatch([
      { x: 10, y: 10, pressure: 0.7, timeStamp: 0, pointerType: 'pen' },
      { x: 210, y: 10, pressure: 0.7, timeStamp: 10, pointerType: 'pen' },
    ]);
    const lastFlickSize = flickStroke.dabs()[(flickStroke.count - 1) * DAB_STRIDE + DAB_SIZE];
    expect(lastFlickSize).toBeLessThan(0.5);
  });

  it('extracts Texture/Pattern (inline base64 PNG/PAT & .bundle patterns/) and maps TexturingMode + Strength dynamics (Task 6.1)', async () => {
    const texPng = await encodePngRgba(4, 4, new Uint8ClampedArray(4 * 4 * 4).fill(180));
    const texB64 = Buffer.from(texPng).toString('base64');

    // 1. Embedded base64 PNG texture + Height TexturingMode=12 + PressureTexture/Strength/
    const kppInlineTex = await makeKpp(`<Preset name="Textured Chalk" paintopid="paintbrush" version="5.0">
      <param name="Texture/Pattern/Enabled">true</param>
      <param name="Texture/Pattern/Pattern">${texB64}</param>
      <param name="Texture/Pattern/Scale">1.5</param>
      <param name="Texture/Pattern/Brightness">-0.1</param>
      <param name="Texture/Pattern/Contrast">1.2</param>
      <param name="Texture/Pattern/NeutralPoint">0.5</param>
      <param name="Texture/Pattern/Invert">true</param>
      <param name="Texture/Pattern/CutoffPolicy">1</param>
      <param name="Texture/Pattern/CutoffLeft">20</param>
      <param name="Texture/Pattern/CutoffRight">220</param>
      <param name="Texture/Pattern/OffsetX">5</param>
      <param name="Texture/Pattern/OffsetY">7</param>
      <param name="Texture/Pattern/isRandomOffsetX">true</param>
      <param name="Texture/Pattern/isRandomOffsetY">false</param>
      <param name="Texture/Pattern/TexturingMode">12</param>
      <param name="Texture/Pattern/UseSoftTexturing">true</param>
      <param name="PressureTexture/Strength/">true</param>
      <param name="Texture/Strength/Value">0.85</param>
      <param name="Texture/Strength/UseCurve">true</param>
      <param name="Texture/Strength/Sensor"><![CDATA[<params id="pressure"><curve>0,0.2;1,1;</curve></params>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);

    const inlineRes = await importKritaFiles([{ name: 'tex-inline.kpp', bytes: kppInlineTex }]);
    expect(inlineRes.errors).toHaveLength(0);
    const it1 = inlineRes.items[0];
    expect(it1.status).toBe('supported');
    expect(it1.omittedFeatures).toEqual([]);
    expect(it1.preset?.texture).toMatchObject({
      mode: 'height',
      scale: 1.5,
      brightness: -0.1,
      contrast: 1.2,
      neutralPoint: 0.5,
      invert: true,
      cutoffPolicy: 1,
      cutoffLeft: 20,
      cutoffRight: 220,
      offsetX: 5,
      offsetY: 7,
      randomOffsetX: true,
      randomOffsetY: false,
      softTexturing: true,
    });
    expect(inlineRes.assets[it1.preset!.texture!.assetHash]?.width).toBe(4);
    expect(it1.preset?.dynamics?.textureStrength?.strength).toBeCloseTo(0.85, 4);
    expect(validateRasterBrushPresetBodyV1(it1.preset!).ok).toBe(true);

    // 2. .bundle with patterns/grain.png + TexturingMode=3 (gradient) -> Approximated with Texture:gradient
    const gradKpp = await makeKpp(`<Preset name="Gradient Tex" paintopid="paintbrush" version="5.0">
      <param name="Texture/Pattern/Enabled">true</param>
      <param name="Texture/Pattern/PatternFileName">grain.png</param>
      <param name="Texture/Pattern/TexturingMode">3</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const manifest = `<?xml version="1.0"?>
      <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <manifest:file-entry manifest:media-type="patterns" manifest:full-path="patterns/grain.png"/>
        <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="paintoppresets/grad.kpp"/>
      </manifest:manifest>`;
    const texBundle = await writeZip([
      { path: 'META-INF/manifest.xml', bytes: enc(manifest), compress: true },
      { path: 'patterns/grain.png', bytes: texPng, compress: false },
      { path: 'paintoppresets/grad.kpp', bytes: gradKpp, compress: false },
    ]);
    const bundleRes = await importKritaFiles([{ name: 'tex.bundle', bytes: texBundle }]);
    expect(bundleRes.items[0].status).toBe('approximated');
    expect(bundleRes.items[0].omittedFeatures).toContain('Texture:gradient');

    // 3. Missing external pattern -> Missing resources
    const missingPatKpp = await makeKpp(`<Preset name="Missing Pattern" paintopid="paintbrush" version="5.0">
      <param name="Texture/Pattern/Enabled">true</param>
      <param name="Texture/Pattern/PatternFileName">nonexistent.pat</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const missRes = await importKritaFiles([{ name: 'miss-pat.kpp', bytes: missingPatKpp }]);
    expect(missRes.items[0].status).toBe('missing-resources');
    expect(missRes.items[0].missingResources).toContain('nonexistent.pat');
  });

  it('imports Krita MaskingBrush/Preset/* sub-brush with tip resolution and downgrades nested masking (Task 6.2)', async () => {
    const maskGbr = encodeGbrV2({
      name: 'MaskTooth',
      width: 4,
      height: 4,
      bpp: 1,
      spacing: 25,
      pixels: new Uint8Array(16).fill(200),
    });
    const maskGbrMd5 = md5Hex(maskGbr);
    const kppMasking = await makeKpp(`<Preset name="Dual Ink" paintopid="paintbrush" version="5.0">
      <param name="MaskingBrush/Enabled">true</param>
      <param name="MaskingBrush/MaskingCompositeOp">multiply</param>
      <param name="MaskingBrush/UseMasterSize">true</param>
      <param name="MaskingBrush/MasterSizeCoeff">1.4</param>
      <param name="MaskingBrush/Preset/OpacityValue">0.8</param>
      <param name="MaskingBrush/Preset/PressureSize">true</param>
      <param name="MaskingBrush/Preset/SizeSensor"><![CDATA[<params id="pressure"/>]]></param>
      <param name="MaskingBrush/Preset/brush_definition"><![CDATA[<Brush type="gbr_brush" filename="tooth.gbr" md5sum="${maskGbrMd5}" spacing="0.2"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="24" ratio="1" hfade="0.8" vfade="0.8"/></Brush>]]></param>
    </Preset>`);

    const res = await importKritaFiles([
      { name: 'dual.kpp', bytes: kppMasking },
      { name: 'tooth.gbr', bytes: maskGbr },
    ]);
    expect(res.errors).toHaveLength(0);
    const item = res.items[0];
    expect(item.status).toBe('supported');
    expect(item.omittedFeatures).toEqual([]);
    expect(item.preset?.maskingBrush?.compositeOp).toBe('multiply');
    expect(item.preset?.maskingBrush?.useMasterSize).toBe(true);
    expect(item.preset?.maskingBrush?.masterSizeCoeff).toBeCloseTo(1.4, 4);
    expect(item.preset?.maskingBrush?.preset.tip.kind).toBe('bitmap');
    expect(validateRasterBrushPresetBodyV1(item.preset!).ok).toBe(true);

    // Nested MaskingBrush inside MaskingBrush/Preset MUST be omitted (depth <= 1) -> Approximated
    const nestedKpp = await makeKpp(`<Preset name="Nested Mask" paintopid="paintbrush" version="5.0">
      <param name="MaskingBrush/Enabled">true</param>
      <param name="MaskingBrush/Preset/MaskingBrush/Enabled">true</param>
      <param name="MaskingBrush/Preset/brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.2"><MaskGenerator id="default" type="circle" diameter="10" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const nestedRes = await importKritaFiles([{ name: 'nested.kpp', bytes: nestedKpp }]);
    expect(nestedRes.items[0].status).toBe('approximated');
    expect(nestedRes.items[0].omittedFeatures).toContain('MaskedBrush:nested');
    expect(validateRasterBrushPresetBodyV1(nestedRes.items[0].preset!).ok).toBe(true);
  });

  it('imports Airbrush, HSV/Darken, Predefined Adjustments/LightnessMap, and CompositeOp cleanly (Task 6.3)', async () => {
    const kpp63 = await makeKpp(`<Preset name="Krita Full 6.3" paintopid="paintbrush" version="5.0">
      <param name="CompositeOp">multiply</param>
      <param name="PaintOpAction">2</param>
      <param name="OpacityValue">0.9</param>
      <param name="FlowValue">0.8</param>
      <param name="Airbrush">true</param>
      <param name="AirbrushRate">12</param>
      <param name="AirbrushIgnoreSpacing">true</param>
      <param name="PressureRate">true</param>
      <param name="RateSensor"><![CDATA[<params id="pressure"/>]]></param>
      <param name="Pressureh">true</param>
      <param name="hUseCurve">true</param>
      <param name="hSensor"><![CDATA[<params id="pressure"/>]]></param>
      <param name="Pressures">true</param>
      <param name="sUseCurve">true</param>
      <param name="sSensor"><![CDATA[<params id="pressure"/>]]></param>
      <param name="Pressurev">true</param>
      <param name="vUseCurve">true</param>
      <param name="vSensor"><![CDATA[<params id="pressure"/>]]></param>
      <param name="PressureDarken">true</param>
      <param name="DarkenUseCurve">true</param>
      <param name="DarkenSensor"><![CDATA[<params id="pressure"/>]]></param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);

    const res63 = await importKritaFiles([{ name: 'full63.kpp', bytes: kpp63 }]);
    expect(res63.errors).toHaveLength(0);
    const it = res63.items[0];
    expect(it.status).toBe('supported');
    expect(it.omittedFeatures).toEqual([]);
    expect(it.preset?.paint.blendOp).toBe('multiply');
    expect(it.preset?.stroke.airbrush).toEqual({ rateHz: 12, ignoreSpacing: true });
    expect(it.preset?.dynamics?.rate).toBeDefined();
    expect(it.preset?.dynamics?.hue).toBeDefined();
    expect(it.preset?.dynamics?.saturation).toBeDefined();
    expect(it.preset?.dynamics?.value).toBeDefined();
    expect(it.preset?.dynamics?.darken).toBeDefined();
    expect(validateRasterBrushPresetBodyV1(it.preset!).ok).toBe(true);

    // Predefined brush: BrushVersion=1 (scale *= 2), AdjustmentVersion=1 (*2 scaling), BrushApplication=2 (LightnessMap)
    const tipGbr = encodeGbrV2({
      name: 'PreTip',
      width: 10,
      height: 10,
      bpp: 4,
      spacing: 25,
      pixels: new Uint8Array(10 * 10 * 4).fill(180),
    });
    const tipMd5 = md5Hex(tipGbr);
    const preKpp = await makeKpp(`<Preset name="Predef Adj" paintopid="paintbrush" version="5.0">
      <param name="LightnessStrengthValue">0.7</param>
      <param name="ColorSource/Type">plain</param>
      <param name="CompositeOp">burn</param>
      <param name="brush_definition"><![CDATA[<Brush type="gbr_brush" filename="pre.gbr" md5sum="${tipMd5}" BrushVersion="1" scale="1" spacing="0.2" BrushApplication="2" BrightnessAdjustment="0.15" ContrastAdjustment="-0.1" AdjustmentVersion="1"/>]]></param>
    </Preset>`);
    const preRes = await importKritaFiles([
      { name: 'pre.kpp', bytes: preKpp },
      { name: 'pre.gbr', bytes: tipGbr },
    ]);
    expect(preRes.errors).toHaveLength(0);
    const preIt = preRes.items[0];
    expect(preIt.status).toBe('supported');
    expect(preIt.omittedFeatures).toEqual([]);
    // BrushVersion="1" doubles scale: 10 * (1 * 2) = 20
    expect(preIt.preset?.size.default).toBeCloseTo(20, 4);
    expect(preIt.preset?.paint.blendOp).toBe('color-burn');
    expect(preIt.preset?.tip.kind).toBe('bitmap');
    expect(preIt.preset?.tip.lightnessMap).toBe(true);
    expect(preIt.preset?.tip.lightnessStrength).toBeCloseTo(0.7, 4);
    expect(preIt.preset?.tip.brightness).toBeCloseTo(0.3, 4);
    // AdjustmentVersion < 2: -0.1*2 = -0.2 -> 1/(1 - (-0.2)) - 1 = -0.16666...
    expect(preIt.preset?.tip.contrast).toBeCloseTo(-1 / 6, 4);

    // Unsupported CompositeOp still downgrades to approximated
    const badOpKpp = await makeKpp(`<Preset name="Unsupported Op" paintopid="paintbrush" version="5.0">
      <param name="CompositeOp">behind</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const badOpRes = await importKritaFiles([{ name: 'badop.kpp', bytes: badOpKpp }]);
    expect(badOpRes.items[0].status).toBe('approximated');
    expect(badOpRes.items[0].omittedFeatures).toContain('CompositeOp:behind');

    // Non-plain ColorSource/Type still downgrades to approximated
    const gradSrcKpp = await makeKpp(`<Preset name="Grad ColorSource" paintopid="paintbrush" version="5.0">
      <param name="ColorSource/Type">gradient</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const gradSrcRes = await importKritaFiles([{ name: 'gradsrc.kpp', bytes: gradSrcKpp }]);
    expect(gradSrcRes.items[0].status).toBe('approximated');
    expect(gradSrcRes.items[0].omittedFeatures).toContain('HSV/Color Dynamics');

    // Krita 5 AirbrushOption/* + double-base64 Texture/Pattern/Pattern regression
    const texPng = await encodePngRgba(2, 2, new Uint8ClampedArray([
      255, 255, 255, 255, 128, 128, 128, 255,
      64, 64, 64, 255, 0, 0, 0, 255,
    ]));
    const innerB64 = Buffer.from(texPng).toString('base64');
    const doubleB64 = Buffer.from(innerB64, 'ascii').toString('base64');
    const air5Kpp = await makeKpp(`<Preset name="Airbrush5 + DoubleB64" paintopid="paintbrush" version="5.0">
      <param name="AirbrushOption/isAirbrushing">true</param>
      <param name="AirbrushOption/rate">25</param>
      <param name="AirbrushOption/ignoreSpacing">true</param>
      <param name="Texture/Pattern/Enabled">true</param>
      <param name="Texture/Pattern/PatternFileName">/home/user/.local/share/krita/patterns//paper.png.pat</param>
      <param name="Texture/Pattern/Pattern">${doubleB64}</param>
      <param name="brush_definition"><![CDATA[<Brush type="auto_brush" spacing="0.1"><MaskGenerator id="default" type="circle" diameter="20" ratio="1" hfade="0.5" vfade="0.5"/></Brush>]]></param>
    </Preset>`);
    const air5Res = await importKritaFiles([{ name: 'air5.kpp', bytes: air5Kpp }]);
    expect(air5Res.errors).toHaveLength(0);
    expect(air5Res.items[0]?.status).toBe('supported');
    expect(air5Res.items[0]?.preset?.stroke.airbrush).toEqual({ rateHz: 25, ignoreSpacing: true });
    expect(air5Res.items[0]?.preset?.texture).toBeDefined();
    expect(air5Res.assets[air5Res.items[0]!.preset!.texture!.assetHash]?.width).toBe(2);
  });
});
