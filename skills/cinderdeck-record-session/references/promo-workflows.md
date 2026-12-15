# Promo & Walkthrough Workflows

Concrete end-to-end recipes for recording macOS apps and headless web apps with Cinderdeck + Computer Use, inspecting results in a single contact-sheet call, and rendering studio promo videos and GIFs on Metal + VideoToolbox.

---

## Recipe 1: Native Mac App Walkthrough & Studio Promo Video

Produces a crisp 60 fps HEVC recording with automatic click/keystroke/pointer telemetry (`RecordingMetadata` v6) and renders a polished 16:9 studio promo MP4 — plus optional GIF or 9:16 social cut — without ever stealing user focus.

### 1. Discover window & inspect UI (fast JPEG)

```json
// 1a. Fast (<2 ms) window & permission discovery
computer_status({ "includeWindows": true })
// -> find { id: 4312, app: "Notes", title: "Release Plan", bounds: ... }

// 1b. Inspect UI elements with a lightweight JPEG preview
computer_snapshot({
  "app": "Notes",
  "includeImage": true,
  "imageFormat": "jpeg",
  "imageQuality": 0.8,
  "maxImageSide": 1440
})
```

### 2. Stage the window cleanly before recording

Frame the window to a standard 16:9 canvas (`1280×720` or `1440×900`), centered on screen, before recording begins so the capture starts at exact dimensions with no awkward resize jump:

```json
computer_action({
  "snapshotId": "<snapshotId>",
  "steps": [
    { "action": "stage", "width": 1280, "height": 720, "center": true }
  ],
  "snapshot": "full"
})
```

### 3. Start 60 fps HEVC promo recording

`preset: "promo"` enables 60 fps, `high` quality, `hevc`, `inputSourceMode: "synthetic"`, `showControlsPanel: false`, `waitForFirstFrame: true`, and `autoSyncComputerUse: true`:

```json
cinderdeck_record_start({
  "preset": "promo",
  "windowId": 4312,
  "title": "Notes Quick Capture Demo",
  "maxSeconds": 120
})
```

`cinderdeck_record_start` returns only after the first frame is written — start driving immediately.

### 4. Choreograph the walkthrough smoothly

Use `cursorMode: "cinematic"` (clean promo cursor with 180–420 ms ease glides, no agent badge or highlight box) and `snapshot: "none"` (skips the closing AX walk for 50–90% faster mid-recording batches). Combine `wait_for`, organic `typingDelayMs`, `smooth: true` scrolls, and intra-batch `{ name, role }` re-resolution across dialogs/popovers:

```json
// Mark chapter 1 just before acting
cinderdeck_record_control({
  "action": "mark",
  "label": "Create new note"
})

computer_action({
  "snapshotId": "<stagedSnapshotId>",
  "cursorMode": "cinematic",
  "snapshot": "none",
  "steps": [
    { "action": "click", "name": "New Note", "role": "button" },
    { "action": "wait_for", "role": "textArea", "timeoutMs": 3000 },
    {
      "action": "type",
      "role": "textArea",
      "text": "Q4 Launch Checklist\n- Hardware-accelerated promo renderer\n- Instant contact-sheet QA",
      "typingDelayMs": 36
    },
    { "action": "wait", "ms": 400 },
    { "action": "scroll", "role": "textArea", "deltaY": -320, "smooth": true },
    { "action": "wait", "ms": 500 }
  ]
})

// Mark chapter 2 (dialogs/popovers re-resolve by { name, role } in the same batch)
cinderdeck_record_control({
  "action": "mark",
  "label": "Open Share popover"
})

computer_action({
  "snapshotId": "<stagedSnapshotId>",
  "cursorMode": "cinematic",
  "snapshot": "none",
  "steps": [
    { "action": "click", "name": "Share", "role": "button" },
    { "action": "wait_for", "name": "Copy Link", "role": "button", "timeoutMs": 3000 },
    { "action": "hover", "name": "Copy Link", "role": "button" },
    { "action": "wait", "ms": 600 }
  ]
})
```

### 5. Stop recording

```json
cinderdeck_record_control({ "action": "stop" })
// -> returns { recordingId, video, metadataPath, logFile, durationSeconds, ... }
```

### 6. Render the studio promo & inspect in ONE call

`cinderdeck_promo_render` automatically reads the recording and its synced `RecordingMetadata` v6 (clicks, drags, keystrokes, pointer track). Setting `includeContactSheet: true` returns the rendered MP4 path plus an inline 4×3 QA contact sheet:

```json
cinderdeck_promo_render({
  "recordingId": "<recordingId>",
  "preset": "studio",
  "includeContactSheet": true
})
```

What `"studio"` applies automatically:
- 16:9 canvas with `tahoe-dark` studio gradient background, `64px` padding, `16px` rounded corners, soft drop shadow, and subtle glass frame border.
- Smooth auto-zoom camera following clustered clicks and drags (pan-linking nearby actions without bounce).
- Subtle click ripples and keystroke HUD synchronized to your `computer_action` steps.

Inspect the returned 4×3 contact sheet before delivering. If there is dead air at the start/end or you want a different backdrop or title badge, re-render with overrides (takes only seconds on Metal + VideoToolbox):

```json
cinderdeck_promo_render({
  "recordingId": "<recordingId>",
  "preset": "studio",
  "trimStart": 0.6,
  "trimEnd": 14.2,
  "canvas": {
    "background": { "kind": "gradient", "preset": "aurora", "angle": 135 }
  },
  "overlays": {
    "titleCard": {
      "title": "Quick Capture",
      "subtitle": "Built with Cinderdeck",
      "startTime": 0.0,
      "duration": 2.4,
      "position": "top-left"
    }
  },
  "includeContactSheet": true
})
```

### 7. Optional derivative cuts (GIF & 9:16 social)

```json
// O(1) RAM streaming deduplicated GIF for docs / PRs / READMEs
cinderdeck_promo_render({
  "recordingId": "<recordingId>",
  "preset": "gif_demo"
})

// 9:16 vertical social cut for Reels / Shorts / X
cinderdeck_promo_render({
  "recordingId": "<recordingId>",
  "preset": "social_vertical",
  "includeContactSheet": true
})
```

### Equivalent standalone CLI flow

Works from any terminal or external agent — `cinderdeck promo render` and `cinderdeck promo qa` even run standalone without the Cinderdeck GUI open:

```bash
cinderdeck windows Notes
cinderdeck repro start --window-id 4312 --preset promo --title "Notes Quick Capture Demo" --max 120
# ...drive app and run `cinderdeck repro mark "..."` at key moments...
cinderdeck repro stop

# Render MP4 + GIF + 4x3 QA contact sheet in one pass
cinderdeck promo render \
  --source /path/to/recording.mp4 \
  --out /tmp/notes-promo.mp4 \
  --gif /tmp/notes-demo.gif \
  --contact-sheet /tmp/notes-qa.jpg

# Or render from a full PromoRenderSpec JSON file
cinderdeck promo render --spec /tmp/promo-spec.json

# Generate a contact sheet for any existing video
cinderdeck promo qa --video /tmp/notes-promo.mp4 --out /tmp/notes-qa.jpg --columns 4 --rows 3
```

---

## Recipe 2: Ultra-Fast Automated Walkthrough / Bug Repro

Optimized for minimum latency, small token/image footprints, and rock-solid failure evidence.

### 1. Discover & start recording (`preset: "repro"` or `"fast"`)

```json
computer_status({ "includeWindows": true })

cinderdeck_record_start({
  "preset": "repro",
  "windowId": 4312,
  "title": "Checkout total mismatch repro",
  "maxSeconds": 180
})
```

Use `preset: "fast"` (30 fps, `low`, `h264`, `fastStart: false`) when iterating rapidly and you only need quick visual verification.

### 2. Inspect with JPEG & act at full speed (`cursorMode: "instant"`)

```json
// 3-5x faster image encode and 5-10x smaller payload than PNG
computer_snapshot({
  "app": "Google Chrome",
  "includeImage": true,
  "imageFormat": "jpeg",
  "imageQuality": 0.75,
  "maxImageSide": 1280
})

cinderdeck_record_control({ "action": "mark", "label": "Submit saved card checkout" })

// cursorMode "instant" (or "hidden") runs with 0 ms cursor sleep
computer_action({
  "snapshotId": "<snapshotId>",
  "cursorMode": "instant",
  "snapshot": "diff",
  "steps": [
    { "action": "click", "name": "Pay $42.00", "role": "button" },
    { "action": "wait_for", "text": "Order", "timeoutMs": 5000 }
  ]
})
```

### 3. Record assertion outcome & attach logs

```json
cinderdeck_record_control({
  "action": "append_logs",
  "source": "network",
  "level": "error",
  "lines": ["POST /api/pay 500 Internal Server Error"]
})

cinderdeck_record_control({
  "action": "mark",
  "label": "Total shows $42.00",
  "kind": "fail",
  "detail": "UI displays $0.00 after 500 response"
})

cinderdeck_record_control({ "action": "stop" })
```

### 4. Inspect in one image call & export bundle

```json
// Single-call 4x3 contact sheet with timestamps & marker badges
cinderdeck_record_inspect({
  "recordingId": "<recordingId>",
  "mode": "contact_sheet"
})

// Optional: zoom into full-res frames only for the moments that matter
cinderdeck_record_inspect({
  "recordingId": "<recordingId>",
  "mode": "frames",
  "moments": ["first_error", "marker:Total shows", "end"]
})

// Optional: export shareable zip bundle (video + synced logs + frames)
cinderdeck_record_control({
  "action": "export",
  "recordingId": "<recordingId>",
  "zip": true
})
```

CLI equivalent:

```bash
cinderdeck repro start --window-id 4312 --preset repro --title "Checkout total mismatch repro" --max 180
cinderdeck repro mark "Submit saved card checkout"
# ...perform actions...
cinderdeck repro append "POST /api/pay 500 Internal Server Error" --source network --level error
cinderdeck repro mark "Total shows \$42.00" --fail --detail "UI displays \$0.00 after 500 response"
cinderdeck repro stop
cinderdeck repro contact-sheet <id> --out /tmp/repro-qa.jpg
cinderdeck repro frame <id> --at "first_error,marker:Total shows,end"
cinderdeck repro export <id> --zip
```

---

## Recipe 3: Headless Browser Retina Promo

Captures a crisp 2× Retina web app demo in an isolated headless Chromium instance — no visible browser window, no focus disruption, and no Screen Recording permission required.

### 1. Start headless Retina promo recording

```json
cinderdeck_record_start({
  "preset": "promo",
  "headlessUrl": "http://localhost:3000/dashboard",
  "browserWidth": 1280,
  "browserHeight": 720,
  "deviceScaleFactor": 2,
  "title": "Dashboard Live Analytics Promo",
  "maxSeconds": 120
})
// -> returns { recordingId, browser: { endpoint, pageId }, ... }
```

- `preset: "promo"` defaults `deviceScaleFactor: 2` for headless capture (recording at crisp 2560×1440 pixels from a 1280×720 layout).
- Console errors, uncaught exceptions, failed requests, and HTTP 4xx/5xx are captured automatically.
- To record an already-running Playwright/Puppeteer Chromium instance instead, pass `cdpEndpoint: "http://127.0.0.1:9222"` and `pageId` instead of `headlessUrl`.

### 2. Drive the page & mark beats

Drive the returned `browser.endpoint` / `browser.pageId` with Playwright/CDP (do not open a second tab/context — only the recorded page is captured) and drop chapter markers as you go:

```json
cinderdeck_record_control({ "action": "mark", "label": "Switch to Realtime view" })
// ...click / interact on the recorded page and wait for UI to settle...
cinderdeck_record_control({ "action": "mark", "label": "Filter by last 24h" })
// ...interact and hold ~600 ms on the final hero state...
cinderdeck_record_control({ "action": "stop" })
```

### 3. Render studio promo & verify contact sheet

```json
cinderdeck_promo_render({
  "recordingId": "<recordingId>",
  "preset": "studio",
  "overlays": {
    "smoothCursor": true,
    "titleCard": {
      "title": "Live Analytics",
      "subtitle": "Real-time metrics in one view",
      "startTime": 0.0,
      "duration": 2.2
    }
  },
  "includeContactSheet": true
})
```

CLI equivalent:

```bash
cinderdeck repro start --headless http://localhost:3000/dashboard --preset promo \
  --title "Dashboard Live Analytics Promo" --max 120
# ...drive returned CDP endpoint/pageId and mark beats with `cinderdeck repro mark`...
cinderdeck repro stop
cinderdeck promo render --source /path/to/recording.mp4 --out /tmp/dashboard-promo.mp4 \
  --contact-sheet /tmp/dashboard-qa.jpg
```

---

## Promo render presets & custom `--spec` JSON

### Built-in `cinderdeck_promo_render` presets

| Preset | Aspect / Format | Styling & Overlays | Best for |
| --- | --- | --- | --- |
| `studio` | 16:9 MP4 | `tahoe-dark` gradient, `64px` padding, `16px` corners, drop shadow, auto-zoom on clicks, click ripples, keystroke HUD | Product launches, landing pages, release notes |
| `minimal` | Original / clean MP4 | Subtle framing, minimal/no heavy backdrop or HUD clutter | Docs, technical walkthroughs, clean embeds |
| `social_vertical` | 9:16 MP4 | Vertical studio canvas with active-region auto-zoom framing | Shorts, Reels, TikTok, mobile feeds |
| `gif_demo` | Streaming GIF | O(1) RAM deduplicated GIF (default 15 fps, max width 960 px) | GitHub PRs, READMEs, changelogs, Slack |

### Built-in gradient presets (`canvas.background.preset`)

`tahoe-dark` (default), `midnight`, `slate`, `aurora`, `ocean`, `sunset`, `forest`, `blue-purple`, `pink-orange`. Custom hex stops also work via `"colors": ["#0B1020", "#162238", "#283E5E"]`.

### Custom `cinderdeck promo render --spec` JSON example

```json
{
  "sourcePath": "/path/to/recording.mp4",
  "recordingMetadataPath": "/path/to/recording.metadata.json",
  "trimStart": 0.5,
  "trimEnd": 16.0,
  "speedSegments": [
    { "startTime": 5.0, "duration": 3.0, "rate": 2.0 }
  ],
  "autoZoom": {
    "enabled": true,
    "zoomLevel": 1.75,
    "leadInSeconds": 0.35,
    "holdSeconds": 1.4,
    "panLinkGapSeconds": 2.2,
    "followPointer": true
  },
  "canvas": {
    "aspectRatio": "16:9",
    "background": { "kind": "gradient", "preset": "tahoe-dark", "angle": 135 },
    "padding": 64,
    "cornerRadius": 16,
    "shadowIntensity": 0.65
  },
  "overlays": {
    "clickRipples": true,
    "keystrokeHud": true,
    "smoothCursor": false,
    "titleCard": {
      "title": "Feature Walkthrough",
      "subtitle": "Cinderdeck Studio Render",
      "startTime": 0.0,
      "duration": 2.5,
      "position": "top-left"
    }
  },
  "outputPath": "/tmp/promo.mp4",
  "codec": "h264",
  "quality": "high",
  "fps": 60,
  "fastStart": true,
  "gifOutputPath": "/tmp/promo.gif",
  "gifFps": 15,
  "gifMaxWidth": 960,
  "gifDedupe": true,
  "contactSheetPath": "/tmp/promo-qa.jpg",
  "contactSheetColumns": 4,
  "contactSheetRows": 3
}
```

---

## Performance & visual quality best practices

- **Never steal user focus:** keep all capture, recording, and Computer Use calls in the background. Never call `computer_open(..., activate: true)` or `foreground: true` unless the user explicitly asks to show the window.
- **Skip blind startup sleeps:** `waitForFirstFrame: true` is enabled by default across `promo`, `repro`, and `fast`, so the first frame is already on disk when `cinderdeck_record_start` returns. Inside walkthroughs, prefer deterministic `wait_for` over long fixed `wait` calls.
- **Stage once before recording:** use `stage` (`1280×720` or `1440×900`, `center: true`) before starting so fonts are crisp, proportions fit 16:9 studio framing, and window size never shifts mid-capture.
- **Match `cursorMode` & `snapshot` to the job:**
  - Promo walkthroughs: `cursorMode: "cinematic"` + `snapshot: "none"` + `typingDelayMs: 30–45` + `smooth: true` scrolls.
  - Fast bug repros: `cursorMode: "instant"` (or `"hidden"`) + `imageFormat: "jpeg"` + `snapshot: "diff"` or `"none"`.
- **Always visually QA via a single contact sheet before delivering:** read the 4×3 grid from `cinderdeck_promo_render(..., includeContactSheet: true)` or `cinderdeck_record_inspect(..., mode: "contact_sheet")`. Check framing, legibility, clipped popovers, and dead air at the start or end — and trim or speed-ramp (`trimStart`, `trimEnd`, `speedSegments`) if needed before handing the file to the user.
