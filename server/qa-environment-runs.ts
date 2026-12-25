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
import { sleepUnlessAborted } from './finalize/abortable-sleep.js';
import { finalizeQaEnvironments } from './finalize/qa-environment-setup.js';
import { subscribeAllTurnEnds } from './finalize/turn-end.js';
import { openOrgDatabases, type OrgDatabase } from './org-databases.js';
import { afterQaRunFinished, type QaRunFinishedDeps } from './qa-run-finished.js';
import {
  isQaEnvironmentRunBound,
  qaEnvironmentGoneReason,
  qaEnvironmentRunDb,
  unbindQaEnvironmentRun,
} from './qa-run-preview-target.js';
import { maybeArchiveQaRunSession } from './qa-run-session-archive.js';
import { cancelQaRun, completeQaRunIfCovered, qaRunCaseIds, recordQaResult } from './qa-status.js';
import type { QaResultRow, QaRunRow } from './types.js';

/** Quiet time after a turn before the agent counts as stopped. */
export const QA_ENVIRONMENT_RUN_IDLE_MS = 2 * 60_000;
const POLL_MS = 2_000;

const isEnded = (run: QaRunRow) => run.status !== 'queued' && run.status !== 'running';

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
  deps: QaRunFinishedDeps,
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
  afterQaRunFinished(deps, plan, runId);
  if (finished.session_id) {
    maybeArchiveQaRunSession(
      { stmts: s, broadcast: deps.broadcast },
      { sessionId: finished.session_id },
    );
  }
  return finished;
}

/** The newest message changes whenever another turn picks the run up again. */
function latestMessageId(sessionId: string): string | null {
  const row = getDb()
    .prepare(
      'SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id ?? null;
}

const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function onQaEnvironmentRunTurnEnd(deps: QaRunFinishedDeps, sessionId: string): void {
  const org = qaEnvironmentRunDb(sessionId);
  const run = org.stmts.getQaRunBySession.get(sessionId);
  const environmentId = run?.finalize_environment_id;
  if (!run || !environmentId) return;
  if (isEnded(run)) return unbindQaEnvironmentRun(run.id, sessionId);
  const marker = withDbHandle(org, () => latestMessageId(sessionId));
  clearTimeout(idleTimers.get(run.id));
  const timer = setTimeout(() => {
    idleTimers.delete(run.id);
    try {
      withDbHandle(org, () => {
        if (latestMessageId(sessionId) !== marker) return;
        const reason =
          qaEnvironmentGoneReason(finalizeQaEnvironments(), environmentId) ??
          'The QA agent stopped before testing this case.';
        blockRemainingQaCases(deps, run.id, reason);
        unbindQaEnvironmentRun(run.id, sessionId);
      });
    } catch (e) {
      console.error(`[qa] ending idle environment run ${run.id} failed:`, e);
    }
  }, QA_ENVIRONMENT_RUN_IDLE_MS);
  timer.unref?.();
  idleTimers.set(run.id, timer);
}

/** End the open environment runs of the current database. True when none is left. */
function endInterruptedRuns(deps: QaRunFinishedDeps): boolean {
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
  deps: QaRunFinishedDeps,
  orgs: () => OrgDatabase[] = openOrgDatabases,
): () => void {
  const done = new Set<string>();
  return () => {
    const activeDb = getDb();
    for (const { orgId, handle, error } of orgs()) {
      if (done.has(orgId) || error) continue;
      // Projects and clients belong to the active org; another org's project
      // can have the same id.
      const orgDeps: QaRunFinishedDeps =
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

export function initQaEnvironmentRuns(deps: QaRunFinishedDeps): void {
  unsubscribe?.();
  unsubscribe = subscribeAllTurnEnds((sessionId) => {
    try {
      onQaEnvironmentRunTurnEnd(deps, sessionId);
    } catch (e) {
      console.error(`[qa] environment run turn-end check failed session=${sessionId}:`, e);
    }
  });
}
