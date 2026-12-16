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
import type { Agent, EnrichedAgent, MessageRow, Project, RouteDeps, SessionRow } from './types.js';
import {
  SESSION_MOVE_IN_FLIGHT_MESSAGE,
  sessionMoveInFlight,
  startMoveToMachine,
} from './desktop-runner/session-move.js';
import { getDb } from './db.js';
import {
  attachHeldTurnDelivery,
  DesktopHeldTurnStore,
  setDesktopHeldTurnStore,
} from './desktop-runner/held-turns.js';
import { queuedDesktopTurnSource } from './desktop-runner/turn-policy.js';
import { desktopTurnNoReplyMessage } from './desktop-runner/cloud-turn.js';
import {
  cancelQueuedMessage,
  isQueueHeldForBusyMachine,
  parseDesktopSentFrom,
  releaseBusyMachineHold,
} from './desktop-runner/queued-messages.js';
import { cancelSessionChatRun } from './session-chat-cancel.js';
import { holdQueuedMessagesOnStop, peekHeldQueuedMessages } from './held-queued-messages.js';
import { rmSync, writeFileSync } from 'fs';
import type { MessageQueueRow } from './types.js';
import { SessionPollerStore } from './session-pollers/session-poller-store.js';
import {
  SessionPollerScheduler,
  SESSION_POLLER_NOTIFY_EVENT,
} from './session-pollers/session-poller-scheduler.js';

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
    // The fake machine sent no reply, so the session says the turn ended empty.
    expect(stored.map((m) => [m.role, m.content])).toEqual([
      ['user', 'fix the build'],
      [
        'system',
        desktopTurnNoReplyMessage({
          kind: 'desktop',
          machineId: 'mac-1',
          machineName: 'Alice Mac',
        }),
      ],
    ]);
  }, 20_000);

  it('seeds the first turn after a move from the Hub with the transcript and its branch', async () => {
    const t = setup();
    registration?.unregister();
    connectRunner(t.projectId, t.sent, undefined, ['turn-mode', 'session-adopt']);
    t.stmts.addMessage.run(
      randomUUID(),
      t.sessionId,
      'user',
      'earlier question on the Hub',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    // The row as a move to the machine leaves it.
    getDb()
      .prepare(
        "UPDATE sessions SET runner_branch = 'agent-hub/dev/session-x', runner_worktree_name = NULL, runner_history_pending = 1, conversation_reset_pending = 1 WHERE id = ?",
      )
      .run(t.sessionId);
    const run = t.handleChat(t.ws('alice') as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'carry on',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(turn.message).toContain('earlier question on the Hub');
    expect(turn.message).toContain('carry on');
    expect(turn.checkoutBranch).toBe('agent-hub/dev/session-x');
    expect(turn.newConversation).toBe(true);
    // The machine resets its conversation, then fails before its CLI runs
    // (an engine preflight or worktree failure): the transcript stays due.
    registration!.handleFrame({
      type: 'event',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      event: { type: 'conversation_reset', sessionId: t.sessionId },
    });
    registration!.handleFrame({
      type: 'turn-error',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      code: 'failed',
      message: 'Could not create the session worktree.',
    });
    await run;
    const pending = () =>
      (t.stmts.getSession.get(t.sessionId) as { runner_history_pending: number })
        .runner_history_pending;
    expect(pending()).toBe(1);

    // The retry carries the transcript again; the CLI's reply clears it.
    const retry = t.handleChat(t.ws('alice') as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'try again',
    });
    await vi.waitFor(
      () => expect(t.sent.filter((f) => f.type === 'turn').length).toBeGreaterThan(1),
      { timeout: 10_000 },
    );
    const second = t.sent.filter((f) => f.type === 'turn').at(-1) as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(second.message).toContain('earlier question on the Hub');
    expect(second.message).toContain('try again');
    registration!.handleFrame({
      type: 'event',
      turnId: second.turnId,
      sessionId: t.sessionId,
      event: { type: 'stream', sessionId: t.sessionId, chunk: 'On it.' },
    });
    registration!.handleFrame({ type: 'turn-done', turnId: second.turnId, sessionId: t.sessionId });
    await retry;
    expect(pending()).toBe(0);
  }, 30_000);

  it('carries a message Stop held back, with its file, and clears it once the machine replies', async () => {
    const t = setup();
    registration?.unregister();
    connectRunner(t.projectId, t.sent, undefined, ['turn-mode', 'turn-attachments']);
    const filename = `held-${randomUUID().slice(0, 8)}.png`;
    writeFileSync(`/tmp/${filename}`, 'png-bytes');
    try {
      // A message queued mid-run, then Stop.
      const heldId = randomUUID();
      const heldAttachments = JSON.stringify([
        { filename, originalName: 'shot.png', contentType: 'image/png' },
      ]);
      t.stmts.addMessage.run(
        heldId,
        t.sessionId,
        'user',
        'look at this screenshot',
        null,
        null,
        heldAttachments,
        null,
        null,
        null,
        null,
      );
      t.stmts.enqueueMessage.run(
        heldId,
        t.sessionId,
        t.agentId,
        'look at this screenshot',
        heldAttachments,
        0,
        0,
      );
      expect(
        holdQueuedMessagesOnStop({ stmts: t.stmts, broadcast: () => {}, sessionId: t.sessionId }),
      ).toBe(1);

      const run = t.handleChat(t.ws('alice') as never, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: 'and this one',
      });
      await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
        timeout: 10_000,
      });
      const turn = t.sent.find((f) => f.type === 'turn') as Extract<
        HubToRunnerFrame,
        { type: 'turn' }
      >;
      expect(turn.message).toContain('look at this screenshot');
      expect(turn.message).toContain('and this one');
      expect(turn.attachments?.map((a) => a.filename)).toEqual([filename]);
      // Sent is not delivered: only the machine CLI's answer clears the flag.
      expect(peekHeldQueuedMessages(t.sessionId)).toHaveLength(1);
      registration!.handleFrame({
        type: 'event',
        turnId: turn.turnId,
        sessionId: t.sessionId,
        event: { type: 'stream', sessionId: t.sessionId, chunk: 'Looking.' },
      });
      registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
      await run;
      expect(peekHeldQueuedMessages(t.sessionId)).toEqual([]);
    } finally {
      rmSync(`/tmp/${filename}`, { force: true });
    }
  }, 30_000);

  it('refuses messages while a move to the machine is still cleaning up after the switch', async () => {
    const t = setup();
    registration?.unregister();
    connectRunner(t.projectId, t.sent, undefined, ['turn-mode', 'session-adopt']);
    // A Hub session that never opened its worktree: the move needs no git work.
    const hubId = `${t.sessionId}-hub`;
    t.stmts.createSession.run(hubId, t.agentId, 'cloud', 'claude-code', 'opus', 1, 0, 1);
    setSessionOwner(hubId, 'alice');
    let finishTeardown!: () => void;
    const teardown = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishTeardown = resolve;
        }),
    );
    const started = startMoveToMachine(
      {
        stmts: t.stmts,
        broadcast: () => {},
        activeProcesses: t.activeProcesses,
      } as unknown as RouteDeps,
      {
        project: { id: t.projectId, name: 'p', agents: [] } as unknown as Project,
        session: t.stmts.getSession.get(hubId) as SessionRow,
        userId: 'alice',
        machineId: 'mac-1',
        agentRole: 'dev',
        workflowProject: false,
      },
      { ownerOf: () => 'alice', teardownHubRuntime: teardown },
    );
    expect(started).toMatchObject({ ok: true });
    // The machine agrees to take the session (nothing to fetch).
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'adopt-branch')).toBe(true));
    const adopt = t.sent.find((f) => f.type === 'adopt-branch') as Extract<
      HubToRunnerFrame,
      { type: 'adopt-branch' }
    >;
    registration!.handleFrame({
      type: 'adopt-result',
      requestId: adopt.requestId,
      sessionId: hubId,
      ok: true,
    });
    // Switched to the machine, cleanup still running.
    await vi.waitFor(() => expect(teardown).toHaveBeenCalled());
    expect((t.stmts.getSession.get(hubId) as SessionRow).runner_machine_id).toBe('mac-1');

    const owner = t.ws('alice');
    await t.handleChat(owner as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: hubId,
      content: 'are you there?',
    });
    expect(errorsSent(owner).map((e) => e.error)).toEqual([SESSION_MOVE_IN_FLIGHT_MESSAGE]);
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    expect(t.stmts.getMessages.all(hubId) as MessageRow[]).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ content: 'are you there?' })]),
    );

    finishTeardown();
    await vi.waitFor(() => expect(sessionMoveInFlight(hubId)).toBe(false));
  }, 20_000);

  it('queues a message the machine refused as busy instead of dropping it', async () => {
    const t = setup();
    const run = t.handleChat(t.ws('alice') as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'is it because master was behind?',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    registration!.handleFrame({
      type: 'turn-error',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      code: 'busy',
      message: 'A turn is already running for this session on this computer (running for 9 min).',
    });
    await run;
    try {
      const queued = t.stmts.getQueuedMessages.all(t.sessionId) as MessageQueueRow[];
      expect(queued.map((q) => q.content)).toEqual(['is it because master was behind?']);
      const stored = t.stmts.getMessages.all(t.sessionId) as MessageRow[];
      // The transcript row keeps its id, so every device shows it as queued.
      expect(stored.find((m) => m.role === 'user')?.id).toBe(queued[0]!.id);
      expect(stored.some((m) => m.content.includes('⚠️ Error'))).toBe(false);
      expect(stored.find((m) => m.role === 'system')?.content).toContain(
        'Alice Mac is still running a turn for this session. It has been running for 9 min.',
      );
      expect(isQueueHeldForBusyMachine(t.sessionId)).toBe(true);
    } finally {
      releaseBusyMachineHold(t.sessionId);
    }
  }, 20_000);

  it('queues a message sent during the busy hold behind the refused one, without sending it', async () => {
    const t = setup();
    const runA = t.handleChat(t.ws('alice') as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'A',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    registration!.handleFrame({
      type: 'turn-error',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      code: 'busy',
      message: 'A turn is already running for this session on this computer.',
    });
    await runA;
    try {
      expect(isQueueHeldForBusyMachine(t.sessionId)).toBe(true);
      await t.handleChat(t.ws('alice') as never, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: 'B',
      });
      // B never went to the machine and waits behind A.
      expect(t.sent.filter((f) => f.type === 'turn')).toHaveLength(1);
      const queued = t.stmts.getQueuedMessages.all(t.sessionId) as MessageQueueRow[];
      expect(queued.map((q) => q.content)).toEqual(['A', 'B']);
    } finally {
      releaseBusyMachineHold(t.sessionId);
    }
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

  it.each([
    ['the web app or mobile (no machine id)', null],
    ['the desktop app on another machine', 'mac-2'],
  ])(
    "runs the owner's message from %s on the session's machine",
    async (_label, from) => {
      const t = setup();
      // A second machine of the same owner is connected too; the turn still goes to mac-1.
      const otherMachine: HubToRunnerFrame[] = [];
      const second = desktopRunnerRegistry.register(
        {
          userId: 'alice',
          machineId: 'mac-2',
          machineName: 'Alice Laptop',
          appVersion: '1',
          folders: [{ remoteProjectId: t.projectId, folderName: 'proj' }],
        },
        { send: (f) => (otherMachine.push(f), true), close: () => {} },
      );
      try {
        const run = t.handleChat(t.ws('alice', from) as never, {
          type: 'chat',
          agentId: t.agentId,
          sessionId: t.sessionId,
          content: 'from elsewhere',
        });
        await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
          timeout: 10_000,
        });
        const turn = t.sent.find((f) => f.type === 'turn') as Extract<
          HubToRunnerFrame,
          { type: 'turn' }
        >;
        expect(turn.sentFrom).toEqual({ machineId: from, sessionName: 'desktop' });
        expect(otherMachine.some((f) => f.type === 'turn')).toBe(false);
        registration!.handleFrame({
          type: 'turn-done',
          turnId: turn.turnId,
          sessionId: t.sessionId,
        });
        await run;
        const [userRow] = t.stmts.getMessages.all(t.sessionId) as MessageRow[];
        expect(JSON.parse(String(userRow.metadata))).toEqual({
          desktopSentFrom: { machineId: from },
        });
      } finally {
        second.unregister();
      }
    },
    20_000,
  );

  it('stops a turn from a device other than the one that runs it', async () => {
    const t = setup();
    const run = t.handleChat(t.ws('alice', 'mac-1') as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'long job',
    });
    await vi.waitFor(() => expect(t.activeProcesses.has(t.sessionId)).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    // Stop on the phone: the WebSocket checks ownership only, then cancels the run.
    cancelSessionChatRun({
      sessionId: t.sessionId,
      activeProcesses: t.activeProcesses,
      scheduleEscalation: () => {},
    });
    expect(t.sent).toContainEqual({ type: 'cancel', turnId: turn.turnId });
    registration!.handleFrame({
      type: 'turn-done',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      cancelled: true,
    });
    await run;
  }, 20_000);

  it('sends the device on the turn frame only for typed messages', async () => {
    const t = setup();
    const run = t.handleChat(t.ws('alice', 'mac-1') as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'on this machine',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(turn.sentFrom).toEqual({ machineId: 'mac-1', sessionName: 'desktop' });
    registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
    await run;
  }, 20_000);

  it("queues the owner's message while the machine is offline, and runs it after reconnect", async () => {
    const t = setup();
    registration!.unregister();
    registration = null;
    const phone = t.ws('alice', null);
    await t.handleChat(phone as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'are you there',
    });
    expect(errorsSent(phone)).toEqual([]);
    expect(t.broadcasts.find((b) => b.type === 'error')).toBeUndefined();
    const queued = t.stmts.getQueuedMessages.all(t.sessionId) as Array<
      MessageQueueRow & { desktop_sent_from: string | null }
    >;
    expect(queued.map((q) => q.content)).toEqual(['are you there']);
    expect(JSON.parse(String(queued[0].desktop_sent_from))).toEqual({
      machineId: null,
      userId: 'alice',
    });
    expect(
      t.broadcasts.find((b) => b.type === 'message' && (b.message as MessageRow).role === 'user'),
    ).toMatchObject({ message: { content: 'are you there', queued: true } });
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    expect(t.getClaudeBin).not.toHaveBeenCalled();

    // The machine reconnects and the queue drains as index.ts drainQueue does.
    connectRunner(t.projectId, t.sent);
    t.stmts.dequeueMessage.run(queued[0].id);
    const run = t.handleChat(null, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: queued[0].content,
      _fromQueue: true,
      _existingMsgId: queued[0].id,
      _desktopSentFrom: parseDesktopSentFrom(queued[0].desktop_sent_from)!,
    } as never);
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(turn.message).toContain('are you there');
    expect(turn.sentFrom).toEqual({ machineId: null, sessionName: 'desktop' });
    registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
    await run;
    const stored = t.stmts.getMessages.all(t.sessionId) as MessageRow[];
    expect(stored.filter((m) => m.role !== 'system').map((m) => [m.role, m.content])).toEqual([
      ['user', 'are you there'],
    ]);
  }, 20_000);

  it("refuses the owner's recovery key, an agent key bound to no session", async () => {
    const t = setup();
    const agent = { ...t.ws('alice'), _authViaAgentKey: true };
    await t.handleChat(
      agent as never,
      { type: 'chat', agentId: t.agentId, sessionId: t.sessionId, content: 'run this' } as never,
    );
    expect(
      errorsSent(agent)
        .map((m) => m.error)
        .join('\n'),
    ).toMatch(/An agent in another session cannot start a turn/);
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
  }, 20_000);

  it('refuses a non-owner socket that claims its message comes from the queue', async () => {
    const t = setup();
    const bob = t.ws('bob', 'mac-1');
    await t.handleChat(
      bob as never,
      {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: 'run this',
        _fromQueue: true,
        _desktopSentFrom: { machineId: 'mac-1', userId: 'alice' },
      } as never,
    );
    expect(
      errorsSent(bob)
        .map((m) => m.error)
        .join('\n'),
    ).toMatch(/Only its owner can send it messages/);
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
  }, 20_000);

  it('refuses a drained message whose recorded sender is not the owner', async () => {
    const t = setup();
    await t.handleChat(null, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'queued by someone else',
      _fromQueue: true,
      _existingMsgId: 'q-forged',
      _desktopSentFrom: { machineId: null, userId: 'bob' },
    } as never);
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    expect(t.getClaudeBin).not.toHaveBeenCalled();
  }, 20_000);

  it('puts a drained message back at the front when the machine drops before delivery', async () => {
    const t = setup();
    registration!.unregister();
    registration = null;
    for (const content of ['first', 'second']) {
      await t.handleChat(
        t.ws('alice', 'mac-2') as never,
        {
          type: 'chat',
          agentId: t.agentId,
          sessionId: t.sessionId,
          content,
          images: content === 'first' ? ['data:image/png;base64,AAAA'] : undefined,
        } as never,
      );
    }
    const [first] = t.stmts.getQueuedMessages.all(t.sessionId) as Array<
      MessageQueueRow & { desktop_sent_from: string | null }
    >;
    // drainQueue saw the machine online and removed the row; the machine then
    // dropped before the policy check in handleChat.
    t.stmts.dequeueMessage.run(first.id);
    await t.handleChat(null, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: first.content,
      images: first.attachments ? JSON.parse(first.attachments) : undefined,
      _fromQueue: true,
      _existingMsgId: first.id,
      _desktopSentFrom: parseDesktopSentFrom(first.desktop_sent_from)!,
    } as never);
    const queued = t.stmts.getQueuedMessages.all(t.sessionId) as Array<
      MessageQueueRow & { desktop_sent_from: string | null }
    >;
    expect(queued.map((q) => [q.id, q.content])).toEqual([
      [first.id, 'first'],
      [expect.any(String), 'second'],
    ]);
    expect(queued[0].attachments).toBe(first.attachments);
    expect(parseDesktopSentFrom(queued[0].desktop_sent_from)).toEqual({
      machineId: 'mac-2',
      userId: 'alice',
    });
    expect((t.stmts.getMessages.all(t.sessionId) as MessageRow[]).map((m) => m.content)).toEqual([
      'first',
      'second',
    ]);
    expect(t.broadcasts.find((b) => b.type === 'error')).toBeUndefined();
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
  }, 20_000);

  it('queues offline messages in order, and Cancel from another device removes one everywhere', async () => {
    const t = setup();
    registration!.unregister();
    registration = null;
    for (const content of ['first', 'second', 'third']) {
      await t.handleChat(t.ws('alice', 'mac-2') as never, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content,
      });
    }
    const queued = t.stmts.getQueuedMessages.all(t.sessionId) as MessageQueueRow[];
    expect(queued.map((q) => q.content)).toEqual(['first', 'second', 'third']);

    // Cancelled from the phone: the queue row and the transcript row both go.
    const broadcasts: Record<string, unknown>[] = [];
    expect(
      cancelQueuedMessage(
        { stmts: t.stmts, broadcast: (b) => broadcasts.push(b) },
        t.sessionId,
        queued[1].id,
      ),
    ).toBe(true);
    expect(
      (t.stmts.getQueuedMessages.all(t.sessionId) as MessageQueueRow[]).map((q) => q.content),
    ).toEqual(['first', 'third']);
    expect((t.stmts.getMessages.all(t.sessionId) as MessageRow[]).map((m) => m.content)).toEqual([
      'first',
      'third',
    ]);
    expect(broadcasts[0]).toEqual({
      type: 'queue_item_cancelled',
      sessionId: t.sessionId,
      messageId: queued[1].id,
    });
    // Already handed to a turn: nothing to cancel, the transcript keeps it.
    expect(
      cancelQueuedMessage({ stmts: t.stmts, broadcast: () => {} }, t.sessionId, queued[1].id),
    ).toBe(false);
  }, 20_000);

  it('refuses instead of queueing when the owner turned local sessions off there', async () => {
    const t = setup();
    registration!.unregister({ turnedOff: true });
    registration = null;
    const phone = t.ws('alice', null);
    await t.handleChat(phone as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'hello',
    });
    expect(errorsSent(phone)[0].error).toBe(
      'This session runs on Alice Mac, and local sessions for this Hub are turned off in the desktop app there. Turn them on to send messages.',
    );
    expect(t.stmts.getQueuedMessages.all(t.sessionId)).toHaveLength(0);
    expect(t.stmts.getMessages.all(t.sessionId)).toHaveLength(0);
  }, 20_000);

  it('refuses a non-owner with a forged machine id while the machine is offline', async () => {
    const t = setup();
    registration!.unregister();
    registration = null;
    const bob = t.ws('bob', 'mac-1');
    await t.handleChat(bob as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'let me in',
    });
    expect(errorsSent(bob)[0].error).toBe(
      'This session runs on Alice Mac. Only its owner can send it messages.',
    );
    expect(t.stmts.getQueuedMessages.all(t.sessionId)).toHaveLength(0);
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
    const managerWake = (t: ReturnType<typeof setup>) =>
      t.handleChat(null, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: 'scheduled check',
        _epicManagerWake: true,
        _desktopTurnSource: { kind: 'epic-manager', actingForUserId: 'alice', ref: 'e1' },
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

    it('skips a poller someone else started, saying so in the session', async () => {
      const t = setup();
      await pollerRun(t, 'bob');
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      const rows = systemRows(t);
      expect(rows.map((m) => m.content)).toEqual([
        'Poller run skipped: A session poller cannot start a turn on this session: it runs on Alice Mac, and someone other than its owner set it up.',
      ]);
      expect(JSON.parse(String(rows[0]!.metadata))).toMatchObject({
        kind: 'session_poller_skipped',
        code: 'not_owners_automation',
      });
    });

    it('skips a poller run when the machine turned automated turns off', async () => {
      const t = setup();
      registration!.unregister();
      connectRunner(t.projectId, t.sent, false);
      await pollerRun(t, 'alice');
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      expect(systemRows(t).map((m) => m.content)).toEqual([
        'Poller run skipped: automated turns are turned off in the desktop app on Alice Mac.',
      ]);
    });

    it('skips a poller run while the machine is offline instead of holding it', async () => {
      const t = setup();
      const store = new DesktopHeldTurnStore(getDb(), { ttlMs: 60_000 });
      setDesktopHeldTurnStore(store);
      registration!.unregister();
      registration = null;
      await pollerRun(t, 'alice');
      expect(store.countForSession(t.sessionId)).toBe(0);
      const rows = systemRows(t);
      expect(rows.map((m) => m.content)).toEqual(['Poller run skipped: Alice Mac is offline.']);
      expect(JSON.parse(String(rows[0]!.metadata))).toMatchObject({
        kind: 'session_poller_skipped',
        pollerId: 'p1',
        code: 'offline',
      });
    });

    /**
     * Runs one poller tick through the real scheduler and handleChat. The
     * scheduler's policy check says allow; `change` then alters the machine
     * before chat checks again.
     */
    async function pollerTickAfterChange(
      t: ReturnType<typeof setup>,
      change: () => void,
    ): Promise<{
      poller: ReturnType<SessionPollerStore['get']>;
      notes: string[];
      notified: Array<Record<string, unknown>>;
    }> {
      const pollers = new SessionPollerStore(getDb());
      const created = pollers.create({
        sessionId: t.sessionId,
        pollerId: `p-${t.sessionId}`,
        task: 'Check dev',
        intervalMinutes: 30,
        durationMinutes: 120,
        notifyEachRun: true,
        notifyOnComplete: true,
        createdBy: 'alice',
      }).poller;
      const events: Array<Record<string, unknown>> = [];
      const notes: string[] = [];
      let settled!: Promise<unknown>;
      const scheduler = new SessionPollerScheduler({
        store: pollers,
        getSession: () => ({ id: t.sessionId, agent_id: t.agentId, owner_user_id: 'alice' }),
        isSessionBusy: () => false,
        desktopTurnCheck: () => ({ decision: { action: 'allow' }, machine: 'Alice Mac' }),
        dispatchChat: (msg) => {
          change();
          settled = t.handleChat(null, msg as never);
          return settled;
        },
        getLatestAssistantText: () => 'previous report',
        broadcast: (e) => events.push(e),
        persistSystemMessage: (_id, content) => notes.push(content),
        logger: { log: () => {}, warn: () => {} },
      });
      scheduler.tick();
      await settled;
      await new Promise((r) => setTimeout(r, 0));
      return {
        poller: pollers.get(created.id),
        notes,
        notified: events.filter((e) => e.type === SESSION_POLLER_NOTIFY_EVENT),
      };
    }

    it('records a skip, not a run, when the machine drops between the policy check and the send', async () => {
      const t = setup();
      const { poller, notes, notified } = await pollerTickAfterChange(t, () => {
        registration!.unregister();
        registration = null;
      });
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      expect(poller).toMatchObject({
        runCount: 1,
        skippedRuns: 1,
        lastSkipReason: 'Alice Mac is offline.',
      });
      expect(notes).toEqual([
        'Poller run 1 skipped: Alice Mac is offline. Runs that fall due while it is offline are skipped; the next run after it reconnects goes ahead.',
      ]);
      expect(notified).toEqual([
        expect.objectContaining({ kind: 'skipped', body: 'Skipped: Alice Mac is offline.' }),
      ]);
      // Chat left the note to the scheduler, and no run report went out.
      expect(systemRows(t)).toHaveLength(0);
    });

    it('records a skip, not a run, when automated turns are switched off between the two checks', async () => {
      const t = setup();
      const { poller, notes, notified } = await pollerTickAfterChange(t, () => {
        registration!.unregister();
        connectRunner(t.projectId, t.sent, false);
      });
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      expect(poller).toMatchObject({
        runCount: 1,
        skippedRuns: 1,
        lastSkipReason: 'automated turns are turned off in the desktop app on Alice Mac.',
      });
      expect(notes).toEqual([
        'Poller run 1 skipped: automated turns are turned off in the desktop app on Alice Mac.',
      ]);
      expect(notified).toEqual([
        expect.objectContaining({ kind: 'skipped', title: 'Poller paused: Check dev' }),
      ]);
      expect(systemRows(t)).toHaveLength(0);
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
        await managerWake(t);
        expect(store.countForSession(t.sessionId)).toBe(1);
        expect(systemRows(t).map((m) => m.content)).toEqual([
          'Waiting for Alice Mac: the epic manager will run when it reconnects.',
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
        expect(turn.automation?.source).toBe('epic-manager');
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
      // Busy session: the wake-up is queued.
      t.activeProcesses.set(t.sessionId, { kind: 'guest', kill: () => true } as never);
      await managerWake(t);
      const queued = t.stmts.getNextQueuedMessage.get(t.sessionId) as MessageQueueRow;
      expect(JSON.parse(String(queued.desktop_turn_source))).toEqual({
        kind: 'epic-manager',
        actingForUserId: 'alice',
        ref: 'e1',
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
        'Waiting for Alice Mac: the epic manager will run when it reconnects.',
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
