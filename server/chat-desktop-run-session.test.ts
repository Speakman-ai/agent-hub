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
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
} from '../shared/utils/desktopRunnerProtocol.js';
import type { Agent, EnrichedAgent, MessageRow, Project } from './types.js';
import { getDb } from './db.js';
import {
  attachHeldTurnDelivery,
  DesktopHeldTurnStore,
  setDesktopHeldTurnStore,
} from './desktop-runner/held-turns.js';
import { queuedDesktopTurnSource } from './desktop-runner/turn-policy.js';
import type { MessageQueueRow } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

let registration: RunnerRegistration | null = null;
afterEach(() => {
  registration?.unregister();
  registration = null;
  setDesktopHeldTurnStore(null);
});

function connectRunner(
  projectId: string,
  sent: HubToRunnerFrame[],
  automatedTurns?: boolean,
  capabilities?: DesktopRunnerCapability[],
) {
  registration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: projectId, folderName: 'proj' }],
      ...(automatedTurns !== undefined ? { automatedTurns } : {}),
      ...(capabilities ? { capabilities } : {}),
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
}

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
    projectId,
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

  it("runs a forwarded session's first prompt as the owner typing on that machine", async () => {
    const t = setup();
    const run = t.handleChat(null, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'forwarded work',
      _desktopTurnPerson: { userId: 'alice', machineId: 'mac-1' },
    } as never);
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(turn.automation).toBeUndefined();
    registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
    await run;
    registration!.unregister();

    const other = setup();
    await other.handleChat(null, {
      type: 'chat',
      agentId: other.agentId,
      sessionId: other.sessionId,
      content: 'forwarded by someone else',
      _desktopTurnPerson: { userId: 'bob', machineId: 'mac-1' },
    } as never);
    expect(other.sent.some((f) => f.type === 'turn')).toBe(false);
  }, 20_000);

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

  describe('automation acting for the owner', () => {
    const pollerRun = (t: ReturnType<typeof setup>, actingForUserId: string | null) =>
      t.handleChat(null, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: 'scheduled check',
        _sessionPollerRun: true,
        _desktopTurnSource: { kind: 'poller', actingForUserId, ref: 'p1' },
      } as never);
    const systemRows = (t: ReturnType<typeof setup>) =>
      (t.stmts.getMessages.all(t.sessionId) as MessageRow[]).filter((m) => m.role === 'system');

    it('runs a poller the owner started and records what started it', async () => {
      const t = setup();
      const run = pollerRun(t, 'alice');
      await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
        timeout: 10_000,
      });
      const turn = t.sent.find((f) => f.type === 'turn') as Extract<
        HubToRunnerFrame,
        { type: 'turn' }
      >;
      expect(turn.automation).toEqual({ source: 'poller', actingForUserId: 'alice', ref: 'p1' });
      registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
      await run;
      const user = (t.stmts.getMessages.all(t.sessionId) as MessageRow[]).find(
        (m) => m.role === 'user',
      )!;
      expect(JSON.parse(String(user.metadata))).toEqual({
        desktopTurnSource: { kind: 'poller', actingForUserId: 'alice', ref: 'p1' },
      });
    }, 20_000);

    it('refuses a poller someone else started, saying so in the session', async () => {
      const t = setup();
      await pollerRun(t, 'bob');
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      const rows = systemRows(t);
      expect(rows.map((m) => m.content)).toEqual([
        'A session poller cannot start a turn on this session: it runs on Alice Mac, and someone other than its owner set it up.',
      ]);
      expect(JSON.parse(String(rows[0]!.metadata))).toMatchObject({
        kind: 'desktop_turn_refused',
        code: 'not_owners_automation',
      });
    });

    it('refuses when the machine turned automated turns off', async () => {
      const t = setup();
      registration!.unregister();
      connectRunner(t.projectId, t.sent, false);
      await pollerRun(t, 'alice');
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      expect(systemRows(t).map((m) => m.content)).toEqual([
        'A session poller did not run: automated turns are turned off in the desktop app on Alice Mac.',
      ]);
    });

    it('holds the turn while the machine is offline and runs it on reconnect', async () => {
      const t = setup();
      const store = new DesktopHeldTurnStore(getDb(), { ttlMs: 60_000 });
      setDesktopHeldTurnStore(store);
      const delivery = attachHeldTurnDelivery({
        store,
        registry: desktopRunnerRegistry,
        deliver: (turn) =>
          t.handleChat(null, {
            ...(turn.payload as Record<string, unknown>),
            _desktopTurnSource: turn.source,
          } as never),
        onExpired: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
      });
      try {
        registration!.unregister();
        registration = null;
        await pollerRun(t, 'alice');
        expect(store.countForSession(t.sessionId)).toBe(1);
        expect(systemRows(t).map((m) => m.content)).toEqual([
          'Waiting for Alice Mac: a session poller will run when it reconnects.',
        ]);
        expect(t.stmts.getMessages.all(t.sessionId)).toHaveLength(1);

        connectRunner(t.projectId, t.sent);
        await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
          timeout: 10_000,
        });
        const turn = t.sent.find((f) => f.type === 'turn') as Extract<
          HubToRunnerFrame,
          { type: 'turn' }
        >;
        expect(turn.message).toContain('scheduled check');
        expect(turn.automation?.source).toBe('poller');
        expect(store.countForSession(t.sessionId)).toBe(0);
        registration!.handleFrame({
          type: 'turn-done',
          turnId: turn.turnId,
          sessionId: t.sessionId,
        });
      } finally {
        delivery.stop();
      }
    }, 20_000);

    it('keeps the source on a queued turn and holds it if the machine dropped before dequeue', async () => {
      const t = setup();
      const store = new DesktopHeldTurnStore(getDb(), { ttlMs: 60_000 });
      setDesktopHeldTurnStore(store);
      // Busy session: the poller run is queued.
      t.activeProcesses.set(t.sessionId, { kind: 'guest', kill: () => true } as never);
      await pollerRun(t, 'alice');
      const queued = t.stmts.getNextQueuedMessage.get(t.sessionId) as MessageQueueRow;
      expect(JSON.parse(String(queued.desktop_turn_source))).toEqual({
        kind: 'poller',
        actingForUserId: 'alice',
        ref: 'p1',
      });

      // The machine disconnects, then the queue drains as index.ts drainQueue does.
      t.activeProcesses.delete(t.sessionId);
      registration!.unregister();
      registration = null;
      t.stmts.dequeueMessage.run(queued.id);
      await t.handleChat(null, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: queued.content,
        _fromQueue: true,
        _existingMsgId: queued.id,
        ...queuedDesktopTurnSource(queued.desktop_turn_source),
      } as never);
      expect(store.countForSession(t.sessionId)).toBe(1);
      expect(t.broadcasts.some((b) => b.type === 'error')).toBe(false);
      expect(systemRows(t).map((m) => m.content)).toContain(
        'Waiting for Alice Mac: a session poller will run when it reconnects.',
      );
    });
  });

  describe('epic manager wake-ups on a manager session that runs on the machine', () => {
    const wake = (t: ReturnType<typeof setup>, actingForUserId: string | null) =>
      t.handleChat(null, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: '## Epic manager wake-up',
        _epicManagerWake: true,
        _desktopTurnSource: { kind: 'epic-manager', actingForUserId, ref: 'epic-1' },
      } as never);
    const managerSession = (t: ReturnType<typeof setup>, mode: 'orchestrate' | 'scoping') => {
      t.stmts.updateSessionMode.run(mode, t.sessionId);
      if (mode === 'scoping') t.stmts.setSessionEpicPlanning.run(0, t.sessionId);
      registration!.unregister();
      connectRunner(t.projectId, t.sent, undefined, ['turn-access']);
    };

    for (const mode of ['orchestrate', 'scoping'] as const) {
      it(`runs the wake on the machine as the owner's epic, read-only (${mode})`, async () => {
        const t = setup();
        managerSession(t, mode);
        const run = wake(t, 'alice');
        await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
          timeout: 10_000,
        });
        const turn = t.sent.find((f) => f.type === 'turn') as Extract<
          HubToRunnerFrame,
          { type: 'turn' }
        >;
        expect(turn.message).toContain('Epic manager wake-up');
        expect(turn.automation).toEqual({
          source: 'epic-manager',
          actingForUserId: 'alice',
          ref: 'epic-1',
        });
        // The Hub's read-only git guard and edit block go with the turn.
        expect(turn.access).toMatchObject({ blockCodeMutationTools: true, blockGitWrites: true });
        registration!.handleFrame({
          type: 'turn-done',
          turnId: turn.turnId,
          sessionId: t.sessionId,
        });
        await run;
        expect(t.getClaudeBin).not.toHaveBeenCalled();
      }, 20_000);
    }

    it('refuses a wake for an epic someone else started, saying so in the session', async () => {
      const t = setup();
      managerSession(t, 'orchestrate');
      await wake(t, 'bob');
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      const rows = (t.stmts.getMessages.all(t.sessionId) as MessageRow[]).filter(
        (m) => m.role === 'system',
      );
      expect(rows.map((m) => m.content)).toEqual([
        'The epic manager cannot start a turn on this session: it runs on Alice Mac, and someone other than its owner set it up.',
      ]);
    });

    it('refuses a wake when the machine turned automated turns off', async () => {
      const t = setup();
      t.stmts.updateSessionMode.run('orchestrate', t.sessionId);
      registration!.unregister();
      connectRunner(t.projectId, t.sent, false, ['turn-access']);
      await wake(t, 'alice');
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      const rows = (t.stmts.getMessages.all(t.sessionId) as MessageRow[]).filter(
        (m) => m.role === 'system',
      );
      expect(rows.map((m) => m.content)).toEqual([
        'The epic manager did not run: automated turns are turned off in the desktop app on Alice Mac.',
      ]);
    });
  });
});
