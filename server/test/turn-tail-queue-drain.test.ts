/**
 * A message queued during a turn's end-of-turn tail stays queued until the
 * tail finishes, even when a session worktree lock is released meanwhile
 * (the release drains the queue for owners that have no turn of their own).
 */
import { randomUUID } from 'crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgent, createSession, getRequest } from './helpers.js';
import { routeDeps } from '../index.js';
import createChatHandler from '../chat.js';
import type { ActiveChatProcess } from '../active-chat-process.js';
import {
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { beginTurnTail, endTurnTail, isTurnTailPending } from '../session-turn-tail.js';

const tick = () => new Promise((r) => setImmediate(r));

vi.mock('../per-user-cli-spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../per-user-cli-spawn.js')>();
  return { ...actual, resolveSessionCliSpawnEnv: vi.fn(() => ({})) };
});

function makeChatHandler(worktreePath: string) {
  return createChatHandler({
    broadcast: vi.fn(),
    findAgent: routeDeps.findAgent,
    getEnrichedAgent: routeDeps.getEnrichedAgent,
    activeProcesses: new Map<string, ActiveChatProcess>(),
    autonomousProjects: new Set<string>(),
    getClaudeBin: () => '/bin/true',
    getCursorBin: () => '/bin/true',
    getGeminiBin: () => '/bin/true',
    getCodexBin: () => '/bin/true',
    getGrokBin: () => '/bin/true',
    uploadsDir: '/tmp',
    resolveSlashSkill: vi.fn(() => null),
    createCursorChat: undefined,
    ensureWorktree: vi.fn(async () => worktreePath),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  });
}

/** A session whose branch follow already released its lock while its tail still runs. */
async function sessionMidTail() {
  const request = await getRequest();
  const agent = await createAgent();
  const session = (await createSession({ agentId: agent.id as string })) as { id: string };
  routeDeps.stmts.updateSessionWorktreePath.run(
    `/tmp/agent-hub-tail-${session.id.slice(0, 8)}`,
    'agent-hub/x/tail',
    session.id,
  );
  beginTurnTail(session.id);
  expect(tryAcquireSessionWorktreeLock(session.id, 'branch-follow')).toBe(true);
  releaseSessionWorktreeLock(session.id, 'branch-follow');
  return { request, agent, session };
}

beforeAll(async () => {
  await getRequest();
}, 60_000);

describe('queue drain during the turn-end tail', () => {
  it('leaves a queued message for the tail when a lock is released mid-tail', async () => {
    await getRequest();
    const agent = await createAgent();
    const session = (await createSession({ agentId: agent.id as string })) as { id: string };
    const { stmts } = routeDeps;
    stmts.enqueueMessage.run(
      randomUUID(),
      session.id,
      agent.id,
      'Sent while the previous turn was wrapping up',
      null,
      0,
      0,
    );

    // The tail is running (auto-commit waits on the CLI to settle); a branch
    // follow started at turn end finishes first and releases its lock.
    beginTurnTail(session.id);
    try {
      expect(tryAcquireSessionWorktreeLock(session.id, 'branch-follow')).toBe(true);
      releaseSessionWorktreeLock(session.id, 'branch-follow');
      await tick();
      await tick();
      expect(stmts.getQueuedMessages.all(session.id)).toHaveLength(1);

      // A drain from anywhere else is deferred too.
      routeDeps.drainSessionQueue?.(session.id);
      expect(stmts.getQueuedMessages.all(session.id)).toHaveLength(1);
    } finally {
      endTurnTail(session.id);
    }
    expect(isTurnTailPending(session.id)).toBe(false);
  });

  it('queues a message sent directly while the tail runs, instead of starting it', async () => {
    const { agent, session } = await sessionMidTail();
    const drain = vi.spyOn(routeDeps, 'drainSessionQueue').mockImplementation(() => undefined);
    try {
      const { handleChat } = makeChatHandler(`/tmp/agent-hub-tail-${session.id.slice(0, 8)}`);
      await handleChat(null, {
        type: 'chat',
        agentId: agent.id as string,
        sessionId: session.id,
        content: 'Sent while the tail commits',
      });
      const queued = routeDeps.stmts.getQueuedMessages.all(session.id) as Array<{
        content: string;
      }>;
      expect(queued.map((q) => q.content)).toEqual(['Sent while the tail commits']);
    } finally {
      drain.mockRestore();
      endTurnTail(session.id);
    }
  });

  it('refuses a branch switch or retarget while the tail runs', async () => {
    const { request, session } = await sessionMidTail();
    const switchSpy = vi.spyOn(routeDeps, 'switchSessionWorkspaceBranch');
    try {
      const sw = await request
        .put(`/api/sessions/${session.id}/worktree-branch`)
        .send({ branch: 'feature/elsewhere' });
      expect(sw.status).toBe(409);
      expect(sw.body.error).toMatch(/while the session is active/);
      expect(switchSpy).not.toHaveBeenCalled();

      const target = await request
        .put(`/api/sessions/${session.id}/target-branch`)
        .send({ branch: 'release/9' });
      expect(target.status).toBe(409);
      expect(target.body.error).toMatch(/while the session is active/);
    } finally {
      switchSpy.mockRestore();
      endTurnTail(session.id);
    }
  });

  it('expires a tail that never ended, so a queued message is not stranded', () => {
    beginTurnTail('s-lost', 0);
    expect(isTurnTailPending('s-lost', 60_000)).toBe(true);
    expect(isTurnTailPending('s-lost', 16 * 60_000)).toBe(false);
  });
});
