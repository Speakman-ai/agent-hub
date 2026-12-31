/**
 * The rows a finished Finalize QA round leaves, for the fixtures that seed one:
 * the Finalize run, its environment, the plan and the round itself. Nothing is
 * started. Results go in between through the functions a real run uses.
 */
import { randomUUID } from 'crypto';
import {
  finalizeQaRoundText,
  type FinalizeQaFollowUp,
  type FinalizeQaProgress,
} from '../../shared/utils/finalizeQaProgress.js';
import type { FinalizeQaCaseOrigin, FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import type { QaScreenSize } from '../../shared/utils/qaScreenSize.js';
import { currentDbHandle } from '../db.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import type { QaDispute } from '../finalize/qa-dispute.js';
import { saveFinalizeQaRound } from '../finalize/qa-history.js';
import { writeFinalizeQaOutcome } from '../finalize/qa-outcome.js';
import { loadFinalizeQaProgress } from '../finalize/qa-progress.js';
import { judgeQaCase, judgeQaRound, type QaStop } from '../finalize/qa-verdict-policy.js';
import { getActiveOrgId } from '../orgs.js';
import { qaLoginBlock } from '../qa-logins.js';
import {
  addQaCase,
  approveQaPlan,
  qaMissingData,
  qaRunCaseIds,
  type QaPlanApprover,
} from '../qa-status.js';
import type { FinalizeRunRow, QaCaseRow } from '../types.js';

export const MINUTE = 60_000;

/** The Finalize run a fixture round belongs to. */
export interface FixtureRun {
  id: string;
  projectId: string;
  sessionId: string;
  ownerId: string | null;
  headSha: string;
}

export interface FixtureCase {
  title: string;
  steps: string;
  expected: string;
  covers?: string;
  screenSize?: QaScreenSize;
  /** Left out: written for the diff. */
  origin?: FinalizeQaCaseOrigin;
}

export const sqlTime = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

/**
 * Ended by a person after QA: a pushed or parked run would lock the session or
 * be picked up by automation.
 */
export function insertFixtureRun(
  opts: Omit<FixtureRun, 'id'> & {
    branch: string;
    startedAt: number;
    endedAt: number;
    /** Started by the session's automation, not by a person. */
    automated?: boolean;
  },
): FixtureRun {
  const { db, stmts: s } = currentDbHandle();
  const { projectId, sessionId, ownerId, headSha } = opts;
  const id = randomUUID();
  // A session can have several cards: the one it is named after.
  const card = db
    .prepare(
      `SELECT c.id FROM kanban_cards c JOIN sessions s ON s.id = c.session_id
        WHERE s.id = ? ORDER BY c.title LIKE s.name || '%' DESC LIMIT 1`,
    )
    .get(sessionId) as { id: string } | undefined;
  s.insertFinalizeRun.run(
    ...([id, card?.id ?? '', sessionId, projectId, opts.branch, headSha, id] as const),
    ...([
      'cancelled',
      'qa',
      opts.automated ? 'agent_block' : 'ui_button',
      null,
      ownerId ?? '',
      'Agent Hub Dev',
    ] as const),
    ...(['dev@agent-hub.invalid', null, opts.startedAt, 'full'] as const),
  );
  db.prepare('UPDATE finalize_runs SET ended_at = ?, failure_reason = ? WHERE id = ?').run(
    opts.endedAt,
    'Stopped by a person.',
    id,
  );
  return { id, projectId, sessionId, ownerId, headSha };
}

/** An environment that came up in two minutes and is gone. */
export function insertFixtureEnvironment(
  run: FixtureRun,
  opts: { attempt: number; bootedAt: number; endedAt: number },
): string {
  const { db } = currentDbHandle();
  const id = randomUUID();
  const store = createQaEnvironmentStore(db);
  store.insert({
    id,
    runId: run.id,
    sessionId: run.sessionId,
    projectId: run.projectId,
    orgId: getActiveOrgId(),
    headSha: run.headSha,
    attempt: opts.attempt,
    source: 'dev_server',
    runnerKind: 'local',
    runnerRef: `fixture-${id}`,
    waitingReason: null,
    deadlineAt: opts.endedAt,
    createdAt: opts.bootedAt,
  });
  db.prepare('UPDATE finalize_qa_environments SET launched_at = ? WHERE id = ?').run(
    opts.bootedAt,
    id,
  );
  store.appendLog(id, ['==> Build', 'Built in 41s', '==> Start', 'Listening on 3051']);
  store.markReady(id, { host: '127.0.0.1', port: 9 }, opts.bootedAt + 2 * MINUTE);
  store.end({ id, status: 'stopped', detail: null, reason: 'qa_finished', now: opts.endedAt });
  // There never was a container, so there is nothing to remove.
  store.cleanupDone(id, opts.endedAt);
  return id;
}

/** The approved cases of the run: from the QA agent, or with `approvedBy` from before the build. */
export function insertFixturePlan(
  run: FixtureRun,
  opts: {
    title: string;
    goal: string;
    cases: readonly FixtureCase[];
    approvedBy?: QaPlanApprover;
  },
): { id: string; cases: QaCaseRow[] } {
  const { db, stmts: s } = currentDbHandle();
  const id = randomUUID();
  s.insertQaPlan.run(
    ...([id, run.projectId, 'finalize', `Finalize QA: ${opts.title}`, opts.goal] as const),
    ...([null, run.ownerId] as const),
  );
  const cases = opts.cases.map(({ covers, origin = 'diff', ...input }) => {
    const added = addQaCase(id, input);
    db.prepare('UPDATE qa_cases SET covers = ?, origin = ? WHERE id = ?').run(
      covers ?? null,
      origin,
      added.id,
    );
    return added;
  });
  approveQaPlan(id, opts.approvedBy);
  db.prepare(
    `INSERT INTO finalize_qa_plans
       (family_run_id, project_id, session_id, status, source, plan_id, head_sha)
     VALUES (?, ?, ?, 'plan', ?, ?, ?)`,
  ).run(
    run.id,
    run.projectId,
    run.sessionId,
    opts.approvedBy ? 'card_plan' : 'agent',
    id,
    run.headSha,
  );
  return { id, cases };
}

/** The CI checks of a round, which QA waits for. */
export function insertFixtureChecks(run: FixtureRun, round: number, endedAt: number): void {
  currentDbHandle().stmts.upsertFinalizeRunJobAttempt.run(
    ...([run.id, 'test', '', round, 'passed', 0, run.headSha, endedAt] as const),
  );
}

/** Judge the QA runs of one environment and keep the round, in the timeline too if asked. */
export function finishFixtureRound(
  run: FixtureRun,
  opts: {
    plan: { id: string; cases: QaCaseRow[] };
    environmentId: string;
    /** The first try, and the second when cases failed. */
    qaRunIds: string[];
    round: number;
    fixRounds: number;
    endedAt: number;
    followUp: FinalizeQaFollowUp;
    inTimeline?: boolean;
    /** What the agent disputed after the round before, by case id. */
    disputes?: ReadonlyMap<string, QaDispute>;
    /** This commit was tested before, and only a dispute followed. */
    retest?: boolean;
    /** Why QA ended before it was through. */
    stop?: QaStop;
  },
): FinalizeQaOutcome {
  const { stmts: s } = currentDbHandle();
  const { plan, environmentId, qaRunIds, round, fixRounds, endedAt } = opts;
  const tries = qaRunIds.map((id) => ({
    id,
    scope: qaRunCaseIds(s.getQaRun.get(id)!),
    results: new Map(s.listQaResultsByRun.all(id).map((r) => [r.case_id, r])),
  }));
  const judged = plan.cases.map((c, i) =>
    judgeQaCase(
      {
        caseId: c.id,
        number: i + 1,
        title: c.title,
        dispute: opts.disputes?.get(c.id),
        attempts: tries
          .filter((t) => t.scope.includes(c.id))
          .map((t) => {
            const r = t.results.get(c.id);
            return {
              qaRunId: t.id,
              verdict: r?.verdict ?? null,
              actual: r?.actual ?? '',
              missingData: r ? qaMissingData(r) : null,
              login: r ? qaLoginBlock(r) : null,
            };
          }),
      },
      run.headSha,
    ),
  );
  const outcome: FinalizeQaOutcome = {
    ...judgeQaRound(judged, opts.stop),
    mode: 'advisory',
    headSha: run.headSha,
    testedHeadSha: run.headSha,
    testedBaseSha: null,
    planId: plan.id,
    qaRunId: qaRunIds[0]!,
    recheckQaRunId: qaRunIds[1] ?? null,
    environmentId,
    cases: judged.map(
      ({ actual: _actual, missingData: _missing, login: _login, ...stored }) => stored,
    ),
    round,
    fixRounds,
    recordedAt: endedAt,
  };
  keepFixtureRound(run, outcome, opts.followUp, opts.inTimeline, opts.retest);
  return outcome;
}

/** Store an outcome and its round. */
export function keepFixtureRound(
  run: FixtureRun,
  outcome: FinalizeQaOutcome,
  followUp: FinalizeQaFollowUp,
  inTimeline = false,
  retest = false,
): void {
  const org = currentDbHandle();
  writeFinalizeQaOutcome(org.db, run.id, outcome);
  const stored = loadFinalizeQaProgress(
    org,
    org.stmts.getFinalizeRun.get(run.id) as FinalizeRunRow,
  );
  if (!stored) throw new Error('Preview fixture: the QA round has no progress');
  const progress: FinalizeQaProgress = { ...stored, followUp, ...(retest ? { retest } : {}) };
  saveFinalizeQaRound(org, progress);
  if (!inTimeline) return;
  org.stmts.addMessageWithCreatedAt.run(
    ...([randomUUID(), run.sessionId, 'system', finalizeQaRoundText(progress)] as const),
    ...([null, null, null] as const),
    JSON.stringify({ kind: 'finalize_qa_round', runId: run.id, round: outcome.round, progress }),
    ...([null, null, null, sqlTime(outcome.recordedAt)] as const),
  );
}
