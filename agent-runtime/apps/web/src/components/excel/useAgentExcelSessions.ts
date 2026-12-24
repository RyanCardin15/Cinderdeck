import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useRef } from "react";

import { useRightPanelStore } from "~/rightPanelStore";
import { useExcelSessionsStream } from "~/state/excel";

/**
 * Push-subscribes to `subscribeExcelSessions` for the active thread (zero polling).
 * Automatically opens the Cinderdeck Excel right-panel surface when an agent attaches
 * a new workbook or Web Inspector session for this thread.
 */
export function useAgentExcelSessions(
  threadRef: ScopedThreadRef | null,
  enabled: boolean,
): void {
  const activeRef = enabled ? threadRef : null;
  const threadKey = activeRef === null ? null : scopedThreadKey(activeRef);
  const { sessions, loaded } = useExcelSessionsStream(
    activeRef?.environmentId ?? null,
    activeRef?.threadId ?? null,
  );

  // Track baseline session IDs per thread so existing sessions on reload never
  // reopen a panel the user dismissed, while newly attached agent sessions open it.
  const seenByThreadRef = useRef<Map<string, Set<string>>>(new Map());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reacts to push session stream updates to auto-open the Excel right-panel surface when an agent attaches a new session
  useEffect(() => {
    if (!activeRef || !threadKey || !loaded) return;
    const connectedIds = sessions
      .filter((session) => session.state === "connected")
      .map((session) => session.sessionId);

    const existing = seenByThreadRef.current.get(threadKey);
    if (!existing) {
      seenByThreadRef.current.set(threadKey, new Set(connectedIds));
      return;
    }

    let hasNewSession = false;
    for (const id of connectedIds) {
      if (!existing.has(id)) {
        hasNewSession = true;
        break;
      }
    }
    seenByThreadRef.current.set(threadKey, new Set(connectedIds));

    if (hasNewSession) {
      useRightPanelStore.getState().openExcel(activeRef, true);
    }
  }, [activeRef, threadKey, loaded, sessions]);
}
