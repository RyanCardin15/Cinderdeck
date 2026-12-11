import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Unit tests for the external-debug helper. They open no window, capture nothing
// on screen and need no permission: frames, Accessibility trees and window lists
// are synthetic. The TestHost fixture in tests/ is a separate, windowed acceptance
// host and is not built here.
if (NodeOS.type() !== "Darwin") throw new Error("Run these tests on macOS 14 or newer.");
const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const sources = NodePath.join(root, "native/mac-external-debug");
const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "external-debug-tests-"));
const run = (command, args, env = {}) => {
  const result = NodeChildProcess.spawnSync(command, args, {
    stdio: "inherit",
    timeout: 180_000,
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.signal ?? result.status}).`);
};
try {
  const executable = NodePath.join(temporary, "tests");
  run("/usr/bin/xcrun", [
    "swiftc",
    "-parse-as-library",
    "-swift-version",
    "5",
    "-O",
    "-D",
    "EXTERNAL_DEBUG_TESTS",
    "-module-cache-path",
    NodePath.join(temporary, "modules"),
    ...NodeFS.readdirSync(sources, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".swift"))
      .map((entry) => NodePath.join(sources, entry.name))
      .sort(),
    NodePath.join(sources, "tests/ExternalDebugTests.swift"),
    "-o",
    executable,
  ]);
  // Once with the optional window-id accessor, once with only public Accessibility.
  console.log("With the optional _AXUIElementGetWindow lookup:");
  run(executable, [], { CINDERDECK_EXTERNAL_DEBUG_PUBLIC_AX: "" });
  console.log("With CINDERDECK_EXTERNAL_DEBUG_PUBLIC_AX=1 (public Accessibility only):");
  run(executable, [], { CINDERDECK_EXTERNAL_DEBUG_PUBLIC_AX: "1" });
} finally {
  NodeFS.rmSync(temporary, { recursive: true, force: true });
}
