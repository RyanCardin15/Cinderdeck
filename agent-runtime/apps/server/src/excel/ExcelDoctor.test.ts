// oxlint-disable effecttsgo/node-builtin-import -- The tests exercise real manifest, cache and ledger files in temporary directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { DoctorResult, type DoctorFixId, type DoctorRequest } from "@t3tools/contracts/excel";
import type { ProbeClient } from "@t3tools/contracts/excel";
import {
  runDoctor,
  systemDoctorDeps,
  type DoctorDeps,
  type DoctorExec,
  type DoctorFs,
} from "./ExcelDoctor.ts";
import { ProbeHub } from "./ExcelProbe.ts";

const isResult = Schema.is(DoctorResult);
const join = NodePath.join;
const ID = "05c2e1c9-3e1d-406e-9a91-e9ac64854143";
const NAME = `cinderdeck-${ID}.xml`;
const EXTRAS = ["com.microsoft.Excel", "OfficeWebAddinDeveloperExtras"];
const manifest = ({
  id = ID,
  name = "Contoso",
  source = "https://localhost:3000/taskpane.html",
} = {}) =>
  `<OfficeApp xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="TaskPaneApp"><Id>${id}</Id><Version>1.0.0.0</Version><ProviderName>Contoso</ProviderName><DefaultLocale>en-US</DefaultLocale><DisplayName DefaultValue="${name}"/><Description DefaultValue="Validates."/><Hosts><Host Name="Workbook"/></Hosts><DefaultSettings><SourceLocation DefaultValue="${source}"/></DefaultSettings><Permissions>ReadWriteDocument</Permissions></OfficeApp>\n`;
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

// Every test works in its own pretend home folder; the real one is never read.
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await NodeFSP.rm(root, { recursive: true, force: true });
});
async function mac() {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(join(NodeOS.tmpdir(), "excel-doctor-")),
  );
  roots.push(root);
  const at = {
    root,
    home: join(root, "home"),
    state: join(root, "state"),
    apps: join(root, "Applications"),
    project: join(root, "project"),
    container: join(root, "home/Library/Containers/com.microsoft.Excel/Data"),
    wef: join(root, "home/Library/Containers/com.microsoft.Excel/Data/Documents/wef"),
    web: join(root, "home/Library/Containers/com.Microsoft.OsfWebHost/Data"),
    ledger: join(root, "state/excel-doctor/sideloads.json"),
  };
  for (const directory of [at.home, at.state, at.apps, at.project])
    await NodeFSP.mkdir(directory, { recursive: true });
  return at;
}
type Mac = Awaited<ReturnType<typeof mac>>;
async function put(path: string, content: string) {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, content);
}
const read = (path: string) => NodeFSP.readFile(path, "utf8");
const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );
// Every file and link under a folder, without following links.
async function tree(root: string, directory = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await NodeFSP.readdir(join(root, directory), { withFileTypes: true })) {
    const relative = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await tree(root, relative)));
    else found.push(entry.isSymbolicLink() ? `${relative} ->` : relative);
  }
  return found.toSorted();
}

// The commands the Doctor may run, answered from a pretend machine.
function machine(
  options: {
    extras?: "on" | "off" | "unreadable";
    running?: ReadonlyArray<number> | "unknown";
    appStore?: boolean;
    writable?: boolean;
    trust?: number | "missing";
    plist?: Record<string, string>;
  } = {},
) {
  const calls: Array<[string, ReadonlyArray<string>]> = [];
  let extras = options.extras ?? "off";
  const reply = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });
  const absent =
    "The domain/default pair of (com.microsoft.Excel, OfficeWebAddinDeveloperExtras) does not exist";
  const execFile: DoctorExec = async (file, args) => {
    calls.push([file, args]);
    if (file === "/usr/bin/pgrep") {
      if (options.running === "unknown") return reply(-1, "", "pgrep: cannot get process list");
      return options.running?.length ? reply(0, `${options.running.join("\n")}\n`) : reply(1);
    }
    if (file === "/usr/bin/security") {
      if (options.trust === "missing") throw new Error("spawn /usr/bin/security ENOENT");
      return options.trust ? reply(options.trust, "", "CSSMERR_TP_NOT_TRUSTED\n") : reply(0);
    }
    if (file !== "/usr/bin/defaults") throw new Error(`unexpected command ${file}`);
    const [verb, domain, key] = args;
    if (verb === "read" && domain !== EXTRAS[0])
      return options.plist?.[key!] ? reply(0, `${options.plist[key!]}\n`) : reply(1, "", absent);
    if (domain !== EXTRAS[0] || key !== EXTRAS[1]) throw new Error(`unexpected key ${key}`);
    if (verb === "read")
      return extras === "on"
        ? reply(0, "1\n")
        : extras === "off"
          ? reply(1, "", absent)
          : reply(1, "", "Could not read the preferences domain");
    if (options.writable === false) return reply(1, "", "Could not write domain");
    const was = extras;
    extras = verb === "write" ? "on" : "off";
    return verb === "delete" && was !== "on" ? reply(1, "", absent) : reply(0);
  };
  return {
    calls,
    execFile,
    // What the window helper reports about the installed app.
    getAppInfo: async () => ({
      installed: true,
      path: "/Applications/Microsoft Excel.app",
      version: "16.90",
      build: "16.90.24110120",
      isAppStore: options.appStore === true,
      runningPids: options.running === "unknown" ? [] : (options.running ?? []),
    }),
    // The commands that changed something.
    changes: () =>
      calls.filter(([file, args]) => file !== "/usr/bin/defaults" || args[0] !== "read"),
  };
}
const idle = new ProbeHub(0).status("doctor");
const deps = (
  at: Mac,
  exec: ReturnType<typeof machine> = machine(),
  overrides: Partial<DoctorDeps> = {},
): DoctorDeps =>
  systemDoctorDeps({
    stateDir: at.state,
    getAppInfo: exec.getAppInfo,
    getPermissions: async () => ({ screenRecording: true, accessibility: true }),
    probeStatus: () => idle,
    homeDir: at.home,
    applicationsDir: at.apps,
    platform: "darwin",
    execFile: exec.execFile,
    reach: async () => false,
    ...overrides,
  });
async function run(dependencies: DoctorDeps, input: DoctorRequest) {
  const result = await runDoctor(dependencies, input);
  expect(isResult(result)).toBe(true);
  return result;
}
const check = (result: DoctorResult, id: string) => {
  const found = result.checks.filter((candidate) => candidate.id === id);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const FIXES: ReadonlyArray<DoctorFixId> = [
  "inspector.enable",
  "inspector.disable",
  "sideload.add",
  "sideload.remove",
  "cache.clear",
];

// Self-signed certificates for localhost; only the validity dates matter here.
const EXPIRED_2020 = `-----BEGIN CERTIFICATE-----
MIIBXDCCAQKgAwIBAgIUS5oEtkjHA41Gv3eThcdsfHfhuW0wCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTIwMDEwMTAwMDAwMFoXDTIwMDEwMjAw
MDAwMFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEXtZ8EuBbi2yjOZkmSwqyZF6GgNvJE2VKEM3gFdXtcayF5kL9CrqwGADQ
TQixyuEW52K0Js1Ce4+lKn8ZOU2HaKMyMDAwHQYDVR0OBBYEFPetrxPga15UOQ1r
lGudfCyTXB7TMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgcT6W
qz+MCGFq2GpR+E4umeb/gbA1QIlqp9qSmkNgaxgCIQCUIifDd2N55RDRlEDzZpaa
SWNLLFP9QSOadMS1xanFCQ==
-----END CERTIFICATE-----
`;
const VALID_UNTIL_2099 = `-----BEGIN CERTIFICATE-----
MIIBXjCCAQSgAwIBAgIUOp5GWKcgNUFeCcykQyc3TtOu7QEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI0MDEwMTAwMDAwMFoYDzIwOTkxMjMx
MDAwMDAwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAASj1LozV+OM9kPapYTRKc9ASGVngqc4TShYCTvTu5oEe74UBvJBxs3d
c1G0scODBJo9iRkESmzhF1xaOIxA7w6MozIwMDAdBgNVHQ4EFgQU8yc0qvVvAroR
Yt6yxzRseNtYRYswDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiAi
VpMUdJs6jSPUu+YDJ2j+eXPghC3aQe1y3Fqo/YhogwIhAOVU4OOIsZTNxxTJl14i
GQ/uSAs4g906iYHM9Pdy8YiC
-----END CERTIFICATE-----
`;

describe("Excel add-in doctor", () => {
  it("applies only to macOS, and touches nothing elsewhere", async () => {
    const at = await mac();
    const exec = machine();
    const fail = () => {
      throw new Error("The file system was used.");
    };
    const untouched: DoctorFs = {
      readFile: fail,
      readdir: fail,
      stat: fail,
      lstat: fail,
      mkdir: fail,
      writeFile: fail,
      rename: fail,
      unlink: fail,
      rmdir: fail,
    };
    const linux = deps(at, exec, { platform: "linux", fs: untouched });
    const result = await run(linux, { action: "check", projectRoot: at.project });
    expect(result.checks.map((entry) => [entry.id, entry.status])).toEqual(
      [
        "platform",
        "excel.install",
        "excel.inspector",
        "permissions.screenRecording",
        "permissions.accessibility",
        "sideload.directory",
        "sideload.project",
        "devServer",
        "cache.webkit",
        "certs.dev",
        "probe",
      ].map((id) => [id, "na"]),
    );
    expect(check(result, "platform").summary).toBe(
      "These checks are for Excel on macOS; this computer runs linux.",
    );
    expect(result).toMatchObject({
      excel: { installed: false, runningPids: [], developerExtras: null },
      permissions: { screenRecording: null, accessibility: null },
      sideloads: [],
      projectManifests: [],
      cache: { totalBytes: null, fileCount: null, accessBlocked: false },
    });
    expect(result).not.toHaveProperty("fixResult");
    for (const fixId of FIXES)
      expect((await run(linux, { action: "fix", fixId })).fixResult).toEqual({
        fixId,
        ok: false,
        blocked: "unsupported_platform",
        message: "This fix applies to Excel on macOS.",
      });
    expect(exec.calls).toEqual([]);
    // A fix has to be named.
    await expect(runDoctor(deps(at, exec), { action: "fix" })).rejects.toMatchObject({
      reason: "invalid_command",
    });
  });

  it("describes Excel from the window helper, or from the app folder without it", async () => {
    const at = await mac();
    const helper = machine({ running: [812, 813], extras: "on" });
    const seen = await run(
      deps(at, helper, {
        getPermissions: async () => ({ screenRecording: true, accessibility: false }),
      }),
      { action: "check" },
    );
    expect(seen.excel).toEqual({
      installed: true,
      path: "/Applications/Microsoft Excel.app",
      version: "16.90",
      build: "16.90.24110120",
      isAppStore: false,
      runningPids: [812, 813],
      developerExtras: true,
    });
    expect(check(seen, "excel.install")).toEqual({
      id: "excel.install",
      title: "Excel installation",
      status: "ok",
      summary: "Excel 16.90 (16.90.24110120) from Microsoft's installer is running.",
      detail: "/Applications/Microsoft Excel.app",
    });
    expect(check(seen, "permissions.screenRecording")).toMatchObject({ status: "ok" });
    expect(check(seen, "permissions.screenRecording")).not.toHaveProperty("settingsUrl");
    expect(check(seen, "permissions.accessibility")).toMatchObject({
      status: "warn",
      summary:
        "Accessibility is not allowed. Cinderdeck needs it to click and type in the Excel window.",
      settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    });
    // The helper answered, so nothing asked the process list.
    expect(helper.calls.some(([file]) => file === "/usr/bin/pgrep")).toBe(false);

    // Without the helper: nothing installed.
    const none = machine();
    const absent = await run(deps(at, none, { getAppInfo: null, getPermissions: null }), {
      action: "check",
    });
    expect(absent.excel).toMatchObject({ installed: false, path: null, version: null });
    expect(check(absent, "excel.install")).toMatchObject({
      status: "error",
      summary: "Microsoft Excel was not found on this Mac.",
    });
    expect(check(absent, "excel.inspector")).toMatchObject({ status: "na" });
    expect(absent.permissions).toEqual({ screenRecording: null, accessibility: null });
    expect(check(absent, "permissions.screenRecording")).toMatchObject({ status: "unknown" });

    // A Mac App Store copy in the applications folder, found when the helper fails.
    const app = join(at.apps, "Microsoft Excel.app");
    await put(join(app, "Contents/_MASReceipt/receipt"), "receipt");
    const store = machine({
      running: [4242],
      plist: { CFBundleShortVersionString: "16.91", CFBundleVersion: "16.91.24111020" },
    });
    const found = await run(
      deps(at, store, {
        getAppInfo: async () => {
          throw new Error("The window helper is not running.");
        },
      }),
      { action: "check" },
    );
    expect(found.excel).toEqual({
      installed: true,
      path: app,
      version: "16.91",
      build: "16.91.24111020",
      isAppStore: true,
      runningPids: [4242],
      developerExtras: false,
    });
    expect(check(found, "excel.install").summary).toBe(
      "Excel 16.91 (16.91.24111020) from the Mac App Store is running.",
    );
    expect(check(found, "excel.inspector")).toMatchObject({ status: "warn" });
    expect(check(found, "excel.inspector")).not.toHaveProperty("fixIds");
    expect(store.calls).toContainEqual([
      "/usr/bin/defaults",
      ["read", join(app, "Contents/Info"), "CFBundleShortVersionString"],
    ]);
    expect(store.calls).toContainEqual(["/usr/bin/pgrep", ["-x", "Microsoft Excel"]]);
  });

  it("turns Web Inspector on and off through one Excel preference", async () => {
    const at = await mac();
    const exec = machine({ running: [812] });
    const before = await run(deps(at, exec), { action: "check" });
    expect(before.excel.developerExtras).toBe(false);
    expect(check(before, "excel.inspector")).toMatchObject({
      status: "warn",
      fixIds: ["inspector.enable"],
      commandHint: "defaults write com.microsoft.Excel OfficeWebAddinDeveloperExtras -bool true",
    });

    const preview = await run(deps(at, exec), {
      action: "fix",
      fixId: "inspector.enable",
      dryRun: true,
    });
    expect(preview.fixResult).toEqual({
      fixId: "inspector.enable",
      ok: true,
      message:
        "Would run: defaults write com.microsoft.Excel OfficeWebAddinDeveloperExtras -bool true",
      restartRequired: true,
      dryRun: true,
    });
    expect(preview.excel.developerExtras).toBe(false);
    expect(exec.changes()).toEqual([]);

    const enabled = await run(deps(at, exec), { action: "fix", fixId: "inspector.enable" });
    expect(enabled.fixResult).toEqual({
      fixId: "inspector.enable",
      ok: true,
      message:
        "Web Inspector is enabled for Excel add-ins. Quit and reopen Excel for it to take effect.",
      restartRequired: true,
    });
    // The result describes the machine as the fix left it.
    expect(enabled.excel.developerExtras).toBe(true);
    expect(check(enabled, "excel.inspector")).toMatchObject({
      status: "ok",
      fixIds: ["inspector.disable"],
    });

    const disabled = await run(deps(at, exec), { action: "fix", fixId: "inspector.disable" });
    expect(disabled.fixResult).toMatchObject({ ok: true, restartRequired: true });
    expect(disabled.excel.developerExtras).toBe(false);
    // Turning off what is already off is a success, not an error.
    const again = await run(deps(at, exec), { action: "fix", fixId: "inspector.disable" });
    expect(again.fixResult).toMatchObject({
      ok: true,
      message:
        "Web Inspector is disabled for Excel add-ins. Quit and reopen Excel for it to take effect.",
    });
    // Excel was never started, quit or signalled: only its one preference was written.
    expect(exec.changes()).toEqual([
      ["/usr/bin/defaults", ["write", ...EXTRAS, "-bool", "true"]],
      ["/usr/bin/defaults", ["delete", ...EXTRAS]],
      ["/usr/bin/defaults", ["delete", ...EXTRAS]],
    ]);

    // An App Store build ignores the setting, so it is not written.
    const store = machine({ appStore: true });
    const refused = await run(deps(at, store), { action: "fix", fixId: "inspector.enable" });
    expect(refused.fixResult).toMatchObject({ ok: false, blocked: "app_store" });
    expect(store.changes()).toEqual([]);

    const locked = machine({ writable: false, extras: "unreadable" });
    const failed = await run(deps(at, locked), { action: "fix", fixId: "inspector.enable" });
    expect(failed.fixResult).toEqual({
      fixId: "inspector.enable",
      ok: false,
      message: "The Excel preference could not be changed.",
    });
    expect(failed.excel.developerExtras).toBeNull();
    expect(check(failed, "excel.inspector")).toMatchObject({
      status: "unknown",
      fixIds: ["inspector.enable"],
    });
  });

  it("looks for project manifests without touching Excel's own files", async () => {
    const at = await mac();
    const exec = machine();
    await put(join(at.project, "manifest.xml"), manifest());
    const base = deps(at, exec);
    const seen: string[] = [];
    const fs = Object.fromEntries(
      Object.entries(base.fs).map(([name, call]) => [
        name,
        (...args: [string]) => {
          seen.push(String(args[0]));
          return (call as (...args: unknown[]) => unknown)(...args);
        },
      ]),
    ) as unknown as DoctorFs;
    const result = await run(
      { ...base, fs },
      {
        action: "check",
        projectOnly: true,
        projectRoot: at.project,
      },
    );
    expect(result.projectManifests.map((report) => report.file)).toEqual(["manifest.xml"]);
    expect(result.checks).toEqual([]);
    expect(exec.calls).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((path) => path.startsWith(at.home))).toEqual([]);
  });

  it("sideloads a project's manifest and keeps a record of it", async () => {
    const at = await mac();
    const exec = machine();
    const source = join(at.project, "manifest.xml");
    await put(source, manifest());
    const input = { action: "fix", fixId: "sideload.add", projectRoot: at.project } as const;

    // Excel has never run here: there is no data folder to put the manifest in.
    expect((await run(deps(at, exec), input)).fixResult).toMatchObject({
      ok: false,
      blocked: "excel_not_run",
    });
    await NodeFSP.mkdir(at.container, { recursive: true });
    // Without somewhere to record it, a sideload could never be told from the user's own.
    expect((await run(deps(at, exec, { stateDir: null }), input)).fixResult).toMatchObject({
      ok: false,
      blocked: "state_unavailable",
    });
    expect(await exists(at.wef)).toBe(false);

    const before = await run(deps(at, exec), { action: "check", projectRoot: at.project });
    expect(check(before, "sideload.directory")).toMatchObject({
      status: "warn",
      detail: at.wef,
      fixIds: ["sideload.add"],
    });
    expect(check(before, "sideload.project")).toMatchObject({
      status: "warn",
      summary: "manifest.xml is valid but not sideloaded, so Excel does not list the add-in.",
      fixIds: ["sideload.add"],
    });

    const preview = await run(deps(at, exec), { ...input, dryRun: true });
    expect(preview.fixResult).toEqual({
      fixId: "sideload.add",
      ok: true,
      entry: NAME,
      message: `Would copy manifest.xml to Excel's sideload folder as ${NAME}.`,
      restartRequired: false,
      dryRun: true,
    });
    expect(await exists(at.wef)).toBe(false);
    expect(await exists(at.ledger)).toBe(false);

    const added = await run(deps(at, exec), input);
    expect(added.fixResult).toEqual({
      fixId: "sideload.add",
      ok: true,
      entry: NAME,
      message: `Sideloaded Contoso as ${NAME}. Open Excel, then choose Insert > My Add-ins to find it.`,
      restartRequired: false,
    });
    expect(await NodeFSP.readdir(at.wef)).toEqual([NAME]);
    expect(await read(join(at.wef, NAME))).toBe(manifest());
    expect(JSON.parse(await read(at.ledger))).toMatchObject({
      version: 1,
      entries: [{ fileName: NAME, id: ID, source, sha256: sha256(manifest()) }],
    });
    expect(await NodeFSP.readdir(NodePath.dirname(at.ledger))).toEqual(["sideloads.json"]);
    expect(added.sideloads).toMatchObject([
      {
        fileName: NAME,
        path: join(at.wef, NAME),
        managedByCinderdeck: true,
        stale: false,
        report: { valid: true, id: ID, displayName: "Contoso" },
      },
    ]);
    expect(check(added, "sideload.project")).toMatchObject({
      status: "ok",
      summary: "manifest.xml is valid and sideloaded.",
    });
    expect(check(added, "sideload.directory")).toMatchObject({
      status: "ok",
      summary: "1 manifest is sideloaded.",
      fixIds: ["sideload.add", "sideload.remove"],
    });

    // The project's manifest is edited: Excel still has the old copy.
    await put(source, manifest({ name: "Contoso 2" }));
    const edited = await run(deps(at, exec), { action: "check", projectRoot: at.project });
    expect(edited.sideloads).toMatchObject([{ stale: true, report: { displayName: "Contoso" } }]);
    expect(check(edited, "sideload.directory")).toMatchObject({
      status: "warn",
      summary: "1 manifest is sideloaded; at least one is out of date with its project.",
    });
    // Sideloading again refreshes the same file, and a running Excel has to be restarted.
    const refreshed = await run(deps(at, machine({ running: [812] })), input);
    expect(refreshed.fixResult).toEqual({
      fixId: "sideload.add",
      ok: true,
      entry: NAME,
      message: `Sideloaded Contoso 2 as ${NAME}. Quit and reopen Excel, then choose Insert > My Add-ins to find it.`,
      restartRequired: true,
    });
    expect(await NodeFSP.readdir(at.wef)).toEqual([NAME]);
    expect(refreshed.sideloads).toMatchObject([
      { stale: false, report: { displayName: "Contoso 2" } },
    ]);
    expect(JSON.parse(await read(at.ledger)).entries).toHaveLength(1);
    // The project's manifest is deleted: the sideloaded copy is an orphan.
    await NodeFSP.rm(source);
    const orphaned = await run(deps(at, exec), { action: "check" });
    expect(orphaned.sideloads).toMatchObject([{ managedByCinderdeck: true, stale: true }]);
    expect(exec.changes()).toEqual([]);
  });

  it("leaves unrelated files and manually edited sideloads alone", async () => {
    const at = await mac();
    const d = deps(at, machine());
    const source = join(at.project, "manifest.xml");
    const dest = join(at.wef, NAME);
    await put(source, manifest());
    const add = (replace = false) =>
      run(d, { action: "fix", fixId: "sideload.add", manifestPath: source, replace });
    await put(dest, "another file");
    expect((await add()).fixResult).toMatchObject({ blocked: "exists" });
    expect(await read(dest)).toBe("another file");
    expect((await add(true)).fixResult?.ok).toBe(true);
    const edited = manifest({ name: "Edited outside Cinderdeck" });
    await put(dest, edited);
    expect((await add()).fixResult).toMatchObject({ blocked: "exists" });
    expect(
      (await run(d, { action: "fix", fixId: "sideload.remove", entry: NAME })).fixResult,
    ).toMatchObject({ blocked: "not_managed" });
    expect(await read(dest)).toBe(edited);
  });

  it("removes only the manifests it sideloaded", async () => {
    const at = await mac();
    const exec = machine();
    const outside = join(at.home, "Documents/manifest.xml");
    const theirs = manifest({ id: "9f3c2f0e-7f3b-4c8e-9d43-2f1b7c1a0001", name: "Fabrikam" });
    await put(join(at.wef, "theirs.xml"), theirs);
    await put(join(at.wef, "notes.txt"), "not a manifest");
    await put(outside, manifest({ id: "9f3c2f0e-7f3b-4c8e-9d43-2f1b7c1a0002" }));
    await NodeFSP.symlink(outside, join(at.wef, "link.xml"));
    await put(join(at.project, "manifest.xml"), manifest());
    await run(deps(at, exec), { action: "fix", fixId: "sideload.add", projectRoot: at.project });
    const listed = [NAME, "link.xml", "notes.txt", "theirs.xml"];
    expect(await NodeFSP.readdir(at.wef)).toEqual(listed);
    const remove = async (entry?: string, dryRun = false) =>
      (
        await run(deps(at, exec), {
          action: "fix",
          fixId: "sideload.remove",
          ...(entry === undefined ? {} : { entry }),
          ...(dryRun ? { dryRun } : {}),
        })
      ).fixResult;

    expect(await remove("theirs.xml")).toEqual({
      fixId: "sideload.remove",
      ok: false,
      blocked: "not_managed",
      entry: "theirs.xml",
      message:
        "theirs.xml was not sideloaded by Cinderdeck, so it is left alone. Remove it yourself if it is no longer wanted.",
    });
    // Links are not manifests in the folder, so there is nothing to remove through one.
    expect(await remove("link.xml")).toMatchObject({ ok: false, blocked: "not_found" });
    expect(await remove("missing.xml")).toMatchObject({ ok: false, blocked: "not_found" });
    for (const entry of [
      undefined,
      "../wef/theirs.xml",
      "sub/theirs.xml",
      "notes.txt",
      "x".repeat(230),
    ])
      expect(await remove(entry)).toMatchObject({ ok: false, blocked: "entry_required" });
    expect(await NodeFSP.readdir(at.wef)).toEqual(listed);

    expect(await remove(NAME, true)).toEqual({
      fixId: "sideload.remove",
      ok: true,
      entry: NAME,
      removedFiles: 1,
      freedBytes: Buffer.byteLength(manifest()),
      message: `Would remove ${NAME} from Excel's sideload folder.`,
      restartRequired: false,
      dryRun: true,
    });
    expect(await NodeFSP.readdir(at.wef)).toEqual(listed);
    const removed = await run(deps(at, exec), {
      action: "fix",
      fixId: "sideload.remove",
      entry: NAME,
    });
    expect(removed.fixResult).toEqual({
      fixId: "sideload.remove",
      ok: true,
      entry: NAME,
      removedFiles: 1,
      freedBytes: Buffer.byteLength(manifest()),
      message: `Removed ${NAME}.`,
      restartRequired: false,
    });
    expect(await NodeFSP.readdir(at.wef)).toEqual(listed.slice(1));
    expect(removed.sideloads.map((entry) => [entry.fileName, entry.managedByCinderdeck])).toEqual([
      ["theirs.xml", false],
    ]);
    expect(removed.sideloads[0]).not.toHaveProperty("stale");
    expect(JSON.parse(await read(at.ledger)).entries).toEqual([]);
    expect(await read(join(at.wef, "theirs.xml"))).toBe(theirs);
    expect(await exists(outside)).toBe(true);
    expect(await exists(join(at.project, "manifest.xml"))).toBe(true);
    expect(await remove(NAME)).toMatchObject({ ok: false, blocked: "not_found" });
  });

  it("does not overwrite a manifest someone else sideloaded unless asked", async () => {
    const at = await mac();
    const exec = machine();
    const old = manifest({ id: ID.toUpperCase(), name: "Old copy" });
    const source = join(at.project, "addin/manifest.xml");
    await put(join(at.wef, "manifest.xml"), old);
    await put(source, manifest());
    const add = (extra: Partial<DoctorRequest> = {}) =>
      run(deps(at, exec), { action: "fix", fixId: "sideload.add", manifestPath: source, ...extra });

    expect((await add()).fixResult).toEqual({
      fixId: "sideload.add",
      ok: false,
      blocked: "exists",
      entry: "manifest.xml",
      message:
        "manifest.xml already sideloads this add-in id and was not added by Cinderdeck. Pass replace to overwrite it.",
    });
    expect(await read(join(at.wef, "manifest.xml"))).toBe(old);
    expect(await exists(at.ledger)).toBe(false);

    // Replacing keeps the one file Excel already knows, rather than adding a duplicate.
    const replaced = await add({ replace: true });
    expect(replaced.fixResult).toMatchObject({ ok: true, entry: "manifest.xml" });
    expect(await NodeFSP.readdir(at.wef)).toEqual(["manifest.xml"]);
    expect(await read(join(at.wef, "manifest.xml"))).toBe(manifest());
    expect(replaced.sideloads).toMatchObject([
      { fileName: "manifest.xml", managedByCinderdeck: true, stale: false },
    ]);
    // Having been taken over, it can be removed again.
    const removed = await run(deps(at, exec), {
      action: "fix",
      fixId: "sideload.remove",
      entry: "manifest.xml",
    });
    expect(removed.fixResult).toMatchObject({ ok: true, removedFiles: 1 });
    expect(await NodeFSP.readdir(at.wef)).toEqual([]);
  });

  it("refuses manifests Excel would not load and locations that are links", async () => {
    const at = await mac();
    const exec = machine();
    await NodeFSP.mkdir(at.container, { recursive: true });
    const add = async (input: Partial<DoctorRequest>) =>
      (await run(deps(at, exec), { action: "fix", fixId: "sideload.add", ...input })).fixResult;
    const good = join(at.project, "manifest.xml");
    await put(good, manifest());

    expect(await add({})).toMatchObject({ ok: false, blocked: "manifest_required" });
    // A relative path means nothing without a project to resolve it in.
    expect(await add({ manifestPath: "manifest.xml" })).toMatchObject({
      blocked: "manifest_required",
    });
    expect(await add({ manifestPath: "manifest.xml", projectRoot: "project" })).toMatchObject({
      blocked: "manifest_required",
    });
    expect(
      await add({ manifestPath: "manifest.xml", projectRoot: at.project, dryRun: true }),
    ).toMatchObject({ ok: true, entry: NAME });
    // Two candidates: the caller has to choose.
    await put(join(at.project, "manifest.prod.xml"), manifest({ source: "https://contoso.com/a" }));
    expect(await add({ projectRoot: at.project })).toMatchObject({ blocked: "manifest_required" });

    const broken = join(at.project, "broken.xml");
    await put(broken, manifest().replace(`<Id>${ID}</Id>`, ""));
    const invalid = await add({ manifestPath: broken });
    expect(invalid).toMatchObject({ ok: false, blocked: "invalid_manifest" });
    expect(invalid?.message).toContain("The manifest has problems Excel would reject: ");
    expect(await add({ manifestPath: join(at.project, "absent.xml") })).toMatchObject({
      blocked: "invalid_manifest",
      message: "The manifest has problems Excel would reject: The manifest could not be read.",
    });
    const huge = join(at.project, "huge.xml");
    await put(huge, `${manifest()}<!--${"x".repeat(1_000_000)}-->`);
    expect(await add({ manifestPath: huge })).toMatchObject({
      blocked: "invalid_manifest",
      message:
        "The manifest has problems Excel would reject: The manifest is not a file under 1 MB.",
    });
    const unified = join(at.project, "manifest.json");
    await put(unified, JSON.stringify({ id: ID, version: "1.0.0", name: { short: "Contoso" } }));
    expect(await add({ manifestPath: unified })).toMatchObject({
      ok: false,
      blocked: "unsupported_manifest",
    });
    expect(await exists(at.wef)).toBe(false);

    // The file Excel would read is a link to somewhere else.
    const elsewhere = join(at.home, "Documents/target.xml");
    await put(elsewhere, "keep");
    await NodeFSP.mkdir(at.wef, { recursive: true });
    await NodeFSP.symlink(elsewhere, join(at.wef, NAME));
    expect(await add({ manifestPath: good })).toMatchObject({ ok: false, blocked: "unsafe_path" });
    expect(await read(elsewhere)).toBe("keep");
    // The whole sideload folder is a link to somewhere else.
    await NodeFSP.rm(at.wef, { recursive: true });
    const folder = join(at.home, "Documents/folder");
    await NodeFSP.mkdir(folder);
    await NodeFSP.symlink(folder, at.wef);
    expect(await add({ manifestPath: good })).toMatchObject({ ok: false, blocked: "unsafe_path" });
    expect(await NodeFSP.readdir(folder)).toEqual([]);
    expect(await exists(at.ledger)).toBe(false);
    expect(exec.changes()).toEqual([]);
  });

  it("reports the project's manifests and whether their dev server is running", async () => {
    const at = await mac();
    const exec = machine();
    const asked: Array<[string, number]> = [];
    const checked = async (projectRoot: string | undefined, up = false) =>
      run(
        deps(at, exec, {
          reach: async (host, port) => {
            asked.push([host, port]);
            return up;
          },
        }),
        { action: "check", ...(projectRoot === undefined ? {} : { projectRoot }) },
      );

    const without = await checked(undefined);
    expect(check(without, "sideload.project")).toMatchObject({ status: "na" });
    expect(check(without, "devServer")).toMatchObject({ status: "na" });
    expect(check(await checked("project"), "sideload.project")).toMatchObject({
      status: "error",
      summary: "projectRoot must be an absolute path.",
    });
    expect(check(await checked(join(at.root, "absent")), "sideload.project")).toMatchObject({
      status: "error",
      summary: "The project folder could not be read.",
    });
    await put(join(at.project, "notes.xml"), "<notes/>");
    const empty = await checked(at.project);
    expect(empty.projectManifests).toEqual([]);
    expect(check(empty, "sideload.project")).toMatchObject({
      status: "warn",
      summary: "No manifest*.xml or manifest*.json was found at the project root.",
    });
    expect(check(empty, "devServer")).toMatchObject({
      status: "na",
      summary: "No project manifest names a source location to check.",
    });
    expect(asked).toEqual([]);

    await put(join(at.project, "manifest.xml"), manifest());
    await put(
      join(at.project, "manifest.prod.xml"),
      manifest({ source: "https://addin.contoso.com/taskpane.html" }),
    );
    const down = await checked(at.project);
    expect(down.projectManifests.map((report) => [report.file, report.valid])).toEqual([
      ["manifest.prod.xml", true],
      ["manifest.xml", true],
    ]);
    expect(check(down, "devServer")).toEqual({
      id: "devServer",
      title: "Development server",
      status: "warn",
      summary:
        "Nothing is accepting connections at https://localhost:3000, where manifest.xml loads the add-in from. Excel shows an empty or failed task pane until the dev server runs.",
      commandHint: "npm run dev-server",
    });
    expect(check(await checked(at.project, true), "devServer")).toEqual({
      id: "devServer",
      title: "Development server",
      status: "ok",
      summary:
        "https://localhost:3000 is accepting connections, so Excel can load manifest.xml's pages.",
    });
    expect(asked).toEqual([
      ["localhost", 3000],
      ["localhost", 3000],
    ]);

    // Only this Mac is ever contacted: a hosted add-in, or a look-alike name, is not.
    asked.length = 0;
    await NodeFSP.rm(join(at.project, "manifest.xml"));
    for (const source of [
      "https://addin.contoso.com/taskpane.html",
      "https://localhost.contoso.com:3000/taskpane.html",
      "https://127.0.0.1.contoso.com/taskpane.html",
    ]) {
      await put(join(at.project, "manifest.prod.xml"), manifest({ source }));
      expect(check(await checked(at.project, true), "devServer")).toMatchObject({
        status: "na",
        summary: "The project manifest does not load the add-in from a server on this Mac.",
      });
    }
    expect(asked).toEqual([]);
    for (const [source, target] of [
      ["https://127.0.0.1/taskpane.html", ["127.0.0.1", 443]],
      ["https://[::1]:3443/taskpane.html", ["::1", 3443]],
    ] as const) {
      await put(join(at.project, "manifest.prod.xml"), manifest({ source }));
      await checked(at.project, true);
      expect(asked.pop()).toEqual(target);
    }

    // A manifest Excel would reject is an error, with the reason.
    await put(
      join(at.project, "manifest.xml"),
      manifest().replace("<Version>1.0.0.0</Version>", ""),
    );
    const invalid = check(await checked(at.project), "sideload.project");
    expect(invalid.status).toBe("error");
    expect(invalid.summary).toContain("manifest.xml has problems that stop Excel loading it: ");
  });

  it("clears only Excel's add-in caches, and only while Excel is closed", async () => {
    const at = await mac();
    const cached = {
      "Library/Containers/com.microsoft.Excel/Data/Library/Caches/com.microsoft.Excel/Cache.db":
        "x".repeat(3000),
      "Library/Containers/com.microsoft.Excel/Data/Library/Caches/WebKit/NetworkCache/Version 16/Records/a/b-blob":
        "y".repeat(500),
      "Library/Containers/com.microsoft.Excel/Data/Library/Application Support/Microsoft/Office/16.0/Wef/AppCommands/cache.json":
        "{}",
      "Library/Containers/com.Microsoft.OsfWebHost/Data/Library/WebKit/WebsiteData/LocalStorage/https_localhost_3000.localstorage":
        "z".repeat(40),
    };
    const kept = {
      "Documents/report.txt": "the user's own file",
      "Library/Caches/com.apple.Safari/Cache.db": "another app's cache",
      "Library/Containers/com.Microsoft.OsfWebHost/Data/Documents/wef/also.xml": manifest(),
      "Library/Containers/com.microsoft.Excel/Data/Documents/Budget.xlsx": "a workbook",
      "Library/Containers/com.microsoft.Excel/Data/Documents/wef/manifest.xml": manifest(),
      "Library/Containers/com.microsoft.Excel/Data/Library/Application Support/Microsoft/Office/16.0/Licenses/license.dat":
        "license",
      "Library/Containers/com.microsoft.Excel/Data/Library/Preferences/com.microsoft.Excel.plist":
        "preferences",
      "Library/Containers/com.microsoft.Word/Data/Library/Caches/Cache.db": "Word's cache",
    };
    for (const [path, content] of Object.entries({ ...cached, ...kept }))
      await put(join(at.home, path), content);
    // A link inside a cache folder that leads to the user's documents.
    const link = "Library/Containers/com.microsoft.Excel/Data/Library/Caches/link";
    await NodeFSP.symlink(join(at.home, "Documents"), join(at.home, link));
    const everything = [...Object.keys(cached), ...Object.keys(kept), `${link} ->`].toSorted();
    expect(await tree(at.home)).toEqual(everything);

    const before = await run(deps(at), { action: "check" });
    expect(before.cache).toEqual({ totalBytes: 3542, fileCount: 4, accessBlocked: false });
    expect(check(before, "cache.webkit")).toMatchObject({
      status: "ok",
      summary:
        "Excel's add-in caches hold 4 files (4 KB). Clear them if Excel keeps showing an old manifest or old add-in files.",
      fixIds: ["cache.clear"],
    });
    const clear = { action: "fix", fixId: "cache.clear" } as const;

    // Excel holds these files open while it runs, and is never quit to get at them.
    const open = machine({ running: [812] });
    expect((await run(deps(at, open), clear)).fixResult).toEqual({
      fixId: "cache.clear",
      ok: false,
      blocked: "excel_running",
      message: "Excel is running and holds these caches open. Quit Excel, then clear the cache.",
    });
    // Not knowing whether Excel runs is treated the same way.
    const unknown = machine({ running: "unknown" });
    expect((await run(deps(at, unknown, { getAppInfo: null }), clear)).fixResult).toMatchObject({
      ok: false,
      blocked: "excel_state_unknown",
    });
    expect((await run(deps(at), { ...clear, dryRun: true })).fixResult).toEqual({
      fixId: "cache.clear",
      ok: true,
      removedFiles: 4,
      freedBytes: 3542,
      message: "Would remove 4 cached files (4 KB). Sideloaded manifests were not touched.",
      dryRun: true,
    });
    expect(await tree(at.home)).toEqual(everything);
    expect(open.changes().concat(unknown.changes())).toEqual([
      ["/usr/bin/pgrep", ["-x", "Microsoft Excel"]],
    ]);

    // With the helper gone, the process list still says Excel is closed.
    const closed = machine();
    const cleared = await run(deps(at, closed, { getAppInfo: null }), clear);
    expect(cleared.fixResult).toEqual({
      fixId: "cache.clear",
      ok: true,
      removedFiles: 4,
      freedBytes: 3542,
      message: "Removed 4 cached files (4 KB). Sideloaded manifests were not touched.",
    });
    expect(await tree(at.home)).toEqual([...Object.keys(kept), `${link} ->`].toSorted());
    for (const [path, content] of Object.entries(kept))
      expect(await read(join(at.home, path))).toBe(content);
    // The cache folders themselves stay; the folders emptied inside them go.
    expect(await NodeFSP.readdir(join(at.container, "Library/Caches"))).toEqual(["link"]);
    expect(
      await NodeFSP.readdir(
        join(at.container, "Library/Application Support/Microsoft/Office/16.0/Wef"),
      ),
    ).toEqual([]);
    expect(await NodeFSP.readdir(at.web)).toEqual(["Documents"]);
    expect(cleared.cache).toEqual({ totalBytes: 0, fileCount: 0, accessBlocked: false });
    expect(check(cleared, "cache.webkit")).toMatchObject({
      status: "ok",
      summary: "Excel's add-in caches are empty.",
    });
    expect(check(cleared, "cache.webkit")).not.toHaveProperty("fixIds");
    expect(closed.changes()).toEqual([
      ["/usr/bin/pgrep", ["-x", "Microsoft Excel"]],
      ["/usr/bin/pgrep", ["-x", "Microsoft Excel"]],
    ]);

    // A cache folder that is itself a link is not entered at all.
    const other = await mac();
    await put(join(other.home, "Documents/report.txt"), "the user's own file");
    await NodeFSP.mkdir(join(other.container, "Library"), { recursive: true });
    await NodeFSP.symlink(join(other.home, "Documents"), join(other.container, "Library/Caches"));
    const linked = await run(deps(other), clear);
    expect(linked.fixResult).toMatchObject({ ok: true, removedFiles: 0, freedBytes: 0 });
    expect(await read(join(other.home, "Documents/report.txt"))).toBe("the user's own file");
  });

  it("says when macOS blocks access to Excel's folders", async () => {
    const at = await mac();
    await put(join(at.wef, "manifest.xml"), manifest());
    await put(join(at.container, "Library/Caches/Cache.db"), "cache");
    const guarded = (path: unknown) => String(path).startsWith(join(at.home, "Library/Containers"));
    const denied = () =>
      Promise.reject(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
    const fs: DoctorFs = {
      ...NodeFSP,
      readdir: ((...args: Parameters<typeof NodeFSP.readdir>) =>
        guarded(args[0]) ? denied() : NodeFSP.readdir(...args)) as typeof NodeFSP.readdir,
      lstat: ((...args: Parameters<typeof NodeFSP.lstat>) =>
        guarded(args[0]) ? denied() : NodeFSP.lstat(...args)) as typeof NodeFSP.lstat,
      stat: ((...args: Parameters<typeof NodeFSP.stat>) =>
        guarded(args[0]) ? denied() : NodeFSP.stat(...args)) as typeof NodeFSP.stat,
    };
    const result = await run(deps(at, machine(), { fs }), { action: "check" });
    expect(result.sideloads).toEqual([]);
    expect(check(result, "sideload.directory")).toMatchObject({
      status: "unknown",
      settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles",
    });
    expect(result.cache).toEqual({ totalBytes: null, fileCount: null, accessBlocked: true });
    expect(check(result, "cache.webkit")).toMatchObject({
      status: "unknown",
      summary: "macOS blocked access to Excel's cache folders.",
    });
    const cleared = await run(deps(at, machine(), { fs }), { action: "fix", fixId: "cache.clear" });
    expect(cleared.fixResult).toEqual({
      fixId: "cache.clear",
      ok: false,
      blocked: "access_blocked",
      removedFiles: 0,
      freedBytes: 0,
      message: "macOS blocked access to Excel's cache folders, so nothing was removed.",
    });
    expect(await exists(join(at.container, "Library/Caches/Cache.db"))).toBe(true);
  });

  it("reports the development certificate's expiry and trust", async () => {
    const at = await mac();
    const certificate = join(at.home, ".office-addin-dev-certs/localhost.crt");
    const install = "npx office-addin-dev-certs install";
    const certs = async (exec = machine()) =>
      check(await run(deps(at, exec), { action: "check" }), "certs.dev");

    expect(await certs()).toMatchObject({ status: "unknown", commandHint: install });
    await put(certificate, "-----BEGIN CERTIFICATE-----\nnot a certificate\n");
    expect(await certs()).toMatchObject({
      status: "error",
      summary: "The development certificate could not be read. Reinstall it.",
      commandHint: install,
    });

    await put(certificate, EXPIRED_2020);
    const lapsed = machine();
    const expired = await certs(lapsed);
    expect(expired).toMatchObject({ status: "error", commandHint: install });
    expect(expired.summary).toMatch(
      /^The development certificate expired \d{4,} days ago, so Excel refuses the add-in\.$/,
    );
    // An expired certificate is not worth asking the keychain about.
    expect(lapsed.calls.some(([file]) => file === "/usr/bin/security")).toBe(false);

    await put(certificate, VALID_UNTIL_2099);
    const trusting = machine();
    const trusted = await certs(trusting);
    expect(trusted.status).toBe("ok");
    expect(trusted.summary).toMatch(
      /^The development certificate is trusted and valid for \d+ more days\.$/,
    );
    expect(trusted).not.toHaveProperty("commandHint");
    expect(trusting.changes()).toEqual([
      [
        "/usr/bin/security",
        ["verify-cert", "-c", certificate, "-p", "ssl", "-s", "localhost", "-L"],
      ],
    ]);
    expect(await certs(machine({ trust: 1 }))).toEqual({
      id: "certs.dev",
      title: "Development HTTPS certificate",
      status: "warn",
      summary: "The development certificate is present but this Mac does not trust it.",
      detail: "CSSMERR_TP_NOT_TRUSTED",
      commandHint: install,
    });
    const unverified = await certs(machine({ trust: "missing" }));
    expect(unverified.status).toBe("warn");
    expect(unverified.summary).toMatch(/its trust could not be verified\.$/);
  });

  it("reports whether an add-in page is connected to the probe", async () => {
    const at = await mac();
    const page: ProbeClient = {
      id: "client-0001-page",
      page: "https://localhost:3000/taskpane.html",
      title: "Contoso",
      office: "Excel Mac 16.90",
      connected: true,
      firstSeen: 1000,
      lastSeen: 2000,
      pendingSyncs: 0,
      pendingRequests: 0,
      loadedAfterMs: null,
      droppedEvents: 0,
    };
    const probe = async (status: ReturnType<DoctorDeps["probeStatus"]>) =>
      check(
        await run(deps(at, machine(), { probeStatus: () => status }), { action: "check" }),
        "probe",
      );
    expect(await probe(idle)).toMatchObject({
      status: "warn",
      summary: "The probe listener has not started. Arm the probe or check its status to start it.",
    });
    expect(await probe({ ...idle, listening: true })).toMatchObject({
      status: "warn",
      summary:
        "No add-in page is connected. Install the probe hook, start the dev server and open the task pane.",
    });
    expect(
      await probe({ ...idle, unavailable: "Port 47823 is already in use by another program." }),
    ).toMatchObject({
      status: "error",
      summary: "Port 47823 is already in use by another program.",
    });
    expect(
      await probe({ ...idle, listening: true, clients: [{ ...page, commands: true }] }),
    ).toMatchObject({
      status: "ok",
      summary: "1 add-in page is connected and accepting commands.",
    });
    expect(
      await probe({
        ...idle,
        listening: true,
        clients: [page, { ...page, id: "client-0002-page" }, { ...page, connected: false }],
      }),
    ).toMatchObject({ status: "ok", summary: "2 add-in pages are connected." });
    // A page that has gone away does not count as connected.
    expect(
      await probe({ ...idle, listening: true, clients: [{ ...page, connected: false }] }),
    ).toMatchObject({ status: "warn" });
  });
});
