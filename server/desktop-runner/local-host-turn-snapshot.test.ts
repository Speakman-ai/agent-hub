import { createLocalRunnerHost, type LocalRunnerHostDeps } from './local-host.js';
import { buildRunCancelledSystemMessage } from '../process-termination.js';
import {
  DESKTOP_RUNNER_IPC_IN,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT,
  type HubTurnFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';

const HUB = 'https://hub.example.com';

type Sent = { type: string; id?: string; phase?: string; frame?: { type: string } };

function setup(overrides: Partial<LocalRunnerHostDeps> = {}) {
  const log: string[] = [];
  const sent: Sent[] = [];
  let busy = false;
  const deps: LocalRunnerHostDeps = {
    getProjects: () => [
      {
        id: 'local-proj',
        cwd: '/work/repo',
        agents: [{ id: 'local-proj-dev', role: 'dev', engine: 'claude-code' }],
        remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
      },
    ],
    getSession: () => undefined,
    createSession: () => {},
    setSessionEngine: () => {},
    setEngineSessionId: () => {},
    isKnownEngine: () => true,
    defaultModel: () => 'm',
    handleChat: vi.fn(async () => {
      log.push('chat');
      busy = false;
    }),
    handleCancel: vi.fn(),
    isSessionBusy: () => busy,
    addBroadcastTap: () => () => {},
    setSystemPrompt: () => {},
    clearSystemPrompt: () => {},
    ptyHost: { attach: vi.fn(), get: vi.fn() },
    send: (msg) => {
      const m = msg as Sent;
      sent.push(m);
      if (m.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT) log.push(`snapshot:${m.phase}`);
      else if (m.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL) log.push('cancel');
      else if (m.frame) log.push(m.frame.type);
    },
    snapshotTurns: true,
    idlePollMs: 1,
    idleChecks: 1,
    logger: { warn: () => {} },
    ...overrides,
  };
  const host = createLocalRunnerHost(deps);
  const answer = (phase: 'start' | 'end') => {
    const req = sent.find((m) => m.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT && m.phase === phase);
    host.handleMessage({ type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT, id: req!.id });
  };
  return { host, log, sent, answer, deps };
}

const turn: HubTurnFrame = {
  type: 'turn',
  turnId: 't1',
  sessionId: 's1',
  remoteProjectId: 'cloud-proj',
  agentId: 'cloud-proj-dev',
  engine: 'claude-code',
  model: null,
  message: 'edit things',
  systemPrompt: 'P',
};

const inbound = { type: DESKTOP_RUNNER_IPC_IN, hubUrl: HUB, hubId: 'hub-1', frame: turn };

describe('turn snapshots for Code mode', () => {
  it('snapshots before the CLI starts and before the turn is reported done', async () => {
    const t = setup();
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('snapshot:start'));
    // The CLI waits for the start snapshot.
    await new Promise((r) => setTimeout(r, 10));
    expect(t.log).not.toContain('chat');
    t.answer('start');
    await vi.waitFor(() => expect(t.log).toContain('snapshot:end'));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.log).not.toContain('turn-done');
    t.answer('end');
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    expect(t.log).toEqual(['snapshot:start', 'chat', 'snapshot:end', 'turn-done']);
    expect(t.sent.find((m) => m.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT)).toMatchObject({
      sessionId: 's1',
      turnId: 't1',
      folder: '/work/repo',
    });
  });

  it('does not start the chat when a mode change cancels it while the start snapshot is pending', async () => {
    const t = setup();
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('snapshot:start'));
    t.host.handleMessage({
      ...inbound,
      frame: { type: 'cancel', turnId: 't1', reason: 'mode_change' },
    });
    t.answer('start');
    await vi.waitFor(() => expect(t.log).toContain('snapshot:end'));
    t.answer('end');
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    expect(t.log).toEqual(['snapshot:start', 'snapshot:end', 'turn-done']);
    expect(t.deps.handleChat).not.toHaveBeenCalled();
    expect(t.sent.find((m) => m.frame?.type === 'turn-done')?.frame).toEqual({
      type: 'turn-done',
      turnId: 't1',
      sessionId: 's1',
      cancelled: true,
      unexplainedCancel: 'mode_change',
    });
  });

  it('starts a new local conversation when the Hub says the mode changed', async () => {
    const setSystemPrompt = vi.fn();
    const setEngineSessionId = vi.fn();
    const t = setup({ setSystemPrompt, setEngineSessionId });
    t.host.handleMessage({
      ...inbound,
      frame: {
        ...turn,
        newConversation: true,
        sessionMode: 'consult',
        finalizeAutomation: 'merge',
      },
    });
    await vi.waitFor(() => expect(t.log).toContain('snapshot:start'));
    t.answer('start');
    await vi.waitFor(() => expect(t.log).toContain('snapshot:end'));
    t.answer('end');
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    expect(setEngineSessionId).toHaveBeenCalledWith('s1', null);
    expect(setSystemPrompt).toHaveBeenCalledWith('s1', expect.any(String), null, {
      sessionMode: 'consult',
      finalizeAutomation: 'merge',
      rules: null,
    });

    // Confirms the reset to the Hub, before the turn ends.
    const frames = t.sent.map(
      (m) => m.frame as { type: string; event?: { type?: string } } | undefined,
    );
    const ack = frames.findIndex(
      (f) => f?.type === 'event' && f.event?.type === 'conversation_reset',
    );
    expect(ack).toBeGreaterThanOrEqual(0);
    expect(ack).toBeLessThan(frames.findIndex((f) => f?.type === 'turn-done'));
  });

  it('reports a mode-change cancel that lands after the chat as unexplained', async () => {
    const t = setup();
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('snapshot:start'));
    t.answer('start');
    // The chat has ended and the end snapshot is pending: nothing on this
    // machine can write the cancel line now.
    await vi.waitFor(() => expect(t.log).toContain('snapshot:end'));
    t.host.handleMessage({
      ...inbound,
      frame: { type: 'cancel', turnId: 't1', reason: 'mode_change' },
    });
    t.answer('end');
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    expect(t.sent.find((m) => m.frame?.type === 'turn-done')?.frame).toMatchObject({
      cancelled: true,
      unexplainedCancel: 'mode_change',
    });
  });

  it('does not report the cancel as unexplained when the chat wrote its line', async () => {
    let tap: ((data: Record<string, unknown>) => void) | null = null;
    let finishChat!: () => void;
    const t = setup({
      addBroadcastTap: (fn) => {
        tap = fn;
        return () => {};
      },
      handleChat: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishChat = resolve;
          }),
      ),
      // The machine's chat path stops the CLI and writes the cancel line.
      handleCancel: vi.fn(() => {
        tap?.({
          type: 'message',
          sessionId: 's1',
          message: { role: 'system', content: buildRunCancelledSystemMessage('mode_change') },
        });
        finishChat();
      }),
    });
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('snapshot:start'));
    t.answer('start');
    await vi.waitFor(() => expect(tap).not.toBeNull());
    await new Promise((r) => setTimeout(r, 5));
    t.host.handleMessage({
      ...inbound,
      frame: { type: 'cancel', turnId: 't1', reason: 'mode_change' },
    });
    await vi.waitFor(() => expect(t.log).toContain('snapshot:end'));
    t.answer('end');
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    const done = t.sent.find((m) => m.frame?.type === 'turn-done')?.frame as Record<
      string,
      unknown
    >;
    expect(done).toMatchObject({ cancelled: true });
    expect(done.unexplainedCancel).toBeUndefined();
  });

  it('confirms no reset when it refuses the turn first', async () => {
    const setEngineSessionId = vi.fn();
    const t = setup({ setEngineSessionId, isSessionBusy: () => true });
    t.host.handleMessage({ ...inbound, frame: { ...turn, newConversation: true } });
    await vi.waitFor(() => expect(t.log).toContain('turn-error'));
    expect(setEngineSessionId).not.toHaveBeenCalledWith('s1', null);
    expect(
      t.sent.some(
        (m) =>
          (m.frame as { event?: { type?: string } } | undefined)?.event?.type ===
          'conversation_reset',
      ),
    ).toBe(false);
  });

  it('keeps the local conversation when the Hub does not ask for a new one', async () => {
    const setEngineSessionId = vi.fn();
    const t = setup({ setEngineSessionId });
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('snapshot:start'));
    t.answer('start');
    await vi.waitFor(() => expect(t.log).toContain('snapshot:end'));
    t.answer('end');
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    expect(setEngineSessionId).not.toHaveBeenCalledWith('s1', null);
  });

  it('takes the end snapshot when the turn fails', async () => {
    const t = setup({
      handleChat: vi.fn(async () => {
        throw new Error('CLI crashed');
      }),
    });
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('snapshot:start'));
    t.answer('start');
    await vi.waitFor(() => expect(t.log).toContain('snapshot:end'));
    t.answer('end');
    await vi.waitFor(() => expect(t.log).toContain('turn-error'));
    expect(t.log).toEqual(['snapshot:start', 'snapshot:end', 'turn-error']);
  });

  it('goes on without the snapshot when main does not answer, and cancels it in main', async () => {
    const t = setup({ turnSnapshotTimeoutMs: 5 });
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    expect(t.log).toEqual([
      'snapshot:start',
      'cancel',
      'chat',
      'snapshot:end',
      'cancel',
      'turn-done',
    ]);
    const start = t.sent.find((m) => m.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT)!;
    expect(t.sent.find((m) => m.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL)).toEqual({
      type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
      id: start.id,
    });
    // A late answer from main changes nothing.
    t.answer('start');
  });

  it('asks for nothing unless snapshots are turned on', async () => {
    const t = setup({ snapshotTurns: false });
    t.host.handleMessage(inbound);
    await vi.waitFor(() => expect(t.log).toContain('turn-done'));
    expect(t.log).toEqual(['chat', 'turn-done']);
  });
});
