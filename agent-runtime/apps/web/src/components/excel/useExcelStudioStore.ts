import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DoctorResult,
  EvalResultData,
  ProbeClient,
  ProbeDiagnostics,
  ProbeEvent,
  ProbeStatus,
  WorkbookRangeData,
  WorkbookSnapshotData,
} from "@t3tools/contracts/excel";
import { create } from "zustand";

const MAX_PROBE_EVENTS = 2000;
const MAX_REPL_ENTRIES = 200;
const MAX_REPL_HISTORY = 50;
const MAX_SPARKLINE_POINTS = 40;

export interface ReplEntry {
  readonly id: string;
  readonly at: number;
  readonly mode: "excel" | "expression";
  readonly code: string;
  readonly result: EvalResultData | null;
  readonly error: string | null;
  readonly durationMs: number;
}

export interface ExcelSparklines {
  readonly runP50: ReadonlyArray<number>;
  readonly syncP50: ReadonlyArray<number>;
  readonly reqP50: ReadonlyArray<number>;
  readonly jankMax: ReadonlyArray<number>;
}

export interface ExcelStudioThreadState {
  readonly probeActivated: boolean;
  readonly status: ProbeStatus | null;
  readonly streamError: string | null;
  readonly diagnostics: ProbeDiagnostics | null;
  readonly events: ReadonlyArray<ProbeEvent>;
  readonly eventCursor: number;
  readonly resetEpoch: number;
  readonly unreadErrors: number;
  readonly lastReadAt: number | null;
  readonly sparklines: ExcelSparklines;
  readonly workbookSnapshot: WorkbookSnapshotData | null;
  readonly workbookClients: ReadonlyArray<ProbeClient>;
  readonly selectedClientId: string | null;
  readonly rangeResult: WorkbookRangeData | null;
  readonly rangeAddress: string;
  readonly rangeSheetName: string;
  readonly replEntries: ReadonlyArray<ReplEntry>;
  readonly replHistory: ReadonlyArray<string>;
  readonly pinnedBaselineId: string | null;
  readonly doctor: DoctorResult | null;
  readonly doctorCheckedAt: number | null;
  readonly doctorOpen: boolean;
}

export const EMPTY_EXCEL_STUDIO_STATE: ExcelStudioThreadState = {
  probeActivated: false,
  status: null,
  streamError: null,
  diagnostics: null,
  events: [],
  eventCursor: 0,
  resetEpoch: 0,
  unreadErrors: 0,
  lastReadAt: null,
  sparklines: {
    runP50: [],
    syncP50: [],
    reqP50: [],
    jankMax: [],
  },
  workbookSnapshot: null,
  workbookClients: [],
  selectedClientId: null,
  rangeResult: null,
  rangeAddress: "",
  rangeSheetName: "",
  replEntries: [],
  replHistory: [],
  pinnedBaselineId: null,
  doctor: null,
  doctorCheckedAt: null,
  doctorOpen: false,
};

function pushSpark(series: ReadonlyArray<number>, value: number | null): number[] {
  if (value === null || !Number.isFinite(value)) return [...series];
  const next = [...series, Math.round(value)];
  return next.length > MAX_SPARKLINE_POINTS ? next.slice(-MAX_SPARKLINE_POINTS) : next;
}

function reconcileSelectedClientId(
  selectedClientId: string | null,
  clients: ReadonlyArray<ProbeClient>,
): string | null {
  if (!selectedClientId) return null;
  return clients.some((client) => client.id === selectedClientId && client.connected)
    ? selectedClientId
    : null;
}

function getThreadState(
  byThread: Readonly<Record<string, ExcelStudioThreadState>>,
  key: string,
): ExcelStudioThreadState {
  return byThread[key] ?? EMPTY_EXCEL_STUDIO_STATE;
}

function isErrorProbeEvent(event: ProbeEvent): boolean {
  return (
    event.kind === "error" ||
    event.level === "error" ||
    (event.kind === "sync" && event.ok === false)
  );
}

interface ExcelStudioStore {
  readonly byThread: Readonly<Record<string, ExcelStudioThreadState>>;
  activateProbe: (threadRef: ScopedThreadRef) => void;
  setProbeStatus: (
    threadRef: ScopedThreadRef,
    status: ProbeStatus,
    diagnostics?: ProbeDiagnostics | null,
  ) => void;
  setStreamError: (threadRef: ScopedThreadRef, error: string | null) => void;
  setDiagnostics: (threadRef: ScopedThreadRef, diagnostics: ProbeDiagnostics | null) => void;
  appendProbeEvents: (
    threadRef: ScopedThreadRef,
    incoming: ReadonlyArray<ProbeEvent>,
    nextCursor: number | undefined,
    countUnreadErrors: boolean,
  ) => void;
  resetProbeData: (threadRef: ScopedThreadRef) => void;
  clearUnreadErrors: (threadRef: ScopedThreadRef) => void;
  setWorkbookSnapshot: (
    threadRef: ScopedThreadRef,
    snapshot: WorkbookSnapshotData | null,
    clients?: ReadonlyArray<ProbeClient>,
  ) => void;
  setWorkbookClients: (threadRef: ScopedThreadRef, clients: ReadonlyArray<ProbeClient>) => void;
  setSelectedClientId: (threadRef: ScopedThreadRef, clientId: string | null) => void;
  setRangeResult: (threadRef: ScopedThreadRef, range: WorkbookRangeData | null) => void;
  setRangeQuery: (threadRef: ScopedThreadRef, address: string, sheetName?: string) => void;
  addReplEntry: (threadRef: ScopedThreadRef, entry: ReplEntry) => void;
  clearReplEntries: (threadRef: ScopedThreadRef) => void;
  setPinnedBaselineId: (threadRef: ScopedThreadRef, baselineId: string | null) => void;
  setDoctorResult: (threadRef: ScopedThreadRef, result: DoctorResult | null) => void;
  setDoctorOpen: (threadRef: ScopedThreadRef, open: boolean) => void;
  removeThread: (threadRef: ScopedThreadRef) => void;
}

export const useExcelStudioStore = create<ExcelStudioStore>((set) => ({
  byThread: {},
  activateProbe: (threadRef) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      if (current.probeActivated) return state;
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, probeActivated: true },
        },
      };
    }),
  setProbeStatus: (threadRef, status, diagnostics) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      if (
        current.status === status &&
        (diagnostics === undefined || current.diagnostics === diagnostics)
      ) {
        return state;
      }
      const summary = status.summary;
      const prevSummary = current.status?.summary;
      const sampleChanged =
        current.status === null ||
        current.status.nextSequence !== status.nextSequence ||
        prevSummary?.runs.count !== summary.runs.count ||
        prevSummary?.syncs.count !== summary.syncs.count ||
        prevSummary?.requests.count !== summary.requests.count ||
        prevSummary?.jank.count !== summary.jank.count;
      const sparklines =
        status.armed && sampleChanged
          ? {
              runP50: pushSpark(
                current.sparklines.runP50,
                summary.runs.count ? summary.runs.p50 : null,
              ),
              syncP50: pushSpark(
                current.sparklines.syncP50,
                summary.syncs.count ? summary.syncs.p50 : null,
              ),
              reqP50: pushSpark(
                current.sparklines.reqP50,
                summary.requests.count ? summary.requests.p50 : null,
              ),
              jankMax: pushSpark(
                current.sparklines.jankMax,
                summary.jank.count ? summary.jank.max : 0,
              ),
            }
          : current.sparklines;
      const nextClients = status.clients.length ? status.clients : current.workbookClients;
      const nextSelectedClientId = status.clients.length
        ? reconcileSelectedClientId(current.selectedClientId, status.clients)
        : current.selectedClientId;
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            status,
            ...(diagnostics !== undefined ? { diagnostics } : {}),
            workbookClients: nextClients,
            selectedClientId: nextSelectedClientId,
            sparklines,
            lastReadAt: Date.now(),
          },
        },
      };
    }),
  setStreamError: (threadRef, streamError) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      if (current.streamError === streamError) return state;
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, streamError },
        },
      };
    }),
  setDiagnostics: (threadRef, diagnostics) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, diagnostics },
        },
      };
    }),
  appendProbeEvents: (threadRef, incoming, nextCursor, countUnreadErrors) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      const resetDetected = nextCursor !== undefined && nextCursor < current.eventCursor;
      if (resetDetected) {
        const highestSeq = incoming.length ? Math.max(...incoming.map((e) => e.sequence)) : 0;
        const cursor = Math.max(nextCursor, highestSeq);
        const addedErrors = countUnreadErrors ? incoming.filter(isErrorProbeEvent).length : 0;
        return {
          byThread: {
            ...state.byThread,
            [key]: {
              ...current,
              events: incoming.slice(-MAX_PROBE_EVENTS),
              eventCursor: cursor,
              resetEpoch: current.resetEpoch + 1,
              unreadErrors: addedErrors,
              diagnostics: null,
              sparklines: EMPTY_EXCEL_STUDIO_STATE.sparklines,
              lastReadAt: Date.now(),
            },
          },
        };
      }
      if (!incoming.length && (nextCursor === undefined || nextCursor === current.eventCursor)) {
        return state;
      }
      const existingSeqs = new Set(current.events.map((e) => e.sequence));
      const fresh = incoming.filter((e) => !existingSeqs.has(e.sequence));
      const merged = fresh.length
        ? [...current.events, ...fresh].slice(-MAX_PROBE_EVENTS)
        : current.events;
      const highestSeq = fresh.length
        ? Math.max(...fresh.map((e) => e.sequence))
        : current.eventCursor;
      const cursor = Math.max(current.eventCursor, nextCursor ?? 0, highestSeq);
      const addedErrors = countUnreadErrors ? fresh.filter(isErrorProbeEvent).length : 0;
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            events: merged,
            eventCursor: cursor,
            unreadErrors: current.unreadErrors + addedErrors,
            lastReadAt: Date.now(),
          },
        },
      };
    }),
  resetProbeData: (threadRef) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            events: [],
            eventCursor: 0,
            resetEpoch: current.resetEpoch + 1,
            unreadErrors: 0,
            diagnostics: null,
            sparklines: EMPTY_EXCEL_STUDIO_STATE.sparklines,
          },
        },
      };
    }),
  clearUnreadErrors: (threadRef) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      if (current.unreadErrors === 0) return state;
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, unreadErrors: 0 },
        },
      };
    }),
  setWorkbookSnapshot: (threadRef, snapshot, clients) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            workbookSnapshot: snapshot,
            ...(clients
              ? {
                  workbookClients: clients,
                  selectedClientId: reconcileSelectedClientId(current.selectedClientId, clients),
                }
              : {}),
            ...(snapshot?.selection && !current.rangeResult
              ? { rangeResult: snapshot.selection, rangeAddress: snapshot.selection.address }
              : {}),
          },
        },
      };
    }),
  setWorkbookClients: (threadRef, clients) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            workbookClients: clients,
            selectedClientId: reconcileSelectedClientId(current.selectedClientId, clients),
          },
        },
      };
    }),
  setSelectedClientId: (threadRef, clientId) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, selectedClientId: clientId },
        },
      };
    }),
  setRangeResult: (threadRef, range) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, rangeResult: range },
        },
      };
    }),
  setRangeQuery: (threadRef, address, sheetName) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            rangeAddress: address,
            ...(sheetName !== undefined ? { rangeSheetName: sheetName } : {}),
          },
        },
      };
    }),
  addReplEntry: (threadRef, entry) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      const nextHistory =
        current.replHistory[0] === entry.code
          ? current.replHistory
          : [entry.code, ...current.replHistory.filter((item) => item !== entry.code)].slice(
              0,
              MAX_REPL_HISTORY,
            );
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            replEntries: [...current.replEntries, entry].slice(-MAX_REPL_ENTRIES),
            replHistory: nextHistory,
          },
        },
      };
    }),
  clearReplEntries: (threadRef) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, replEntries: [] },
        },
      };
    }),
  setPinnedBaselineId: (threadRef, baselineId) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, pinnedBaselineId: baselineId },
        },
      };
    }),
  setDoctorResult: (threadRef, result) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: {
            ...current,
            doctor: result,
            doctorCheckedAt: result ? Date.now() : current.doctorCheckedAt,
          },
        },
      };
    }),
  setDoctorOpen: (threadRef, open) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = getThreadState(state.byThread, key);
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, doctorOpen: open },
        },
      };
    }),
  removeThread: (threadRef) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      if (!(key in state.byThread)) return state;
      const { [key]: _removed, ...rest } = state.byThread;
      return { byThread: rest };
    }),
}));

export function selectExcelStudioThread(
  state: { readonly byThread: Readonly<Record<string, ExcelStudioThreadState>> },
  threadRef: ScopedThreadRef,
): ExcelStudioThreadState {
  return state.byThread[scopedThreadKey(threadRef)] ?? EMPTY_EXCEL_STUDIO_STATE;
}
