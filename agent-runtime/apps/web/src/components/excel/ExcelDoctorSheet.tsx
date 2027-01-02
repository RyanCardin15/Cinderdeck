import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  excelProbeSnippets,
  type DoctorFixId,
  type ProbeSetup,
  type ProbeSnippetTarget,
} from "@t3tools/contracts/excel";
import type { SystemSettingsPane } from "@t3tools/contracts/ipc";
import { type M, mSource, msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CopyIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  HardDriveIcon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { readLocalApi } from "~/localApi";
import { excelEnvironment, useExcelCanOperate, useIsLocalExcelEnvironment } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { buildDoctorSetupPrompt, stageExcelAgentPrompt } from "./excelAgentPrompts";
import styles from "./excelStudio.module.css";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";

const BUNDLER_OPTIONS: ReadonlyArray<{
  readonly id: ProbeSnippetTarget;
  readonly label: string;
}> = [
  { id: "webpack", label: "webpack" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
  { id: "vite", label: "Vite" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
  { id: "next", label: "Next.js" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
  { id: "parcel", label: "Parcel" },
  { id: "esbuild", label: "esbuild" },
  { id: "html", label: "HTML" },
];

const formatBytes = (value: number | null, m: M = mSource) => {
  if (value === null) return m(msg("Unknown"));
  if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
};

const failureText = (value: unknown, m: M = mSource) =>
  typeof value === "object" && value !== null && "message" in value
    ? String(value.message)
    : m(msg("Doctor command failed."));

export function settingsPaneForUrl(settingsUrl: string): SystemSettingsPane | null {
  if (settingsUrl.includes("Privacy_ScreenCapture")) return "screen-recording";
  if (settingsUrl.includes("Privacy_Accessibility")) return "accessibility";
  if (settingsUrl.includes("Privacy_AppBundles")) return "app-management";
  if (settingsUrl.includes("Privacy_AllFiles")) return "full-disk-access";
  return null;
}

export function snippetTargetFromSetup(setup: ProbeSetup | null): ProbeSnippetTarget | null {
  const candidate = setup?.framework ?? setup?.bundler;
  if (candidate === "webpack" || candidate === "rspack") return "webpack";
  if (
    candidate === "vite" ||
    candidate === "next" ||
    candidate === "parcel" ||
    candidate === "esbuild" ||
    candidate === "html"
  ) {
    return candidate;
  }
  return null;
}

export function ExcelDoctorSheet({
  open,
  onOpenChange,
  threadRef,
  composerDraftTarget,
  workspaceRoot,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget?: ComposerThreadTarget | undefined;
  readonly workspaceRoot?: string | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const composerRef = useComposerHandleContext();
  const doctorCmd = useAtomCommand(excelEnvironment.doctor, { reportFailure: false });
  const probeCmd = useAtomCommand(excelEnvironment.probe, { reportFailure: false });
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const isLocalEnvironment = useIsLocalExcelEnvironment(threadRef.environmentId);
  const studio = useExcelStudioStore((state) => selectExcelStudioThread(state, threadRef));

  const [loading, setLoading] = useState(false);
  const [busyFix, setBusyFix] = useState("");
  const [confirmCacheClear, setConfirmCacheClear] = useState(false);
  const [confirmReplaceManifest, setConfirmReplaceManifest] = useState<string | null>(null);
  const [bundler, setBundler] = useState<ProbeSnippetTarget>("webpack");
  const [probeSetup, setProbeSetup] = useState<ProbeSetup | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const draftTarget = composerDraftTarget ?? threadRef;
  const doctor = studio.doctor;

  async function runCheck() {
    setLoading(true);
    setError("");
    const result = await doctorCmd({
      environmentId: threadRef.environmentId,
      input: {
        action: "check",
        ...(workspaceRoot ? { projectRoot: workspaceRoot } : {}),
        threadId: threadRef.threadId,
      },
    });
    setLoading(false);
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    useExcelStudioStore.getState().setDoctorResult(threadRef, result.value);
  }

  const runInitialCheck = useEffectEvent((root: string | null | undefined, signal: AbortSignal) =>
    doctorCmd(
      {
        environmentId: threadRef.environmentId,
        input: {
          action: "check",
          ...(root ? { projectRoot: root } : {}),
          threadId: threadRef.threadId,
        },
      },
      { signal },
    ),
  );

  const reportInitialFailure = useEffectEvent((cause: unknown) => {
    setError(failureText(cause, m));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes Excel Doctor diagnostics from the server whenever the Doctor sheet opens
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void runInitialCheck(workspaceRoot, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result._tag === "Failure") {
        reportInitialFailure(squashAtomCommandFailure(result));
        return;
      }
      useExcelStudioStore.getState().setDoctorResult(threadRef, result.value);
    });
    return () => {
      controller.abort();
    };
  }, [open, threadRef, workspaceRoot]);

  async function applyFix(
    fixId: DoctorFixId,
    extra: {
      readonly manifestPath?: string;
      readonly entry?: string;
      readonly replace?: boolean;
    } = {},
  ) {
    if (!canOperate) return;
    setBusyFix(fixId);
    setError("");
    setNotice("");
    const result = await doctorCmd({
      environmentId: threadRef.environmentId,
      input: {
        action: "fix",
        fixId,
        ...(workspaceRoot ? { projectRoot: workspaceRoot } : {}),
        ...extra,
        threadId: threadRef.threadId,
      },
    });
    setBusyFix("");
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    useExcelStudioStore.getState().setDoctorResult(threadRef, result.value);
    const fix = result.value.fixResult;
    if (fix) {
      if (!fix.ok) {
        if (fixId === "sideload.add" && fix.blocked === "exists" && extra.manifestPath) {
          setConfirmReplaceManifest(extra.manifestPath);
        }
        setError(fix.message);
      } else {
        setConfirmReplaceManifest(null);
        setNotice(
          fix.restartRequired
            ? gt`${{ message: fix.message }} Quit and reopen Excel for changes to take effect.`
            : fix.message,
        );
      }
    }
    setConfirmCacheClear(false);
  }

  async function inspectProbeProject() {
    setSetupBusy(true);
    setError("");
    setNotice("");
    const result = await probeCmd({
      environmentId: threadRef.environmentId,
      input: {
        action: "setup",
        ...(workspaceRoot ? { projectRoot: workspaceRoot } : {}),
        threadId: threadRef.threadId,
      },
    });
    setSetupBusy(false);
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    setProbeSetup(result.value.setup);
    const detected = snippetTargetFromSetup(result.value.setup);
    if (detected) {
      setBundler(detected);
    }
  }

  const pendingPatches = (probeSetup?.patches ?? []).filter((p) => !p.applied);
  const installedPatches = (probeSetup?.patches ?? []).filter((p) => p.applied);

  async function applyProbePatches(action: "applySetup" | "removeSetup") {
    if (!canOperate) return;
    const targets = action === "applySetup" ? pendingPatches : installedPatches;
    if (!targets.length) return;
    setSetupBusy(true);
    setError("");
    setNotice("");
    const result = await probeCmd({
      environmentId: threadRef.environmentId,
      input: {
        action,
        ...(workspaceRoot ? { projectRoot: workspaceRoot } : {}),
        patchIds: targets.map((p) => p.id),
        expect: targets.map((p) => ({ id: p.id, sha256: p.beforeSha256 })),
        threadId: threadRef.threadId,
      },
    });
    setSetupBusy(false);
    if (result._tag === "Failure") {
      setError(failureText(squashAtomCommandFailure(result), m));
      return;
    }
    if (result.value.setup) setProbeSetup(result.value.setup);
    const expectedApplied = action === "applySetup";
    const changed = (result.value.applied ?? []).filter((p) => p.applied === expectedApplied);
    if (changed.length === 0) {
      setError(
        result.value.setup?.warnings?.[0] ??
          (action === "applySetup"
            ? gt`No files were changed. Re-inspect the project or check warnings below.`
            : gt`No probe patches were removed. Re-inspect the project or check warnings below.`),
      );
    } else {
      setNotice(
        action === "applySetup"
          ? gt`Applied ${{ count: changed.length }} probe setup patch(es). Restart your dev server and reload the Excel taskpane.`
          : gt`Removed ${{ count: changed.length }} probe setup patch(es).`,
      );
    }
  }

  async function openSettings(settingsUrl: string) {
    setError("");
    setNotice("");
    const pane = settingsPaneForUrl(settingsUrl);
    if (!pane) {
      setError(gt`Open macOS System Settings -> Privacy & Security to update this permission.`);
      return;
    }
    if (!isLocalEnvironment) {
      setError(
        gt`Open macOS System Settings -> Privacy & Security on the remote Mac running Excel.`,
      );
      return;
    }
    const localApi = readLocalApi();
    if (!localApi) {
      setError(gt`Open macOS System Settings -> Privacy & Security on your Mac.`);
      return;
    }
    try {
      await localApi.shell.openSystemSettings(pane);
    } catch {
      setError(
        gt`Couldn't open System Settings automatically. Open System Settings -> Privacy & Security on your Mac.`,
      );
    }
  }

  const snippets = excelProbeSnippets(bundler, studio.status?.port);
  const excelRunning = (doctor?.excel.runningPids.length ?? 0) > 0;
  const installedFallback = gt`Installed`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Excel Setup &amp; Doctor</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Verify Mac Excel host settings, Web Inspector, permissions, sideloaded manifests,
              WebKit cache, and Cinderdeck probe integration.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className={styles.doctorBody}>
            {error ? (
              <p role="alert" className={styles.errorBox}>
                {error}
              </p>
            ) : null}
            {notice ? (
              <p role="status" aria-live="polite" className={styles.notice}>
                {notice}
              </p>
            ) : null}

            {doctor?.excel.isAppStore ? (
              <div className={styles.doctorBanner} role="status">
                <T>
                  <strong>Mac App Store Excel detected:</strong> Microsoft's App Store build ignores
                  Web Inspector (<code>OfficeWebAddinDeveloperExtras</code>). Use Cinderdeck's
                  built-in Probe DevTools (Workbook, Console/REPL, Office.js &amp; Network) to debug
                  add-ins directly. Sideloading and window mirroring work normally.
                </T>
              </div>
            ) : null}

            <section style={{ display: "grid", gap: 8 }}>
              <h3 className={styles.sectionHeader}>
                <T>Excel Host &amp; Inspector</T>
                <span className={styles.sectionHeaderRight}>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={loading}
                    onClick={() => void runCheck()}
                  >
                    <RefreshCwIcon /> {loading ? <T>Checking...</T> : <T>Re-check</T>}
                  </Button>
                </span>
              </h3>

              <div className={styles.doctorRow}>
                <div className={styles.doctorRowInfo}>
                  <strong>
                    <T>Microsoft Excel</T>
                  </strong>
                  <span>
                    {doctor ? (
                      doctor.excel.installed ? (
                        `${doctor.excel.version ?? installedFallback}${doctor.excel.build ? ` (${doctor.excel.build})` : ""} · ${doctor.excel.path ?? ""}`
                      ) : (
                        <T>Microsoft Excel was not found on this Mac.</T>
                      )
                    ) : (
                      <T>Checking installation...</T>
                    )}
                  </span>
                </div>
                <div className={styles.inlineActions}>
                  {doctor?.excel.installed ? (
                    <span className={styles.badge} data-tone="ok">
                      <T>Installed</T>
                    </span>
                  ) : doctor ? (
                    <span className={styles.badge} data-tone="error">
                      <T>Missing</T>
                    </span>
                  ) : null}
                  {excelRunning ? (
                    <span className={styles.badge} data-tone="info">
                      <T>
                        Running (<Var>{doctor!.excel.runningPids.length}</Var>)
                      </T>
                    </span>
                  ) : null}
                </div>
              </div>

              <div className={styles.doctorRow}>
                <div className={styles.doctorRowInfo}>
                  <strong>
                    <T>Web Inspector (OfficeWebAddinDeveloperExtras)</T>
                  </strong>
                  <span>
                    {doctor?.excel.isAppStore ? (
                      <T>
                        Unavailable on Mac App Store Excel. Install Office from Microsoft's
                        installer for Web Inspector, or use the Cinderdeck Probe.
                      </T>
                    ) : excelRunning ? (
                      <T>
                        Allows right-clicking the Excel taskpane and choosing Inspect Element.
                        Restart Excel after changing.
                      </T>
                    ) : (
                      <T>Allows right-clicking the Excel taskpane and choosing Inspect Element.</T>
                    )}
                  </span>
                </div>
                <Switch
                  aria-label={gt`Enable Web Inspector for Excel`}
                  checked={!doctor?.excel.isAppStore && doctor?.excel.developerExtras === true}
                  disabled={!doctor || doctor.excel.isAppStore || Boolean(busyFix) || !canOperate}
                  onCheckedChange={(checked) =>
                    void applyFix(checked ? "inspector.enable" : "inspector.disable")
                  }
                />
              </div>

              <div className={styles.doctorRow}>
                <div className={styles.doctorRowInfo}>
                  <strong>
                    <T>macOS Capture &amp; Control Permissions</T>
                  </strong>
                  <span>
                    <T>
                      Screen Recording mirrors windows; Accessibility enables clicks and shortcuts.
                    </T>
                  </span>
                </div>
                <div className={styles.inlineActions}>
                  <span
                    className={styles.badge}
                    data-tone={
                      doctor?.permissions.screenRecording === true
                        ? "ok"
                        : doctor?.permissions.screenRecording === false
                          ? "error"
                          : undefined
                    }
                  >
                    {doctor?.permissions.screenRecording === true ? (
                      <T>Screen: Allowed</T>
                    ) : doctor?.permissions.screenRecording === false ? (
                      <T>Screen: Denied</T>
                    ) : (
                      <T>Screen: Unknown</T>
                    )}
                  </span>
                  <span
                    className={styles.badge}
                    data-tone={
                      doctor?.permissions.accessibility === true
                        ? "ok"
                        : doctor?.permissions.accessibility === false
                          ? "warn"
                          : undefined
                    }
                  >
                    {doctor?.permissions.accessibility === true ? (
                      <T>Accessibility: Allowed</T>
                    ) : doctor?.permissions.accessibility === false ? (
                      <T>Accessibility: Off</T>
                    ) : (
                      <T>Accessibility: Unknown</T>
                    )}
                  </span>
                </div>
              </div>
            </section>

            {doctor?.checks.length ? (
              <section style={{ display: "grid", gap: 6 }}>
                <h3 className={styles.sectionHeader}>
                  <T>Diagnostics checklist</T>
                  <span className={styles.countPill}>{doctor.checks.length}</span>
                </h3>
                {doctor.checks.map((check) => (
                  <div key={check.id} className={styles.doctorRow}>
                    <div className={styles.doctorRowInfo}>
                      <strong className={styles.inlineActions}>
                        {check.status === "ok" ? (
                          <CheckCircle2Icon size={13} style={{ color: "var(--success)" }} />
                        ) : check.status === "error" ? (
                          <XCircleIcon size={13} style={{ color: "var(--destructive)" }} />
                        ) : check.status === "warn" ? (
                          <AlertTriangleIcon size={13} style={{ color: "var(--warning)" }} />
                        ) : (
                          <ShieldAlertIcon size={13} />
                        )}
                        {check.title}
                      </strong>
                      <span>{check.summary}</span>
                      {check.detail ? <span>{check.detail}</span> : null}
                      {check.commandHint ? (
                        <div className={styles.inlineActions} style={{ marginTop: 4 }}>
                          <code dir="ltr" style={{ fontSize: 10.5 }}>
                            {check.commandHint}
                          </code>
                          <button
                            type="button"
                            className={styles.quickBtn}
                            aria-label={gt`Copy command for ${{ title: check.title }}`}
                            onClick={() => {
                              void navigator.clipboard?.writeText(check.commandHint!);
                              setNotice(gt`Command copied to clipboard.`);
                            }}
                          >
                            <CopyIcon size={10} />
                          </button>
                        </div>
                      ) : null}
                    </div>
                    {check.settingsUrl ? (
                      <button
                        type="button"
                        className={styles.quickBtn}
                        onClick={() => void openSettings(check.settingsUrl!)}
                      >
                        <ExternalLinkIcon size={11} /> <T>Settings</T>
                      </button>
                    ) : null}
                  </div>
                ))}
              </section>
            ) : null}

            <section style={{ display: "grid", gap: 8 }}>
              <h3 className={styles.sectionHeader}>
                <FileCode2Icon size={12} aria-hidden /> <T>Sideloaded &amp; Project Manifests</T>
                <span className={styles.countPill}>
                  {(doctor?.sideloads.length ?? 0) + (doctor?.projectManifests.length ?? 0)}
                </span>
              </h3>
              {doctor?.sideloads.length ? (
                doctor.sideloads.map((entry) => (
                  <div key={entry.path} className={styles.doctorRow}>
                    <div className={styles.doctorRowInfo}>
                      <strong>{entry.report.displayName || entry.fileName}</strong>
                      <span>
                        {entry.fileName}
                        {entry.report.sourceLocation ? ` · ${entry.report.sourceLocation}` : ""}
                      </span>
                      {entry.report.issues.length > 0 ? (
                        <span style={{ color: "var(--destructive)" }}>
                          {entry.report.issues.map((i) => i.message).join("; ")}
                        </span>
                      ) : null}
                    </div>
                    <div className={styles.inlineActions}>
                      <span
                        className={styles.badge}
                        data-tone={entry.report.valid ? "ok" : "error"}
                      >
                        {entry.report.valid ? <T>Valid</T> : <T>Invalid</T>}
                      </span>
                      {entry.stale ? (
                        <span className={styles.badge} data-tone="warn">
                          <T>Stale</T>
                        </span>
                      ) : null}
                      {entry.managedByCinderdeck ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={Boolean(busyFix) || !canOperate}
                          aria-label={gt`Remove sideload ${{ fileName: entry.fileName }}`}
                          onClick={() =>
                            void applyFix("sideload.remove", { entry: entry.fileName })
                          }
                        >
                          <Trash2Icon /> <T>Remove</T>
                        </Button>
                      ) : (
                        <Tooltip>
                          <TooltipTrigger render={<span className={styles.badge} />}>
                            <T>External</T>
                          </TooltipTrigger>
                          <TooltipPopup>
                            <T>Added outside Cinderdeck</T>
                          </TooltipPopup>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                ))
              ) : (
                <p className={styles.notice}>
                  <T>No sideloaded Excel manifests found in wef folder.</T>
                </p>
              )}

              {doctor?.projectManifests.length
                ? doctor.projectManifests.map((manifest) => (
                    <div key={manifest.file} className={styles.doctorRow}>
                      <div className={styles.doctorRowInfo}>
                        <strong>{manifest.displayName || manifest.file.split("/").at(-1)}</strong>
                        <span dir="ltr">{manifest.file}</span>
                        {manifest.issues.length > 0 ? (
                          <span style={{ color: "var(--destructive-foreground)" }}>
                            {manifest.issues.map((i) => `${i.code}: ${i.message}`).join(" · ")}
                          </span>
                        ) : null}
                      </div>
                      <div className={styles.inlineActions}>
                        <span className={styles.badge} data-tone={manifest.valid ? "ok" : "error"}>
                          {manifest.valid ? (
                            <T>Valid</T>
                          ) : (
                            <T>
                              <Var>{manifest.issues.length}</Var> issue(s)
                            </T>
                          )}
                        </span>
                        {confirmReplaceManifest === manifest.file ? (
                          <>
                            <Button
                              size="xs"
                              variant="destructive"
                              disabled={Boolean(busyFix) || !canOperate}
                              onClick={() =>
                                void applyFix("sideload.add", {
                                  manifestPath: manifest.file,
                                  replace: true,
                                })
                              }
                            >
                              <T>Overwrite existing</T>
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => setConfirmReplaceManifest(null)}
                            >
                              <T>Cancel</T>
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={Boolean(busyFix) || !canOperate}
                            onClick={() =>
                              void applyFix("sideload.add", {
                                manifestPath: manifest.file,
                              })
                            }
                          >
                            <T>Sideload</T>
                          </Button>
                        )}
                      </div>
                    </div>
                  ))
                : null}
            </section>

            <section style={{ display: "grid", gap: 8 }}>
              <h3 className={styles.sectionHeader}>
                <HardDriveIcon size={12} aria-hidden /> <T>Excel WebKit Cache</T>
              </h3>
              <div className={styles.doctorRow}>
                <div className={styles.doctorRowInfo}>
                  <strong>
                    <T>Cached add-in bundles &amp; manifests</T>
                  </strong>
                  <span>
                    {doctor?.cache.accessBlocked ? (
                      <T>Cache directory access is restricted by macOS privacy permissions.</T>
                    ) : excelRunning ? (
                      <T>
                        <Var>{formatBytes(doctor?.cache.totalBytes ?? null, m)}</Var> across{" "}
                        <Var>{doctor?.cache.fileCount ?? "?"}</Var> files. Quit Excel before
                        clearing.
                      </T>
                    ) : (
                      <T>
                        <Var>{formatBytes(doctor?.cache.totalBytes ?? null, m)}</Var> across{" "}
                        <Var>{doctor?.cache.fileCount ?? "?"}</Var> files.
                      </T>
                    )}
                  </span>
                </div>
                {confirmCacheClear ? (
                  <div className={styles.inlineActions}>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={Boolean(busyFix) || excelRunning || !canOperate}
                      onClick={() => void applyFix("cache.clear")}
                    >
                      <T>Confirm clear cache</T>
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setConfirmCacheClear(false)}>
                      <T>Cancel</T>
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={
                      Boolean(busyFix) || excelRunning || doctor?.cache.accessBlocked || !canOperate
                    }
                    onClick={() => setConfirmCacheClear(true)}
                  >
                    <T>Clear cache</T>
                  </Button>
                )}
              </div>
            </section>

            <section style={{ display: "grid", gap: 8 }}>
              <h3 className={styles.sectionHeader}>
                <WrenchIcon size={12} aria-hidden /> <T>Probe Auto-Setup</T>
                <span className={styles.sectionHeaderRight}>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={setupBusy}
                    onClick={() => void inspectProbeProject()}
                  >
                    {setupBusy ? <T>Inspecting...</T> : <T>Inspect project</T>}
                  </Button>
                </span>
              </h3>

              <div className={styles.inlineActions}>
                <div
                  className={styles.segmented}
                  role="radiogroup"
                  aria-label={gt`Project bundler`}
                  onKeyDown={(event) => {
                    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                    const idx = BUNDLER_OPTIONS.findIndex((opt) => opt.id === bundler);
                    const nextIdx =
                      event.key === "ArrowRight" || event.key === "ArrowDown"
                        ? (idx + 1) % BUNDLER_OPTIONS.length
                        : event.key === "ArrowLeft" || event.key === "ArrowUp"
                          ? (idx + BUNDLER_OPTIONS.length - 1) % BUNDLER_OPTIONS.length
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? BUNDLER_OPTIONS.length - 1
                              : -1;
                    if (nextIdx < 0) return;
                    event.preventDefault();
                    const nextOpt = BUNDLER_OPTIONS[nextIdx];
                    if (nextOpt) setBundler(nextOpt.id);
                    const radios =
                      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                    radios[nextIdx]?.focus();
                  }}
                >
                  {BUNDLER_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={bundler === opt.id}
                      tabIndex={bundler === opt.id ? 0 : -1}
                      onClick={() => setBundler(opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    stageExcelAgentPrompt(
                      draftTarget,
                      buildDoctorSetupPrompt(doctor, workspaceRoot),
                    );
                    composerRef?.current?.focusAtEnd();
                    setNotice(gt`Added setup request to the message box. Review and send.`);
                  }}
                >
                  <MessageSquarePlusIcon /> <T>Ask agent to set up</T>
                </Button>
              </div>

              {probeSetup ? (
                <div className={styles.card}>
                  <div className={styles.inlineActions}>
                    <span className={styles.badge} data-tone="info">
                      {probeSetup.bundler}
                      {probeSetup.framework ? ` · ${probeSetup.framework}` : ""}
                    </span>
                    <span
                      className={styles.badge}
                      data-tone={probeSetup.proxyConfigured ? "ok" : "warn"}
                    >
                      {probeSetup.proxyConfigured ? (
                        <T>Proxy: Configured</T>
                      ) : (
                        <T>Proxy: Not set</T>
                      )}
                    </span>
                    <span
                      className={styles.badge}
                      data-tone={probeSetup.loaderInstalled ? "ok" : "warn"}
                    >
                      {probeSetup.loaderInstalled ? (
                        <T>Loader: Installed</T>
                      ) : (
                        <T>Loader: Not set</T>
                      )}
                    </span>
                  </div>
                  {probeSetup.warnings?.length ? (
                    <div role="status" className={styles.errorBox}>
                      {probeSetup.warnings.map((warning) => (
                        <div key={warning}>{warning}</div>
                      ))}
                    </div>
                  ) : null}
                  {probeSetup.patches?.length ? (
                    <>
                      {probeSetup.patches.map((patch) => (
                        <div key={patch.id} style={{ display: "grid", gap: 4 }}>
                          <strong dir="ltr" style={{ fontSize: 11 }}>
                            {patch.kind}: {patch.file}
                          </strong>
                          <pre className={styles.codeBlock}>{patch.diff}</pre>
                        </div>
                      ))}
                      <div className={styles.inlineActions}>
                        {pendingPatches.length > 0 ? (
                          <Button
                            size="sm"
                            disabled={setupBusy || !canOperate}
                            onClick={() => void applyProbePatches("applySetup")}
                          >
                            <T>
                              Apply patches (<Var>{pendingPatches.length}</Var>)
                            </T>
                          </Button>
                        ) : null}
                        {installedPatches.length > 0 ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={setupBusy || !canOperate}
                            onClick={() => void applyProbePatches("removeSetup")}
                          >
                            <T>
                              Remove patches (<Var>{installedPatches.length}</Var>)
                            </T>
                          </Button>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <p className={styles.notice}>{probeSetup.instructions}</p>
                  )}
                </div>
              ) : null}

              <div style={{ display: "grid", gap: 6 }}>
                <div className={styles.inlineActions} style={{ justifyContent: "space-between" }}>
                  <span style={{ fontSize: 11, color: "var(--muted-foreground)" }}>
                    <T>Dev-server proxy snippet</T>
                  </span>
                  <button
                    type="button"
                    className={styles.quickBtn}
                    onClick={() => {
                      void navigator.clipboard?.writeText(snippets.proxySnippet);
                      setNotice(gt`Copied proxy snippet.`);
                    }}
                  >
                    <CopyIcon size={11} /> <T>Copy proxy</T>
                  </button>
                </div>
                <pre className={styles.codeBlock}>{snippets.proxySnippet}</pre>
                <div className={styles.inlineActions} style={{ justifyContent: "space-between" }}>
                  <span style={{ fontSize: 11, color: "var(--muted-foreground)" }}>
                    <T>Taskpane entry snippet</T>
                  </span>
                  <button
                    type="button"
                    className={styles.quickBtn}
                    onClick={() => {
                      void navigator.clipboard?.writeText(snippets.loaderSnippet);
                      setNotice(gt`Copied loader snippet.`);
                    }}
                  >
                    <CopyIcon size={11} /> <T>Copy loader</T>
                  </button>
                </div>
                <pre className={styles.codeBlock}>{snippets.loaderSnippet}</pre>
              </div>
            </section>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
