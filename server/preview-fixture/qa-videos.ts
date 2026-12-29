/**
 * What the QA page of the fixture project shows, with a video and screenshots
 * where QA opened a browser:
 *
 *   - "Keep card order after a drag": failed on both tries, fixed, then passed.
 *     Its rounds are in the session's timeline too;
 *   - "Share the date formatter with mobile": passed at once;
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
import { writeFinalizeQaOutcome } from '../finalize/qa-outcome.js';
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
import type { SessionRow } from '../types.js';
import {
  finishFixtureRound,
  insertFixtureEnvironment,
  insertFixturePlan,
  insertFixtureRun,
  keepFixtureRound,
  MINUTE,
  type FixtureRun,
} from './qa-rows.js';
import { seedFixtureOldQaData } from './old-qa-data.js';
import { fixtureAgentId } from './seed.js';

/** Of a plan of the removed QA module: `/projects/<id>/qa?plan=<this>`. */
export const REMOVED_PLAN_ID = 'fixture-hand-written-plan';

const ORDER_SESSION = 'Keep card order after a drag';
const HEAD_SHA = 'f1c7'.repeat(10);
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
    const failedEnv = environment(run, 1, endedAt - 10 * MINUTE);
    const first = await test(plan, run, failedEnv, endedAt - 11 * MINUTE, ['pass', 'fail']);
    const second = await test(
      ...([plan, run, failedEnv, endedAt - 10 * MINUTE] as const),
      ['fail'],
      [plan.cases[1]!.id],
    );
    const round = { plan, inTimeline: true };
    finishFixtureRound(run, {
      ...round,
      environmentId: failedEnv,
      qaRunIds: [first, second],
      round: 1,
      fixRounds: 0,
      endedAt: endedAt - 10 * MINUTE,
      followUp: { kind: 'fix', fixRound: 1, maxFixRounds: 3 },
    });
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
  }) => {
    const endedAt = now - o.minutesAgo * MINUTE;
    const run = finalizeRun(o.sessionId, o.branch, endedAt);
    const plan = insertFixturePlan(run, { title: o.title, goal: '', cases: o.cases });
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
    db.prepare("DELETE FROM messages WHERE json_extract(metadata, '$.runId') = ?").run(id);
    for (const [table, column] of [
      ['finalize_qa_plans', 'family_run_id'],
      ['finalize_qa_rounds', 'run_id'],
      ['finalize_qa_environments', 'run_id'],
      ['finalize_runs', 'id'],
    ]) {
      db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
    }
  }
}
