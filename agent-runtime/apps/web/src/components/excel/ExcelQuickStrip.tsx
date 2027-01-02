import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DebugCommand } from "@t3tools/contracts/excel";
import { T, useGT } from "gt-react";
import {
  AppWindowIcon,
  CameraIcon,
  CheckIcon,
  CopyIcon,
  Edit3Icon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ScanSearchIcon,
  XIcon,
} from "lucide-react";
import { type RefObject, useState } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { excelEnvironment, useExcelCanOperate } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { stageExcelAgentPrompt } from "./excelAgentPrompts";
import styles from "./excelStudio.module.css";
import { selectExcelStudioThread, useExcelStudioStore } from "./useExcelStudioStore";

async function copyBase64ImageToClipboard(rawOrDataUrl: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard) return false;
  const base64Jpeg = rawOrDataUrl.startsWith("data:")
    ? rawOrDataUrl.slice(rawOrDataUrl.indexOf(",") + 1)
    : rawOrDataUrl;
  try {
    const binary = atob(base64Jpeg);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const jpegBlob = new Blob([bytes], { type: "image/jpeg" });
    if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard.write === "function") {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/jpeg": jpegBlob })]);
        return true;
      } catch {
        // Fallback to data URL text when image/jpeg ClipboardItem is rejected.
      }
    }
    if (typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(`data:image/jpeg;base64,${base64Jpeg}`);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function ExcelQuickStrip({
  threadRef,
  composerDraftTarget,
  sessionId,
  latestImageRef,
  onOpenDoctor,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget?: ComposerThreadTarget | undefined;
  readonly sessionId: string;
  readonly latestImageRef: RefObject<string | null>;
  readonly onOpenDoctor: () => void;
}) {
  const gt = useGT();
  const composerRef = useComposerHandleContext();
  const run = useAtomCommand(excelEnvironment.command, { reportFailure: false });
  const workbook = useAtomCommand(excelEnvironment.workbook, { reportFailure: false });
  const canOperate = useExcelCanOperate(threadRef.environmentId);
  const selectedClientId = useExcelStudioStore(
    (state) => selectExcelStudioThread(state, threadRef).selectedClientId,
  );
  const [busy, setBusy] = useState<string>("");
  const [feedback, setFeedback] = useState<string>("");
  const [copiedFrame, setCopiedFrame] = useState(false);
  const [axSnapshot, setAxSnapshot] = useState<string | null>(null);

  const draftTarget = composerDraftTarget ?? threadRef;

  function flash(message: string) {
    setFeedback(message);
    setTimeout(() => {
      setFeedback((current) => (current === message ? "" : current));
    }, 2600);
  }

  async function dispatchCommand(label: string, cmd: Omit<DebugCommand, "sessionId">) {
    if (busy || !canOperate) return null;
    setBusy(label);
    const result = await run({
      environmentId: threadRef.environmentId,
      input: { ...cmd, sessionId, threadId: threadRef.threadId },
    });
    setBusy("");
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      flash(
        typeof err === "object" && err !== null && "message" in err
          ? String(err.message)
          : gt`${{ label }} failed`,
      );
      return null;
    }
    flash(gt`${{ label }} sent`);
    return result.value.text ?? null;
  }

  async function reloadTaskpane() {
    if (busy || !canOperate) return;
    setBusy("Reload");
    const result = await workbook({
      environmentId: threadRef.environmentId,
      input: {
        action: "reload",
        force: true,
        ...(selectedClientId ? { clientId: selectedClientId } : {}),
        threadId: threadRef.threadId,
      },
    });
    setBusy("");
    if (result._tag === "Failure") {
      flash(gt`Probe not connected`);
      return;
    }
    if (!result.value.ok) {
      flash(result.value.error?.message ?? gt`No add-in probe connected`);
      return;
    }
    flash(gt`Taskpane reloaded`);
  }

  async function captureAxSnapshot() {
    const text = await dispatchCommand(gt`AX Snapshot`, {
      action: "snapshot",
      scope: "taskpane",
    });
    if (typeof text === "string") {
      setAxSnapshot(text);
    }
  }

  async function copyFrame() {
    const raw = latestImageRef.current;
    if (!raw) {
      flash(gt`No frame captured yet`);
      return;
    }
    const ok = await copyBase64ImageToClipboard(raw);
    if (ok) {
      setCopiedFrame(true);
      setTimeout(() => setCopiedFrame(false), 1800);
    }
    flash(ok ? gt`Frame copied` : gt`Clipboard unavailable`);
  }

  return (
    <>
      <div className={styles.quickStrip} role="toolbar" aria-label={gt`Excel quick actions`}>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className={styles.quickBtn}
                disabled={Boolean(busy) || !canOperate}
                onClick={() => void dispatchCommand(gt`Recalc`, { action: "key", key: "F9" })}
              />
            }
          >
            <RotateCwIcon size={11} />
            <T>Recalc</T> <kbd>F9</kbd>
          </TooltipTrigger>
          <TooltipPopup>
            <T>Recalculate active workbook (F9)</T>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className={styles.quickBtn}
                disabled={Boolean(busy) || !canOperate}
                onClick={() => void dispatchCommand(gt`Edit Cell`, { action: "key", key: "F2" })}
              />
            }
          >
            <Edit3Icon size={11} />
            <T>Edit Cell</T> <kbd>F2</kbd>
          </TooltipTrigger>
          <TooltipPopup>
            <T>Edit active cell (F2)</T>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className={styles.quickBtn}
                disabled={Boolean(busy) || !canOperate}
                onClick={() => void dispatchCommand(gt`Bring to Front`, { action: "focus" })}
              />
            }
          >
            <AppWindowIcon size={11} />
            <T>Bring to Front</T>
          </TooltipTrigger>
          <TooltipPopup>
            <T>Bring Excel window to the front on its Mac</T>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className={styles.quickBtn}
                disabled={Boolean(busy) || !canOperate}
                onClick={() => void reloadTaskpane()}
              />
            }
          >
            <RefreshCwIcon size={11} />
            <T>Reload Taskpane</T>
          </TooltipTrigger>
          <TooltipPopup>
            <T>Reload the Excel add-in taskpane via the Cinderdeck probe</T>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className={styles.quickBtn}
                disabled={Boolean(busy) || !canOperate}
                onClick={() => void captureAxSnapshot()}
              />
            }
          >
            <ScanSearchIcon size={11} />
            <T>AX Snapshot</T>
          </TooltipTrigger>
          <TooltipPopup>
            <T>Inspect taskpane accessibility tree snapshot</T>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className={styles.quickBtn}
                disabled={Boolean(busy)}
                onClick={() => void copyFrame()}
              />
            }
          >
            {copiedFrame ? <CheckIcon size={11} /> : <CameraIcon size={11} />}
            <T>Copy Frame</T>
          </TooltipTrigger>
          <TooltipPopup>
            <T>Copy the latest live window frame to the clipboard</T>
          </TooltipPopup>
        </Tooltip>
        {feedback ? (
          <span className={styles.quickFeedback} role="status">
            {feedback}
            {feedback.toLowerCase().includes("probe") ? (
              <>
                {" "}
                <button type="button" className={styles.replChip} onClick={onOpenDoctor}>
                  <T>Setup</T>
                </button>
              </>
            ) : null}
          </span>
        ) : null}
      </div>
      {axSnapshot !== null ? (
        <div className={styles.axSnapshotBox}>
          <div className={styles.axSnapshotHeader}>
            <span>
              <T>Accessibility Snapshot (taskpane)</T>
            </span>
            <button
              type="button"
              className={styles.quickBtn}
              onClick={() => {
                void navigator.clipboard?.writeText(axSnapshot);
                flash(gt`Snapshot copied`);
              }}
            >
              <CopyIcon size={11} /> <T>Copy</T>
            </button>
            <button
              type="button"
              className={styles.quickBtn}
              onClick={() => {
                stageExcelAgentPrompt(
                  draftTarget,
                  `Inspect this Excel taskpane accessibility snapshot:\n\n\`\`\`\n${axSnapshot.slice(0, 3000)}\n\`\`\``,
                );
                composerRef?.current?.focusAtEnd();
                flash(gt`Staged in chat`);
              }}
            >
              <MessageSquarePlusIcon size={11} /> <T>Send to agent</T>
            </button>
            <button
              type="button"
              className={styles.quickBtn}
              aria-label={gt`Close accessibility snapshot`}
              onClick={() => setAxSnapshot(null)}
            >
              <XIcon size={11} />
            </button>
          </div>
          <pre className={styles.axSnapshotPre}>{axSnapshot}</pre>
        </div>
      ) : null}
    </>
  );
}
