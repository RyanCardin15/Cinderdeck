#!/usr/bin/env node
/**
 * Idempotently applies Cinderdeck user-facing branding on top of upstream T3 Code
 * in `agent-runtime/`, while keeping internal `@t3tools/*` packages, filenames,
 * protocol identifiers, and storage keys intact so future upstream syncs merge cleanly.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RUNTIME = path.join(ROOT, "agent-runtime");
const BRAND_ASSETS = path.join(ROOT, "assets", "brand");

function writeIfChanged(filePath, nextContent) {
  if (!fs.existsSync(filePath)) return false;
  const prev = fs.readFileSync(filePath, "utf8");
  if (prev === nextContent) return false;
  fs.writeFileSync(filePath, nextContent, "utf8");
  return true;
}

function replaceInFile(filePath, replacements) {
  if (!fs.existsSync(filePath)) return false;
  let content = fs.readFileSync(filePath, "utf8");
  const original = content;
  for (const [pattern, replacement] of replacements) {
    content = content.replace(pattern, replacement);
  }
  if (content === original) return false;
  fs.writeFileSync(filePath, content, "utf8");
  return true;
}

function walkFiles(dir, exts, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "dist-electron") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, results);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function copyBrandIcons() {
  let copied = 0;
  const mappings = [
    // Production icons
    ["prod/ios-1024.png", "assets/prod/black-ios-1024.png"],
    ["prod/macos-1024.png", "assets/prod/black-macos-1024.png"],
    ["prod/ios-1024.png", "assets/prod/black-universal-1024.png"],
    ["prod/web-apple-touch-180.png", "assets/prod/t3-black-web-apple-touch-180.png"],
    ["prod/web-favicon-16x16.png", "assets/prod/t3-black-web-favicon-16x16.png"],
    ["prod/web-favicon-32x32.png", "assets/prod/t3-black-web-favicon-32x32.png"],
    ["prod/web-favicon.ico", "assets/prod/t3-black-web-favicon.ico"],
    ["prod/web-favicon.ico", "assets/prod/t3-black-windows.ico"],
    // Dev icons
    ["dev/ios-1024.png", "assets/dev/blueprint-ios-1024.png"],
    ["dev/macos-1024.png", "assets/dev/blueprint-macos-1024.png"],
    ["dev/ios-1024.png", "assets/dev/blueprint-universal-1024.png"],
    ["dev/web-apple-touch-180.png", "assets/dev/blueprint-web-apple-touch-180.png"],
    ["dev/web-favicon-16x16.png", "assets/dev/blueprint-web-favicon-16x16.png"],
    ["dev/web-favicon-32x32.png", "assets/dev/blueprint-web-favicon-32x32.png"],
    ["dev/web-favicon.ico", "assets/dev/blueprint-web-favicon.ico"],
    ["dev/web-favicon.ico", "assets/dev/blueprint-windows.ico"],
    // Nightly icons
    ["nightly/ios-1024.png", "assets/nightly/nightly-ios-1024.png"],
    ["nightly/macos-1024.png", "assets/nightly/nightly-macos-1024.png"],
    ["nightly/ios-1024.png", "assets/nightly/nightly-universal-1024.png"],
    ["nightly/web-apple-touch-180.png", "assets/nightly/nightly-web-apple-touch-180.png"],
    ["nightly/web-favicon-16x16.png", "assets/nightly/nightly-web-favicon-16x16.png"],
    ["nightly/web-favicon-32x32.png", "assets/nightly/nightly-web-favicon-32x32.png"],
    ["nightly/web-favicon.ico", "assets/nightly/nightly-web-favicon.ico"],
    ["nightly/web-favicon.ico", "assets/nightly/nightly-windows.ico"],
    // Web public icons
    ["prod/web-apple-touch-180.png", "apps/web/public/apple-touch-icon.png"],
    ["prod/web-favicon-16x16.png", "apps/web/public/favicon-16x16.png"],
    ["prod/web-favicon-32x32.png", "apps/web/public/favicon-32x32.png"],
    ["prod/web-favicon.ico", "apps/web/public/favicon.ico"],
  ];

  for (const [srcRel, destRel] of mappings) {
    const src = path.join(BRAND_ASSETS, srcRel);
    const dest = path.join(RUNTIME, destRel);
    if (fs.existsSync(src) && fs.existsSync(path.dirname(dest))) {
      fs.copyFileSync(src, dest);
      copied += 1;
    }
  }
  return copied;
}

function applyCoreBranding() {
  const touched = [];

  // 1. Desktop package.json productName
  const desktopPkgPath = path.join(RUNTIME, "apps/desktop/package.json");
  if (fs.existsSync(desktopPkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(desktopPkgPath, "utf8"));
    if (pkg.productName !== "Cinderdeck") {
      pkg.productName = "Cinderdeck";
      fs.writeFileSync(desktopPkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
      touched.push("apps/desktop/package.json");
    }
  }

  // 2. DesktopEnvironment APP_BASE_NAME & clean release displayName
  if (
    replaceInFile(path.join(RUNTIME, "apps/desktop/src/app/DesktopEnvironment.ts"), [
      [/const APP_BASE_NAME = "T3 Code";/g, 'const APP_BASE_NAME = "Cinderdeck";'],
      [
        /displayName: `\$\{APP_BASE_NAME\} \(\$\{stageLabel\}\)`,/g,
        "displayName: input.isDevelopment ? `${APP_BASE_NAME} (${stageLabel})` : APP_BASE_NAME,",
      ],
    ])
  ) {
    touched.push("apps/desktop/src/app/DesktopEnvironment.ts");
  }

  // 3. Web branding.ts
  if (
    replaceInFile(path.join(RUNTIME, "apps/web/src/branding.ts"), [
      [
        /export const APP_BASE_NAME = injectedDesktopAppBranding\?\.baseName \?\? "T3 Code";/g,
        'export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? "Cinderdeck";',
      ],
    ])
  ) {
    touched.push("apps/web/src/branding.ts");
  }

  // 4. Web vite.config.ts title stamp
  if (
    replaceInFile(path.join(RUNTIME, "apps/web/vite.config.ts"), [
      [/baseName: "T3 Code"/g, 'baseName: "Cinderdeck"'],
    ])
  ) {
    touched.push("apps/web/vite.config.ts");
  }

  // 5. Web index.html & manifest.webmanifest
  if (
    replaceInFile(path.join(RUNTIME, "apps/web/index.html"), [
      [/<title>T3 Code<\/title>/g, "<title>Cinderdeck</title>"],
      [/aria-label="T3 Code splash screen"/g, 'aria-label="Cinderdeck splash screen"'],
      [/alt="T3 Code"/g, 'alt="Cinderdeck"'],
      [/T3 Code opens when it's done\./g, "Cinderdeck opens when it's done."],
    ])
  ) {
    touched.push("apps/web/index.html");
  }

  const manifestPath = path.join(RUNTIME, "apps/web/public/manifest.webmanifest");
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest.name !== "Cinderdeck" || manifest.short_name !== "Cinderdeck") {
      manifest.name = "Cinderdeck";
      manifest.short_name = "Cinderdeck";
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      touched.push("apps/web/public/manifest.webmanifest");
    }
  }

  // 6. T3Wordmark component (keeps exported symbol name for conflict-free upstream merges)
  const wordmarkPath = path.join(RUNTIME, "apps/web/src/components/T3Wordmark.tsx");
  const cinderdeckWordmark = `import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-label="Cinderdeck">
      <path
        d="M12.6 2.4c.5 2.7-1.1 4.6-2.4 6.1-1.4 1.6-2.7 3.1-2.7 5.4a4.5 4.5 0 0 0 9 0c0-1.6-.6-3-1.4-4.1-.2 1.4-1 2.4-2.1 2.9.6-1.9.9-4.5-.4-10.3Z"
        fill="currentColor"
      />
      <path
        d="M12 21.5c-4.1 0-7.5-3.2-7.5-7.4 0-2.6 1.2-4.8 2.6-6.5.1 1.6.9 2.7 1.8 3.4-.6 1.1-.9 2.2-.9 3.3a4 4 0 0 0 8 0c0-1.9-1-3.5-2.1-4.8 2.4 1.2 5.6 3.7 5.6 7.8 0 2.4-1.8 4.2-7.5 4.2Z"
        fill="currentColor"
        opacity="0.45"
      />
    </svg>
  );
}
`;
  if (writeIfChanged(wordmarkPath, cinderdeckWordmark)) {
    touched.push("apps/web/src/components/T3Wordmark.tsx");
  }

  // 6b. Sidebar & standalone page brand marks ("T3 Code" wordmark -> Cinderdeck ember + "Cinderdeck")
  if (
    replaceInFile(path.join(RUNTIME, "apps/web/src/components/sidebar/SidebarChrome.tsx"), [
      [
        /<span className="inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight">\s*<T3Wordmark aria-label="T3" className="h-\[1cap\] w-auto shrink-0" \/>/g,
        '<span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold tracking-tight">\n      <T3Wordmark aria-hidden className="size-4 shrink-0" />',
      ],
      [/\{"Code"\}/g, '{"Cinderdeck"}'],
    ])
  ) {
    touched.push("apps/web/src/components/sidebar/SidebarChrome.tsx");
  }
  if (
    replaceInFile(path.join(RUNTIME, "apps/web/src/components/ui/standalone-page.tsx"), [
      [
        /<T3Wordmark className="h-3 w-auto shrink-0 text-foreground" aria-hidden \/>/g,
        '<T3Wordmark className="size-5 shrink-0 text-foreground" aria-hidden />',
      ],
      [
        /<span className="text-lg font-medium tracking-tight">Code<\/span>/g,
        '<span className="text-lg font-semibold tracking-tight">Cinderdeck</span>',
      ],
    ])
  ) {
    touched.push("apps/web/src/components/ui/standalone-page.tsx");
  }

  // 7. build-desktop-artifact.ts identity & product name
  if (
    replaceInFile(path.join(RUNTIME, "scripts/build-desktop-artifact.ts"), [
      [
        /const DESKTOP_APP_ID = "com\.t3tools\.t3code";/g,
        'const DESKTOP_APP_ID = "com.ryancardin.cinderdeck.runtime";',
      ],
      [/\? "T3 Code \(Nightly\)"/g, '? "Cinderdeck (Nightly)"'],
      [
        /desktopPackageJson\.productName \?\? "T3 Code"/g,
        'desktopPackageJson.productName ?? "Cinderdeck"',
      ],
      [
        /artifactName: "T3-Code-\$\{version\}-\$\{arch\}\.\$\{ext\}"/g,
        'artifactName: "Cinderdeck-${version}-${arch}.${ext}"',
      ],
      [/name: "T3 Code"/g, 'name: "Cinderdeck"'],
      [/"T3 Code /g, '"Cinderdeck '],
      [/in T3 Code /g, "in Cinderdeck "],
      [/for T3 Code\./g, "for Cinderdeck."],
      [
        /      protocols: \[\n        \{\n          name: "Cinderdeck",\n          schemes: \["t3code", "t3code-dev"\],\n        \},\n        \{\n          name: "Web site URL",\n          schemes: \["http", "https"\],\n          role: "Viewer",\n        \},\n      \],/g,
        `      ...(process.env.CINDERDECK_NATIVE_SHELL_BUILD === "1"
        ? {}
        : {
            protocols: [
              {
                name: "Cinderdeck",
                schemes: ["t3code", "t3code-dev"],
              },
              {
                name: "Web site URL",
                schemes: ["http", "https"],
                role: "Viewer",
              },
            ],
          }),`,
      ],
    ])
  ) {
    touched.push("scripts/build-desktop-artifact.ts");
  }

  // 7b. Remove upstream remote task-cache import pointing into excluded infra/
  if (
    replaceInFile(path.join(RUNTIME, "vite.config.ts"), [
      [
        /import \{ remoteCacheUrl \} from "\.\/infra\/task-cache\/src\/remoteCache\.ts";\n/g,
        "",
      ],
      [/const cacheUrl = remoteCacheUrl\(import\.meta\.dirname\);/g, "const cacheUrl = undefined;"],
    ])
  ) {
    touched.push("vite.config.ts");
  }

  // 8. User-facing display strings ("T3 Code" -> "Cinderdeck") in desktop & web source
  // Skip test files and files that hold legacy user-data directory compatibility paths.
  const skipFiles = new Set([
    path.join(RUNTIME, "apps/desktop/src/app/DesktopUserData.ts"),
    path.join(RUNTIME, "apps/desktop/src/app/DesktopLegacyLocalStorage.ts"),
  ]);
  const sourceRoots = [
    path.join(RUNTIME, "apps/desktop/src"),
    path.join(RUNTIME, "apps/web/src"),
  ];
  let rebrandedCount = 0;
  for (const root of sourceRoots) {
    for (const file of walkFiles(root, [".ts", ".tsx", ".html"])) {
      if (
        skipFiles.has(file) ||
        file.endsWith(".test.ts") ||
        file.endsWith(".test.tsx") ||
        file.endsWith(".browser.test.tsx")
      ) {
        continue;
      }
      const changed = replaceInFile(file, [
        [/T3 Code \(Beta\)/g, "Cinderdeck"],
        [/T3 Code \(Alpha\)/g, "Cinderdeck"],
        [/T3 Code \(Nightly\)/g, "Cinderdeck (Nightly)"],
        [/T3 Code \(Dev\)/g, "Cinderdeck (Dev)"],
        [/T3 Code/g, "Cinderdeck"],
      ]);
      if (changed) rebrandedCount += 1;
    }
  }

  return { touched, rebrandedCount };
}

function pruneExcludedPaths() {
  const excluded = [".github", ".repos", "apps/marketing", "apps/docs", "infra", "packaging"];
  for (const rel of excluded) {
    const target = path.join(RUNTIME, rel);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  }
}

pruneExcludedPaths();
const iconsCopied = copyBrandIcons();
const { touched, rebrandedCount } = applyCoreBranding();
console.log(
  `Applied Cinderdeck branding: ${iconsCopied} icons copied, ${touched.length} core files updated, ${rebrandedCount} UI/desktop source files rebranded.`,
);
