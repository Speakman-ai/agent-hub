/**
 * An epic manager message sent to a busy worker is queued, then drained once
 * the worker frees. The drained turn must still count as automated: it must
 * not rename the worker's auto-titled session (and the card and PR titles
 * derived from it). Runs the real handleChat busy-enqueue and the real drain
 * message builder.
 */
import './test/setup.js';
import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'crypto';
import type { ChildProcess } from 'child_process';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import { wrapHostChildProcess } from './active-chat-process.js';
import { drainedQueueChatMessage, type DrainedQueueRow } from './queued-turn-kind.js';
import type { Agent, EnrichedAgent, Project, SessionRow } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

function handlerFor(agentId: string, activeProcesses: Map<string, ActiveChatProcess>) {
  const agent = { id: agentId, name: 'Worker', engine: 'claude-code' } as Agent;
  const project = {
    id: 'proj-queued-mgr',
    name: 'Queued manager project',
    cwd: '/tmp',
    ahw: '/tmp',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Worker',
    engine: 'claude-code',
    projectId: 'proj-queued-mgr',
    cwd: '/tmp',
    ahw: '/tmp',
    workspace: '/tmp',
  } as EnrichedAgent;
  const deps: ChatHandlerDeps = {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => '/bin/true',
    getCursorBin: () => '/bin/true',
    getGeminiBin: () => '/bin/true',
    getCodexBin: () => '/bin/true',
    getGrokBin: () => '/bin/true',
    uploadsDir: '/tmp',
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => '/tmp'),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
  return createChatHandler(deps).handleChat;
}

describe('queued epic manager message', () => {
  it('keeps its automated identity through the queue and does not rename the worker', async () => {
    const suffix = randomUUID().slice(0, 8);
    const agentId = `qmgr-agent-${suffix}`;
    const sessionId = `qmgr-sess-${suffix}`;
    const initialName = 'Ship structure pack';
    const stmts = getStmts();
    stmts.createSession.run(
      sessionId,
      agentId,
      initialName,
      'claude-code',
      'claude-opus-4-8',
      0,
      0,
      1,
    );
    stmts.updateSessionNameWithTitleSource.run(initialName, 'auto', sessionId);

    const activeProcesses = new Map<string, ActiveChatProcess>([
      [sessionId, wrapHostChildProcess({ pid: 4243 } as ChildProcess)],
    ]);
    const handleChat = handlerFor(agentId, activeProcesses);
    let accepted: boolean | null = null;

    await handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: 'Message from the epic manager: continue placing the park build',
      _epicManagerMessage: true,
      _onUserMessagePersisted: (ok: boolean) => {
        accepted = ok;
      },
    } as Parameters<typeof handleChat>[1]);

    expect(accepted).toBe(true);
    const row = stmts.getNextQueuedMessage.get(sessionId) as DrainedQueueRow;
    expect(row.turn_kind).toBe('epic_manager_message');

    // The worker frees; the queue drains the row the way index.ts does.
    activeProcesses.clear();
    stmts.dequeueMessage.run(row.id);
    const drained = drainedQueueChatMessage(row);
    expect(drained).toMatchObject({ _fromQueue: true, _epicManagerMessage: true });
    await handleChat(null, drained as unknown as Parameters<typeof handleChat>[1]);

    expect((stmts.getSession.get(sessionId) as SessionRow).name).toBe(initialName);
  });

  it('positive control: a drained typed message still renames an auto title', async () => {
    const suffix = randomUUID().slice(0, 8);
    const agentId = `qmgr-agent-${suffix}`;
    const sessionId = `qmgr-sess-${suffix}`;
    const stmts = getStmts();
    stmts.createSession.run(
      sessionId,
      agentId,
      'Old topic',
      'claude-code',
      'claude-opus-4-8',
      0,
      0,
      1,
    );
    stmts.updateSessionNameWithTitleSource.run('Old topic', 'auto', sessionId);
    const activeProcesses = new Map<string, ActiveChatProcess>([
      [sessionId, wrapHostChildProcess({ pid: 4244 } as ChildProcess)],
    ]);
    const handleChat = handlerFor(agentId, activeProcesses);

    await handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: 'Add a dark mode toggle to settings',
    } as Parameters<typeof handleChat>[1]);
    const row = stmts.getNextQueuedMessage.get(sessionId) as DrainedQueueRow;
    expect(row.turn_kind ?? null).toBeNull();

    activeProcesses.clear();
    stmts.dequeueMessage.run(row.id);
    await handleChat(
      null,
      drainedQueueChatMessage(row) as unknown as Parameters<typeof handleChat>[1],
    );

    expect((stmts.getSession.get(sessionId) as SessionRow).name).toBe(
      'Add a dark mode toggle to settings',
    );
  });
});
