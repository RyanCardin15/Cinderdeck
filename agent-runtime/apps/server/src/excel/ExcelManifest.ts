// @effect-diagnostics preferSchemaOverJson:off
// Checks an Office add-in manifest for the mistakes that stop Excel on Mac from loading
// it: a wrong root or identity, a host list without Excel, non-HTTPS locations, and
// resource ids that are missing or too long. Reads text only; never fetches a URL.
import type {
  ManifestIssue,
  ManifestReport,
} from "@t3tools/contracts/excel";
import { array, record, redactDebugText, string } from "./ExternalDebugCDP.ts";
import {
  MAX_XML_CHARS,
  XmlError,
  parseXml,
  xmlChild,
  xmlChildren,
  xmlDescendants,
  type XmlElement,
} from "./ExcelXml.ts";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const XML_VERSION = /^\d{1,5}(?:\.\d{1,5}){0,3}$/;
const JSON_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const MAX_RESOURCE_ID = 32;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

class Issues {
  readonly list: ManifestIssue[] = [];
  private add(severity: ManifestIssue["severity"], code: string, message: string) {
    if (this.list.length < 100)
      this.list.push({ severity, code, message: redactDebugText(message, 1000) });
  }
  error(code: string, message: string) {
    this.add("error", code, message);
  }
  warning(code: string, message: string) {
    this.add("warning", code, message);
  }
  get valid() {
    return this.list.every((issue) => issue.severity !== "error");
  }
}
const clip = (value: string, limit = 500) => redactDebugText(value, limit);
// Office loads add-in pages, icons and resource URLs only over HTTPS, localhost included.
function requireHttps(issues: Issues, value: string, what: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.error("url-invalid", `${what} is not an absolute URL: ${value.slice(0, 200)}`);
    return;
  }
  if (url.protocol !== "https:")
    issues.error(
      "url-not-https",
      `${what} must use https (found ${url.protocol}//${url.host}). Office does not load add-in content over plain HTTP, even from localhost.`,
    );
}
const defaultValue = (element: XmlElement | undefined) => element?.attributes.DefaultValue;

function validateXml(file: string, root: XmlElement): ManifestReport {
  const issues = new Issues();
  const report: Mutable<Omit<ManifestReport, "issues" | "valid">> = { file, kind: "xml" };
  if (root.local !== "OfficeApp") {
    issues.error(
      "root",
      `The root element is <${root.name}>; an add-in manifest starts with <OfficeApp>.`,
    );
    return { ...report, valid: false, issues: issues.list };
  }
  const type = root.attributes["xsi:type"];
  if (!type)
    issues.error("type", 'OfficeApp needs xsi:type, such as xsi:type="TaskPaneApp" for Excel.');
  else if (type === "MailApp")
    issues.error("type", "This is an Outlook (MailApp) manifest; Excel cannot load it.");

  const id = xmlChild(root, "Id")?.text ?? "";
  if (!id) issues.error("id", "The manifest has no <Id>.");
  else {
    report.id = clip(id);
    if (!GUID.test(id))
      issues.error("id", `<Id> must be a GUID such as 12345678-abcd-4ef0-9876-0123456789ab.`);
  }
  const version = xmlChild(root, "Version")?.text ?? "";
  if (!version) issues.error("version", "The manifest has no <Version>.");
  else {
    report.version = clip(version);
    if (!XML_VERSION.test(version))
      issues.error("version", "<Version> must be numeric parts separated by dots, like 1.0.0.0.");
    else if (version.split(".").length !== 4)
      issues.warning("version", "<Version> should have four parts, like 1.0.0.0.");
  }
  if (!xmlChild(root, "ProviderName")?.text)
    issues.error("provider", "The manifest has no <ProviderName>.");
  if (!xmlChild(root, "DefaultLocale")?.text)
    issues.error("locale", "The manifest has no <DefaultLocale>, such as en-US.");
  const displayName = defaultValue(xmlChild(root, "DisplayName"));
  if (!displayName) issues.error("display-name", "The manifest has no <DisplayName DefaultValue>.");
  else {
    report.displayName = clip(displayName);
    if (displayName.length > 125)
      issues.error("display-name", "<DisplayName> is longer than 125 characters.");
  }
  const description = defaultValue(xmlChild(root, "Description"));
  if (!description) issues.error("description", "The manifest has no <Description DefaultValue>.");
  else if (description.length > 250)
    issues.error("description", "<Description> is longer than 250 characters.");
  for (const icon of ["IconUrl", "HighResolutionIconUrl"]) {
    const value = defaultValue(xmlChild(root, icon));
    if (value) requireHttps(issues, value, `<${icon}>`);
    else issues.warning("icon", `The manifest has no <${icon}>; Excel shows a placeholder icon.`);
  }
  const support = defaultValue(xmlChild(root, "SupportUrl"));
  if (support) requireHttps(issues, support, "<SupportUrl>");

  const descendants = xmlDescendants(root);
  // The top-level list decides where the add-in loads at all; the hosts inside
  // VersionOverrides only say where its ribbon commands appear.
  const listed = new Set<string>();
  const hostList = xmlChild(root, "Hosts");
  for (const host of hostList ? xmlChildren(hostList, "Host") : [])
    if (host.attributes.Name) listed.add(host.attributes.Name);
  const overridden = new Set<string>();
  for (const host of descendants)
    if (host.local === "Host" && host.attributes["xsi:type"])
      overridden.add(host.attributes["xsi:type"]);
  const hosts = listed.size ? listed : overridden;
  report.hosts = [...hosts].slice(0, 16).map((host) => clip(host));
  if (type !== "MailApp" && !hosts.has("Workbook"))
    issues.error(
      "host",
      hosts.size
        ? `The manifest targets ${[...hosts].join(", ")} but not Excel. Add <Host Name="Workbook"/> to <Hosts>.`
        : 'The manifest names no host. Add <Hosts><Host Name="Workbook"/></Hosts>.',
    );
  else if (type !== "MailApp" && overridden.size && !overridden.has("Workbook"))
    issues.warning(
      "host",
      `The ribbon commands in <VersionOverrides> target ${[...overridden].join(", ")} but not Excel, so Excel shows the add-in without them.`,
    );

  const settings = xmlChild(root, "DefaultSettings");
  const source = settings ? defaultValue(xmlChild(settings, "SourceLocation")) : undefined;
  if (!source) {
    if (type !== "MailApp")
      issues.error(
        "source-location",
        "The manifest has no <DefaultSettings><SourceLocation DefaultValue>.",
      );
  } else {
    report.sourceLocation = clip(source, 4000);
    requireHttps(issues, source, "<SourceLocation>");
  }
  const domains = xmlChild(root, "AppDomains");
  for (const domain of domains ? xmlChildren(domains, "AppDomain") : []) {
    let url: URL | null = null;
    try {
      url = new URL(domain.text);
    } catch {
      /* reported below */
    }
    if (!url || !/^https?:$/.test(url.protocol))
      issues.error(
        "app-domain",
        `<AppDomain> must be an origin such as https://login.contoso.com (found ${domain.text.slice(0, 200) || "an empty value"}).`,
      );
    else if (url.pathname !== "/" || url.search || url.hash)
      issues.warning(
        "app-domain",
        `<AppDomain> ${url.origin} should be an origin only; its path is ignored.`,
      );
    else if (url.protocol === "http:")
      issues.warning("app-domain", `<AppDomain> ${url.origin} is not https.`);
  }
  if (!xmlChild(root, "Permissions")?.text && type !== "MailApp")
    issues.warning(
      "permissions",
      "The manifest has no <Permissions>; Excel defaults to the most restricted access.",
    );

  // Resources declared in VersionOverrides, and every reference to them.
  const declared = new Map<string, string>();
  const limits: Readonly<Record<string, number>> = { ShortStrings: 125, LongStrings: 250 };
  for (const resources of descendants.filter((element) => element.local === "Resources"))
    for (const group of resources.children)
      for (const item of group.children) {
        const resourceId = item.attributes.id;
        if (resourceId === undefined) {
          issues.error("resource-id", `A <${item.name}> in <${group.name}> has no id.`);
          continue;
        }
        if (resourceId.length > MAX_RESOURCE_ID)
          issues.error(
            "resid-length",
            `Resource id "${resourceId}" is ${resourceId.length} characters; the limit is ${MAX_RESOURCE_ID}.`,
          );
        const previous = declared.get(resourceId);
        // The same id may be declared again inside a nested VersionOverrides.
        if (previous !== undefined && previous !== group.local)
          issues.error(
            "resource-duplicate",
            `Resource id "${resourceId}" is declared in both <${previous}> and <${group.local}>.`,
          );
        declared.set(resourceId, group.local);
        const value = item.attributes.DefaultValue;
        if (value === undefined)
          issues.error("resource-value", `Resource "${resourceId}" has no DefaultValue.`);
        else if (group.local === "Urls" || group.local === "Images")
          requireHttps(issues, value, `Resource "${resourceId}"`);
        else if (value.length > (limits[group.local] ?? Infinity))
          issues.error(
            "resource-value",
            `Resource "${resourceId}" is longer than ${limits[group.local]} characters.`,
          );
      }
  const missing = new Set<string>();
  for (const element of descendants) {
    const reference = element.attributes.resid;
    if (reference === undefined || declared.has(reference) || missing.has(reference)) continue;
    missing.add(reference);
    issues.error(
      "resid-missing",
      reference.length > MAX_RESOURCE_ID
        ? `<${element.name} resid="${reference.slice(0, 80)}"> is longer than ${MAX_RESOURCE_ID} characters and matches no resource.`
        : `<${element.name} resid="${reference}"> matches no id in <Resources>.`,
    );
  }
  return { ...report, valid: issues.valid, issues: issues.list };
}

// The unified (JSON) manifest: identity, Excel scope and HTTPS pages only.
function validateJson(file: string, raw: unknown): ManifestReport {
  const issues = new Issues();
  const report: Mutable<Omit<ManifestReport, "issues" | "valid">> = { file, kind: "json" };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    issues.error("root", "A unified manifest is a JSON object.");
    return { ...report, valid: false, issues: issues.list };
  }
  const manifest = record(raw);
  const id = string(manifest.id);
  if (!id) issues.error("id", 'The manifest has no "id".');
  else {
    report.id = clip(id);
    // Toolkit templates fill the id in at build time.
    if (!GUID.test(id) && !/^\$\{\{.+\}\}$/.test(id)) issues.error("id", '"id" must be a GUID.');
  }
  const version = string(manifest.version);
  if (!version) issues.error("version", 'The manifest has no "version".');
  else {
    report.version = clip(version);
    if (!JSON_VERSION.test(version))
      issues.error("version", '"version" must have three numeric parts, like 1.0.0.');
  }
  const name = string(record(manifest.name).short);
  if (!name) issues.error("display-name", 'The manifest has no "name.short".');
  else {
    report.displayName = clip(name);
    if (name.length > 30)
      issues.warning("display-name", '"name.short" is longer than 30 characters.');
  }
  const extensions = array(manifest.extensions).map(record);
  if (!extensions.length)
    issues.error(
      "extensions",
      'The manifest has no "extensions", so it describes no Office add-in.',
    );
  const scopes = new Set<string>();
  const pages: string[] = [];
  for (const extension of extensions) {
    for (const scope of array(record(extension.requirements).scopes))
      if (typeof scope === "string") scopes.add(scope);
    for (const runtime of array(extension.runtimes).map(record)) {
      for (const scope of array(record(runtime.requirements).scopes))
        if (typeof scope === "string") scopes.add(scope);
      const page = string(record(runtime.code).page);
      if (page) pages.push(page);
    }
    for (const ribbon of array(extension.ribbons).map(record))
      for (const scope of array(record(ribbon.requirements).scopes))
        if (typeof scope === "string") scopes.add(scope);
  }
  report.hosts = [...scopes].slice(0, 16).map((scope) => clip(scope));
  if (extensions.length && !scopes.has("workbook"))
    issues.error(
      "host",
      scopes.size
        ? `The manifest is scoped to ${[...scopes].join(", ")} but not Excel. Add "workbook" to requirements.scopes.`
        : 'No extension names a host. Add "workbook" to requirements.scopes for Excel.',
    );
  if (pages[0]) report.sourceLocation = clip(pages[0], 4000);
  for (const page of pages.slice(0, 20))
    // Template placeholders are resolved by the toolkit before sideloading.
    if (!page.includes("${{")) requireHttps(issues, page, '"runtimes[].code.page"');
  for (const domain of array(manifest.validDomains))
    if (typeof domain !== "string" || /^[a-z]+:\/\//i.test(domain) || domain.includes("/"))
      issues.warning(
        "app-domain",
        `"validDomains" entries are host names without a scheme or path (found ${String(domain).slice(0, 200)}).`,
      );
  return { ...report, valid: issues.valid, issues: issues.list };
}

// A report for a manifest whose text could not be obtained.
export const unreadableManifest = (file: string, message: string): ManifestReport => ({
  file: file.slice(0, 4000),
  kind: "unknown",
  valid: false,
  issues: [{ severity: "error", code: "unreadable", message }],
});

export function validateManifest(path: string, source: string): ManifestReport {
  const file = path.slice(0, 4000);
  if (source.length > MAX_XML_CHARS)
    return unreadableManifest(file, "The manifest is larger than 1 MB.");
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const first = text.trimStart()[0];
  if (first === "{" || (first !== "<" && /\.json$/i.test(path))) {
    try {
      return validateJson(file, JSON.parse(text));
    } catch {
      return {
        file,
        kind: "json",
        valid: false,
        issues: [{ severity: "error", code: "syntax", message: "The manifest is not valid JSON." }],
      };
    }
  }
  if (first !== "<")
    return unreadableManifest(file, "The file is neither an XML nor a JSON add-in manifest.");
  try {
    return validateXml(file, parseXml(text));
  } catch (cause) {
    if (!(cause instanceof XmlError)) throw cause;
    return {
      file,
      kind: "xml",
      valid: false,
      issues: [
        {
          severity: "error",
          code: cause.code,
          message: `Line ${cause.line}: ${redactDebugText(cause.message, 500)}`,
        },
      ],
    };
  }
}
