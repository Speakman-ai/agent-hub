/**
 * A Session forward on a project that moved to its Hub starts a local session,
 * but never the worker of an epic card: that claims and links the card, and
 * the board is a read-only archive on this computer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, SessionRow, Stmts } from '../types.js';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  phase: null as string | null,
  start: vi.fn(),
}));

vi.mock('../background-agent-session.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../background-agent-session.js')>();
  return { ...real, dispatchBackgroundAgentSession: mocks.dispatch };
});
vi.mock('../project-link-transfer.js', () => ({
  getLinkTransfer: () => (mocks.phase ? { phase: mocks.phase } : null),
}));
vi.mock('../epic-worker-dispatch.js', () => ({
  resolveEpicForwardTarget: (_stmts: unknown, calling: { id: string } | undefined) =>
    calling?.id === 'manager'
      ? { kind: 'card', epic: { id: 'epic-1', board_id: 'board-1' }, card: { id: 'card-1' } }
      : { kind: 'none' },
  getEpicWorkerStarter: () => mocks.start,
}));

const { dispatchProjectSession } = await import('./session-dispatch.js');

const project = {
  id: 'web',
  name: 'Web',
  cwd: '/tmp/web',
  agents: [{ id: 'web-dev', name: 'Web Dev', role: 'dev', engine: 'claude-code' }],
} as unknown as Project;

const released: string[] = [];
const stmts = {
  getKanbanBoard: { get: () => ({ id: 'board-1' }) },
  pruneSessionDispatchKeys: { run: () => ({ changes: 0 }) },
  claimSessionDispatchKey: { run: () => ({ changes: 1 }) },
  completeSessionDispatchKey: { run: () => ({ changes: 1 }) },
  releaseSessionDispatchKey: { run: (_owner: string, key: string) => released.push(key) },
} as unknown as Stmts;

const dispatch = (callingId?: string) =>
  dispatchProjectSession(
    { stmts },
    {
      project,
      body: { prompt: 'Do the thing', idempotencyKey: 'k1' },
      ownerUserId: 'owner-1',
      callingSession: callingId
        ? ({ id: callingId, owner_user_id: 'owner-1' } as SessionRow)
        : undefined,
    },
  );

beforeEach(() => {
  released.length = 0;
  mocks.phase = 'archived';
  mocks.start.mockReset();
  mocks.dispatch.mockReset();
  mocks.dispatch.mockReturnValue({
    sessionId: 'new-sess',
    agentId: 'web-dev',
    mode: 'manual',
    skippedSkills: [],
  });
});

describe('dispatch on a project that moved to its Hub', () => {
  it('starts an ordinary forward as a local session', () => {
    const outcome = dispatch('chat');
    expect(outcome.status).toBe(201);
    expect(mocks.dispatch).toHaveBeenCalledOnce();
  });

  it("refuses an epic card's worker with a clear error and frees the key", () => {
    const outcome = dispatch('manager');
    expect(outcome.status).toBe(409);
    expect(outcome.body.code).toBe('project_transfer_locked');
    expect(outcome.body.error).toMatch(/epic card/);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(released).toEqual(['k1']);
  });

  it("still starts an epic card's worker on a project that has not moved", () => {
    mocks.phase = null;
    mocks.start.mockReturnValue({
      status: 'started',
      sessionId: 'worker',
      agentId: 'web-dev',
      name: 'Card',
      mode: 'merge',
    });
    expect(dispatch('manager').status).toBe(201);
    expect(mocks.start).toHaveBeenCalledOnce();
  });
});
