---
name: cinderdeck-record-session
description: Record a macOS app window, display, region, or headless Chromium session with Cinderdeck, drive UI walkthroughs with Computer Use, render studio promo videos and GIFs, and capture bug repros with synchronized logs and single-call visual QA.
---

# Record a session with Cinderdeck

Cinderdeck captures hardware-accelerated macOS video (window, display, region, or headless/CDP Chromium), syncs timeline markers, logs, and Computer Use interaction telemetry into `RecordingMetadata` v6, inspects recordings via single-call contact sheets, and renders studio-grade promo videos and GIFs on Metal + VideoToolbox.

- **In-app agents:** discover the 5 `cinderdeck_*` MCP tools and `computer_*` tools via `tool_search` (`"cinderdeck"` or `"computer"`).
- **Shell / external agents:** use the native `cinderdeck` CLI (`cinderdeck status`, `cinderdeck windows`, `cinderdeck capture`, `cinderdeck repro ...`, `cinderdeck promo ...`).
- **End-to-end recipes:** see [promo & walkthrough workflows](references/promo-workflows.md) for copy-pasteable native app promo, fast bug-repro, and headless Retina browser recipes.
- **Reviewing finished recordings:** use the `cinderdeck-review-recording` skill.

## Fast path: 4-step studio promo & app walkthrough

1. **Discover & stage:** call `computer_status({ includeWindows: true })` (`<2ms`) to get the target `windowId`, take a fast `computer_snapshot({ app, includeImage: true, imageFormat: "jpeg" })`, and frame the window cleanly with `computer_action` `stage` (`1280×720` or `1440×900`, `center: true`).
2. **Start recording:** call `cinderdeck_record_start({ preset: "promo", windowId, title })` — captures at 60 fps HEVC with `waitForFirstFrame: true`, hides floating controls, and enables `autoSyncComputerUse: true` so every click, drag, keystroke, and pointer path lands in `RecordingMetadata` v6.
3. **Choreograph & stop:** drive the flow with `computer_action({ snapshotId, cursorMode: "cinematic", snapshot: "none", steps: [...] })` using `wait_for`, `typingDelayMs`, `smooth: true` scrolls, and dynamic `{ name, role }` targets; drop beats with `cinderdeck_record_control({ action: "mark", ... })`, then call `cinderdeck_record_control({ action: "stop" })`.
4. **Render & visually QA:** call `cinderdeck_promo_render({ recordingId, preset: "studio", includeContactSheet: true })` (or `"social_vertical"`, `"gif_demo"`, `"minimal"`) and verify the single inline 4×3 contact sheet before delivering.

See [references/promo-workflows.md](references/promo-workflows.md) for full copy-pasteable tool calls, CLI commands, and custom render specs.

## Tool & CLI reference

| Task | In-App MCP Tool | Native `cinderdeck` CLI |
| --- | --- | --- |
| Status, permissions, windows, silent screenshots | `cinderdeck_capture` (`mode: "status" \| "windows" \| "screenshot"`) | `cinderdeck status`, `cinderdeck windows [query]`, `cinderdeck capture ...` |
| Fast `<2ms` window list + Computer Use permissions | `computer_status({ includeWindows: true })` | `cinderdeck windows [query]` |
| Start recording (window / display / area / headless / CDP) | `cinderdeck_record_start` (`preset: "promo" \| "repro" \| "fast"`) | `cinderdeck repro start ...` |
| Control, mark, append logs, list, summary, logs, export, open | `cinderdeck_record_control` (`action: "status" \| "mark" \| "append_logs" \| "pause" \| "resume" \| "stop" \| "cancel" \| "list" \| "summary" \| "logs" \| "export" \| "open"`) | `cinderdeck repro status\|mark\|append\|pause\|resume\|stop\|cancel\|list\|show\|logs\|export\|open` |
| Visual QA (4×3 contact sheet or specific frames) | `cinderdeck_record_inspect` (`mode: "contact_sheet" \| "frames"`) | `cinderdeck repro contact-sheet`, `cinderdeck repro frame`, `cinderdeck promo qa` |
| Studio promo MP4 / vertical social / streaming GIF | `cinderdeck_promo_render` (`preset: "studio" \| "minimal" \| "social_vertical" \| "gif_demo"`) | `cinderdeck promo render --spec <json> \| --source <mp4> --out <mp4> ...` |

CLI commands print JSON unless noted. `cinderdeck promo render` and `cinderdeck promo qa` also work standalone without the GUI running.

## Recording presets (`cinderdeck_record_start`)

| Preset | Video settings | Defaults | Best for |
| --- | --- | --- | --- |
| `promo` | 60 fps, `high`, `hevc` | `inputSourceMode: "synthetic"`, `showControlsPanel: false`, `waitForFirstFrame: true`, `autoSyncComputerUse: true`, headless `deviceScaleFactor: 2` | Product demos, app walkthroughs, studio promo renders |
| `repro` | 30 fps, `medium`, `h264` | `showControlsPanel: false`, `waitForFirstFrame: true` | Bug repros, UI verification, synced log evidence |
| `fast` | 30 fps, `low`, `h264` | `fastStart: false`, `waitForFirstFrame: true` | Rapid automated checks and tight iteration loops |

## 0. Preflight

Check recording state and permissions once before starting:

- **MCP:** `cinderdeck_record_control({ action: "status" })` and `computer_status({ includeWindows: true })` (or `cinderdeck_capture({ mode: "status" })`).
- **CLI:**
  ```bash
  cinderdeck status
  cinderdeck repro status        # must show idle / not recording (only one recording at a time)
  ```

Handle blockers immediately:
- `cinderdeck: command not found`: ask the user to install Cinderdeck or enable its CLI link.
- Missing **Screen Recording** or **Accessibility** permission: tell the user which permission to grant in System Settings → Privacy & Security, then relaunch Cinderdeck. Never alter system settings or retry in a loop. (Headless Chromium recording does not require Screen Recording permission.)
- `busy`: another recording is already running. Never cancel someone else's recording — wait or ask the user.

## 1. Choose & stage the capture target

| Situation | Target |
| --- | --- |
| A running macOS app or browser window | `windowId` from `computer_status({ includeWindows: true })` or `cinderdeck_capture({ mode: "windows" })` (`cinderdeck repro windows [query]`) |
| Multiple windows, cross-app flows, or a window that opens later | `display: "main"` (or display index) or `rect: { x, y, width, height }` |
| A silent still screenshot (no video needed) | `cinderdeck_capture({ mode: "screenshot", target: "window" \| "display" \| "area" \| "active_window", format: "jpeg" })` |
| A clean headless Chromium page (no screen permission needed) | `headlessUrl: "http://localhost:3000"` (`cinderdeck repro start --headless <url>`); pair with `preset: "promo"` for Retina `deviceScaleFactor: 2` |
| An existing Playwright / Puppeteer Chromium instance | `cdpEndpoint: "http://127.0.0.1:9222"` + `pageId` (`cinderdeck repro start --cdp ... --page-id ...`) |

**Window capture rules:**
- **Never steal user focus.** `cinderdeck_capture`, `cinderdeck_record_*`, and `computer_*` operate in the background. Do not activate or foreground windows unless the user explicitly asks.
- **Stage before recording.** Use `computer_action` `stage` (`width: 1280, height: 720, center: true` or `1440×900`) before `cinderdeck_record_start`. The recording follows window moves and keeps the starting dimensions.
- Window capture includes the target app's menus, popovers, dropdowns, and sheets while excluding overlapping windows of other apps and Cinderdeck's own windows.
- Window IDs change when a window closes and reopens; re-list windows after reopening. Prefer `windowId` over fuzzy `window` title matching.

## 2. Record, drive, and mark

- Always set `title` and a task-appropriate `maxSeconds` (default `300`, max `3600`).
- All presets enable `waitForFirstFrame: true`, so `cinderdeck_record_start` returns only after the first video frame is written — no blind startup sleep needed.
- **Pair with `computer_*` cleanly:**
  - Use `imageFormat: "jpeg"` on `computer_snapshot` (3–5× faster encode, 5–10× smaller payloads).
  - Use `cursorMode: "cinematic"` for promo recordings (clean cursor with smooth 180–420 ms glides, no agent name pill or highlight box), and `"instant"` or `"hidden"` (0 ms overhead) for fast bug repros.
  - Set `snapshot: "none"` on mid-recording `computer_action` batches to skip the closing AX walk (50–90% faster choreography).
  - Use `wait_for` (`name`, `role`, `text`, `disappear`, `timeoutMs`) instead of fixed sleeps, `typingDelayMs` on `type` for natural demo typing, `smooth: true` on `scroll` for 60 Hz ease-out motion, and `{ name, role }` targets to re-resolve newly opened dialogs/popovers within a single batch.
  - With `preset: "promo"` (`autoSyncComputerUse: true`), pointer motion, clicks, drags, keystrokes, and window staging are synced automatically into `RecordingMetadata` v6 to drive auto-zoom, click ripples, and keystroke HUDs during promo rendering.
- **Mark *before* each action**, and record check outcomes with pass/fail + observations:
  ```bash
  cinderdeck repro mark "Click 'Pay'"
  # ...perform action and wait for settled state...
  cinderdeck repro mark "Order confirmation visible" --pass
  cinderdeck repro mark "Total shows \$42.00" --fail --detail "Shows \$0.00"
  ```
  Over MCP: `cinderdeck_record_control({ action: "mark", label: "...", kind: "pass" | "fail" | "note", detail: "..." })`. Any `fail` mark sets the recording verdict to **failed**.

## 3. Sync logs on the timeline

- **Headless / CDP recordings** capture browser console messages, uncaught exceptions, failed requests, and HTTP 4xx/5xx automatically — do not append duplicates.
- **Screen / window recordings** can attach browser, network, or process logs live:
  - MCP: `cinderdeck_record_control({ action: "append_logs", lines: [...], source: "browser" | "network" | "app", level: "info" | "warning" | "error" })`
  - CLI:
    ```bash
    cinderdeck repro append "Uncaught TypeError: price is undefined (cart.js:42)" --source browser
    cinderdeck repro append "POST /api/pay 500" --source network --level error
    some-command | cinderdeck repro append --source app
    ```
- Append right after observing new errors so timestamps stay tight to the action, and flush once more right before stopping.

## 4. Stop, visually QA in one call, and render or export

Stop **before** closing the recorded window or browser:

- **Stop:** `cinderdeck_record_control({ action: "stop" })` / `cinderdeck repro stop` — returns `recordingId`, video path, `logFile`, metadata path, verdict, and marker/error times.
- **Single-call visual QA (always inspect before claiming success):**
  - MCP: `cinderdeck_record_inspect({ recordingId, mode: "contact_sheet" })` returns a 4×3 timestamped JPEG grid with burned-in marker badges in ONE image read. Drill into full-res frames only when needed: `cinderdeck_record_inspect({ recordingId, mode: "frames", moments: ["first_error", "end"] })` (or `timestamps: [4.2, 11.8]`).
  - CLI:
    ```bash
    cinderdeck repro contact-sheet <id> --out /tmp/qa.jpg
    cinderdeck repro frame <id> --at "marker:Total shows,first_error,end"
    cinderdeck repro logs <id> --around first_error --span 5 --level warning
    ```
- **Render studio promo, vertical cut, or GIF:**
  - MCP: `cinderdeck_promo_render({ recordingId, preset: "studio" | "minimal" | "social_vertical" | "gif_demo", includeContactSheet: true })` automatically loads the recording and its v6 `RecordingMetadata` and returns the output file path plus an inline QA contact sheet.
  - CLI:
    ```bash
    cinderdeck promo render --source /path/to/recording.mp4 --out /tmp/promo.mp4 \
      --gif /tmp/demo.gif --contact-sheet /tmp/promo-qa.jpg
    cinderdeck promo qa --video /tmp/promo.mp4 --out /tmp/promo-qa.jpg --columns 4 --rows 3
    ```
- **Share / cleanup:**
  - Export bundle: `cinderdeck_record_control({ action: "export", recordingId, zip: true })` / `cinderdeck repro export <id> --zip`.
  - Discard your own failed attempt: `cinderdeck_record_control({ action: "cancel" })` / `cinderdeck repro cancel` (never cancels a user-started recording).
  - Open in Cinderdeck's editor only when the user asks: `cinderdeck_record_control({ action: "open", recordingId })` / `cinderdeck repro open <id>`.
- **Report to the user:** verdict or render summary, output file paths (MP4 / GIF / export zip / `logFile`), and video timestamps of any issues.

## Checklist

- [ ] Preflight clean: recorder is idle and required permissions (or headless Chromium) are ready
- [ ] Target selected by `windowId` (staged cleanly if demoing), `display`/`rect`, or `headlessUrl`/`cdpEndpoint` — without stealing user focus
- [ ] Appropriate preset chosen (`promo`, `repro`, or `fast`), with `title` and `maxSeconds` set
- [ ] Actions driven cleanly (`cursorMode: "cinematic"` + `snapshot: "none"` for promos; `"instant"`/`"hidden"` for fast repros; `wait_for` instead of blind sleeps)
- [ ] Key beats marked before actions and checks marked pass/fail after settling
- [ ] Relevant logs captured automatically (headless/CDP) or appended before stop
- [ ] Stopped, verified via a contact sheet (and targeted frames if needed), rendered/exported, and paths + verdict reported
