import { useAtomValue } from "@effect/atom-react";
import {
  createExcelEnvironmentAtoms,
  type ExcelProbeStreamState,
} from "@t3tools/client-runtime/state/excel";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DebugSession,
  ExcelLiveStatus,
  MacPermissionsStatus,
  ProbeDiagnostics,
  ProbeEvent,
  ProbeStatus,
} from "@t3tools/contracts/excel";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { useEnvironmentQuery } from "./query";

export const excelEnvironment = createExcelEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_SESSIONS: ReadonlyArray<DebugSession> = [];
const EMPTY_PROBE_EVENTS: ReadonlyArray<ProbeEvent> = [];

export function useExcelCanOperate(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(excelEnvironment.command.permissionAtom(environmentId));
}

export function useIsLocalExcelEnvironment(environmentId: EnvironmentId | null): boolean {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  return environmentId !== null && localEnvironmentId === environmentId;
}

export function useExcelLiveStream(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null = null,
  enabled = true,
): {
  readonly status: ExcelLiveStatus | null;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    environmentId === null || !enabled
      ? null
      : excelEnvironment.liveStream({
          environmentId,
          input: threadId === null ? {} : { threadId },
        }),
    resolve,
  );
  return {
    status: query.data,
    loaded: query.data !== null,
    error: query.error,
    refresh: query.refresh,
  };
}

export function useExcelSessionsStream(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null = null,
): {
  readonly sessions: ReadonlyArray<DebugSession>;
  readonly permissions: MacPermissionsStatus | null;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : excelEnvironment.sessionsStream({
          environmentId,
          input: threadId === null ? {} : { threadId },
        }),
    resolve,
  );
  return {
    sessions: query.data?.sessions ?? EMPTY_SESSIONS,
    permissions: query.data?.permissions ?? null,
    loaded: query.data !== null,
    error: query.error,
    refresh: query.refresh,
  };
}

export function useExcelProbeStream(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null = null,
  enabled = true,
): {
  readonly state: ExcelProbeStreamState | null;
  readonly status: ProbeStatus | null;
  readonly events: ReadonlyArray<ProbeEvent>;
  readonly diagnostics: ProbeDiagnostics | null;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    environmentId === null || !enabled
      ? null
      : excelEnvironment.probeStream({
          environmentId,
          input: threadId === null ? {} : { threadId },
        }),
    resolve,
  );
  return {
    state: query.data,
    status: query.data?.status ?? null,
    events: query.data?.events ?? EMPTY_PROBE_EVENTS,
    diagnostics: query.data?.diagnostics ?? null,
    loaded: query.data !== null,
    error: query.error,
    refresh: query.refresh,
  };
}
