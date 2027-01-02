# Cinderdeck Excel Integration

Cinderdeck includes **Excel Studio** — a native macOS Microsoft Excel debugger, live Workbook Explorer, Office.js & Network profiler, Setup Doctor, and repeatable benchmark suite for Office.js add-in development across both **Mac App Store** and standalone Microsoft 365 Excel.

It also gives agents **live workbooks**: reading, checking and editing any workbook that is open in Excel for Mac, with no add-in, no attached window and nothing to install in the workbook.

## Live workbooks

Ask an agent about a workbook that is open in Excel. **Settings -> Excel -> Let agents use open workbooks** is on by default; while it is off, agents do not see these tools. It is separate from Computer use, which stays off until the user turns it on. macOS also asks once whether Cinderdeck may control Microsoft Excel; the panel's **Allow** button brings that prompt up.

- **Reading** covers unsaved changes and hidden sheets, and does not move the user's selection. Formulas copied along a row or column are shown once, as a pattern, so a large model stays readable.
- **Editing** happens in the open workbook. An edit is a list of steps that is kept or taken back as a whole: every cell is read back, and a formula that Excel silently refuses undoes the edit. An agent cannot overwrite filled cells that it has not read, or that changed since it read them.
- **Undo.** Excel's own Undo does not cover these edits. Each one is recorded with its previous contents and can be reverted from the panel or by the agent, also after a restart. Cells, formats and names changed since then are left alone and reported. An edit that was running when Cinderdeck stopped appears as **Unfinished** and can be reverted too. Changes are kept for 30 days, and at most 200 of them, in `excel-changes/` in the server's state folder. They hold cell contents in plain text and are readable only by the user.
- **Pausing** in the panel stops all agent edits until resumed, also after a restart.
- **Saving** is left to the user. A workbook stored online with AutoSave on may save and share each edit by itself.

Limits worth knowing:

- Excel answers nothing while a cell is being edited or a dialog is open. Calls then fail within a few seconds and say so.
- Reverting a deletion restores the cells, their number formats, and the formulas and names that read them. It does not restore fonts, fills, row heights, charts or comments.
- Formats are restored exactly for uniform ranges and for up to 120 cells of mixed formatting; beyond that, the change says what it cannot restore.
- `INDIRECT`, `OFFSET` and table references are not followed when tracing.
- Excel for Mac only. On other machines the tools report that the native helper is unavailable.

### Constraints for maintainers

The bridge is `agent-runtime/native/mac-external-debug/Workbook.swift`; the engine is `agent-runtime/apps/server/src/excel/ExcelLive.ts`. Excel's Apple Event interface fails in ways the code cannot show. Each of these was seen in Excel 16.107:

- A workbook or sheet that does not exist resolves to the **active** one without an error. Every call therefore checks the external address of its range first.
- `every cell of range` reads the sheet on screen, whichever sheet was asked for. Do not use it.
- Reading `value` of a block that holds an error can crash Excel. Values come from evaluating a guarded expression instead.
- A refused formula is dropped without an error, together with the rest of that write, and the cell keeps what it held. Only reading back shows it.
- A date or formula written to an unformatted cell changes its number format, also when it is put back.
- A cell inside a spilled result has a value and no formula. So does text of more than 8,192 characters, and it makes a read of several cells return a block of the wrong size.
- Range-level reads of mixed bold, italic, wrap, color or fill return a wrong value instead of "mixed".

## Architecture

1. **Native Mac Capture & Streaming Helper (`mac://local`)**:
   - Modular Swift helper (`agent-runtime/native/mac-external-debug/`) built universal (`arm64` + `x86_64`) via `node agent-runtime/scripts/cinderdeck/build-mac-external-debug.mjs` and verified via `node agent-runtime/scripts/cinderdeck/test-mac-external-debug.mjs` (in both private and public Accessibility modes).
   - Prewarmed **Core Image** JPEG encoding (`~3.0 ms` full / `~1.3 ms` half-scale motion at 2048×1400 on Apple Silicon), binary length-prefixed stdout frame pipe (eliminating base64 overhead), adaptive capture tiers (`parked` / `idle` / `watch` / `follow` / `burst` / `benchmark`), hard 520 KB frame cap with learned quality controller, `AXObserver`-backed focus caching, scoped accessibility snapshots (`window` / `taskpane` / `focused` + `diff`), `Native.appInfo` (Excel version & Mac App Store receipt detection), and opt-in input dispatch (`click`, `drag`, `scroll`, `type`, `key`, `focus`).
2. **Embedded Runtime, Push Streams & Loopback Probe v2**:
   - `subscribeExcelSessions`: Push stream of active attached sessions and macOS permission status.
   - `subscribeExcelProbe`: 120 ms batched push stream of Office.js telemetry (`Excel.run`, `context.sync` action counts & call sites, `fetch`/`xhr` timing, `performance.measure`, long-task jank, console/errors, Office.js batching diagnostics) plus live Excel/WebKit CPU & RAM samples.
   - **Bidirectional Loopback Command Channel** (`/__cinderdeck/excel-probe/channel`): Per-page token authenticated, loopback-only (with `X-Forwarded-For` validation) channel powering live Workbook inspection, A1/Named Range reading, taskpane DOM summary, guarded `Excel.run` / JS REPL evaluation, and instant taskpane reload — even on **Mac App Store Excel**, where Microsoft disables `OfficeWebAddinDeveloperExtras` / Web Inspector.
   - Automatic capture pausing (`pauseCapture` / `resumeCapture`) whenever the Excel panel is hidden, unmounted, or switched away from live window views.
3. **Excel Studio Web UI (`Excel` Right-Panel Surface & `/settings/excel`)**:
   - **Window, Inspector & Split Viewports**: Adaptive burst/backoff frame reading (`80 ms` post-input burst + instant wake), 50 ms wheel coalescing, non-passive `Cmd/Ctrl + wheel` zoom (`Fit`, `Width`, `100%`, `150%`, `200%`, `300%`), drag-to-pan (preserving `Space` typing while controlling), ordered text coalescing, `⌘⇧Esc` control release (preserving plain `Escape` passthrough to Excel), FPS/latency badge, and an **Excel Quick Actions** strip (`F9 Recalc`, `F2 Edit Cell`, `Bring to Front`, `Reload Taskpane`, `AX Snapshot`, `Copy Frame`).
   - **Workbook Explorer**: Live sheet tabs, active selection, A1 and worksheet-scoped Named Range reads, **Values / Formulas** toggle, Excel error cell highlighting (`#DIV/0!`, `#REF!`, `#SPILL!`, etc.), RFC-4180 CSV copy, taskpane DOM summary, and "Send to agent" prompt staging.
   - **Console & Live REPL**: Filterable real-time log & `OfficeExtension.Error` (`debugInfo`) feed paired with an interactive `Excel.run` / Raw JS REPL, command history, and one-click "Ask agent to fix" staging.
   - **Office & Net Telemetry**: Server- and client-computed **Office.js Batching Health** grade (A–D) detecting `sync-in-loop`, `empty-sync`, `unbounded-load`, `slow-sync`, `sync-failure`, and `main-thread-jank`, alongside correlated `Excel.run` → `context.sync` and network timing waterfalls.
   - **Excel Setup Doctor**: One-click environment checker with Mac App Store Excel detection, System Settings IPC deep links, XML/JSON manifest validation, Cinderdeck ledger-tracked `wef` sideloading with safe overwrite confirmation, two-step allowlisted WebKit cache cleanup (refusing while Excel runs), and reversible marker-delimited probe auto-patching (`webpack`, `vite`, `next`, `parcel`, `esbuild`, `html`).

## macOS Permissions

Cinderdeck uses macOS Privacy & Security permissions for local Excel capture and control, opened via the Desktop System Settings IPC bridge:

- **Automation** of Microsoft Excel (`automation`): Required for live workbooks. Denying it leaves everything else working.
- **Screen Recording** (`screen-recording`): Required to mirror Excel workbook and Web Inspector windows.
- **Accessibility** (`accessibility`): Required for opt-in window control (clicks, drags, scroll, typing, keyboard shortcuts) and automated benchmark steps.
- **App Management** (`app-management`) / **Full Disk Access** (`full-disk-access`): Optional for inspecting restricted Excel container caches when running Setup Doctor.

Both permissions can be checked and opened directly from the Excel Studio Doctor sheet, panel banner, or **Settings -> Excel** (`/settings/excel`).

## Enabling Excel Web Inspector (Standalone Office Builds)

On standalone Microsoft 365 Excel (non-App Store builds), toggle Web Inspector directly in **Excel Setup Doctor** or run once in Terminal and restart Excel:

```bash
defaults write com.microsoft.Excel OfficeWebAddinDeveloperExtras -bool true
```

Right-click inside your Excel add-in taskpane, choose **Inspect Element**, and undock the Web Inspector window. On **Mac App Store Excel**, Microsoft ignores `OfficeWebAddinDeveloperExtras`; use Cinderdeck's built-in **Probe DevTools** (`Workbook`, `Console`, `Office & Net`, `Performance`) instead.

## Probe Auto-Setup & Doctor

Open the **Setup** tab or **Doctor** sheet in Excel Studio to scan your active workspace automatically:

- Detects your bundler/framework (`webpack`, `vite`, `next`, `parcel`, `esbuild`, or static `html`), config file, Office.js manifests (with full XML/JSON validation reports), and taskpane entry files.
- Generates exact marker-delimited, SHA-256-guarded reversible patches (`applySetup` / `removeSetup`) that add the dev-only `/__cinderdeck` proxy (with `xfwd: true`) and probe loader, or copies snippets / stages an **Ask agent to set up** prompt.

## Performance Dashboard & Benchmarks

Switch to the **Performance** tab to monitor your add-in in real time while window capture pauses automatically:

- **KPI Tiles & Sparklines**: Office Syncs, Sync Latency (`p50` / `p95` / `p99`), Network Calls, Long Tasks / Jank, Office.js Batching Health grade, and live Excel & WebKit Process CPU % / RAM MB.
- **Interactive Benchmark Launcher & Baseline Diffing**: Launch presets (`Recalc (F9)`, `Taskpane click`, `Scroll grid`) or custom steps, pin baselines, compare deltas with **Regression** / **Improvement** / **Unchanged** verdicts, tag runs, export Markdown/JSON/CSV reports, stage optimization prompts, cancel running benchmarks, or delete old runs.

## Agent MCP Tools

Cinderdeck exposes the Excel integration to coding agents through `cinderdeck_excel_*` MCP tools:

- `cinderdeck_excel_cells` — Read any open workbook (`books`, `map`, `read`, `find`).
- `cinderdeck_excel_edit` — Edit it (`apply`, `revert`), or try inputs and restore them (`whatIf`).
- `cinderdeck_excel_analyze` — Find problems and trace formulas (`issues`, `precedents`, `dependents`), compare with an earlier state (`checkpoint`, `diff`), and list this thread's `changes`.

The remaining tools are for developing Office.js add-ins and for driving the Excel window itself:

- `cinderdeck_excel_window` — List active Excel sessions, discoverable `mac://local` windows, and macOS permission status.
- `cinderdeck_excel_open` — Launch Microsoft Excel (or another configured bundle ID) and wait for its window.
- `cinderdeck_excel_attach` / `cinderdeck_excel_detach` — Attach or detach a window session for the active thread.
- `cinderdeck_excel_read` — Read incremental window screenshots, frame capture stats, and debug events.
- `cinderdeck_excel_command` — Execute window actions (`click`, `drag`, `scroll`, `type`, `key`, `focus`, scoped `snapshot` with optional `diff`, `pauseCapture`, `resumeCapture`, `metrics`, or CDP commands on Web Inspector targets).
- `cinderdeck_excel_probe` — Manage the telemetry probe (`status`, `arm`, `disarm`, `read`, `reset`, `diagnose`, `setup`, `applySetup`, `removeSetup`).
- `cinderdeck_excel_workbook` — Inspect the live workbook (`snapshot`, `readRange`, `domSummary`, `clients`) over the loopback probe channel.
- `cinderdeck_excel_eval` — Evaluate `Excel.run` or raw JS expressions in the dev taskpane or trigger a taskpane `reload`.
- `cinderdeck_excel_doctor` — Run macOS Excel environment diagnostics (`check`) or apply targeted safe fixes (`fix`: `inspector.enable`/`disable`, `sideload.add`/`remove`, `cache.clear`).
- `cinderdeck_excel_benchmark` — Start, inspect, list, compare, tag, export (`json`/`markdown`/`csv`), cancel, or delete repeatable Excel performance benchmark runs.

When an agent attaches a workbook or Web Inspector for the active thread, Cinderdeck automatically opens the **Excel** right-panel surface so you can follow along live.

## Settings & Custom External App Profiles

Open **Settings -> Excel** (`/settings/excel`) to:

- Enable or disable the pinned Excel integration profile.
- Copy the `OfficeWebAddinDeveloperExtras` Terminal command.
- Verify macOS Screen Recording and Accessibility permissions.
- Add, edit, or remove custom macOS External App Profiles (such as Microsoft Word, PowerPoint, or custom desktop apps) stored in client settings.
