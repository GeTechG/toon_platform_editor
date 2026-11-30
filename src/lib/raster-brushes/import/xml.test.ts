import { describe, expect, it } from 'bun:test';
import { BrushImportError } from './limits';
import { parseXmlStrict } from './xml';

describe('parseXmlStrict (Seam 1: non-expanding XML parser)', () => {
  it('parses valid Krita-style XML with attributes, built-in entities, comments, and CDATA', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <!-- Krita preset -->
      <Preset name="Ink &amp; Wash" paintopid="paintbrush" version="5.0">
        <param name="Opacity"><![CDATA[0.85]]></param>
        <param name="note" type="string">A &lt; B &gt; &quot;C&quot; &apos;D&apos; &#65; &#x42;</param>
        <empty flag="true"/>
      </Preset>`;

    const doc = parseXmlStrict(xml);
    expect(doc.tag).toBe('Preset');
    expect(doc.attrs.name).toBe('Ink & Wash');
    expect(doc.attrs.paintopid).toBe('paintbrush');
    expect(doc.children).toHaveLength(3);
    expect(doc.children[0].tag).toBe('param');
    expect(doc.children[0].text).toBe('0.85');
    expect(doc.children[1].text).toBe('A < B > "C" \'D\' A B');
    expect(doc.children[2].tag).toBe('empty');
    expect(doc.children[2].attrs.flag).toBe('true');
  });

  it('rejects <!DOCTYPE> and <!ENTITY> declarations (XXE / billion laughs protection)', () => {
    const withDoctype = `<?xml version="1.0"?>
      <!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
      <Preset>&xxe;</Preset>`;
    expect(() => parseXmlStrict(withDoctype)).toThrow(BrushImportError);
    try {
      parseXmlStrict(withDoctype);
    } catch (err) {
      expect((err as BrushImportError).code).toBe('XML_FORBIDDEN_DECLARATION');
    }

    const withEntityOnly = `<!ENTITY lol "lol"><Preset/>`;
    expect(() => parseXmlStrict(withEntityOnly)).toThrow(BrushImportError);
  });

  it('rejects unknown named entities without expanding them', () => {
    expect(() => parseXmlStrict('<Preset name="&custom;"/>')).toThrow(BrushImportError);
    expect(() => parseXmlStrict('<Preset>&custom;</Preset>')).toThrow(BrushImportError);
  });

  it('enforces max byte size (2 MiB)', () => {
    const oversized = '<Preset>' + 'a'.repeat(2 * 1024 * 1024 + 16) + '</Preset>';
    try {
      parseXmlStrict(oversized);
      expect.unreachable('should reject XML > 2 MiB');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('XML_TOO_LARGE');
    }
  });

  it('enforces max element nesting depth (32)', () => {
    const deep = '<a>'.repeat(33) + '</a>'.repeat(33);
    try {
      parseXmlStrict(deep);
      expect.unreachable('should reject depth > 32');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('XML_TOO_DEEP');
    }

    const okDepth = '<a>'.repeat(32) + '</a>'.repeat(32);
    expect(parseXmlStrict(okDepth).tag).toBe('a');
  });

  it('enforces max node count (10 000)', () => {
    const many = '<root>' + '<n/>'.repeat(10_000) + '</root>';
    try {
      parseXmlStrict(many);
      expect.unreachable('should reject > 10 000 nodes');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('XML_TOO_MANY_NODES');
    }
  });

  it('enforces max attribute byte length (1 MiB)', () => {
    const hugeAttr = `<Preset data="${'x'.repeat(1024 * 1024 + 1)}"/>`;
    try {
      parseXmlStrict(hugeAttr);
      expect.unreachable('should reject attribute > 1 MiB');
    } catch (err) {
      expect(err).toBeInstanceOf(BrushImportError);
      expect((err as BrushImportError).code).toBe('XML_ATTRIBUTE_TOO_LARGE');
    }
  });

  it('rejects duplicate attributes on the same element (F8)', () => {
    expect(() => parseXmlStrict('<Preset version="2.2" version="5.0"/>')).toThrow(BrushImportError);
  });
});
