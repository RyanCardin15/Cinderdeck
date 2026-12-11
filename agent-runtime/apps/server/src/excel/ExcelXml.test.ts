import { describe, expect, it } from "vite-plus/test";
import {
  MAX_XML_CHARS,
  XmlError,
  parseXml,
  xmlChild,
  xmlChildren,
  xmlDescendants,
  type XmlErrorCode,
} from "./ExcelXml.ts";

// What parsing fails with: its code and the line it names.
function failure(source: string): { code: XmlErrorCode; line: number } | "parsed" {
  try {
    parseXml(source);
    return "parsed";
  } catch (cause) {
    if (!(cause instanceof XmlError)) throw cause;
    return { code: cause.code, line: cause.line };
  }
}

describe("manifest XML reader", () => {
  it("reads elements, prefixes, attributes, entities and CDATA", () => {
    const root = parseXml(
      [
        "﻿<?xml version='1.0' encoding=\"UTF-8\"?>",
        "<!-- a comment with <tags> & ampersands -->",
        '<OfficeApp xmlns:bt="urn:bt" xsi:type = "TaskPaneApp" note=\'say "hi" &amp; &lt;go&gt;\'>',
        "  <Id>  05c2e1c9-3e1d-406e-9a91-e9ac64854143  </Id>",
        '  <bt:Url id="Taskpane.Url" DefaultValue="https://localhost:3000/a?x=1&amp;y=2"/>',
        "  <Name>Caf&#233; &#x41;&#x1F600; &apos;q&quot;</Name>",
        "  <Script><![CDATA[if (a < b && c > d) { &amp; }]]></Script>",
        "  <Mixed>before<Inner>in</Inner>after</Mixed>",
        "  <Empty></Empty>",
        "</OfficeApp>",
        "",
      ].join("\n"),
    );
    expect(root).toMatchObject({
      name: "OfficeApp",
      local: "OfficeApp",
      text: "",
      attributes: {
        "xmlns:bt": "urn:bt",
        "xsi:type": "TaskPaneApp",
        note: 'say "hi" & <go>',
      },
    });
    expect(root.children.map((child) => child.name)).toEqual([
      "Id",
      "bt:Url",
      "Name",
      "Script",
      "Mixed",
      "Empty",
    ]);
    expect(xmlChild(root, "Id")?.text).toBe("05c2e1c9-3e1d-406e-9a91-e9ac64854143");
    expect(xmlChild(root, "Url")).toMatchObject({
      name: "bt:Url",
      local: "Url",
      attributes: { id: "Taskpane.Url", DefaultValue: "https://localhost:3000/a?x=1&y=2" },
      children: [],
    });
    expect(xmlChild(root, "Name")?.text).toBe("Café A😀 'q\"");
    // CDATA is literal: nothing inside it is markup or an entity.
    expect(xmlChild(root, "Script")?.text).toBe("if (a < b && c > d) { &amp; }");
    // An element's text is its own, not its children's.
    expect(xmlChild(root, "Mixed")).toMatchObject({
      text: "beforeafter",
      children: [{ text: "in" }],
    });
    expect(xmlChild(root, "Empty")).toMatchObject({ text: "", children: [] });
    expect(xmlChild(root, "Missing")).toBeUndefined();
  });

  it("finds children by local name and descendants in document order", () => {
    const root = parseXml(
      "<a><b id='1'><c id='2'/><x:b id='3'/></b><b id='4'/><d><b id='5'><c id='6'/></b></d></a>",
    );
    expect(xmlChildren(root, "b").map((child) => child.attributes.id)).toEqual(["1", "4"]);
    expect(xmlChildren(xmlChild(root, "b")!, "b").map((child) => child.name)).toEqual(["x:b"]);
    expect(xmlDescendants(root).map((element) => element.attributes.id ?? element.name)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "d",
      "5",
      "6",
    ]);
  });

  it("refuses document types and entity declarations instead of ignoring them", () => {
    expect(
      failure('<!DOCTYPE OfficeApp SYSTEM "http://attacker.example/x.dtd">\n<OfficeApp/>'),
    ).toEqual({ code: "doctype", line: 1 });
    // External entity: the classic file read.
    expect(
      failure(
        '<?xml version="1.0"?>\n<!DOCTYPE a [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n<a>&xxe;</a>',
      ),
    ).toEqual({ code: "doctype", line: 2 });
    // Entity expansion: refused at the declaration, before anything can expand.
    const laughs = [
      '<?xml version="1.0"?>',
      "<!DOCTYPE lolz [",
      '  <!ENTITY lol "lol">',
      '  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">',
      '  <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">',
      "]>",
      "<lolz>&lol3;</lolz>",
    ].join("\n");
    expect(failure(laughs)).toEqual({ code: "doctype", line: 2 });
    expect(failure("<a><!ELEMENT b ANY></a>")).toEqual({ code: "doctype", line: 1 });
    // Without a DTD only the five predefined entities and character references exist.
    expect(failure("<a>\n&xxe;</a>")).toEqual({ code: "entity", line: 2 });
    expect(failure('<a\n href="x?a=1&b=2"/>')).toEqual({ code: "entity", line: 2 });
    expect(failure("<a>Fish & chips</a>")).toEqual({ code: "entity", line: 1 });
    for (const reference of ["&#0;", "&#x8;", "&#xD800;", "&#xFFFF;", "&#x110000;", "&#;"])
      expect(failure(`<a>${reference}</a>`), reference).toMatchObject({ code: "entity" });
  });

  it("bounds size, nesting and element count", () => {
    expect(failure(`<a>${"x".repeat(MAX_XML_CHARS)}</a>`)).toEqual({ code: "too_large", line: 1 });
    const nested = (depth: number) => `${"<a>".repeat(depth)}${"</a>".repeat(depth)}`;
    expect(failure(nested(64))).toBe("parsed");
    expect(failure(nested(65))).toMatchObject({ code: "too_deep" });
    const wide = (count: number) => `<a>${"<b/>".repeat(count - 1)}</a>`;
    expect(failure(wide(20_000))).toBe("parsed");
    expect(failure(wide(20_001))).toMatchObject({ code: "too_many_elements" });
  });

  it("names the line of malformed markup", () => {
    const cases: ReadonlyArray<readonly [string, XmlErrorCode, number]> = [
      ["", "empty", 1],
      ["  \n <!-- only a comment -->\n", "empty", 1],
      ["<a>\n  <b>\n  </c>\n</a>", "syntax", 3],
      ["<a>\n  <b>\n</a>", "syntax", 3],
      ["<a>\n<b>", "syntax", 2],
      ["<a/>\n<b/>", "syntax", 2],
      ["<a/>\ntrailing", "syntax", 2],
      ["leading<a/>", "syntax", 1],
      ["</a>", "syntax", 1],
      ['<a x="1" x="2"/>', "syntax", 1],
      ["<a\n x=1/>", "syntax", 2],
      ['<a x="1"y="2"/>', "syntax", 1],
      ['<a x="<b>"/>', "syntax", 1],
      ['<a x="1', "syntax", 1],
      ["<a x/>", "syntax", 1],
      ["<a><!-- never closed </a>", "syntax", 1],
      ["<a><![CDATA[ never closed </a>", "syntax", 1],
      ["<a><?pi never closed </a>", "syntax", 1],
      ["<1a/>", "syntax", 1],
      ["<a></a", "syntax", 1],
    ];
    for (const [source, code, line] of cases)
      expect(failure(source), JSON.stringify(source)).toEqual({ code, line });
  });
});
