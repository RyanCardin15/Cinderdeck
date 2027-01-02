import type {
  ExcelProbeStreamEvent,
  ProbeDiagnostics,
  ProbeEvent,
  ProbeStatus,
} from "@t3tools/contracts/excel";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export const MAX_EXCEL_PROBE_STREAM_EVENTS = 400;

export interface ExcelProbeStreamState {
  readonly status: ProbeStatus;
  readonly events: ReadonlyArray<ProbeEvent>;
  readonly diagnostics: ProbeDiagnostics | null;
}

const EMPTY_EXCEL_PROBE_STREAM_STATE: ExcelProbeStreamState | null = null;

export function mergeExcelProbeStreamEvents(
  existing: ReadonlyArray<ProbeEvent>,
  incoming: ReadonlyArray<ProbeEvent>,
  maxEvents: number = MAX_EXCEL_PROBE_STREAM_EVENTS,
): ReadonlyArray<ProbeEvent> {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((event) => event.sequence));
  const appended: Array<ProbeEvent> = [];
  for (const event of incoming) {
    if (!seen.has(event.sequence)) {
      seen.add(event.sequence);
      appended.push(event);
    }
  }
  if (appended.length === 0) return existing;
  const combined = [...existing, ...appended];
  return combined.length > maxEvents ? combined.slice(combined.length - maxEvents) : combined;
}

export function applyExcelProbeStreamEvent(
  current: ExcelProbeStreamState | null,
  frame: ExcelProbeStreamEvent,
): ExcelProbeStreamState {
  const prevLastSeq = current?.events.at(-1)?.sequence ?? 0;
  const collectorReset =
    current !== null && prevLastSeq > 0 && frame.status.nextSequence < prevLastSeq;
  if (frame.type === "snapshot" || current === null || collectorReset) {
    const events =
      frame.events.length > MAX_EXCEL_PROBE_STREAM_EVENTS
        ? frame.events.slice(frame.events.length - MAX_EXCEL_PROBE_STREAM_EVENTS)
        : frame.events;
    return { status: frame.status, events, diagnostics: frame.diagnostics ?? null };
  }
  return {
    status: frame.status,
    events: mergeExcelProbeStreamEvents(current.events, frame.events),
    diagnostics: frame.diagnostics !== undefined ? frame.diagnostics : current.diagnostics,
  };
}

export function createExcelEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const environmentSerial = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const sessionSerial = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: string;
      readonly input: { readonly sessionId: string };
    }) => JSON.stringify([environmentId, input.sessionId]),
  };

  return {
    sessionsStream: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:excel:sessions-stream",
      tag: WS_METHODS.subscribeExcelSessions,
      idleTtlMs: 15_000,
    }),
    probeStream: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:excel:probe-stream",
      tag: WS_METHODS.subscribeExcelProbe,
      idleTtlMs: 15_000,
      transform: (frames) =>
        frames.pipe(
          Stream.scan(() => EMPTY_EXCEL_PROBE_STREAM_STATE, applyExcelProbeStreamEvent),
          Stream.filter((view): view is ExcelProbeStreamState => view !== null),
        ),
    }),
    liveStream: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:excel:live-stream",
      tag: WS_METHODS.subscribeExcelLive,
      idleTtlMs: 5_000,
    }),
    live: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:live",
      tag: WS_METHODS.excelLive,
    }),
    discover: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:discover",
      tag: WS_METHODS.excelDiscover,
    }),
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:open",
      tag: WS_METHODS.excelOpen,
      scheduler,
      concurrency: environmentSerial,
    }),
    attach: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:attach",
      tag: WS_METHODS.excelAttach,
      scheduler,
      concurrency: environmentSerial,
    }),
    sessions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:sessions",
      tag: WS_METHODS.excelSessions,
    }),
    conflicts: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:conflicts",
      tag: WS_METHODS.excelConflicts,
    }),
    read: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:read",
      tag: WS_METHODS.excelRead,
    }),
    command: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:command",
      tag: WS_METHODS.excelCommand,
      scheduler,
      concurrency: sessionSerial,
    }),
    detach: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:detach",
      tag: WS_METHODS.excelDetach,
      scheduler,
      concurrency: environmentSerial,
    }),
    probe: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:probe",
      tag: WS_METHODS.excelProbe,
    }),
    benchmark: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:benchmark",
      tag: WS_METHODS.excelBenchmark,
    }),
    permissions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:permissions",
      tag: WS_METHODS.excelPermissions,
    }),
    workbook: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:workbook",
      tag: WS_METHODS.excelWorkbook,
    }),
    doctor: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:excel:doctor",
      tag: WS_METHODS.excelDoctor,
    }),
  };
}
