/**
 * QA runs against a Finalize QA environment, from the side of the code that
 * launched them. Nobody watches these runs, so one whose agent stopped early,
 * or lost its environment, must still end: its remaining cases are recorded as
 * `blocked` with the reason, which finishes the run.
 *
 * All of it happens in the database the run was launched in, whichever org is
 * active by then.
 */
import { getDb, getStmts, withDbHandle } from './db.js';
import { agentActivity } from './devtools/agent-activity.js';
import { sleepUnlessAborted } from './finalize/abortable-sleep.js';
import { finalizeQaEnvironments } from './finalize/qa-environment-setup.js';
import { subscribeAllTurnEnds } from './finalize/turn-end.js';
import { openOrgDatabases, type OrgDatabase } from './org-databases.js';
import { postQaRunSummary } from './qa-results.js';
import {
  isQaEnvironmentRunBound,
  qaEnvironmentGoneReason,
  qaEnvironmentRunDb,
  unbindQaEnvironmentRun,
} from './qa-run-preview-target.js';
import { maybeArchiveQaRunSession } from './qa-run-session-archive.js';
import { cancelQaRun, completeQaRunIfCovered, qaRunCaseIds, recordQaResult } from './qa-status.js';
import { sessionWorkInProgress } from './session-chat-busy.js';
import { lookupActivePoller } from './session-state.js';
import type { ActiveTaskRow, QaResultRow, QaRunRow, RouteDeps } from './types.js';

/** How long nothing may run, be pending or be written before the agent counts as stopped. */
export const QA_ENVIRONMENT_RUN_IDLE_MS = 2 * 60_000;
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

interface RunWatch {
  timer: ReturnType<typeof setInterval>;
  quietSince: number;
  latestMessage: string | null;
  /** When the environment was first seen gone. No activity moves it. */
  goneSince: number | null;
  loggedError?: string;
}
const watches = new Map<string, RunWatch>();

function endWatch(runId: string, sessionId: string): void {
  clearInterval(watches.get(runId)?.timer);
  watches.delete(runId);
  unbindQaEnvironmentRun(runId, sessionId);
}

/** End the run once its agent was quiet, or its environment gone, for the whole idle period. */
function checkRun(
  deps: QaEnvironmentRunDeps,
  watch: RunWatch,
  { runId, sessionId, environmentId }: { runId: string; sessionId: string; environmentId: string },
): void {
  const run = getStmts().getQaRun.get(runId);
  const working = isAgentWorking(deps, sessionId);
  if (!run || isEnded(run)) {
    if (!working) endWatch(runId, sessionId);
    return;
  }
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
  const since = Math.min(watch.quietSince, watch.goneSince ?? Infinity);
  if (now - since < QA_ENVIRONMENT_RUN_IDLE_MS) return;
  blockRemainingQaCases(
    deps,
    runId,
    goneReason ?? 'The QA agent stopped before testing this case.',
  );
  endWatch(runId, sessionId);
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
      withDbHandle(org, () => checkRun(deps, watch, { runId, sessionId, environmentId }));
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
    timer,
    quietSince: Date.now(),
    latestMessage,
    goneSince: null,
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
