import { describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb, getStmts } from '../db.js';
import { getOrCreateBoard } from '../routes/board.js';
import { applyDisputeRuling, type ApplyDisputeRulingDeps } from './apply-dispute-ruling.js';
import { listSettledDisputes, renderSettledDisputesForReviewer } from './dispute-ruling.js';
import { computeSessionNeedsInput } from '../session-needs-input.js';
import type { ChatMessage, MessageRow, Project } from '../types.js';

interface World {
  managerId: string;
  workerId: string;
  cardId: string;
  runId: string;
  epicId: string;
}

function world(opts: { autonomous?: boolean } = {}): World {
  const stmts = getStmts();
  const db = getDb();
  const projectId = `proj-${uuidv4()}`;
  const { board } = getOrCreateBoard(stmts, projectId);
  const cols = stmts.getKanbanColumns.all(board.id) as Array<{ id: string; name: string }>;
  const inProgress = cols.find((c) => c.name === 'In Progress')!.id;
  const epicId = uuidv4();
  stmts.createKanbanEpic.run(epicId, board.id, 'Checkout', '', '#3366ff', 0, null);
  db.prepare('UPDATE kanban_epics SET autonomous = ? WHERE id = ?').run(
    opts.autonomous === false ? 0 : 1,
    epicId,
  );

  const managerId = uuidv4();
  stmts.createSession.run(managerId, 'lead-1', 'Epic: Checkout', 'claude-code', 'm', 0, 0, 1);
  stmts.updateSessionMode.run('orchestrate', managerId);
  stmts.setEpicManagerSession.run(managerId, epicId);

  const workerId = uuidv4();
  stmts.createSession.run(workerId, 'dev-1', 'Payment form', 'claude-code', 'm', 1, 0, 1);
  db.prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?').run('owner-1', workerId);

  const cardId = uuidv4();
  stmts.createKanbanCard.run(
    cardId,
    inProgress,
    board.id,
    'Payment form',
    'desc',
    'medium',
    null,
    null,
    null,
    null,
    null,
    null,
    0,
  );
  db.prepare('UPDATE kanban_cards SET epic_id = ?, session_id = ? WHERE id = ?').run(
    epicId,
    workerId,
    cardId,
  );

  const runId = `run-${uuidv4()}`;
  db.prepare(
    `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
       idempotency_key, status, trigger_source, triggered_by_user_id, author_name, author_email,
       started_at, ended_at)
     VALUES (?, ?, ?, ?, 'branch', 'abc', ?, 'disputed', 'agent_block', 'system', 'Hub', 'h@x', 1, 2)`,
  ).run(runId, cardId, workerId, projectId, `idem-${runId}`);
  stmts.addMessage.run(
    uuidv4(),
    workerId,
    'system',
    'Finalize stopped',
    null,
    null,
    null,
    JSON.stringify({
      kind: 'finalize_review_disputed',
      runId,
      decision: { sessionId: workerId },
      disputes: [
        {
          file_path: 'server/pay.ts',
          line_start: 12,
          line_end: 14,
          reason: 'validate() already checks it.',
          finding: 'Missing null check on amount.',
        },
      ],
    }),
    null,
    null,
    null,
  );
  return { managerId, workerId, cardId, runId, epicId };
}

function deps(overrides: Partial<ApplyDisputeRulingDeps> = {}) {
  // The real one settles when the turn ends, long after it accepted the message.
  const dispatchChat = vi.fn((msg: ChatMessage): Promise<void> => {
    msg._onUserMessagePersisted?.(true);
    return new Promise(() => {});
  });
  const startFinalize = vi
    .fn()
    .mockResolvedValue({ ok: true, runId: 'run-next', status: 'queued' });
  const d: ApplyDisputeRulingDeps = {
    stmts: getStmts(),
    db: getDb(),
    broadcast: vi.fn(),
    findProjectForSession: () => ({ id: 'p' }) as Project,
    dispatchChat,
    startFinalize,
    ...overrides,
  };
  return { d, dispatchChat, startFinalize };
}

describe('applyDisputeRuling', () => {
  it('refuses a session that is not the epic manager, including the worker itself', async () => {
    const w = world();
    const { d, dispatchChat } = deps();
    const res = await applyDisputeRuling(d, {
      sessionId: w.workerId,
      runId: w.runId,
      ruling: 'agent',
      note: '',
      callerSessionId: w.workerId,
    });
    expect(res.status).toBe(403);
    expect(dispatchChat).not.toHaveBeenCalled();
  });

  it('reviewer ruling sends the worker a turn naming the findings', async () => {
    const w = world();
    const { d, dispatchChat, startFinalize } = deps();
    const res = await applyDisputeRuling(d, {
      sessionId: w.workerId,
      runId: w.runId,
      ruling: 'reviewer',
      note: 'validate() is skipped on the refund path.',
      callerSessionId: w.managerId,
    });
    expect(res).toMatchObject({ status: 200, body: { action: 'worker_turn' } });
    expect(startFinalize).not.toHaveBeenCalled();
    const msg = dispatchChat.mock.calls[0][0] as { sessionId: string; content: string };
    expect(msg.sessionId).toBe(w.workerId);
    expect(msg.content).toContain('the reviewer is right');
    expect(msg.content).toContain('server/pay.ts:12-14');
    expect(msg.content).toContain('validate() is skipped on the refund path.');
    expect(listSettledDisputes(getDb(), w.workerId)).toEqual([]);
  });

  it('agent ruling settles the findings and starts Finalize again, once', async () => {
    const w = world();
    const { d, dispatchChat, startFinalize } = deps();
    const args = {
      sessionId: w.workerId,
      runId: w.runId,
      ruling: 'agent' as const,
      note: 'validate() covers every caller.',
      callerSessionId: w.managerId,
    };
    const res = await applyDisputeRuling(d, args);
    expect(res).toMatchObject({
      status: 200,
      body: { action: 'finalize_started', finalize_run_id: 'run-next' },
    });
    expect(dispatchChat).not.toHaveBeenCalled();
    expect(startFinalize).toHaveBeenCalledTimes(1);

    const settled = listSettledDisputes(getDb(), w.workerId);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ file_path: 'server/pay.ts', note: args.note });
    const section = renderSettledDisputesForReviewer(settled);
    expect(section).toContain('## Settled disputes');
    expect(section).toContain('do not raise them again');
    expect(section).toContain('Missing null check on amount.');

    const again = await applyDisputeRuling(d, args);
    expect(again.status).toBe(409);
    expect(startFinalize).toHaveBeenCalledTimes(1);
  });

  it('retries a reviewer ruling whose worker turn failed, then stops once it lands', async () => {
    const w = world();
    const { d, dispatchChat } = deps();
    dispatchChat.mockRejectedValueOnce(new Error('queue full'));
    const args = {
      sessionId: w.workerId,
      runId: w.runId,
      ruling: 'reviewer' as const,
      note: '',
      callerSessionId: w.managerId,
    };
    const first = await applyDisputeRuling(d, args);
    expect(first).toMatchObject({ status: 500, body: { error: 'dispatch_failed' } });

    const retry = await applyDisputeRuling(d, args);
    expect(retry).toMatchObject({ status: 200, body: { action: 'worker_turn' } });
    expect(dispatchChat).toHaveBeenCalledTimes(2);

    const third = await applyDisputeRuling(d, args);
    expect(third).toMatchObject({ status: 409, body: { error: 'already_ruled' } });
    expect(dispatchChat).toHaveBeenCalledTimes(2);

    const flipped = await applyDisputeRuling(d, { ...args, ruling: 'agent' });
    expect(flipped).toMatchObject({ status: 409, body: { error: 'already_ruled' } });
  });

  it('retries an agent ruling whose Finalize start failed', async () => {
    const w = world();
    const { d, startFinalize } = deps();
    startFinalize
      .mockResolvedValueOnce({ ok: false, error: 'worktree_missing', message: 'gone' })
      .mockRejectedValueOnce(new Error('boom'));
    const args = {
      sessionId: w.workerId,
      runId: w.runId,
      ruling: 'agent' as const,
      note: '',
      callerSessionId: w.managerId,
    };
    expect(await applyDisputeRuling(d, args)).toMatchObject({
      status: 409,
      body: { error: 'worktree_missing' },
    });
    expect(await applyDisputeRuling(d, args)).toMatchObject({
      status: 409,
      body: { error: 'finalize_start_failed' },
    });
    expect(await applyDisputeRuling(d, args)).toMatchObject({
      status: 200,
      body: { action: 'finalize_started', finalize_run_id: 'run-next' },
    });
    expect(startFinalize).toHaveBeenCalledTimes(3);
    expect(await applyDisputeRuling(d, args)).toMatchObject({ status: 409 });
    expect(startFinalize).toHaveBeenCalledTimes(3);
  });

  it('refuses a run that is not the latest disputed one', async () => {
    const w = world();
    const { d } = deps();
    const res = await applyDisputeRuling(d, {
      sessionId: w.workerId,
      runId: 'some-other-run',
      ruling: 'agent',
      note: '',
      callerSessionId: w.managerId,
    });
    expect(res).toMatchObject({ status: 409, body: { error: 'not_disputed' } });
  });

  it('refuses a run that stopped on a disputed QA result', async () => {
    const w = world();
    getDb()
      .prepare(`UPDATE finalize_runs SET failure_reason = 'qa_disputed' WHERE id = ?`)
      .run(w.runId);
    const { d, startFinalize } = deps();
    const res = await applyDisputeRuling(d, {
      sessionId: w.workerId,
      runId: w.runId,
      ruling: 'agent',
      note: '',
      callerSessionId: w.managerId,
    });
    expect(res).toMatchObject({ status: 409, body: { error: 'qa_dispute' } });
    expect(startFinalize).not.toHaveBeenCalled();
  });
});

describe('a person rules', () => {
  const decided = (sessionId: string) =>
    (getStmts().getMessages.all(sessionId) as MessageRow[])
      .map((m) => JSON.parse(m.metadata ?? '{}') as { kind?: string; decision?: object })
      .find((m) => m.kind === 'finalize_review_disputed')?.decision;

  it('having the finding fixed gives the agent a turn in their name and clears needs-input', async () => {
    const w = world({ autonomous: false });
    const { d, dispatchChat, startFinalize } = deps();
    const args = { sessionId: w.workerId, runId: w.runId, note: '', callerSessionId: null };
    const res = await applyDisputeRuling(d, { ...args, ruling: 'reviewer', userId: 'owner-1' });
    expect(res).toMatchObject({ status: 200, body: { action: 'worker_turn' } });
    const msg = dispatchChat.mock.calls[0][0];
    expect(msg).not.toHaveProperty('_epicManagerRuling');
    expect(msg.content).toContain('server/pay.ts:12-14');
    expect(msg.content).not.toContain('pic manager');
    expect(msg).toMatchObject({
      _desktopTurnSource: { kind: 'finalize-automation', actingForUserId: 'owner-1' },
    });
    expect(startFinalize).not.toHaveBeenCalled();
    expect(decided(w.workerId)).toMatchObject({ choice: 'reviewer' });
    expect(computeSessionNeedsInput(getStmts(), w.workerId)).toBeNull();
  });

  it('dropping the finding runs Finalize again and settles it for the reviewer', async () => {
    const w = world({ autonomous: false });
    const { d, startFinalize } = deps();
    const args = { sessionId: w.workerId, runId: w.runId, note: '', callerSessionId: null };
    expect((await applyDisputeRuling(d, { ...args, ruling: 'agent' })).status).toBe(200);
    expect(startFinalize).toHaveBeenCalledTimes(1);
    expect(listSettledDisputes(getDb(), w.workerId)).toHaveLength(1);
    expect(decided(w.workerId)).toMatchObject({ choice: 'agent' });
    const notes = (getStmts().getMessages.all(w.workerId) as MessageRow[]).map((m) => m.content);
    expect(notes.some((n) => n?.startsWith('A person dropped the disputed finding'))).toBe(true);
  });

  it('keeps the buttons when the session refuses the turn', async () => {
    const w = world({ autonomous: false });
    const { d } = deps({ dispatchChat: async (m) => m._onUserMessagePersisted?.(false) });
    const res = await applyDisputeRuling(d, {
      sessionId: w.workerId,
      runId: w.runId,
      ruling: 'reviewer',
      note: '',
      callerSessionId: null,
    });
    expect(res).toMatchObject({ status: 500, body: { error: 'dispatch_failed' } });
    expect(decided(w.workerId)).not.toHaveProperty('choice');
  });
});

describe('needs input for a disputed epic worker', () => {
  it('is always the person’s when QA is disputed', () => {
    const w = world();
    getDb()
      .prepare(`UPDATE finalize_runs SET failure_reason = 'qa_disputed' WHERE id = ?`)
      .run(w.runId);
    expect(computeSessionNeedsInput(getStmts(), w.workerId)).toBe('review_disputed');
  });

  it('is the manager’s to handle while the epic runs, and the person’s once it is paused', () => {
    const w = world();
    expect(computeSessionNeedsInput(getStmts(), w.workerId)).toBeNull();
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(w.epicId);
    expect(computeSessionNeedsInput(getStmts(), w.workerId)).toBe('review_disputed');
  });
});
