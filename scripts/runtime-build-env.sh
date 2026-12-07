#!/usr/bin/env bash
# Sourced by the whole-app builder and sync scripts. Tool downloads stay inside this clone.
read_runtime_node_version() {
  local pkg="${RUNTIME_SOURCE:-$ROOT_DIR/agent-runtime}/package.json"
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["engines"]["node"])' "$pkg"
}

ensure_runtime_node() {
  local required_version
  required_version="$(read_runtime_node_version)"
  local candidate="${CINDERDECK_NODE_BINARY:-$(command -v node || true)}"
  if [[ -n "$candidate" && -x "$candidate" ]] && "$candidate" -e 'process.exit(process.versions.node === process.argv[1] ? 0 : 1)' "$required_version" 2>/dev/null; then
    NODE_BINARY="$candidate"
    return
  fi
  [[ -z "${CINDERDECK_NODE_BINARY:-}" ]] || fail "CINDERDECK_NODE_BINARY must point to Node $required_version."
  local node_arch archive tools_dir download checksum
  case "$(uname -m)" in arm64) node_arch=arm64 ;; x86_64) node_arch=x64 ;; *) fail "Unsupported build host." ;; esac
  tools_dir="$ROOT_DIR/.build/toolchains"
  archive="node-v${required_version}-darwin-$node_arch.tar.gz"
  NODE_BINARY="$tools_dir/node-v${required_version}-darwin-$node_arch/bin/node"
  if [[ ! -x "$NODE_BINARY" ]]; then
    mkdir -p "$tools_dir"
    download=$(mktemp -d "$tools_dir/.node-download.XXXXXX")
    printf 'Downloading Node %s into this checkout.\n' "$required_version"
    if ! curl --fail --location --retry 3 "https://nodejs.org/dist/v${required_version}/$archive" -o "$download/$archive" \
      || ! curl --fail --location --retry 3 "https://nodejs.org/dist/v${required_version}/SHASUMS256.txt" -o "$download/SHASUMS256.txt"; then
      fail "Node download failed; retry or set CINDERDECK_NODE_BINARY. Download retained: $download"
    fi
    checksum=$(awk -v name="$archive" '$2 == name {print $1}' "$download/SHASUMS256.txt")
    [[ "$checksum" =~ ^[a-f0-9]{64}$ ]] || fail "Node archive checksum missing."
    [[ "$(shasum -a 256 "$download/$archive" | awk '{print $1}')" == "$checksum" ]] || fail "Node archive checksum mismatch."
    tar -xzf "$download/$archive" -C "$tools_dir"
    rm -rf "$download"
  fi
}

ensure_runtime_pnpm() {
  local pnpm_version npm_binary pnpm_dir
  pnpm_version=$("$NODE_BINARY" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).packageManager.split("@")[1]' "$RUNTIME_SOURCE/package.json")
  pnpm_dir="$ROOT_DIR/.build/toolchains/pnpm-${pnpm_version}"
  PNPM_BIN_DIR="$pnpm_dir/node_modules/.bin"
  if [[ ! -x "$PNPM_BIN_DIR/pnpm" ]]; then
    npm_binary="$(dirname "$NODE_BINARY")/npm"
    [[ -x "$npm_binary" ]] || fail "Node installation lacks npm to bootstrap pnpm@$pnpm_version."
    mkdir -p "$pnpm_dir"
    printf 'Installing pinned pnpm %s into this checkout.\n' "$pnpm_version"
    PATH="$(dirname "$NODE_BINARY"):$PATH" "$npm_binary" install --prefix "$pnpm_dir" --no-save --silent "pnpm@$pnpm_version"
  fi
}

install_runtime_dependencies() {
  ensure_runtime_pnpm
  local lockfile_flags=("--frozen-lockfile")
  if [[ "${CINDERDECK_UPDATE_LOCKFILE:-0}" == "1" ]]; then
    lockfile_flags=("--no-frozen-lockfile")
  fi
  printf 'Installing agent runtime dependencies (pnpm %s).\n' "$("$PNPM_BIN_DIR/pnpm" --version)"
  (cd "$RUNTIME_SOURCE" && CI=true VP_GIT_HOOKS=0 PATH="$PNPM_BIN_DIR:$(dirname "$NODE_BINARY"):$PATH" "$PNPM_BIN_DIR/pnpm" install "${lockfile_flags[@]}")
}
