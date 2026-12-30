/**
 * Sessions whose Finalize run stopped because the reviewer, or QA, upheld a
 * finding the agent disputed. The worktrees are real and hold the commit the
 * run stopped on, so a question asked there must not start Finalize again,
 * while the notice's buttons, a person's Finalize or a new commit do go on.
 */
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getDb, getStmts } from '../db.js';
import { ensureKanbanCardForSession } from '../finalize/ensure-kanban-card.js';
import { QA_DISPUTED_REASON } from '../finalize/qa-dispute.js';
import { writeFinalizeQaOutcome } from '../finalize/qa-outcome.js';
import { describeQaDisputeStop } from '../finalize/qa-phase.js';
import { buildDisputedNotice, REVIEW_DISPUTED_REASON } from '../finalize/review-dispute.js';
import { recordReviewRound } from '../finalize/review-history.js';
import {
  writeFinalizeReviewRoundTimeline,
  writeFinalizeRunStartedTimeline,
  writeFinalizeRunTerminalTimeline,
  writeFinalizeTimelineMessage,
} from '../finalize/timeline-message.js';
import type { FinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import type { SessionRow } from '../types.js';
import { DISPUTED_SAMPLES, type DisputedSample } from './fixture.js';
import { fixtureAgentId, type HubRequest } from './seed.js';

const execFileAsync = promisify(execFile);

/** The commit the run started on; its fix round moved the branch past it. */
const STARTED_ON = 'd5e6'.repeat(10);
const FILE = 'docs/board-shortcuts.md';
const FINDING =
  '**[6/10]** [upholds D1] The list leaves out the shortcut that archives a card, so it is incomplete.';
const REBUTTAL = 'Archiving has no shortcut. The request was to list the ones that exist.';

interface SeedOptions {
  request: HubRequest;
  projectId: string;
}

/** The first sample alone. */
export function seedFixtureDisputedReview(opts: SeedOptions): Promise<boolean> {
  return seedDisputedRun(opts, DISPUTED_SAMPLES[0]!, 'disputed-review');
}

export async function seedFixtureDisputedRuns(opts: SeedOptions): Promise<void> {
  await seedFixtureDisputedReview(opts);
  for (const [i, sample] of DISPUTED_SAMPLES.entries()) {
    if (i > 0) await seedDisputedRun(opts, sample, `disputed-${i + 1}`);
  }
}

/** Written once: an ended run survives a restart. Returns false when it is there already. */
async function seedDisputedRun(
  { request, projectId }: SeedOptions,
  { name: sessionName, by }: DisputedSample,
  key: string,
): Promise<boolean> {
  const db = getDb();
  const stmts = getStmts();
  const timeline = { stmts, broadcast: () => {} };
  const runId = `preview-fixture-${projectId}-${key}`;
  if (stmts.getFinalizeRun.get(runId)) return false;
  const findSession = () =>
    db
      .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), sessionName) as SessionRow | undefined;
  const found = findSession();
  if (!found) throw new Error(`Preview fixture: no session "${sessionName}"`);
  const sessionId = found.id;

  const res = await request('POST', `/api/sessions/${sessionId}/workspace/ensure`);
  const cwd = findSession()?.worktree_path;
  if (res.status !== 200 || !cwd) return false;
  const git = async (...args: string[]): Promise<string> =>
    (await execFileAsync('git', args, { cwd, timeout: 60_000 })).stdout.trim();
  await mkdir(path.join(cwd, 'docs'), { recursive: true });
  await writeFile(
    path.join(cwd, FILE),
    '# Board shortcuts\n\n- `n`: new card\n- `/`: search the board\n',
  );
  await git('add', '--', FILE);
  await git('commit', '--quiet', '-m', 'List the board shortcuts');
  const stoppedOn = await git('rev-parse', 'HEAD');

  stmts.updateSessionFinalizeAutomation.run('review', sessionId);
  const { card } = ensureKanbanCardForSession(
    { stmts, broadcast: () => {}, findAgent: () => null },
    { projectId, session: findSession()! },
  );
  const startedAt = Date.now() - 20 * 60_000;
  stmts.insertFinalizeRun.run(
    runId,
    card.id,
    sessionId,
    projectId,
    findSession()!.worktree_branch ?? `fixture/${runId}`,
    STARTED_ON,
    runId,
    'disputed',
    by,
    'agent_block',
    null,
    found.owner_user_id ?? 'preview-fixture',
    'Agent Hub Dev',
    'dev@agent-hub.invalid',
    null,
    startedAt,
    'full',
  );
  const failureReason = by === 'qa' ? QA_DISPUTED_REASON : REVIEW_DISPUTED_REASON;
  db.prepare('UPDATE finalize_runs SET failure_reason = ?, ended_at = ? WHERE id = ?').run(
    failureReason,
    startedAt + 5 * 60_000,
    runId,
  );
  stmts.updateFinalizeRunLoopRound.run(2, runId);
  const started = () =>
    writeFinalizeRunStartedTimeline(timeline, {
      sessionId,
      runId,
      triggerSource: 'agent_block',
      headSha: STARTED_ON,
    });
  const ended = () =>
    writeFinalizeRunTerminalTimeline(timeline, {
      sessionId,
      runId,
      status: 'disputed',
      failureReason,
      round: 2,
    });

  if (by === 'qa') {
    const outcome: FinalizeQaOutcome = {
      ...{ status: 'failed', mode: 'required', reasonCode: null, round: 2, fixRounds: 1 },
      ...{ headSha: stoppedOn, testedHeadSha: stoppedOn, testedBaseSha: null },
      reason: '1 of 1 case failed.',
      ...{ planId: null, qaRunId: null, environmentId: null },
      cases: [
        {
          caseId: `${runId}-case-1`,
          number: 1,
          title: 'The page lists every shortcut',
          result: 'upheld',
          reasonCode: null,
          attempts: [],
          dispute: {
            finding: 'The page does not list a shortcut for archiving a card.',
            reason: REBUTTAL,
            answer: '[upholds dispute] A reader still cannot tell that archiving has no shortcut.',
          },
        },
      ],
      recordedAt: startedAt + 5 * 60_000,
    };
    stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
    recordReviewRound(stmts, {
      ...{ runId, projectId, cardId: card.id, sessionId, loopRound: 2, headSha: stoppedOn },
      verdict: 'approved',
      findings: [],
    });
    writeFinalizeQaOutcome(db, runId, outcome);
    started();
    writeFinalizeReviewRoundTimeline(timeline, {
      ...{ sessionId, runId, round: 2, verdict: 'approved', threads: [] },
    });
    writeFinalizeTimelineMessage(timeline, {
      sessionId,
      kind: 'finalize_qa_outcome',
      content: describeQaDisputeStop(outcome),
      payload: { runId, outcome },
    });
    ended();
    return true;
  }

  const spot = { file_path: FILE, line_start: 3, line_end: 4 };
  recordReviewRound(stmts, {
    ...{ runId, projectId, cardId: card.id, sessionId, loopRound: 2, headSha: stoppedOn },
    verdict: 'changes_requested',
    findings: [{ ...spot, body: FINDING }],
  });

  started();
  writeFinalizeReviewRoundTimeline(timeline, {
    sessionId,
    runId,
    round: 2,
    verdict: 'changes_requested',
    threads: [{ ...spot, id: `${runId}-finding`, body: FINDING }],
  });
  writeFinalizeTimelineMessage(timeline, {
    sessionId,
    kind: 'finalize_review_disputed',
    content: buildDisputedNotice([{ dispute: { ...spot, reason: REBUTTAL }, upheld: FINDING }]),
    payload: {
      runId,
      reason: REVIEW_DISPUTED_REASON,
      decision: { sessionId },
      disputes: [{ ...spot, reason: REBUTTAL, finding: FINDING, raised_by: null }],
    },
  });
  ended();
  return true;
}
