// A small, strict XML reader for add-in manifests. It has no dependencies and no document
// type support at all: a DOCTYPE or entity declaration is refused rather than ignored, so
// entity expansion and external entities cannot occur. Input size, nesting and element
// count are bounded.

export const MAX_XML_CHARS = 1_000_000;
const MAX_DEPTH = 64;
const MAX_ELEMENTS = 20_000;

export type XmlElement = {
  // The name as written, such as `bt:Url`, and without its prefix, such as `Url`.
  readonly name: string;
  readonly local: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: ReadonlyArray<XmlElement>;
  // The element's own text, without its descendants', trimmed.
  readonly text: string;
};
export type XmlErrorCode =
  | "too_large"
  | "doctype"
  | "too_deep"
  | "too_many_elements"
  | "syntax"
  | "entity"
  | "empty";
// @effect-diagnostics-next-line extendsNativeError:off - thrown and caught by the synchronous manifest parser, never an Effect failure.
export class XmlError extends Error {
  readonly code: XmlErrorCode;
  readonly line: number;
  constructor(code: XmlErrorCode, message: string, line: number) {
    super(message);
    this.code = code;
    this.line = line;
  }
}

const NAME = /[A-Za-z_À-￿][\w.\-:·À-￿]*/y;
const ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

type Open = {
  name: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  text: string;
};

export function parseXml(input: string): XmlElement {
  if (input.length > MAX_XML_CHARS)
    throw new XmlError("too_large", "The document is larger than 1 MB.", 1);
  const source = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let position = 0;
  function lineAt(offset: number) {
    let line = 1;
    for (let index = source.indexOf("\n"); index >= 0 && index < offset;) {
      line += 1;
      index = source.indexOf("\n", index + 1);
    }
    return line;
  }
  function bad(code: XmlErrorCode, message: string, offset = position): never {
    throw new XmlError(code, message, lineAt(offset));
  }
  // Only the five predefined entities and character references exist without a DTD.
  const decode = (raw: string, offset: number) =>
    raw.replace(/&([^;&\s]{0,12});?/g, (whole, body: string, index: number) => {
      const at = offset + index;
      if (!whole.endsWith(";")) return bad("entity", "An & must be written as &amp;.", at);
      const named = ENTITIES[body];
      if (named !== undefined) return named;
      const match = /^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/.exec(body);
      const code = match ? Number.parseInt(match[1] ?? match[2]!, match[1] ? 16 : 10) : -1;
      const allowed =
        code === 0x9 ||
        code === 0xa ||
        code === 0xd ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff);
      if (!allowed) return bad("entity", `The entity &${body}; is not defined.`, at);
      return String.fromCodePoint(code);
    });
  const skipTo = (terminator: string, what: string) => {
    const end = source.indexOf(terminator, position);
    if (end < 0) return bad("syntax", `${what} is not closed.`);
    position = end + terminator.length;
    return end;
  };
  const name = () => {
    NAME.lastIndex = position;
    const match = NAME.exec(source);
    if (!match) return bad("syntax", "A tag name was expected.");
    position = NAME.lastIndex;
    return match[0];
  };
  const space = () => {
    const start = position;
    while (position < source.length && /\s/.test(source[position]!)) position += 1;
    return position > start;
  };

  const stack: Open[] = [];
  const document: { root: XmlElement | null } = { root: null };
  let elements = 0;
  const close = (open: Open): XmlElement => {
    const colon = open.name.indexOf(":");
    return {
      name: open.name,
      local: colon < 0 ? open.name : open.name.slice(colon + 1),
      attributes: open.attributes,
      children: open.children,
      text: open.text.trim(),
    };
  };
  const finish = (element: XmlElement) => {
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else if (document.root) bad("syntax", "A document has exactly one root element.");
    else document.root = element;
  };
  const text = (raw: string, offset: number, literal: boolean) => {
    const parent = stack.at(-1);
    if (parent) parent.text += literal ? raw : decode(raw, offset);
    else if (raw.trim())
      bad("syntax", "Text is not allowed outside the root element.", offset + raw.search(/\S/));
  };

  while (position < source.length) {
    const next = source.indexOf("<", position);
    if (next < 0) {
      text(source.slice(position), position, false);
      break;
    }
    if (next > position) text(source.slice(position, next), position, false);
    position = next;
    if (source.startsWith("<!--", position)) {
      position += 4;
      skipTo("-->", "A comment");
    } else if (source.startsWith("<![CDATA[", position)) {
      position += 9;
      const start = position;
      text(source.slice(start, skipTo("]]>", "A CDATA section")), start, true);
    } else if (source.startsWith("<?", position)) {
      position += 2;
      skipTo("?>", "A processing instruction");
    } else if (source.startsWith("<!", position)) {
      bad("doctype", "Document type and entity declarations are not accepted.");
    } else if (source.startsWith("</", position)) {
      position += 2;
      const closing = name();
      space();
      if (source[position] !== ">") bad("syntax", `</${closing} is not closed.`);
      position += 1;
      const open = stack.pop();
      if (!open) bad("syntax", `</${closing}> has no opening tag.`);
      if (open.name !== closing) bad("syntax", `<${open.name}> is closed by </${closing}>.`);
      finish(close(open));
    } else {
      position += 1;
      const open: Open = { name: name(), attributes: {}, children: [], text: "" };
      if (++elements > MAX_ELEMENTS)
        bad("too_many_elements", "The document has too many elements.");
      if (stack.length >= MAX_DEPTH) bad("too_deep", "Elements are nested too deeply.");
      while (true) {
        const spaced = space();
        if (source.startsWith("/>", position)) {
          position += 2;
          finish(close(open));
          break;
        }
        if (source[position] === ">") {
          position += 1;
          stack.push(open);
          break;
        }
        if (position >= source.length) bad("syntax", `<${open.name} is not closed.`);
        if (!spaced) bad("syntax", `Attributes of <${open.name}> must be separated by spaces.`);
        const attribute = name();
        space();
        if (source[position] !== "=") bad("syntax", `Attribute ${attribute} has no value.`);
        position += 1;
        space();
        const quote = source[position];
        if (quote !== '"' && quote !== "'") bad("syntax", `Attribute ${attribute} is not quoted.`);
        const start = position + 1;
        const end = source.indexOf(quote, start);
        if (end < 0) bad("syntax", `Attribute ${attribute} is not closed.`);
        const raw = source.slice(start, end);
        if (raw.includes("<")) bad("syntax", `Attribute ${attribute} contains <.`);
        if (Object.hasOwn(open.attributes, attribute))
          bad("syntax", `Attribute ${attribute} is repeated.`);
        open.attributes[attribute] = decode(raw, start);
        position = end + 1;
      }
    }
  }
  if (stack.length) bad("syntax", `<${stack.at(-1)!.name}> is not closed.`, source.length);
  if (!document.root) return bad("empty", "The document has no root element.", 0);
  return document.root;
}

// Direct children by name without prefix.
export const xmlChildren = (element: XmlElement, local: string) =>
  element.children.filter((child) => child.local === local);
export const xmlChild = (element: XmlElement, local: string): XmlElement | undefined =>
  element.children.find((child) => child.local === local);
// Every element below this one, in document order.
export function xmlDescendants(element: XmlElement): XmlElement[] {
  const found: XmlElement[] = [];
  const pending = element.children.toReversed();
  while (pending.length) {
    const next = pending.pop()!;
    found.push(next);
    for (let index = next.children.length - 1; index >= 0; index--)
      pending.push(next.children[index]!);
  }
  return found;
}
