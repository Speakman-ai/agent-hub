/**
 * Two finished QA rounds in the fixture's "Keep card order after a drag"
 * session, with real recordings: the first failed on both tries, the second
 * passed. A small page plays the app that was tested. Goes through the
 * recorder and the QA status functions, so what it leaves is what a run leaves.
 *
 * Does nothing when the runs are there already. A plan whose recording was
 * interrupted is removed and recorded again.
 */
import { randomUUID } from 'crypto';
import type { Page } from 'playwright';
import type { FinalizeQaCaseOutcome, FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import {
  finalizeQaRoundText,
  summarizeFinalizeQa,
  type FinalizeQaProgress,
} from '../../shared/utils/finalizeQaProgress.js';
import { qaScreenSizeOf } from '../../shared/utils/qaScreenSize.js';
import {
  closeBrowserSession,
  incrementBrowserToolOpEntered,
  launchBrowserSession,
  notifyBrowserToolOpEnded,
} from '../browser.js';
import { getDb, getStmts } from '../db.js';
import { qaRunScreen } from '../qa-run-screen.js';
import { noteQaVerdict } from '../qa-run-video.js';
import {
  addQaCase,
  approveQaPlan,
  completeQaRunIfCovered,
  deleteQaPlan,
  markQaRunRunning,
  recordQaResult,
  startQaRun,
} from '../qa-status.js';
import type { SessionRow } from '../types.js';
import { fixtureAgentId } from './seed.js';

/** Where the rounds are shown. */
const SESSION_NAME = 'Keep card order after a drag';
const PLAN_TITLE = 'Cards keep their order';
/** Two tries of the failed round, one of the passed one. */
const RUNS = 3;
const HEAD_SHA = 'f1c7'.repeat(10);
const CASES = [
  ['Move a card to another column', 'Drag "Fix login" to Review', 'It is in Review', 'desktop'],
  ['Drop a card between two others', 'Drop it second, then reload', 'It is still second', 'tablet'],
] as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function board(cards: string[], note: string): string {
  const items = cards.map((c) => `<li>${c}</li>`).join('');
  return `<title>Board</title><meta name="viewport" content="width=device-width"><style>
    body{font:20px system-ui;margin:40px;background:#f4f5f7;color:#222}
    ul{list-style:none;padding:16px;width:420px;background:#e2e4e9;border-radius:8px}
    li{background:#fff;padding:16px;margin:8px 0;border-radius:6px}
  </style><h1>Review</h1><ul>${items}</ul><p>${note}</p>`;
}

export async function seedFixtureQaVideos(opts: {
  projectId: string;
  /** Length of a wait in the recording, shortened in tests. */
  beatMs?: number;
}): Promise<boolean> {
  const { projectId, beatMs = 1500 } = opts;
  const s = getStmts();
  const db = getDb();
  const earlier = db
    .prepare('SELECT id FROM qa_plans WHERE project_id = ? AND title = ?')
    .get(projectId, PLAN_TITLE) as { id: string } | undefined;
  if (earlier) {
    const last = s.getLatestQaRun.get(earlier.id);
    if (last?.iteration === RUNS && last.status === 'passed') return false;
    deleteQaPlan(earlier.id);
  }
  const session = db
    .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(projectId, 'dev'), SESSION_NAME) as SessionRow | undefined;
  if (!session) throw new Error(`no session "${SESSION_NAME}"`);
  const sessionId = session.id;
  const owner = session.owner_user_id ?? null;

  const planId = randomUUID();
  s.insertQaPlan.run(
    planId,
    projectId,
    PLAN_TITLE,
    'A card stays where it was dropped.',
    'http://127.0.0.1:3051',
    null,
    null,
    null,
    0,
    5,
    owner,
  );
  const cases = CASES.map(([title, steps, expected, screenSize]) =>
    addQaCase(planId, { title, steps, expected, screenSize }),
  );
  approveQaPlan(planId, owner);

  /** One QA run in a browser of its own, or two so that its video has two parts. */
  const run = async (verdicts: Array<'pass' | 'fail'>, only?: string[]): Promise<string> => {
    const { run: row } = startQaRun(planId, {
      scope: only ? 'failed_only' : 'full',
      startedBy: owner,
    });
    const qaSession = randomUUID();
    s.createSession.run(
      qaSession,
      session.agent_id,
      `[QA] ${PLAN_TITLE}`,
      'claude-code',
      session.model,
      0,
      0,
      1,
    );
    db.prepare('UPDATE sessions SET owner_user_id = ?, hidden = 1 WHERE id = ?').run(
      owner,
      qaSession,
    );
    s.setQaRunSession.run(qaSession, row.id);
    markQaRunRunning(row.id);
    const act = async (cards: string[], note: string) => {
      incrementBrowserToolOpEntered(qaSession);
      try {
        const browser = await launchBrowserSession({
          id: qaSession,
          screen: qaRunScreen(qaSession),
        });
        await (browser.page as Page).setContent(board(cards, note));
        await sleep(beatMs);
      } finally {
        notifyBrowserToolOpEnded(qaSession);
      }
    };
    const tested = cases.filter((c) => !only || only.includes(c.id));
    for (const [i, c] of tested.entries()) {
      const verdict = verdicts[i]!;
      await act(['Write docs', 'Add filter'], `${c.title}: before`);
      await sleep(beatMs * 3);
      await act(
        verdict === 'pass'
          ? ['Write docs', 'Fix login', 'Add filter']
          : ['Write docs', 'Add filter', 'Fix login'],
        `${c.title}: after`,
      );
      recordQaResult(row.id, c.id, {
        verdict,
        actual: verdict === 'pass' ? 'As expected.' : 'After a reload the card is last.',
      });
      noteQaVerdict(row.id, c.id, verdict);
      // The next case gets a new browser, and with it a new part.
      await closeBrowserSession(qaSession);
    }
    completeQaRunIfCovered(row.id);
    return row.id;
  };

  const post = (round: number, minutesAgo: number, kind: object, content: string) =>
    s.addMessageWithCreatedAt.run(
      randomUUID(),
      sessionId,
      'system',
      content,
      null,
      null,
      null,
      JSON.stringify({ runId: 'preview-fixture', round, ...kind }),
      null,
      null,
      null,
      new Date(Date.now() - minutesAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19),
    );
  const report = (
    round: number,
    status: 'passed' | 'failed',
    qaRunId: string,
    recheckQaRunId: string | null,
    attempts: Array<FinalizeQaCaseOutcome['attempts']>,
  ): FinalizeQaOutcome => {
    const outcome: FinalizeQaOutcome = {
      status,
      mode: 'advisory',
      headSha: HEAD_SHA,
      testedHeadSha: HEAD_SHA,
      testedBaseSha: null,
      reasonCode: status === 'failed' ? 'cases_failed' : null,
      reason: null,
      planId,
      qaRunId,
      recheckQaRunId,
      cases: cases.map((c, i) => ({
        caseId: c.id,
        number: i + 1,
        title: c.title,
        result: attempts[i]!.at(-1)!.verdict === 'pass' ? 'passed' : 'failed',
        reasonCode: null,
        attempts: attempts[i]!,
        dispute: null,
      })),
      environmentId: null,
      round,
      recordedAt: Date.now(),
    };
    const progress: FinalizeQaProgress = {
      runId: 'preview-fixture',
      round,
      headSha: HEAD_SHA,
      mode: 'advisory',
      active: false,
      waitingForChecks: false,
      environment: null,
      plan: { state: 'ready', source: 'agent', reason: null, omittedCases: 0 },
      qaRunId,
      recheckQaRunId,
      watchable: false,
      cases: cases.map((c, i) => ({
        caseId: c.id,
        number: i + 1,
        title: c.title,
        steps: c.steps,
        expected: c.expected,
        screenSize: qaScreenSizeOf(c.screen_size),
        attempts: attempts[i]!,
      })),
      outcome,
      followUp:
        status === 'failed' ? { kind: 'fix', fixRound: 1, maxFixRounds: 3 } : { kind: 'none' },
      withheld: false,
    };
    post(round, 50 - round, { kind: 'finalize_qa_round', progress }, finalizeQaRoundText(progress));
    return outcome;
  };

  const first = await run(['pass', 'fail']);
  const second = await run(['fail'], [cases[1]!.id]);
  const fixed = await run(['pass', 'pass']);
  // Only now, so an interrupted recording leaves no rounds behind.
  report(1, 'failed', first, second, [
    [{ qaRunId: first, verdict: 'pass' }],
    [
      { qaRunId: first, verdict: 'fail' },
      { qaRunId: second, verdict: 'fail' },
    ],
  ]);
  const outcome = report(2, 'passed', fixed, null, [
    [{ qaRunId: fixed, verdict: 'pass' }],
    [{ qaRunId: fixed, verdict: 'pass' }],
  ]);
  post(
    2,
    47,
    { kind: 'finalize_run_summary', headSha: HEAD_SHA, qa: summarizeFinalizeQa(outcome) },
    '## Finalize summary',
  );
  return true;
}
