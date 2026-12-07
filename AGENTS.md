# Cinderdeck

Cinderdeck is one unified macOS super app built on upstream [T3 Code](https://github.com/pingdotgg/t3code) (`agent-runtime/`) wrapped in Cinderdeck's native macOS capture, recording, editing, history, and clipboard host (`Cinderdeck/`).

## Architecture

- **`agent-runtime/`** — Upstream T3 Code desktop/web/server/mobile runtime, keeping internal `@t3tools/*` package names, filenames, protocol identifiers, and storage keys intact so upstream merges stay conflict-free.
  - Isolated Cinderdeck overlay:
    - `apps/desktop/src/cinderdeck/` — Native parent pipe (`CinderdeckHost`), Capture Prompt ("Ask agent…") IPC, and live Repro log bridge (preview browser console/network + terminal output).
    - `apps/web/src/components/capturePrompt/` — Capture Prompt ("Ask agent…") dialog, presets, model picker, and terminal log forwarder.
    - `apps/server/src/excel/`, `apps/web/src/components/excel/`, `packages/contracts/src/excel.ts`, `native/mac-external-debug/` — Excel add-in integration, performance probe, benchmarks, and native window/Inspector control.
- **`Cinderdeck/`** — Native macOS Swift/SwiftUI host owning app identity, capture permissions, screenshots (area, window, fullscreen, scrolling, OCR, Smart Element), screen recording with synchronized runtime/CDP logs (`Repro`), Annotate editor, Video Editor (with synced logs panel), Quick Access floating cards, Capture & Clipboard History (with favorites & groups), Ask-Agent handoff, and Sparkle updates.

## Build, Branding, and Upstream Sync

- Build the complete macOS app with `scripts/build-unified.sh`.
- Apply user-facing Cinderdeck branding idempotently with `node scripts/apply-cinderdeck-branding.mjs` and verify with `python3 scripts/check-branding.py`.
- Sync with upstream `pingdotgg/t3code` using `./scripts/sync-upstream-t3.sh` (see `docs/UPSTREAM_SYNC.md`).
- Do not reintroduce upstream-only marketing, docs, Cloudflare relay/infra, `.repos`, or hosted GitHub Actions workflows. Preserve original licenses, copyright notices, protocol fixtures, and compatibility storage keys.

## Working Rules

Preserve unrelated uncommitted work. Stop only processes you started and tracked; never kill by name or path matching. Never use live user data for development. Run checks appropriate to the changed surfaces and describe any unverified runtime behavior. Do not install, launch a browser/device, publish, merge, or create a PR without authorization for that action.
