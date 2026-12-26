/**
 * Only a person's message ends an epic manager's wait for a decision. Runs the
 * real handleChat up to the point where a turn is recognised as a person's.
 */
import './test/setup.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { setEpicManager, type EpicManager } from './epic-manager.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

async function send(flags: Record<string, unknown>): Promise<number> {
  const agentId = `mgr-agent-${randomUUID()}`;
  const sessionId = `mgr-sess-${randomUUID()}`;
  getStmts().createSession.run(sessionId, agentId, 'Epic', 'claude-code', 'm', 0, 0, 1);
  const agent = { id: agentId, name: 'Lead', engine: 'claude-code' } as Agent;
  const project = {
    id: 'proj-mgr',
    name: 'P',
    cwd: '/tmp',
    ahw: '/tmp',
    agents: [],
  } as unknown as Project;
  const enriched = {
    ...agent,
    projectId: project.id,
    cwd: '/tmp',
    ahw: '/tmp',
    workspace: '/tmp',
  } as unknown as EnrichedAgent;
  const deps: ChatHandlerDeps = {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: () => ({ project, agent }),
    getEnrichedAgent: () => enriched,
    activeProcesses: new Map(),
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
  const notePersonMessage = vi.fn();
  setEpicManager({ notePersonMessage } as unknown as EpicManager);
  const { handleChat } = createChatHandler(deps);
  await handleChat(null, {
    type: 'chat',
    agentId,
    sessionId,
    content: 'hello',
    ...flags,
  } as Parameters<typeof handleChat>[1]);
  return notePersonMessage.mock.calls.filter(([id]) => id === sessionId).length;
}

afterEach(() => setEpicManager(null));

describe('person messages reach the epic manager', () => {
  it('a typed message counts', async () => {
    expect(await send({})).toBe(1);
  });

  it.each([
    ['an epic manager wake', { _epicManagerWake: true }],
    ['a poller run', { _sessionPollerRun: true }],
    ['a crash-resume', { _autoResume: true }],
  ])('%s does not', async (_name, flags) => {
    expect(await send(flags)).toBe(0);
  });
});
