import { useQueryClient } from "@tanstack/react-query";
import { screenshotReviewCountsKey } from "@/components/sourcing-review-counts";
import { operationId } from "@/lib/operation-id";
import { usePageState } from "@/lib/page-state";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { UNSAFE_DataRouterContext } from "react-router-dom";
import { createPortal } from "react-dom";
import {
  ArrowDownUp,
  Check,
  Download,
  Filter,
  Image as ImageIcon,
  Plus,
  Redo2,
  RefreshCw,
  Search,
  Trash2,
  Undo2,
  Upload,
} from "lucide-react";
import { ApiError, api, downloadFile, serverNow } from "@/lib/api";
import {
  defaultView,
  checkedSourcingRows,
  chicagoDay,
  chicagoDayStart,
  nextQueueBoundary,
  queueCounts,
  visibleRows,
  hasUnexpectedEdits,
  mergeChanges,
  nativeChanges,
  normalStyle,
  readSourcingSheet,
  filteredSummary,
  refusedReason,
  reconcileScreenshotReview,
  type CellStyle,
  type Change,
  type JobAgeOrder,
  type QueueCounts,
  type QueueFocus,
  type QueueLinkFilter,
  type QueueStatus,
  type Selection,
  type SheetView,
  type Snapshot,
  type Tab,
} from "@/lib/sourcing";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import SourcingDraftGuard from "./sourcing-draft-guard";
import SourcingImport from "./sourcing-import";
import SourcingProgress, { useSourcingProgress } from "./sourcing-progress";
import SourcingDays from "./sourcing-days";
import { SheetGrid } from "./sourcing-grid";
import SourcingQueueBar, { queueOrder } from "./sourcing-queue";
function restoredSheetView(value: string): SheetView {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaultView;
    const view = parsed as Record<string, unknown>;
    if (Object.keys(view).length !== 5 || typeof view.find !== "string" || typeof view.filter !== "string"
      || typeof view.filterColumn !== "number" || !Number.isSafeInteger(view.filterColumn) || view.filterColumn < 0
      || typeof view.sortColumn !== "number" || !Number.isSafeInteger(view.sortColumn) || view.sortColumn < 0
      || typeof view.direction !== "string" || !["none", "asc", "desc"].includes(view.direction)) return defaultView;
    return { find: view.find, filter: view.filter, filterColumn: view.filterColumn, sortColumn: view.sortColumn, direction: view.direction as SheetView["direction"] };
  } catch { return defaultView; }
}
type History = { undo: Change[]; redo: Change[] };
type StructureAction =
  | "insert_rows"
  | "delete_rows"
  | "add_column"
  | "rename_column"
  | "delete_column";
export default function SourcingEditor({
  tab,
  onDirty,
  highlightId,
  highlightRow,
  initialDay,
  onDayChange,
  daySlot = null,
  queueEnd,
  queueBelow,
  fullToolbar = false,
  onQueueCounts,
}: {
  tab: Tab;
  onDirty: (dirty: boolean) => void;
  highlightId?: string;
  highlightRow?: number;
  initialDay?: string;
  onDayChange?: (day: string) => void;
  /** Page toolbar element that hosts the day controls. */
  daySlot?: HTMLElement | null;
  /** Table-level controls the page adds to the status bar (Filter) and its panel. */
  queueEnd?: React.ReactNode;
  queueBelow?: React.ReactNode;
  /** Show the editor's own tool row (undo, rows, filters, checks, import/export). */
  fullToolbar?: boolean;
  /** Live queue counts for this sheet, for the account tab badge. */
  onQueueCounts?: (counts: QueueCounts) => void;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [changes, setChanges] = useState<Change[]>([]),
    [saving, setSaving] = useState(false),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState<Selection>({
      rows: [1],
      columns: [0],
    }),
    [structureOpen, setStructureOpen] = useState<StructureAction | null>(null),
    [importOpen, setImportOpen] = useState(false),
    [importDirty, setImportDirty] = useState(false),
    [typing, setTyping] = useState(false);
  const [savedView, setSavedView] = usePageState("/sourcing", `tab:${tab.id}:sheetView`, JSON.stringify(defaultView));
  const view = useMemo(() => restoredSheetView(savedView), [savedView]);
  const setView = useCallback((next: SheetView) => setSavedView(JSON.stringify({
    find: next.find, filter: next.filter, filterColumn: next.filterColumn,
    sortColumn: next.sortColumn, direction: next.direction,
  })), [setSavedView]);
  const [showFilters, setShowFilters] = usePageState("/sourcing", `tab:${tab.id}:showFilters`, false);
  const client = useQueryClient();
  const {progress,run:runJobOperation} = useSourcingProgress(tab.id,snapshot?.revision);
  // Only a save answers with what it left out. Keep that when the sheet refreshes itself,
  // until the next save or a dismissal.
  const [leftOut, setLeftOut] = useState<Snapshot["filtered"] | null>(null);
  const filtered = snapshot?.filtered;
  useEffect(() => { if (filtered) setLeftOut(filteredSummary(filtered) ? filtered : null); }, [filtered]);
  const compactAfterPaste = useRef(false);
  const [exportError,setExportError] = useState("");
  const [rowDeleteNotice, setRowDeleteNotice] = useState("");
  // The work queue opens on To do across all days; a day is only a history filter.
  const [day, setDay] = useState(initialDay ?? "");
  const [pendingScreenshotsOnly, setPendingScreenshotsOnly] = useState(false);
  useEffect(() => { onDayChange?.(day); }, [day, onDayChange]);
  const [status, setStatus] = usePageState<QueueStatus>("/sourcing", `tab:${tab.id}:queue-status`, initialDay ? "all" : "todo", value => ["todo","completed","expired","all"].includes(value)),
    [focus, setFocus] = useState<QueueFocus | null>(null), [linkFilter, setLinkFilter] = useState<QueueLinkFilter | null>(null),
    [reverse, setReverse] = useState(false),
    [ageOrder, setAgeOrder] = useState<JobAgeOrder>(),
    [now, setNow] = useState(() => serverNow());
  // Jobs completed while viewing To do stay in place until the view changes, so rows do not jump.
  const [completedHere, setCompletedHere] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setCompletedHere(new Set()); }, [status, focus, linkFilter, day]);
  const dayStart = useMemo(() => chicagoDayStart(now), [now]);
  const scope = day || "all";
  const scopedView = useMemo(() => ({ ...view, day, pendingScreenshotsOnly, queue: { status, focus, linkFilter, now, dayStart, keep: completedHere, reverse, ageOrder } }), [view, day, pendingScreenshotsOnly, status, focus, linkFilter, now, dayStart, completedHere, reverse, ageOrder]);
  const pendingScreenshotCount = Object.values(snapshot?.screenshot_rows ?? {}).filter(evidence => evidence.decision === "pending").length;
  const [assignOpen, setAssignOpen] = useState(false),
    [assignDay, setAssignDay] = useState(chicagoDay());
  const assignContext = useRef<{ revision: string; ids: string[] } | null>(
    null,
  );
  const resolvedHighlight = useRef("");
  const typingRef = useRef(typing);
  typingRef.current = typing;
  const structureContext = useRef<{
      snapshot: Snapshot;
      selection: Selection;
    } | null>(null),
    actionContext = useRef<{ structural: boolean; expected?: Change[] }>({
      structural: false,
    });
  const dataRouter = useContext(UNSAFE_DataRouterContext),
    history = useRef<History[]>([]),
    future = useRef<History[]>([]),
    inFlight = useRef(false),
    alive = useRef(true),
    draft = useRef(changes),
    base = useRef(snapshot),
    auxDirty = useRef(false),
    loadSequence = useRef(0),
    pendingLoad = useRef<AbortController | null>(null),
    lastAction = useRef<(() => Promise<Snapshot>) | null>(null),
    saveOperation = useRef<{ body: string; id: string } | null>(null),
    resizeTimer = useRef(0);
  const selecting = useRef(false), deferredLoad = useRef(false), deferredClock = useRef(false);
  draft.current = changes;
  base.current = snapshot;
  // Save and import responses omit the bidder's opened jobs; keep the last loaded ones
  // until the next poll so the admin's opened marks don't blink out after an edit.
  const keepOpened = (result: Snapshot) => reconcileScreenshotReview(
    result.opened_row_ids === undefined && base.current?.id === result.id && base.current.opened_row_ids
      ? {...result, opened_row_ids: base.current.opened_row_ids} : result,
  );
  auxDirty.current = importDirty || assignOpen;
  const dirty =
      changes.length > 0 ||
      importDirty ||
      typing ||
      assignOpen,
    locked = saving || !!error || importOpen;
  const counts = useMemo(() => snapshot ? queueCounts(snapshot, changes, now, dayStart) : null, [snapshot, changes, now, dayStart]);
  // A ref, so a caller passing a new function each render cannot cause a render loop.
  const reportCounts = useRef(onQueueCounts);
  reportCounts.current = onQueueCounts;
  useEffect(() => { if (counts) reportCounts.current?.(counts); }, [counts]);
  useEffect(() => {
    // Re-evaluate exactly when the next job crosses into "expiring soon" or "expired", or at midnight.
    if (!snapshot) return;
    const wait = Math.max(1000, Math.min(nextQueueBoundary(snapshot, changes, now, dayStart) - serverNow() + 250, 2 ** 31 - 1));
    const timer = window.setTimeout(() => {
      if (selecting.current) deferredClock.current = true;
      else setNow(serverNow());
    }, wait);
    return () => window.clearTimeout(timer);
  }, [snapshot, changes, now, dayStart]);
  const load = useCallback(async () => {
    if (selecting.current) { deferredLoad.current = true; return; }
    if (
      pendingLoad.current ||
      inFlight.current ||
      draft.current.length ||
      auxDirty.current ||
      typingRef.current
    )
      return;
    const sequence = ++loadSequence.current;
    const controller = new AbortController();
    pendingLoad.current = controller;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30_000);
    setLoading(true);
    try {
      const data = await readSourcingSheet(tab.id, controller.signal);
      if (selecting.current) { deferredLoad.current = true; return; }
      if (
        alive.current &&
        sequence === loadSequence.current &&
        !draft.current.length &&
        !inFlight.current &&
        !auxDirty.current &&
        !typingRef.current
      ) {
        if (base.current?.revision !== data.revision) {
          history.current = [];
          future.current = [];
        }
        // Polling an unchanged sheet must not erase the last check's reasons.
        setSnapshot(base.current && base.current.id===data.id && base.current.revision===data.revision
          ? {...data,verification:base.current.verification} : data);
        setNow(serverNow());
        setChanges([]);
        setError("");
        lastAction.current = null;
      }
    } catch (e) {
      if (alive.current && sequence === loadSequence.current)
        setError(timedOut ? "Loading this sheet took too long. Check your connection and reload the sheet." : e instanceof Error ? e.message : "Could not load sheet.");
    } finally {
      window.clearTimeout(timeout);
      if (pendingLoad.current === controller) pendingLoad.current = null;
      if (alive.current && sequence === loadSequence.current) setLoading(false);
    }
  }, [tab.id]);
  const selectionGesture = (active: boolean) => {
    selecting.current = active;
    if (active || !alive.current) return;
    if (deferredClock.current) { deferredClock.current = false; setNow(serverNow()); }
    if (deferredLoad.current) { deferredLoad.current = false; void load(); }
  };
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      loadSequence.current++;
      pendingLoad.current?.abort();
      pendingLoad.current = null;
      window.clearTimeout(resizeTimer.current);
    };
  }, [load]);
  useEffect(() => {
    onDirty(dirty || saving);
    return () => onDirty(false);
  }, [dirty, saving, onDirty]);
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => {
      if (
        draft.current.length ||
        auxDirty.current ||
        inFlight.current ||
        typingRef.current
      ) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, []);
  useEffect(() => {
    const focus = () => {
      if (document.visibilityState === "visible") void load();
    };
    const timer = window.setInterval(focus, 15000);
    window.addEventListener("focus", focus);
    window.addEventListener("mailcheck:check-completed", focus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("mailcheck:check-completed", focus);
    };
  }, [load]);
  const execute = useCallback(
    async (
      action: () => Promise<Snapshot>,
      structural = false,
      expected?: Change[],
    ) => {
      if (inFlight.current) return;
      const starting = base.current;
      loadSequence.current++;
      pendingLoad.current?.abort();
      pendingLoad.current = null;
      setLoading(false);
      actionContext.current = { structural, expected };
      inFlight.current = true;
      setSaving(true);
      setError("");
      lastAction.current = action;
      try {
        const result = await action();
        void client.invalidateQueries({queryKey: ["payments"]});
        void client.invalidateQueries({queryKey: ["applications-today"]});
        if (expected?.some(change => change.value === "true" && starting?.columns[change.col]?.kind === "check")) {
          void client.invalidateQueries({queryKey: ["dashboard-metrics"]});
          void client.invalidateQueries({queryKey: ["teams"]});
        }
        if (expected?.some(change => change.screenshotEvidenceId)) {
          void client.invalidateQueries({queryKey: screenshotReviewCountsKey});
        }
        if (alive.current) {
          if (
            structural ||
            (starting && hasUnexpectedEdits(starting, result, expected || []))
          ) {
            history.current = [];
            future.current = [];
          }
          setSnapshot(keepOpened(result));
          setNow(serverNow());
          setChanges([]);
          compactAfterPaste.current = false;
          if (structural) setView(defaultView);
          lastAction.current = null;
          saveOperation.current = null;
        }
      } catch (e) {
        if (alive.current)
          setError(
            e instanceof Error
              ? e.message
              : "Save failed. Your draft is preserved.",
          );
      } finally {
        inFlight.current = false;
        if (alive.current) setSaving(false);
      }
    },
    [client],
  );
  const save = useCallback(async () => {
    if (!draft.current.length || !base.current || typingRef.current) return;
    try {
      const changes = nativeChanges(base.current, draft.current),
        body = JSON.stringify(changes);
      if (saveOperation.current?.body !== body)
        saveOperation.current = { body, id: operationId() };
      const payload = {
        operation: saveOperation.current.id,
        changes,
        work_date: scope,
        // In the queue, new jobs take today's date; older jobs keep theirs.
        ...(day ? {} : {assign_date: chicagoDay(new Date(serverNow()))}),
        ...(compactAfterPaste.current ? {compact_rows: true} : {}),
      };
      await execute(
        () => compactAfterPaste.current ? runJobOperation(`/api/sourcing/tabs/${tab.id}/save`,payload) : api.post<Snapshot>(`/api/sourcing/tabs/${tab.id}/save`, payload),
        false,
        draft.current,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    }
  }, [execute, tab.id, day, scope, runJobOperation]);
  useEffect(() => {
    if (
      !changes.length ||
      saving ||
      error ||
      importOpen ||
      typing
    )
      return;
    const timer = window.setTimeout(() => void save(), 1200);
    return () => window.clearTimeout(timer);
  }, [changes, saving, error, save, importOpen, typing]);
  const edit = (next: Change[]) => {
    if (locked || !snapshot) return;
    const keys = new Map(
        [...changes, ...next].map((c) => [`${c.row}:${c.col}`, c]),
      ),
      undo: Change[] = [],
      redo: Change[] = [];
    for (const cell of keys.values()) {
      const original = snapshot.rows[cell.row]?.[cell.col],
        before = changes.find((c) => c.row === cell.row && c.col === cell.col),
        after = next.find((c) => c.row === cell.row && c.col === cell.col);
      const old = {
          row: cell.row,
          col: cell.col,
          value: before?.value ?? String(original?.value ?? ""),
          style: normalStyle({ ...original?.style, ...before?.style }),
        },
        value = {
          row: cell.row,
          col: cell.col,
          value: after?.value ?? String(original?.value ?? ""),
          style: normalStyle({ ...original?.style, ...after?.style }),
        };
      if (JSON.stringify(old) !== JSON.stringify(value)) {
        undo.push(old);
        redo.push(value);
      }
    }
    if (undo.length) {
      history.current.push({ undo, redo });
      future.current = [];
    }
    if (status === "todo") {
      const checks = new Set(snapshot.columns.flatMap((column, col) => column.kind === "check" ? [col] : []));
      // By row id: a save can re-order or compact the sheet, so row positions are not stable.
      const done = next.filter(change => checks.has(change.col) && change.value === "true").map(change => snapshot.row_ids[change.row]).filter(Boolean);
      if (done.some(row => !completedHere.has(row))) setCompletedHere(new Set([...completedHere, ...done]));
    }
    setChanges(next);
  };
  const undo = () => {
    const item = history.current.pop();
    if (item && snapshot) {
      future.current.push(item);
      setChanges(mergeChanges(snapshot, changes, item.undo));
    }
  };
  const redo = () => {
    const item = future.current.pop();
    if (item && snapshot) {
      history.current.push(item);
      setChanges(mergeChanges(snapshot, changes, item.redo));
    }
  };
  const format = (style: CellStyle) => {
    if (!snapshot || selection.rows.length * selection.columns.length > 10000)
      return;
    const values: Change[] = [];
    const checked=checkedSourcingRows(snapshot,changes);
    for (const row of selection.rows.filter(row=>!checked.has(row)))
      for (const col of selection.columns) {
        const previous = changes.find((c) => c.row === row && c.col === col);
        values.push({
          row,
          col,
          style: normalStyle({
            ...snapshot.rows[row]?.[col]?.style,
            ...previous?.style,
            ...style,
          }),
        });
      }
    edit(mergeChanges(snapshot, changes, values));
  };
  const selectedStyle = normalStyle({
    ...snapshot?.rows[selection.rows[0]]?.[selection.columns[0]]?.style,
    ...changes.find(
      (c) => c.row === selection.rows[0] && c.col === selection.columns[0],
    )?.style,
  });
  const openStructure = (action: StructureAction) => {
    if (snapshot) {
      structureContext.current = {
        snapshot,
        selection: {
          rows: [...selection.rows],
          columns: [...selection.columns],
        },
      };
      setStructureOpen(action);
    }
  };
  const structure = async (command: Record<string, unknown>) => {
    if (!snapshot || dirty || inFlight.current) return;
    setStructureOpen(null);
    const payload = {
      operation: operationId(),
      revision:
        structureContext.current?.snapshot.revision || snapshot.revision,
      work_date: scope,
      ...command,
    };
    await execute(
      () =>
        api.post<Snapshot>(`/api/sourcing/tabs/${tab.id}/structure`, payload),
      true,
    );
  };
  const deleteSelectedRows = async (rows = selection.rows) => {
    const current = base.current;
    if (!current || inFlight.current || locked) return;
    if (draft.current.length || typingRef.current || auxDirty.current) {
      setRowDeleteNotice("Wait for Saved before deleting selected rows.");
      return;
    }
    const ids = [...new Set(rows.filter(row => row > 0).map(row => current.row_ids[row]).filter(Boolean))];
    if (!ids.length) return;
    if (ids.length > 1000) {setRowDeleteNotice("Select up to 1,000 rows to delete at a time."); return;}
    setRowDeleteNotice("");
    const payload = {operation: operationId(), revision: current.revision, action: "delete_rows", ids, work_date: scope};
    await execute(async () => {
      const result = await api.post<Snapshot>(`/api/sourcing/tabs/${tab.id}/structure`, payload);
      void client.invalidateQueries({queryKey: ["payments"]});
      void client.invalidateQueries({queryKey: ["applications-today"]});
      return result;
    }, true);
  };
  const resize = (col: number, width: number) => {
    window.clearTimeout(resizeTimer.current);
    resizeTimer.current = window.setTimeout(() => {
      const current = base.current;
      if (
        !current ||
        draft.current.length ||
        inFlight.current ||
        auxDirty.current
      )
        return;
      const payload = {
        operation: operationId(),
        revision: current.revision,
        action: "resize_column",
        column_id: current.columns[col].id,
        width: Math.max(70, Math.min(width, 1200)),
      };
      void execute(
        () =>
          api.post<Snapshot>(`/api/sourcing/tabs/${tab.id}/structure`, payload),
        true,
      );
    }, 600);
  };
  const reload = async () => {
    if (
      dirty &&
      !window.confirm(
        "Discard this draft and reload the saved sheet?",
      )
    )
      return;
    setChanges([]);
    draft.current = [];
    setImportDirty(false);
    auxDirty.current = false;
    setImportOpen(false);
    saveOperation.current = null;
    history.current = [];
    future.current = [];
    await load();
  };
  const download = () => {
    const url = URL.createObjectURL(
      new Blob(
        [
          JSON.stringify(
            {
              tab: tab.title,
              revision: snapshot?.revision,
              row_ids: snapshot?.row_ids,
              columns: snapshot?.columns,
              changes,
              work_date: scope,
            },
            null,
            2,
          ),
        ],
        { type: "application/json" },
      ),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "mailcheck-sheet-draft.json";
    link.click();
    URL.revokeObjectURL(url);
  };
  const appendJobs = async (pastedRows: string[][]) => {
    if (!snapshot) return;
    const rows = pastedRows.filter(row => row.some(value => value.trim()));
    if (!rows.length) return;
    if (rows.reduce((n, r) => n + r.length, 0) > 10000) {
      setError("Append up to 10,000 cells at a time.");
      return;
    }
    const payload = {
      operation: operationId(),
      revision: snapshot.revision,
      work_date: day || chicagoDay(new Date(serverNow())),
      rows,
    };
    const url = `/api/sourcing/tabs/${tab.id}/append`;
    await execute(async () => {
      let result;
      try {
        result = await runJobOperation(url, payload);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409 ||
            error.message !== "The sheet changed. Reload before changing its structure or importing rows.") throw error;
        // The server rejected this write before applying it. Retry only when
        // the clipboard's positional columns still have the same meaning.
        const fresh = await readSourcingSheet(tab.id, AbortSignal.timeout(30_000));
        if (fresh.columns.length !== snapshot.columns.length ||
            fresh.columns.some((column, index) => column.id !== snapshot.columns[index].id ||
              column.kind !== snapshot.columns[index].kind)) throw error;
        payload.revision = fresh.revision;
        result = await runJobOperation(url, payload);
      }
      if (alive.current && !fullToolbar) {
        setStatus(day ? "all" : "todo");
        setFocus(null);
        setLinkFilter(null);
        setPendingScreenshotsOnly(false);
        setReverse(false);
        setAgeOrder(undefined);
      }
      return result;
    }, true);
  };
  const checkApplications = async () => {
    if (!snapshot || !day || day === "undated" || day === "all" || dirty || locked || typingRef.current) return;
    const payload = {operation: operationId(), revision: snapshot.revision, work_date: day};
    await execute(async () => {
      const result = await api.post<Snapshot>(`/api/sourcing/tabs/${tab.id}/verify`, payload);
      void client.invalidateQueries({queryKey: ["payments"]});
      void client.invalidateQueries({queryKey: ["applications-today"]});
      void client.invalidateQueries({queryKey: ["bootstrap"], exact: true});
      void client.invalidateQueries({queryKey: ["dashboard"]});
      return result;
    });
  };
  const focusRow =
    highlightId && snapshot
      ? snapshot.row_ids.indexOf(highlightId)
      : highlightRow;
  useEffect(() => {
    if (!snapshot) return;
    if (highlightId && resolvedHighlight.current !== highlightId) {
      const index = snapshot.row_ids.indexOf(highlightId);
      if (index > 0) {
        setPendingScreenshotsOnly(false);
        setStatus("all");
        setFocus(null);
        setDay("");
        resolvedHighlight.current = highlightId;
      }
    }
    const visible = visibleRows(snapshot, [], { ...defaultView, day, queue: scopedView.queue }).slice(1);
    setSelection((previous) =>
      previous.rows.length > 0 &&
      previous.rows.every((r) => visible.includes(r))
        ? previous
        : { rows: visible.slice(0, 1), columns: previous.columns },
    );
  }, [day, snapshot, highlightId, scopedView.queue]);
  const selectedJobs = snapshot
    ? selection.rows.filter(
        (r) =>
          r > 0 &&
          snapshot.rows[r]?.some((c) => String(c.value)) &&
          (!day || !snapshot.row_dates ||
            snapshot.row_dates[r] === (day === "undated" ? null : day)),
      )
    : [];
  const openAssign = () => {
    if (!snapshot || !selectedJobs.length) return;
    assignContext.current = {
      revision: snapshot.revision,
      ids: selectedJobs.map((r) => snapshot.row_ids[r]),
    };
    setAssignDay(day === "undated" ? chicagoDay() : day);
    setAssignOpen(true);
  };
  const assignDate = async () => {
    const context = assignContext.current;
    if (!context || !assignDay) return;
    const payload = {
      operation: operationId(),
      revision: context.revision,
      action: "move_date",
      ids: context.ids,
      work_date: assignDay,
    };
    setAssignOpen(false);
    await execute(async () => {
      const result = await api.post<Snapshot>(
        `/api/sourcing/tabs/${tab.id}/structure`,
        payload,
      );
      if (alive.current && day) setDay(payload.work_date);
      return result;
    }, true);
  };
  const keyboard = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      !(e.metaKey || e.ctrlKey) ||
      (e.target as Element).closest("input,textarea") ||
      locked
    )
      return;
    const key = e.key.toLowerCase();
    if (!fullToolbar && key !== 'z') return;
    if (key === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (key === "b") {
      e.preventDefault();
      format({ bold: !selectedStyle.bold });
    } else if (key === "i") {
      e.preventDefault();
      format({ italic: !selectedStyle.italic });
    }
  };
  return (
    <div className="sheet-editor" onKeyDown={keyboard}>
      {dataRouter && (
        <SourcingDraftGuard dirty={dirty || saving} saving={saving} />
      )}
      {!fullToolbar && daySlot && createPortal(
        <SourcingDays
          compact
          allowAll
          day={day}
          onChange={(next) => {
            history.current = [];
            future.current = [];
            setPendingScreenshotsOnly(false);
            setDay(next);
            setStatus(next ? "all" : "todo"); // a day is history: show all of it
            setFocus(null);
            setView(defaultView);
          }}
          disabled={locked || dirty || loading || !!structureOpen}
          snapshot={snapshot}
          onAssign={openAssign}
          canAssign={selectedJobs.length > 0 && selectedJobs.length <= 1000}
        />, daySlot)}
      {fullToolbar && <div className="sourcing-command-bar">
      <SourcingDays
        allowAll
        day={day}
        onChange={(next) => {
          history.current = [];
          future.current = [];
          setPendingScreenshotsOnly(false);
          setDay(next);
          setStatus(next ? "all" : "todo");
          setFocus(null);
          setView(defaultView);
        }}
        disabled={locked || dirty || loading || !!structureOpen}
        snapshot={snapshot}
        onAssign={openAssign}
        canAssign={selectedJobs.length > 0 && selectedJobs.length <= 1000}
      />
      <div className="sheet-edit-toolbar native-sheet-toolbar">
        <div className="sheet-toolbar-group">
          <Button
            size="icon"
            variant="ghost"
            aria-label="Undo edit"
            disabled={locked || !history.current.length}
            onClick={undo}
          >
            <Undo2 size={16} />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label="Redo edit"
            disabled={locked || !future.current.length}
            onClick={redo}
          >
            <Redo2 size={16} />
          </Button>
        </div>
        <div className="sheet-toolbar-group">
          <Button
            size="sm"
            variant="ghost"
            disabled={locked || dirty || !snapshot}
            onClick={() => openStructure("insert_rows")}
          >
            <Plus size={14} />
            Rows
          </Button>
          <Button size="sm" variant="outline" className="sheet-delete-rows"
            disabled={locked || dirty || !snapshot || !selection.rows.length || selection.rows.length > 1000}
            onClick={() => void deleteSelectedRows()} title="Delete selected job rows (Delete)">
            <Trash2 size={14} />Delete rows{selection.rows.length > 1 ? ` (${selection.rows.length})` : ""}
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label="Find and filter sheet"
            aria-pressed={showFilters}
            disabled={dirty || saving}
            onClick={() => setShowFilters(!showFilters)}
          >
            <Filter size={16} />
          </Button>
        </div>
        <Button variant="outline" size="sm" disabled={locked || dirty || loading || !snapshot || day === "undated" || day === "all"}
          title="Checks are permanent."
          onClick={() => void checkApplications()}><Check size={14} />Check applications</Button>
        {snapshot?.verification && snapshot.verification.day === day && <span className="sheet-verification-result" role="status">
          {snapshot.verification.checked} links checked · {day}{snapshot.verification.future_checked ? ` · ${snapshot.verification.future_checked} future-dated checked` : ""} · Chicago
        </span>}
        <span className="sheet-toolbar-spacer" />
        <span className="sheet-save-status" role="status">
          {saving ? (
            "Saving…"
          ) : error ? (
            "Save unavailable"
          ) : dirty ? (
            "Unsaved changes"
          ) : snapshot ? (
            <>
              <Check size={14} />
              Saved
            </>
          ) : (
            "Loading…"
          )}
        </span>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Import CSV"
          disabled={locked || dirty || !snapshot}
          onClick={() => setImportOpen(true)}
        >
          <Upload size={16} />
        </Button>
        <Button size="icon" variant="ghost" className="sheet-export" aria-label="Export CSV" disabled={dirty || saving} onClick={async () => {
          setExportError("");
          try { await downloadFile(`/api/sourcing/tabs/${tab.id}/export?work_date=${encodeURIComponent(scope)}`, `applications-${day || "all"}.csv`) }
          catch(e) { setExportError(e instanceof Error ? e.message : "Could not export CSV.") }
        }}><Download size={16}/></Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Refresh sheet"
          disabled={dirty || saving || loading}
          onClick={() => void load()}
        >
          <RefreshCw size={16} />
        </Button>
      </div>
      </div>}
      {snapshot?.verification?.day===day && Boolean(snapshot.verification.unmatched_count) && (
        <details className="sheet-verification-details">
          <summary>{snapshot.verification.unmatched_count} {snapshot.verification.unmatched_count===1?"link remains":"links remain"} unchecked — view reasons</summary>
          {snapshot.verification.account_email && <p>Mailbox checked: {snapshot.verification.account_email}</p>}
          <p>Results from your last check.</p>
          <ul>{snapshot.verification.unmatched?.map(item=><li key={item.row_id}><strong>Row {item.sheet_row} · {item.company || "Company missing"} · {item.work_date}</strong>: {item.reason}</li>)}</ul>
          {(snapshot.verification.unmatched_count || 0)>(snapshot.verification.unmatched?.length || 0)&&<p>Showing the first {snapshot.verification.unmatched?.length || 0} unchecked links.</p>}
        </details>
      )}
      {showFilters && snapshot && (
        <div className="native-sheet-filters">
          <label>
            <Search size={14} />
            <input
              aria-label="Find in sheet"
              placeholder="Find in this sheet"
              value={view.find}
              disabled={dirty || saving}
              onChange={(e) => setView({ ...view, find: e.target.value })}
            />
          </label>
          <select
            aria-label="Filter column"
            disabled={dirty || saving}
            value={view.filterColumn}
            onChange={(e) =>
              setView({ ...view, filterColumn: Number(e.target.value) })
            }
          >
            {snapshot.columns.map((c, i) => (
              <option value={i} key={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <input
            aria-label="Filter value"
            placeholder="Contains…"
            value={view.filter}
            disabled={dirty || saving}
            onChange={(e) => setView({ ...view, filter: e.target.value })}
          />
          <select
            aria-label="Sort column"
            disabled={dirty || saving}
            value={view.sortColumn}
            onChange={(e) =>
              setView({ ...view, sortColumn: Number(e.target.value) })
            }
          >
            {snapshot.columns.map((c, i) => (
              <option value={i} key={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <select
            aria-label="Sort direction"
            disabled={dirty || saving}
            value={view.direction}
            onChange={(e) =>
              setView({
                ...view,
                direction: e.target.value as SheetView["direction"],
              })
            }
          >
            <option value="none">Sheet order</option>
            <option value="asc">A → Z</option>
            <option value="desc">Z → A</option>
          </select>
          <Button
            size="sm"
            variant="ghost"
            disabled={dirty || saving}
            onClick={() => setView(defaultView)}
          >
            Clear
          </Button>
        </div>
      )}
      {snapshot?.migration_notice && (
        <details className="native-migration-notice">
          <summary>Imported sheet information</summary>
          <p>{snapshot.migration_notice}</p>
        </details>
      )}
      {error && (
        <div className="sheet-sync-error" role="alert">
          <p>
            {error} {dirty ? "Your draft is preserved." : ""}
          </p>
          <div className="sheet-actions">
            {dirty && (
              <Button size="sm" variant="outline" onClick={download}>
                Download draft
              </Button>
            )}
            {lastAction.current && (
              <Button
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() =>
                  void execute(
                    lastAction.current!,
                    actionContext.current.structural,
                    actionContext.current.expected,
                  )
                }
              >
                Retry save
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void reload()}
            >
              {dirty ? "Discard draft and reload" : "Reload sheet"}
            </Button>
          </div>
        </div>
      )}
      {!importOpen && <SourcingProgress progress={progress}/>}
      {!progress && leftOut && <div role="status" className="left-out">
        <div><strong>Left out of the new rows: {filteredSummary(leftOut)}.</strong>
          {!!leftOut.companies?.length && <ul className="refused-companies">{leftOut.companies.map(item =>
            <li key={item.reason + item.company}><strong>{item.company}</strong>: {refusedReason(item)}</li>)}</ul>}</div>
        <Button size="sm" variant="ghost" onClick={() => setLeftOut(null)}>Dismiss</Button>
      </div>}
      {exportError && <p role="alert" className="inline-error">{exportError}</p>}
      {rowDeleteNotice && <p role="status" className="form-hint">{rowDeleteNotice}</p>}
      {snapshot && counts && (
        <SourcingQueueBar counts={counts} status={status} focus={focus} linkFilter={linkFilter}
          onLinkFilter={value => { setPendingScreenshotsOnly(false); setLinkFilter(value); }} reverse={reverse} ageOrder={ageOrder}
          onStatus={value => { setPendingScreenshotsOnly(false); setStatus(value); setFocus(null); setReverse(false); setAgeOrder(undefined); }}
          onFocus={value => { setPendingScreenshotsOnly(false); setFocus(value); }}
          onReverse={value => { setAgeOrder(undefined); setReverse(ageOrder ? false : value); }} end={<>
            {(snapshot.screenshot_review || snapshot.screenshot_pilot || pendingScreenshotCount > 0 || pendingScreenshotsOnly) &&
              <Button size="sm" variant={pendingScreenshotsOnly ? "secondary" : "outline"} aria-pressed={pendingScreenshotsOnly}
                disabled={dirty || saving}
                onClick={() => { if (!pendingScreenshotsOnly) setDay(""); setPendingScreenshotsOnly(!pendingScreenshotsOnly); }}>
                <ImageIcon size={14} aria-hidden="true" />Screenshots to review ({pendingScreenshotCount})
              </Button>}
            {queueEnd}
          </>} below={queueBelow} />
      )}
      {snapshot && day && !pendingScreenshotsOnly && (
        <p className="sourcing-history-note" role="status">
          Showing jobs sourced on {day === "undated" ? "no date" : day}.{" "}
          <button type="button" onClick={() => { setDay(""); setStatus("todo"); setFocus(null); }}>Back to work queue</button>
        </p>
      )}
      {snapshot?.screenshot_shadow && <p className="sourcing-history-note">
        Pilot confirmations · {snapshot.screenshot_shadow.confirmed} total · {snapshot.screenshot_shadow.email} with email
        {" · "}{snapshot.screenshot_shadow.screenshot_only} screenshot only
      </p>}
      {pendingScreenshotsOnly && pendingScreenshotCount === 0 &&
        <p className="sourcing-history-note" role="status">No screenshots are waiting for review on this account.</p>}
      {snapshot && counts && !pendingScreenshotsOnly && !focus && counts[status] === 0 && (
        <p className="sourcing-history-note" role="status">
          {status === "todo" ? "Nothing to do. Paste or import new jobs below." : status === "completed" ? "No completed jobs yet." : status === "expired" ? "No expired jobs. Unfinished jobs expire 7 days after they are added." : "No jobs yet. Paste or import jobs below."}
        </p>
      )}
      {snapshot ? (
        <SheetGrid
          snapshot={snapshot}
          changes={changes}
          onChange={edit}
          disabled={locked}
          rowMode={!fullToolbar}
          showAdded={!fullToolbar}
          highlightRow={focusRow}
          view={scopedView}
          onSelection={next => {setSelection(next); setRowDeleteNotice("")}}
          onSelectionGestureChange={!fullToolbar ? selectionGesture : undefined}
          onAgeOrderChange={!fullToolbar ? setAgeOrder : undefined}
          onResize={resize}
          onEditingChange={setTyping}
          onEvidenceChanged={() => void load()}
          onPaste={() => {compactAfterPaste.current = true}}
          onAppendRows={rows => void appendJobs(rows)}
        />
      ) : (
        <div className="sourcing-empty">
          {loading ? "Loading your spreadsheet…" : "Sheet is unavailable."}
        </div>
      )}
      {snapshot && counts && !fullToolbar && <p className="sourcing-table-foot" aria-live="polite">
        <span>{selection.rows.length > 1 && <strong>{selection.rows.length.toLocaleString()} selected</strong>}{!pendingScreenshotsOnly && !day && !focus && !(status === "todo" && linkFilter) && !view.find.trim() && !view.filter ? `${counts[status].toLocaleString()} ${status === "todo" ? "pending" : status === "all" ? "" : status} ${counts[status] === 1 ? "job" : "jobs"}`.replace("  ", " ") : ""}</span>
        <span><ArrowDownUp size={13} aria-hidden="true" />{ageOrder ? `Sorted ${queueOrder(reverse, ageOrder).toLowerCase()}` : view.direction !== "none" ? "Sorted by column" : `Sorted ${queueOrder(reverse).toLowerCase()}`}</span>
      </p>}
      {snapshot && (
        <>
          <Dialog open={assignOpen} onOpenChange={setAssignOpen}>
            <DialogContent>
              <DialogTitle>Assign job date</DialogTitle>
              <DialogDescription>
                Move {assignContext.current?.ids.length || 0} selected jobs to
                one day. Other jobs stay where they are.
              </DialogDescription>
              <label>
                Job date
                <input
                  type="date"
                  aria-label="Assign jobs to date"
                  value={assignDay === "undated" ? "" : assignDay}
                  onChange={(e) => setAssignDay(e.target.value)}
                />
              </label>
              <div className="sheet-actions">
                <Button
                  disabled={!assignDay || saving}
                  onClick={() => void assignDate()}
                >
                  Assign date
                </Button>
                <Button
                  variant="outline"
                  disabled={saving}
                  onClick={() => setAssignDay("undated")}
                >
                  Keep undated
                </Button>
              </div>
            </DialogContent>
          </Dialog>
          <Dialog
            open={structureOpen !== null}
            onOpenChange={(open) => {
              if (!open) setStructureOpen(null);
            }}
          >
            {structureOpen && (
              <StructureDialog
                action={structureOpen}
                snapshot={structureContext.current?.snapshot || snapshot}
                selection={structureContext.current?.selection || selection}
                submit={structure}
              />
            )}
          </Dialog>
          <Dialog
            open={importOpen}
            onOpenChange={(open) => {
              if (saving) return;
              if (
                !open &&
                importDirty &&
                !window.confirm("Discard the CSV import you have not saved?")
              )
                return;
              setImportOpen(open);
              if (!open) setImportDirty(false);
            }}
          >
            {importOpen && (
              <SourcingImport
                snapshot={snapshot}
                runOperation={runJobOperation}
                progress={progress}
                day={day || chicagoDay(new Date(serverNow()))}
                onBusy={(busy) => {
                  if (busy) loadSequence.current++;
                  inFlight.current = busy;
                  setSaving(busy);
                }}
                onDirty={setImportDirty}
                onSaved={(result) => {
                  setSnapshot(keepOpened(result));
                  setChanges([]);
                  history.current = [];
                  future.current = [];
                  setImportDirty(false);
                  setImportOpen(false);
                  setView(defaultView);
                }}
              />
            )}
          </Dialog>

        </>
      )}
    </div>
  );
}
function StructureDialog({
  action,
  snapshot,
  selection,
  submit,
}: {
  action: StructureAction;
  snapshot: Snapshot;
  selection: Selection;
  submit: (command: Record<string, unknown>) => Promise<void>;
}) {
  const column = snapshot.columns[selection.columns[0] || 0],
    titles = {
      insert_rows: "Insert rows",
      delete_rows: "Delete selected rows",
      add_column: "Add column",
      rename_column: "Rename column",
      delete_column: "Delete column",
    };
  return (
    <DialogContent>
      <DialogTitle>{titles[action]}</DialogTitle>
      <DialogDescription>
        {action === "delete_rows"
          ? "The selected job rows and their values will be deleted."
          : action === "delete_column"
            ? "The selected custom column and its values will be deleted."
            : "Organize this profile sheet."}
      </DialogDescription>
      <form
        className="sourcing-password-form"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          void submit({
            action,
            ...(action === "insert_rows"
              ? {
                  count: Number(data.get("count")),
                  at_row_id: snapshot.row_ids[selection.rows[0]] || undefined,
                }
              : {}),
            ...(action === "delete_rows"
              ? {
                  ids: selection.rows
                    .map((r) => snapshot.row_ids[r])
                    .filter(Boolean),
                }
              : {}),
            ...(["rename_column", "delete_column"].includes(action)
              ? { column_id: column?.id }
              : {}),
            ...(["add_column", "rename_column"].includes(action)
              ? { title: data.get("title") }
              : {}),
          });
        }}
      >
        {action === "insert_rows" && (
          <label>
            Number of rows
            <input
              name="count"
              type="number"
              min={1}
              max={1000}
              defaultValue={20}
              required
            />
          </label>
        )}
        {["add_column", "rename_column"].includes(action) && (
          <label>
            Column name
            <input
              name="title"
              maxLength={100}
              defaultValue={action === "rename_column" ? column?.title : ""}
              required
              autoFocus
            />
          </label>
        )}
        {action === "delete_column" && (
          <p>
            {column?.title}
            {column?.kind
              ? " is a required job column and cannot be deleted."
              : ""}
          </p>
        )}
        <Button
          disabled={
            (action === "delete_column" && !!column?.kind) ||
            (action === "delete_rows" && !selection.rows.length)
          }
        >
          {action.startsWith("delete")
            ? "Delete"
            : action === "insert_rows"
              ? "Insert rows"
              : "Save column"}
        </Button>
      </form>
    </DialogContent>
  );
}
