import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const defaultOutput = NodePath.resolve(
  root,
  "apps/server/dist/native/cinderdeck-mac-external-debug",
);
const sourceDir = NodePath.resolve(root, "native/mac-external-debug");
const sources = NodeFS.readdirSync(sourceDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".swift"))
  .map((entry) => NodePath.join(sourceDir, entry.name))
  .sort();

function parseArgs(argv) {
  let archMode = "universal";
  let outputPath = defaultOutput;
  let positionalOutput;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--arch") {
      const value = argv[++i];
      if (!value)
        throw new Error("Missing value for --arch (expected native|universal|arm64|x86_64).");
      archMode = value;
    } else if (arg.startsWith("--arch=")) {
      archMode = arg.slice("--arch=".length);
    } else if (arg === "--output" || arg === "-o") {
      const value = argv[++i];
      if (!value) throw new Error(`Missing value for ${arg}.`);
      outputPath = NodePath.resolve(value);
    } else if (arg.startsWith("--output=")) {
      outputPath = NodePath.resolve(arg.slice("--output=".length));
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node build-mac-external-debug.mjs [options] [outputPath]",
          "",
          "Options:",
          "  --arch <native|universal|arm64|x86_64>  Target architecture(s) (default: universal)",
          "  --output, -o <path>                     Output binary path",
          `                                          (default: ${defaultOutput})`,
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!positionalOutput) {
      positionalOutput = NodePath.resolve(arg);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (positionalOutput && outputPath === defaultOutput) {
    outputPath = positionalOutput;
  }

  let archs;
  if (archMode === "universal") {
    archs = ["arm64", "x86_64"];
  } else if (archMode === "native") {
    const hostArch = NodeOS.machine() === "arm64" ? "arm64" : "x86_64";
    archs = [hostArch];
  } else if (archMode === "arm64" || archMode === "x86_64") {
    archs = [archMode];
  } else {
    throw new Error(
      `Unsupported --arch value "${archMode}" (expected native, universal, arm64, or x86_64).`,
    );
  }

  return { archs, output: outputPath };
}

function compileSlice(arch, sliceOutput) {
  return new Promise((resolve, reject) => {
    const args = [
      "swiftc",
      "-parse-as-library",
      "-swift-version",
      "5",
      "-O",
      "-target",
      `${arch}-apple-macos14.0`,
      ...sources,
      "-o",
      sliceOutput,
    ];
    const child = NodeChildProcess.spawn("/usr/bin/xcrun", args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`swiftc (${arch}) failed (${signal ?? code}).`)),
    );
  });
}

if (NodeOS.type() !== "Darwin") {
  throw new Error("Build the Cinderdeck macOS external debug helper on macOS.");
}

if (sources.length === 0) {
  throw new Error(`Swift sources not found in ${sourceDir}`);
}

const { archs, output } = parseArgs(process.argv.slice(2));
const startedAt = Date.now();
NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });

console.log(
  `[cinderdeck-mac-external-debug] Compiling ${sources.length} Swift files in ${NodePath.relative(root, sourceDir)} (${archs.join(" + ")}) -> ${output}`,
);

const entitlements = `${output}.entitlements`;
const slicePaths = archs.length > 1 ? archs.map((arch) => `${output}.${arch}`) : [output];

try {
  const results = await Promise.allSettled(
    archs.map((arch, index) => compileSlice(arch, slicePaths[index])),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;

  if (archs.length > 1) {
    NodeChildProcess.execFileSync("/usr/bin/lipo", ["-create", ...slicePaths, "-output", output], {
      stdio: "inherit",
    });
  }

  // Packaging signs this again with the hardened runtime and keeps these entitlements.
  // Without this one macOS then refuses every Apple Event to Excel, without asking the user.
  NodeFS.writeFileSync(
    entitlements,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.automation.apple-events</key><true/></dict></plist>
`,
  );
  NodeChildProcess.execFileSync(
    "/usr/bin/codesign",
    ["--force", "--sign", "-", "--entitlements", entitlements, output],
    { stdio: "inherit" },
  );

  const stat = NodeFS.statSync(output);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(
    `[cinderdeck-mac-external-debug] Built & ad-hoc signed ${output} (${(stat.size / 1024).toFixed(1)} KB, ${archs.join("+")}) in ${elapsedSec}s`,
  );
} finally {
  NodeFS.rmSync(entitlements, { force: true });
  if (archs.length > 1) {
    for (const slicePath of slicePaths) {
      NodeFS.rmSync(slicePath, { force: true });
    }
  }
}
