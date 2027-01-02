import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ExcelLiveBook,
  ExcelLiveRange,
  ExcelLiveSheet,
  ExcelLiveStatus,
  ExcelTraceNode,
} from "@t3tools/contracts/excel";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  CompassIcon,
  CrosshairIcon,
  EyeOffIcon,
  LockIcon,
  MessageSquarePlusIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { excelEnvironment } from "~/state/excel";
import { useAtomCommand } from "~/state/use-atom-command";

import { insertExcelRangeReference } from "./excelAgentPrompts";
import {
  type CellBox,
  columnLetters,
  computeSheetDimensions,
  computeVisibleTiles,
  computeVisibleWindow,
  formatCellAddress,
  formatComposerRangeRef,
  formatDisplayCell,
  formatRangeAddress,
  formatStoredContent,
  isErrorCell,
  isFormulaCell,
  lookupCellInTiles,
  normalizeBox,
  parseA1Box,
  quoteSheetName,
  resolveActiveSheet,
  type SheetGridLayout,
  type SheetViewportMetrics,
  TILE_COLS,
  TILE_ROWS,
  type TileCoord,
} from "./excelLiveLogic";
import styles from "./excelStudio.module.css";

const ROW_HEIGHT = 24;
const COL_WIDTH = 96;
const ROW_HEADER_WIDTH = 44;
const COL_HEADER_HEIGHT = 24;
const MAX_CACHED_TILES = 24;
const TILE_DELAY_MS = 80;
const DEFAULT_BOX: CellBox = { row1: 1, column1: 1, row2: 1, column2: 1 };
const EMPTY_TILE_MAP: ReadonlyMap<string, ExcelLiveRange> = new Map();

interface TraceState {
  readonly direction: "precedents" | "dependents";
  readonly cellLabel: string;
  readonly nodes: ReadonlyArray<ExcelTraceNode>;
  readonly truncated: boolean;
  readonly unchecked: ReadonlyArray<string>;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface ExcelSheetJumpTarget {
  readonly book: string;
  readonly sheet: string;
  readonly address: string;
  readonly seq: number;
}

export interface ExcelSheetViewProps {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly visible: boolean;
  readonly book: ExcelLiveBook;
  readonly status: ExcelLiveStatus;
  readonly canOperate: boolean;
  readonly jumpTarget: ExcelSheetJumpTarget | null;
  readonly onFollowExcel?: () => void;
}

function putCachedTile(
  prev: ReadonlyMap<string, ExcelLiveRange>,
  key: string,
  tile: ExcelLiveRange,
): { readonly next: Map<string, ExcelLiveRange>; readonly evicted: ReadonlyArray<string> } {
  const next = new Map(prev);
  if (next.has(key)) next.delete(key);
  next.set(key, tile);
  const evicted: string[] = [];
  while (next.size > MAX_CACHED_TILES) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
    evicted.push(oldest);
  }
  return { next, evicted };
}

function scrollCellIntoViewport(
  el: HTMLDivElement,
  row: number,
  col: number,
  layout: SheetGridLayout,
): { readonly scrollTop: number; readonly scrollLeft: number } | null {
  const visibleHeight = Math.max(layout.rowHeight, el.clientHeight - layout.colHeaderHeight);
  const visibleWidth = Math.max(layout.colWidth, el.clientWidth - layout.rowHeaderWidth);
  const cellTop = (row - 1) * layout.rowHeight;
  const cellBottom = row * layout.rowHeight;
  const cellLeft = (col - 1) * layout.colWidth;
  const cellRight = col * layout.colWidth;

  let nextTop = el.scrollTop;
  let nextLeft = el.scrollLeft;

  if (cellTop < el.scrollTop) {
    nextTop = Math.max(0, cellTop - layout.rowHeight);
  } else if (cellBottom > el.scrollTop + visibleHeight) {
    nextTop = Math.max(0, cellBottom - visibleHeight + layout.rowHeight);
  }

  if (cellLeft < el.scrollLeft) {
    nextLeft = Math.max(0, cellLeft - layout.colWidth);
  } else if (cellRight > el.scrollLeft + visibleWidth) {
    nextLeft = Math.max(0, cellRight - visibleWidth + layout.colWidth);
  }

  if (nextTop === el.scrollTop && nextLeft === el.scrollLeft) return null;
  el.scrollTop = nextTop;
  el.scrollLeft = nextLeft;
  return { scrollTop: nextTop, scrollLeft: nextLeft };
}

export function ExcelSheetView({
  threadRef,
  composerDraftTarget,
  visible,
  book,
  status,
  canOperate,
  jumpTarget,
  onFollowExcel,
}: ExcelSheetViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const view = useOwnerWindow();
  const composerRef = useComposerHandleContext();
  const liveCmd = useAtomCommand(excelEnvironment.live, { reportFailure: false });

  const [sheetsState, setSheetsState] = useState<{
    readonly book: string;
    readonly sheets: ReadonlyArray<ExcelLiveSheet>;
  }>({ book: "", sheets: [] });
  const [sheetsRetryGen, setSheetsRetryGen] = useState(0);
  const [sheetsError, setSheetsError] = useState<string | null>(null);
  const [selectedSheetName, setSelectedSheetName] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  const [userAnchor, setUserAnchor] = useState<{ readonly row: number; readonly col: number }>(
    () => ({ row: 1, col: 1 }),
  );
  const [userFocus, setUserFocus] = useState<{ readonly row: number; readonly col: number }>(
    () => ({ row: 1, col: 1 }),
  );
  const [lastLiveBox, setLastLiveBox] = useState<CellBox>(DEFAULT_BOX);
  const [tilesState, setTilesState] = useState<{
    readonly scopeKey: string;
    readonly map: ReadonlyMap<string, ExcelLiveRange>;
  }>({ scopeKey: "", map: EMPTY_TILE_MAP });
  const [tileError, setTileError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<SheetViewportMetrics>({
    scrollTop: 0,
    scrollLeft: 0,
    clientHeight: 360,
    clientWidth: 480,
  });
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [trace, setTrace] = useState<TraceState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showingInExcel, setShowingInExcel] = useState(false);

  const scrollElRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const lastScrolledJumpRef = useRef(0);
  const sheetsRequestKeyRef = useRef("");
  const fetchedGenRef = useRef<{
    scopeKey: string;
    byKey: Map<string, number>;
    inFlight: Map<string, number>;
  }>({
    scopeKey: "",
    byKey: new Map(),
    inFlight: new Map(),
  });
  const actionAbortRef = useRef<{ key: string; controller: AbortController } | null>(null);

  const bookName = book.name;
  const selectionMatchesBook =
    status.selection !== null && status.selection.book.toLowerCase() === bookName.toLowerCase();
  const selectionSheet = selectionMatchesBook ? (status.selection?.sheet ?? null) : null;
  const selectionBox = selectionMatchesBook ? parseA1Box(status.selection?.address ?? "") : null;

  const changesSignature =
    status.changes.length === 0
      ? "0"
      : `${status.changes.length}:${status.changes[0]?.id ?? ""}:${status.changes[0]?.state ?? ""}`;
  const selectionSignature = status.selection
    ? `${status.selection.book}|${status.selection.sheet}|${status.selection.address}`
    : "";

  // Reset per-book UI state during render when switching workbooks.
  const [prevBookName, setPrevBookName] = useState(bookName);
  if (prevBookName !== bookName) {
    setPrevBookName(bookName);
    setSelectedSheetName(null);
    setSheetsError(null);
    setTileError(null);
    setTrace(null);
    setNotice(null);
    setUserAnchor({ row: 1, col: 1 });
    setUserFocus({ row: 1, col: 1 });
    setLastLiveBox(DEFAULT_BOX);
  }

  // Remember the last valid live selection so `status.problem` preserves highlight & content.
  const [prevSelectionSig, setPrevSelectionSig] = useState(selectionSignature);
  const [prevChangesSig, setPrevChangesSig] = useState(changesSignature);
  const [refetchGen, setRefetchGen] = useState(0);

  if (selectionSignature !== prevSelectionSig) {
    setPrevSelectionSig(selectionSignature);
    if (selectionBox) {
      setLastLiveBox(selectionBox);
    }
    if (selectionSignature !== "") {
      setRefetchGen((n) => n + 1);
    }
  }
  if (changesSignature !== prevChangesSig) {
    setPrevChangesSig(changesSignature);
    setRefetchGen((n) => n + 1);
  }

  // Apply external jumps (from Issues or Changes) during render state transition.
  const jumpSeq = jumpTarget && jumpTarget.book === bookName ? jumpTarget.seq : 0;
  const [appliedJumpSeq, setAppliedJumpSeq] = useState(0);
  if (jumpTarget && jumpTarget.book === bookName && jumpSeq !== appliedJumpSeq) {
    setAppliedJumpSeq(jumpSeq);
    const box = parseA1Box(jumpTarget.address) ?? DEFAULT_BOX;
    setFollowing(false);
    setSelectedSheetName(jumpTarget.sheet);
    setUserAnchor({ row: box.row1, col: box.column1 });
    setUserFocus({ row: box.row2, col: box.column2 });
    setTrace(null);
  }

  const sheets = sheetsState.book === bookName ? sheetsState.sheets : [];
  const sheetsLoading =
    visible &&
    canOperate &&
    status.problem === null &&
    sheetsState.book !== bookName &&
    sheetsError === null;
  const activeSheet = resolveActiveSheet(sheets, selectedSheetName, selectionSheet, following);
  const activeSheetName = activeSheet?.name ?? selectionSheet ?? null;

  const activeBox: CellBox = following
    ? (selectionBox ?? lastLiveBox)
    : normalizeBox(userAnchor.row, userAnchor.col, userFocus.row, userFocus.col);

  const dims = computeSheetDimensions(activeSheet?.used ?? "", activeBox);
  const layout: SheetGridLayout = {
    totalRows: dims.totalRows,
    totalCols: dims.totalCols,
    rowHeight: ROW_HEIGHT,
    colWidth: COL_WIDTH,
    rowHeaderWidth: ROW_HEADER_WIDTH,
    colHeaderHeight: COL_HEADER_HEIGHT,
  };

  const tileScopeKey = activeSheetName ? `${bookName}::${activeSheetName}` : "";
  const currentTiles = tilesState.scopeKey === tileScopeKey ? tilesState.map : EMPTY_TILE_MAP;
  const visibleWindow = computeVisibleWindow(viewport, layout);
  const actionScopeKey = `${threadRef.environmentId}:${threadRef.threadId}:${bookName}`;

  const activeCellLookup = lookupCellInTiles(
    currentTiles,
    activeBox.row1,
    activeBox.column1,
    TILE_ROWS,
    TILE_COLS,
  );
  const storedContent = activeCellLookup.loaded ? formatStoredContent(activeCellLookup.stored) : "";
  const activeRangeText = formatRangeAddress(activeBox);
  const activeCellAddress = formatCellAddress(activeBox.row1, activeBox.column1);

  // Track owner-window mouseup to finish drag selection cleanly.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends pointer drag selection when mouseup occurs anywhere in the owner window
  useEffect(() => {
    const onMouseUp = () => {
      draggingRef.current = false;
    };
    view.addEventListener("mouseup", onMouseUp);
    return () => view.removeEventListener("mouseup", onMouseUp);
  }, [view]);

  // Manage thread/book abort controller for user-triggered trace/show commands.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels in-flight trace or show requests on unmount or workbook switch
  useEffect(() => {
    const controller = new AbortController();
    const entry = { key: actionScopeKey, controller };
    actionAbortRef.current = entry;
    return () => {
      controller.abort();
      if (actionAbortRef.current === entry) actionAbortRef.current = null;
    };
  }, [actionScopeKey]);

  // Observe grid scroll container size for 2D virtualization.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks virtualized grid viewport dimensions via ResizeObserver
  useEffect(() => {
    if (!scrollEl) return;
    const syncSize = (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      setViewport((prev) =>
        prev.clientWidth === Math.round(width) && prev.clientHeight === Math.round(height)
          ? prev
          : {
              ...prev,
              clientWidth: Math.round(width),
              clientHeight: Math.round(height),
            },
      );
    };
    if (scrollEl.clientWidth > 0 && scrollEl.clientHeight > 0) {
      syncSize(scrollEl.clientWidth, scrollEl.clientHeight);
    }
    return observeResize(scrollEl, (entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) syncSize(rect.width, rect.height);
    });
  }, [scrollEl]);

  const syncScrollToActiveCell = useEffectEvent(
    (
      row: number,
      col: number,
      totalRows: number,
      totalCols: number,
      jumpSeqToApply: number,
      isFollowing: boolean,
    ) => {
      const el = scrollElRef.current;
      if (!el) return;
      const isNewJump = jumpSeqToApply > 0 && lastScrolledJumpRef.current !== jumpSeqToApply;
      if (!isFollowing && !isNewJump) return;
      if (isNewJump) {
        lastScrolledJumpRef.current = jumpSeqToApply;
      }
      scrollCellIntoViewport(el, row, col, {
        totalRows,
        totalCols,
        rowHeight: ROW_HEIGHT,
        colWidth: COL_WIDTH,
        rowHeaderWidth: ROW_HEADER_WIDTH,
        colHeaderHeight: COL_HEADER_HEIGHT,
      });
    },
  );

  // Scroll the active cell into view when following Excel or handling an explicit jump.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the virtualized grid viewport to keep Excel's selection or jumped cell visible
  useEffect(() => {
    if (!visible || !canOperate || !activeSheetName) return;
    syncScrollToActiveCell(
      activeBox.row1,
      activeBox.column1,
      dims.totalRows,
      dims.totalCols,
      appliedJumpSeq,
      following,
    );
  }, [
    visible,
    canOperate,
    following,
    appliedJumpSeq,
    activeSheetName,
    activeBox.row1,
    activeBox.column1,
    dims.totalRows,
    dims.totalCols,
  ]);

  const invokeSheets = useEffectEvent((targetBook: string, signal: AbortSignal) =>
    liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: { action: "sheets", book: targetBook, threadId: threadRef.threadId },
      },
      { signal },
    ),
  );

  const applySheetsResult = useEffectEvent(
    (targetBook: string, result: Awaited<ReturnType<typeof liveCmd>>) => {
      if (result._tag === "Failure") {
        const err = squashAtomCommandFailure(result);
        setSheetsError(
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
            gt`Could not read sheets for ${{ book: targetBook }}.`,
        );
        return;
      }
      setSheetsError(null);
      setSheetsState({ book: targetBook, sheets: result.value.sheets ?? [] });
    },
  );

  // Load sheets list when workbook changes or after agent edits (no polling).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads workbook sheet metadata when the book changes or agent changes arrive
  useEffect(() => {
    if (!visible || !canOperate || status.problem !== null) return;
    sheetsRequestKeyRef.current = `${bookName}:${changesSignature}:${sheetsRetryGen}`;
    const controller = new AbortController();
    void invokeSheets(bookName, controller.signal).then((result) => {
      if (!controller.signal.aborted) applySheetsResult(bookName, result);
    });
    return () => controller.abort();
  }, [visible, canOperate, bookName, changesSignature, sheetsRetryGen, status.problem]);

  const requestTile = useEffectEvent(
    async (
      scopeKey: string,
      targetBook: string,
      targetSheet: string,
      tile: TileCoord,
      generation: number,
    ) => {
      const result = await liveCmd({
        environmentId: threadRef.environmentId,
        input: {
          action: "range",
          book: targetBook,
          sheet: targetSheet,
          row: tile.row,
          column: tile.column,
          rows: tile.rows,
          columns: tile.columns,
          threadId: threadRef.threadId,
        },
      });
      const tracker = fetchedGenRef.current;
      // The user has moved on to another sheet.
      if (tracker.scopeKey !== scopeKey) return;
      if (tracker.inFlight.get(tile.key) === generation) tracker.inFlight.delete(tile.key);
      if (result._tag === "Failure") {
        const err = squashAtomCommandFailure(result);
        setTileError(
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
            gt`Could not read cells from ${{ sheet: targetSheet }}.`,
        );
        return;
      }
      const range = result.value.range;
      if (!range) return;
      setTileError(null);
      tracker.byKey.set(tile.key, generation);
      setTilesState((prev) => {
        const baseMap = prev.scopeKey === scopeKey ? prev.map : EMPTY_TILE_MAP;
        const { next, evicted } = putCachedTile(baseMap, tile.key, range);
        if (tracker.scopeKey === scopeKey) {
          for (const evictedKey of evicted) {
            tracker.byKey.delete(evictedKey);
          }
        }
        return { scopeKey, map: next };
      });
    },
  );

  const visibleTiles = computeVisibleTiles(viewport, layout, TILE_ROWS, TILE_COLS);
  const visibleTilesKey = visibleTiles.map((tile) => tile.key).join(" ");
  const loadVisibleTiles = useEffectEvent((generation: number) => {
    if (!activeSheetName) return;
    const tracker = fetchedGenRef.current;
    if (tracker.scopeKey !== tileScopeKey) {
      tracker.scopeKey = tileScopeKey;
      tracker.byKey.clear();
      tracker.inFlight.clear();
    }
    for (const tile of visibleTiles) {
      if (
        tracker.byKey.get(tile.key) === generation ||
        tracker.inFlight.get(tile.key) === generation
      )
        continue;
      tracker.inFlight.set(tile.key, generation);
      void requestTile(tileScopeKey, bookName, activeSheetName, tile, generation);
    }
  });

  // Excel reads one block at a time and keeps reading after a request is abandoned. So tiles are
  // asked for once scrolling rests, and a request that was sent is left to finish.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches visible spreadsheet tiles on demand when scrolling or when changes/selection update
  useEffect(() => {
    if (!visible || !canOperate || !tileScopeKey || status.problem !== null) return;
    if (visibleTilesKey === "") return;
    // A sheet that was just opened has nothing to show yet.
    if (fetchedGenRef.current.scopeKey !== tileScopeKey) {
      loadVisibleTiles(refetchGen);
      return;
    }
    const timer = setTimeout(() => loadVisibleTiles(refetchGen), TILE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [visible, canOperate, tileScopeKey, visibleTilesKey, refetchGen, status.problem]);

  function flashNotice(message: string) {
    setNotice(message);
    setTimeout(() => {
      setNotice((current) => (current === message ? null : current));
    }, 2400);
  }

  function selectCell(row: number, col: number, extend: boolean) {
    setFollowing(false);
    if (extend) {
      setUserFocus({ row, col });
    } else {
      setUserAnchor({ row, col });
      setUserFocus({ row, col });
    }
  }

  function handleCellMouseDown(row: number, col: number, shiftKey: boolean) {
    draggingRef.current = true;
    selectCell(row, col, shiftKey);
    scrollElRef.current?.focus({ preventScroll: true });
  }

  function handleCellMouseEnter(row: number, col: number) {
    if (!draggingRef.current) return;
    setFollowing(false);
    setUserFocus({ row, col });
  }

  function handleGridKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const baseRow = following ? activeBox.row1 : userFocus.row;
    const baseCol = following ? activeBox.column1 : userFocus.col;
    let nextRow = baseRow;
    let nextCol = baseCol;
    if (event.key === "ArrowUp") nextRow = Math.max(1, baseRow - 1);
    else if (event.key === "ArrowDown") nextRow = Math.min(dims.totalRows, baseRow + 1);
    else if (event.key === "ArrowLeft") nextCol = Math.max(1, baseCol - 1);
    else if (event.key === "ArrowRight") nextCol = Math.min(dims.totalCols, baseCol + 1);
    else if (event.key === "Home") nextCol = 1;
    else return;

    event.preventDefault();
    if (following && event.shiftKey) {
      setUserAnchor({ row: activeBox.row1, col: activeBox.column1 });
      setUserFocus({ row: nextRow, col: nextCol });
      setFollowing(false);
    } else {
      selectCell(nextRow, nextCol, event.shiftKey);
    }
    const el = scrollElRef.current;
    if (el) {
      const moved = scrollCellIntoViewport(el, nextRow, nextCol, layout);
      if (moved) {
        setViewport((prev) => ({
          ...prev,
          scrollTop: moved.scrollTop,
          scrollLeft: moved.scrollLeft,
        }));
      }
    }
  }

  async function handleShowInExcel() {
    if (!canOperate || !activeSheetName || showingInExcel) return;
    const signal = actionAbortRef.current?.controller.signal;
    setShowingInExcel(true);
    const result = await liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: {
          action: "show",
          book: bookName,
          sheet: activeSheetName,
          address: activeRangeText,
          threadId: threadRef.threadId,
        },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    setShowingInExcel(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setTileError(
        (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not show range in Excel.`,
      );
      return;
    }
    flashNotice(gt`Selected ${{ range: activeRangeText }} in Excel.`);
  }

  function handleSendRangeToChat() {
    if (!activeSheetName) return;
    const refText = formatComposerRangeRef(bookName, activeSheetName, activeBox);
    insertExcelRangeReference(composerDraftTarget, refText);
    composerRef?.current?.focusAtEnd();
    flashNotice(gt`Added ${{ reference: refText }} to chat.`);
  }

  async function handleTrace(direction: "precedents" | "dependents") {
    if (!canOperate || !activeSheetName) return;
    const signal = actionAbortRef.current?.controller.signal;
    const cellLabel = `${quoteSheetName(activeSheetName)}!${activeCellAddress}`;
    setTrace({
      direction,
      cellLabel,
      nodes: [],
      truncated: false,
      unchecked: [],
      loading: true,
      error: null,
    });
    const result = await liveCmd(
      {
        environmentId: threadRef.environmentId,
        input: {
          action: "trace",
          book: bookName,
          sheet: activeSheetName,
          address: activeCellAddress,
          direction,
          threadId: threadRef.threadId,
        },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted) return;
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setTrace({
        direction,
        cellLabel,
        nodes: [],
        truncated: false,
        unchecked: [],
        loading: false,
        error:
          (err instanceof Error ? errorDisplayMessage(err, resolve) : null) ??
          gt`Could not trace cell references.`,
      });
      return;
    }
    setTrace({
      direction,
      cellLabel,
      nodes: result.value.trace ?? [],
      truncated: result.value.truncated === true,
      unchecked: result.value.unchecked ?? [],
      loading: false,
      error: null,
    });
  }

  function handleTraceNodeClick(node: ExcelTraceNode) {
    const box = parseA1Box(node.address) ?? DEFAULT_BOX;
    setFollowing(false);
    setSelectedSheetName(node.sheet);
    setUserAnchor({ row: box.row1, col: box.column1 });
    setUserFocus({ row: box.row2, col: box.column2 });
    const el = scrollElRef.current;
    if (el) {
      const moved = scrollCellIntoViewport(el, box.row1, box.column1, layout);
      if (moved) {
        setViewport((prev) => ({
          ...prev,
          scrollTop: moved.scrollTop,
          scrollLeft: moved.scrollLeft,
        }));
      }
    }
  }

  function handleSelectSheet(sheetName: string) {
    setFollowing(false);
    setSelectedSheetName(sheetName);
    setUserAnchor({ row: 1, col: 1 });
    setUserFocus({ row: 1, col: 1 });
    setTrace(null);
    const el = scrollElRef.current;
    if (el) {
      el.scrollTop = 0;
      el.scrollLeft = 0;
      setViewport((prev) => ({ ...prev, scrollTop: 0, scrollLeft: 0 }));
    }
  }

  function handleSheetTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (sheets.length === 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % sheets.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + sheets.length) % sheets.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = sheets.length - 1;
    if (nextIndex < 0) return;
    const nextSheet = sheets[nextIndex];
    if (!nextSheet) return;
    event.preventDefault();
    handleSelectSheet(nextSheet.name);
    const tabs =
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  }

  const visibleCols: number[] = [];
  for (let c = visibleWindow.colStart; c <= visibleWindow.colEnd; c += 1) {
    visibleCols.push(c);
  }
  const visibleRows: number[] = [];
  for (let r = visibleWindow.rowStart; r <= visibleWindow.rowEnd; r += 1) {
    visibleRows.push(r);
  }

  const canvasWidth = ROW_HEADER_WIDTH + layout.totalCols * COL_WIDTH;
  const canvasHeight = COL_HEADER_HEIGHT + layout.totalRows * ROW_HEIGHT;

  return (
    <div className={styles.studioPane} role="tabpanel" aria-label={gt`Live spreadsheet`}>
      {/* Formula bar */}
      <div className={styles.liveFormulaBar}>
        <span className={styles.liveNameBox} dir="ltr" aria-label={gt`Selected range`}>
          {activeRangeText}
        </span>
        <div
          className={styles.liveFormulaContent}
          dir="ltr"
          role="textbox"
          aria-readonly="true"
          aria-label={gt`Active cell stored content`}
        >
          {storedContent ? (
            storedContent
          ) : (
            <span className="text-muted-foreground">
              {!canOperate ? (
                <T>Operate permission required to inspect cells</T>
              ) : activeCellLookup.loaded ? (
                <T>Empty cell</T>
              ) : (
                <T>Loading...</T>
              )}
            </span>
          )}
        </div>
      </div>

      {/* Compact action toolbar (wraps cleanly at 320 px) */}
      <div className={styles.liveSheetToolbar}>
        {following ? (
          <Badge variant="success" size="sm">
            <CompassIcon className="size-3" />
            <T>Following Excel</T>
          </Badge>
        ) : (
          <Button
            size="xs"
            variant="default"
            onClick={() => {
              setFollowing(true);
              setTrace(null);
              onFollowExcel?.();
            }}
          >
            <CompassIcon className="size-3" />
            <T>Follow Excel</T>
          </Button>
        )}

        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate || !activeSheetName || showingInExcel}
          onClick={() => void handleShowInExcel()}
        >
          <CrosshairIcon className="size-3" />
          <T>Show in Excel</T>
        </Button>

        <Button
          size="xs"
          variant="outline"
          disabled={!activeSheetName}
          onClick={handleSendRangeToChat}
        >
          <MessageSquarePlusIcon className="size-3" />
          <T>Add to chat</T>
        </Button>

        <Button
          size="xs"
          variant="ghost-muted"
          disabled={!canOperate || !activeSheetName}
          onClick={() => void handleTrace("precedents")}
        >
          <ArrowDownLeftIcon className="size-3" />
          <T>Precedents</T>
        </Button>

        <Button
          size="xs"
          variant="ghost-muted"
          disabled={!canOperate || !activeSheetName}
          onClick={() => void handleTrace("dependents")}
        >
          <ArrowUpRightIcon className="size-3" />
          <T>Dependents</T>
        </Button>

        {notice ? (
          <span role="status" aria-live="polite" className="text-2xs text-muted-foreground">
            {notice}
          </span>
        ) : null}
      </div>

      {/* Errors */}
      {sheetsError || tileError ? (
        <div className="border-b border-border/60 p-2">
          <Alert variant="error" size="compact">
            <AlertTitle>
              <T>Could not read sheet</T>
            </AlertTitle>
            <AlertDescription>{sheetsError ?? tileError}</AlertDescription>
            {canOperate ? (
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setSheetsError(null);
                    setTileError(null);
                    setSheetsRetryGen((n) => n + 1);
                    setRefetchGen((n) => n + 1);
                  }}
                >
                  <T>Retry</T>
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </div>
      ) : null}

      {/* Trace precedents / dependents drawer */}
      {trace ? (
        <div className={styles.liveTraceDrawer} role="region" aria-label={gt`Cell trace`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-medium">
              <span>
                {trace.direction === "precedents" ? (
                  <T>
                    Precedents of{" "}
                    <Var>
                      <code dir="ltr">{trace.cellLabel}</code>
                    </Var>
                  </T>
                ) : (
                  <T>
                    Dependents of{" "}
                    <Var>
                      <code dir="ltr">{trace.cellLabel}</code>
                    </Var>
                  </T>
                )}
              </span>
              {!trace.loading ? (
                <Badge variant="secondary" size="sm">
                  {trace.nodes.length}
                </Badge>
              ) : null}
            </div>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Close trace`}
              onClick={() => setTrace(null)}
            >
              <XIcon className="size-3" />
            </Button>
          </div>

          {trace.loading ? (
            <p className={styles.notice}>
              <T>Tracing references...</T>
            </p>
          ) : trace.error ? (
            <p role="alert" className={styles.errorBox}>
              {trace.error}
            </p>
          ) : trace.nodes.length === 0 ? (
            <p className={styles.notice}>
              {trace.direction === "precedents" ? (
                <T>This cell does not read any other cells.</T>
              ) : (
                <T>No formulas in this workbook reference this cell.</T>
              )}
            </p>
          ) : (
            <div className="space-y-1">
              {trace.nodes.map((node) => {
                const label = `${quoteSheetName(node.sheet)}!${node.address}`;
                const indentPx = Math.min(4, Math.max(0, node.depth - 1)) * 12;
                return (
                  <button
                    key={`${node.sheet}|${node.address}|${node.depth}|${node.via ?? ""}`}
                    type="button"
                    onClick={() => handleTraceNodeClick(node)}
                    style={{ paddingLeft: `${8 + indentPx}px` }}
                    className="flex w-full cursor-pointer items-baseline justify-between gap-2 rounded border border-border/60 bg-background px-2 py-1 text-left font-mono text-2xs hover:bg-accent"
                  >
                    <span className="truncate font-semibold text-foreground" dir="ltr">
                      {label}
                    </span>
                    <span className="truncate text-muted-foreground" dir="ltr">
                      {node.formula ??
                        (node.value !== undefined ? formatStoredContent(node.value) : "")}
                    </span>
                  </button>
                );
              })}
              {trace.truncated ? (
                <p className={styles.notice}>
                  <T>Showing the first 200 referenced cells.</T>
                </p>
              ) : null}
              {trace.unchecked.length > 0 ? (
                <p className={styles.notice}>
                  <T>
                    Skipped large sheets: <Var>{trace.unchecked.join(", ")}</Var>
                  </T>
                </p>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {/* Virtualized 2D grid */}
      {!canOperate ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
          <p className="max-w-xs">
            <T>
              Live workbook status is streaming, but reading cell contents requires operate
              permission.
            </T>
          </p>
          {activeSheetName ? (
            <p className="font-mono text-foreground" dir="ltr">
              {formatComposerRangeRef(bookName, activeSheetName, activeBox)}
            </p>
          ) : null}
        </div>
      ) : (
        <div
          ref={(node) => {
            scrollElRef.current = node;
            setScrollEl(node);
          }}
          role="grid"
          tabIndex={0}
          aria-label={activeSheetName ? gt`Sheet ${{ name: activeSheetName }}` : gt`Spreadsheet`}
          aria-readonly="true"
          className={styles.liveGridViewport}
          onKeyDown={handleGridKeyDown}
          onScroll={(event) => {
            const target = event.currentTarget;
            setViewport((prev) =>
              prev.scrollTop === target.scrollTop && prev.scrollLeft === target.scrollLeft
                ? prev
                : {
                    ...prev,
                    scrollTop: target.scrollTop,
                    scrollLeft: target.scrollLeft,
                  },
            );
          }}
        >
          <div
            className={styles.liveGridCanvas}
            style={{ width: `${canvasWidth}px`, height: `${canvasHeight}px` }}
          >
            {/* Sticky column headers */}
            <div
              className={styles.liveColHeaderBar}
              style={{ width: `${canvasWidth}px`, height: `${COL_HEADER_HEIGHT}px` }}
            >
              <div
                className={styles.liveGridCorner}
                style={{ width: `${ROW_HEADER_WIDTH}px`, height: `${COL_HEADER_HEIGHT}px` }}
              />
              {visibleCols.map((col) => {
                const selected = col >= activeBox.column1 && col <= activeBox.column2;
                return (
                  <div
                    key={col}
                    role="columnheader"
                    data-selected={selected || undefined}
                    className={styles.liveColHeaderCell}
                    style={{
                      left: `${ROW_HEADER_WIDTH + (col - 1) * COL_WIDTH}px`,
                      width: `${COL_WIDTH}px`,
                      height: `${COL_HEADER_HEIGHT}px`,
                    }}
                  >
                    {columnLetters(col)}
                  </div>
                );
              })}
            </div>

            {/* Sticky row headers */}
            <div
              className={styles.liveRowHeaderCol}
              style={{
                width: `${ROW_HEADER_WIDTH}px`,
                height: `${canvasHeight - COL_HEADER_HEIGHT}px`,
              }}
            >
              {visibleRows.map((row) => {
                const selected = row >= activeBox.row1 && row <= activeBox.row2;
                return (
                  <div
                    key={row}
                    role="rowheader"
                    data-selected={selected || undefined}
                    className={styles.liveRowHeaderCell}
                    style={{
                      top: `${(row - 1) * ROW_HEIGHT}px`,
                      width: `${ROW_HEADER_WIDTH}px`,
                      height: `${ROW_HEIGHT}px`,
                    }}
                  >
                    {row}
                  </div>
                );
              })}
            </div>

            {/* Visible cells */}
            {visibleRows.map((row) =>
              visibleCols.map((col) => {
                const cell = lookupCellInTiles(currentTiles, row, col, TILE_ROWS, TILE_COLS);
                const displayText = cell.loaded
                  ? formatDisplayCell(cell.stored, cell.value, cell.text)
                  : "";
                const isNumeric = cell.loaded && typeof cell.value === "number";
                const isFormula = cell.loaded && isFormulaCell(cell.stored);
                const isError = cell.loaded && isErrorCell(cell.value, cell.text);
                const isSelected =
                  row >= activeBox.row1 &&
                  row <= activeBox.row2 &&
                  col >= activeBox.column1 &&
                  col <= activeBox.column2;
                const isActive = row === activeBox.row1 && col === activeBox.column1;

                return (
                  <div
                    key={`${row}:${col}`}
                    role="gridcell"
                    aria-selected={isSelected}
                    data-row={row}
                    data-col={col}
                    data-numeric={isNumeric || undefined}
                    data-formula={isFormula || undefined}
                    data-error={isError || undefined}
                    data-selected={isSelected || undefined}
                    data-active={isActive || undefined}
                    dir={isNumeric || isError ? "ltr" : "auto"}
                    className={styles.liveCell}
                    style={{
                      top: `${COL_HEADER_HEIGHT + (row - 1) * ROW_HEIGHT}px`,
                      left: `${ROW_HEADER_WIDTH + (col - 1) * COL_WIDTH}px`,
                      width: `${COL_WIDTH}px`,
                      height: `${ROW_HEIGHT}px`,
                    }}
                    onMouseDown={(event) => {
                      if (event.button !== 0) return;
                      handleCellMouseDown(row, col, event.shiftKey);
                    }}
                    onMouseEnter={() => handleCellMouseEnter(row, col)}
                  >
                    {displayText}
                  </div>
                );
              }),
            )}
          </div>
        </div>
      )}

      {/* Sheet tabs along the bottom */}
      <div className={styles.liveSheetTabsBottom} role="tablist" aria-label={gt`Workbook sheets`}>
        {sheets.length === 0 ? (
          <span className="px-1 text-2xs text-muted-foreground">
            {sheetsLoading ? (
              <T>Loading sheets...</T>
            ) : activeSheetName ? (
              activeSheetName
            ) : (
              <T>No sheets</T>
            )}
          </span>
        ) : (
          sheets.map((sheet, index) => {
            const isActive = activeSheetName === sheet.name;
            return (
              <button
                key={sheet.name}
                role="tab"
                type="button"
                tabIndex={isActive ? 0 : -1}
                aria-selected={isActive}
                data-active={isActive}
                className={styles.sheetTab}
                dir="auto"
                onClick={() => handleSelectSheet(sheet.name)}
                onKeyDown={(event) => handleSheetTabKeyDown(event, index)}
              >
                {!sheet.visible ? <EyeOffIcon size={10} aria-hidden /> : null}
                {sheet.protected ? <LockIcon size={10} aria-hidden /> : null}
                <span>{sheet.name}</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
