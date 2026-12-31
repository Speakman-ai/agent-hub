/**
 * What the QA page of the fixture project shows, with a video and screenshots
 * where QA opened a browser:
 *
 *   - "Keep card order after a drag": failed on both tries, fixed, then passed.
 *     Its rounds are in the session's timeline too;
 *   - "Share the date formatter with mobile": passed at once;
 *   - "Rename a column in place": failed, the agent disputed that, and QA dropped
 *     the finding;
 *   - "Sort cards by due date": passed, and marked "QA missed this";
 *   - three changes in a row for which QA itself was broken, one whose machine
 *     was lost and one that ran out of time;
 *   - "Paginate the board activity log": test data was missing;
 *   - "Log slow requests at startup": nothing to test;
 *   - a change whose session is gone, which passed;
 *   - older changes for which QA was skipped, enough to load in several pages;
 *   - a hand-written plan, for a link to one (`REMOVED_PLAN_ID`).
 *
 * A run whose test account was refused is in qa-logins.ts, one in progress in
 * landing-runs.ts.
 * Results go through the QA status functions. The videos are clips from `media/`,
 * because the preview image has no browser to record. The hand-written plan comes
 * last: does nothing when it is there, and otherwise first removes what a start
 * that was interrupted left.
 */
import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { FINALIZE_QA_SKIP_MESSAGES } from '../../shared/utils/finalizeQa.js';
import { summarizeFinalizeQa } from '../../shared/utils/finalizeQaProgress.js';
import { buildArtifactKey, getArtifactStore } from '../artifacts/artifact-store.js';
import { saveSessionArtifact } from '../artifacts/save-session-artifact.js';
import config from '../config.js';
import { qaScreenSizeOf } from '../../shared/utils/qaScreenSize.js';
import { currentDbHandle, type DbHandle } from '../db.js';
import { listDeferredParts } from '../finalize/deferred-parts.js';
import { recordQaFix } from '../finalize/metrics.js';
import { describeQaFix } from '../finalize/qa-fix-files.js';
import { markQaMiss } from '../finalize/qa-history.js';
import { writeFinalizeQaOutcome } from '../finalize/qa-outcome.js';
import { runReviewerDispatch } from '../finalize/reviewer-dispatch.js';
import { collectFinalizeReviewRounds } from '../finalize/run-summary-data.js';
import {
  insertVideo,
  insertVideoPart,
  updateVideo,
  updateVideoPart,
} from '../qa-run-video-store.js';
import type { QaRunVideoEvents } from '../qa-run-video-timeline.js';
import {
  completeQaRunIfCovered,
  deleteQaPlan,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from '../qa-status.js';
import type { KanbanCardRow, MessageRow, Project, SessionRow } from '../types.js';
import {
  finishFixtureRound,
  insertFixtureChecks,
  insertFixtureEnvironment,
  insertFixturePlan,
  insertFixtureRun,
  keepFixtureRound,
  MINUTE,
  sqlTime,
  type FixtureRun,
} from './qa-rows.js';
import { seedFixtureOldQaData } from './old-qa-data.js';
import { fixtureAgentId } from './seed.js';

/** Of a plan of the removed QA module: `/projects/<id>/qa?plan=<this>`. */
export const REMOVED_PLAN_ID = 'fixture-hand-written-plan';

const ORDER_SESSION = 'Keep card order after a drag';
const HEAD_SHA = 'f1c7'.repeat(10);
/** What QA failed before HEAD_SHA fixed it. */
const BROKEN_SHA = 'b20c'.repeat(10);
const CASES = [
  {
    title: 'Move a card to another column',
    steps: 'Drag "Fix login" to Review',
    expected: 'It is in Review',
  },
  {
    title: 'Drop a card between two others',
    steps: 'Drop it second, then reload',
    expected: 'It is still second',
    screenSize: 'tablet',
  },
] as const;

/** `media/<name>.webm` and `.png`, one case each, made by record-qa-media.ts. */
const QA_CLIPS = {
  'pass-desktop': { durationMs: 8480, width: 960, height: 540 },
  'fail-desktop': { durationMs: 9440, width: 960, height: 540 },
  'pass-tablet': { durationMs: 9440, width: 744, height: 1133 },
  'fail-tablet': { durationMs: 9440, width: 744, height: 1133 },
} as const;
/** When the browser did something in a clip: it opens the board, then drags. */
const CLIP_ACTIONS = [
  [0, 400],
  [5800, 6400],
] as const;
const MEDIA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'media');

/** More than two pages of the QA page's list with "Everything" chosen. */
const SKIPPED_RUNS = 65;

type Verdict = 'pass' | 'fail' | { missingData: string };

export async function seedFixtureQaVideos(opts: { projectId: string }): Promise<boolean> {
  const { projectId } = opts;
  const org = currentDbHandle();
  const { db, stmts: s } = org;
  // On this machine: a preview must not fill the bucket of the Hub beside it.
  const local = { ...config, artifactsBucket: null };
  if (s.getQaPlan.get(REMOVED_PLAN_ID)) return false;
  const agentId = fixtureAgentId(projectId, 'dev');
  const sessionNamed = (name: string): SessionRow => {
    const row = db
      .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
      .get(agentId, name) as SessionRow | undefined;
    if (!row) throw new Error(`no session "${name}"`);
    return row;
  };
  const ordering = sessionNamed(ORDER_SESSION);
  const owner = ordering.owner_user_id ?? null;
  const now = Date.now();

  removeInterrupted(org, projectId);

  /** One QA run that ended at `endedAt`, with a file of its video for each case. */
  const test = async (
    { id: planId, cases }: ReturnType<typeof insertFixturePlan>,
    run: FixtureRun,
    environmentId: string,
    endedAt: number,
    verdicts: Verdict[],
    only?: string[],
  ): Promise<string> => {
    const { run: row } = startQaRun(planId, {
      scope: only ? 'failed_only' : 'full',
      startedBy: owner,
    });
    const qaSession = randomUUID();
    s.createSession.run(
      ...([qaSession, agentId, '[QA] Finalize', 'claude-code', ordering.model, 0, 0, 1] as const),
    );
    db.prepare('UPDATE sessions SET owner_user_id = ?, hidden = 1 WHERE id = ?').run(
      owner,
      qaSession,
    );
    s.setQaRunSession.run(qaSession, row.id);
    s.setQaRunFinalizeEnvironment.run(environmentId, run.headSha, row.id);
    markQaRunRunning(row.id);

    const tested = cases.filter((c) => !only || only.includes(c.id));
    const clips = tested.map((c, i) => {
      const screen = qaScreenSizeOf(c.screen_size) === 'tablet' ? 'tablet' : 'desktop';
      return `${verdicts[i] === 'fail' ? 'fail' : 'pass'}-${screen}` as const;
    });
    const startedAt = endedAt - clips.reduce((ms, c) => ms + QA_CLIPS[c].durationMs, 0);
    insertVideo(org, {
      ...{ run_id: row.id, plan_id: planId, project_id: projectId, session_id: qaSession },
      created_at: startedAt,
    });
    const events: QaRunVideoEvents = { actions: [], verdicts: [] };
    let at = startedAt;
    for (const [i, c] of tested.entries()) {
      const verdict = verdicts[i]!;
      const clip = clips[i]!;
      const { id: shot } = await saveSessionArtifact(
        { stmts: s, broadcast: () => {}, config: local },
        {
          ...{ sessionId: qaSession, filename: 'after.png', contentType: 'image/png' },
          ...{ body: await readFile(path.join(MEDIA, `${clip}.png`)), createdBy: null },
        },
      );
      if (typeof verdict === 'object') {
        recordQaResult(row.id, c.id, {
          verdict: 'blocked',
          blockedReason: 'missing_test_data',
          missingData: verdict.missingData,
          actual: 'The log shows three entries, so there is no second page to open.',
          screenshotArtifactIds: [shot],
        });
      } else {
        recordQaResult(row.id, c.id, {
          verdict,
          actual: verdict === 'pass' ? 'As expected.' : 'After a reload the card is last.',
          screenshotArtifactIds: [shot],
        });
      }

      const { durationMs, ...size } = QA_CLIPS[clip];
      const video = await readFile(path.join(MEDIA, `${clip}.webm`));
      const key = buildArtifactKey(qaSession, `qa-video-${row.id}-${i}`);
      await getArtifactStore(local).put(key, video, 'video/webm');
      insertVideoPart(org, {
        ...{ run_id: row.id, idx: i, started_at: at, file_name: `part-${i}.webm` },
        ...size,
      });
      updateVideoPart(org, row.id, i, {
        ...{ status: 'stored', duration_ms: durationMs, size: video.length },
        ...{ storage_kind: 'local', storage_key: key },
      });
      for (const [from, to] of CLIP_ACTIONS) events.actions.push([at + from, at + to]);
      at += durationMs;
      events.verdicts.push({
        ...{ caseId: c.id, at },
        verdict: typeof verdict === 'object' ? 'blocked' : verdict,
      });
    }
    updateVideo(org, row.id, { state: 'ready', ended_at: endedAt, events });
    completeQaRunIfCovered(row.id);
    db.prepare(
      `UPDATE qa_runs SET started_at = datetime(? / 1000, 'unixepoch'),
              finished_at = datetime(? / 1000, 'unixepoch') WHERE id = ?`,
    ).run(startedAt, endedAt, row.id);
    return row.id;
  };

  const finalizeRun = (sessionId: string, branch: string, endedAt: number) =>
    insertFixtureRun({
      ...{ projectId, sessionId, ownerId: owner, headSha: HEAD_SHA, branch },
      ...{ startedAt: endedAt - 20 * MINUTE, endedAt },
    });
  const environment = (run: FixtureRun, attempt: number, endedAt: number) =>
    insertFixtureEnvironment(run, { attempt, bootedAt: endedAt - 8 * MINUTE, endedAt });

  const quietAt = now - 95 * MINUTE;
  keepFixtureRound(
    finalizeRun(
      sessionNamed('Log slow requests at startup').id,
      'feature/slow-request-log',
      quietAt,
    ),
    {
      status: 'nothing_to_test',
      mode: 'advisory',
      headSha: HEAD_SHA,
      testedHeadSha: HEAD_SHA,
      testedBaseSha: null,
      reasonCode: 'decided_by_agent',
      reason: 'The change only adds a line to the server log, which no page shows.',
      planId: null,
      qaRunId: null,
      environmentId: null,
      round: 1,
      fixRounds: 0,
      recordedAt: quietAt,
    },
    { kind: 'none' },
  );

  {
    const endedAt = now - 47 * MINUTE;
    const run = finalizeRun(ordering.id, 'fix/card-order', endedAt);
    const plan = insertFixturePlan(run, {
      title: 'Cards keep their order',
      goal: 'A card stays where it was dropped.',
      cases: CASES,
    });
    const broken = { ...run, headSha: BROKEN_SHA };
    insertFixtureChecks(broken, 1, endedAt - 13 * MINUTE);
    await reviewWithDeferral(org, broken, endedAt - 13 * MINUTE);
    const reviewRounds = collectFinalizeReviewRounds(
      s.getMessages.all(ordering.id) as MessageRow[],
      run.id,
    );
    const failedEnv = environment(broken, 1, endedAt - 10 * MINUTE);
    const first = await test(plan, broken, failedEnv, endedAt - 11 * MINUTE, ['pass', 'fail']);
    const second = await test(
      ...([plan, broken, failedEnv, endedAt - 10 * MINUTE] as const),
      ['fail'],
      [plan.cases[1]!.id],
    );
    const round = { plan, inTimeline: true };
    finishFixtureRound(broken, {
      ...round,
      environmentId: failedEnv,
      qaRunIds: [first, second],
      round: 1,
      fixRounds: 0,
      endedAt: endedAt - 10 * MINUTE,
      followUp: { kind: 'fix', fixRound: 1, maxFixRounds: 3 },
    });
    recordQaFix(
      { stmts: s },
      {
        ...{ projectId, runId: run.id, since: BROKEN_SHA, head: HEAD_SHA },
        fix: describeQaFix(['client/src/board/dropCard.ts', 'client/src/board/dropCard.test.ts']),
      },
    );
    insertFixtureChecks(run, 2, endedAt - 2 * MINUTE);
    const fixedEnv = environment(run, 2, endedAt);
    const outcome = finishFixtureRound(run, {
      ...round,
      environmentId: fixedEnv,
      qaRunIds: [await test(plan, run, fixedEnv, endedAt, ['pass', 'pass'])],
      round: 2,
      fixRounds: 1,
      endedAt,
      followUp: { kind: 'none' },
    });
    s.addMessageWithCreatedAt.run(
      ...([randomUUID(), ordering.id, 'system', '## Finalize summary', null, null, null] as const),
      JSON.stringify({
        kind: 'finalize_run_summary',
        runId: run.id,
        round: 2,
        headSha: HEAD_SHA,
        qa: summarizeFinalizeQa(outcome),
        reviewRounds,
        finalVerdict: reviewRounds.at(-1)?.verdict ?? null,
        deferredParts: listDeferredParts(s, { reviewRunId: run.id, projectId }),
        keptResults: [{ job: 'terraform', headSha: BROKEN_SHA, instances: 1 }],
      }),
      ...([null, null, null] as const),
      new Date(endedAt).toISOString().replace('T', ' ').slice(0, 19),
    );
  }

  /** A change that was tested once. */
  const once = async (o: {
    sessionId: string;
    branch: string;
    title: string;
    cases: Parameters<typeof insertFixturePlan>[1]['cases'];
    verdicts: Verdict[];
    minutesAgo: number;
  }): Promise<FixtureRun> => {
    const endedAt = now - o.minutesAgo * MINUTE;
    const run = finalizeRun(o.sessionId, o.branch, endedAt);
    const plan = insertFixturePlan(run, { title: o.title, goal: '', cases: o.cases });
    insertFixtureChecks(run, 1, endedAt - 3 * MINUTE);
    const environmentId = environment(run, 1, endedAt);
    finishFixtureRound(run, {
      plan,
      environmentId,
      qaRunIds: [await test(plan, run, environmentId, endedAt, o.verdicts)],
      round: 1,
      fixRounds: 0,
      endedAt,
      followUp: { kind: 'none' },
    });
    return run;
  };
  await once({
    sessionId: sessionNamed('Share the date formatter with mobile').id,
    branch: 'feature/shared-dates',
    title: 'Share the date formatter with mobile',
    cases: [
      {
        title: 'Card dates read as before',
        steps: 'Open the board',
        expected: 'Each card shows its date, such as "Jun 18"',
      },
    ],
    verdicts: ['pass'],
    minutesAgo: 60,
  });
  await once({
    sessionId: sessionNamed('Paginate the board activity log').id,
    branch: 'feature/activity-pages',
    title: 'Paginate the board activity log',
    cases: [
      { title: 'The log opens', steps: 'Open Activity', expected: 'The newest entry is first' },
      {
        title: 'Older entries load on scroll',
        steps: 'Open Activity and scroll to the end',
        expected: 'The next 50 entries appear',
      },
    ],
    verdicts: ['pass', { missingData: 'More than 50 activity entries in one project' }],
    minutesAgo: 75,
  });
  await once({
    sessionId: randomUUID(),
    branch: 'feature/column-counts',
    title: 'Show card counts per column',
    cases: [{ title: 'Counts match', steps: 'Open the board', expected: 'Review shows 3' }],
    verdicts: ['pass'],
    minutesAgo: 3 * 24 * 60,
  });

  const missed = await once({
    sessionId: randomUUID(),
    branch: 'feature/sort-by-due-date',
    title: 'Sort cards by due date',
    cases: [
      {
        title: 'The earliest date is first',
        steps: 'Open the board and sort by due date',
        expected: 'The card due first is on top',
      },
    ],
    verdicts: ['pass'],
    minutesAgo: 26 * 60,
  });
  markQaMiss(org, {
    ...{ projectId, entryId: missed.id, userId: owner },
    note: 'Cards without a due date were on top.',
  });

  {
    const endedAt = now - 28 * 60 * MINUTE;
    const run = finalizeRun(randomUUID(), 'feature/rename-column', endedAt);
    const plan = insertFixturePlan(run, {
      title: 'Rename a column in place',
      goal: 'A column can be renamed on the board.',
      cases: [
        {
          title: 'The new name stays',
          steps: 'Rename "Review" to "Checking", then reload',
          expected: 'The column is called "Checking"',
        },
      ],
    });
    const failedAt = endedAt - 9 * MINUTE;
    insertFixtureChecks(run, 1, failedAt - 2 * MINUTE);
    const failedEnv = environment(run, 1, failedAt);
    const tries = [
      await test(plan, run, failedEnv, failedAt - MINUTE, ['fail']),
      await test(plan, run, failedEnv, failedAt, ['fail'], [plan.cases[0]!.id]),
    ];
    finishFixtureRound(run, {
      ...{ plan, environmentId: failedEnv, qaRunIds: tries, round: 1, fixRounds: 0 },
      endedAt: failedAt,
      followUp: { kind: 'fix', fixRound: 1, maxFixRounds: 3 },
    });
    const secondEnv = environment(run, 2, endedAt);
    finishFixtureRound(run, {
      ...{ plan, environmentId: secondEnv, round: 1, fixRounds: 1, endedAt, retest: true },
      qaRunIds: [await test(plan, run, secondEnv, endedAt, ['pass'])],
      disputes: new Map([
        [
          plan.cases[0]!.id,
          {
            about: 'failure',
            finding: 'After a reload the card is last.',
            reason: 'The name is saved when the field loses focus, which the test did not do.',
            headSha: HEAD_SHA,
          },
        ],
      ]),
      followUp: { kind: 'none' },
    });
  }

  /** A change QA did not get to test. */
  const untested = (title: string, hoursAgo: number, reasonCode: string, reason: string) => {
    const at = now - hoursAgo * 60 * MINUTE;
    const run = finalizeRun(randomUUID(), title.toLowerCase().replace(/\W+/g, '-'), at);
    insertFixturePlan(run, {
      title,
      goal: '',
      cases: [{ title: 'It works', steps: 'Open the board', expected: 'The change is there' }],
    });
    insertFixtureChecks(run, 1, at - 5 * MINUTE);
    keepFixtureRound(
      run,
      {
        ...{ status: 'not_verified', mode: 'advisory', round: 1, fixRounds: 0, recordedAt: at },
        ...{ headSha: HEAD_SHA, testedHeadSha: HEAD_SHA, testedBaseSha: null },
        ...{ planId: null, qaRunId: null, environmentId: null, reasonCode, reason },
      },
      { kind: 'none' },
    );
  };
  const locked = 'SqliteError: table qa_sign_ins has no column named account';
  untested('Archive done cards every night', 48, 'error', locked);
  untested('Show who moved a card', 47, 'error', locked);
  untested('Shorten long card titles', 45, 'error', locked);
  untested(
    ...(['Add a print view', 50, 'environment_lost'] as const),
    'The QA environment was lost 2 times.',
  );
  untested(
    ...(['Import cards from a spreadsheet', 52, 'timeout'] as const),
    'QA did not finish within 30 minutes.',
  );

  // From before the project had an app to start, a few hours apart.
  for (let i = 1; i <= SKIPPED_RUNS; i++) {
    const at = now - (4 * 24 * 60 + i * 170) * MINUTE;
    const run = finalizeRun(randomUUID(), `chore/board-cleanup-${SKIPPED_RUNS + 1 - i}`, at);
    writeFinalizeQaOutcome(db, run.id, {
      ...{ status: 'skipped', mode: 'advisory', round: 1, recordedAt: at },
      ...{ reasonCode: 'no_environment', reason: FINALIZE_QA_SKIP_MESSAGES.no_environment },
      ...{ headSha: HEAD_SHA, testedHeadSha: HEAD_SHA, testedBaseSha: null },
      ...{ planId: null, qaRunId: null, environmentId: null },
    });
  }
  // Before the plan below, which it would remove.
  seedFixtureOldQaData(projectId, owner);
  s.insertQaPlan.run(
    ...([REMOVED_PLAN_ID, projectId, 'manual', 'Board smoke test'] as const),
    ...(['The board works.', null, owner] as const),
  );

  return true;
}

/** Remove the runs of this fixture, by their commit, with all that belongs to them. */
function removeInterrupted({ db }: DbHandle, projectId: string): void {
  const runs = db
    .prepare('SELECT id FROM finalize_runs WHERE project_id = ? AND head_sha = ?')
    .pluck()
    .all(projectId, HEAD_SHA) as string[];
  for (const id of runs) {
    const planId = db
      .prepare('SELECT plan_id FROM finalize_qa_plans WHERE family_run_id = ?')
      .pluck()
      .get(id) as string | undefined;
    if (planId) deleteQaPlan(planId);
    for (const table of ['finalize_run_job_attempts', 'finalize_metrics']) {
      db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(id);
    }
    db.prepare("DELETE FROM messages WHERE json_extract(metadata, '$.runId') = ?").run(id);
    for (const [table, column] of [
      ['finalize_qa_plans', 'family_run_id'],
      ['finalize_qa_rounds', 'run_id'],
      ['finalize_qa_misses', 'family_run_id'],
      ['finalize_qa_environments', 'run_id'],
      ['reviewer_threads', 'run_id'],
      ['finalize_review_findings', 'run_id'],
      ['finalize_review_rounds', 'run_id'],
      ['finalize_runs', 'id'],
    ]) {
      db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
    }
  }
}

/**
 * The run's review: approved, with one finding left to an open card of the
 * epic. The run's own review step checks and records it; only the reviewer's
 * answer is made up. Does nothing for a session with no such card.
 */
async function reviewWithDeferral(
  { db, stmts: s }: DbHandle,
  run: FixtureRun,
  at: number,
): Promise<void> {
  const cards = db
    .prepare(
      `SELECT own.id AS ownId, c.id, c.description FROM kanban_cards c
         JOIN kanban_cards own ON own.epic_id = c.epic_id AND own.id != c.id
         JOIN kanban_columns col ON col.id = c.column_id
        WHERE own.session_id = ? AND col.name = 'To Do' ORDER BY c.title LIMIT 1`,
    )
    .get(run.sessionId) as { ownId: string; id: string; description: string } | undefined;
  if (!cards) return;
  s.updateFinalizeRunLoopRound.run(1, run.id);
  await runReviewerDispatch(
    {
      stmts: s,
      broadcast: () => {},
      transactional: (fn) => db.transaction(fn)(),
      runReviewer: async () => ({
        verdict: 'changes_requested',
        threads: [
          {
            file_path: 'client/src/components/SessionStrip.tsx',
            line_start: null,
            line_end: null,
            body: '**[7/10]** The session strip does not show a verify status yet.',
            deferred_to: { card: cards.id, criterion: cards.description },
          },
        ],
      }),
    },
    {
      runId: run.id,
      sessionId: run.sessionId,
      worktreePath: '/nonexistent',
      inputs: { baseSha: '', headSha: run.headSha, changedFiles: [], unifiedDiff: '' },
      card: s.getKanbanCard.get(cards.ownId) as KanbanCardRow,
      project: { id: run.projectId } as Project,
    },
  );
  // The review step reopened the ended run and stamped its message with now.
  db.prepare("UPDATE finalize_runs SET status = 'cancelled', phase = 'qa' WHERE id = ?").run(
    run.id,
  );
  db.prepare(
    `UPDATE messages SET created_at = ?
      WHERE json_extract(metadata, '$.runId') = ?
        AND json_extract(metadata, '$.kind') = 'finalize_review_round'`,
  ).run(sqlTime(at), run.id);
}
