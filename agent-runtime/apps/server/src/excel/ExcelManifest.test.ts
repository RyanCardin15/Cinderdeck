// @effect-diagnostics preferSchemaOverJson:off
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ManifestReport } from "@t3tools/contracts/excel";
import { unreadableManifest, validateManifest } from "./ExcelManifest.ts";

const isReport = Schema.is(ManifestReport);
// A task pane manifest as the Yeoman Office generator writes it, with ribbon commands.
const VALID = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<OfficeApp xmlns="http://schemas.microsoft.com/office/appforoffice/1.1"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:bt="http://schemas.microsoft.com/office/officeappbasictypes/1.0"
  xmlns:ov="http://schemas.microsoft.com/office/taskpaneappversionoverrides" xsi:type="TaskPaneApp">
  <Id>05c2e1c9-3e1d-406e-9a91-e9ac64854143</Id>
  <Version>1.0.0.0</Version>
  <ProviderName>Contoso</ProviderName>
  <DefaultLocale>en-US</DefaultLocale>
  <DisplayName DefaultValue="Contoso Validation"/>
  <Description DefaultValue="Validates the workbook before it is submitted."/>
  <IconUrl DefaultValue="https://localhost:3000/assets/icon-32.png"/>
  <HighResolutionIconUrl DefaultValue="https://localhost:3000/assets/icon-64.png"/>
  <SupportUrl DefaultValue="https://www.contoso.com/help"/>
  <AppDomains>
    <AppDomain>https://login.contoso.com</AppDomain>
  </AppDomains>
  <Hosts>
    <Host Name="Workbook"/>
  </Hosts>
  <DefaultSettings>
    <SourceLocation DefaultValue="https://localhost:3000/taskpane.html"/>
  </DefaultSettings>
  <Permissions>ReadWriteDocument</Permissions>
  <VersionOverrides xmlns="http://schemas.microsoft.com/office/taskpaneappversionoverrides" xsi:type="VersionOverridesV1_0">
    <Hosts>
      <Host xsi:type="Workbook">
        <DesktopFormFactor>
          <GetStarted>
            <Title resid="GetStarted.Title"/>
            <Description resid="GetStarted.Description"/>
            <LearnMoreUrl resid="GetStarted.LearnMoreUrl"/>
          </GetStarted>
          <FunctionFile resid="Commands.Url"/>
          <ExtensionPoint xsi:type="PrimaryCommandSurface">
            <OfficeTab id="TabHome">
              <Group id="CommandsGroup">
                <Label resid="CommandsGroup.Label"/>
                <Icon>
                  <bt:Image size="16" resid="Icon.16x16"/>
                </Icon>
                <Control xsi:type="Button" id="TaskpaneButton">
                  <Label resid="TaskpaneButton.Label"/>
                  <Supertip>
                    <Title resid="TaskpaneButton.Label"/>
                    <Description resid="TaskpaneButton.Tooltip"/>
                  </Supertip>
                  <Action xsi:type="ShowTaskpane">
                    <TaskpaneId>ButtonId1</TaskpaneId>
                    <SourceLocation resid="Taskpane.Url"/>
                  </Action>
                </Control>
              </Group>
            </OfficeTab>
          </ExtensionPoint>
        </DesktopFormFactor>
      </Host>
    </Hosts>
    <Resources>
      <bt:Images>
        <bt:Image id="Icon.16x16" DefaultValue="https://localhost:3000/assets/icon-16.png"/>
      </bt:Images>
      <bt:Urls>
        <bt:Url id="GetStarted.LearnMoreUrl" DefaultValue="https://go.microsoft.com/fwlink/?LinkId=276812"/>
        <bt:Url id="Commands.Url" DefaultValue="https://localhost:3000/commands.html"/>
        <bt:Url id="Taskpane.Url" DefaultValue="https://localhost:3000/taskpane.html"/>
      </bt:Urls>
      <bt:ShortStrings>
        <bt:String id="GetStarted.Title" DefaultValue="Get started with Contoso Validation"/>
        <bt:String id="CommandsGroup.Label" DefaultValue="Contoso"/>
        <bt:String id="TaskpaneButton.Label" DefaultValue="Validate"/>
      </bt:ShortStrings>
      <bt:LongStrings>
        <bt:String id="GetStarted.Description" DefaultValue="Contoso Validation loaded. Open the HOME tab to begin."/>
        <bt:String id="TaskpaneButton.Tooltip" DefaultValue="Open the validation task pane"/>
      </bt:LongStrings>
    </Resources>
  </VersionOverrides>
</OfficeApp>
`;
// The valid manifest with one piece replaced, which must be present exactly once.
const changed = (from: string, to: string) => {
  expect(VALID.split(from)).toHaveLength(2);
  return VALID.replace(from, to);
};
const codes = (source: string, name = "manifest.xml") => {
  const report = validateManifest(name, source);
  expect(isReport(report)).toBe(true);
  return {
    valid: report.valid,
    errors: report.issues.filter((issue) => issue.severity === "error").map((issue) => issue.code),
    warnings: report.issues
      .filter((issue) => issue.severity === "warning")
      .map((issue) => issue.code),
  };
};

describe("add-in manifest validation", () => {
  it("accepts a generated Excel task pane manifest and reports what it declares", () => {
    const report = validateManifest("manifest.xml", VALID);
    expect(report).toEqual({
      file: "manifest.xml",
      kind: "xml",
      valid: true,
      id: "05c2e1c9-3e1d-406e-9a91-e9ac64854143",
      version: "1.0.0.0",
      displayName: "Contoso Validation",
      sourceLocation: "https://localhost:3000/taskpane.html",
      hosts: ["Workbook"],
      issues: [],
    });
    expect(isReport(report)).toBe(true);
    // A byte-order mark is not part of the document.
    expect(validateManifest("manifest.xml", `﻿${VALID}`).valid).toBe(true);
  });

  it("rejects what stops Excel loading an add-in, one cause at a time", () => {
    const broken: ReadonlyArray<readonly [string, string, string]> = [
      [' xsi:type="TaskPaneApp">', ">", "type"],
      [' xsi:type="TaskPaneApp">', ' xsi:type="MailApp">', "type"],
      [">05c2e1c9-3e1d-406e-9a91-e9ac64854143<", ">contoso-validation<", "id"],
      ["<Id>05c2e1c9-3e1d-406e-9a91-e9ac64854143</Id>", "", "id"],
      ["<Version>1.0.0.0</Version>", "<Version>v1</Version>", "version"],
      ["<Version>1.0.0.0</Version>", "", "version"],
      ["<ProviderName>Contoso</ProviderName>", "<ProviderName></ProviderName>", "provider"],
      ["<DefaultLocale>en-US</DefaultLocale>", "", "locale"],
      ['<DisplayName DefaultValue="Contoso Validation"/>', "<DisplayName/>", "display-name"],
      [
        '<DisplayName DefaultValue="Contoso Validation"/>',
        `<DisplayName DefaultValue="${"n".repeat(126)}"/>`,
        "display-name",
      ],
      ["Validates the workbook before it is submitted.", "d".repeat(251), "description"],
      [
        "https://localhost:3000/assets/icon-32.png",
        "http://localhost:3000/icon.png",
        "url-not-https",
      ],
      ["https://localhost:3000/assets/icon-64.png", "assets/icon-64.png", "url-invalid"],
      ['<Host Name="Workbook"/>', '<Host Name="Document"/>', "host"],
      [
        '<SourceLocation DefaultValue="https://localhost:3000/taskpane.html"/>',
        '<SourceLocation DefaultValue="http://localhost:3000/taskpane.html"/>',
        "url-not-https",
      ],
      [
        '<SourceLocation DefaultValue="https://localhost:3000/taskpane.html"/>',
        "",
        "source-location",
      ],
      [
        "<AppDomain>https://login.contoso.com</AppDomain>",
        "<AppDomain>login.contoso.com</AppDomain>",
        "app-domain",
      ],
      // Resources: Office refuses ids over 32 characters and references to nothing.
      [
        '<FunctionFile resid="Commands.Url"/>',
        '<FunctionFile resid="Command.Url"/>',
        "resid-missing",
      ],
      [
        '<bt:String id="GetStarted.Description"',
        '<bt:String id="GetStarted.Description.ThatIsFarTooLong"',
        "resid-length",
      ],
      ['<bt:Url id="Commands.Url"', '<bt:Url id="CommandsGroup.Label"', "resource-duplicate"],
      ['<bt:Url id="Commands.Url"', "<bt:Url", "resource-id"],
      [
        'id="Taskpane.Url" DefaultValue="https://localhost:3000/taskpane.html"',
        'id="Taskpane.Url" DefaultValue="http://localhost:3000/taskpane.html"',
        "url-not-https",
      ],
      [
        'id="TaskpaneButton.Label" DefaultValue="Validate"',
        `id="TaskpaneButton.Label" DefaultValue="${"v".repeat(126)}"`,
        "resource-value",
      ],
      [
        'id="CommandsGroup.Label" DefaultValue="Contoso"',
        'id="CommandsGroup.Label"',
        "resource-value",
      ],
    ];
    for (const [from, to, code] of broken) {
      const result = codes(changed(from, to));
      expect(result.valid, `${from} -> ${to}`).toBe(false);
      expect(result.errors, `${from} -> ${to}`).toContain(code);
    }
  });

  it("rejects a document that is not an add-in manifest at all", () => {
    expect(validateManifest("manifest.xml", "<Solution><Id>1</Id></Solution>")).toEqual({
      file: "manifest.xml",
      kind: "xml",
      valid: false,
      issues: [
        {
          severity: "error",
          code: "root",
          message: "The root element is <Solution>; an add-in manifest starts with <OfficeApp>.",
        },
      ],
    });
  });

  it("warns without rejecting for things Excel tolerates", () => {
    const tolerated: ReadonlyArray<readonly [string, string, string]> = [
      ["<Version>1.0.0.0</Version>", "<Version>1.0</Version>", "version"],
      [
        '<HighResolutionIconUrl DefaultValue="https://localhost:3000/assets/icon-64.png"/>',
        "",
        "icon",
      ],
      ["<Permissions>ReadWriteDocument</Permissions>", "", "permissions"],
      [
        "<AppDomain>https://login.contoso.com</AppDomain>",
        "<AppDomain>https://login.contoso.com/oauth?x=1</AppDomain>",
        "app-domain",
      ],
      [
        "<AppDomain>https://login.contoso.com</AppDomain>",
        "<AppDomain>http://login.contoso.com</AppDomain>",
        "app-domain",
      ],
    ];
    for (const [from, to, code] of tolerated)
      expect(codes(changed(from, to)), `${from} -> ${to}`).toEqual({
        valid: true,
        errors: [],
        warnings: [code],
      });
  });

  it("says which hosts a manifest targets when Excel is not among them", () => {
    // The ribbon overrides still name Excel, but the top-level list decides loading.
    const report = validateManifest(
      "manifest.xml",
      changed('<Host Name="Workbook"/>', '<Host Name="Document"/><Host Name="Presentation"/>'),
    );
    expect(report.hosts).toEqual(["Document", "Presentation"]);
    expect(report.issues).toMatchObject([{ severity: "error", code: "host" }]);
    expect(report.issues[0]!.message).toContain("Document, Presentation but not Excel");
    // The reverse loads in Excel, without its ribbon commands.
    const ribbon = validateManifest(
      "manifest.xml",
      changed('<Host xsi:type="Workbook">', '<Host xsi:type="Document">'),
    );
    expect(ribbon).toMatchObject({
      valid: true,
      hosts: ["Workbook"],
      issues: [{ severity: "warning", code: "host" }],
    });
    // An older manifest without a top-level list is judged by the hosts it does name.
    const legacy = validateManifest(
      "manifest.xml",
      VALID.replace(/\s*<Hosts>\s*<Host Name="Workbook"\/>\s*<\/Hosts>/, ""),
    );
    expect(legacy).toMatchObject({ valid: true, hosts: ["Workbook"], issues: [] });
    expect(
      codes(
        VALID.replace(/<VersionOverrides[\s\S]*<\/VersionOverrides>/, "").replace(
          /\s*<Hosts>[\s\S]*?<\/Hosts>/,
          "",
        ),
      ),
    ).toMatchObject({ valid: false, errors: ["host"] });
    // A missing reference is reported once however many elements use it.
    const missing = validateManifest(
      "manifest.xml",
      VALID.replaceAll('resid="TaskpaneButton.Label"', 'resid="Button.Label"'),
    );
    expect(missing.issues.map((issue) => issue.code)).toEqual(["resid-missing"]);
    expect(missing.issues[0]!.message).toBe(
      '<Label resid="Button.Label"> matches no id in <Resources>.',
    );
  });

  it("reports unsafe or malformed XML as a problem of the file, with its line", () => {
    const doctype = validateManifest(
      "manifest.xml",
      VALID.replace(
        "<OfficeApp ",
        '<!DOCTYPE OfficeApp [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n<OfficeApp ',
      ),
    );
    expect(doctype).toEqual({
      file: "manifest.xml",
      kind: "xml",
      valid: false,
      issues: [
        {
          severity: "error",
          code: "doctype",
          message: "Line 2: Document type and entity declarations are not accepted.",
        },
      ],
    });
    const unclosed = validateManifest("manifest.xml", changed("</DefaultSettings>", ""));
    expect(unclosed).toMatchObject({ kind: "xml", valid: false, issues: [{ code: "syntax" }] });
    expect(unclosed.issues[0]!.message).toMatch(/^Line \d+: <DefaultSettings> is closed by/);
    expect(isReport(unclosed)).toBe(true);
    expect(validateManifest("notes.txt", "just some notes")).toMatchObject({
      kind: "unknown",
      valid: false,
      issues: [{ code: "unreadable" }],
    });
    expect(validateManifest("manifest.xml", `<a>${"x".repeat(1_000_000)}</a>`)).toMatchObject({
      kind: "unknown",
      valid: false,
    });
    expect(unreadableManifest("manifest.xml", "The manifest could not be read.")).toEqual({
      file: "manifest.xml",
      kind: "unknown",
      valid: false,
      issues: [
        { severity: "error", code: "unreadable", message: "The manifest could not be read." },
      ],
    });
  });

  it("checks a unified JSON manifest's identity, Excel scope and pages", () => {
    const unified = {
      $schema:
        "https://developer.microsoft.com/json-schemas/teams/vDevPreview/MicrosoftTeams.schema.json",
      id: "05c2e1c9-3e1d-406e-9a91-e9ac64854143",
      version: "1.0.0",
      name: { short: "Contoso Validation", full: "Contoso Validation for Excel" },
      validDomains: ["login.contoso.com"],
      extensions: [
        {
          requirements: { scopes: ["workbook"] },
          runtimes: [
            {
              id: "TaskPaneRuntime",
              type: "general",
              code: { page: "https://localhost:3000/taskpane.html" },
            },
          ],
          ribbons: [{ contexts: ["default"], requirements: { scopes: ["workbook"] } }],
        },
      ],
    };
    const report = validateManifest("manifest.json", JSON.stringify(unified, null, 2));
    expect(report).toEqual({
      file: "manifest.json",
      kind: "json",
      valid: true,
      id: "05c2e1c9-3e1d-406e-9a91-e9ac64854143",
      version: "1.0.0",
      displayName: "Contoso Validation",
      sourceLocation: "https://localhost:3000/taskpane.html",
      hosts: ["workbook"],
      issues: [],
    });
    const json = (patch: Record<string, unknown>) =>
      codes(JSON.stringify({ ...unified, ...patch }), "manifest.json");
    expect(json({ id: "contoso" }).errors).toEqual(["id"]);
    expect(json({ version: "1.0.0.0" }).errors).toEqual(["version"]);
    expect(json({ name: {} }).errors).toEqual(["display-name"]);
    expect(json({ extensions: [] }).errors).toEqual(["extensions"]);
    expect(
      json({ extensions: [{ requirements: { scopes: ["mail"] }, runtimes: [] }] }).errors,
    ).toEqual(["host"]);
    expect(
      json({
        extensions: [
          {
            requirements: { scopes: ["workbook"] },
            runtimes: [{ code: { page: "http://localhost:3000/taskpane.html" } }],
          },
        ],
      }).errors,
    ).toEqual(["url-not-https"]);
    expect(json({ validDomains: ["https://login.contoso.com/"] })).toEqual({
      valid: true,
      errors: [],
      warnings: ["app-domain"],
    });
    // Toolkit templates carry placeholders that are filled in at build time.
    expect(
      json({
        id: "${{TEAMS_APP_ID}}",
        extensions: [
          {
            requirements: { scopes: ["workbook"] },
            runtimes: [{ code: { page: "${{ADDIN_ENDPOINT}}/taskpane.html" } }],
          },
        ],
      }),
    ).toEqual({ valid: true, errors: [], warnings: [] });
    expect(codes("{ not json", "manifest.json")).toEqual({
      valid: false,
      errors: ["syntax"],
      warnings: [],
    });
    expect(codes("[]", "manifest.json").errors).toEqual(["root"]);
    expect(validateManifest("manifest.json", "[]").kind).toBe("json");
  });
});
