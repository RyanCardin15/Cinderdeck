<p align="center">
  <img src="assets/cinderdeck-icon.png" width="120" alt="Cinderdeck app icon" />
</p>

<h1 align="center">Cinderdeck</h1>
<p align="center"><strong>T3 Code, supercharged with native macOS capture, synchronized recording logs, clipboard history, and Excel add-in tooling.</strong></p>

Cinderdeck combines upstream [T3 Code](https://github.com/pingdotgg/t3code) with Cinderdeck's native macOS capture, annotation, video editing, synchronized log recording, clipboard favorites, and Excel add-in integration inside one macOS application.

## What Cinderdeck Adds on Top of T3 Code

- **Screenshots & Editors** — Area, window, fullscreen, scrolling capture, OCR, Smart Element capture, Quick Access floating cards, full & inline Annotate image editor, and Video Editor (trim, zoom, speed, GIF export).
- **Ask Agent on Captures & Editors** — One-click **Ask agent…** directly from Quick Access thumbnails, Annotate editor, Video Editor, History, and recordings, with customizable prompt presets and harness-specific model selection.
- **Screen Recording with Synchronized Logs** — Record screens, windows, or CDP browser sessions alongside timestamped live logs streamed from T3 Code's running terminals and preview browser tabs. Jump straight to any error frame in the Video Editor.
- **Capture & Clipboard History** — Local searchable capture history and text clipboard history with **Favorites**, custom **Groups**, and quick actions.
- **Excel Integration** — Let agents read, check and edit any workbook open in Excel for Mac, with every edit verified and reversible and no add-in needed. For add-in development, connect to live Mac Excel workbooks and their Web Inspector beside your agent thread, run Office.js / network / main-thread stall performance probes, and execute p50/p95/p99 benchmarks with baseline regression checks and MCP agent tools.
- **Automated Upstream T3 Code Sync** — Internal `@t3tools/*` package structure is preserved so `./scripts/sync-upstream-t3.sh` merges upstream `pingdotgg/t3code` updates cleanly and reapplies Cinderdeck user-facing branding automatically (`docs/UPSTREAM_SYNC.md`).

## Build

Requires **macOS 13+**, **Xcode 26.2+**, and **Rust/Cargo**. The build script automatically bootstraps the pinned Node/pnpm toolchain inside `.build/toolchains`.

```sh
./scripts/build-unified.sh \
  --output-dir /absolute/path/to/output \
  --configuration Debug \
  --arch arm64
```

## Documentation

- [Unified app architecture](docs/UNIFIED_APP.md)
- [Upstream T3 Code sync automation](docs/UPSTREAM_SYNC.md)
- [Excel integration](docs/EXCEL_INTEGRATION.md)
- [Capture](docs/CAPTURE.md) · [Recording](docs/RECORDING.md) · [Repros](docs/REPROS.md) · [History](docs/HISTORY.md) · [Annotate](docs/ANNOTATE.md) · [Video Editor](docs/VIDEO_EDITOR.md) · [Build](docs/BUILD.md)

## Credit and Licensing

Cinderdeck is maintained by [Ryan Cardin](https://github.com/RyanCardin15).
- Native capture, recording, annotation, and editing foundation derives from [Snapzy](https://github.com/duongductrong/Snapzy) ([BSD 3-Clause license](LICENSE), [NOTICE](NOTICE)).
- Embedded agent runtime derives from [T3 Code](https://github.com/pingdotgg/t3code) ([MIT license](agent-runtime/LICENSE)).
