import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

import type {
  ExcelAddinSubTab,
  ExcelPanelTab,
  ExcelScreenViewMode,
  ExcelZoomMode,
} from "./excelHelpers";

export interface ThreadExcelUiState {
  readonly activeTab: ExcelPanelTab;
  readonly addinSubTab: ExcelAddinSubTab;
  readonly addinUsed: boolean;
  readonly selectedBook: string | null;
  readonly screenView: ExcelScreenViewMode;
  readonly selectedProfileId: string;
  readonly showAllMacWindows: boolean;
  readonly workbookSessionId: string | null;
  readonly inspectorSessionId: string | null;
  readonly zoomMode: ExcelZoomMode;
}

export const DEFAULT_THREAD_EXCEL_UI_STATE: ThreadExcelUiState = {
  activeTab: "sheet",
  addinSubTab: "telemetry",
  addinUsed: false,
  selectedBook: null,
  screenView: "window",
  selectedProfileId: "excel",
  showAllMacWindows: false,
  workbookSessionId: null,
  inspectorSessionId: null,
  zoomMode: "fit",
};

interface ExcelSessionStoreState {
  readonly byThreadKey: Readonly<Record<string, ThreadExcelUiState>>;
  setActiveTab: (ref: ScopedThreadRef, tab: ExcelPanelTab) => void;
  setAddinSubTab: (ref: ScopedThreadRef, subTab: ExcelAddinSubTab) => void;
  markAddinUsed: (ref: ScopedThreadRef) => void;
  setSelectedBook: (ref: ScopedThreadRef, book: string | null) => void;
  setScreenView: (ref: ScopedThreadRef, view: ExcelScreenViewMode) => void;
  setSelectedProfileId: (ref: ScopedThreadRef, profileId: string) => void;
  setShowAllMacWindows: (ref: ScopedThreadRef, showAll: boolean) => void;
  setWorkbookSessionId: (ref: ScopedThreadRef, sessionId: string | null) => void;
  setInspectorSessionId: (ref: ScopedThreadRef, sessionId: string | null) => void;
  setZoomMode: (ref: ScopedThreadRef, zoomMode: ExcelZoomMode) => void;
  resetThread: (ref: ScopedThreadRef) => void;
}

function updateThreadUi(
  byThreadKey: Readonly<Record<string, ThreadExcelUiState>>,
  ref: ScopedThreadRef,
  patch: Partial<ThreadExcelUiState>,
): Readonly<Record<string, ThreadExcelUiState>> {
  const key = scopedThreadKey(ref);
  const current = byThreadKey[key] ?? DEFAULT_THREAD_EXCEL_UI_STATE;
  const next: ThreadExcelUiState = { ...current, ...patch };
  return { ...byThreadKey, [key]: next };
}

export const useExcelSessionStore = create<ExcelSessionStoreState>()((set) => ({
  byThreadKey: {},
  setActiveTab: (ref, activeTab) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, {
        activeTab,
        ...(activeTab === "addin" ? { addinUsed: true } : {}),
      }),
    })),
  setAddinSubTab: (ref, addinSubTab) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, {
        addinSubTab,
        addinUsed: true,
      }),
    })),
  markAddinUsed: (ref) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { addinUsed: true }),
    })),
  setSelectedBook: (ref, selectedBook) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { selectedBook }),
    })),
  setScreenView: (ref, screenView) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { screenView }),
    })),
  setSelectedProfileId: (ref, selectedProfileId) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { selectedProfileId }),
    })),
  setShowAllMacWindows: (ref, showAllMacWindows) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { showAllMacWindows }),
    })),
  setWorkbookSessionId: (ref, workbookSessionId) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { workbookSessionId }),
    })),
  setInspectorSessionId: (ref, inspectorSessionId) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { inspectorSessionId }),
    })),
  setZoomMode: (ref, zoomMode) =>
    set((state) => ({
      byThreadKey: updateThreadUi(state.byThreadKey, ref, { zoomMode }),
    })),
  resetThread: (ref) =>
    set((state) => {
      const key = scopedThreadKey(ref);
      if (!(key in state.byThreadKey)) return state;
      const { [key]: _removed, ...rest } = state.byThreadKey;
      return { byThreadKey: rest };
    }),
}));

export function selectThreadExcelUiState(
  byThreadKey: Readonly<Record<string, ThreadExcelUiState>>,
  ref: ScopedThreadRef | null | undefined,
): ThreadExcelUiState {
  if (!ref) return DEFAULT_THREAD_EXCEL_UI_STATE;
  return byThreadKey[scopedThreadKey(ref)] ?? DEFAULT_THREAD_EXCEL_UI_STATE;
}
