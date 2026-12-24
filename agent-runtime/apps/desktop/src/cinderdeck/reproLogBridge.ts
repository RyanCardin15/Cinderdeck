// @effect-diagnostics globalDate:off -- Electron webContents callbacks stamp wall-clock time outside Effect.
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type {
  ReproLogEntry,
  ReproLogLevel,
} from "@t3tools/contracts/ipc";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { cinderdeckHost } from "./CinderdeckHost.ts";

const reproActiveChannel = "cinderdeck:repro-log-active";
const reproEmitChannel = "cinderdeck:repro-log-emit";
const reproStateChannel = "cinderdeck:repro-log-state";

function mapConsoleLevel(level: number): ReproLogLevel {
  // Electron console-message levels: 0=verbose/debug, 1=info, 2=warning, 3=error
  if (level >= 3) return "error";
  if (level === 2) return "warning";
  if (level <= 0) return "debug";
  return "info";
}

function isReproLogEntry(value: unknown): value is ReproLogEntry {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.source === "string" &&
    (candidate.sourceKind === "terminal" || candidate.sourceKind === "browser") &&
    (candidate.level === "debug" ||
      candidate.level === "info" ||
      candidate.level === "warning" ||
      candidate.level === "error") &&
    typeof candidate.text === "string" &&
    typeof candidate.timestampMs === "number" &&
    Number.isFinite(candidate.timestampMs) &&
    (candidate.project === undefined || typeof candidate.project === "string")
  );
}

/**
 * Streams live preview browser console/load-failure events and renderer-forwarded
 * terminal output over the native Cinderdeck host pipe only while recording is active.
 */
export const installReproLogBridge = Effect.gen(function* () {
  const host = cinderdeckHost;
  if (!host) return;

  const { main } = yield* ElectronWindow.ElectronWindow;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const getMainWindow = async () => Option.getOrNull(await run(main));

  const isMainSender = async (sender: Electron.WebContents) => {
    const window = await getMainWindow();
    return window !== null && !window.isDestroyed() && window.webContents === sender;
  };

  // Notify renderer when native recording state toggles.
  const unsubscribeHost = host.onReproRecordingChange((active) => {
    void getMainWindow().then((window) => {
      if (window && !window.isDestroyed()) {
        window.webContents.send(reproStateChannel, active);
      }
    });
  });

  const handleGetActive = (event: Electron.IpcMainEvent) => {
    event.returnValue = host.isReproRecording();
  };
  Electron.ipcMain.on(reproActiveChannel, handleGetActive);

  const handleEmit = async (event: Electron.IpcMainEvent, entries: unknown) => {
    if (!host.isReproRecording()) return;
    if (!(await isMainSender(event.sender))) return;
    if (!Array.isArray(entries)) return;
    const batch = entries.slice(0, 200);
    for (const item of batch) {
      if (isReproLogEntry(item)) {
        host.emitReproLog(item);
      }
    }
  };
  Electron.ipcMain.on(reproEmitChannel, handleEmit);

  // Capture console & load errors from embedded preview webContents (skipping the app shell itself).
  const onWebContentsCreated = (
    _event: Electron.Event,
    contents: Electron.WebContents,
  ) => {
    const onConsole = (
      _e: Electron.Event,
      level: number,
      message: string,
      line: number,
      sourceId: string,
    ) => {
      if (!host.isReproRecording()) return;
      void isMainSender(contents).then((isShell) => {
        if (isShell || contents.isDestroyed()) return;
        const pageUrl = contents.getURL() || "preview";
        const loc = sourceId ? ` (${sourceId}:${line})` : "";
        host.emitReproLog({
          source: `browser:${pageUrl.slice(0, 80)}`,
          sourceKind: "browser",
          level: mapConsoleLevel(level),
          text: `${message}${loc}`,
          timestampMs: Date.now(),
        });
      });
    };

    const onFailLoad = (
      _e: Electron.Event,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
    ) => {
      if (!host.isReproRecording() || errorCode === -3) return; // ignore ERR_ABORTED
      void isMainSender(contents).then((isShell) => {
        if (isShell || contents.isDestroyed()) return;
        host.emitReproLog({
          source: "browser:network",
          sourceKind: "browser",
          level: "error",
          text: `Failed to load ${validatedURL || "page"}: ${errorDescription} (${errorCode})`,
          timestampMs: Date.now(),
        });
      });
    };

    contents.on("console-message", onConsole);
    contents.on("did-fail-load", onFailLoad);
  };

  Electron.app.on("web-contents-created", onWebContentsCreated);

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribeHost();
      Electron.ipcMain.removeListener(reproActiveChannel, handleGetActive);
      Electron.ipcMain.removeListener(reproEmitChannel, handleEmit);
      Electron.app.removeListener("web-contents-created", onWebContentsCreated);
    }),
  );
});
