/**
 * What approved Finalize runs leave behind when main moves under them, in
 * sessions of the fixture's dev agent: one run waiting for another to land
 * first, three in a landing line of their own (collisions.ts), two more in another line
 * that an Orchestrate chat started, one that asked for test data while its checks run, and one round-2 "Rebase" block per way a round can re-run. The blocks
 * go through the timeline writers and the drift policy a run uses, so they say
 * what a run says.
 */
import {
  decideBaseDriftAction,
  fastFallbackNote,
  resolveBaseDriftPolicy,
} from '../finalize/base-drift-policy.js';
import { evaluateBaseDrift } from '../finalize/base-drift.js';
import {
  annotateFinalizeRebaseReusedJobs,
  writeFinalizeRebaseResultTimeline,
  writeFinalizeReviewRoundTimeline,
  type FinalizeRebaseResultArgs,
} from '../finalize/timeline-message.js';
import { dispatchFixMessage } from '../finalize/fix-dispatch.js';
import { writeFinalizeQaOutcome } from '../finalize/qa-outcome.js';
import { getDb, getStmts } from '../db.js';
import type { BroadcastFn, SessionRow } from '../types.js';
import { seedFixtureCleanMerge } from './clean-merge.js';
import { seedFixtureLandingLine, seedFixtureMovedPastPulls } from './collisions.js';
import { seedFixtureRebaseConflict } from './rebase-conflict.js';
import { seedFixtureDiskFull, seedFixtureDiskWait } from './disk-full.js';
import {
  seedFixtureRunningScheduledCheck,
  seedFixtureScheduledCheck,
  seedFixtureScheduledCheckOnPull,
} from './scheduled-checks.js';
import { seedFixtureDisputedRuns } from './disputed-review.js';
import { seedFixtureQaReviewFindings } from './qa-review-findings.js';
import { seedFixtureFirstJobs } from './first-jobs.js';
import { seedFixtureRefusedReview } from './refused-review.js';
import { insertFixturePlan } from './qa-rows.js';
import { fixtureAgentId, type HubRequest } from './seed.js';

const WAITING = 'Show board filters in the URL';
const AHEAD = 'Paginate the board activity log';
/** Its QA cases were drafted, and one lacks data. Its checks never end. */
const ASKED_FOR_DATA = 'Show who archived a card';
/** In the order they joined the line. */
const LINE = [
  'Raise the card limit per column',
  'Fit one more card per column',
  'Fit two more cards per column',
];
/** An Orchestrate chat and the sessions it started, in the order they joined their line. */
const ORCHESTRATE_CHAT = 'Coordinate the title limits';
const WORKERS = ['Limit card titles to 60 characters', 'Limit epic names to 60 characters'];
const RUN_SHA = 'a1b2'.repeat(10);
/** The policy the notes below are written under. */
const BASE_DRIFT = { mode: 'fast' } as const;

/** The fallback note a run writes when main and the branch conflict in `files`. */
function fallbackNote(files: string[]): string {
  const policy = resolveBaseDriftPolicy(BASE_DRIFT);
  const outcome = evaluateBaseDrift(
    {
      ...{ validatedBaseSha: 'before', currentBaseSha: 'after' },
      ...{ basePaths: files, branchPaths: files },
    },
    { hazardPaths: policy.hazardPaths, merge: { kind: 'conflict', files } },
  );
  const action = outcome.kind === 'stale' && decideBaseDriftAction(outcome, policy);
  if (!action || action.kind !== 'rerun_full' || !action.fastFallbackNote) {
    throw new Error('Preview fixture: expected drift that re-runs every job');
  }
  return action.fastFallbackNote;
}

/** Round 2 of each session, by session name. */
const ROUNDS: Record<string, Partial<FinalizeRebaseResultArgs>> = {
  'Add a feature map entry for card templates': {
    reusedJobs: ['build', 'lint'],
    approvalKept: true,
  },
  'Log slow requests at startup': {
    fullRerunNote: fallbackNote(['server/index.ts']),
  },
  'Share the date formatter with mobile': {
    fullRerunNote: fallbackNote(['shared/utils/dates.ts', 'shared/utils/time.ts']),
  },
  'Rename the wiki sidebar labels': {
    conflict: true,
    fullRerunNote: fastFallbackNote("this branch's own changes are not the same after the rebase"),
  },
  'Group reminders by day': {
    reloopReason: 'test_data_only',
    reusedJobs: ['build', 'test'],
  },
};

/** Safe on every boot: blocks are written once, and the wait a restart ended is put back. */
export async function seedFixtureLandingRuns(opts: {
  request: HubRequest;
  projectId: string;
  broadcast?: BroadcastFn;
}): Promise<void> {
  const { request, projectId, broadcast = () => {} } = opts;
  const db = getDb();
  const stmts = getStmts();
  const timeline = { stmts, broadcast: () => {} };

  const res = await request('PATCH', `/api/projects/${encodeURIComponent(projectId)}`, {
    json: { baseDrift: { mode: 'full' }, branchProtection: { requiredChecks: true } },
  });
  if (res.status !== 200) throw new Error(`Preview fixture: merge settings: ${res.status}`);

  const sessionNamed = (name: string): SessionRow => {
    const row = db
      .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), name) as SessionRow | undefined;
    if (!row) throw new Error(`Preview fixture: no session "${name}"`);
    return row;
  };

  for (const [i, [name, round2]] of Object.entries(ROUNDS).entries()) {
    const { id: sessionId } = sessionNamed(name);
    const written = db
      .prepare("SELECT 1 FROM messages WHERE session_id = ? AND role = 'system'")
      .get(sessionId);
    if (written) continue;
    const runId = `preview-fixture-rebase-${i + 1}`;
    const sha = (round: number) => `${i + 1}${round}c7`.repeat(10);
    const review = (round: number) =>
      writeFinalizeReviewRoundTimeline(timeline, {
        sessionId,
        runId,
        round,
        verdict: 'approved',
        threads: [],
      });
    writeFinalizeRebaseResultTimeline(timeline, {
      sessionId,
      runId,
      round: 1,
      ok: true,
      headSha: sha(1),
    });
    review(1);
    const rebase: FinalizeRebaseResultArgs = {
      sessionId,
      runId,
      round: 2,
      ok: true,
      headSha: sha(2),
      reloopReason: 'base_branch_moved',
      ...round2,
    };
    const messageId = writeFinalizeRebaseResultTimeline(timeline, rebase);
    if (messageId && round2.reusedJobs) {
      annotateFinalizeRebaseReusedJobs(timeline, {
        messageId,
        rebase,
        reusedJobs: round2.reusedJobs,
      });
    }
    if (!round2.approvalKept) review(2);
  }

  const startRun = (
    name: string,
    key: string,
    minutesAgo: number,
    buildState: 'passed' | 'running',
  ): string => {
    const session = sessionNamed(name);
    const runId = `preview-fixture-${projectId}-${key}`;
    const startedAt = Date.now() - minutesAgo * 60_000;
    // The boot sweep ends every active run, so the run starts over each time.
    for (const table of ['finalize_run_steps', 'finalize_run_jobs']) {
      db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
    }
    db.prepare('DELETE FROM finalize_runs WHERE id = ?').run(runId);
    stmts.updateSessionFinalizeAutomation.run('push', session.id);
    stmts.insertFinalizeRun.run(
      runId,
      // No card: after a restart the Hub re-runs interrupted runs that have one.
      '',
      session.id,
      projectId,
      `fixture/${runId}`,
      RUN_SHA,
      runId,
      'running',
      'tasks',
      'agent_block',
      null,
      session.owner_user_id ?? 'preview-fixture',
      'Agent Hub Dev',
      'dev@agent-hub.invalid',
      null,
      startedAt,
      'full',
    );
    stmts.updateFinalizeRunLoopRound.run(1, runId);
    stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
    for (const [i, job] of ['lint', 'build'].entries()) {
      const state = job === 'build' ? buildState : 'passed';
      const ended = state === 'passed' ? startedAt + 120_000 : null;
      const exitCode = state === 'passed' ? 0 : null;
      stmts.upsertFinalizeRunJob.run(runId, job, '', state, exitCode, startedAt, ended, null);
      stmts.upsertFinalizeRunStep.run(
        runId,
        i + 1,
        `${job} / Run`,
        state,
        exitCode,
        startedAt,
        ended,
        job,
        '',
      );
    }
    return runId;
  };

  // QA prepares next to the checks. The checks never end here, so it stays so.
  const preparing = (runId: string): void => {
    writeFinalizeQaOutcome(db, runId, {
      ...{ status: 'not_verified', mode: 'advisory', reasonCode: 'in_progress', round: 1 },
      ...{ headSha: RUN_SHA, testedHeadSha: RUN_SHA, testedBaseSha: null },
      ...{ reason: 'QA has not finished.', planId: null, qaRunId: null, environmentId: null },
      recordedAt: Date.now(),
    });
  };
  preparing(startRun(AHEAD, 'ahead', 12, 'running'));

  const asking = sessionNamed(ASKED_FOR_DATA);
  const askingRunId = startRun(ASKED_FOR_DATA, 'asks-for-data', 6, 'running');
  preparing(askingRunId);
  const asked = db
    .prepare("SELECT 1 FROM messages WHERE session_id = ? AND role = 'system'")
    .get(asking.id);
  if (!asked) {
    const lacking = {
      title: 'An archived card names who archived it',
      steps:
        '1. This needs a card that another member archived last month.\n2. Open the board and show archived cards.\n3. Open that card.',
      expected: 'Below the title the card shows the name of the member and the date.',
    };
    insertFixturePlan(
      {
        ...{ id: askingRunId, projectId, sessionId: asking.id, headSha: RUN_SHA },
        ownerId: asking.owner_user_id ?? null,
      },
      { title: ASKED_FOR_DATA, goal: '', cases: [lacking] },
    );
    // Sent like a run does. The agent's turn is over at once, without a commit.
    await dispatchFixMessage(
      {
        stmts,
        broadcast: () => {},
        turnEnd: {
          subscribe: (_sessionId, onTurnEnd) => {
            onTurnEnd('turn_ended');
            return () => {};
          },
        },
        log: () => {},
      },
      {
        ...{ runId: askingRunId, sessionId: asking.id, projectId, cardId: '' },
        triggerSource: 'agent_block',
        trigger: {
          testData: {
            headSha: RUN_SHA,
            cases: [
              {
                ...{ number: 1, title: lacking.title, steps: lacking.steps },
                missingData: 'A card that a member other than the Owner archived last month.',
              },
            ],
            source: {
              kind: 'preview',
              compose: 'docker-compose.preview.yml',
              steps: [{ name: 'load test data', run: 'npm run seed' }],
            },
            projectId,
          },
        },
      },
    );
  }
  stmts.updateFinalizeRunPhaseDetail.run(
    JSON.stringify({
      kind: 'waiting_for_landing_turn',
      runsAhead: 1,
      since: new Date(Date.now() - 4 * 60_000).toISOString(),
    }),
    startRun(WAITING, 'waiting', 9, 'passed'),
  );

  const chat = sessionNamed(ORCHESTRATE_CHAT);
  stmts.updateSessionMode.run('orchestrate', chat.id);
  for (const name of WORKERS) {
    db.prepare('UPDATE sessions SET spawned_from_session_id = ? WHERE id = ?').run(
      chat.id,
      sessionNamed(name).id,
    );
  }

  const lines = { line: LINE, workers: WORKERS };
  for (const [key, names] of Object.entries(lines)) {
    const runIds = names.map((name, i) => {
      const runId = startRun(name, `${key}-${i + 1}`, 8 - i, 'passed');
      // The last one joins the line straight from QA.
      if (i === names.length - 1) stmts.updateFinalizeRunPhase.run('qa', 'running', runId);
      return runId;
    });
    await seedFixtureLandingLine({ line: `${projectId}/${key}`, runIds, broadcast });
  }
  await seedFixtureMovedPastPulls({ request, projectId });
  await seedFixtureRebaseConflict({ request, projectId });
  await seedFixtureRefusedReview(projectId);
  await seedFixtureDiskFull(projectId);
  await seedFixtureDiskWait(projectId);
  await seedFixtureFirstJobs(projectId);
  await seedFixtureQaReviewFindings(projectId);
  await seedFixtureScheduledCheck(projectId);
  seedFixtureRunningScheduledCheck(projectId);
  await seedFixtureScheduledCheckOnPull({ request, projectId });
  await seedFixtureCleanMerge({ request, projectId });
  await seedFixtureDisputedRuns({ request, projectId });
}
