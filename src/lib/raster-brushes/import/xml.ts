import { BRUSH_IMPORT_LIMITS, BrushImportError } from './limits';

export interface XmlElement {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  readonly text: string;
}

export interface XmlParseLimits {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly maxAttrBytes?: number;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function decodeEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;\s&]+);|&/g, (match, ref: string | undefined) => {
    if (!ref) {
      throw new BrushImportError('XML_MALFORMED', 'Unescaped ampersand in XML');
    }
    switch (ref) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return '\'';
      default:
        break;
    }
    if (ref.startsWith('#x') || ref.startsWith('#X')) {
      const hex = ref.slice(2);
      if (!/^[0-9a-fA-F]+$/.test(hex)) {
        throw new BrushImportError('XML_MALFORMED', `Invalid hex character reference: &${ref};`);
      }
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new BrushImportError('XML_MALFORMED', `Invalid Unicode code point: &${ref};`);
      }
      return String.fromCodePoint(cp);
    }
    if (ref.startsWith('#')) {
      const dec = ref.slice(1);
      if (!/^[0-9]+$/.test(dec)) {
        throw new BrushImportError('XML_MALFORMED', `Invalid decimal character reference: &${ref};`);
      }
      const cp = Number.parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new BrushImportError('XML_MALFORMED', `Invalid Unicode code point: &${ref};`);
      }
      return String.fromCodePoint(cp);
    }
    throw new BrushImportError('XML_UNKNOWN_ENTITY', `Entity expansion is forbidden: ${match}`, { entity: ref });
  });
}

function isNameChar(ch: string): boolean {
  return /[A-Za-z0-9_.:-]/.test(ch);
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Worker-safe, non-expanding strict XML parser (zero DOMParser).
 * Rejects `<!DOCTYPE>` and `<!ENTITY>` declarations and enforces byte, depth,
 * node-count, and attribute-size ceilings before/during parsing.
 */
export function parseXmlStrict(input: string | Uint8Array, limits: XmlParseLimits = {}): XmlElement {
  const maxBytes = limits.maxBytes ?? BRUSH_IMPORT_LIMITS.maxXmlBytes;
  const maxDepth = limits.maxDepth ?? BRUSH_IMPORT_LIMITS.maxXmlDepth;
  const maxNodes = limits.maxNodes ?? BRUSH_IMPORT_LIMITS.maxXmlNodes;
  const maxAttrBytes = limits.maxAttrBytes ?? BRUSH_IMPORT_LIMITS.maxXmlAttrBytes;

  let text: string;
  if (typeof input === 'string') {
    const byteLength = utf8Encoder.encode(input).byteLength;
    if (byteLength > maxBytes) {
      throw new BrushImportError('XML_TOO_LARGE', `XML exceeds ${maxBytes} bytes`, { limit: maxBytes });
    }
    text = input;
  } else {
    if (input.byteLength > maxBytes) {
      throw new BrushImportError('XML_TOO_LARGE', `XML exceeds ${maxBytes} bytes`, { limit: maxBytes });
    }
    text = utf8Decoder.decode(input);
  }

  // Strip UTF-8 BOM if present
  let pos = text.startsWith('\uFEFF') ? 1 : 0;
  const len = text.length;
  let nodeCount = 0;

  interface MutableNode {
    tag: string;
    attrs: Record<string, string>;
    children: XmlElement[];
    textParts: string[];
  }

  const stack: MutableNode[] = [];
  let root: XmlElement | null = null;

  const skipWs = () => {
    while (pos < len && isWhitespace(text[pos])) pos++;
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len && isNameChar(text[pos])) pos++;
    if (pos === start) {
      throw new BrushImportError('XML_MALFORMED', `Expected XML name at offset ${pos}`);
    }
    return text.slice(start, pos);
  };

  while (pos < len) {
    const lt = text.indexOf('<', pos);
    if (lt === -1) {
      const trailing = text.slice(pos);
      if (stack.length > 0) {
        stack[stack.length - 1].textParts.push(decodeEntities(trailing));
      } else if (trailing.trim().length > 0) {
        throw new BrushImportError('XML_MALFORMED', 'Unexpected trailing text outside XML root');
      }
      break;
    }

    if (lt > pos) {
      const chunk = text.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1].textParts.push(decodeEntities(chunk));
      } else if (chunk.trim().length > 0) {
        throw new BrushImportError('XML_MALFORMED', 'Unexpected text outside XML root');
      }
      pos = lt;
    }

    // Comment <!-- ... -->
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end === -1) {
        throw new BrushImportError('XML_MALFORMED', 'Unterminated XML comment');
      }
      pos = end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (text.startsWith('<![CDATA[', pos)) {
      const end = text.indexOf(']]>', pos + 9);
      if (end === -1) {
        throw new BrushImportError('XML_MALFORMED', 'Unterminated CDATA section');
      }
      if (stack.length === 0) {
        throw new BrushImportError('XML_MALFORMED', 'CDATA outside root element');
      }
      stack[stack.length - 1].textParts.push(text.slice(pos + 9, end));
      pos = end + 3;
      continue;
    }

    // Processing instruction / XML declaration <? ... ?>
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2);
      if (end === -1) {
        throw new BrushImportError('XML_MALFORMED', 'Unterminated XML processing instruction');
      }
      pos = end + 2;
      continue;
    }

    // Forbidden <!DOCTYPE ...> / <!ENTITY ...> / any other <!...> declaration
    if (text.startsWith('<!', pos)) {
      const head = text.slice(pos, Math.min(len, pos + 16)).toUpperCase();
      if (head.startsWith('<!DOCTYPE') || head.startsWith('<!ENTITY')) {
        throw new BrushImportError(
          'XML_FORBIDDEN_DECLARATION',
          'XML <!DOCTYPE> and <!ENTITY> declarations are forbidden',
        );
      }
      throw new BrushImportError('XML_FORBIDDEN_DECLARATION', 'XML markup declarations are forbidden');
    }

    // Closing tag </name>
    if (text.startsWith('</', pos)) {
      pos += 2;
      const closeTag = readName();
      skipWs();
      if (pos >= len || text[pos] !== '>') {
        throw new BrushImportError('XML_MALFORMED', `Malformed closing tag </${closeTag}>`);
      }
      pos += 1;
      const open = stack.pop();
      if (!open || open.tag !== closeTag) {
        throw new BrushImportError(
          'XML_MALFORMED',
          `Mismatched closing tag </${closeTag}> (expected </${open?.tag ?? 'none'}>)`,
        );
      }
      const finalized: XmlElement = {
        tag: open.tag,
        attrs: open.attrs,
        children: open.children,
        text: open.textParts.join(''),
      };
      if (stack.length > 0) {
        stack[stack.length - 1].children.push(finalized);
      } else {
        if (root !== null) {
          throw new BrushImportError('XML_MALFORMED', 'Multiple root XML elements are not allowed');
        }
        root = finalized;
      }
      continue;
    }

    // Opening tag <name ...>
    pos += 1;
    const tag = readName();
    nodeCount += 1;
    if (nodeCount > maxNodes) {
      throw new BrushImportError('XML_TOO_MANY_NODES', `XML exceeds ${maxNodes} nodes`, { limit: maxNodes });
    }
    const nextDepth = stack.length + 1;
    if (nextDepth > maxDepth) {
      throw new BrushImportError('XML_TOO_DEEP', `XML depth exceeds ${maxDepth}`, { limit: maxDepth });
    }

    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let selfClosing = false;

    while (pos < len) {
      skipWs();
      if (pos >= len) {
        throw new BrushImportError('XML_MALFORMED', `Unterminated start tag <${tag}>`);
      }
      if (text[pos] === '>') {
        pos += 1;
        break;
      }
      if (text.startsWith('/>', pos)) {
        pos += 2;
        selfClosing = true;
        break;
      }
      const attrName = readName();
      if (Object.prototype.hasOwnProperty.call(attrs, attrName)) {
        throw new BrushImportError('XML_MALFORMED', `Duplicate XML attribute '${attrName}' on <${tag}>`);
      }
      skipWs();
      if (pos >= len || text[pos] !== '=') {
        throw new BrushImportError('XML_MALFORMED', `Expected '=' after attribute ${attrName}`);
      }
      pos += 1;
      skipWs();
      const quote = text[pos];
      if (quote !== '"' && quote !== '\'') {
        throw new BrushImportError('XML_MALFORMED', `Expected quoted attribute value for ${attrName}`);
      }
      pos += 1;
      const valStart = pos;
      const valEnd = text.indexOf(quote, valStart);
      if (valEnd === -1) {
        throw new BrushImportError('XML_MALFORMED', `Unterminated attribute value for ${attrName}`);
      }
      const rawVal = text.slice(valStart, valEnd);
      if (utf8Encoder.encode(rawVal).byteLength > maxAttrBytes) {
        throw new BrushImportError(
          'XML_ATTRIBUTE_TOO_LARGE',
          `XML attribute ${attrName} exceeds ${maxAttrBytes} bytes`,
          { limit: maxAttrBytes },
        );
      }
      attrs[attrName] = decodeEntities(rawVal);
      pos = valEnd + 1;
    }

    if (selfClosing) {
      const finalized: XmlElement = {
        tag,
        attrs,
        children: [],
        text: '',
      };
      if (stack.length > 0) {
        stack[stack.length - 1].children.push(finalized);
      } else {
        if (root !== null) {
          throw new BrushImportError('XML_MALFORMED', 'Multiple root XML elements are not allowed');
        }
        root = finalized;
      }
    } else {
      stack.push({ tag, attrs, children: [], textParts: [] });
    }
  }

  if (stack.length > 0) {
    throw new BrushImportError('XML_MALFORMED', `Unclosed XML element <${stack[stack.length - 1].tag}>`);
  }
  if (!root) {
    throw new BrushImportError('XML_MALFORMED', 'Empty XML document');
  }
  return root;
}
