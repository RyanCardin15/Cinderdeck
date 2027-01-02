import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  EXCEL_PROBE_DEFAULT_PORT,
  excelProbeSnippets,
  type ProbeBundler,
  type ProbeSetup,
} from "@t3tools/contracts/excel";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import type { DraftId } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { cn } from "~/lib/utils";
import { excelEnvironment } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { stageExcelAgentPrompt } from "./excelAgentPrompts";
import { buildProbeSetupPrompt } from "./excelHelpers";

const BUNDLER_OPTIONS: ReadonlyArray<{
  readonly id: Exclude<ProbeBundler, "unknown">;
  readonly label: string;
}> = [
  // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
  { id: "webpack", label: "Webpack" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
  { id: "vite", label: "Vite" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
  { id: "next", label: "Next.js" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- bundler proper noun
  { id: "parcel", label: "Parcel" },
  { id: "esbuild", label: "esbuild" },
  { id: "html", label: "HTML" },
];

export interface ExcelProbeSetupWizardProps {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly workspaceRoot: string | undefined;
  readonly probePort?: number;
  readonly onSetupComplete?: () => void;
}

export function ExcelProbeSetupWizard(props: ExcelProbeSetupWizardProps) {
  const { threadRef, composerDraftTarget, workspaceRoot } = props;
  const gt = useGT();
  const m = useMessages();
  const probeCommand = useAtomCommand(excelEnvironment.probe, { reportFailure: false });
  const composerRef = useComposerHandleContext();

  const [setup, setSetup] = useState<ProbeSetup | null>(null);
  const [detectedPort, setDetectedPort] = useState<number>(
    props.probePort ?? EXCEL_PROBE_DEFAULT_PORT,
  );
  const [selectedBundler, setSelectedBundler] = useState<Exclude<ProbeBundler, "unknown"> | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<"proxy" | "loader" | null>(null);
  const [promptInserted, setPromptInserted] = useState(false);

  const invokeSetupProbe = useEffectEvent(
    (
      environmentId: ScopedThreadRef["environmentId"],
      threadId: ScopedThreadRef["threadId"],
      root: string | undefined,
      signal?: AbortSignal,
    ) =>
      probeCommand(
        {
          environmentId,
          input: {
            action: "setup",
            ...(root ? { projectRoot: root } : {}),
            threadId,
          },
        },
        signal ? { signal } : undefined,
      ),
  );

  const applyScanResult = useEffectEvent((result: Awaited<ReturnType<typeof probeCommand>>) => {
    setLoading(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setError(
        (err instanceof Error ? errorDisplayMessage(err, m) : null) ??
          gt`Could not inspect the workspace for Excel add-in setup.`,
      );
      return;
    }
    setError(null);
    setDetectedPort(result.value.status.port);
    setSetup(result.value.setup);
    if (result.value.setup && result.value.setup.bundler !== "unknown") {
      setSelectedBundler(result.value.setup.bundler);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- inspects the active workspace on mount or when the workspace root changes
  useEffect(() => {
    const controller = new AbortController();
    void invokeSetupProbe(
      threadRef.environmentId,
      threadRef.threadId,
      workspaceRoot,
      controller.signal,
    ).then((result) => {
      if (!controller.signal.aborted) applyScanResult(result);
    });
    return () => controller.abort();
  }, [threadRef.environmentId, threadRef.threadId, workspaceRoot]);

  const handleManualRescan = () => {
    setLoading(true);
    setError(null);
    void invokeSetupProbe(threadRef.environmentId, threadRef.threadId, workspaceRoot).then(
      applyScanResult,
    );
  };

  const effectivePort = props.probePort ?? detectedPort;
  const activeBundler: ProbeBundler = selectedBundler ?? setup?.bundler ?? "webpack";
  const computedSnippets = excelProbeSnippets(activeBundler, effectivePort);
  const proxySnippet =
    setup && selectedBundler === null ? setup.proxySnippet : computedSnippets.proxySnippet;
  const loaderSnippet =
    setup && selectedBundler === null ? setup.loaderSnippet : computedSnippets.loaderSnippet;

  const copySnippet = (key: "proxy" | "loader", text: string) => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopiedKey(key);
        setTimeout(() => {
          setCopiedKey((current) => (current === key ? null : current));
        }, 1800);
      },
      () => undefined,
    );
  };

  const handleAskAgent = () => {
    const effectiveSetup: ProbeSetup = setup
      ? {
          ...setup,
          bundler: activeBundler,
          proxySnippet,
          loaderSnippet,
        }
      : {
          projectRoot: workspaceRoot ?? ".",
          bundler: activeBundler,
          configFile: null,
          entryFiles: [],
          manifests: [],
          proxyConfigured: false,
          loaderInstalled: false,
          proxySnippet,
          loaderSnippet,
          instructions: "",
        };

    const prompt = buildProbeSetupPrompt(effectiveSetup, effectivePort);
    stageExcelAgentPrompt(composerDraftTarget, prompt);
    composerRef?.current?.focusAtEnd();
    setPromptInserted(true);
    setTimeout(() => setPromptInserted(false), 2400);
  };

  const noWorkspaceSelectedLabel = gt`No workspace selected`;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3.5 text-sm">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <Wrench className="size-4 text-muted-foreground" />
              <h3 className="text-sm font-semibold text-foreground">
                <T>Cinderdeck Excel Probe Setup</T>
              </h3>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                Route dev-only telemetry from your Office.js add-in through{" "}
                <code className="rounded bg-muted px-1 py-0.5 font-mono text-2xs text-foreground">
                  /__cinderdeck
                </code>{" "}
                to Cinderdeck on port{" "}
                <span className="font-mono text-foreground">
                  <Var>{effectivePort}</Var>
                </span>
                .
              </T>
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="outline" disabled={loading} onClick={handleManualRescan}>
              <RefreshCw className={cn("size-3", loading && "animate-spin")} />
              <T>Rescan</T>
            </Button>
            <Button size="xs" variant="default" onClick={handleAskAgent}>
              {promptInserted ? <Check className="size-3" /> : <Bot className="size-3" />}
              {promptInserted ? <T>Prompt added to chat</T> : <T>Ask agent to set up probe</T>}
            </Button>
          </div>
        </div>

        {error ? (
          <Alert variant="error" size="compact">
            <AlertTriangle className="size-4" />
            <AlertTitle>
              <T>Workspace scan failed</T>
            </AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {/* Detection summary card */}
        <div className="space-y-2.5 rounded-xl border border-border bg-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              <T>Detected Add-in Project</T>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={setup?.proxyConfigured ? "success" : "warning"} size="sm">
                {setup?.proxyConfigured ? (
                  <CheckCircle2 className="size-3" />
                ) : (
                  <AlertTriangle className="size-3" />
                )}
                {setup?.proxyConfigured ? <T>Proxy configured</T> : <T>Proxy not detected</T>}
              </Badge>
              <Badge variant={setup?.loaderInstalled ? "success" : "warning"} size="sm">
                {setup?.loaderInstalled ? (
                  <CheckCircle2 className="size-3" />
                ) : (
                  <AlertTriangle className="size-3" />
                )}
                {setup?.loaderInstalled ? (
                  <T>Probe loader installed</T>
                ) : (
                  <T>Probe loader missing</T>
                )}
              </Badge>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <div className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2">
              <div className="text-2xs text-muted-foreground">
                <T>Bundler &amp; Config</T>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 font-mono text-foreground" dir="ltr">
                <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">
                  {setup?.bundler ?? "unknown"}
                  {setup?.configFile ? ` · ${setup.configFile}` : ""}
                </span>
              </div>
            </div>

            <div className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2">
              <div className="text-2xs text-muted-foreground">
                <T>Workspace Root</T>
              </div>
              <div className="mt-0.5 truncate font-mono text-foreground" dir="ltr">
                {setup?.projectRoot ?? workspaceRoot ?? noWorkspaceSelectedLabel}
              </div>
            </div>
          </div>

          {setup && (setup.manifests.length > 0 || setup.entryFiles.length > 0) ? (
            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <div className="space-y-1">
                <div className="text-2xs font-medium text-muted-foreground">
                  <T>
                    Office.js Manifests (<Var>{setup.manifests.length}</Var>)
                  </T>
                </div>
                {setup.manifests.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">
                    <T>None detected</T>
                  </p>
                ) : (
                  <ul className="space-y-0.5 font-mono text-2xs text-foreground" dir="ltr">
                    {setup.manifests.slice(0, 6).map((manifest) => (
                      <li key={manifest} className="truncate">
                        {manifest}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="space-y-1">
                <div className="text-2xs font-medium text-muted-foreground">
                  <T>
                    HTML / Taskpane Entries (<Var>{setup.entryFiles.length}</Var>)
                  </T>
                </div>
                {setup.entryFiles.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">
                    <T>None detected</T>
                  </p>
                ) : (
                  <ul className="space-y-0.5 font-mono text-2xs text-foreground" dir="ltr">
                    {setup.entryFiles.slice(0, 6).map((entry) => (
                      <li key={entry} className="truncate">
                        {entry}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : null}
        </div>

        {/* Bundler snippet selector */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              <T>Dev-Only Configuration Snippets</T>
            </span>
            <div
              role="group"
              aria-label={gt`Bundler snippet preview`}
              className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
            >
              {BUNDLER_OPTIONS.map((option) => {
                const active = activeBundler === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setSelectedBundler(option.id)}
                    aria-pressed={active}
                    className={cn(
                      "cursor-pointer rounded-sm px-2 py-0.5 text-2xs font-medium transition-colors",
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Step 1: Dev server proxy */}
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border/70 bg-muted/30 px-3 py-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>1. Forward /__cinderdeck in dev server</T>
              </span>
              <Button
                size="micro"
                variant="ghost-muted"
                onClick={() => copySnippet("proxy", proxySnippet)}
              >
                {copiedKey === "proxy" ? <Check className="size-3" /> : <Copy className="size-3" />}
                {copiedKey === "proxy" ? <T>Copied</T> : <T>Copy</T>}
              </Button>
            </div>
            <pre className="overflow-x-auto p-3 font-mono text-2xs leading-relaxed text-foreground">
              <code>{proxySnippet}</code>
            </pre>
          </div>

          {/* Step 2: Loader script */}
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border/70 bg-muted/30 px-3 py-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>2. Load Cinderdeck telemetry probe in dev HTML</T>
              </span>
              <Button
                size="micro"
                variant="ghost-muted"
                onClick={() => copySnippet("loader", loaderSnippet)}
              >
                {copiedKey === "loader" ? (
                  <Check className="size-3" />
                ) : (
                  <Copy className="size-3" />
                )}
                {copiedKey === "loader" ? <T>Copied</T> : <T>Copy</T>}
              </Button>
            </div>
            <pre className="overflow-x-auto p-3 font-mono text-2xs leading-relaxed text-foreground">
              <code>{loaderSnippet}</code>
            </pre>
          </div>
        </div>

        {setup?.proxyConfigured && setup.loaderInstalled && props.onSetupComplete ? (
          <div className="flex justify-end">
            <Button size="sm" variant="outline" onClick={props.onSetupComplete}>
              <T>Open Performance Dashboard</T>
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
