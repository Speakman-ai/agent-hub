/**
 * A desktop-run session's turns go to the owner's desktop runner. handleChat
 * refuses everyone but the owner and never reaches the CLI spawn.
 */
import './test/setup.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import { setSessionOwner } from './session-ownership.js';
import { desktopRunnerRegistry, type RunnerRegistration } from './desktop-runner/registry.js';
import type { HubToRunnerFrame } from '../shared/utils/desktopRunnerProtocol.js';
import type { Agent, EnrichedAgent, MessageRow, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

let registration: RunnerRegistration | null = null;
afterEach(() => {
  registration?.unregister();
  registration = null;
});

function setup() {
  const prefix = `drs-${randomUUID().slice(0, 8)}`;
  const agentId = `${prefix}-agent`;
  const sessionId = `${prefix}-sess`;
  const projectId = `${prefix}-proj`;
  const stmts = getStmts();
  stmts.createSession.run(sessionId, agentId, 'desktop', 'claude-code', 'opus', 0, 0, 1);
  stmts.setSessionDesktopRunner.run('mac-1', 'Alice Mac', sessionId);
  setSessionOwner(sessionId, 'alice');
  const sent: HubToRunnerFrame[] = [];
  registration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: projectId, folderName: 'proj' }],
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
  const agent = { id: agentId, name: 'Dev', engine: 'claude-code', role: 'dev' } as Agent;
  const project = {
    id: projectId,
    name: 'p',
    cwd: '/tmp',
    ahw: '/tmp',
    agents: [],
  } as unknown as Project;
  const broadcasts: Array<Record<string, unknown>> = [];
  const getClaudeBin = vi.fn(() => '/bin/true');
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const deps: ChatHandlerDeps = {
    broadcast: (d: Record<string, unknown>) => {
      broadcasts.push(d);
    },
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) =>
      id === agentId
        ? ({ ...agent, projectId: project.id, cwd: '/tmp', ahw: '/tmp' } as EnrichedAgent)
        : null,
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin,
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
  // The desktop app on the session's machine tags its chat socket with its machine id.
  const ws = (userId: string | null, machineId: string | null = 'mac-1') => ({
    send: vi.fn(),
    readyState: 1,
    _authUserId: userId,
    _clientMachineId: machineId,
  });
  return {
    ...createChatHandler(deps),
    agentId,
    sessionId,
    stmts,
    sent,
    broadcasts,
    getClaudeBin,
    activeProcesses,
    ws,
  };
}

const errorsSent = (ws: { send: ReturnType<typeof vi.fn> }) =>
  ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw))).filter((m) => m.type === 'error');

describe('handleChat on a desktop-run session', () => {
  it("runs the owner's message on the runner and never spawns a CLI", async () => {
    const t = setup();
    const owner = t.ws('alice');
    const run = t.handleChat(owner as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'fix the build',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(turn.sessionId).toBe(t.sessionId);
    expect(turn.message).toContain('fix the build');
    expect(turn.systemPrompt.length).toBeGreaterThan(0);
    expect(t.activeProcesses.get(t.sessionId)?.kind).toBe('guest');

    registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
    await run;
    expect(t.getClaudeBin).not.toHaveBeenCalled();
    expect(t.activeProcesses.has(t.sessionId)).toBe(false);
    const stored = t.stmts.getMessages.all(t.sessionId) as MessageRow[];
    expect(stored.map((m) => [m.role, m.content])).toEqual([['user', 'fix the build']]);
  }, 20_000);

  it('refuses another user and stores nothing', async () => {
    const t = setup();
    const bob = t.ws('bob');
    await t.handleChat(bob as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'hi',
    });
    expect(errorsSent(bob)[0].error).toBe(
      'This session runs on Alice Mac. Only its owner can send it messages.',
    );
    expect(t.stmts.getMessages.all(t.sessionId)).toHaveLength(0);
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
  });

  it('refuses a poller run and a server-side sender', async () => {
    const t = setup();
    await t.handleChat(null, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'scheduled check',
      _sessionPollerRun: true,
    } as never);
    await t.handleChat(null, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'from REST',
    });
    expect(t.stmts.getMessages.all(t.sessionId)).toHaveLength(0);
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    expect(t.getClaudeBin).not.toHaveBeenCalled();
  });

  it('leaves an offline message when the machine is not connected', async () => {
    const t = setup();
    registration!.unregister();
    registration = null;
    await t.handleChat(t.ws('alice') as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'are you there',
    });
    const err = t.broadcasts.find((b) => b.type === 'error');
    expect(String(err?.error)).toMatch(/^Offline: Alice Mac is not connected/);
    expect(t.getClaudeBin).not.toHaveBeenCalled();
  }, 20_000);
});
