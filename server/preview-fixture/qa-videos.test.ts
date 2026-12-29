import '../test/setup.js';
import { randomUUID } from 'crypto';
import { expect, it, vi } from 'vitest';
import {
  parseFinalizeQaRoundMetadata,
  finalizeQaRoundView,
} from '../../shared/utils/finalizeQaProgress.js';
import { currentDbHandle, getStmts } from '../db.js';
import { openVideoTestDb } from '../qa-run-video.testkit.js';

vi.mock('../orgs.js', async (original) => ({
  ...(await original<object>()),
  getActiveOrgId: () => 'org',
}));

import { loadFinalizeQaRunReport } from '../finalize/qa-fix-findings.js';
import { listQaHistory, resolveQaHistoryLink } from '../finalize/qa-history.js';
import { loadQaReport } from '../finalize/qa-report.js';
import { REMOVED_PLAN_ID, seedFixtureQaVideos } from './qa-videos.js';
import { fixtureAgentId } from './seed.js';

const NAMES = [
  'Keep card order after a drag',
  'Share the date formatter with mobile',
  'Paginate the board activity log',
  'Log slow requests at startup',
];

it('leaves a history with each kind of result, once', async () => {
  openVideoTestDb();
  const [sessionId] = NAMES.map((name) => {
    const id = randomUUID();
    getStmts().createSession.run(
      ...([id, fixtureAgentId('proj', 'dev'), name, 'claude-code', 'sonnet', 0, 0, 1] as const),
    );
    return id;
  });

  expect(await seedFixtureQaVideos({ projectId: 'proj' })).toBe(true);
  expect(await seedFixtureQaVideos({ projectId: 'proj' })).toBe(false);
  // The plan comes last, so without it the start before was interrupted.
  getStmts().deleteQaPlan.run(REMOVED_PLAN_ID);
  expect(await seedFixtureQaVideos({ projectId: 'proj' })).toBe(true);

  const org = currentDbHandle();
  const reader = { all: true, userId: null };
  const { entries } = listQaHistory(org, reader, { projectId: 'proj', filter: 'all', limit: 100 });
  const older = entries.splice(entries.findIndex((e) => e.result === 'skipped'));
  expect(older.length).toBeGreaterThan(30);
  expect(new Set(older.map((e) => e.name)).size).toBe(older.length);
  expect(new Set(older.map((e) => e.result))).toEqual(new Set(['skipped']));
  expect(entries.map((e) => [e.name, e.headline, e.fixRounds, !!e.session])).toEqual([
    [NAMES[0], 'All 2 cases passed', 1, true],
    [NAMES[1], 'The only case passed', 0, true],
    [NAMES[2], 'Test data is missing for 1 of 2 cases', 0, true],
    [NAMES[3], 'Nothing to test', 0, true],
    ['Sort cards by due date', 'The only case passed', 0, false],
    ['Rename a column in place', 'The only case passed', 1, false],
    ['Shorten long card titles', 'QA itself is broken', 0, false],
    ['Show who moved a card', 'QA itself is broken', 0, false],
    ['Archive done cards every night', 'QA itself is broken', 0, false],
    ['Add a print view', 'QA could not check this change', 0, false],
    ['Import cards from a spreadsheet', 'QA could not check this change', 0, false],
    ['Show card counts per column', 'The only case passed', 0, false],
  ]);
  expect(entries.filter((e) => e.videoMs === null).map((e) => e.casesTotal)).toEqual([
    ...[0, 0, 0, 0, 0, 0],
  ]);

  const project = { id: 'proj', finalizeQa: { mode: 'advisory' as const } };
  const report = await loadQaReport(org, reader, project, 30);
  expect(report).toMatchObject({
    ...{ tested: 11, passed: 5, couldNotTest: 6, nothingToTest: 1, missed: 1 },
    ...{ caught: 1, caughtUnchecked: 0, wrong: 1, unsettled: 0, flaky: 0 },
    outages: [{ changes: 3, ongoing: false }],
    waited: { count: 6 },
    catches: [
      {
        change: NAMES[0],
        title: 'Drop a card between two others',
        saw: 'After a reload the card is last.',
        videoRunId: expect.any(String),
      },
    ],
  });
  expect(report.reasons).toHaveLength(4);
  const link = { planId: REMOVED_PLAN_ID, runId: null };
  expect(resolveQaHistoryLink(org, reader, 'proj', link)).toEqual({ kind: 'removed_plan' });

  const messages = getStmts().getMessages.all(sessionId!) as Array<{ metadata: string }>;
  const rounds = messages.map((m) => parseFinalizeQaRoundMetadata(m.metadata)).filter((p) => !!p);
  expect(rounds.map((p) => finalizeQaRoundView(p).headline)).toEqual([
    '1 of 2 cases failed',
    'All 2 cases passed',
  ]);
  expect(rounds[0]).toMatchObject({ recheckQaRunId: expect.any(String) });
  expect(finalizeQaRoundView(rounds[0]!).cases.map((c) => c.screen)).toEqual([
    null,
    'Tablet, portrait (744x1133)',
  ]);
  const evidence = loadFinalizeQaRunReport(org, () => true, rounds[0]!.qaRunId!);
  expect(evidence!.report.cases[1]!.screenshots).toMatchObject([{ filename: 'after.png' }]);
  expect(messages).toHaveLength(3);
});
