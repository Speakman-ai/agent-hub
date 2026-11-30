import type { BroadcastFn, Project, SessionRow, Stmts } from './types.js';
import { autopilotMainlineStartEnabled } from './autopilot-mainline-availability.js';
import {
  DEFAULT_SESSION_STATE,
  gatherSessionStateSignals,
  lookupActivePoller,
  resolveSessionState,
  type SessionState,
} from './session-state.js';
import type { NeedsInputKind } from './session-needs-input.js';
import { isWorkflowProject, sessionCanUseDesignMode } from './project-mode-guards.js';
import { isFirecrackerBackendRegistered } from './session-env/firecracker/firecracker-backend-status.js';
import {
  parseAutopilotSessionConfig,
  type AutopilotSessionConfig,
} from '../shared/utils/sessionAutopilot.js';

/**
 * File-level checkpoint rewind is implemented by spawning the Claude Code CLI
 * with `--rewind-files`. Other engines do not expose an equivalent hook today.
 */
export function engineSupportsCheckpointRewind(engine: string | null | undefined): boolean {
  return engine === 'claude-code';
}

export type SessionWireRow = SessionRow & {
  checkpoint_rewind_supported: boolean;
  /**
   * The kanban card id that owns this session, if any. Surfaced so client
   * surfaces like `<FinalizeButton>` — which targets a specific card —
   * can render conditionally on card-linkage without a second round trip.
   *
   * Populated only when the caller threads `stmts` into
   * `enrichSessionForClient`. Callers that omit `stmts` (e.g. WebSocket
   * broadcast emitters that don't have the deps bag handy) get `null` —
   * the field is still present so the type stays uniform across surfaces.
   */
  card_id: string | null;
  /**
   * Status of the most-recent Finalize Code Changes run for this session,
   * or `null` if the session has never been finalized. Surfaced so the
   * sidebar can render a "ready to push" indicator next to the session
   * name without a per-session round trip. Populated only when `stmts` is
   * threaded into `enrichSessionForClient`; otherwise `null`.
   */
  finalize_status: string | null;
  /**
   * How many Finalize runs for this session reached `pushed` (a PR was opened
   * or updated). Autopilot sessions show this instead of the Finalize button.
   * `0` when `stmts` is omitted or the table is missing.
   */
  finalize_pushed_count: number;
  /**
   * Always-on lifecycle state — exactly one of `SESSION_STATES`. When `stmts`
   * is threaded this is the freshly-resolved live value (authoritative even if
   * the persisted `sessions.state` cache is stale); without `stmts` it falls
   * back to the persisted column, then to the default. Clients render one icon
   * per state, so this field is never null on the wire.
   */
  state: SessionState;
  /**
   * What the session is waiting on the human for (question, credential,
   * approval, sign_in, review_disputed), or null. Seeds the client's live
   * `session_needs_input` map. Null when `stmts` is omitted.
   */
  needs_input: NeedsInputKind | null;
  /** Server ms when `needs_input` was computed; null when `stmts` is omitted. */
  needs_input_at: number | null;
  /** Whether a session poller is running for the session. */
  has_active_poller: boolean;
  /** Soonest next poller check (ISO), or null when none is scheduled. */
  poller_next_run_at: string | null;
  /** A worker this session started has a live turn; resolves `state` to `working`. */
  has_running_workers: boolean;
  /**
   * Whether this session can enter Design mode (`PUT /api/sessions/:id/mode`
   * with `design`). Computed from the SAME `sessionCanUseDesignMode` helper the
   * mode routes and chat spawn path gate on, so the client's mode picker offers
   * Design exactly when the server would accept it — never reimplementing the
   * check (which would drift). True when the session has an isolated worktree
   * (dev projects) OR belongs to a workflow (no-code) project (data-dir store).
   * The workflow arm needs the `project` argument; without it this falls back to
   * the worktree-only signal (a workflow session then reports `false` on the wire
   * until a project-aware refetch — matching how `card_id` / `finalize_status`
   * degrade on stmts-less broadcast paths).
   */
  can_design_mode: boolean;
  /**
   * Whether this session can enter isolated / VM mode. True when Firecracker
   * is registered on this host. False for workflow (no-code) projects when
   * the caller passes `project`. When `project` is omitted (broadcasts,
   * most session routes), still true if Firecracker is up so the mode picker
   * does not hide VM after a `session-updated` overwrite.
   */
  can_isolated_mode: boolean;
  /**
   * Whether an Autopilot start may pick "Default branch + deploy" (`target:
   * mainline`). Mirrors the start route's gate so the setup forms enable the
   * option exactly when the server would accept it.
   */
  can_autopilot_mainline: boolean;
  autopilot: AutopilotSessionConfig | null;
};

/**
 * Best-effort card-id lookup. Wrapped in try/catch so a unit-test DB that
 * lacks the `kanban_cards` table never crashes a session response — the
 * field falls back to `null` rather than throwing.
 */
function lookupCardIdForSession(stmts: Stmts, sessionId: string): string | null {
  try {
    const row = stmts.getKanbanCardBySession.get(sessionId) as { id?: string } | undefined;
    return row?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Count of successful Finalize pushes for a session. Wrapped in try/catch so a
 * unit-test DB lacking the statement or `finalize_runs` table falls back to 0.
 */
export function lookupFinalizePushedCountForSession(stmts: Stmts, sessionId: string): number {
  try {
    const row = stmts.countPushedFinalizeRunsForSession.get(sessionId) as
      | { c?: number }
      | undefined;
    const n = Number(row?.c);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch {
    return 0;
  }
}

/**
 * Best-effort latest-finalize-run status lookup. Wrapped in try/catch so a
 * unit-test DB lacking the `finalize_runs` table falls back to `null`
 * rather than throwing.
 */
export function lookupFinalizeStatusForSession(stmts: Stmts, sessionId: string): string | null {
  try {
    const row = stmts.getLatestFinalizeRunForSession.get(sessionId) as
      | { status?: string; mode?: string }
      | undefined;
    if (!row?.status) return null;
    // A single-phase run ("Run Tests" / "Reviewer") parks at `ready_to_push`
    // internally, but the branch is only truly ready to push once BOTH phases
    // passed the same commit. Don't seed the sidebar's "ready to push"
    // indicator from a partial park — report the phase that passed instead
    // (a client-inert string the indicator ignores).
    if (row.status === 'ready_to_push' && row.mode && row.mode !== 'full') {
      return isSessionFinalizeFullyValidated(stmts, sessionId)
        ? 'ready_to_push'
        : `${row.mode}_passed`;
    }
    return row.status;
  } catch {
    return null;
  }
}

/**
 * Whether the session's latest finalize phases together amount to a full
 * validation: both the checks-bearing and review-bearing runs passed
 * (`ready_to_push` / `pushed`) against the SAME `validated_head_sha`. Mirrors
 * the orchestrator's `isBranchFullyValidated` and the client's `bothValidated`
 * so the three surfaces agree on when "ready to push" is legitimate.
 */
function isSessionFinalizeFullyValidated(stmts: Stmts, sessionId: string): boolean {
  const checks = stmts.getLatestChecksRunForSession.get(sessionId) as
    | { status?: string; validated_head_sha?: string | null }
    | undefined;
  const review = stmts.getLatestReviewRunForSession.get(sessionId) as
    | { status?: string; validated_head_sha?: string | null }
    | undefined;
  const passed = (r?: { status?: string }) =>
    r?.status === 'ready_to_push' || r?.status === 'pushed';
  return (
    passed(checks) &&
    passed(review) &&
    !!checks?.validated_head_sha &&
    checks.validated_head_sha === review?.validated_head_sha
  );
}

/**
 * Enrich a `SessionRow` for the client wire format. Pass `stmts` to also
 * resolve the owning kanban `card_id` — surfaces that gate UI on
 * card-linkage (e.g. `<FinalizeButton>`) need this populated. Callers
 * without convenient access to `stmts` may omit it; the field renders as
 * `null` and downstream UI gracefully hides card-only controls.
 *
 * The signature is intentionally `stmts?` so existing WebSocket broadcast
 * emitters that pass only the row don't need to refactor in lockstep — the
 * routes that drive the *primary* session payloads (list, detail, restore,
 * forwarded session, finalize trigger) thread `stmts` and get the full
 * wire shape; transient broadcasts that don't have it stay null.
 *
 * Contract for new callers
 *
 * If you are wiring a NEW emitter that broadcasts a session payload to
 * the client (a `session_created` / `session-updated` / similar event),
 * you MUST pass `stmts` — otherwise the wire row arrives with
 * `card_id: null` and any client-side surface gated on card-linkage
 * (FinalizeButton, kanban links, card-anchored badges) will silently
 * disappear for sessions that DO have a linked card. That looks like a
 * UI bug, not an omission, and is hard to spot in code review.
 *
 * The current call sites that pass `stmts`:
 *   - `routes/sessions.ts` (list, detail, restore, forward, etc.)
 *   - `routes/board.ts` (card → session spawn broadcast)
 *   - `routes/webhooks.ts` (review/reviewer spawn broadcasts)
 *   - `autonomous.ts` (autonomous dispatch session_created)
 *   - `chat.ts` (session-updated after first message + title upgrade)
 *   - `handoff.ts` (handoff session_created)
 *   - `kanban-caller-session.ts` (card-link title rename broadcast)
 *   - `session-agents.ts` (`enrichSessionWithAgents` reuses it)
 *   - `routes/pr-resolve.ts` (Resolve PR spawn)
 *   - `security-audit/fix-session.ts` (security-fix spawn)
 *
 * The two-arg shape is enforced by ESLint via grep-friendly call sites,
 * not by the type system (the optional is a back-compat affordance, not
 * a "use it or not" hint). When in doubt: pass `stmts`.
 */
/**
 * Owning-project resolver for a session row. Most enrichment call sites —
 * WebSocket broadcasts (`session_created`, `session-updated`) and the routes
 * that reuse them — do not thread the `project` through, yet the client
 * capabilities below (`can_isolated_mode`, `can_design_mode`) are project-mode
 * dependent. Rather than plumb `project` through ~40 call sites, `index.ts`
 * installs a resolver at boot (agent registry → project) so every path gets the
 * authoritative owning project. Mirrors `setSessionWorktreeIoResolver`.
 *
 * When no resolver is installed (unit tests, embedders) or the agent no longer
 * exists, the resolver returns null and the capabilities fail closed — an
 * unknown project is never treated as VM-eligible, so a workflow session can
 * never expose the VM picker just because its `project` was omitted.
 */
export type SessionProjectResolver = (row: SessionRow) => Project | null;

let projectForSessionResolver: SessionProjectResolver | null = null;

/** Install the owning-project resolver. Pass null to clear (test teardown). */
export function setSessionProjectResolver(fn: SessionProjectResolver | null): void {
  projectForSessionResolver = fn;
}

export function enrichSessionForClient(
  row: SessionRow,
  stmts?: Stmts,
  project?: Project | null,
): SessionWireRow {
  // Explicit project wins; otherwise resolve the owning project so capability
  // flags stay authoritative on broadcast paths that omit it.
  const resolvedProject = project ?? projectForSessionResolver?.(row) ?? null;
  // Server time the needs-input answer was computed; clients compare it with
  // live `session_needs_input` events to keep whichever is newer.
  const needsInputAt = Date.now();
  const signals = stmts ? gatherSessionStateSignals(stmts, row.id) : null;
  const poller = stmts ? lookupActivePoller(row.id) : null;
  return {
    ...row,
    checkpoint_rewind_supported: engineSupportsCheckpointRewind(row.engine),
    card_id: stmts ? lookupCardIdForSession(stmts, row.id) : null,
    finalize_status: signals?.finalizeStatus ?? null,
    finalize_pushed_count: stmts ? lookupFinalizePushedCountForSession(stmts, row.id) : 0,
    state: signals
      ? resolveSessionState(signals)
      : ((row.state as SessionState | null | undefined) ?? DEFAULT_SESSION_STATE),
    needs_input: signals?.needsInput ?? null,
    needs_input_at: signals ? needsInputAt : null,
    has_active_poller: poller?.hasActivePoller ?? false,
    poller_next_run_at: poller?.nextRunAt ?? null,
    has_running_workers: signals?.hasRunningWorkers === true,
    can_design_mode: sessionCanUseDesignMode(row, resolvedProject),
    // Fail closed on an unknown project: VM mode is offered only when we can
    // positively confirm a non-workflow project. Workflow sessions (server-side
    // guard rejects `isolated`) never expose the picker, even on a broadcast
    // that omitted `project`.
    can_isolated_mode:
      isFirecrackerBackendRegistered() &&
      resolvedProject != null &&
      !isWorkflowProject(resolvedProject),
    // Same gate as the start route; workflow and unknown projects fail closed.
    can_autopilot_mainline:
      autopilotMainlineStartEnabled() &&
      resolvedProject != null &&
      !isWorkflowProject(resolvedProject),
    autopilot: parseAutopilotSessionConfig(row.autopilot_session_config),
  };
}

/**
 * Push a `session_created` WebSocket event so every connected sidebar can
 * splice the new row without a page refresh. Triggered spawn paths
 * (Resolve PR, security fix, background tasks) must call this after
 * `createSession`; the HTTP 201 body is not enough for other tabs / the
 * already-mounted sidebar.
 */
export function broadcastSessionCreated(
  broadcast: BroadcastFn,
  agentId: string,
  session: SessionRow,
  stmts?: Stmts,
  project?: Project | null,
): void {
  broadcast({
    type: 'session_created',
    agentId,
    session: enrichSessionForClient(session, stmts, project),
  });
}
