/**
 * QA plan and run lifecycle. Every write to plan approval, the case list, run
 * status, and results goes through this module, and each one checks the same
 * state rules first. Acceptance cases (kind `card`) have their own states and
 * edits in card-acceptance-cases.ts, which approves through here.
 *
 * The server makes every plan: it adds the cases, approves the plan, which
 * fixes them, and then starts runs of it.
 *
 * Run status: queued -> running -> passed | failed; queued | running ->
 * cancelled. passed / failed is derived from the recorded verdicts, not
 * supplied. Finished and cancelled runs never change.
 *
 * Each run fixes its in-scope case ids when it is queued: every case for
 * `full`, and for `failed_only` every case without a `pass` on its current
 * version. A run finishes on its own once every in-scope case has a result.
 */
import { randomUUID } from 'crypto';
import { getDb, getStmts } from './db.js';
import {
  brokenLoginVerdict,
  checkedLoginBlock,
  nobodySignedIn,
  qaLoginWorkedBefore,
  type QaLoginBlock,
} from './qa-logins.js';
import { loadQaProjectPasswords } from './qa-environments.js';
import { redactQaSecrets } from './qa-secret-redaction.js';
import type { QaBlockedReason } from './qa-schema.js';
import {
  qaScreenSizeLabel,
  qaScreenSizeOf,
  type QaScreenSize,
} from '../shared/utils/qaScreenSize.js';
import type {
  QaCaseRow,
  QaLatestVerdictRow,
  QaPlanRow,
  QaResultRow,
  QaRunRow,
  QaRunScope,
  QaRunStatus,
  QaVerdict,
} from './types.js';

export type QaStatusErrorCode =
  | 'not_found'
  | 'illegal_transition'
  | 'not_approved'
  | 'no_cases'
  | 'run_active'
  | 'run_not_running'
  | 'nothing_to_rerun'
  | 'out_of_scope'
  | 'artifact_not_owned'
  | 'invalid_blocked_reason'
  | 'wrong_screen_size';

export class QaStatusError extends Error {
  readonly code: QaStatusErrorCode;
  /** HTTP status a route should answer with. */
  readonly status: 400 | 404 | 409;
  /** Extra fields for the error response body. */
  readonly details?: Record<string, unknown>;

  constructor(code: QaStatusErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'QaStatusError';
    this.code = code;
    this.details = details;
    this.status =
      code === 'not_found'
        ? 404
        : code === 'artifact_not_owned' || code === 'invalid_blocked_reason'
          ? 400
          : 409;
  }
}

const runEndedListeners = new Set<(runId: string) => void>();

/**
 * Observe QA runs reaching passed, failed or cancelled, wherever that happens.
 * Called right after the change, which can be inside a transaction that still
 * rolls back, so read the run later before relying on it.
 */
export function subscribeQaRunEnded(listener: (runId: string) => void): () => void {
  runEndedListeners.add(listener);
  return () => {
    runEndedListeners.delete(listener);
  };
}

function noteRunEnded(runId: string): void {
  for (const listener of [...runEndedListeners]) {
    try {
      listener(runId);
    } catch (err) {
      console.warn(`[qa] run-ended listener failed run=${runId}:`, err);
    }
  }
}

function requirePlan(planId: string): QaPlanRow {
  const plan = getStmts().getQaPlan.get(planId);
  if (!plan) throw new QaStatusError('not_found', `QA plan ${planId} not found`);
  return plan;
}

function requireRun(runId: string): QaRunRow {
  const run = getStmts().getQaRun.get(runId);
  if (!run) throw new QaStatusError('not_found', `QA run ${runId} not found`);
  return run;
}

const ACTIVE_RUN_STATUSES: ReadonlySet<QaRunStatus> = new Set(['queued', 'running']);

/** The plan's queued or running run, if any. Only the latest run can be active. */
function activeRun(planId: string): QaRunRow | undefined {
  const latest = getStmts().getLatestQaRun.get(planId);
  return latest && ACTIVE_RUN_STATUSES.has(latest.status) ? latest : undefined;
}

/** A person, whose id is null on a Hub without accounts, or the Hub by itself. */
export type QaPlanApprover = { by: 'user'; userId: string | null } | { by: 'auto' };

/**
 * Fix the case list, which a run needs. Approving again is a no-op. `approver`
 * is recorded on acceptance cases (kind `card`, through
 * `approveAcceptanceCases`); the server's own plans have none.
 */
export function approveQaPlan(planId: string, approver?: QaPlanApprover): QaPlanRow {
  return getDb().transaction(() => {
    const plan = requirePlan(planId);
    if (plan.approved_at) return plan;
    if (getStmts().countQaCasesByPlan.get(planId)!.n === 0) {
      throw new QaStatusError('no_cases', 'Cannot approve a QA plan with no cases');
    }
    getStmts().setQaPlanApproval.run(planId);
    if (approver) {
      const userId = approver.by === 'user' ? approver.userId : null;
      getStmts().setQaPlanDecision.run(approver.by, userId, planId);
    }
    return requirePlan(planId);
  })();
}

/**
 * Delete a plan and its history. A queued or running run is cancelled first.
 */
export function deleteQaPlan(planId: string): void {
  getDb().transaction(() => {
    requirePlan(planId);
    const run = activeRun(planId);
    if (run) {
      getStmts().setQaRunStatus.run({ status: 'cancelled', id: run.id });
      noteRunEnded(run.id);
    }
    getStmts().deleteQaPlan.run(planId);
  })();
}

/** Delete every plan of a project, ending the runs that are still going first. */
export function deleteQaPlansOfProject(projectId: string): void {
  const db = getDb();
  db.transaction(() => {
    const active = db
      .prepare(
        `SELECT r.id FROM qa_runs r JOIN qa_plans p ON p.id = r.plan_id
          WHERE p.project_id = ? AND r.status IN ('queued','running')`,
      )
      .all(projectId) as Array<{ id: string }>;
    getStmts().deleteQaPlansByProject.run(projectId);
    for (const run of active) noteRunEnded(run.id);
  })();
}

export interface QaCaseInput {
  title: string;
  steps?: string;
  expected?: string;
  /** The screen it is tested at; the default size when left out. */
  screenSize?: QaScreenSize;
}

/** Append a case to a plan that is not approved yet. */
export function addQaCase(planId: string, input: QaCaseInput): QaCaseRow {
  return getDb().transaction(() => {
    const s = getStmts();
    if (requirePlan(planId).approved_at) {
      throw new QaStatusError('illegal_transition', 'The cases of an approved QA plan are fixed');
    }
    const id = randomUUID();
    const position = s.getNextQaCasePosition.get(planId)!.next;
    s.insertQaCase.run(id, planId, position, input.title, input.steps ?? '', input.expected ?? '');
    if (input.screenSize) s.setQaCaseScreenSize.run(input.screenSize, id);
    return s.getQaCase.get(id)!;
  })();
}

/**
 * Queue the next run and move the plan to in_progress. Refused on unapproved
 * plans and while a run is active.
 * `caseIds` limits a `failed_only` run to these cases of the plan.
 * `firstCaseIds` are tested before the others; otherwise the order is the plan's.
 */
export function startQaRun(
  planId: string,
  opts: {
    scope?: QaRunScope;
    caseIds?: readonly string[];
    firstCaseIds?: readonly string[];
    startedBy?: string | null;
  } = {},
): { plan: QaPlanRow; run: QaRunRow } {
  return getDb().transaction(() => {
    const s = getStmts();
    const plan = requirePlan(planId);
    if (!plan.approved_at) {
      throw new QaStatusError('not_approved', 'QA plan must be approved before it can run');
    }
    const active = activeRun(planId);
    if (active) {
      throw new QaStatusError(
        'run_active',
        `QA run ${active.iteration} is already ${active.status}`,
      );
    }
    const scope = opts.scope ?? 'full';
    const first = new Set(opts.firstCaseIds ?? []);
    const caseIds = qaRunScopeCaseIds(planId, scope)
      .filter((id) => !opts.caseIds || opts.caseIds.includes(id))
      .sort((a, b) => Number(first.has(b)) - Number(first.has(a)));
    if (caseIds.length === 0) {
      throw new QaStatusError(
        'nothing_to_rerun',
        'Every case already passed on its current version; start a full run instead',
      );
    }
    const runId = randomUUID();
    const iteration = s.getNextQaRunIteration.get(planId)!.next;
    s.insertQaRun.run(
      runId,
      planId,
      iteration,
      scope,
      plan.approval_seq,
      opts.startedBy ?? null,
      JSON.stringify(caseIds),
    );
    if (plan.status !== 'in_progress') s.setQaPlanStatus.run('in_progress', planId);
    return { plan: requirePlan(planId), run: requireRun(runId) };
  })();
}

/**
 * Case ids a new run of `scope` would cover, in case order. `failed_only`
 * picks every case whose latest verdict is missing, not `pass`, or recorded
 * against an older version of the case.
 */
export function qaRunScopeCaseIds(
  planId: string,
  scope: QaRunScope,
  beforeIteration?: number,
): string[] {
  const s = getStmts();
  const cases = s.listQaCasesByPlan.all(planId);
  if (scope === 'full') return cases.map((c) => c.id);
  const verdicts =
    beforeIteration === undefined
      ? s.listLatestQaVerdictsByPlan.all(planId)
      : (getDb()
          .prepare(
            `SELECT case_id, case_version, verdict FROM (
               SELECT r.case_id, r.case_version, r.verdict,
                      ROW_NUMBER() OVER (PARTITION BY r.case_id ORDER BY u.iteration DESC) AS rn
                 FROM qa_results r
                 JOIN qa_runs u ON u.id = r.run_id
                WHERE u.plan_id = ? AND u.status <> 'cancelled' AND u.iteration < ?
             ) WHERE rn = 1`,
          )
          .all(planId, beforeIteration) as Array<
          Pick<QaLatestVerdictRow, 'case_id' | 'case_version' | 'verdict'>
        >);
  const latest = new Map(verdicts.map((v) => [v.case_id, v]));
  return cases
    .filter((c) => {
      const v = latest.get(c.id);
      return v?.verdict !== 'pass' || v.case_version !== c.version;
    })
    .map((c) => c.id);
}

/**
 * The run's in-scope case ids. Rows from before scope was recorded have no
 * `case_ids`, so their scope is rebuilt as it would have been at queue time:
 * every case for `full`; for `failed_only`, the cases without a pass on their
 * current version in earlier runs (the case list is frozen while a run is
 * active, so current versions are the queue-time ones), plus any case the run
 * already has a result for. An empty rebuild falls back to every case, so a
 * legacy run never rejects all results.
 */
export function qaRunCaseIds(run: QaRunRow): string[] {
  if (run.case_ids !== null) {
    try {
      const v: unknown = JSON.parse(run.case_ids);
      if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    } catch {
      /* fall through to the derived scope */
    }
  }
  const s = getStmts();
  const cases = s.listQaCasesByPlan.all(run.plan_id);
  if (run.scope === 'full') return cases.map((c) => c.id);
  // Decide the empty-rebuild fallback before adding recorded results, so the
  // scope cannot shrink to the recorded subset once the first result lands.
  const rebuilt = qaRunScopeCaseIds(run.plan_id, 'failed_only', run.iteration);
  if (rebuilt.length === 0) return cases.map((c) => c.id);
  const scope = new Set(rebuilt);
  for (const r of s.listQaResultsByRun.all(run.id)) scope.add(r.case_id);
  return cases.filter((c) => scope.has(c.id)).map((c) => c.id);
}

/** The case being tested: the first one of the run's order without a result. */
export function currentQaRunCase(run: QaRunRow): QaCaseRow | undefined {
  const s = getStmts();
  const judged = new Set(s.listQaResultsByRun.all(run.id).map((r) => r.case_id));
  const next = qaRunCaseIds(run).find((id) => !judged.has(id));
  return next === undefined ? undefined : s.getQaCase.get(next);
}

/**
 * The browser has the screen of the case whose turn it is, so a case tested
 * before its turn was only tested at its own size when both have the same.
 * `blocked` needs no screen, and a case with a result can be judged again.
 */
function assertTestedAtItsScreen(run: QaRunRow, qaCase: QaCaseRow, verdict: QaVerdict): void {
  if (verdict === 'blocked') return;
  const current = currentQaRunCase(run);
  if (!current || current.id === qaCase.id) return;
  const [has, needs] = [current, qaCase].map((c) => qaScreenSizeOf(c.screen_size)) as [
    QaScreenSize,
    QaScreenSize,
  ];
  if (has === needs) return;
  const judged = getStmts().listQaResultsByRun.all(run.id);
  if (judged.some((r) => r.case_id === qaCase.id)) return;
  throw new QaStatusError(
    'wrong_screen_size',
    `This case has to be tested at ${qaScreenSizeLabel(needs)}, but the browser is at ${qaScreenSizeLabel(has)} for "${current.title}" (${current.id}). Test the cases in order: post that one first, then test this one.`,
    { currentCaseId: current.id },
  );
}

/**
 * queued -> running, when the executing session picks the run up. Already
 * running is a no-op, since the server begins a run when it seeds the session.
 */
export function markQaRunRunning(runId: string): QaRunRow {
  return getDb().transaction(() => {
    const run = requireRun(runId);
    if (run.status === 'running') return run;
    if (run.status !== 'queued') {
      throw new QaStatusError('illegal_transition', `Cannot start a ${run.status} QA run`);
    }
    getStmts().setQaRunStatus.run({ status: 'running', id: runId });
    return requireRun(runId);
  })();
}

/** Whether every in-scope case has a result, and whether all of them pass. */
function qaRunCoverage(run: QaRunRow): { covered: boolean; passed: boolean } {
  const scope = qaRunCaseIds(run);
  const verdicts = new Map(
    getStmts()
      .listQaResultsByRun.all(run.id)
      .map((r) => [r.case_id, r.verdict]),
  );
  const covered = scope.length > 0 && scope.every((id) => verdicts.has(id));
  return { covered, passed: covered && scope.every((id) => verdicts.get(id) === 'pass') };
}

/**
 * running -> passed | failed. Passed means every in-scope case has a result
 * and every one of them is `pass`; finishing early with cases missing fails.
 */
export function finishQaRun(runId: string): QaRunRow {
  return getDb().transaction(() => {
    const run = requireRun(runId);
    if (run.status !== 'running') {
      throw new QaStatusError('run_not_running', `Cannot finish a ${run.status} QA run`);
    }
    const { passed } = qaRunCoverage(run);
    getStmts().setQaRunStatus.run({ status: passed ? 'passed' : 'failed', id: runId });
    noteRunEnded(runId);
    return requireRun(runId);
  })();
}

/**
 * Finish a running run once every in-scope case has a result. Returns the
 * finished run, or null while cases are still missing (or the run is no
 * longer running).
 */
export function completeQaRunIfCovered(runId: string): QaRunRow | null {
  return getDb().transaction(() => {
    const run = requireRun(runId);
    if (run.status !== 'running') return null;
    const { covered, passed } = qaRunCoverage(run);
    if (!covered) return null;
    getStmts().setQaRunStatus.run({ status: passed ? 'passed' : 'failed', id: runId });
    noteRunEnded(runId);
    return requireRun(runId);
  })();
}

/** queued | running -> cancelled. */
export function cancelQaRun(runId: string): QaRunRow {
  return getDb().transaction(() => {
    const run = requireRun(runId);
    if (!ACTIVE_RUN_STATUSES.has(run.status)) {
      throw new QaStatusError('illegal_transition', `Cannot cancel a ${run.status} QA run`);
    }
    getStmts().setQaRunStatus.run({ status: 'cancelled', id: runId });
    noteRunEnded(runId);
    return requireRun(runId);
  })();
}

/**
 * Ids from `ids` that are not artifacts of `sessionId`. A run's screenshots
 * must come from its own session: the plan detail opens them through that
 * session's artifact routes, and an id from any other session would either
 * not resolve or expose a document the run never produced.
 */
export function unownedQaArtifactIds(ids: string[], sessionId: string | null): string[] {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  if (!sessionId) return unique;
  const owned = new Set(
    (
      getDb()
        .prepare(
          `SELECT id FROM artifacts WHERE session_id = ? AND id IN (${unique.map(() => '?').join(',')})`,
        )
        .all(sessionId, ...unique) as Array<{ id: string }>
    ).map((r) => r.id),
  );
  return unique.filter((id) => !owned.has(id));
}

export interface QaResultInput {
  verdict: QaVerdict;
  actual?: string;
  notes?: string;
  /** Only with `blocked`. */
  blockedReason?: QaBlockedReason;
  /** Which records are missing; required with `missing_test_data`. */
  missingData?: string;
  /** The test account that was tried; required with `login_refused` and `login_broken`. */
  accountId?: string;
  /** With `login_refused`: the other accounts that could do the case. */
  otherAccountIds?: string[];
  screenshotArtifactIds?: string[];
}

/** What the result says is missing, or null when that is not why it is blocked. */
export function qaMissingData(r: Pick<QaResultRow, 'verdict' | 'missing_data'>): string | null {
  return r.verdict === 'blocked' ? r.missing_data : null;
}

/** The description to store. Throws when the reason and the rest do not fit together. */
function checkedMissingData(run: QaRunRow, input: QaResultInput): string | null {
  const missing = input.missingData?.trim() ?? '';
  const refuse = (message: string): never => {
    throw new QaStatusError('invalid_blocked_reason', message);
  };
  if (input.blockedReason !== 'missing_test_data') {
    return missing ? refuse('missingData needs blockedReason missing_test_data') : null;
  }
  if (input.verdict !== 'blocked') return refuse('blockedReason only goes with verdict blocked');
  if (nobodySignedIn(run.id)) {
    return refuse(
      'No account could sign in during this run, so this is not about data: use login_refused with the account',
    );
  }
  return (
    missing ||
    refuse(
      'missing_test_data needs missingData: which records are missing, in what state, and for which user',
    )
  );
}

/** The login that kept QA from the case. Throws when the report does not hold. */
function loginBlockOf(
  run: QaRunRow,
  input: QaResultInput,
  allRemaining: boolean,
): QaLoginBlock | null {
  const { blockedReason: reason, accountId, otherAccountIds } = input;
  const refuse = (message: string): never => {
    throw new QaStatusError('invalid_blocked_reason', message);
  };
  if (otherAccountIds?.length && reason !== 'login_refused') {
    return refuse('otherAccountIds goes with login_refused');
  }
  if (reason !== 'login_refused' && reason !== 'login_broken') {
    return accountId ? refuse('accountId goes with login_refused or login_broken') : null;
  }
  if (input.verdict !== 'blocked') return refuse('blockedReason only goes with verdict blocked');
  return checkedLoginBlock(run, { reason, accountId, otherAccountIds, allRemaining });
}

/**
 * Record or replace a verdict while the run is running. Finished and
 * cancelled runs are immutable.
 *
 * A case blocked by a broken login is stored as `fail` where a login worked
 * before (`brokenLoginVerdict`), so everything after this treats it as one.
 */
export function recordQaResult(
  runId: string,
  caseId: string,
  input: QaResultInput,
  /** One of several recorded together by `recordRemainingQaResults`. */
  allRemaining = false,
): QaResultRow {
  return getDb().transaction(() => {
    const s = getStmts();
    const run = requireRun(runId);
    const qaCase = s.getQaCase.get(caseId);
    if (!qaCase || qaCase.plan_id !== run.plan_id) {
      throw new QaStatusError('not_found', `QA case ${caseId} not found in this plan`);
    }
    if (run.status !== 'running') {
      throw new QaStatusError('run_not_running', `QA run ${run.iteration} is ${run.status}`);
    }
    if (!qaRunCaseIds(run).includes(caseId)) {
      throw new QaStatusError('out_of_scope', `QA case ${caseId} is not in this run's scope`);
    }
    const plan = requirePlan(run.plan_id);
    assertTestedAtItsScreen(run, qaCase, input.verdict);
    const missingData = checkedMissingData(run, input);
    const login = loginBlockOf(run, input, allRemaining);
    const verdict =
      login?.reason === 'login_broken'
        ? brokenLoginVerdict(qaLoginWorkedBefore(plan.project_id))
        : input.verdict;
    // The agent never sees a password, but a page can show one. The answers of a
    // readiness check are JSON and redacted where they are read.
    const secrets = plan.kind === 'readiness' ? [] : loadQaProjectPasswords(plan.project_id);
    const clean = (text: string) => redactQaSecrets(text, secrets);
    const actual = [login?.reason === 'login_broken' ? login.detail : '', input.actual ?? '']
      .filter(Boolean)
      .join(' ');
    const screenshots = [...new Set(input.screenshotArtifactIds ?? [])];
    const unowned = unownedQaArtifactIds(screenshots, run.session_id);
    if (unowned.length > 0) {
      throw new QaStatusError(
        'artifact_not_owned',
        `Screenshot artifact(s) not uploaded by this run's session: ${unowned.join(', ')}`,
        { artifactIds: unowned },
      );
    }
    s.upsertQaResult.run(
      randomUUID(),
      runId,
      caseId,
      verdict,
      clean(actual),
      clean(input.notes ?? ''),
      JSON.stringify(screenshots),
      missingData && clean(missingData),
    );
    getDb()
      .prepare('UPDATE qa_results SET login_block = ? WHERE run_id = ? AND case_id = ?')
      .run(login && verdict === 'blocked' ? JSON.stringify(login) : null, runId, caseId);
    return s.listQaResultsByRun.all(runId).find((r) => r.case_id === caseId)!;
  })();
}

/**
 * Record `caseId` and every other in-scope case without a result as blocked by
 * the same login, in one step. Only when the login fails for every account that
 * was tried, so a run does not repeat the same failure case by case.
 */
export function recordRemainingQaResults(
  runId: string,
  caseId: string,
  input: QaResultInput,
): string[] {
  return getDb().transaction(() => {
    const run = requireRun(runId);
    if (input.blockedReason !== 'login_refused' && input.blockedReason !== 'login_broken') {
      throw new QaStatusError(
        'invalid_blocked_reason',
        'allRemaining only goes with blockedReason login_refused or login_broken',
      );
    }
    const has = new Set(
      getStmts()
        .listQaResultsByRun.all(runId)
        .map((r) => r.case_id),
    );
    const rest = qaRunCaseIds(run).filter((id) => id !== caseId && !has.has(id));
    const ids = [caseId, ...rest];
    for (const id of ids) recordQaResult(runId, id, input, true);
    return ids;
  })();
}
