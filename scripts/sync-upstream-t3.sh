#!/usr/bin/env bash
# Sync agent-runtime/ with latest upstream pingdotgg/t3code while preserving
# Cinderdeck's isolated overlay, Excel integration, and user-facing branding.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_SOURCE="$ROOT_DIR/agent-runtime"
STATE_FILE="$RUNTIME_SOURCE/.upstream-t3.json"
UPSTREAM_REMOTE="upstream-t3"
UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"
UPSTREAM_BRANCH="main"

CHECK_ONLY=0
SYNC_BRANCH=""
RUN_TESTS=1
RUN_INSTALL=1

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<HELP
Usage: $0 [options]

Sync agent-runtime/ with upstream pingdotgg/t3code ($UPSTREAM_BRANCH).

Options:
  --check             Fetch upstream and report whether new commits exist (no edits).
  --branch NAME       Create and switch to branch NAME before applying updates.
  --no-install        Skip pnpm dependency install / lockfile refresh.
  --no-test           Skip typecheck and unit test verification.
  -h, --help          Show this help message.
HELP
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --branch)
      [[ $# -ge 2 ]] || fail "--branch requires a branch name"
      SYNC_BRANCH="$2"; shift 2 ;;
    --no-install) RUN_INSTALL=0; shift ;;
    --no-test) RUN_TESTS=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
done

cd "$ROOT_DIR"
[[ -f "$STATE_FILE" ]] || fail "Missing $STATE_FILE"

OLD_SHA="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["commit"])' "$STATE_FILE")"
[[ -n "$OLD_SHA" ]] || fail "Could not read commit from $STATE_FILE"

if ! git remote get-url "$UPSTREAM_REMOTE" >/dev/null 2>&1; then
  git remote add "$UPSTREAM_REMOTE" "$UPSTREAM_URL"
fi

printf 'Fetching %s (%s)...\n' "$UPSTREAM_REMOTE" "$UPSTREAM_URL"
git fetch "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH" --quiet
NEW_SHA="$(git rev-parse "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"

if [[ "$OLD_SHA" == "$NEW_SHA" ]]; then
  printf 'Already up to date with upstream T3 Code (%s).\n' "${NEW_SHA:0:12}"
  exit 0
fi

# Ensure OLD_SHA is reachable locally so we can generate an exact 3-way patch.
if ! git cat-file -e "${OLD_SHA}^{commit}" 2>/dev/null; then
  git fetch "$UPSTREAM_REMOTE" "$OLD_SHA" --quiet || git fetch --unshallow "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH" --quiet || true
fi

COMMIT_COUNT="$(git rev-list --count "$OLD_SHA..$NEW_SHA" 2>/dev/null || echo "?")"
printf 'Upstream T3 Code advanced: %s -> %s (%s commits)\n' "${OLD_SHA:0:12}" "${NEW_SHA:0:12}" "$COMMIT_COUNT"

if [[ "$CHECK_ONLY" == "1" ]]; then
  git log --oneline -n 20 "$OLD_SHA..$NEW_SHA" 2>/dev/null || true
  exit 0
fi

if [[ -n "$SYNC_BRANCH" ]]; then
  git checkout -B "$SYNC_BRANCH"
fi

PATCH_FILE="$(mktemp "${TMPDIR:-/tmp}/cinderdeck-upstream-sync.XXXXXX.patch")"
trap 'rm -f "$PATCH_FILE"' EXIT

# Generate upstream diff excluding non-product directories and unused alchemy patches.
git diff --binary "$OLD_SHA" "$NEW_SHA" -- \
  ':(exclude).github' \
  ':(exclude).repos' \
  ':(exclude)apps/marketing' \
  ':(exclude)apps/docs' \
  ':(exclude)infra' \
  ':(exclude)packaging' \
  ':(exclude)patches/@alchemy.run__test@*.patch' \
  ':(exclude)patches/alchemy@*.patch' > "$PATCH_FILE"

printf 'Applying upstream diff into agent-runtime/ (3-way)...\n'
if ! git apply --3way --directory=agent-runtime "$PATCH_FILE"; then
  printf '\nUpstream merge produced conflicts in agent-runtime/. Resolve conflict markers, then run:\n' >&2
  printf '  node scripts/apply-cinderdeck-branding.mjs\n' >&2
  printf '  python3 scripts/check-branding.py\n' >&2
  exit 2
fi

# Update tracked upstream commit metadata.
python3 - "$STATE_FILE" "$NEW_SHA" <<'PY'
import json, sys, datetime
path, sha = sys.argv[1], sys.argv[2]
with open(path) as f:
    data = json.load(f)
data["commit"] = sha
data["syncedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
with open(path, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
PY

# Re-apply deterministic Cinderdeck branding and remove any reintroduced excluded dirs.
node "$ROOT_DIR/scripts/apply-cinderdeck-branding.mjs"

# Clean up any unused alchemy patches if upstream touched pnpm-workspace.yaml.
python3 - "$RUNTIME_SOURCE/pnpm-workspace.yaml" <<'PY'
import sys, re
p = sys.argv[1]
with open(p) as f:
    s = f.read()
s2 = re.sub(r'^  - infra/\*\n', '', s, flags=re.M)
s2 = re.sub(r'^  "@alchemy\.run/test@[^"]+": patches/[^\n]+\n', '', s2, flags=re.M)
s2 = re.sub(r'^  # A failed Artifacts\.cached[^\n]*\n  alchemy@[^:]+: patches/[^\n]+\n', '', s2, flags=re.M)
s2 = re.sub(r'^  alchemy@[^:]+: patches/[^\n]+\n', '', s2, flags=re.M)
if s2 != s:
    with open(p, "w") as f:
        f.write(s2)
PY
rm -f "$RUNTIME_SOURCE"/patches/@alchemy.run__test@*.patch "$RUNTIME_SOURCE"/patches/alchemy@*.patch

source "$ROOT_DIR/scripts/runtime-build-env.sh"
ensure_runtime_node

if [[ "$RUN_INSTALL" == "1" ]]; then
  CINDERDECK_UPDATE_LOCKFILE=1 install_runtime_dependencies
fi

python3 "$ROOT_DIR/scripts/check-branding.py"

if [[ "$RUN_TESTS" == "1" ]]; then
  export PATH="$(dirname "$NODE_BINARY"):$RUNTIME_SOURCE/node_modules/.bin:$PATH"
  (
    cd "$RUNTIME_SOURCE"
    effect-tsgo vp check --no-fmt --no-lint packages/contracts packages/shared packages/client-runtime apps/server apps/desktop apps/web
    vp test run apps/desktop/src/cinderdeck/CinderdeckHost.test.ts \
      apps/desktop/src/cinderdeck/capturePrompt.test.ts \
      apps/web/src/components/capturePrompt/capturePromptModels.test.ts \
      apps/server/src/excel/ExcelBenchmark.test.ts \
      apps/server/src/excel/ExcelDiagnostics.test.ts \
      apps/server/src/excel/ExcelDoctor.test.ts \
      apps/server/src/excel/ExcelManifest.test.ts \
      apps/server/src/excel/ExcelProbe.test.ts \
      apps/server/src/excel/ExcelProbeScript.test.ts \
      apps/server/src/excel/ExcelProbeSetup.test.ts \
      apps/server/src/excel/ExcelProbeStore.test.ts \
      apps/server/src/excel/ExcelWorkbook.test.ts \
      apps/server/src/excel/ExcelXml.test.ts \
      apps/server/src/excel/ExternalDebug.test.ts \
      apps/server/src/excel/ExternalDebugCDP.test.ts \
      apps/server/src/excel/ExternalDebugMac.test.ts \
      apps/server/src/mcp/toolkits/excel/excel.test.ts \
      apps/server/src/cinderdeck/NativeBridge.test.ts \
      apps/server/src/mcp/toolkits/cinderdeck/cinderdeck.test.ts \
      apps/web/src/components/excel/ExcelPanel.test.tsx \
      apps/web/src/components/excel/ExcelStudio.test.tsx \
      apps/web/src/components/excel/analyzeOfficeBatching.test.ts
  )
fi

printf 'Upstream sync complete (%s -> %s).\n' "${OLD_SHA:0:12}" "${NEW_SHA:0:12}"
