// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- macOS diagnostics read local manifests, certificates and a timestamped sideload ledger.
// Checks what Excel on this Mac needs to load and debug a development add-in, and applies
// a small set of explicit fixes. Every effect on the machine goes through the injected
// file system and command runner, and every path is built from the home directory given.
//
// Excel is never launched, quit or signalled. The only files changed are: manifests this
// tool itself sideloaded, Excel's web-add-in caches (while Excel is not running), and one
// Excel preference. A sideloaded manifest it did not add is never removed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  DoctorCheck,
  DoctorExcelInfo,
  DoctorFixResult,
  DoctorPermissionsInfo,
  DoctorRequest,
  DoctorResult,
  MacPermissionsStatus,
  ManifestReport,
  ProbeStatus,
  SideloadEntry,
} from "@t3tools/contracts/excel";
import {
  array,
  externalDebugFailure,
  record,
  redactDebugText,
  string,
  type NativeAppInfo,
} from "./ExternalDebugCDP.ts";
import { unreadableManifest, validateManifest } from "./ExcelManifest.ts";

export type DoctorFs = Pick<
  typeof NodeFSP,
  "readFile" | "readdir" | "stat" | "lstat" | "mkdir" | "writeFile" | "rename" | "unlink" | "rmdir"
>;
export type DoctorExec = (
  file: string,
  args: ReadonlyArray<string>,
) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;
export type DoctorDeps = {
  readonly fs: DoctorFs;
  readonly execFile: DoctorExec;
  readonly homeDir: string;
  readonly platform: string;
  // Where apps are installed; used only when the window helper cannot say.
  readonly applicationsDir: string;
  // Where the record of sideloaded manifests is kept. Without it nothing is sideloaded.
  readonly stateDir: string | null;
  readonly getAppInfo: ((bundleId: string) => Promise<NativeAppInfo>) | null;
  // Rejects when the window helper cannot say, so the checks read as unknown.
  readonly getPermissions:
    | (() => Promise<Pick<MacPermissionsStatus, "screenRecording" | "accessibility">>)
    | null;
  readonly probeStatus: () => ProbeStatus;
  // Whether something accepts connections on a loopback port. Never given another host.
  readonly reach: (host: string, port: number) => Promise<boolean>;
};

const systemExec: DoctorExec = (file, args) =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      { timeout: 3000, maxBuffer: 64_000 },
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : -1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    );
  });
const systemReach: DoctorDeps["reach"] = (host, port) =>
  new Promise((resolve) => {
    const socket = NodeNet.connect({ host, port });
    const done = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
export const systemDoctorDeps = (
  specific: Pick<
    DoctorDeps,
    "stateDir" | "getAppInfo" | "getPermissions" | "probeStatus" | "platform"
  > &
    Partial<DoctorDeps>,
): DoctorDeps => ({
  fs: NodeFSP,
  execFile: systemExec,
  homeDir: NodeOS.homedir(),
  applicationsDir: "/Applications",
  reach: systemReach,
  ...specific,
});

const EXCEL_BUNDLE = "com.microsoft.Excel";
const INSPECTOR_KEY = "OfficeWebAddinDeveloperExtras";
const DEFAULTS = "/usr/bin/defaults";
const SETTINGS = "x-apple.systempreferences:com.apple.preference.security";
const MAX_MANIFEST_BYTES = 1_000_000;
const MAX_WALK = 200_000;
const MAX_DEPTH = 40;
const sha256 = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const megabytes = (bytes: number) =>
  bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
const blockedCode = (cause: unknown) => ["EPERM", "EACCES"].includes(string(record(cause).code));

function paths(home: string) {
  const container = NodePath.join(home, "Library/Containers", EXCEL_BUNDLE, "Data");
  return {
    container,
    sideloads: NodePath.join(container, "Documents/wef"),
    // The complete list of what cache.clear may empty. Nothing else is ever removed.
    caches: [
      NodePath.join(container, "Library/Caches"),
      NodePath.join(container, "Library/Application Support/Microsoft/Office/16.0/Wef"),
      NodePath.join(home, "Library/Containers/com.Microsoft.OsfWebHost/Data"),
    ],
    certificates: NodePath.join(home, ".office-addin-dev-certs"),
  };
}

type Ledger = { fileName: string; id: string; source: string; sha256: string; addedAt: string };
const ledgerPath = (deps: DoctorDeps) =>
  deps.stateDir ? NodePath.join(deps.stateDir, "excel-doctor", "sideloads.json") : null;
async function readLedger(deps: DoctorDeps): Promise<Ledger[]> {
  const path = ledgerPath(deps);
  if (!path) return [];
  try {
    const parsed: unknown = JSON.parse(await deps.fs.readFile(path, "utf8"));
    return array(record(parsed).entries).flatMap((raw) => {
      const entry = record(raw);
      const fileName = string(entry.fileName);
      return fileName
        ? [
            {
              fileName,
              id: string(entry.id),
              source: string(entry.source),
              sha256: string(entry.sha256),
              addedAt: string(entry.addedAt),
            },
          ]
        : [];
    });
  } catch {
    return [];
  }
}
async function replaceFile(fs: DoctorFs, path: string, content: Buffer | string) {
  const temporary = `${path}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, content, { flag: "wx", mode: 0o644 });
    await fs.rename(temporary, path);
  } catch (cause) {
    await fs.unlink(temporary).catch(() => undefined);
    throw cause;
  }
}
async function writeLedger(deps: DoctorDeps, entries: ReadonlyArray<Ledger>) {
  const path = ledgerPath(deps);
  if (!path) return;
  await deps.fs.mkdir(NodePath.dirname(path), { recursive: true });
  await replaceFile(deps.fs, path, JSON.stringify({ version: 1, entries }, null, 2));
}

type ExcelState = DoctorExcelInfo & {
  // Whether the list of running processes could be obtained at all.
  readonly runningKnown: boolean;
};
async function excelState(deps: DoctorDeps): Promise<ExcelState> {
  let info: NativeAppInfo | null = null;
  let runningKnown = false;
  if (deps.getAppInfo) {
    try {
      info = await deps.getAppInfo(EXCEL_BUNDLE);
      runningKnown = true;
    } catch {
      info = null;
    }
  }
  if (!info) {
    const path = NodePath.join(deps.applicationsDir, "Microsoft Excel.app");
    const installed = Boolean(await deps.fs.stat(path).catch(() => null));
    const plist = (key: string) =>
      deps
        .execFile(DEFAULTS, ["read", NodePath.join(path, "Contents/Info"), key])
        .then((result) => (result.code === 0 ? result.stdout.trim() || null : null))
        .catch(() => null);
    const running = await deps
      .execFile("/usr/bin/pgrep", ["-x", "Microsoft Excel"])
      .catch(() => null);
    // pgrep exits 1 when nothing matches, which is an answer; anything else is not.
    runningKnown = running !== null && (running.code === 0 || running.code === 1);
    info = {
      installed,
      path: installed ? path : null,
      version: installed ? await plist("CFBundleShortVersionString") : null,
      build: installed ? await plist("CFBundleVersion") : null,
      isAppStore: installed
        ? Boolean(
            await deps.fs
              .stat(NodePath.join(path, "Contents/_MASReceipt/receipt"))
              .catch(() => null),
          )
        : false,
      runningPids:
        running?.code === 0
          ? running.stdout
              .split(/\s+/)
              .map(Number)
              .filter((pid) => Number.isInteger(pid) && pid > 0)
          : [],
    };
  }
  const extras = await deps
    .execFile(DEFAULTS, ["read", EXCEL_BUNDLE, INSPECTOR_KEY])
    .catch(() => null);
  return {
    installed: info.installed,
    path: info.path?.slice(0, 4000) ?? null,
    version: info.version?.slice(0, 500) ?? null,
    build: info.build?.slice(0, 500) ?? null,
    isAppStore: info.isAppStore,
    runningPids: info.runningPids.filter((pid) => Number.isInteger(pid) && pid >= 0).slice(0, 32),
    developerExtras:
      extras === null
        ? null
        : extras.code === 0
          ? /^(?:1|true|yes)$/i.test(extras.stdout.trim())
          : /does not exist/i.test(extras.stderr)
            ? false
            : null,
    runningKnown,
  };
}

async function manifestReport(deps: DoctorDeps, path: string, label: string) {
  try {
    const stat = await deps.fs.stat(path);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES)
      return {
        report: unreadableManifest(label, "The manifest is not a file under 1 MB."),
        bytes: null,
      };
    const bytes = await deps.fs.readFile(path);
    return { report: validateManifest(label, bytes.toString("utf8")), bytes };
  } catch {
    return { report: unreadableManifest(label, "The manifest could not be read."), bytes: null };
  }
}

type Sideloads = { entries: SideloadEntry[]; exists: boolean; blocked: boolean };
async function sideloads(deps: DoctorDeps): Promise<Sideloads> {
  const directory = paths(deps.homeDir).sideloads;
  let names: string[];
  try {
    names = await deps.fs.readdir(directory);
  } catch (cause) {
    return { entries: [], exists: false, blocked: blockedCode(cause) };
  }
  const ledger = await readLedger(deps);
  const entries: SideloadEntry[] = [];
  for (const fileName of names.filter((name) => /\.xml$/i.test(name)).toSorted()) {
    if (entries.length >= 100) break;
    const path = NodePath.join(directory, fileName);
    const stat = await deps.fs.lstat(path).catch(() => null);
    if (!stat?.isFile()) continue;
    const { report, bytes } = await manifestReport(deps, path, fileName);
    const managed =
      bytes &&
      ledger.find(
        (entry) =>
          entry.fileName === fileName &&
          entry.id.toLowerCase() === report.id?.toLowerCase() &&
          entry.sha256 === sha256(bytes),
      );
    let stale: boolean | undefined;
    if (managed) {
      // Stale when the project's manifest was edited or removed after it was sideloaded.
      const source = await deps.fs.readFile(managed.source).catch(() => null);
      stale = !source || !bytes || sha256(source) !== sha256(bytes);
    }
    entries.push({
      fileName: fileName.slice(0, 500),
      path: path.slice(0, 4000),
      managedByCinderdeck: Boolean(managed),
      ...(stale === undefined ? {} : { stale }),
      report,
    });
  }
  return { entries, exists: true, blocked: false };
}

type Walk = { files: number; bytes: number; blocked: boolean; removed: number; freed: number };
// Visits the allowlisted cache folders without ever following a symbolic link: links are
// neither entered nor removed. With `remove`, deletes the files found and the folders
// left empty, keeping each cache folder itself.
async function walkCaches(deps: DoctorDeps, remove: boolean): Promise<Walk> {
  const totals: Walk = { files: 0, bytes: 0, blocked: false, removed: 0, freed: 0 };
  let visited = 0;
  const visit = async (directory: string, depth: number): Promise<boolean> => {
    let names: string[];
    try {
      names = await deps.fs.readdir(directory);
    } catch (cause) {
      if (blockedCode(cause)) totals.blocked = true;
      return false;
    }
    let empty = true;
    for (const name of names) {
      if (++visited > MAX_WALK) return false;
      const path = NodePath.join(directory, name);
      const stat = await deps.fs.lstat(path).catch(() => null);
      // Sideloaded manifests live in Documents/wef and are never cache.
      const sideloadFolder =
        name.toLowerCase() === "wef" && NodePath.basename(directory).toLowerCase() === "documents";
      if (!stat || stat.isSymbolicLink() || sideloadFolder) {
        empty = false;
      } else if (stat.isDirectory()) {
        const emptied = depth < MAX_DEPTH && (await visit(path, depth + 1));
        if (
          remove &&
          emptied &&
          (await deps.fs.rmdir(path).then(
            () => true,
            () => false,
          ))
        )
          continue;
        empty = false;
      } else if (stat.isFile()) {
        totals.files += 1;
        totals.bytes += stat.size;
        if (
          remove &&
          (await deps.fs.unlink(path).then(
            () => true,
            () => false,
          ))
        ) {
          totals.removed += 1;
          totals.freed += stat.size;
        } else empty = false;
      } else empty = false;
    }
    return empty;
  };
  for (const root of paths(deps.homeDir).caches) {
    const stat = await deps.fs.lstat(root).catch((cause) => {
      if (blockedCode(cause)) totals.blocked = true;
      return null;
    });
    if (stat?.isDirectory() && !stat.isSymbolicLink()) await visit(root, 0);
  }
  return totals;
}

async function projectManifests(deps: DoctorDeps, projectRoot: string | undefined) {
  if (!projectRoot) return { reports: [] as ManifestReport[], problem: null as string | null };
  if (!NodePath.isAbsolute(projectRoot))
    return { reports: [], problem: "projectRoot must be an absolute path." };
  let names: string[];
  try {
    names = await deps.fs.readdir(projectRoot);
  } catch {
    return { reports: [], problem: "The project folder could not be read." };
  }
  const reports: ManifestReport[] = [];
  for (const name of names.filter((entry) => /^manifest.*\.(xml|json)$/i.test(entry)).toSorted()) {
    if (reports.length >= 20) break;
    reports.push((await manifestReport(deps, NodePath.join(projectRoot, name), name)).report);
  }
  return { reports, problem: null };
}

async function certificateCheck(deps: DoctorDeps): Promise<DoctorCheck> {
  const title = "Development HTTPS certificate";
  const directory = paths(deps.homeDir).certificates;
  const certificate = NodePath.join(directory, "localhost.crt");
  const install = "npx office-addin-dev-certs install";
  const pem = await deps.fs.readFile(certificate, "utf8").catch(() => null);
  if (pem === null)
    return {
      id: "certs.dev",
      title,
      status: "unknown",
      summary:
        "No office-addin-dev-certs certificate was found. Excel on Mac loads add-ins only over HTTPS from a certificate this Mac trusts; if your dev server uses another certificate, make sure it is trusted.",
      commandHint: install,
    };
  let expires: Date | null = null;
  try {
    expires = new Date(new NodeCrypto.X509Certificate(pem).validTo);
  } catch {
    expires = null;
  }
  if (!expires || Number.isNaN(expires.getTime()))
    return {
      id: "certs.dev",
      title,
      status: "error",
      summary: "The development certificate could not be read. Reinstall it.",
      commandHint: install,
    };
  const days = Math.floor((expires.getTime() - Date.now()) / 86_400_000);
  if (days < 0)
    return {
      id: "certs.dev",
      title,
      status: "error",
      summary: `The development certificate expired ${-days} day${days === -1 ? "" : "s"} ago, so Excel refuses the add-in.`,
      commandHint: install,
    };
  const trust = await deps
    .execFile("/usr/bin/security", [
      "verify-cert",
      "-c",
      certificate,
      "-p",
      "ssl",
      "-s",
      "localhost",
      "-L",
    ])
    .catch(() => null);
  if (trust && trust.code !== 0)
    return {
      id: "certs.dev",
      title,
      status: "warn",
      summary: "The development certificate is present but this Mac does not trust it.",
      detail: redactDebugText(trust.stderr.trim(), 500),
      commandHint: install,
    };
  return {
    id: "certs.dev",
    title,
    status: days < 7 || !trust ? "warn" : "ok",
    summary: !trust
      ? `A development certificate is present (expires in ${days} days); its trust could not be verified.`
      : days < 7
        ? `The development certificate is trusted but expires in ${days} day${days === 1 ? "" : "s"}.`
        : `The development certificate is trusted and valid for ${days} more days.`,
    ...(days < 7 ? { commandHint: install } : {}),
  };
}

// A manifest's source location when it names a dev server on this Mac.
function localServer(report: ManifestReport) {
  if (!report.sourceLocation) return null;
  try {
    const url = new URL(report.sourceLocation);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!["localhost", "127.0.0.1", "::1"].includes(host.toLowerCase())) return null;
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    return { host, port, origin: url.origin };
  } catch {
    return null;
  }
}
async function serverCheck(
  deps: DoctorDeps,
  projectRoot: string | undefined,
  reports: ReadonlyArray<ManifestReport>,
): Promise<DoctorCheck> {
  const check = (status: DoctorCheck["status"], summary: string): DoctorCheck => ({
    id: "devServer",
    title: "Development server",
    status,
    summary: summary.slice(0, 4000),
  });
  if (!projectRoot)
    return check("na", "Pass projectRoot to check that the add-in's dev server is running.");
  const report = reports.find((candidate) => localServer(candidate));
  const server = report ? localServer(report) : null;
  if (!report || !server)
    return check(
      "na",
      reports.some((candidate) => candidate.sourceLocation)
        ? "The project manifest does not load the add-in from a server on this Mac."
        : "No project manifest names a source location to check.",
    );
  const reachable = await deps.reach(server.host, server.port).catch(() => false);
  return reachable
    ? check(
        "ok",
        `${server.origin} is accepting connections, so Excel can load ${report.file}'s pages.`,
      )
    : {
        ...check(
          "warn",
          `Nothing is accepting connections at ${server.origin}, where ${report.file} loads the add-in from. Excel shows an empty or failed task pane until the dev server runs.`,
        ),
        commandHint: "npm run dev-server",
      };
}

type State = Omit<DoctorResult, "fixResult"> & { readonly excelState: ExcelState };
const UNKNOWN_EXCEL: ExcelState = {
  installed: false,
  path: null,
  version: null,
  build: null,
  isAppStore: false,
  runningPids: [],
  developerExtras: null,
  runningKnown: false,
};
async function examine(deps: DoctorDeps, input: DoctorRequest): Promise<State> {
  const checkedAt = new Date().toISOString();
  const none = (id: string, title: string): DoctorCheck => ({
    id,
    title,
    status: "na",
    summary: "Excel add-in checks apply to macOS.",
  });
  if (deps.platform !== "darwin") {
    const excel = UNKNOWN_EXCEL;
    return {
      checkedAt,
      excel,
      excelState: excel,
      permissions: { screenRecording: null, accessibility: null },
      sideloads: [],
      projectManifests: [],
      cache: { totalBytes: null, fileCount: null, accessBlocked: false },
      checks: [
        {
          id: "platform",
          title: "Platform",
          status: "na",
          summary: `These checks are for Excel on macOS; this computer runs ${deps.platform}.`,
        },
        none("excel.install", "Excel installation"),
        none("excel.inspector", "Web Inspector"),
        none("permissions.screenRecording", "Screen Recording"),
        none("permissions.accessibility", "Accessibility"),
        none("sideload.directory", "Sideloaded add-ins"),
        none("sideload.project", "Project manifest"),
        none("devServer", "Development server"),
        none("cache.webkit", "Add-in web cache"),
        none("certs.dev", "Development HTTPS certificate"),
        none("probe", "Add-in probe"),
      ],
    };
  }
  const excel = await excelState(deps);
  const permissions: DoctorPermissionsInfo = deps.getPermissions
    ? await deps.getPermissions().then(
        // The helper's own status fields are not part of the report.
        ({ screenRecording, accessibility }) => ({ screenRecording, accessibility }),
        () => ({ screenRecording: null, accessibility: null }),
      )
    : { screenRecording: null, accessibility: null };
  const loaded = await sideloads(deps);
  const project = await projectManifests(deps, input.projectRoot);
  const walked = await walkCaches(deps, false);
  const probe = deps.probeStatus();
  const running = excel.runningPids.length > 0;
  const checks: DoctorCheck[] = [
    {
      id: "platform",
      title: "Platform",
      status: "ok",
      summary: "This Mac can run Excel add-in diagnostics.",
    },
  ];
  checks.push(
    excel.installed
      ? {
          id: "excel.install",
          title: "Excel installation",
          status: "ok",
          summary: `Excel ${excel.version ?? "(unknown version)"}${excel.build ? ` (${excel.build})` : ""} from ${excel.isAppStore ? "the Mac App Store" : "Microsoft's installer"} is ${running ? "running" : "not running"}.`,
          ...(excel.path ? { detail: excel.path } : {}),
        }
      : {
          id: "excel.install",
          title: "Excel installation",
          status: "error",
          summary: "Microsoft Excel was not found on this Mac.",
        },
  );
  const enable = `defaults write ${EXCEL_BUNDLE} ${INSPECTOR_KEY} -bool true`;
  checks.push(
    !excel.installed
      ? {
          id: "excel.inspector",
          title: "Web Inspector",
          status: "na",
          summary: "Excel is not installed.",
        }
      : excel.isAppStore
        ? {
            id: "excel.inspector",
            title: "Web Inspector",
            status: "warn",
            summary:
              "Mac App Store builds of Excel ignore the developer-extras setting, so Inspect Element is unavailable in the task pane. Install Office from Microsoft's installer to debug with Web Inspector.",
          }
        : excel.developerExtras
          ? {
              id: "excel.inspector",
              title: "Web Inspector",
              status: "ok",
              summary:
                "Web Inspector is enabled: right-click the task pane and choose Inspect Element.",
              fixIds: ["inspector.disable"],
            }
          : {
              id: "excel.inspector",
              title: "Web Inspector",
              status: excel.developerExtras === null ? "unknown" : "warn",
              summary:
                excel.developerExtras === null
                  ? "Could not read whether Web Inspector is enabled for Excel add-ins."
                  : "Web Inspector is off for Excel add-ins, so the task pane has no Inspect Element.",
              fixIds: ["inspector.enable"],
              commandHint: enable,
            },
  );
  const permission = (
    id: string,
    title: string,
    granted: boolean | null,
    pane: string,
    purpose: string,
  ): DoctorCheck => ({
    id,
    title,
    status: granted === null ? "unknown" : granted ? "ok" : "warn",
    summary:
      granted === null
        ? `${title} access could not be checked without the Mac window helper.`
        : granted
          ? `${title} is allowed, so Cinderdeck can ${purpose}.`
          : `${title} is not allowed. Cinderdeck needs it to ${purpose}.`,
    ...(granted === false ? { settingsUrl: `${SETTINGS}?${pane}` } : {}),
  });
  checks.push(
    permission(
      "permissions.screenRecording",
      "Screen Recording",
      permissions.screenRecording,
      "Privacy_ScreenCapture",
      "show the Excel window",
    ),
    permission(
      "permissions.accessibility",
      "Accessibility",
      permissions.accessibility,
      "Privacy_Accessibility",
      "click and type in the Excel window",
    ),
  );
  checks.push(
    loaded.blocked
      ? {
          id: "sideload.directory",
          title: "Sideloaded add-ins",
          status: "unknown",
          summary:
            "macOS blocked access to Excel's sideload folder. Allow Cinderdeck to access data from other apps when macOS asks, or under Privacy & Security > App Management.",
          settingsUrl: `${SETTINGS}?Privacy_AppBundles`,
        }
      : !loaded.exists
        ? {
            id: "sideload.directory",
            title: "Sideloaded add-ins",
            status: "warn",
            summary:
              "Excel's sideload folder does not exist yet. It is created when a manifest is first sideloaded.",
            detail: paths(deps.homeDir).sideloads,
            fixIds: ["sideload.add"],
          }
        : {
            id: "sideload.directory",
            title: "Sideloaded add-ins",
            status: loaded.entries.some((entry) => !entry.report.valid || entry.stale)
              ? "warn"
              : "ok",
            summary: loaded.entries.length
              ? `${loaded.entries.length} manifest${loaded.entries.length === 1 ? " is" : "s are"} sideloaded${loaded.entries.some((entry) => !entry.report.valid) ? "; at least one has errors Excel will reject" : loaded.entries.some((entry) => entry.stale) ? "; at least one is out of date with its project" : ""}.`
              : "No manifest is sideloaded.",
            detail: paths(deps.homeDir).sideloads,
            fixIds: loaded.entries.some((entry) => entry.managedByCinderdeck)
              ? ["sideload.add", "sideload.remove"]
              : ["sideload.add"],
          },
  );
  const invalid = project.reports.find((report) => !report.valid);
  const matched = project.reports.find((report) =>
    loaded.entries.some(
      (entry) => report.id && entry.report.id?.toLowerCase() === report.id.toLowerCase(),
    ),
  );
  checks.push(
    !input.projectRoot
      ? {
          id: "sideload.project",
          title: "Project manifest",
          status: "na",
          summary: "Pass projectRoot to check a project's manifest and whether it is sideloaded.",
        }
      : project.problem
        ? {
            id: "sideload.project",
            title: "Project manifest",
            status: "error",
            summary: project.problem,
          }
        : !project.reports.length
          ? {
              id: "sideload.project",
              title: "Project manifest",
              status: "warn",
              summary: "No manifest*.xml or manifest*.json was found at the project root.",
            }
          : invalid
            ? {
                id: "sideload.project",
                title: "Project manifest",
                status: "error",
                summary:
                  `${invalid.file} has problems that stop Excel loading it: ${invalid.issues.find((issue) => issue.severity === "error")?.message ?? "see its issues"}`.slice(
                    0,
                    4000,
                  ),
              }
            : matched
              ? {
                  id: "sideload.project",
                  title: "Project manifest",
                  status: "ok",
                  summary: `${matched.file} is valid and sideloaded.`,
                }
              : {
                  id: "sideload.project",
                  title: "Project manifest",
                  status: "warn",
                  summary: `${project.reports[0]!.file} is valid but not sideloaded, so Excel does not list the add-in.`,
                  fixIds: ["sideload.add"],
                },
  );
  checks.push(await serverCheck(deps, input.projectRoot, project.reports));
  checks.push(
    walked.blocked && !walked.files
      ? {
          id: "cache.webkit",
          title: "Add-in web cache",
          status: "unknown",
          summary: "macOS blocked access to Excel's cache folders.",
          settingsUrl: `${SETTINGS}?Privacy_AppBundles`,
        }
      : {
          id: "cache.webkit",
          title: "Add-in web cache",
          status: "ok",
          summary: walked.files
            ? `Excel's add-in caches hold ${walked.files} file${walked.files === 1 ? "" : "s"} (${megabytes(walked.bytes)}). Clear them if Excel keeps showing an old manifest or old add-in files.`
            : "Excel's add-in caches are empty.",
          ...(walked.files ? { fixIds: ["cache.clear" as const] } : {}),
        },
  );
  checks.push(await certificateCheck(deps));
  const connected = probe.clients.filter((client) => client.connected);
  checks.push(
    probe.unavailable
      ? {
          id: "probe",
          title: "Add-in probe",
          status: "error",
          summary: probe.unavailable.slice(0, 4000),
        }
      : connected.length
        ? {
            id: "probe",
            title: "Add-in probe",
            status: "ok",
            summary: `${connected.length} add-in page${connected.length === 1 ? " is" : "s are"} connected${connected.some((client) => client.commands) ? " and accepting commands" : ""}.`,
          }
        : {
            id: "probe",
            title: "Add-in probe",
            status: "warn",
            summary: probe.listening
              ? "No add-in page is connected. Install the probe hook, start the dev server and open the task pane."
              : "The probe listener has not started. Arm the probe or check its status to start it.",
          },
  );
  return {
    checkedAt,
    excel: {
      installed: excel.installed,
      path: excel.path,
      version: excel.version,
      build: excel.build,
      isAppStore: excel.isAppStore,
      runningPids: excel.runningPids,
      developerExtras: excel.developerExtras,
    },
    excelState: excel,
    permissions,
    sideloads: loaded.entries,
    projectManifests: project.reports,
    cache: {
      totalBytes: walked.blocked && !walked.files ? null : walked.bytes,
      fileCount: walked.blocked && !walked.files ? null : walked.files,
      accessBlocked: walked.blocked,
    },
    checks,
  };
}

const ENTRY_NAME = /^[\w.@ ()-]{1,200}\.xml$/i;
async function fix(deps: DoctorDeps, input: DoctorRequest, state: State): Promise<DoctorFixResult> {
  const fixId = input.fixId;
  if (!fixId) throw externalDebugFailure("invalid_command", "A fix needs a fixId.");
  const dryRun = input.dryRun === true;
  const result = (fields: Omit<DoctorFixResult, "fixId" | "dryRun">): DoctorFixResult => ({
    fixId,
    ...fields,
    message: fields.message.slice(0, 4000),
    ...(dryRun ? { dryRun: true } : {}),
  });
  const refused = (blocked: string, message: string) => result({ ok: false, blocked, message });
  if (deps.platform !== "darwin")
    return refused("unsupported_platform", "This fix applies to Excel on macOS.");
  const excel = state.excelState;
  const running = excel.runningPids.length > 0;
  const location = paths(deps.homeDir);
  switch (fixId) {
    case "inspector.enable":
    case "inspector.disable": {
      const enable = fixId === "inspector.enable";
      if (enable && excel.isAppStore)
        return refused(
          "app_store",
          "Mac App Store builds of Excel ignore this setting. Install Office from Microsoft's installer to use Web Inspector.",
        );
      const args = enable
        ? ["write", EXCEL_BUNDLE, INSPECTOR_KEY, "-bool", "true"]
        : ["delete", EXCEL_BUNDLE, INSPECTOR_KEY];
      if (dryRun)
        return result({
          ok: true,
          message: `Would run: defaults ${args.join(" ")}`,
          restartRequired: running,
        });
      const ran = await deps.execFile(DEFAULTS, args).catch(() => null);
      // Deleting a setting that is not there leaves it off, which is what was asked.
      const ok =
        ran !== null && (ran.code === 0 || (!enable && /does not exist/i.test(ran.stderr)));
      return result({
        ok,
        message: ok
          ? `Web Inspector is ${enable ? "enabled" : "disabled"} for Excel add-ins.${running ? " Quit and reopen Excel for it to take effect." : ""}`
          : "The Excel preference could not be changed.",
        ...(ok ? { restartRequired: running } : {}),
      });
    }
    case "sideload.add": {
      if (!deps.stateDir)
        return refused(
          "state_unavailable",
          "Cinderdeck has no state folder to record the sideload in.",
        );
      let source = input.manifestPath;
      if (source && !NodePath.isAbsolute(source))
        source =
          input.projectRoot && NodePath.isAbsolute(input.projectRoot)
            ? NodePath.resolve(input.projectRoot, source)
            : undefined;
      if (!source && input.projectRoot && NodePath.isAbsolute(input.projectRoot)) {
        const candidates = state.projectManifests.filter((report) => report.kind === "xml");
        if (candidates.length === 1) source = NodePath.join(input.projectRoot, candidates[0]!.file);
      }
      if (!source)
        return refused(
          "manifest_required",
          "Pass manifestPath: the absolute path of the XML manifest to sideload.",
        );
      const { report, bytes } = await manifestReport(deps, source, NodePath.basename(source));
      if (report.kind === "json")
        return refused(
          "unsupported_manifest",
          "A unified (JSON) manifest cannot be sideloaded by copying. Use the Microsoft 365 Agents Toolkit or office-addin-debugging to sideload it.",
        );
      if (!bytes || !report.valid || !report.id)
        return refused(
          "invalid_manifest",
          `The manifest has problems Excel would reject: ${report.issues.find((issue) => issue.severity === "error")?.message ?? "it could not be read"}`,
        );
      if (!(await deps.fs.stat(location.container).catch(() => null))?.isDirectory())
        return refused(
          "excel_not_run",
          "Excel's data folder does not exist yet. Open Excel once, quit it, then sideload again.",
        );
      const ledger = await readLedger(deps);
      const same = state.sideloads.find(
        (entry) => entry.report.id?.toLowerCase() === report.id!.toLowerCase(),
      );
      if (same && !same.managedByCinderdeck && !input.replace)
        return result({
          ok: false,
          blocked: "exists",
          entry: same.fileName,
          message: `${same.fileName} already sideloads this add-in id and was not added by Cinderdeck. Pass replace to overwrite it.`,
        });
      const fileName = same?.fileName ?? `cinderdeck-${report.id.toLowerCase()}.xml`;
      if (!ENTRY_NAME.test(fileName))
        return refused(
          "invalid_entry",
          "The sideloaded file has a name that cannot be replaced safely.",
        );
      const destination = NodePath.join(location.sideloads, fileName);
      const existing = await deps.fs.lstat(destination).catch(() => null);
      const folder = await deps.fs.lstat(location.sideloads).catch(() => null);
      if (
        existing?.isSymbolicLink() ||
        (existing && !existing.isFile()) ||
        folder?.isSymbolicLink()
      )
        return refused("unsafe_path", "The sideload location is a link, so nothing was written.");
      const owned = ledger.find(
        (entry) =>
          entry.fileName === fileName && entry.id.toLowerCase() === report.id!.toLowerCase(),
      );
      const stillManaged = async () => {
        if (!owned || !same?.managedByCinderdeck) return false;
        const current = await deps.fs.readFile(destination).catch(() => null);
        return current !== null && sha256(current) === owned.sha256;
      };
      if (existing && !input.replace && !(await stillManaged()))
        return refused(
          "exists",
          `${fileName} already exists and does not match the sideload record. Pass replace to overwrite it.`,
        );
      const restart = `${running ? "Quit and reopen Excel" : "Open Excel"}, then choose Insert > My Add-ins to find it.`;
      if (dryRun)
        return result({
          ok: true,
          entry: fileName,
          message: `Would copy ${NodePath.basename(source)} to Excel's sideload folder as ${fileName}.`,
          restartRequired: running,
        });
      await deps.fs.mkdir(location.sideloads, { recursive: true });
      if (!existing) {
        // An unrelated file created after the check must never be replaced.
        await deps.fs.writeFile(destination, bytes, { flag: "wx", mode: 0o644 });
      } else {
        if (!input.replace && !(await stillManaged()))
          return refused("exists", "The sideloaded file changed. Check it before replacing it.");
        await replaceFile(deps.fs, destination, bytes);
      }
      await writeLedger(deps, [
        ...ledger.filter((entry) => entry.fileName !== fileName),
        {
          fileName,
          id: report.id,
          source,
          sha256: sha256(bytes),
          addedAt: new Date().toISOString(),
        },
      ]);
      return result({
        ok: true,
        entry: fileName,
        message: `Sideloaded ${report.displayName ?? NodePath.basename(source)} as ${fileName}. ${restart}`,
        restartRequired: running,
      });
    }
    case "sideload.remove": {
      const fileName = input.entry;
      if (!fileName || !ENTRY_NAME.test(fileName) || fileName !== NodePath.basename(fileName))
        return refused("entry_required", "Pass entry: the file name of a sideloaded manifest.");
      const entry = state.sideloads.find((candidate) => candidate.fileName === fileName);
      if (!entry) return refused("not_found", `${fileName} is not in Excel's sideload folder.`);
      if (!entry.managedByCinderdeck)
        return result({
          ok: false,
          blocked: "not_managed",
          entry: fileName,
          message: `${fileName} was not sideloaded by Cinderdeck, so it is left alone. Remove it yourself if it is no longer wanted.`,
        });
      const destination = NodePath.join(location.sideloads, fileName);
      const stat = await deps.fs.lstat(destination).catch(() => null);
      if (!stat?.isFile()) return refused("unsafe_path", `${fileName} is not a regular file.`);
      if (dryRun)
        return result({
          ok: true,
          entry: fileName,
          removedFiles: 1,
          freedBytes: stat.size,
          message: `Would remove ${fileName} from Excel's sideload folder.`,
          restartRequired: running,
        });
      const ledger = await readLedger(deps);
      const owned = ledger.find(
        (candidate) =>
          candidate.fileName === fileName &&
          candidate.id.toLowerCase() === entry.report.id?.toLowerCase(),
      );
      const current = await deps.fs.readFile(destination).catch(() => null);
      if (
        !owned ||
        !current ||
        owned.sha256 !== sha256(current) ||
        (await deps.fs.lstat(location.sideloads)).isSymbolicLink()
      )
        return refused("not_managed", "The sideloaded file changed. It was left alone.");
      await deps.fs.unlink(destination);
      await writeLedger(
        deps,
        ledger.filter((candidate) => candidate.fileName !== fileName),
      );
      return result({
        ok: true,
        entry: fileName,
        removedFiles: 1,
        freedBytes: stat.size,
        message: `Removed ${fileName}.${running ? " Quit and reopen Excel to drop the add-in from its list." : ""}`,
        restartRequired: running,
      });
    }
    case "cache.clear": {
      if (running)
        return refused(
          "excel_running",
          "Excel is running and holds these caches open. Quit Excel, then clear the cache.",
        );
      if (!excel.runningKnown)
        return refused(
          "excel_state_unknown",
          "Could not tell whether Excel is running, so its caches were left alone. Quit Excel and try again.",
        );
      const walked = await walkCaches(deps, !dryRun);
      const files = dryRun ? walked.files : walked.removed;
      const bytes = dryRun ? walked.bytes : walked.freed;
      return result({
        ok: !walked.blocked || files > 0,
        removedFiles: files,
        freedBytes: bytes,
        message:
          walked.blocked && !files
            ? "macOS blocked access to Excel's cache folders, so nothing was removed."
            : `${dryRun ? "Would remove" : "Removed"} ${files} cached file${files === 1 ? "" : "s"} (${megabytes(bytes)}). Sideloaded manifests were not touched.`,
        ...(walked.blocked && !files ? { blocked: "access_blocked" } : {}),
      });
    }
  }
}

export async function runDoctor(deps: DoctorDeps, input: DoctorRequest): Promise<DoctorResult> {
  if (input.action === "check" && input.projectOnly === true) {
    const { runningKnown: _runningKnown, ...excel } = UNKNOWN_EXCEL;
    return {
      checkedAt: new Date().toISOString(),
      excel,
      permissions: { screenRecording: null, accessibility: null },
      sideloads: [],
      projectManifests: (await projectManifests(deps, input.projectRoot)).reports,
      cache: { totalBytes: null, fileCount: null, accessBlocked: false },
      checks: [],
    };
  }
  const { excelState: _before, ...before } = await examine(deps, input);
  if (input.action !== "fix") return before;
  const fixResult = await fix(deps, input, { ...before, excelState: _before });
  if (!fixResult.ok || fixResult.dryRun) return { ...before, fixResult };
  // Report the machine as the fix left it.
  const { excelState: _after, ...after } = await examine(deps, input);
  return { ...after, fixResult };
}
