# Upstream T3 Code Sync Automation

Cinderdeck embeds upstream [T3 Code](https://github.com/pingdotgg/t3code) in `agent-runtime/` while keeping internal `@t3tools/*` package names, filenames, protocol identifiers, and storage keys intact. Cinderdeck's additions live in isolated directories (`apps/desktop/src/cinderdeck/`, `apps/web/src/components/capturePrompt/`, `apps/server/src/excel/`, `apps/web/src/components/excel/`, `packages/contracts/src/excel.ts`) and user-facing branding is applied idempotently via `scripts/apply-cinderdeck-branding.mjs`.

## Manual Sync

Check whether upstream has new commits:

```bash
./scripts/sync-upstream-t3.sh --check
```

Sync upstream into a fresh branch, reapply branding, refresh dependencies, and run checks:

```bash
./scripts/sync-upstream-t3.sh --branch "sync/upstream-t3-$(date +%Y-%m-%d)"
```

## Automated Schedule

A recurring Cinderdeck/T3 scheduled task runs twice weekly (Mondays and Thursdays at 09:00 local time) to:
1. Run `./scripts/sync-upstream-t3.sh --check`
2. If upstream has advanced, create a `sync/upstream-t3-YYYY-MM-DD` branch, apply the 3-way upstream sync, resolve any minor hook-in conflicts, run `node scripts/apply-cinderdeck-branding.mjs`, `python3 scripts/check-branding.py`, package typechecks, and focused tests
3. Open or update a pull request against `main` for review.

## What Stays Excluded

`agent-runtime/.upstream-t3.json` tracks the exact synced upstream SHA and excluded upstream-only paths (`.github`, `.repos`, `apps/marketing`, `apps/docs`, `infra`, `packaging`).
