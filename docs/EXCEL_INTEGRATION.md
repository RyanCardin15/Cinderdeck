# Cinderdeck Excel Integration

Cinderdeck includes native macOS Microsoft Excel integration for Office.js add-in development, interactive workbook & Web Inspector mirroring, live performance telemetry, and repeatable workflow benchmarks.

## Architecture

1. **Native Mac Capture Helper (`mac://local`)**: Captures workbook and undocked Web Inspector windows via ScreenCaptureKit, skips unchanged frames, and executes opt-in Accessibility input actions (`click`, `drag`, `scroll`, `type`, `key`, `focus`).
2. **Embedded Runtime & Push Streams**:
   - `subscribeExcelSessions`: Push stream of active attached sessions and macOS permission status (zero client polling).
   - `subscribeExcelProbe`: 120 ms batched push stream of Office.js telemetry events (`Excel.run`, `context.sync`, `fetch`/`xhr`, `performance.measure`, long-task jank, console/errors) plus live Excel/WebKit CPU & RAM samples.
   - Automatic capture pausing (`pauseCapture` / `resumeCapture`) whenever the Excel panel is hidden, unmounted, or switched to the Performance or Probe Setup tabs.
3. **Web UI (`Excel` Right-Panel Surface & `/settings/excel`)**:
   - **One-Click Connect Excel**: Discovers `mac://local` targets, auto-attaches a single running workbook plus its unambiguous undocked Web Inspector, presents a clean workbook picker when multiple workbooks are open, or launches Microsoft Excel if it is not running.
   - **Window & Split Viewports**: Zoom presets (`Fit`, `Width`, `100%`, `150%`, `200%`, `300%`), pixel-exact normalized pointer mapping, explicit opt-in **Control Window** toggle (auto-disarms on hide/disconnect/error), inline Send Text / Formula bar, collapsible Action & Event Audit Trail, and portal-based **Expand / Popout** view.
   - **Resolve Window Conflict Modal**: Safely detaches and transfers a window if another Cinderdeck thread already holds it.

## macOS Permissions

Cinderdeck requires two macOS Privacy & Security permissions for local Excel capture and control:

- **Screen Recording** (`x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture`): Required to mirror Excel workbook and Web Inspector windows.
- **Accessibility** (`x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`): Required for opt-in window control (clicks, drags, scroll, typing, keyboard shortcuts) and automated benchmark steps.

Both permissions can be checked directly from the Excel panel diagnostics banner or **Settings -> Excel** (`/settings/excel`).

## Enabling Excel Web Inspector

To inspect Office.js taskpanes inside Microsoft Excel on macOS, enable WebKit developer extras once in Terminal and restart Excel:

```bash
defaults write com.microsoft.Excel OfficeWebAddinDeveloperExtras -bool true
```

Right-click inside your Excel add-in taskpane, choose **Inspect Element**, and undock the Web Inspector window. Cinderdeck automatically detects and attaches it alongside your workbook for **Inspector** and **Split** views.

## One-Click Probe Setup

Open the **Probe Setup** tab in the Excel panel to scan your active workspace automatically:

- Detects your bundler (`webpack`, `vite`, `next`, or `esbuild`), config file, Office.js manifests, and HTML/taskpane entry files.
- Shows live status badges for **Proxy configured** (`/__cinderdeck` -> `http://127.0.0.1:47823`) and **Probe loader installed** (`<script src="/__cinderdeck/excel-probe.js" defer></script>`).
- Provides copyable dev-only snippets and an **Ask agent to set up probe** action that inserts a tailored setup prompt directly into the active thread composer.

## Performance Dashboard & Benchmarks

Switch to the **Performance** tab to monitor your add-in in real time while capture automatically pauses to keep overhead minimal:

- **KPI Tiles**: Office Syncs (count & failures), Sync Latency (`p50` / `p95` / `p99`), Network Calls (requests, transferred bytes, errors), Long Tasks / Jank (count & max stall), and live Excel & WebKit Process CPU % / RAM MB.
- **Live Telemetry Stream**: Filterable by severity (`All`, `Info`, `Warning`, `Error`) and category (`All`, `Office`, `Network`, `Measures`, `Console`, `Jank`).
- **Named `performance.measure` Breakdown**: Aggregated `count`, `p50`, `p95`, `p99`, and `max` durations.
- **Saved Benchmark Runs & Baseline Diffing**: Inspect historical runs, compare any run interactively against any baseline with step-by-step `Δ p50` / `Δ p95` percentages and **Regression** / **Improvement** / **Unchanged** verdicts, cancel running benchmarks, or delete old runs.

## Agent MCP Tools

Cinderdeck exposes the Excel integration to coding agents through `cinderdeck_excel_*` MCP tools:

- `cinderdeck_excel_discover` — List open macOS Excel, Web Inspector, or external app windows.
- `cinderdeck_excel_open` — Launch Microsoft Excel (or another configured bundle ID) and wait for its window.
- `cinderdeck_excel_attach` / `cinderdeck_excel_detach` — Attach or detach a window session for the active thread.
- `cinderdeck_excel_read` — Read incremental window screenshots, frame capture stats, and debug events.
- `cinderdeck_excel_command` — Execute window actions (`click`, `drag`, `scroll`, `type`, `key`, `focus`, `snapshot`, `pauseCapture`, `resumeCapture`, `metrics`, or CDP commands on Web Inspector targets).
- `cinderdeck_excel_probe` — Inspect project probe setup, arm/disarm/reset telemetry collection, or read probe summaries and events.
- `cinderdeck_excel_benchmark` — Start, monitor, list, compare, cancel, or delete repeatable Excel performance benchmark runs.

When an agent attaches a workbook or Web Inspector for the active thread, Cinderdeck automatically opens the **Excel** right-panel surface so you can follow along live.

## Settings & Custom External App Profiles

Open **Settings -> Excel** (`/settings/excel`) to:

- Enable or disable the pinned Excel integration profile.
- Copy the `OfficeWebAddinDeveloperExtras` Terminal command.
- Verify macOS Screen Recording and Accessibility permissions.
- Add, edit, or remove custom macOS External App Profiles (such as Microsoft Word, PowerPoint, or custom desktop apps) stored in client settings.
