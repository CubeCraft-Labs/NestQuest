import { useCallback, useEffect, useRef, useState } from "react";
import AdminDialog from "../AdminDialog";
import { ApiForbiddenError } from "../api/client";
import { ApiRequestError } from "../api/definitions";
import { uncompleteInstance } from "../api/instances";
import { WINDOW_ORDER } from "../definitions/format";
import { ChevronRightGlyph, PlusGlyph } from "../definitions/glyphs";
import {
  fetchSnapshot,
  type AdminSnapshot,
  type SnapshotChild,
  type SnapshotInstance,
} from "../api/snapshot";
import { useTransitions } from "../api/useTransitions";
import { PairDeviceDialog } from "../settings/BrainBuddyPilot";
import { useAppTimezone } from "../time/AppTimezone";
import { formatClockTime, formatDueTime, formatLongDate, formatShortDate } from "./format";
import { CalendarGlyph, PhoneGlyph } from "./glyphs";
import "./TodayTab.css";

const CYCLE_LENGTH_DAYS = 14;
const MINUTE_MS = 60_000;
export const SCROLL_BOTTOM_PADDING = "92px";
export const PERMISSION_NOTE = "Undo is admin-only. A panel tap can never reverse a completion.";

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; snapshot: AdminSnapshot };

function isOverdueOpen(instance: SnapshotInstance) {
  return instance.overdue && instance.state === "open";
}

function checklistOrder(a: SnapshotInstance, b: SnapshotInstance) {
  return WINDOW_ORDER.indexOf(a.window) - WINDOW_ORDER.indexOf(b.window)
    || (a.due_time ?? "99:99").localeCompare(b.due_time ?? "99:99")
    || a.id - b.id;
}

function StatRow({ snapshot }: { snapshot: AdminSnapshot }) {
  const stats = [
    { key: "done", label: "Done", value: snapshot.children.reduce((sum, child) => sum + child.completed_today, 0) },
    { key: "remaining", label: "Remaining", value: snapshot.children.reduce((sum, child) => sum + child.remaining_today, 0) },
    { key: "overdue", label: "Overdue", value: snapshot.children.reduce((sum, child) =>
      sum + child.instances.filter(isOverdueOpen).length, 0) },
  ];
  return (
    <div className="today-stats">
      {stats.map(({ key, value, label }) => (
        <div key={key} className="today-stat" data-testid={`stat-${key}`}>
          <span>{value}</span><small>{label}</small>
        </div>
      ))}
    </div>
  );
}

function childStatus(child: SnapshotChild) {
  if (!child.present) return child.next_present
    ? `Away · returns ${formatShortDate(child.next_present)}` : "Away";
  const checked = `${child.completed_today} of ${child.due_today}`;
  if (child.due_today > 0 && child.completed_today === child.due_today) return `${checked} · all done`;
  const overdue = child.instances.filter(isOverdueOpen).length;
  return `${checked} · ${overdue} overdue`;
}

function ChildProgress({ child }: { child: SnapshotChild }) {
  const pct = Math.max(0, Math.min(100, child.completion_pct));
  return (
    <div className="today-progress" role="progressbar" aria-label={`${child.child_name} progress`}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <div style={{ width: `${pct}%` }} />
    </div>
  );
}

function TaskList({ title, tasks, busy, onUndo }: {
  title: string;
  tasks: SnapshotInstance[];
  busy: boolean;
  onUndo: (task: SnapshotInstance) => void;
}) {
  const timezone = useAppTimezone();
  return (
    <section className="today-card">
      <h3>{title}</h3>
      {tasks.length ? (
        <ul className="today-list" aria-label={title}>
          {tasks.map((task) => (
            <li className="today-task" key={task.id} data-testid={`task-${task.id}`}>
              <div>
                <strong>{task.title}</strong>
                <small>
                  <span className="today-window">{task.window}</span>
                  {task.state === "completed" && task.completed_at
                    ? ` · Completed ${formatClockTime(task.completed_at, timezone)}`
                    : task.due_time ? ` · ${formatDueTime(task.due_time)}` : ""}
                </small>
              </div>
              {task.state === "completed" ? (
                <button type="button" className="admin-text" disabled={busy} onClick={() => onUndo(task)}>Undo</button>
              ) : isOverdueOpen(task) ? <span className="today-earlier">Due earlier</span> : null}
            </li>
          ))}
        </ul>
      ) : <p className="today-empty">No tasks left to do today.</p>}
    </section>
  );
}

interface TodayProps {
  initialChildId?: number;
  settingsRevision?: number;
  onSelectChild?: (id: number) => void;
  onAddTask?: (id: number) => void;
  onChangePresence?: (id: number) => void;
}

export default function TodayTab({
  initialChildId,
  settingsRevision = 0,
  onSelectChild,
  onAddTask,
  onChangePresence,
}: TodayProps = {}) {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState(initialChildId);
  const [pairingId, setPairingId] = useState<number | null>(null);
  const [undoTarget, setUndoTarget] = useState<SnapshotInstance | null>(null);
  const [undoing, setUndoing] = useState(false);
  const undoingRef = useRef(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setAttempt((current) => current + 1);
  }, []);

  useTransitions(refresh);

  // Time passing emits no event. Let the API resolve the household date,
  // current routine and overdue tasks at each minute boundary.
  useEffect(() => {
    if (state.kind !== "ready") return;
    function refreshIfVisible() {
      if (!document.hidden) refresh();
    }
    const timer = window.setTimeout(refreshIfVisible, MINUTE_MS - Date.now() % MINUTE_MS);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [attempt, state.kind, refresh]);

  useEffect(() => {
    let cancelled = false;
    setState((current) => current.kind === "ready" ? current : { kind: "loading" });
    fetchSnapshot()
      .then((snapshot) => {
        if (!cancelled) setState({ kind: "ready", snapshot });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof ApiForbiddenError ? error.message
          : "Today’s snapshot could not be loaded. Check your connection and try again.";
        setState((current) => current.kind === "ready" && !(error instanceof ApiForbiddenError)
          ? current : { kind: "error", message });
      });
    return () => { cancelled = true; };
  }, [attempt, settingsRevision]);

  async function undo() {
    if (!undoTarget || undoingRef.current) return;
    undoingRef.current = true;
    setUndoing(true);
    setUndoError(null);
    try {
      await uncompleteInstance(undoTarget.id);
      refresh();
    } catch (error: unknown) {
      setUndoError(error instanceof ApiForbiddenError ? error.message
        : error instanceof ApiRequestError && error.detail
          ? `The completion could not be undone: ${error.detail}`
          : "The completion could not be undone. Check your connection and try again.");
    } finally {
      setUndoTarget(null);
      setUndoing(false);
      undoingRef.current = false;
    }
  }

  const snapshot = state.kind === "ready" ? state.snapshot : undefined;
  const children = snapshot?.children ?? [];
  const child = children.find((item) => item.child_id === selectedId) ?? children[0];
  const current = child?.instances.filter((task) => task.window === snapshot?.current_window) ?? [];
  const routineDone = current.some((task) => task.state === "completed") &&
    !current.some((task) => task.state === "open");
  const next = child?.instances.find((task) => task.id === child.next_instance_id && task.state === "open");
  const open = child?.instances.filter((task) => task.state === "open").sort(checklistOrder) ?? [];
  const completed = (child?.instances.filter((task) => task.state === "completed") ?? [])
    .sort((a, b) => (b.completed_at ?? "").localeCompare(a.completed_at ?? ""));
  const missed = child?.instances.filter((task) => task.state === "missed") ?? [];
  const shortcuts = child ? [
    { title: "Pair an iPhone or iPad", detail: "Create a one-time code", Icon: PhoneGlyph, open: () => setPairingId(child.child_id) },
    { title: "Add a task", detail: "Include it in a routine", Icon: PlusGlyph, open: onAddTask && (() => onAddTask(child.child_id)) },
    { title: "Change home or away dates", detail: "Add a calendar exception", Icon: CalendarGlyph, open: onChangePresence && (() => onChangePresence(child.child_id)) },
  ] : [];

  return (
    <div className="today-screen">
      <header className="today-header">
        <h2 className="admin-page-title">Today</h2>
        {snapshot ? <p>{formatLongDate(snapshot.today_iso)}</p> : null}
      </header>
      <div className="today-scroll" data-testid="today-scroll" style={{ paddingBottom: SCROLL_BOTTOM_PADDING }}>
        {undoError ? <div className="today-action-error" role="alert" data-testid="today-undo-error">
          <span>{undoError}</span>
          <button type="button" className="admin-text" onClick={() => setUndoError(null)}>Dismiss</button>
        </div> : null}
        {state.kind === "loading" ? <p role="status" data-testid="today-loading">Loading today…</p> : null}
        {state.kind === "error" ? <div role="alert" data-testid="today-error">
          <p>{state.message}</p>
          <button type="button" className="admin-secondary" onClick={refresh}>Try again</button>
        </div> : null}
        {snapshot && !child ? <p>No active child profiles.</p> : null}
        {snapshot && child ? (
          <>
            <div className="today-profiles" role="group" aria-label="Child profile">
              {children.map((item, index) => (
                <button key={item.child_id} type="button" className="today-profile"
                  aria-pressed={item.child_id === child.child_id}
                  onClick={() => {
                    setSelectedId(item.child_id);
                    onSelectChild?.(item.child_id);
                  }}>
                  <span className={`today-avatar ${index % 2 ? "today-avatar-alt" : ""}`} aria-hidden="true">
                    {item.child_name.charAt(0).toUpperCase()}
                  </span>{item.child_name}
                </button>
              ))}
            </div>
            <div className="today-dashboard">
              <section className="today-card today-summary">
                <div className="today-summary-head">
                  <h3>{child.child_name}’s checklist</h3>
                  <span>{child.completed_today} of {child.due_today} done</span>
                </div>
                {next ? <p>Next up · {next.title}</p>
                  : !child.present || child.completed_today === child.due_today && child.due_today > 0
                    ? <p>{childStatus(child)}</p>
                    : routineDone ? <p><span className="today-window">{snapshot.current_window}</span> routine done</p> : null}
                <ChildProgress child={child} />
              </section>
              <section className="today-card today-shortcuts" aria-label={`Actions for ${child.child_name}`}>
                <h3>For {child.child_name}</h3>
                {shortcuts.map(({ title, detail, Icon, open: invoke }) => invoke ? (
                  <button type="button" key={title} className="today-shortcut" onClick={invoke}>
                    <span className="today-shortcut-icon"><Icon size={19} /></span>
                    <span><strong>{title}</strong><small>{detail}</small></span>
                    <ChevronRightGlyph size={17} />
                  </button>
                ) : null)}
              </section>
              <div className="today-checklist">
                <TaskList title="To do" tasks={open} busy={undoing} onUndo={setUndoTarget} />
                {completed.length ? <TaskList title="Done" tasks={completed} busy={undoing} onUndo={setUndoTarget} /> : null}
                {missed.length ? <TaskList title="Missed" tasks={missed} busy={undoing} onUndo={setUndoTarget} /> : null}
              </div>
            </div>
            <details className="today-card today-household">
              <summary>Household overview</summary>
              <p>Cycle day {snapshot.cycle_day} of {CYCLE_LENGTH_DAYS}</p>
              <StatRow snapshot={snapshot} />
              <ul className="today-list">
                {children.map((item) => (
                  <li key={item.child_id} className="today-task" data-testid={`child-${item.child_id}`}>
                    <span>{item.child_name}</span><small>{childStatus(item)}</small>
                  </li>
                ))}
              </ul>
              <p className="today-note" data-testid="permission-note">{PERMISSION_NOTE}</p>
            </details>
          </>
        ) : null}
      </div>
      {pairingId !== null && children.length ? (
        <PairDeviceDialog children={children.map((item) => ({ id: item.child_id, display_name: item.child_name }))}
          initialChildId={pairingId} onClose={() => setPairingId(null)} />
      ) : null}
      {undoTarget ? (
        <AdminDialog title="Undo checkoff?" busy={undoing} onClose={() => setUndoTarget(null)}>
          <p>“{undoTarget.title}” will be updated on the checklist. The reversal will appear in Activity.</p>
          <button type="button" className="admin-primary" disabled={undoing} onClick={() => void undo()}>
            {undoing ? "Undoing…" : "Undo checkoff"}
          </button>
        </AdminDialog>
      ) : null}
    </div>
  );
}
