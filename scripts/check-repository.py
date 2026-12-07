#!/usr/bin/env python3
"""Verify Cinderdeck v2 repository boundaries, workspace integrity, licenses, and branding."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RUNTIME = ROOT / "agent-runtime"
errors: list[str] = []

for workflow in (ROOT / ".github/workflows").glob("*"):
    if workflow.is_file() and workflow.suffix.lower() in (".yml", ".yaml"):
        errors.append(
            f"GitHub Actions workflows are disabled for this project: {workflow.relative_to(ROOT)}"
        )

for excluded in (".repos", ".github", "apps/marketing", "apps/docs", "infra", "packaging"):
    if (RUNTIME / excluded).exists():
        errors.append(f"Excluded upstream path exists: agent-runtime/{excluded}")

manifests = [RUNTIME / "package.json", RUNTIME / "scripts/package.json"]
manifests += list((RUNTIME / "apps").glob("*/package.json"))
manifests += list((RUNTIME / "packages").glob("*/package.json"))
manifests += list((RUNTIME / "apps/mobile-nitro/Modules").glob("*/package.json"))
manifests += list(RUNTIME.glob("oxlint-plugin-*/package.json"))

packages: dict[str, tuple[Path, dict]] = {}
for path in manifests:
    if not path.is_file():
        continue
    data = json.loads(path.read_text(encoding="utf-8"))
    name = data.get("name")
    if not name:
        continue
    if name in packages:
        errors.append(f"Duplicate workspace package: {name}")
    packages[name] = (path, data)

for path, data in packages.values():
    for section in ("dependencies", "devDependencies", "optionalDependencies"):
        for dep_name, version in data.get(section, {}).items():
            if isinstance(version, str) and version.startswith("workspace:") and dep_name not in packages:
                errors.append(f"Missing workspace dependency {dep_name} in {path.relative_to(ROOT)}")

for required in ("t3", "@t3tools/web", "@t3tools/desktop", "@t3tools/contracts"):
    if required not in packages:
        errors.append(f"Required runtime package missing: {required}")

for license_path in (ROOT / "LICENSE", RUNTIME / "LICENSE", ROOT / "NOTICE"):
    if not license_path.is_file():
        errors.append(f"Required license notice missing: {license_path.relative_to(ROOT)}")

if not (RUNTIME / ".upstream-t3.json").is_file():
    errors.append("Missing upstream tracking manifest: agent-runtime/.upstream-t3.json")

if errors:
    print("\n".join(errors), file=sys.stderr)
    sys.exit(1)

subprocess.run([sys.executable, str(ROOT / "scripts/check-branding.py")], check=True)
print(f"Cinderdeck v2 repository boundaries and {len(packages)} workspace packages verified.")
