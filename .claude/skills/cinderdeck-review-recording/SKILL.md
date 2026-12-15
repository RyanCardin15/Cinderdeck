---
name: cinderdeck-review-recording
description: Investigate a Cinderdeck screen, window, or headless browser recording and its synchronized logs, whether recorded by the user or an agent. Scan the full timeline in one contact-sheet call, drill into frames at errors and markers, read logs around any moment, and export a shareable bundle.
---

# Review a Cinderdeck recording

A Cinderdeck recording pairs a video (screen, window, region, or headless/CDP browser) with synchronized timeline markers, interaction telemetry (`RecordingMetadata` v6), and timestamped logs (`[video time  clock time]`). Your goal is to explain what happened with direct evidence from the saved video frames and logs.

- **In-app agents:** discover `cinderdeck_record_control` and `cinderdeck_record_inspect` via `tool_search` (`"cinderdeck"`).
- **Shell / external agents:** use the native `cinderdeck` CLI (every command prints JSON except raw log output).

| Task | In-App MCP Tool | Native `cinderdeck` CLI |
| --- | --- | --- |
| Check active recording status | `cinderdeck_record_control({ action: "status" })` | `cinderdeck repro status` |
| List recent recordings | `cinderdeck_record_control({ action: "list" })` | `cinderdeck repro list` |
| Read recording summary, verdict, markers, provenance | `cinderdeck_record_control({ action: "summary", recordingId })` | `cinderdeck repro show <id>` |
| Scan entire video in ONE image (4×3 contact sheet) | `cinderdeck_record_inspect({ recordingId, mode: "contact_sheet" })` | `cinderdeck repro contact-sheet <id>` / `cinderdeck promo qa --video <path>` |
| Extract full-res frames at moments or timestamps | `cinderdeck_record_inspect({ recordingId, mode: "frames", moments / timestamps })` | `cinderdeck repro frame <id> --at "..."` |
| Query synced logs around a moment or filter | `cinderdeck_record_control({ action: "logs", recordingId, ... })` | `cinderdeck repro logs <id> ...` |
| Export shareable zip bundle | `cinderdeck_record_control({ action: "export", recordingId, zip: true })` | `cinderdeck repro export <id> --zip` |
| Open in Cinderdeck's video editor (when user asks) | `cinderdeck_record_control({ action: "open", recordingId })` | `cinderdeck repro open <id>` |

## 1. Find the recording

- **MCP:** `cinderdeck_record_control({ action: "list" })`
- **CLI:** `cinderdeck repro list` (newest first, with verdicts and titles)

Notes:
- Commands default to the **latest** recording when `recordingId` is omitted, but once you pick a recording (by `title` and timestamp), pass its explicit `recordingId` on every subsequent call so a new recording cannot shift the target.
- If the user shares a `.log` file path directly, read it directly; its header names the video, and `list` gives the matching `recordingId` for visual inspection.
- A recording still in progress cannot be exported. Check `cinderdeck_record_control({ action: "status" })` (`cinderdeck repro status`) and wait or ask the user to stop it.

## 2. Read the summary first

- **MCP:** `cinderdeck_record_control({ action: "summary", recordingId })`
- **CLI:** `cinderdeck repro show <id>`

Inspect these fields in order:
- `verdict` and `headline`: **clean** (no errors), **errors** (error log lines, nothing explicitly failed), or **failed** (a crash or failed check).
- `summary`: distinct errors with their first video timestamp, crashes, and failed checks.
- `markers`: actions and pass/fail checks with `t` in video seconds (`outcome: fail` marks the claimed failures).
- `capture` (which window, display, region, or browser page was recorded) and `logFile` (full path to the `.log` file on disk).
- Captured Git provenance (branch, commit, and uncommitted files at capture start). Treat a matching capture-time commit as source provenance only — it does **not** prove which build was served.

## 3. Scan with a single contact sheet, then drill in

**Start with one contact-sheet call** to see the whole recording at a glance (4×3 timestamped JPEG grid with burned-in marker badges):

- **MCP:**
  ```json
  cinderdeck_record_inspect({
    "recordingId": "<recordingId>",
    "mode": "contact_sheet"
  })
  ```
- **CLI:**
  ```bash
  cinderdeck repro contact-sheet <id> --out /tmp/contact-sheet.jpg
  # Or inspect any standalone MP4 directly:
  cinderdeck promo qa --video /path/to/video.mp4 --out /tmp/contact-sheet.jpg --columns 4 --rows 3
  ```

Then pull full-resolution frames **only for the moments that matter**, alongside synced logs around the failure:

- **MCP:**
  ```json
  cinderdeck_record_inspect({
    "recordingId": "<recordingId>",
    "mode": "frames",
    "moments": ["marker:Pay", "first_error", "end"]
  })
  // Or exact seconds: { "recordingId": "<id>", "mode": "frames", "timestamps": [12.4, 18.0] }

  cinderdeck_record_control({
    "action": "logs",
    "recordingId": "<recordingId>",
    "around": "first_error",
    "span": 5,
    "level": "warning"
  })
  ```
- **CLI:**
  ```bash
  cinderdeck repro frame <id> --first-error --out /tmp/first-error.jpg
  cinderdeck repro frame <id> --at "marker:Pay,first_error,end"
  cinderdeck repro logs <id> --around first_error --span 5
  cinderdeck repro logs <id> --from 0:40 --to 0:55 --level warning
  cinderdeck repro logs <id> --source browser --grep "TypeError|500"
  ```

Investigation rules:
- Supported moment tokens: seconds, `mm:ss.sss`, `first_error`, `last_error`, `start`, `end`, and `marker:<label prefix>`.
- **Always look at actual saved frames** before describing what appeared on screen. Never infer UI state from logs alone.
- Request related moments in one call rather than polling second by second.
- Work backwards from the first error or failed mark — the root cause is usually in the 2–5 seconds *before* it (a failing request, warning, or state transition). Widen `span` if nothing stands out.
- Lines prefixed with `~` were logged just before video start, while paused, or right after stop (pinned to the last frame); treat them as surrounding context, not on-screen state.

## 4. Read the full log when needed

- For short logs, read the `logFile` path returned by `summary` directly.
- For long logs, filter via `cinderdeck_record_control({ action: "logs", recordingId, level, source, grep })` (`cinderdeck repro logs <id> --level warning --source ... --grep ...`) instead of dumping the entire file.

## 5. Report & share

Give the user a concise, evidence-backed report:
1. **What happened:** the first failure, its video timestamp (`0:42.180`), what the saved frame shows, and the log lines that explain it.
2. **Likely cause:** tied to concrete evidence (stack trace file/line, failing HTTP request, or UI state). Note captured Git branch/commit/dirty state as source context; keep served-build proof separate when unknown.
3. **Where to look:** the `logFile` and video paths, plus `cinderdeck_record_control({ action: "open", recordingId })` (`cinderdeck repro open <id>`) only if the user asks to inspect it in Cinderdeck's editor.

If the user wants a shareable bundle (video, README, synced log, frames):

- **MCP:** `cinderdeck_record_control({ action: "export", recordingId, zip: true })`
- **CLI:** `cinderdeck repro export <id> --zip`

## Pitfalls

- **`errors` is not `failed`:** error lines can be harmless noise (for example, a missing favicon 404). Call out which errors actually explain the issue.
- **Clock time vs. video time:** clock times are local wall-clock time; use clock time (not video time) when correlating against external servers or CI logs.
- **Marker timing:** agents mark *before* acting, so the visual result appears slightly after the marker timestamp.
- **Headless / CDP scope:** browser console and HTTP 4xx/5xx logs are collected automatically, and only the single recorded page is captured (popups or other tabs are not in the video). A browser disconnect saves available evidence with a failed recording check.
- **Source provenance vs. served build:** dirty/incomplete snapshots or missing build stamps remain unknown — never claim exact served-build verification without direct evidence.
