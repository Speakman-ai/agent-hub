import {
  resolveSessionState,
  DEFAULT_SESSION_STATE,
  isNeedsInputKind,
  liveNeedsInputKind,
} from '@shared/utils/sessionState';

/**
 * Derive a session's always-on lifecycle state on the client from the live
 * signal maps the sidebar already holds, falling back to the server-resolved
 * `session.state` seed for late-pipeline states (pushed / merged) that have no
 * standalone live client signal.
 *
 * Live signals always win over the seed so the icon updates the instant a WS
 * event lands; the seed only fills the gap before any signal has arrived.
 *
 * @param {{ id: string, state?: string|null, finalize_status?: string|null }} session
 * @param {{
 *   activeTaskSessionIds?: Record<string, unknown>,
 *   finalizeStatusBySession?: Record<string, string>,
 *   needsInputBySession?: Record<string, string | null>,
 *   backgroundShellsBySession?: Record<string, unknown[]>,
 * }} [signals]
 * @returns {string} one of shared SESSION_STATES
 */
export function deriveSessionState(session: any, signals: any = {}) {
  if (!session) return DEFAULT_SESSION_STATE;
  const { activeTaskSessionIds = {}, finalizeStatusBySession = {} } = signals;

  const hasActiveTask = !!activeTaskSessionIds[session.id];
  // Prefer a live finalize status pushed over WS; fall back to the value the
  // server stamped onto the session payload at load time.
  const liveFinalize = finalizeStatusBySession[session.id];
  const finalizeStatus = liveFinalize ?? session.finalize_status ?? null;
  // `merged` has no live client signal — trust the server-resolved seed.
  const merged = session.state === 'merged';

  const kind = sessionNeedsInputKind(session, signals);
  const needsInput = isNeedsInputKind(kind) ? kind : null;

  // The live shell map (connect snapshot + updates) is authoritative when the
  // caller has it; otherwise the server seed carries the background state.
  const liveShells = signals.backgroundShellsBySession;
  const hasRunningBackgroundShell = liveShells
    ? (liveShells[session.id]?.length ?? 0) > 0
    : session.state === 'waiting_on_background';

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

  // If nothing live or payload-derived put us past the default, but the server
  // already resolved a more-advanced settled state (e.g. `pushed`), keep it.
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
