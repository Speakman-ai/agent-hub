import { useEffect, useRef, useState } from 'react';
import { Archive, ArrowLeft, ChevronDown, RotateCcw } from 'lucide-react';
import { needsInputLabel, sessionStateMeta } from '@shared/utils/sessionState';
import { pollingStateLabel } from '@shared/utils/sessionPoller';
import {
  SESSION_FORWARD_BUILD_MODES,
  SESSION_FORWARD_MODE_OPTIONS,
  type SessionForwardMode,
} from '@shared/utils/extractForwardBlocks';
import { api } from '../utils/api';
import { deriveSessionState, sessionNeedsInputKind } from '../utils/deriveSessionState';
import { daysUntilPurge } from '../utils/time';
import { orchestrateLaunch } from '../utils/orchestrateLaunchSettings';
import { epicPaneColumns, type EpicPaneCard } from '../utils/epicBoardColumns';
import {
  applySpawnedSessionEvent,
  reconcileSpawnedSnapshot,
  type SpawnedListState,
} from '@shared/utils/spawnedSessionEvents';
import { backgroundActivityLabel } from '@shared/utils/backgroundActivity';
import SessionStateIcon from './SessionStateIcon';

export const SPAWNED_SESSION_WS_EVENT = 'agenthub:spawned-session-ws';

/** Three compact rows, plus the gaps between them. Shared by the session list and each ticket column. */
const PANE_LIST_CLASS = 'flex max-h-[calc(3*1.75rem+2*0.25rem)] flex-col gap-1 overflow-y-auto';

export interface SpawnedSessionRow {
  id: string;
  name: string;
  agent_id: string;
  state?: string | null;
  updated_at?: string;
  finalize_status?: string | null;
  finalize_phase?: string | null;
  needs_input?: string | null;
  needs_input_at?: number | null;
  has_active_poller?: boolean;
  poller_next_run_at?: string | null;
  last_turn_error?: string | null;
  spawned_from_session_id?: string | null;
}

export interface ArchivedSpawnedSession {
  id: string;
  name: string;
  agent_id: string;
  deleted_at: string;
}

export interface SpawnedSessionParent {
  id: string;
  name: string;
  agent_id: string;
  /** Set when this Orchestrate chat is itself a worker: the chat that started it. */
  up?: { id: string; name: string; agent_id: string } | null;
}

function subscribeSpawnedSessionEvents(cb: (data: any) => void): () => void {
  const handler = (ev: Event) => cb((ev as CustomEvent).detail);
  window.addEventListener(SPAWNED_SESSION_WS_EVENT, handler);
  return () => window.removeEventListener(SPAWNED_SESSION_WS_EVENT, handler);
}

const EMPTY_LIST: SpawnedListState<SpawnedSessionRow> = { sessions: [], archived: [] };

/** States where a worker is still doing something on its own. */
const LIVE_SESSION_STATES = new Set([
  'working',
  'waiting_on_background',
  'polling',
  'running_tests',
  'running_qa',
  'reviewing',
  'pending_checks',
  'waiting_to_land',
  'pending_push',
]);

export type SpawnedAttention = 'needs' | 'live' | 'idle';

export function spawnedSessionAttention(state: string | null | undefined): SpawnedAttention {
  if (state === 'needs_input') return 'needs';
  if (state && LIVE_SESSION_STATES.has(state)) return 'live';
  return 'idle';
}

/**
 * Headline for the orchestration board. On a worker, it counts the *other*
 * sessions, so opening one chat does not hide the fact that siblings are
 * still running.
 */
export function orchestrateStageSummary(input: {
  sessions: Array<{ id: string; attention: SpawnedAttention }>;
  activeSessionId: string | null;
  parentSessionId: string;
}): string {
  const viewingWorker =
    input.activeSessionId != null && input.activeSessionId !== input.parentSessionId;
  const count = (attention: SpawnedAttention, excludeActive: boolean) =>
    input.sessions.filter(
      (session) =>
        session.attention === attention && (!excludeActive || session.id !== input.activeSessionId),
    ).length;
  const join = (live: number, needs: number, other: boolean) => {
    const parts: string[] = [];
    if (live > 0) {
      parts.push(
        other
          ? `${live} other ${live === 1 ? 'session' : 'sessions'} still running`
          : `${live} running`,
      );
    }
    if (needs > 0) parts.push(`${needs} ${needs === 1 ? 'needs' : 'need'} you`);
    return parts.join(' · ');
  };
  if (viewingWorker) {
    const others = join(count('live', true), count('needs', true), true);
    if (others) return others;
    const self = input.sessions.find((session) => session.id === input.activeSessionId);
    if (self?.attention === 'live') return 'This session is running';
    if (self?.attention === 'needs') return 'This session needs you';
    return input.sessions.length > 0 ? 'No other sessions running' : 'No sessions running';
  }
  const headline = join(count('live', false), count('needs', false), false);
  if (headline) return headline;
  if (input.sessions.length === 0) return 'No sessions running';
  const n = input.sessions.length;
  return `${n} ${n === 1 ? 'session' : 'sessions'} · none running`;
}

const ATTENTION_RANK: Record<SpawnedAttention, number> = { needs: 0, live: 1, idle: 2 };

function cardChrome(attention: SpawnedAttention, selected: boolean): string {
  const ring = selected ? 'ring-2 ring-sky-400' : '';
  if (attention === 'needs') return `border-rose-500/80 bg-rose-950/50 ${ring}`;
  if (attention === 'live') {
    return `border-indigo-400/80 bg-indigo-950/40 shadow-[0_0_24px_rgba(99,102,241,0.28)] ${ring}`;
  }
  return `border-gray-800 bg-gray-900/70 ${ring}`;
}

interface ScopedSpawnedList extends SpawnedListState<SpawnedSessionRow> {
  parentId: string;
  parent: SpawnedSessionParent | null;
}

function emptyScope(parentId: string): ScopedSpawnedList {
  return { parentId, parent: null, sessions: [], archived: [] };
}

function asSpawnedRow(session: any, parentId: string): SpawnedSessionRow | null {
  // A worker of this chat, or a project session that reports to this channel.
  const mine =
    session?.spawned_from_session_id === parentId || session?.relay_parent_session_id === parentId;
  if (!session?.id || !mine) return null;
  return {
    id: session.id,
    name: session.name || 'New session',
    agent_id: session.agent_id,
    state: session.state ?? null,
    updated_at: session.updated_at,
    finalize_status: session.finalize_status ?? null,
    finalize_phase: session.finalize_phase ?? null,
    needs_input: session.needs_input ?? null,
    needs_input_at: session.needs_input_at ?? null,
    last_turn_error: session.last_turn_error ?? null,
    spawned_from_session_id: session.spawned_from_session_id,
  };
}

/**
 * Live board of sessions an Orchestrate chat has started. Sits across the
 * top of the transcript so a running worker stays in view. Clicking a card
 * opens that chat.
 */
export default function SpawnedSessionsRail({
  parentSessionId,
  activeSessionId,
  agents,
  activeTaskSessionIds,
  finalizeStatusBySession,
  needsInputBySession,
  onOpenSession,
  onDeleteSession,
  onRestoreSession,
  projectId = null,
  epicId = null,
  epicMode = false,
  channelMode = false,
  hideWhenEmpty = false,
}: {
  parentSessionId: string;
  activeSessionId: string | null;
  agents?: Array<{ id: string; name?: string | null }>;
  /** Same live maps the left session list uses, so the icon stays in step. */
  activeTaskSessionIds?: Record<string, unknown>;
  finalizeStatusBySession?: Record<string, string>;
  needsInputBySession?: Record<string, { kind: string | null; at: number }>;
  onOpenSession: (session: SpawnedSessionRow) => void;
  /** When the open chat belongs to an epic, the pane shows that epic's tickets. */
  projectId?: string | null;
  epicId?: string | null;
  /**
   * The parent chat is in Epic mode. Its workers follow the epic's own
   * dispatch settings, so Default build and Auto start are not shown.
   */
  epicMode?: boolean;
  /**
   * The parent is a Server Agent channel. On the channel itself the rail is a
   * row of compact chips, one per session still working or waiting on the
   * person, each worded by what it is doing; finished work is not listed.
   */
  channelMode?: boolean;
  /** Show nothing until the chat has a session to list (an epic still being planned). */
  hideWhenEmpty?: boolean;
  /** Archive the worker. Return false to keep the row when the request fails. */
  onDeleteSession?: (session: SpawnedSessionRow) => Promise<boolean | void> | boolean | void;
  /** Put an archived worker back on the rail. Return false when the request fails. */
  onRestoreSession?: (session: ArchivedSpawnedSession) => Promise<boolean | void> | boolean | void;
}) {
  // Everything loaded is tagged with the parent it belongs to. A different
  // parent renders empty until its own GET lands, and late writes for the old
  // parent (GET, archive, restore) are dropped.
  const [scoped, setScoped] = useState<ScopedSpawnedList>(() => emptyScope(parentSessionId));
  const current = scoped.parentId === parentSessionId ? scoped : emptyScope(parentSessionId);
  const { parent, sessions, archived } = current;
  const hidden = hideWhenEmpty && sessions.length === 0 && archived.length === 0;
  const parentIdRef = useRef(parentSessionId);
  parentIdRef.current = parentSessionId;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const updateScope = (parentId: string, update: (prev: ScopedSpawnedList) => ScopedSpawnedList) =>
    setScoped((prev) => (prev.parentId === parentId ? update(prev) : prev));
  // Events seen while the GET is in flight, replayed on its snapshot.
  const bufferedEventsRef = useRef<unknown[] | null>(null);
  // What each session is doing right now, from its turn's stream events.
  const [activityBySession, setActivityBySession] = useState<Record<string, string>>({});
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [open, setOpen] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  // Default build and Auto start live on the server; null until loaded.
  const launch = orchestrateLaunch.useSettings(parentSessionId);
  const managesEpic = orchestrateLaunch.useManagesEpic(parentSessionId);
  const [launchSaving, setLaunchSaving] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [scopedBoard, setScopedBoard] = useState<{
    projectId: string;
    data: {
      cards?: EpicPaneCard[];
      columns?: Array<{ id: string; name: string }>;
      phases?: Array<{
        id: string;
        epic_id?: string | null;
        name?: string | null;
        position?: number | null;
      }>;
    };
  } | null>(null);
  const board = scopedBoard?.projectId === projectId ? scopedBoard.data : null;
  const showBoard = Boolean(projectId && epicId);
  // Keep downloads serialized per project even across collapse/reopen and
  // navigation. Each effect waits out its predecessor before loading fresh data.
  const boardFetchesRef = useRef(new Map<string, Promise<void>>());

  useEffect(() => {
    if (!projectId || !epicId || !open || hidden) return;
    let cancelled = false;
    let inFlight = false;
    let rerun = false;
    const fetches = boardFetchesRef.current;
    const load = async () => {
      if (inFlight) {
        rerun = true;
        return;
      }
      inFlight = true;
      do {
        rerun = false;
        await fetches.get(projectId);
        if (cancelled) break;
        const request = (async () => {
          try {
            const data = await api.getBoard(projectId, { limit: 'all' });
            // An event during this download invalidates its snapshot. Keep the
            // last board until the trailing request supplies the current one.
            if (!cancelled && !rerun) setScopedBoard({ projectId, data });
          } catch {
            // A failed refresh keeps the last board and still permits a retry.
          }
        })();
        fetches.set(projectId, request);
        await request;
        if (fetches.get(projectId) === request) fetches.delete(projectId);
      } while (rerun && !cancelled);
      inFlight = false;
    };
    void load();
    const onUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string }>).detail;
      if (detail?.projectId && detail.projectId !== projectId) return;
      void load();
    };
    window.addEventListener('kanban_update', onUpdate);
    return () => {
      cancelled = true;
      window.removeEventListener('kanban_update', onUpdate);
    };
  }, [projectId, epicId, open, hidden]);
  const loadLaunch = () => {
    if (!parentSessionId || channelMode) return;
    setLaunchError(null);
    orchestrateLaunch.load(parentSessionId).catch(() => {
      setLaunchError("Couldn't load this chat's launch settings.");
    });
  };
  // Load here as well as in the chat view: opening a worker directly never
  // opens its parent.
  useEffect(loadLaunch, [parentSessionId, channelMode]);
  const saveLaunch = (patch: { mode?: SessionForwardMode; autoStart?: boolean }) => {
    if (!parentSessionId) return;
    setLaunchSaving(true);
    setLaunchError(null);
    orchestrateLaunch
      .save(parentSessionId, patch)
      .catch(() => setLaunchError("Couldn't save. Try again."))
      .finally(() => setLaunchSaving(false));
  };
  const launchDisabled = !launch || launchSaving;

  useEffect(() => {
    let cancelled = false;
    bufferedEventsRef.current = [];
    const land = (
      parentRow: SpawnedSessionParent | null,
      snapshot: SpawnedListState<SpawnedSessionRow>,
    ) => {
      const events = bufferedEventsRef.current ?? [];
      bufferedEventsRef.current = null;
      setScoped({
        parentId: parentSessionId,
        parent: parentRow,
        ...reconcileSpawnedSnapshot<SpawnedSessionRow>(
          snapshot,
          events,
          parentSessionId,
          asSpawnedRow,
        ),
      });
    };
    api
      .getSpawnedSessions(parentSessionId)
      .then((body) => {
        if (cancelled) return;
        land(body?.parent ?? null, {
          sessions: body?.sessions ?? [],
          archived: body?.archived ?? [],
        });
      })
      .catch(() => {
        if (cancelled) return;
        land(null, EMPTY_LIST);
      });
    return () => {
      cancelled = true;
      bufferedEventsRef.current = null;
    };
  }, [parentSessionId]);

  useEffect(() => {
    return subscribeSpawnedSessionEvents((data) => {
      if (data?.type === 'session-event') {
        const label = backgroundActivityLabel(data.event);
        const sid = data.sessionId;
        if (label && typeof sid === 'string') {
          setActivityBySession((prev) => (prev[sid] === label ? prev : { ...prev, [sid]: label }));
        }
        return;
      }
      bufferedEventsRef.current?.push(data);
      updateScope(parentSessionId, (prev) => ({
        ...prev,
        ...applySpawnedSessionEvent(prev, data, parentSessionId, asSpawnedRow),
      }));
    });
  }, [parentSessionId]);

  const deleteSession = async (session: SpawnedSessionRow) => {
    if (!onDeleteSession || deletingId) return;
    const parentId = parentSessionId;
    const parentRow = parent;
    setDeletingId(session.id);
    try {
      const removed = await onDeleteSession(session);
      if (removed === false) return;
      updateScope(parentId, (prev) => ({
        ...prev,
        ...applySpawnedSessionEvent(
          prev,
          { type: 'session_deleted', sessionId: session.id },
          parentId,
          asSpawnedRow,
        ),
      }));
      // Only step back to the parent when the user is still on this worker
      // under this parent; they may have moved on while the archive ran.
      if (
        parentRow &&
        parentIdRef.current === parentId &&
        activeSessionIdRef.current === session.id
      ) {
        onOpenSession({ id: parentRow.id, name: parentRow.name, agent_id: parentRow.agent_id });
      }
    } finally {
      setDeletingId(null);
    }
  };

  const restoreSession = async (session: ArchivedSpawnedSession) => {
    if (!onRestoreSession || restoringId) return;
    const parentId = parentSessionId;
    setRestoringId(session.id);
    try {
      const restored = await onRestoreSession(session);
      if (restored === false) return;
      updateScope(parentId, (prev) => ({
        ...prev,
        archived: prev.archived.filter((row) => row.id !== session.id),
        sessions: prev.sessions.some((row) => row.id === session.id)
          ? prev.sessions
          : [
              {
                id: session.id,
                name: session.name,
                agent_id: session.agent_id,
                state: 'waiting_for_user_input',
              },
              ...prev.sessions,
            ],
      }));
    } finally {
      setRestoringId(null);
    }
  };

  const openSession = (session: SpawnedSessionRow) => {
    onOpenSession(session);
  };

  const viewingWorker = activeSessionId != null && activeSessionId !== parentSessionId;
  // On a worker, step back to this list's chat. On the list's own chat, step up
  // to the chat that started it when it is a nested Orchestrate chat.
  const backTarget = viewingWorker ? parent : (parent?.up ?? null);
  const agentName = (agentId: string) => {
    if (!parent || agentId === parent.agent_id) return null;
    return agents?.find((agent) => agent.id === agentId)?.name || agentId;
  };

  const signals = {
    activeTaskSessionIds,
    finalizeStatusBySession,
    needsInputBySession,
  };
  const statusOf = (session: SpawnedSessionRow) => {
    const sessionState = deriveSessionState(session, signals);
    const statusLabel =
      sessionState === 'needs_input'
        ? needsInputLabel(sessionNeedsInputKind(session, signals))
        : sessionState === 'polling'
          ? pollingStateLabel(session.poller_next_run_at)
          : sessionStateMeta(sessionState).label;
    return { sessionState, statusLabel };
  };
  const rows = sessions
    .map((session) => {
      const { sessionState, statusLabel } = statusOf(session);
      return {
        session,
        sessionState,
        attention: spawnedSessionAttention(sessionState),
        statusLabel,
        otherAgent: agentName(session.agent_id),
      };
    })
    .sort((a, b) => ATTENTION_RANK[a.attention] - ATTENTION_RANK[b.attention]);
  const loud = rows.filter((row) => row.attention !== 'idle');
  const quiet = rows.filter((row) => row.attention === 'idle');
  const summary = orchestrateStageSummary({
    sessions: rows.map((row) => ({ id: row.session.id, attention: row.attention })),
    activeSessionId,
    parentSessionId,
  });
  const anyLive = rows.some((row) => row.attention === 'live');
  const tickets = showBoard
    ? epicPaneColumns({
        cards: board?.cards || [],
        columns: board?.columns || [],
        phases: board?.phases || [],
        epicId: epicId || '',
      })
    : null;
  const phaseName = (phaseId: string | null | undefined) =>
    board?.phases?.find((phase) => phase.id === phaseId)?.name || null;
  const columnName = (columnId: string) =>
    board?.columns?.find((column) => column.id === columnId)?.name || '';
  const ticketSummary = tickets
    ? `${tickets.todo.length} to do · ${tickets.progress.length} in progress · ${tickets.done.length} done`
    : null;

  if (hidden) return null;

  const renderCard = (row: (typeof rows)[number]) => {
    const { session, sessionState, attention, statusLabel, otherAgent } = row;
    const selected = session.id === activeSessionId;
    return (
      <li
        key={session.id}
        data-attention={attention}
        className={`flex h-7 w-full shrink-0 items-center rounded-md border ${cardChrome(attention, selected)}`}
      >
        <button
          type="button"
          data-testid={`spawned-session-${session.id}`}
          aria-current={selected ? 'true' : undefined}
          onClick={() => openSession({ ...session, spawned_from_session_id: parentSessionId })}
          className="flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left"
        >
          <span className="relative flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            {attention === 'live' ? (
              <span className="absolute left-1/2 top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full bg-indigo-400 opacity-70" />
            ) : null}
            <SessionStateIcon
              state={sessionState}
              size={12}
              label={statusLabel}
              testId={`spawned-session-state-${session.id}`}
            />
          </span>
          <span className="min-w-0 flex-1 truncate text-xs text-gray-100">
            {session.name || 'New session'}
          </span>
          <span className="flex max-w-[45%] shrink-0 items-center gap-1 truncate text-[11px] text-gray-400">
            <span className="truncate" data-testid={`spawned-session-status-${session.id}`}>
              {statusLabel}
            </span>
            {otherAgent ? <span className="truncate">· {otherAgent}</span> : null}
          </span>
        </button>
        {onDeleteSession ? (
          <button
            type="button"
            data-testid={`spawned-session-delete-${session.id}`}
            title="Delete session"
            aria-label={`Delete ${session.name || 'session'}`}
            disabled={deletingId === session.id}
            onClick={() => void deleteSession(session)}
            className="mr-0.5 shrink-0 rounded p-1 text-xs text-gray-500 hover:bg-black/30 hover:text-red-400 disabled:opacity-50"
          >
            {deletingId === session.id ? '⟳' : '✕'}
          </button>
        ) : null}
      </li>
    );
  };

  if (channelMode && !viewingWorker) {
    const active = rows.filter((row) => row.attention !== 'idle');
    if (active.length === 0) return null;
    return (
      <section
        id="spawned-sessions-rail"
        data-testid="spawned-sessions-rail"
        aria-label="Background work"
        className="flex w-full shrink-0 flex-wrap gap-2 border-b border-gray-800 bg-gray-950 px-3 py-2"
      >
        {active.map(({ session, attention, statusLabel }) => {
          const label =
            attention === 'live' ? activityBySession[session.id] || statusLabel : statusLabel;
          const name = session.name || 'Background task';
          return (
            <button
              key={session.id}
              type="button"
              data-testid={`spawned-session-${session.id}`}
              data-attention={attention}
              title={name}
              aria-label={`${name}: ${label}`}
              onClick={() => openSession({ ...session, spawned_from_session_id: parentSessionId })}
              className={`flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-xs ${
                attention === 'needs'
                  ? 'border-rose-500/70 bg-rose-950/40 text-rose-100'
                  : 'border-gray-700 bg-gray-900 text-gray-100 hover:border-gray-500'
              }`}
            >
              <span
                className={`inline-flex h-2 w-2 shrink-0 rounded-full ${
                  attention === 'needs' ? 'bg-rose-400' : 'animate-pulse bg-orange-400'
                }`}
              />
              <span
                role="status"
                aria-live="polite"
                className="shrink-0 font-medium"
                data-testid={`spawned-session-status-${session.id}`}
              >
                {label}
              </span>
              <span className="min-w-0 truncate text-gray-400">{name}</span>
            </button>
          );
        })}
      </section>
    );
  }
  if (channelMode && sessions.length === 0) return null;

  return (
    <section
      id="spawned-sessions-rail"
      data-testid="spawned-sessions-rail"
      aria-label="Spawned sessions"
      className="w-full shrink-0 border-b border-gray-800 bg-gray-950"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-3 py-2">
        <div className="flex min-w-0 items-start gap-1">
          <button
            type="button"
            data-testid="spawned-sessions-toggle"
            aria-expanded={open}
            aria-label={
              channelMode
                ? open
                  ? 'Collapse background sessions'
                  : 'Expand background sessions'
                : open
                  ? 'Collapse orchestration'
                  : 'Expand orchestration'
            }
            onClick={() => setOpen((value) => !value)}
            className="mt-0.5 shrink-0 rounded p-0.5 text-gray-400 hover:bg-gray-800 hover:text-gray-200"
          >
            <ChevronDown
              size={14}
              aria-hidden
              className={`transition-transform ${open ? '' : '-rotate-90'}`}
            />
          </button>
          <div className="min-w-0">
            <p
              role="status"
              aria-live="polite"
              data-testid="spawned-sessions-live-summary"
              className={`flex items-center gap-2 text-sm font-medium ${
                anyLive ? 'text-indigo-200' : 'text-gray-200'
              }`}
            >
              {anyLive ? (
                <span className="inline-flex h-2 w-2 shrink-0 animate-pulse rounded-full bg-indigo-400" />
              ) : null}
              {ticketSummary || summary}
            </p>
            {backTarget ? (
              <button
                type="button"
                data-testid="spawned-sessions-back"
                onClick={() =>
                  openSession({
                    id: backTarget.id,
                    name: backTarget.name,
                    agent_id: backTarget.agent_id,
                  })
                }
                className="mt-1 flex items-center gap-1.5 text-left text-xs text-sky-300 hover:text-sky-200"
              >
                <ArrowLeft size={12} className="shrink-0" aria-hidden />
                <span className="truncate">{backTarget.name || 'Back to chat'}</span>
              </button>
            ) : null}
          </div>
        </div>
        {open && !epicMode && !channelMode ? (
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-gray-500">
              Default build
              <select
                data-testid="orchestrate-default-build"
                aria-label="Default build mode"
                value={launch?.mode ?? 'manual'}
                disabled={launchDisabled}
                onChange={(event) =>
                  saveLaunch({
                    mode: event.target.value as (typeof SESSION_FORWARD_BUILD_MODES)[number],
                  })
                }
                className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-xs normal-case tracking-normal text-gray-100"
              >
                {SESSION_FORWARD_MODE_OPTIONS.filter((option) =>
                  SESSION_FORWARD_BUILD_MODES.includes(option.value),
                ).map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-xs normal-case tracking-normal text-gray-300">
              <input
                type="checkbox"
                data-testid="orchestrate-auto-start"
                checked={launch?.autoStart ?? false}
                disabled={launchDisabled}
                onChange={(event) => saveLaunch({ autoStart: event.target.checked })}
              />
              Auto start
            </label>
            {managesEpic ? (
              <p
                data-testid="orchestrate-default-build-epic-note"
                className="w-full text-[11px] text-gray-500"
              >
                Default build doesn&apos;t apply to epic workers. They start at their phase&apos;s
                level.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      {!open || epicMode || channelMode ? null : launchError ? (
        <p data-testid="orchestrate-launch-error" className="px-3 pb-2 text-[11px] text-red-300">
          {launchError}{' '}
          {!launch ? (
            <button type="button" onClick={loadLaunch} className="underline">
              Retry
            </button>
          ) : null}
        </p>
      ) : !launch ? (
        <p data-testid="orchestrate-launch-loading" className="px-3 pb-2 text-[11px] text-gray-500">
          Loading this chat&apos;s settings…
        </p>
      ) : null}
      {!open ? null : showBoard ? (
        <div className="grid grid-cols-3 gap-2 px-3 pb-2" data-testid="epic-pane-columns">
          {(
            [
              ['todo', 'To Do', tickets?.todo || []],
              ['progress', 'In Progress', tickets?.progress || []],
              ['done', 'Done', tickets?.done || []],
            ] as const
          ).map(([lane, label, cards]) => (
            <div key={lane} className="min-w-0" data-testid={`epic-pane-${lane}`}>
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                {label}
              </p>
              {cards.length === 0 ? (
                <p className="px-1 text-[11px] text-gray-600">{board ? 'None' : '…'}</p>
              ) : (
                <ul className={PANE_LIST_CLASS}>
                  {cards.map((card) => {
                    const session = card.session_id
                      ? sessions.find((row) => row.id === card.session_id)
                      : undefined;
                    const status = session ? statusOf(session) : null;
                    const rawColumn = columnName(card.column_id);
                    const fallback =
                      lane === 'todo'
                        ? phaseName(card.phase_id)
                        : lane === 'progress' && rawColumn.toLowerCase() === 'review'
                          ? rawColumn
                          : null;
                    const detail = status?.statusLabel || fallback;
                    return (
                      <li key={card.id} className="flex h-7 shrink-0 items-center">
                        <button
                          type="button"
                          data-testid={`epic-pane-card-${card.id}`}
                          disabled={!card.session_id}
                          onClick={() => {
                            if (!card.session_id) return;
                            onOpenSession({
                              id: card.session_id,
                              name: card.title,
                              agent_id: session?.agent_id || '',
                            });
                          }}
                          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md border border-gray-800 bg-gray-900/70 px-2 text-left enabled:hover:border-gray-600 disabled:cursor-default"
                        >
                          <span className="min-w-0 flex-1 truncate text-xs text-gray-100">
                            {card.title}
                          </span>
                          {detail ? (
                            <span className="flex max-w-[45%] shrink-0 items-center gap-1 text-[11px] text-gray-400">
                              {status ? (
                                <SessionStateIcon
                                  state={status.sessionState}
                                  size={11}
                                  label={status.statusLabel}
                                />
                              ) : null}
                              <span
                                className="truncate"
                                data-testid={`epic-pane-status-${card.id}`}
                              >
                                {detail}
                              </span>
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ))}
        </div>
      ) : sessions.length === 0 ? (
        <p className="px-3 pb-3 text-xs leading-4 text-gray-500">
          Spawned sessions will show up here.
        </p>
      ) : (
        <div className="px-3 pb-2">
          {quiet.length > 0 && loud.length === 0 ? (
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
              Not running
            </p>
          ) : null}
          <ul data-testid="spawned-sessions-list" className={PANE_LIST_CLASS}>
            {loud.map((row) => renderCard(row))}
            {quiet.length > 0 && loud.length > 0 ? <li className="sr-only">Not running</li> : null}
            {quiet.map((row) => renderCard(row))}
          </ul>
        </div>
      )}
      {open && !channelMode && archived.length > 0 && (
        <div className="border-t border-gray-800 px-2 py-1" data-testid="spawned-archived-section">
          <button
            type="button"
            data-testid="spawned-archived-toggle"
            onClick={() => setArchivedOpen((open) => !open)}
            className="flex w-full items-center gap-1.5 px-1 py-1 text-left text-[10px] uppercase tracking-wider text-gray-600 hover:text-gray-400"
          >
            <Archive size={10} />
            <span className="flex-1">Archived ({archived.length})</span>
            <span>{archivedOpen ? '▾' : '▸'}</span>
          </button>
          {archivedOpen && (
            <div data-testid="spawned-archived-list" className="max-h-32 overflow-y-auto">
              {archived.map((session) => {
                const purge = daysUntilPurge(session.deleted_at, 1);
                const urgent = purge != null && purge.daysLeft <= 1;
                return (
                  <div
                    key={session.id}
                    data-testid={`spawned-archived-${session.id}`}
                    className="flex items-center gap-1 px-1 py-1 text-xs text-gray-500"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate">{session.name || 'New session'}</div>
                      {purge && (
                        <div
                          className={`text-[10px] ${urgent ? 'text-amber-400' : 'text-gray-600'}`}
                        >
                          {purge.label}
                        </div>
                      )}
                    </div>
                    {onRestoreSession ? (
                      <button
                        type="button"
                        data-testid={`spawned-session-restore-${session.id}`}
                        title="Restore session"
                        disabled={restoringId === session.id}
                        onClick={() => void restoreSession(session)}
                        className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-gray-500 hover:text-emerald-400 disabled:opacity-40"
                      >
                        {restoringId === session.id ? (
                          <span className="inline-block animate-spin">⟳</span>
                        ) : (
                          <RotateCcw size={11} />
                        )}
                        Restore
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
