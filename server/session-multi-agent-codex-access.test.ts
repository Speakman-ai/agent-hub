import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, EnrichedAgent, SessionRow, Stmts } from './types.js';

const spawnMock = vi.hoisted(() => vi.fn());
const resolveAccessMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: spawnMock };
});
vi.mock('./codex-ask-mode-access.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./codex-ask-mode-access.js')>();
  return { ...actual, resolveCodexAskModeAccess: resolveAccessMock };
});
vi.mock('./per-user-cli-spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./per-user-cli-spawn.js')>();
  return {
    ...actual,
    resolveSessionCliSpawnEnv: vi.fn(() => ({
      PATH: '/usr/bin',
      HOME: '/tmp',
      AGENT_HUB_API_KEY: 'k',
    })),
  };
});
vi.mock('./process-groups.js', () => ({ trackChild: vi.fn(), killProcessGroup: vi.fn() }));

const { handleMultiAgentCancel, handleMultiAgentChat, initSessionMultiAgent } =
  await import('./session-multi-agent.js');
const { askModeUnreadableMessage } = await import('./codex-ask-mode-access.js');
const { LANDLOCK_EXEC_PATH } = await import('./finalize/reviewer-read-access.js');

function fakeCodexProc(): EventEmitter & Record<string, unknown> {
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new PassThrough();
  proc.stdout = stdout;
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.pid = 4242;
  proc.kill = vi.fn();
  setImmediate(() => {
    stdout.write(
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'line 1 says hello' },
      }) + '\n',
    );
    stdout.end();
    setImmediate(() => proc.emit('close', 0));
  });
  return proc;
}

const cwd = '/tmp/advisor-worktree';
const primary = {
  id: 'primary',
  name: 'Lead',
  color: '#f00',
  engine: 'claude-code',
  projectId: 'p1',
  cwd,
} as EnrichedAgent;
const advisor = {
  id: 'advisor',
  name: 'Codex Reviewer',
  color: '#0f0',
  engine: 'codex-cli',
  projectId: 'p1',
  cwd,
} as EnrichedAgent;

function setup(sessionId: string) {
  const session = {
    id: sessionId,
    agent_id: 'primary',
    use_worktree: 0,
    max_turns: 10,
    worktree_path: cwd,
  } as SessionRow;
  const broadcast = vi.fn();
  const addMessage = vi.fn();
  initSessionMultiAgent({
    stmts: {
      getSession: { get: vi.fn(() => session) },
      getSessionAgents: {
        all: vi.fn(() => [
          { id: 'participant-1', agent_id: 'advisor', model: null, engine: 'codex-cli' },
        ]),
      },
      getMessages: { all: vi.fn(() => []) },
      addMessage: { run: addMessage },
      touchSession: { run: vi.fn() },
      getQueuedMessages: { all: vi.fn(() => []) },
      getNextQueuedMessage: { get: vi.fn(() => undefined) },
      dequeueMessage: { run: vi.fn() },
    } as unknown as Stmts,
    broadcast,
    getEnrichedAgent: vi.fn((id: string) => (id === 'advisor' ? advisor : primary)),
    buildEnrichedPrompt: vi.fn(() => 'sys'),
    getClaudeBin: vi.fn(() => '/bin/claude'),
    getCursorBin: vi.fn(() => '/bin/cursor'),
    getGeminiBin: vi.fn(() => '/bin/gemini'),
    getCodexBin: vi.fn(() => '/bin/codex'),
    getGrokBin: vi.fn(() => '/bin/grok'),
    getConfig: vi.fn(
      () =>
        ({
          dataDir: '/tmp',
          multiAgentTurnTimeoutMs: 5000,
          askModeSandboxMode: 'auto',
          codexDangerBypass: true,
        }) as unknown as AppConfig,
    ),
    getMaxQueueSize: vi.fn(() => 10),
    runExecutorTurn: vi.fn(async () => undefined),
  });
  return { broadcast, addMessage };
}

const run = (sessionId: string) =>
  handleMultiAgentChat(null, {
    type: 'chat',
    agentId: 'primary',
    sessionId,
    content: 'quote line 1 of README.md',
  });

beforeEach(() => {
  spawnMock.mockReset();
  resolveAccessMock.mockReset();
  spawnMock.mockImplementation(() => fakeCodexProc());
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('Codex advisor read access', () => {
  it('keeps the Codex read-only sandbox when the probe passes', async () => {
    resolveAccessMock.mockResolvedValue({ mode: 'sandbox' });
    setup('sess-codex-sandbox');
    await run('sess-codex-sandbox');

    expect(resolveAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ cwd, setting: 'auto', codexBin: '/bin/codex', kind: 'advisor' }),
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = spawnMock.mock.calls[0] as [string, string[], { cwd: string }];
    expect(bin).toBe('/bin/codex');
    expect(args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(opts.cwd).toBe(cwd);
  });

  it('launches through the Landlock launcher when the sandbox cannot start', async () => {
    resolveAccessMock.mockResolvedValue({
      mode: 'guarded',
      sandboxError: 'bwrap: No permissions to create a new namespace',
    });
    const { addMessage } = setup('sess-codex-guarded');
    await run('sess-codex-guarded');

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(bin).toBe('python3');
    expect(args.slice(0, 2)).toEqual(['-I', LANDLOCK_EXEC_PATH]);
    const sep = args.indexOf('--');
    expect(args[sep + 1]).toBe('/bin/codex');
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('read-only');
    // The worktree is not among the writable dirs.
    const flag = (name: string): string[] =>
      args.slice(2, sep).flatMap((a, i, all) => (all[i - 1] === name ? [a] : []));
    expect(flag('--rw')).not.toContain(cwd);
    expect(flag('--ro')).toContain(cwd);
    expect(opts.cwd).toBe(cwd);
    expect(opts.env.AGENT_HUB_API_KEY).toBeUndefined();
    // The per-turn scratch dir is removed when the advisor exits.
    expect(opts.env.TMPDIR).toBeTruthy();
    expect(fs.existsSync(opts.env.TMPDIR!)).toBe(false);
    const advisorRow = addMessage.mock.calls.find((c) => c[8] === 'advisor');
    expect(advisorRow?.[3]).toBe('line 1 says hello');
  });

  it('fails the advisor turn with the unreadable message when nothing works', async () => {
    const message = askModeUnreadableMessage('Landlock is not available', 'advisor');
    resolveAccessMock.mockResolvedValue({ mode: 'unusable', message });
    const { broadcast } = setup('sess-codex-unusable');
    await run('sess-codex-unusable');

    expect(spawnMock).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        sessionId: 'sess-codex-unusable',
        agentId: 'advisor',
        error: message,
      }),
    );
    expect(message).toMatch(/^An advisor cannot read files/);
  });

  it('gives concurrent guarded advisors in one folder separate scratch dirs', async () => {
    resolveAccessMock.mockResolvedValue({ mode: 'guarded' });
    setup('sess-codex-concurrent-a');
    const a = run('sess-codex-concurrent-a');
    setup('sess-codex-concurrent-b');
    const b = run('sess-codex-concurrent-b');
    await Promise.all([a, b]);

    expect(spawnMock).toHaveBeenCalledTimes(2);
    const dirs = spawnMock.mock.calls.map(
      (c) => (c[2] as { env: NodeJS.ProcessEnv; cwd: string }).env.TMPDIR,
    );
    expect(new Set(dirs).size).toBe(2);
    for (const c of spawnMock.mock.calls) expect((c[2] as { cwd: string }).cwd).toBe(cwd);
  });

  it('does not launch the advisor when Stop lands while the probe is pending', async () => {
    let finishProbe!: (v: unknown) => void;
    let probeStarted!: () => void;
    const started = new Promise<void>((r) => {
      probeStarted = r;
    });
    resolveAccessMock.mockImplementation(
      () =>
        new Promise((r) => {
          finishProbe = r;
          probeStarted();
        }),
    );
    const { broadcast } = setup('sess-codex-cancel');
    const done = run('sess-codex-cancel');
    await started;
    handleMultiAgentCancel('sess-codex-cancel');
    finishProbe({ mode: 'guarded' });
    await done;

    expect(spawnMock).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', agentId: 'advisor' }),
    );
  });
});
