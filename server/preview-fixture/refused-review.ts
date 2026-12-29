/**
 * A session whose Finalize run ended because the Hub refused the key it gave
 * the reviewer. Nothing in the app can cause that on purpose, so the refusal is
 * made here and the run's own review step and timeline writers record it.
 */
import { getDb, getStmts } from '../db.js';
import { ReviewerHubAccessError } from '../finalize/reviewer-hub-access.js';
import { runReviewerDispatch } from '../finalize/reviewer-dispatch.js';
import {
  writeFinalizeRebaseResultTimeline,
  writeFinalizeRunStartedTimeline,
  writeFinalizeRunTerminalTimeline,
} from '../finalize/timeline-message.js';
import type { FinalizeRunRow, KanbanCardRow, Project, SessionRow } from '../types.js';
import { REFUSED_REVIEW_SESSION_NAME } from './fixture.js';
import { fixtureAgentId } from './seed.js';

const HEAD_SHA = 'c3d4'.repeat(10);

/** Written once: an ended run survives a restart. Returns false when it is there already. */
export async function seedFixtureRefusedReview(projectId: string): Promise<boolean> {
  const stmts = getStmts();
  const broadcast = () => {};
  const timeline = { stmts, broadcast };
  const runId = `preview-fixture-${projectId}-refused-review`;
  if (stmts.getFinalizeRun.get(runId)) return false;
  const session = getDb()
    .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(projectId, 'dev'), REFUSED_REVIEW_SESSION_NAME) as SessionRow | undefined;
  if (!session) throw new Error(`Preview fixture: no session "${REFUSED_REVIEW_SESSION_NAME}"`);
  const sessionId = session.id;

  stmts.insertFinalizeRun.run(
    runId,
    // No card, as in landing-runs.ts: the Hub re-runs only runs that have one.
    '',
    sessionId,
    projectId,
    `fixture/${runId}`,
    HEAD_SHA,
    runId,
    'running',
    'review',
    'agent_block',
    null,
    session.owner_user_id ?? 'preview-fixture',
    'Agent Hub Dev',
    'dev@agent-hub.invalid',
    null,
    Date.now(),
    'full',
  );
  stmts.updateFinalizeRunLoopRound.run(1, runId);
  writeFinalizeRunStartedTimeline(timeline, {
    sessionId,
    runId,
    triggerSource: 'agent_block',
    headSha: HEAD_SHA,
  });
  writeFinalizeRebaseResultTimeline(timeline, {
    sessionId,
    runId,
    round: 1,
    ok: true,
    headSha: HEAD_SHA,
  });
  await runReviewerDispatch(
    {
      stmts,
      broadcast,
      runReviewer: async () => {
        throw new ReviewerHubAccessError("the Hub refused the reviewer's key (HTTP 401)");
      },
    },
    {
      runId,
      sessionId,
      worktreePath: '/nonexistent',
      inputs: { baseSha: '', headSha: HEAD_SHA, changedFiles: [], unifiedDiff: '' },
      card: { id: '', session_id: sessionId } as KanbanCardRow,
      project: { id: projectId } as Project,
    },
  );
  const run = stmts.getFinalizeRun.get(runId) as FinalizeRunRow;
  writeFinalizeRunTerminalTimeline(timeline, {
    sessionId,
    runId,
    status: run.status,
    failureReason: run.failure_reason,
    round: 1,
  });
  return true;
}
