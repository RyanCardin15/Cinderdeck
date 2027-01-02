// oxlint-disable effecttsgo/node-builtin-import -- Setup tests load actual temporary project configurations and verify JSON patches.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ProbeSetup } from "@t3tools/contracts/excel";
import { applySetup, detectProbeSetup, removeSetup } from "./ExcelProbeSetup.ts";

const PORT = 47823;
const isSetup = Schema.is(ProbeSetup);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await NodeFSP.rm(root, { recursive: true, force: true });
});
// A disposable project holding the given files.
async function project(files: Record<string, string>) {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "addin-setup-")),
  );
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const path = NodePath.join(root, relative);
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, content);
  }
  return root;
}
const read = (root: string, relative: string) =>
  NodeFSP.readFile(NodePath.join(root, relative), "utf8");
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
// Every file under the project, with its content: what "nothing was written" means.
async function contents(root: string, directory = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await NodeFSP.readdir(NodePath.join(root, directory), {
    withFileTypes: true,
  })) {
    const relative = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(found, await contents(root, relative));
    else if (entry.isFile()) found[relative] = await read(root, relative);
  }
  return found;
}
// Runs a CommonJS dev-server configuration and returns what it exports.
function evaluate(source: string, env: Record<string, string> = {}) {
  const module = { exports: {} as Record<string, any> };
  new Function("module", "process", "require", source)(module, { env }, () => ({}));
  return module.exports;
}

const PACKAGE = '{"devDependencies":{"webpack":"^5.90.0","webpack-dev-server":"5.0.4"}}';
const WEBPACK = `/* eslint-disable no-undef */
// A comment that mentions devServer: { and proxy: [ must not be mistaken for code.
const note = "devServer: { proxy: [";

module.exports = {
  entry: {
    taskpane: ["./src/taskpane/taskpane.js", "./src/taskpane/taskpane.html"],
    commands: "./src/commands/commands.js",
  },
  devServer: {
    port: 3000,
    headers: { "Access-Control-Allow-Origin": "*" },
  },
};
`;
const ENTRY = `"use strict";
/* Entry of the task pane. */
import { run } from "./run";
import {
  first,
  second,
} from "./helpers";
import "./taskpane.css";

Office.onReady(() => run(first, second));
`;
const yeoman = () =>
  project({
    "package.json": PACKAGE,
    "webpack.config.js": WEBPACK,
    "src/taskpane/taskpane.js": ENTRY,
    "src/commands/commands.js": "Office.onReady(() => {});\n",
  });

describe("Excel probe project setup", () => {
  it("detects a Yeoman Office webpack project and whether the hook is installed", async () => {
    const root = await project({
      "package.json":
        '{"devDependencies":{"webpack-dev-server":"^5.0.0","office-addin-debugging":"^5.0.0"}}',
      "webpack.config.js":
        'module.exports = { entry: { taskpane: ["./src/taskpane/taskpane.ts", "./src/taskpane/taskpane.html"] }, devServer: { port: 3000 } };',
      "src/taskpane/taskpane.ts": "Office.onReady(() => {});",
      "manifest.xml": "<OfficeApp/>",
    });
    const before = await contents(root);
    const fresh = await detectProbeSetup(root, PORT);
    expect(isSetup(fresh)).toBe(true);
    expect(fresh).toMatchObject({
      projectRoot: root,
      bundler: "webpack",
      framework: "webpack",
      frameworkVersion: "5.0.0",
      configFile: "webpack.config.js",
      entryFiles: ["src/taskpane/taskpane.ts"],
      manifests: ["manifest.xml"],
      proxyConfigured: false,
      loaderInstalled: false,
    });
    expect(fresh.proxySnippet).toContain('context: ["/__cinderdeck"]');
    expect(fresh.loaderSnippet).toContain('process.env.NODE_ENV !== "production"');
    expect(fresh.patches?.map((patch) => [patch.id, patch.kind, patch.applied])).toEqual([
      ["proxy:webpack.config.js", "proxy", false],
      ["loader:src/taskpane/taskpane.ts", "loader", false],
    ]);
    expect(fresh.patches![0]).toMatchObject({
      file: "webpack.config.js",
      beforeSha256: sha256(before["webpack.config.js"]!),
    });
    expect(fresh.patches![0]!.diff).toContain(
      "--- a/webpack.config.js\n+++ b/webpack.config.js\n@@",
    );
    expect(fresh.patches![0]!.diff).toContain("+  /* cinderdeck-probe:start */");
    // The manifest's problems are reported with the setup.
    expect(fresh.manifestReports).toMatchObject([{ file: "manifest.xml", valid: false }]);
    expect(fresh.warnings?.join(" ")).toContain("manifest.xml has");
    // Inspecting changes nothing.
    expect(await contents(root)).toEqual(before);

    // A comment that mentions the proxy is not a proxy; a hand-added loader is a loader.
    await NodeFSP.appendFile(NodePath.join(root, "webpack.config.js"), "\n// /__cinderdeck proxy");
    await NodeFSP.writeFile(
      NodePath.join(root, "src/taskpane/taskpane.ts"),
      `${fresh.loaderSnippet}\nOffice.onReady(() => {});`,
    );
    const manual = await detectProbeSetup(root, PORT);
    expect(manual).toMatchObject({ proxyConfigured: false, loaderInstalled: true });
    expect(manual.patches?.map((patch) => patch.id)).toEqual(["proxy:webpack.config.js"]);
    await expect(detectProbeSetup("relative/path", PORT)).rejects.toBeTruthy();
    await expect(detectProbeSetup(NodePath.join(root, "missing"), PORT)).rejects.toBeTruthy();
  });

  it("applies the edits where they belong and removes them byte for byte", async () => {
    const root = await yeoman();
    const before = await contents(root);
    const { setup, applied } = await applySetup(root, PORT);
    expect(applied.map((patch) => [patch.id, patch.applied])).toEqual([
      ["proxy:webpack.config.js", true],
      ["loader:src/taskpane/taskpane.js", true],
    ]);
    expect(setup).toMatchObject({ proxyConfigured: true, loaderInstalled: true });
    expect(isSetup(setup)).toBe(true);
    const stale = await detectProbeSetup(root, PORT + 1);
    expect(stale.proxyConfigured).toBe(false);
    expect(stale.warnings?.join(" ")).toContain("47824");
    // Installed edits are listed so they can be removed.
    expect(setup.patches?.map((patch) => [patch.id, patch.applied])).toEqual([
      ["proxy:webpack.config.js", true],
      ["loader:src/taskpane/taskpane.js", true],
    ]);

    // The configuration still runs, with the proxy added to the real devServer block.
    const config = await read(root, "webpack.config.js");
    expect(evaluate(config).devServer).toEqual({
      proxy: [
        {
          context: ["/__cinderdeck"],
          target: "http://127.0.0.1:47823",
          changeOrigin: true,
          xfwd: true,
          logLevel: "silent",
        },
      ],
      port: 3000,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
    expect(
      evaluate(config, { CINDERDECK_EXCEL_PROBE_PORT: "50123" }).devServer.proxy[0].target,
    ).toBe("http://127.0.0.1:50123");
    expect(config).toContain("  devServer: {\n    /* cinderdeck-probe:start */\n    proxy: [");

    // The loader follows the directive and every import, and precedes the first statement.
    const entry = await read(root, "src/taskpane/taskpane.js");
    const order = [
      '"use strict";',
      'import "./taskpane.css";\n/* cinderdeck-probe:start */\n// Cinderdeck Excel performance probe',
      'probe.src = "/__cinderdeck/excel-probe.js";',
      "/* cinderdeck-probe:end */\n\nOffice.onReady(",
    ].map((piece) => entry.indexOf(piece));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    // Function files have no page of their own to profile.
    expect(await read(root, "src/commands/commands.js")).toBe(before["src/commands/commands.js"]);
    expect(Object.keys(await contents(root)).toSorted()).toEqual(Object.keys(before).toSorted());

    // Applying again finds nothing left to do.
    const during = await contents(root);
    expect((await applySetup(root, PORT)).applied).toEqual([]);
    expect(await contents(root)).toEqual(during);

    const removed = await removeSetup(root, PORT);
    expect(removed.applied.map((patch) => [patch.id, patch.applied])).toEqual([
      ["proxy:webpack.config.js", false],
      ["loader:src/taskpane/taskpane.js", false],
    ]);
    expect(removed.setup).toMatchObject({ proxyConfigured: false, loaderInstalled: false });
    expect(await contents(root)).toEqual(before);
  });

  it("restores CRLF, tab-indented and newline-less files exactly", async () => {
    const config = "module.exports = {\r\n\tdevServer: {\r\n\t\tport: 3000\r\n\t}\r\n}";
    const entry = 'import "./a";';
    const root = await project({
      "package.json": PACKAGE,
      "webpack.config.js": config,
      "src/taskpane/taskpane.ts": entry,
      "src/taskpane/index.ts": "#!/usr/bin/env node\r\n'use client'\r\nOffice.onReady();\r\n",
      "src/index.ts": "",
    });
    const before = await contents(root);
    const { applied } = await applySetup(root, PORT);
    expect(applied).toHaveLength(4);
    const patched = await read(root, "webpack.config.js");
    // The file keeps its own line endings and indentation.
    expect(patched).toContain("\tdevServer: {\r\n\t\t/* cinderdeck-probe:start */\r\n\t\tproxy: [");
    expect(patched.replaceAll("\r\n", "")).not.toContain("\n");
    expect(evaluate(patched).devServer.proxy).toHaveLength(1);
    expect(await read(root, "src/taskpane/taskpane.ts")).toMatch(
      /^import "\.\/a";\n\/\* cinderdeck-probe:start \*\/\n[\s\S]+\/\* cinderdeck-probe:end \*\/$/,
    );
    expect(await read(root, "src/taskpane/index.ts")).toMatch(
      /^#!\/usr\/bin\/env node\r\n'use client'\r\n\/\* cinderdeck-probe:start \*\/\r\n/,
    );
    expect(await read(root, "src/index.ts")).toMatch(/^\/\* cinderdeck-probe:start \*\/\n/);
    await removeSetup(root, PORT);
    expect(await contents(root)).toEqual(before);
  });

  it("extends an existing proxy and leaves alone what it cannot edit safely", async () => {
    const config = (devServer: string) => `module.exports = {\n  devServer: ${devServer},\n};\n`;
    const array = await project({
      "package.json": PACKAGE,
      "webpack.config.js": config(
        '{\n    proxy: [\n      { context: ["/api"], target: "http://localhost:5000" },\n    ],\n  }',
      ),
    });
    await applySetup(array, PORT);
    const merged = evaluate(await read(array, "webpack.config.js")).devServer.proxy;
    expect(merged.map((rule: { context: string[] }) => rule.context[0])).toEqual([
      "/__cinderdeck",
      "/api",
    ]);

    const object = await project({
      "package.json": PACKAGE,
      "webpack.config.js": config('{ proxy: { "/api": "http://localhost:5000" } }'),
    });
    await applySetup(object, PORT);
    expect(evaluate(await read(object, "webpack.config.js")).devServer.proxy).toEqual({
      "/__cinderdeck": {
        target: "http://127.0.0.1:47823",
        changeOrigin: true,
        xfwd: true,
        logLevel: "silent",
      },
      "/api": "http://localhost:5000",
    });

    for (const [source, reason] of [
      [
        config("{ proxy: buildProxy() }"),
        "sets devServer.proxy from a value that cannot be extended automatically",
      ],
      ["module.exports = createConfig();\n", "has no devServer block"],
    ] as const) {
      const root = await project({ "package.json": PACKAGE, "webpack.config.js": source });
      const setup = await detectProbeSetup(root, PORT);
      expect(setup.patches).toEqual([]);
      expect(setup.warnings?.join(" ")).toContain(`webpack.config.js ${reason}`);
      expect((await applySetup(root, PORT)).applied).toEqual([]);
      expect(await read(root, "webpack.config.js")).toBe(source);
    }
    // A configuration too large to review is reported, never edited.
    const large = await project({
      "package.json": PACKAGE,
      "webpack.config.js": `${config("{ port: 3000 }")}// ${"x".repeat(400_000)}\n`,
    });
    const setup = await detectProbeSetup(large, PORT);
    expect(setup.patches).toEqual([]);
    expect(setup.warnings?.join(" ")).toContain("webpack.config.js is too large");
  });

  it("adds a Vite server proxy in each configuration shape", async () => {
    const run = async (source: string) => {
      const root = await project({
        "package.json": '{"devDependencies":{"vite":"^5.4.0"}}',
        "vite.config.ts": source,
        "src/main.tsx": 'import { App } from "./App";\nrender(App);\n',
      });
      const before = await contents(root);
      const { setup, applied } = await applySetup(root, PORT);
      expect(applied.map((patch) => patch.id)).toEqual([
        "proxy:vite.config.ts",
        "loader:src/main.tsx",
      ]);
      expect(setup).toMatchObject({
        bundler: "vite",
        frameworkVersion: "5.4.0",
        proxyConfigured: true,
        loaderInstalled: true,
      });
      const patched = await read(root, "vite.config.ts");
      // Evaluate the configuration as Vite would, without the module syntax.
      const body = patched
        .replace(/^import .*$/gm, "")
        .replace("export default", "return")
        .replace("module.exports =", "return");
      const config = new Function("defineConfig", "process", "react", body)(
        (value: unknown) => (typeof value === "function" ? value({ mode: "development" }) : value),
        { env: {} },
        () => "react-plugin",
      );
      expect(await read(root, "src/main.tsx")).toContain("import.meta.env.DEV");
      await removeSetup(root, PORT);
      expect(await contents(root)).toEqual(before);
      return config.server as { proxy: Record<string, unknown>; port?: number };
    };
    const rule = { target: "http://127.0.0.1:47823", changeOrigin: true, xfwd: true };
    const header =
      'import { defineConfig } from "vite";\nimport react from "@vitejs/plugin-react";\n';
    expect(
      await run(`${header}export default defineConfig({\n  plugins: [react()],\n});\n`),
    ).toEqual({
      proxy: { "/__cinderdeck": rule },
    });
    expect(
      await run(
        `${header}export default defineConfig({\n  server: {\n    port: 3000,\n  },\n});\n`,
      ),
    ).toEqual({ proxy: { "/__cinderdeck": rule }, port: 3000 });
    expect(
      await run(
        `${header}export default defineConfig({\n  server: { proxy: { "/api": "http://localhost:5000" } },\n});\n`,
      ),
    ).toEqual({ proxy: { "/__cinderdeck": rule, "/api": "http://localhost:5000" } });
    expect(
      await run(
        `${header}export default defineConfig(({ mode }) => ({\n  plugins: [react()],\n}));\n`,
      ),
    ).toEqual({ proxy: { "/__cinderdeck": rule } });
    expect(await run("export default {\n  plugins: [],\n};\n")).toEqual({
      proxy: { "/__cinderdeck": rule },
    });
  });

  it("adds development-only rewrites to a Next.js configuration without any", async () => {
    const config =
      "/** @type {import('next').NextConfig} */\nconst nextConfig = {\n  reactStrictMode: true,\n};\n\nmodule.exports = nextConfig;\n";
    const root = await project({
      "package.json": '{"dependencies":{"next":"14.2.3"}}',
      "next.config.js": config,
      "pages/_app.tsx": 'import "../styles.css";\nexport default function App() {}\n',
    });
    const before = await contents(root);
    const { setup, applied } = await applySetup(root, PORT);
    expect(applied.map((patch) => patch.id)).toEqual([
      "proxy:next.config.js",
      "loader:pages/_app.tsx",
    ]);
    expect(setup).toMatchObject({
      bundler: "next",
      framework: "next",
      frameworkVersion: "14.2.3",
    });
    const patched = await read(root, "next.config.js");
    expect(await evaluate(patched, { NODE_ENV: "development" }).rewrites()).toEqual([
      {
        source: "/__cinderdeck/:path*",
        destination: "http://127.0.0.1:47823/__cinderdeck/:path*",
      },
    ]);
    expect(await evaluate(patched, { NODE_ENV: "production" }).rewrites()).toEqual([]);
    expect(evaluate(patched).reactStrictMode).toBe(true);
    await removeSetup(root, PORT);
    expect(await contents(root)).toEqual(before);

    const existing = await project({
      "package.json": '{"dependencies":{"next":"14.2.3"}}',
      "next.config.js": "module.exports = {\n  async rewrites() {\n    return [];\n  },\n};\n",
      "app/layout.tsx": "export default function Layout() {}\n",
    });
    const manual = await detectProbeSetup(existing, PORT);
    expect(manual.patches).toEqual([]);
    expect(manual.warnings?.join(" ")).toContain("next.config.js already defines rewrites");
    expect(manual.warnings?.join(" ")).toContain('"use client"');
  });

  it("creates Parcel's proxy file, and removes it only while it is still its own", async () => {
    const root = await project({
      "package.json": '{"devDependencies":{"parcel":"^2.12.0"}}',
      "src/index.ts": "Office.onReady();\n",
    });
    const before = await contents(root);
    const preview = await detectProbeSetup(root, PORT);
    expect(preview.patches).toMatchObject([
      { id: "helper:.proxyrc.json", kind: "helper", beforeSha256: "", applied: false },
      { id: "loader:src/index.ts", kind: "loader" },
    ]);
    expect(preview.patches![0]!.diff).toContain("--- /dev/null\n+++ b/.proxyrc.json");
    await applySetup(root, PORT);
    expect(JSON.parse(await read(root, ".proxyrc.json"))).toEqual({
      "/__cinderdeck": { target: "http://127.0.0.1:47823", changeOrigin: true, xfwd: true },
    });
    expect(await detectProbeSetup(root, PORT)).toMatchObject({
      bundler: "parcel",
      framework: "parcel",
      configFile: ".proxyrc.json",
      proxyConfigured: true,
      loaderInstalled: true,
    });
    await removeSetup(root, PORT);
    expect(await contents(root)).toEqual(before);

    // Old installers did not write xfwd. Recognize their exact file even after a port change.
    const legacy = { "/__cinderdeck": { target: "http://127.0.0.1:47823", changeOrigin: true } };
    await NodeFSP.writeFile(
      NodePath.join(root, ".proxyrc.json"),
      JSON.stringify(legacy, null, 2) + "\n",
    );
    const stale = await detectProbeSetup(root, PORT + 1);
    expect(stale.proxyConfigured).toBe(false);
    expect(stale.warnings?.join(" ")).toContain("xfwd");
    await removeSetup(root, PORT + 1);
    expect(await contents(root)).toEqual(before);

    // Once the developer adds their own rules, the file is theirs and stays.
    await applySetup(root, PORT);
    const edited = JSON.stringify({
      ...JSON.parse(await read(root, ".proxyrc.json")),
      "/api": { target: "http://localhost:5000" },
    });
    await NodeFSP.writeFile(NodePath.join(root, ".proxyrc.json"), edited);
    const removed = await removeSetup(root, PORT);
    expect(removed.applied.map((patch) => patch.id)).toEqual(["loader:src/index.ts"]);
    expect(await read(root, ".proxyrc.json")).toBe(edited);
    expect(await read(root, "src/index.ts")).toBe(before["src/index.ts"]);

    // A proxy file without the rule is never overwritten.
    const own = '{ "/api": { "target": "http://localhost:5000" } }';
    const other = await project({
      "package.json": '{"devDependencies":{"parcel":"^2.12.0"}}',
      ".proxyrc.json": own,
    });
    const setup = await detectProbeSetup(other, PORT);
    expect(setup.patches).toEqual([]);
    expect(setup.warnings?.join(" ")).toContain(".proxyrc.json already exists");
    await applySetup(other, PORT);
    expect(await read(other, ".proxyrc.json")).toBe(own);
  });

  it("adds the script tag to a static page's head, ahead of its other scripts", async () => {
    const page =
      '<!doctype html>\n<html>\n  <!-- <head> in a comment -->\n  <head>\n    <meta charset="utf-8" />\n    <script src="https://appsforoffice.microsoft.com/lib/1/hosted/office.js"></script>\n  </head>\n  <body></body>\n</html>\n';
    const root = await project({
      "taskpane.html": page,
      "fragment.html": "<!-- <head> --><div>No head here</div>\n",
    });
    const setup = await detectProbeSetup(root, PORT);
    expect(setup).toMatchObject({
      bundler: "html",
      framework: "html",
      configFile: null,
      entryFiles: ["fragment.html", "taskpane.html"],
    });
    expect(setup.patches?.map((patch) => patch.id)).toEqual(["loader:taskpane.html"]);
    expect(setup.warnings?.join(" ")).toContain("fragment.html has no <head>");
    expect(setup.warnings?.join(" ")).toContain(
      "Forward /__cinderdeck/* to http://127.0.0.1:47823",
    );
    await applySetup(root, PORT);
    expect(await read(root, "taskpane.html")).toContain(
      '  <head>\n    <!-- cinderdeck-probe:start -->\n    <script src="/__cinderdeck/excel-probe.js"></script>\n    <!-- cinderdeck-probe:end -->\n    <meta charset="utf-8" />',
    );
    expect((await detectProbeSetup(root, PORT)).loaderInstalled).toBe(true);
    await removeSetup(root, PORT);
    expect(await read(root, "taskpane.html")).toBe(page);
    expect(await read(root, "fragment.html")).toBe("<!-- <head> --><div>No head here</div>\n");
  });

  it("applies only the edits named, and nothing when a file changed since the preview", async () => {
    const root = await yeoman();
    const before = await contents(root);
    const preview = await detectProbeSetup(root, PORT);
    const expect_ = preview.patches!.map((patch) => ({ id: patch.id, sha256: patch.beforeSha256 }));

    await expect(
      applySetup(root, PORT, { patchIds: ["loader:src/other.js"] }),
    ).rejects.toBeTruthy();
    await expect(
      removeSetup(root, PORT, { patchIds: ["proxy:webpack.config.js"] }),
    ).rejects.toBeTruthy();
    expect(await contents(root)).toEqual(before);

    const one = await applySetup(root, PORT, {
      patchIds: ["proxy:webpack.config.js"],
      expect: expect_,
    });
    expect(one.applied.map((patch) => patch.id)).toEqual(["proxy:webpack.config.js"]);
    expect(one.setup).toMatchObject({ proxyConfigured: true, loaderInstalled: false });
    expect(await read(root, "src/taskpane/taskpane.js")).toBe(before["src/taskpane/taskpane.js"]);

    // The entry is edited by someone else after the preview was shown.
    const edited = `${before["src/taskpane/taskpane.js"]}console.log("new");\n`;
    await NodeFSP.writeFile(NodePath.join(root, "src/taskpane/taskpane.js"), edited);
    const stale = await applySetup(root, PORT, { expect: expect_ });
    expect(stale.applied).toMatchObject([
      { id: "loader:src/taskpane/taskpane.js", applied: false },
    ]);
    expect(stale.setup.warnings?.[0]).toBe(
      "src/taskpane/taskpane.js changed since it was previewed; nothing was written.",
    );
    expect(await read(root, "src/taskpane/taskpane.js")).toBe(edited);
    // A fresh preview of the new content applies.
    const fresh = await detectProbeSetup(root, PORT);
    const again = await applySetup(root, PORT, {
      expect: fresh.patches!.map((patch) => ({ id: patch.id, sha256: patch.beforeSha256 })),
    });
    expect(again.applied).toMatchObject([{ id: "loader:src/taskpane/taskpane.js", applied: true }]);
    await removeSetup(root, PORT);
    expect(await contents(root)).toEqual({ ...before, "src/taskpane/taskpane.js": edited });
  });

  it("never writes through a link that leaves the project, and keeps file modes", async () => {
    const outside = await project({ "taskpane.js": "Office.onReady();\n" });
    const root = await project({ "package.json": PACKAGE, "webpack.config.js": WEBPACK });
    await NodeFSP.mkdir(NodePath.join(root, "src/taskpane"), { recursive: true });
    await NodeFSP.symlink(
      NodePath.join(outside, "taskpane.js"),
      NodePath.join(root, "src/taskpane/taskpane.js"),
    );
    const refused = await applySetup(root, PORT);
    expect(refused.setup.warnings?.[0]).toBe(
      "src/taskpane/taskpane.js resolves outside the project and was not changed.",
    );
    expect(refused.applied.every((patch) => patch.applied === false)).toBe(true);
    // All or nothing: the configuration inside the project was not changed either.
    expect(await read(outside, "taskpane.js")).toBe("Office.onReady();\n");
    expect(await read(root, "webpack.config.js")).toBe(WEBPACK);

    // The edit that stays inside the project still applies when asked for alone.
    await NodeFSP.chmod(NodePath.join(root, "webpack.config.js"), 0o640);
    const only = await applySetup(root, PORT, { patchIds: ["proxy:webpack.config.js"] });
    expect(only.applied).toMatchObject([{ id: "proxy:webpack.config.js", applied: true }]);
    expect((await NodeFSP.stat(NodePath.join(root, "webpack.config.js"))).mode & 0o777).toBe(0o640);
    expect(await read(outside, "taskpane.js")).toBe("Office.onReady();\n");
    // No temporary files are left behind.
    expect((await NodeFSP.readdir(root)).toSorted()).toEqual([
      "package.json",
      "src",
      "webpack.config.js",
    ]);
    await removeSetup(root, PORT, { patchIds: ["proxy:webpack.config.js"] });
    expect(await read(root, "webpack.config.js")).toBe(WEBPACK);
    expect((await NodeFSP.stat(NodePath.join(root, "webpack.config.js"))).mode & 0o777).toBe(0o640);
  });

  it("reads the dev server address from the manifest or the configuration", async () => {
    const manifest = (source: string) =>
      `<OfficeApp xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="TaskPaneApp"><Id>05c2e1c9-3e1d-406e-9a91-e9ac64854143</Id><Version>1.0.0.0</Version><ProviderName>Contoso</ProviderName><DefaultLocale>en-US</DefaultLocale><DisplayName DefaultValue="Contoso"/><Description DefaultValue="Validates."/><Hosts><Host Name="Workbook"/></Hosts><DefaultSettings><SourceLocation DefaultValue="${source}"/></DefaultSettings><Permissions>ReadWriteDocument</Permissions></OfficeApp>`;
    const local = await project({
      "package.json": PACKAGE,
      "webpack.config.js": WEBPACK,
      "manifest.xml": manifest("https://localhost:3443/taskpane.html"),
      "manifest.prod.xml": manifest("https://addin.contoso.com/taskpane.html"),
    });
    const setup = await detectProbeSetup(local, PORT);
    expect(setup).toMatchObject({
      devServerUrl: "https://localhost:3443",
      manifests: ["manifest.prod.xml", "manifest.xml"],
      manifestReports: [
        { file: "manifest.prod.xml", valid: true },
        { file: "manifest.xml", valid: true },
      ],
    });
    // Without a local manifest the configured port is used, and plain HTTP is called out.
    const plain = await detectProbeSetup(await yeoman(), PORT);
    expect(plain.devServerUrl).toBe("http://localhost:3000");
    expect(plain.warnings?.join(" ")).toContain("Excel on Mac loads add-ins only over HTTPS");
    const secure = await project({
      "package.json": PACKAGE,
      "webpack.config.js": WEBPACK.replace(
        "port: 3000,",
        'port: 3000,\n    server: { type: "https", options: await getHttpsServerOptions() },',
      ),
    });
    expect((await detectProbeSetup(secure, PORT)).devServerUrl).toBe("https://localhost:3000");
    const none = await detectProbeSetup(await project({ "README.md": "# Notes\n" }), PORT);
    expect(none).toMatchObject({
      bundler: "unknown",
      frameworkVersion: null,
      devServerUrl: null,
      configFile: null,
      entryFiles: [],
      patches: [],
    });
    expect(none).not.toHaveProperty("framework");
    expect(isSetup(none)).toBe(true);
  });

  it("reads a bundler project's HTML template for a hand-installed loader without patching it", async () => {
    const template = (head: string) => `<html><head>${head}</head><body></body></html>\n`;
    const files = {
      "package.json": '{"devDependencies":{"vite":"^5.4.0"}}',
      "vite.config.ts": "export default { server: { port: 3000 } };\n",
      "src/main.ts": 'import "./app";\n',
    };
    const loaded = await detectProbeSetup(
      await project({
        ...files,
        "index.html": template('<script src="/__cinderdeck/excel-probe.js" defer></script>'),
      }),
      PORT,
    );
    expect(loaded).toMatchObject({
      bundler: "vite",
      loaderInstalled: true,
      entryFiles: ["src/main.ts", "index.html"],
    });
    // The page already loads the probe, so its script entry is left alone.
    expect(loaded.patches?.map((patch) => patch.id)).toEqual(["proxy:vite.config.ts"]);
    const bare = await detectProbeSetup(
      await project({ ...files, "index.html": template("") }),
      PORT,
    );
    expect(bare.loaderInstalled).toBe(false);
    // A template ships in production builds too; only the script entry gets the guarded loader.
    expect(bare.patches?.map((patch) => patch.id)).toEqual([
      "proxy:vite.config.ts",
      "loader:src/main.ts",
    ]);
    expect(bare.loaderSnippet).toContain("import.meta.env.DEV");
    expect(isSetup(bare)).toBe(true);
  });

  it("recognizes an esbuild project and leaves its proxy to be added by hand", async () => {
    const setup = await detectProbeSetup(
      await project({
        "package.json": '{"devDependencies":{"esbuild":"0.21.5"}}',
        "esbuild.config.mjs": "export default { entryPoints: ['src/index.ts'] };\n",
        "src/index.ts": "export {};\n",
      }),
      PORT,
    );
    expect(setup).toMatchObject({
      bundler: "esbuild",
      framework: "esbuild",
      frameworkVersion: "0.21.5",
      configFile: "esbuild.config.mjs",
      proxyConfigured: false,
    });
    expect(setup.proxySnippet).toContain(String(PORT));
    expect(setup.patches?.map((patch) => patch.id)).toEqual(["loader:src/index.ts"]);
    expect(setup.warnings?.join(" ")).toContain("add the proxy snippet by hand");
  });

  it("handles semicolon-free side-effect imports and ignores non-entry helper requires", async () => {
    const root = await project({
      "package.json": PACKAGE,
      "webpack.config.js":
        'const helper = require("./scripts/build-helper.js");\nmodule.exports = {\n  entry: { taskpane: "./src/taskpane.ts" },\n  devServer: { port: 3000 },\n};\n',
      "scripts/build-helper.js": "module.exports = {};\n",
      "src/taskpane.ts": 'import "./polyfills"\nimport { init } from "./app"\ninit()\n',
    });
    const before = await contents(root);
    const { setup, applied } = await applySetup(root, PORT);
    expect(setup.entryFiles).toEqual(["src/taskpane.ts"]);
    expect(applied.map((p) => p.id)).toEqual(["proxy:webpack.config.js", "loader:src/taskpane.ts"]);
    const patchedEntry = await read(root, "src/taskpane.ts");
    const lines = patchedEntry.split("\n");
    expect(lines[0]).toBe('import "./polyfills"');
    expect(lines[1]).toBe('import { init } from "./app"');
    expect(patchedEntry).toContain("cinderdeck-probe:start");
    await removeSetup(root, PORT);
    expect(await contents(root)).toEqual(before);
  });
});
