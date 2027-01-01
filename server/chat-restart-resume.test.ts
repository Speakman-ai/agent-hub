/**
 * What `handleChat` does for a turn a restart interrupted: automated turns wait
 * for it, a person's message does not, and the resume is recorded as started
 * only once the turn has its task row.
 */
import './test/setup.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { clearBootResumePending, markBootResumePending } from './boot-resume-pending.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getDb, getStmts } from './db.js';
import { getRestartResume, saveRestartResume } from './restart-resumes.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import type { Agent, ChatMessage, EnrichedAgent, MessageQueueRow, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const sessions: string[] = [];
afterEach(() => sessions.splice(0).forEach(clearBootResumePending));

function setup(state: 'waiting' | 'started') {
  const sessionId = randomUUID();
  const agentId = `agent-${sessionId}`;
  sessions.push(sessionId);
  const stmts = getStmts();
  stmts.createSession.run(sessionId, agentId, 'S', 'claude-code', 'claude-opus-4-8', 0, 0, 1);
  const none = [null, null, null];
  stmts.addMessage.run(`n-${sessionId}`, sessionId, 'assistant', 'notice', ...none, ...none, null);
  saveRestartResume(stmts, {
    ...{ session_id: sessionId, agent_id: agentId, content: 'c', work: 'w', state, run: null },
    ...{ notice_message_id: `n-${sessionId}`, interrupted_at: Date.now() },
  });
  const agent = { id: agentId, name: 'Dev', engine: 'claude-code' } as Agent;
  const project = { id: 'p', name: 'P', cwd: '/tmp', ahw: '/tmp', agents: [] } as Project;
  const enriched = { ...agent, projectId: 'p', cwd: '/tmp', ahw: '/tmp', workspace: '/tmp' };
  // The task row as it was when the turn got one; the stand-in CLI ends at once.
  const states: Array<string | undefined> = [];
  const deps: ChatHandlerDeps = {
    broadcast: (data) => {
      if (data.type === 'thinking') states.push(getRestartResume(stmts, sessionId)?.state);
    },
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: () => enriched as EnrichedAgent,
    activeProcesses: new Map<string, ActiveChatProcess>(),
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
  const { handleChat } = createChatHandler(deps);
  const send = (content: string, flags: Partial<ChatMessage> = {}) =>
    handleChat(null, { type: 'chat', agentId, sessionId, content, ...flags });
  const queued = () =>
    (getStmts().getQueuedMessages.all(sessionId) as MessageQueueRow[]).map((m) => m.content);
  return { sessionId, send, queued, states };
}

describe('handleChat around an interrupted turn', () => {
  it('queues an automated turn while the interrupted one waits to resume', async () => {
    const { sessionId, send, queued, states } = setup('waiting');
    markBootResumePending(sessionId);
    await send('A background command finished.');
    expect(queued()).toEqual(['A background command finished.']);
    expect(states).toEqual([]);
  });

  it("runs a person's message right away", async () => {
    const { sessionId, send, queued, states } = setup('waiting');
    markBootResumePending(sessionId);
    await send('Do it differently', { _sentByPerson: true });
    expect(queued()).toEqual([]);
    expect(states).toEqual(['owed']);
  });

  it('runs the resume itself and records it as started', async () => {
    const { sessionId, send, states } = setup('waiting');
    markBootResumePending(sessionId);
    await send('The server restarted while you were working.', { _autoResume: true });
    expect(states).toEqual(['started']);
  });

  it('keeps the record through the later hops of the turn, not through a new turn', async () => {
    const hop = setup('started');
    await hop.send('Go on', { _autoContinuation: true } as Partial<ChatMessage>);
    expect(hop.states).toEqual(['started']);
    const fresh = setup('started');
    await fresh.send('Something else');
    expect(fresh.states).toEqual(['owed']);
  });

  it('removes the record with the session', () => {
    const { sessionId } = setup('waiting');
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    expect(getRestartResume(getStmts(), sessionId)).toBeNull();
  });
});
