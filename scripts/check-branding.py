#!/usr/bin/env python3
"""Verify Cinderdeck user-facing branding and excluded upstream paths in agent-runtime/."""
from __future__ import annotations

import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
RUNTIME = ROOT / "agent-runtime"

FORBIDDEN_PATHS = [
    ".github",
    ".repos",
    "apps/marketing",
    "apps/docs",
    "infra",
    "packaging",
]

SKIP_BRAND_FILES = {
    "apps/desktop/src/app/DesktopUserData.ts",
    "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
}

T3_BRAND_RE = re.compile(r"\bT3 Code\b")


def check() -> list[str]:
    errors: list[str] = []

    for rel in FORBIDDEN_PATHS:
        if (RUNTIME / rel).exists():
            errors.append(f"Excluded upstream path exists: agent-runtime/{rel}")

    desktop_pkg = RUNTIME / "apps/desktop/package.json"
    if desktop_pkg.exists():
        pkg = json.loads(desktop_pkg.read_text(encoding="utf-8"))
        if pkg.get("productName") != "Cinderdeck":
            errors.append(f"Expected apps/desktop/package.json productName == 'Cinderdeck', got {pkg.get('productName')!r}")

    artifact_script = RUNTIME / "scripts/build-desktop-artifact.ts"
    if artifact_script.exists():
        text = artifact_script.read_text(encoding="utf-8")
        if 'const DESKTOP_APP_ID = "com.ryancardin.cinderdeck.runtime";' not in text:
            errors.append("Expected DESKTOP_APP_ID == 'com.ryancardin.cinderdeck.runtime' in scripts/build-desktop-artifact.ts")

    html_path = RUNTIME / "apps/web/index.html"
    if html_path.exists():
        html = html_path.read_text(encoding="utf-8")
        if "<title>Cinderdeck</title>" not in html:
            errors.append("Expected <title>Cinderdeck</title> in apps/web/index.html")

    manifest_path = RUNTIME / "apps/web/public/manifest.webmanifest"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if manifest.get("name") != "Cinderdeck":
            errors.append(f"Expected manifest name == 'Cinderdeck', got {manifest.get('name')!r}")

    for sub in ("apps/desktop/src", "apps/web/src"):
        base = RUNTIME / sub
        if not base.exists():
            continue
        for file_path in sorted(base.rglob("*")):
            if not file_path.is_file():
                continue
            if file_path.suffix not in {".ts", ".tsx"}:
                continue
            name = file_path.name
            if ".test." in name or ".spec." in name:
                continue
            rel = file_path.relative_to(RUNTIME).as_posix()
            if rel in SKIP_BRAND_FILES:
                continue
            content = file_path.read_text(encoding="utf-8", errors="ignore")
            for idx, line in enumerate(content.splitlines(), start=1):
                if T3_BRAND_RE.search(line):
                    errors.append(f"User-facing T3 Code brand string in agent-runtime/{rel}:{idx}: {line.strip()[:120]}")

    return errors


def main() -> int:
    errors = check()
    if errors:
        print(f"Branding check failed with {len(errors)} issue(s):", file=sys.stderr)
        for err in errors[:50]:
            print(f"  - {err}", file=sys.stderr)
        if len(errors) > 50:
            print(f"  ... and {len(errors) - 50} more.", file=sys.stderr)
        return 1
    print("Cinderdeck branding check passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
