import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import { getOrCreateBoard } from '../routes/board.js';
import { computeSessionNeedsInput } from '../session-needs-input.js';
import type { ChatMessage, KanbanCardRow, KanbanColumnRow, MessageRow, Project } from '../types.js';
import {
  applyConvergenceChoice,
  type ApplyConvergenceChoiceDeps,
  type ConvergenceChoice,
} from './convergence-choice.js';
import { fileLateFindingFollowUps, LATE_FINDING_CARD_LABEL } from './late-finding-follow-up.js';
import { recordReviewRound } from './review-history.js';
import { runReviewerDispatch, type ReviewerLocalDiffInputs } from './reviewer-dispatch.js';
import { pendingStuckReview } from './stuck-review.js';

const FILE = 'server/seed.ts';
const BLOCKER = {
  file_path: FILE,
  line_start: 20,
  line_end: 22,
  body: '**[6/10]** COPY globs bypass the seed fingerprint.',
};

function world() {
  const stmts = getStmts();
  const db = getDb();
  const project = { id: `proj-${randomUUID()}` } as Project;
  const { board } = getOrCreateBoard(stmts, project.id);
  const columns = stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[];
  const sessionId = randomUUID();
  stmts.createSession.run(sessionId, 'dev-1', 'Seed check', 'claude-code', 'm', 1, 0, 1);
  const cardId = randomUUID();
  const inProgress = columns.find((c) => c.name === 'In Progress')!.id;
  stmts.createKanbanCard.run(
    cardId,
    inProgress,
    board.id,
    'Seed check',
    '',
    'medium',
    null,
    null,
    sessionId,
    null,
    null,
    null,
    0,
  );
  const newRun = (status: string, reason: string | null): string => {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
         idempotency_key, status, failure_reason, trigger_source, triggered_by_user_id,
         author_name, author_email, started_at, ended_at)
       VALUES (?, ?, ?, ?, 'b', 'abc', ?, ?, ?, 'agent_block', 'u', 'Hub', 'h@x', ?, 2)`,
    ).run(id, cardId, sessionId, project.id, id, status, reason, Date.now());
    return id;
  };
  const runId = newRun('failed', 'review_not_converging');
  recordReviewRound(stmts, {
    runId,
    projectId: project.id,
    cardId,
    sessionId,
    verdict: 'changes_requested',
    loopRound: 5,
    headSha: 'sha-5',
    findings: [BLOCKER],
  });
  const round = stmts.getLatestFinalizeReviewRoundForRun.get(runId) as { id: string };
  stmts.setFinalizeReviewRoundStuckFiles.run(JSON.stringify([FILE]), round.id);
  const noticeId = randomUUID();
  stmts.addMessage.run(
    noticeId,
    sessionId,
    'system',
    'Finalize stopped',
    null,
    null,
    null,
    JSON.stringify({
      kind: 'finalize_review_not_converging',
      runId,
      decision: { sessionId, files: [FILE], findingCount: 1 },
    }),
    null,
    null,
    null,
  );
  // The real one settles when the turn ends, long after it accepted the message.
  const dispatchChat = vi.fn((msg: ChatMessage): Promise<void> => {
    msg._onUserMessagePersisted?.(true);
    return new Promise(() => {});
  });
  const startFinalize = vi.fn().mockResolvedValue({ ok: true, runId: 'next', status: 'queued' });
  const deps: ApplyConvergenceChoiceDeps = {
    stmts,
    broadcast: vi.fn(),
    findProjectForSession: () => project,
    fileFollowUps: (args) =>
      fileLateFindingFollowUps(
        { db, stmts, broadcast: vi.fn(), runGit: async () => ({ stdout: '', stderr: '' }) },
        args,
      ),
    dispatchChat,
    startFinalize,
  };
  return {
    stmts,
    sessionId,
    cardId,
    runId,
    project,
    newRun,
    dispatchChat,
    startFinalize,
    choose: (choice: ConvergenceChoice, over: Partial<ApplyConvergenceChoiceDeps> = {}) =>
      applyConvergenceChoice({ ...deps, ...over }, { sessionId, runId, choice, userId: 'u1' }),
    followUps: () =>
      db
        .prepare('SELECT * FROM kanban_cards WHERE board_id = ? AND labels = ?')
        .all(board.id, LATE_FINDING_CARD_LABEL) as KanbanCardRow[],
    notice: () =>
      JSON.parse((stmts.getMessageById.get(noticeId) as MessageRow).metadata!) as {
        decision: { choice?: string };
      },
  };
}

async function review(w: ReturnType<typeof world>, body: string) {
  const runId = w.newRun('running', null);
  let seen: ReviewerLocalDiffInputs | null = null;
  const outcome = await runReviewerDispatch(
    {
      stmts: w.stmts,
      broadcast: vi.fn(),
      transactional: (fn) => getDb().transaction(fn)(),
      runReviewer: async ({ inputs }) => {
        seen = inputs;
        return {
          verdict: 'changes_requested',
          threads: [{ ...BLOCKER, body }],
          diffOnly: { reason: 'no_access', detail: null },
        };
      },
    },
    {
      runId,
      worktreePath: '/tmp/wt',
      inputs: { baseSha: 'b', headSha: 'h', changedFiles: [FILE], unifiedDiff: '' },
      card: w.stmts.getKanbanCard.get(w.cardId) as KanbanCardRow,
      project: w.project,
      sessionId: w.sessionId,
      sweep: [{ file: FILE, rounds: [1, 2, 3], findings: [] }],
    },
  );
  return { runId, outcome, inputs: seen as ReviewerLocalDiffInputs | null };
}

describe('applyConvergenceChoice', () => {
  it('waits for a person until they choose', async () => {
    const w = world();
    expect(pendingStuckReview(w.stmts, w.sessionId)?.run.id).toBe(w.runId);
    expect(computeSessionNeedsInput(w.stmts, w.sessionId)).toBe('review_not_converging');
    await w.choose('keep_fixing');
    expect(pendingStuckReview(w.stmts, w.sessionId)).toBeNull();
    expect(computeSessionNeedsInput(w.stmts, w.sessionId)).toBeNull();
  });

  it('ship files the open findings, blocked by the source card, and runs Finalize again', async () => {
    const w = world();
    const res = await w.choose('ship');
    const [card, ...more] = w.followUps();
    expect(more).toEqual([]);
    expect(res).toMatchObject({
      status: 200,
      body: { finalize_run_id: 'next', follow_up_cards: [{ id: card!.id }] },
    });
    expect(card!.title).toContain('COPY globs bypass the seed fingerprint');
    expect(card!.description).toContain('a person chose to ship');
    expect(w.stmts.getBlockersForCard.all(card!.id)).toEqual([{ blocked_by_card_id: w.cardId }]);
    expect(w.startFinalize).toHaveBeenCalledTimes(1);
    expect(w.dispatchChat).not.toHaveBeenCalled();
    expect(w.notice().decision.choice).toBe('ship');
    expect((await w.choose('ship')).status).toBe(409);
  });

  it('keep_fixing gives the agent the findings and starts nothing itself', async () => {
    const w = world();
    expect((await w.choose('keep_fixing')).status).toBe(200);
    const msg = w.dispatchChat.mock.calls[0]![0] as { sessionId: string; content: string };
    expect(msg.sessionId).toBe(w.sessionId);
    expect(msg.content).toContain(BLOCKER.body);
    expect(w.startFinalize).not.toHaveBeenCalled();
    expect(w.followUps()).toEqual([]);
  });

  it('retries a ship whose Finalize start failed without filing twice, and refuses the other choice', async () => {
    const w = world();
    w.startFinalize.mockResolvedValueOnce({ ok: false, error: 'no_worktree', message: 'gone' });
    expect(await w.choose('ship')).toMatchObject({ status: 409, body: { error: 'no_worktree' } });
    expect(await w.choose('keep_fixing')).toMatchObject({ body: { error: 'already_chosen' } });
    expect((await w.choose('ship')).status).toBe(200);
    expect(w.followUps()).toHaveLength(1);
  });

  it('does not ship when the cards cannot be filed', async () => {
    const w = world();
    const res = await w.choose('ship', { fileFollowUps: () => Promise.reject(new Error('disk')) });
    expect(res).toMatchObject({ status: 500, body: { error: 'follow_up_failed' } });
    expect(w.startFinalize).not.toHaveBeenCalled();
    // Nothing is released: automation still waits, and the next review still blocks.
    expect(pendingStuckReview(w.stmts, w.sessionId)?.run.id).toBe(w.runId);
    expect(computeSessionNeedsInput(w.stmts, w.sessionId)).toBe('review_not_converging');
    expect(w.notice().decision.choice).toBeUndefined();
    const { outcome, inputs } = await review(w, BLOCKER.body);
    expect(outcome).toMatchObject({ verdict: 'changes_requested' });
    expect(inputs?.accepted).toBeUndefined();
  });

  it('can still go either way after a failed filing', async () => {
    const w = world();
    await w.choose('ship', { fileFollowUps: () => Promise.reject(new Error('disk')) });
    expect((await w.choose('ship')).status).toBe(200);
    expect(w.followUps()).toHaveLength(1);
    const other = world();
    await other.choose('ship', { fileFollowUps: () => Promise.reject(new Error('disk')) });
    expect((await other.choose('keep_fixing')).status).toBe(200);
  });

  it('keep_fixing is not done until the session accepts the turn', async () => {
    const w = world();
    const refusals: Array<(msg: ChatMessage) => Promise<void>> = [
      async (msg) => msg._onUserMessagePersisted?.(false),
      async () => {},
    ];
    for (const dispatchChat of refusals) {
      expect(await w.choose('keep_fixing', { dispatchChat })).toMatchObject({
        status: 409,
        body: { error: 'not_accepted' },
      });
      expect(pendingStuckReview(w.stmts, w.sessionId)?.run.id).toBe(w.runId);
      expect(w.notice().decision.choice).toBeUndefined();
    }
    expect(await w.choose('keep_fixing')).toMatchObject({ status: 200 });
    expect(w.notice().decision.choice).toBe('keep_fixing');
    expect((await w.choose('keep_fixing')).status).toBe(409);
  });

  it('refuses once another run replaced the stopped one', async () => {
    const w = world();
    getDb().prepare('UPDATE finalize_runs SET started_at = 1 WHERE id = ?').run(w.runId);
    w.newRun('running', null);
    expect(await w.choose('ship')).toMatchObject({ status: 409, body: { error: 'not_waiting' } });
  });
});

describe('the review after shipping', () => {
  it('does not block on accepted findings, tells the reviewer, and adds nothing to the board', async () => {
    const w = world();
    await w.choose('ship');
    const { runId, outcome, inputs } = await review(w, BLOCKER.body);
    expect(outcome).toMatchObject({ kind: 'success', verdict: 'approved' });
    expect(inputs?.accepted?.findings).toHaveLength(1);
    await fileLateFindingFollowUps(
      {
        db: getDb(),
        stmts: w.stmts,
        broadcast: vi.fn(),
        runGit: async () => ({ stdout: '', stderr: '' }),
      },
      {
        reviewRunId: runId,
        sessionId: w.sessionId,
        cardId: w.cardId,
        projectId: w.project.id,
        worktreePath: '/tmp/wt',
        headSha: 'h',
      },
    );
    expect(w.followUps()).toHaveLength(1);
  });

  it('still blocks when nobody accepted anything, and records the sweep', async () => {
    const w = world();
    await w.choose('keep_fixing');
    const { runId, outcome, inputs } = await review(w, BLOCKER.body);
    expect(outcome).toMatchObject({ verdict: 'changes_requested' });
    expect(inputs?.accepted).toBeUndefined();
    expect(inputs?.sweep?.[0]?.file).toBe(FILE);
    expect(w.stmts.getLatestFinalizeReviewRoundForRun.get(runId)).toMatchObject({
      sweep_files: JSON.stringify([FILE]),
      diff_only: 'no_access',
    });
  });
});
