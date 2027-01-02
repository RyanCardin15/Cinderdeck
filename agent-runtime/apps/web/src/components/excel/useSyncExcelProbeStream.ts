import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { useExcelProbeStream } from "~/state/excel";

import { useExcelStudioStore } from "./useExcelStudioStore";

/**
 * Bridges main's push WebSocket `useExcelProbeStream` subscription into the
 * shared per-thread `useExcelStudioStore`. Strictly inert when `enabled` is false.
 */
export function useSyncExcelProbeStream(
  threadRef: ScopedThreadRef,
  enabled: boolean,
  countUnreadErrors: boolean,
): ReturnType<typeof useExcelProbeStream> {
  const stream = useExcelProbeStream(threadRef.environmentId, threadRef.threadId, enabled);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors push-delivered WebSocket probe stream frames into the shared Excel Studio store
  useEffect(() => {
    if (!enabled) return;
    const store = useExcelStudioStore.getState();
    store.setStreamError(threadRef, stream.error);
    if (!stream.state) return;
    store.appendProbeEvents(
      threadRef,
      stream.state.events,
      stream.state.status.nextSequence,
      countUnreadErrors,
    );
    store.setProbeStatus(threadRef, stream.state.status, stream.state.diagnostics ?? undefined);
  }, [enabled, stream.error, stream.state, threadRef, countUnreadErrors]);

  return stream;
}
