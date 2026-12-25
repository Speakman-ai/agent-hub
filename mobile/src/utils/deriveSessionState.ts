import {
  resolveSessionState,
  DEFAULT_SESSION_STATE,
  isNeedsInputKind,
  liveNeedsInputKind,
} from '@shared/utils/sessionState';
export function deriveSessionState(session: any, signals: any = {}) {
  if (!session) return DEFAULT_SESSION_STATE;
  const { activeTaskSessionIds = {}, finalizeStatusBySession = {} } = signals;
  const hasActiveTask = !!activeTaskSessionIds[session.id];
  const liveFinalize = finalizeStatusBySession[session.id];
  const finalizeStatus = liveFinalize ?? session.finalize_status ?? null;
  const merged = session.state === 'merged';
  const kind = sessionNeedsInputKind(session, signals);
  const needsInput = isNeedsInputKind(kind) ? kind : null;
  // Mobile has no live shell map; the server pushes this state via `session_state`.
  const hasRunningBackgroundShell = session.state === 'waiting_on_background';
  const derived = resolveSessionState({
    finalizeStatus,
    finalizePhase: liveFinalize == null ? (session.finalize_phase ?? null) : null,
    hasActiveTask,
    hasRunningWorkers: sessionHasRunningWorkers(session),
    hasRunningBackgroundShell,
    hasActivePoller: sessionHasActivePoller(session),
    merged,
    epicComplete: session.state === 'epic_complete',
    needsInput,
  });
  if (
    derived === DEFAULT_SESSION_STATE &&
    !hasActiveTask &&
    liveFinalize == null &&
    session.state &&
    session.state !== DEFAULT_SESSION_STATE &&
    // needs_input has its own live signal above; a stale seed must not revive it.
    session.state !== 'needs_input' &&
    session.state !== 'waiting_on_background' &&
    session.state !== 'polling'
  ) {
    return session.state;
  }
  return derived;
}

/**
 * What a session is waiting on the human for. A live `session_needs_input`
 * entry (including an explicit clear) wins over the session payload's
 * `needs_input`; see `liveNeedsInputKind`.
 */
export function sessionNeedsInputKind(session: any, signals: any = {}): string | null {
  return liveNeedsInputKind(session, signals?.needsInputBySession);
}

/**
 * Whether a session poller is running. The server keeps `has_active_poller` on
 * the session current: it is on every payload and on each `session_state` push,
 * which the server sends after every `session_poller_updated` change. Older
 * payloads without the field fall back to the resolved seed.
 */
export function sessionHasActivePoller(session: any): boolean {
  if (!session) return false;
  if (typeof session.has_active_poller === 'boolean') return session.has_active_poller;
  return session.state === 'polling';
}

/**
 * Whether a worker this session started (Orchestrate chat, epic manager) has a
 * live turn. Workers are hidden from the session list, so the client has no
 * live map for them; the server keeps `has_running_workers` current on every
 * payload and `session_state` push.
 */
export function sessionHasRunningWorkers(session: any): boolean {
  return session?.has_running_workers === true;
}
