import { describe, expect, it, vi } from 'vitest';
import { formatEpicManagerMessage, sendEpicManagerMessage } from './epic-manager-worker-message.js';
import type { Stmts } from './types.js';

const one = (rows: Record<string, unknown>) => ({
  get: (id: string) => rows[id],
});

function stmts(opts: { autonomous?: number; managerMode?: string; deleted?: boolean } = {}) {
  const sessions: Record<string, unknown> = {
    'worker-1': {
      id: 'worker-1',
      agent_id: 'dev',
      deleted_at: opts.deleted ? '2026-01-01' : null,
    },
    'manager-1': {
      id: 'manager-1',
      agent_id: 'dev',
      deleted_at: null,
      session_mode: opts.managerMode ?? 'orchestrate',
    },
  };
  return {
    getSession: one(sessions),
    getKanbanCardBySession: one({ 'worker-1': { id: 'card-1', epic_id: 'epic-1' } }),
    getKanbanEpic: one({
      'epic-1': {
        id: 'epic-1',
        name: 'Park rebuild',
        manager_session_id: 'manager-1',
        autonomous: opts.autonomous ?? 0,
      },
    }),
    getKanbanPhasesByEpic: { all: () => [] },
  } as unknown as Stmts;
}

describe('sendEpicManagerMessage', () => {
  const accepting = () =>
    vi.fn((msg: { _onUserMessagePersisted?: (ok: boolean) => void }) => {
      msg._onUserMessagePersisted?.(true);
      // The turn itself keeps running; the caller must not wait for it.
      return new Promise<void>(() => {});
    });

  it('starts a worker turn carrying the manager message, even with the epic paused', async () => {
    const dispatchChat = accepting();
    const res = await sendEpicManagerMessage(
      { stmts: stmts({ autonomous: 0 }), dispatchChat },
      { workerSessionId: 'worker-1', callerSessionId: 'manager-1', content: '  continue  ' },
    );
    expect(res).toEqual({
      status: 200,
      body: { ok: true, sessionId: 'worker-1', epicId: 'epic-1' },
    });
    expect(dispatchChat).toHaveBeenCalledTimes(1);
    expect(dispatchChat.mock.calls[0][0]).toMatchObject({
      type: 'chat',
      agentId: 'dev',
      sessionId: 'worker-1',
      content: formatEpicManagerMessage({ name: 'Park rebuild' }, 'continue'),
      _epicManagerMessage: true,
      _desktopTurnSource: { kind: 'epic-manager', ref: 'epic-1' },
    });
  });

  it("refuses a session that is not the worker's epic manager", async () => {
    const dispatchChat = vi.fn();
    const res = await sendEpicManagerMessage(
      { stmts: stmts(), dispatchChat },
      { workerSessionId: 'worker-1', callerSessionId: 'worker-1', content: 'hi' },
    );
    expect(res.status).toBe(403);
    expect(dispatchChat).not.toHaveBeenCalled();
  });

  it('refuses when the manager session no longer hosts workers', async () => {
    const dispatchChat = vi.fn();
    const res = await sendEpicManagerMessage(
      { stmts: stmts({ managerMode: 'chat' }), dispatchChat },
      { workerSessionId: 'worker-1', callerSessionId: 'manager-1', content: 'hi' },
    );
    expect(res.status).toBe(403);
    expect(dispatchChat).not.toHaveBeenCalled();
  });

  it('404s a deleted worker and 400s an empty message', async () => {
    const dispatchChat = vi.fn();
    const gone = await sendEpicManagerMessage(
      { stmts: stmts({ deleted: true }), dispatchChat },
      { workerSessionId: 'worker-1', callerSessionId: 'manager-1', content: 'hi' },
    );
    expect(gone.status).toBe(404);
    const empty = await sendEpicManagerMessage(
      { stmts: stmts(), dispatchChat },
      { workerSessionId: 'worker-1', callerSessionId: 'manager-1', content: '   ' },
    );
    expect(empty.status).toBe(400);
    expect(dispatchChat).not.toHaveBeenCalled();
  });

  it('reports a refusal that handleChat signals without throwing', async () => {
    const dispatchChat = vi.fn(async (msg: { _onUserMessagePersisted?: (ok: boolean) => void }) => {
      msg._onUserMessagePersisted?.(false);
    });
    const res = await sendEpicManagerMessage(
      { stmts: stmts(), dispatchChat },
      { workerSessionId: 'worker-1', callerSessionId: 'manager-1', content: 'hi' },
    );
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'not_accepted' });
  });

  it('reports a dropped turn that never calls the acceptance hook', async () => {
    const res = await sendEpicManagerMessage(
      { stmts: stmts(), dispatchChat: vi.fn(async () => {}) },
      { workerSessionId: 'worker-1', callerSessionId: 'manager-1', content: 'hi' },
    );
    expect(res.status).toBe(409);
  });

  it('reports a dispatch failure', async () => {
    const res = await sendEpicManagerMessage(
      {
        stmts: stmts(),
        dispatchChat: () => {
          throw new Error('boom');
        },
      },
      { workerSessionId: 'worker-1', callerSessionId: 'manager-1', content: 'hi' },
    );
    expect(res.status).toBe(500);
  });
});
