/**
 * QA runs against a Finalize QA environment, from the side of the code that
 * launched them. Nobody watches these runs, so one whose agent stopped early,
 * or lost its environment, must still end: its remaining cases are recorded as
 * `blocked` with the reason, which finishes the run.
 *
 * An agent whose engine failed did not stop: the run goes on in a fresh session,
 * a few times at most. Then it ends with `agent_error`, a fault in QA itself.
 *
 * All of it happens in the database the run was launched in, whichever org is
 * active by then.
 */
import { closeBrowserSession } from './browser.js';
import { getDb, getStmts, withDbHandle, type DbHandle } from './db.js';
import { agentActivity } from './devtools/agent-activity.js';
import { sleepUnlessAborted } from './finalize/abortable-sleep.js';
import { finalizeQaEnvironments } from './finalize/qa-environment-setup.js';
import { subscribeAllTurnEnds } from './finalize/turn-end.js';
import { openOrgDatabases, type OrgDatabase } from './org-databases.js';
import { previewBrowserSessionId } from './preview/preview-react.js';
import { EMPTY_REPLY, stripStderrNoise } from './process-error-message.js';
import { loadQaProjectPasswords } from './qa-environments.js';
import { postQaRunSummary } from './qa-results.js';
import { forgetQaRunLaunch, relaunchQaRunSession } from './qa-run-launch.js';
import {
  isQaEnvironmentRunBound,
  qaEnvironmentGoneReason,
  qaEnvironmentRunDb,
  unbindQaEnvironmentRun,
} from './qa-run-preview-target.js';
import { maybeArchiveQaRunSession } from './qa-run-session-archive.js';
import { redactQaSecrets } from './qa-secret-redaction.js';
import { cancelQaRun, completeQaRunIfCovered, qaRunCaseIds, recordQaResult } from './qa-status.js';
import { closeSessionBrowsers } from './session-archive-resources.js';
import { sessionWorkInProgress } from './session-chat-busy.js';
import { lookupActivePoller } from './session-state.js';
import type { ActiveTaskRow, QaResultRow, QaRunRow, RouteDeps, SessionRow } from './types.js';

/** How long nothing may run, be pending or be written before the agent counts as stopped. */
export const QA_ENVIRONMENT_RUN_IDLE_MS = 2 * 60_000;
/** Fresh sessions a run gets after its agent's engine failed. */
export const QA_ENGINE_RETRIES = 2;
const ERROR_CHARS = 300;
const IDLE_CHECK_MS = 5_000;
const POLL_MS = 2_000;

const isEnded = (run: QaRunRow) => run.status !== 'queued' && run.status !== 'running';

/** What ends a run. */
type QaRunEndDeps = Pick<RouteDeps, 'broadcast' | 'findProject'>;

/** What ends a run, and what tells whether its agent still works. */
export type QaEnvironmentRunDeps = QaRunEndDeps &
  Pick<RouteDeps, 'activeProcesses' | 'getBackgroundShellRuntime'>;

export interface QaRunOutcome {
  /** `passed`, `failed` or `cancelled`. */
  run: QaRunRow;
  results: QaResultRow[];
}

/**
 * Resolve once the run is `passed`, `failed` or `cancelled`. A `failed` run may
 * hold only `blocked` verdicts, so read the results. Rejects with the signal's
 * reason on abort, which does not stop the run.
 */
export async function waitForQaRun(
  runId: string,
  opts: { signal?: AbortSignal; pollMs?: number } = {},
): Promise<QaRunOutcome> {
  const signal = opts.signal ?? new AbortController().signal;
  const { stmts } = qaEnvironmentRunDb(runId);
  for (;;) {
    signal.throwIfAborted();
    const run = stmts.getQaRun.get(runId);
    if (!run) throw new Error(`QA run ${runId} no longer exists`);
    if (isEnded(run)) return { run, results: stmts.listQaResultsByRun.all(runId) };
    await sleepUnlessAborted(opts.pollMs ?? POLL_MS, signal);
  }
}

/** Record `blocked` for every case without a result, which finishes the run. */
export function blockRemainingQaCases(
  deps: QaRunEndDeps,
  runId: string,
  reason: string,
): QaRunRow | null {
  const s = getStmts();
  const run = s.getQaRun.get(runId);
  const plan = run && s.getQaPlan.get(run.plan_id);
  if (!run || !plan || run.status !== 'running') return null;
  const finished = getDb().transaction(() => {
    const done = new Set(s.listQaResultsByRun.all(runId).map((r) => r.case_id));
    for (const caseId of qaRunCaseIds(run)) {
      if (!done.has(caseId)) recordQaResult(runId, caseId, { verdict: 'blocked', actual: reason });
    }
    return completeQaRunIfCovered(runId);
  })();
  if (!finished) return null;
  deps.broadcast({
    type: 'qa_update',
    projectId: plan.project_id,
    planId: plan.id,
    action: 'run_finished',
    runId,
  });
  postQaRunSummary(deps, runId);
  if (finished.session_id) {
    maybeArchiveQaRunSession(
      { stmts: s, broadcast: deps.broadcast },
      { sessionId: finished.session_id },
    );
  }
  return finished;
}

function latestMessageId(sessionId: string): string | null {
  const row = getDb()
    .prepare(
      'SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Whether the agent is working, or the Hub will start its next turn by itself.
 * A long wait inside a turn saves no message, so messages alone cannot tell.
 */
function isAgentWorking(deps: QaEnvironmentRunDeps, sessionId: string): boolean {
  const s = getStmts();
  return (
    // The CLI, its exit handling with the tool actions, a scheduled continuation or retry.
    agentActivity.isActive(sessionId) ||
    sessionWorkInProgress(
      sessionId,
      deps.activeProcesses,
      s.getActiveTask.get(sessionId) as ActiveTaskRow | undefined,
    ) ||
    Boolean(s.getNextQueuedMessage.get(sessionId)) ||
    (deps.getBackgroundShellRuntime?.()?.hasArmedWatch?.(sessionId) ?? false) ||
    lookupActivePoller(sessionId).hasActivePoller
  );
}

/**
 * Why the engine of a session that does nothing any more failed, or null when its
 * agent finished its turn. A turn without any reply is a failure too: an agent
 * with cases left says something or calls a tool.
 */
function engineFailureOf(sessionId: string): string | null {
  const session = getStmts().getSession.get(sessionId) as SessionRow | undefined;
  if (session?.last_turn_error) return session.last_turn_error;
  const reply = getDb()
    .prepare(
      `SELECT content FROM messages WHERE session_id = ? AND role = 'assistant'
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(sessionId) as { content: string } | undefined;
  if (!reply) return null;
  const said = stripStderrNoise(reply.content);
  return said && said !== EMPTY_REPLY ? null : 'The engine ended the turn without a reply.';
}

interface RunWatch {
  runId: string;
  environmentId: string;
  /** The run's session now; a retry replaces it. */
  sessionId: string;
  timer: ReturnType<typeof setInterval>;
  quietSince: number;
  latestMessage: string | null;
  /** When the environment was first seen gone. No activity moves it. */
  goneSince: number | null;
  /** Fresh sessions tried so far. */
  retries: number;
  retrying: boolean;
  /** Why the last fresh session could not be started. */
  retryError: string | null;
  loggedError?: string;
}
const watches = new Map<string, RunWatch>();

function endWatch(runId: string, sessionId: string): void {
  clearInterval(watches.get(runId)?.timer);
  watches.delete(runId);
  unbindQaEnvironmentRun(runId, sessionId);
  forgetQaRunLaunch(runId);
}

/** End the run as a fault in QA: its agent's engine failed and is not tried again. */
function endFailedRun(deps: QaEnvironmentRunDeps, watch: RunWatch, error: string): void {
  const { runId } = watch;
  const s = getStmts();
  const plan = s.getQaPlan.get(s.getQaRun.get(runId)?.plan_id ?? '');
  const line = redactQaSecrets(error, plan ? loadQaProjectPasswords(plan.project_id) : [])
    .replace(/\s+/g, ' ')
    .trim();
  const short = line.length > ERROR_CHARS ? `${line.slice(0, ERROR_CHARS)}…` : line;
  const reason = `The AI engine of the QA agent failed ${watch.retries + 1} times in a row. The last error: ${short}`;
  getDb().prepare('UPDATE qa_runs SET agent_error = ? WHERE id = ?').run(reason, runId);
  blockRemainingQaCases(deps, runId, reason);
}

/**
 * End the run once its agent was quiet, or its environment gone, for the whole idle
 * period. Returns the error when the agent's engine failed and a fresh session has
 * to go on.
 */
function checkRun(deps: QaEnvironmentRunDeps, watch: RunWatch): string | null {
  const { runId, sessionId, environmentId } = watch;
  const run = getStmts().getQaRun.get(runId);
  const working = isAgentWorking(deps, sessionId);
  if (!run || isEnded(run)) {
    if (!working && !watch.retrying) endWatch(runId, sessionId);
    return null;
  }
  if (watch.retrying) return null;
  const latestMessage = latestMessageId(sessionId);
  const goneReason = qaEnvironmentGoneReason(finalizeQaEnvironments(), environmentId);
  const now = Date.now();
  if (latestMessage !== watch.latestMessage || working) {
    watch.latestMessage = latestMessage;
    watch.quietSince = now;
  }
  // Without its environment there is nothing left to test, so an agent that
  // hangs or keeps retrying cannot hold the run open.
  watch.goneSince = goneReason ? (watch.goneSince ?? now) : null;
  const failure = working || goneReason ? null : engineFailureOf(sessionId);
  if (failure) {
    if (watch.retries < QA_ENGINE_RETRIES) return failure;
    endFailedRun(deps, watch, watch.retryError ?? failure);
    endWatch(runId, sessionId);
    return null;
  }
  const since = Math.min(watch.quietSince, watch.goneSince ?? Infinity);
  if (now - since < QA_ENVIRONMENT_RUN_IDLE_MS) return null;
  blockRemainingQaCases(
    deps,
    runId,
    goneReason ?? 'The QA agent stopped before testing this case.',
  );
  endWatch(runId, sessionId);
  return null;
}

/** Give the run a fresh session. When that fails, the next check decides again. */
async function retryRun(
  deps: QaEnvironmentRunDeps,
  watch: RunWatch,
  org: DbHandle,
  error: string,
): Promise<void> {
  const { runId, sessionId: failedSession } = watch;
  watch.retrying = true;
  watch.retries += 1;
  try {
    const next = await relaunchQaRunSession(runId, {
      error,
      lastRetry: watch.retries === QA_ENGINE_RETRIES,
    });
    if (next.ok) {
      watch.sessionId = next.sessionId;
      watch.retryError = null;
      watch.latestMessage = null;
      watch.quietSince = Date.now();
      void closeSessionBrowsers(failedSession);
      void closeBrowserSession(previewBrowserSessionId(failedSession)).catch(() => {});
    } else if (next.code === 'environment_gone') {
      withDbHandle(org, () => blockRemainingQaCases(deps, runId, next.reason));
    } else if (next.code === 'failed') {
      watch.retryError = next.reason;
    }
  } catch (e) {
    console.error(`[qa] retrying environment run ${runId} failed:`, e);
    watch.retryError = e instanceof Error ? e.message : String(e);
  } finally {
    watch.retrying = false;
  }
}

export function onQaEnvironmentRunTurnEnd(deps: QaEnvironmentRunDeps, sessionId: string): void {
  const org = qaEnvironmentRunDb(sessionId);
  const run = org.stmts.getQaRunBySession.get(sessionId);
  const environmentId = run?.finalize_environment_id;
  if (!run || !environmentId) return;
  const runId = run.id;
  if (isEnded(run)) return endWatch(runId, sessionId);
  const latestMessage = withDbHandle(org, () => latestMessageId(sessionId));
  const existing = watches.get(runId);
  if (existing) {
    existing.quietSince = Date.now();
    existing.latestMessage = latestMessage;
    return;
  }
  const timer = setInterval(() => {
    try {
      const failure = withDbHandle(org, () => checkRun(deps, watch));
      // Outside the pinned database: it starts a chat turn, which needs the active org.
      if (failure) void retryRun(deps, watch, org, failure);
    } catch (e) {
      // The next check tries again; the same failure is logged once.
      const error = String(e);
      if (error !== watch.loggedError) {
        console.error(`[qa] checking environment run ${runId} failed:`, e);
      }
      watch.loggedError = error;
    }
  }, IDLE_CHECK_MS);
  timer.unref?.();
  const watch: RunWatch = {
    runId,
    environmentId,
    sessionId,
    timer,
    quietSince: Date.now(),
    latestMessage,
    goneSince: null,
    retries: 0,
    retrying: false,
    retryError: null,
  };
  watches.set(runId, watch);
}

/** End the open environment runs of the current database. True when none is left. */
function endInterruptedRuns(deps: QaRunEndDeps): boolean {
  const open = getDb()
    .prepare(
      `SELECT * FROM qa_runs
        WHERE finalize_environment_id IS NOT NULL AND status IN ('queued', 'running')`,
    )
    .all() as QaRunRow[];
  let ok = true;
  for (const run of open) {
    if (isQaEnvironmentRunBound(run.id)) continue;
    try {
      if (run.status === 'queued') cancelQaRun(run.id);
      else blockRemainingQaCases(deps, run.id, 'Agent Hub restarted before this case was tested.');
    } catch (e) {
      ok = false;
      console.error(`[qa] boot reconcile of environment run ${run.id} failed:`, e);
    }
  }
  return ok;
}

/**
 * Returns a function that ends the environment runs a previous process left
 * open, in every org: their agents died with it. Call it at boot and on a
 * timer. Each org is done once; one whose database cannot be read is tried
 * again on the next call. Runs of this process are left alone.
 */
export function createQaEnvironmentRunRecovery(
  deps: QaRunEndDeps,
  orgs: () => OrgDatabase[] = openOrgDatabases,
): () => void {
  const done = new Set<string>();
  return () => {
    const activeDb = getDb();
    for (const { orgId, handle, error } of orgs()) {
      if (done.has(orgId) || error) continue;
      // Projects and clients belong to the active org; another org's project
      // can have the same id.
      const orgDeps: QaRunEndDeps =
        !handle || handle.db === activeDb
          ? deps
          : { ...deps, findProject: () => null, broadcast: () => {} };
      try {
        if (!handle || withDbHandle(handle, () => endInterruptedRuns(orgDeps))) done.add(orgId);
      } catch (e) {
        console.error(`[qa] boot reconcile of environment runs in org ${orgId} failed:`, e);
      }
    }
  };
}

let unsubscribe: (() => void) | null = null;

export function initQaEnvironmentRuns(deps: QaEnvironmentRunDeps): void {
  unsubscribe?.();
  unsubscribe = subscribeAllTurnEnds((sessionId) => {
    try {
      onQaEnvironmentRunTurnEnd(deps, sessionId);
    } catch (e) {
      console.error(`[qa] environment run turn-end check failed session=${sessionId}:`, e);
    }
  });
}
