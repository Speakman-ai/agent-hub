import { createLocalRunnerHost, type LocalRunnerHostDeps } from './local-host.js';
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
