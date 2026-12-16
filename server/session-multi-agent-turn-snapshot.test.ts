/**
 * A multi-agent turn on the desktop app's bundled server takes one
 * Agent changes snapshot pair around the whole round: start before the first
 * participant's CLI spawns, end after the last one exits. `spawn` is mocked
 * with an in-memory child process, so no executable is launched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
} from '../shared/utils/desktopRunnerProtocol.js';
import {
  createLocalTurnSnapshots,
  createTurnSnapshotter,
  type SnapshotTurnFn,
} from './desktop-runner/turn-snapshot.js';
import {
  activeMultiAgentRounds,
  handleMultiAgentCancel,
  handleMultiAgentChat,
  initSessionMultiAgent,
  type InternalMultiAgentMsg,
} from './session-multi-agent.js';
import type { AppConfig, EnrichedAgent, SessionRow, Stmts } from './types.js';

const FAKE_CLI = '/fake-cli/claude';

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = null;
  pid = undefined;
  kill() {
    return true;
  }
  finish(code: number | null, text = 'looks fine') {
    if (text) this.stdout.write(`${JSON.stringify({ type: 'result', result: text })}\n`);
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

const advisorProcs: FakeProc[] = [];
let spawnThrows = false;
const log: string[] = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      if (spawnThrows) throw new Error('spawn EACCES');
      log.push('spawn:advisor');
      const proc = new FakeProc();
      advisorProcs.push(proc);
      return proc;
    }),
  };
});

vi.mock('./process-groups.js', () => ({
  trackChild: vi.fn(),
  killProcessGroup: vi.fn((proc: FakeProc) => {
    // A cancelled CLI exits shortly after the signal.
    setImmediate(() => proc.finish(null, ''));
  }),
}));

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

vi.mock('./session-ownership.js', () => ({
  getSessionOwner: vi.fn(() => 'user-1'),
  getWsAuthUserId: vi.fn(() => null),
}));

vi.mock('./project-model.js', () => ({ findAgent: vi.fn(() => null) }));

vi.mock('./session-multi-engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-multi-engine.js')>();
  return {
    ...actual,
    resolveAdvisorEngineAndModel: vi.fn(() => ({ engine: 'claude-code', model: 'm' })),
  };
});

const FOLDER = '/tmp/multi-agent-worktree';

const primary = {
  id: 'primary',
  name: 'Lead',
  color: '#f00',
  engine: 'claude-code',
  projectId: 'p1',
  cwd: '/tmp/project',
} as EnrichedAgent;
const advisor = { ...primary, id: 'advisor', name: 'Reviewer', color: '#0f0' } as EnrichedAgent;

type Executor = {
  /** The executor's CLI exits. */
  finish: () => Promise<void>;
};

let sessionCounter = 0;

function setup(opts: { snapshots?: boolean; advisors?: number; snapshotFn?: SnapshotTurnFn } = {}) {
  const sessionId = `multi-agent-snap-${++sessionCounter}`;
  const session = {
    id: sessionId,
    agent_id: primary.id,
    use_worktree: 0,
    max_turns: 10,
    worktree_path: FOLDER,
  } as SessionRow;
  const calls: Array<{ phase: string; sessionId: string; turnId: string; folder: string | null }> =
    [];
  const snapshot: SnapshotTurnFn = async (phase, sid, turnId, folder) => {
    calls.push({ phase, sessionId: sid, turnId, folder });
    log.push(phase);
  };
  const local = createLocalTurnSnapshots(opts.snapshotFn ?? snapshot);
  const begin = vi.fn((sid: string, turnId: string, folder: string) =>
    opts.snapshots === false ? null : local.begin(sid, turnId, folder),
  );
  const executors: Executor[] = [];
  // Stands in for chat.ts: hold the round's pair around a CLI and return once it is spawned.
  const runExecutorTurn = vi.fn(async (_ws: unknown, msg: InternalMultiAgentMsg) => {
    const hold = msg._multiAgentTurnSnapshot
      ? await msg._multiAgentTurnSnapshot.hold(FOLDER)
      : null;
    log.push('spawn:executor');
    executors.push({ finish: async () => void (await hold?.release()) });
  });
  const advisorRows = Array.from({ length: opts.advisors ?? 1 }, (_, i) => ({
    id: `participant-${i}`,
    session_id: sessionId,
    agent_id: advisor.id,
    model: null,
    engine: null,
    position: i,
    added_at: '',
  }));
  initSessionMultiAgent({
    stmts: {
      getSession: { get: vi.fn(() => session) },
      getSessionAgents: { all: vi.fn(() => advisorRows) },
      getMessages: { all: vi.fn(() => []) },
      addMessage: { run: vi.fn() },
      touchSession: { run: vi.fn() },
      getNextQueuedMessage: { get: vi.fn(() => undefined) },
    } as unknown as Stmts,
    broadcast: vi.fn(),
    getEnrichedAgent: vi.fn((id: string) => (id === primary.id ? primary : advisor)),
    buildEnrichedPrompt: vi.fn(() => ''),
    getClaudeBin: () => FAKE_CLI,
    getCursorBin: () => FAKE_CLI,
    getGeminiBin: () => FAKE_CLI,
    getCodexBin: () => FAKE_CLI,
    getGrokBin: () => FAKE_CLI,
    getConfig: () => ({ multiAgentTurnTimeoutMs: 60_000 }) as AppConfig,
    getMaxQueueSize: () => 10,
    runExecutorTurn,
    beginLocalTurnSnapshot: begin,
  });
  const round = handleMultiAgentChat(null, {
    type: 'chat',
    agentId: primary.id,
    sessionId,
    content: 'fix the bug',
  });
  return { sessionId, calls, local, begin, executors, runExecutorTurn, round };
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  advisorProcs.length = 0;
  log.length = 0;
  spawnThrows = false;
  activeMultiAgentRounds.clear();
});

describe('multi-agent turn snapshots', () => {
  it('takes start before the first spawn and end after the last exit', async () => {
    const t = setup();
    await waitFor(() => advisorProcs.length === 1);
    // Executor is spawned (and still running) while the advisor reviews.
    expect(log).toEqual(['start', 'spawn:executor', 'spawn:advisor']);
    advisorProcs[0]!.finish(0);
    await waitFor(() => t.executors.length === 2);
    await t.round;
    // Both executor CLIs are still running, so the round's end waits for them.
    expect(t.calls.map((c) => c.phase)).toEqual(['start']);
    await t.executors[0]!.finish();
    expect(t.calls.map((c) => c.phase)).toEqual(['start']);
    await t.executors[1]!.finish();
    expect(t.calls.map((c) => c.phase)).toEqual(['start', 'end']);
    // One pair, keyed to the round's own session, on the folder its CLIs run in.
    expect(t.begin).toHaveBeenCalledTimes(1);
    expect(new Set(t.calls.map((c) => c.turnId)).size).toBe(1);
    for (const c of t.calls) {
      expect(c).toMatchObject({ sessionId: t.sessionId, folder: FOLDER });
    }
    expect(t.local.openSessions()).toEqual([]);
  });

  it('shares one pair across several advisors in the same folder', async () => {
    const t = setup({ advisors: 2 });
    await waitFor(() => advisorProcs.length === 1);
    advisorProcs[0]!.finish(0);
    await waitFor(() => advisorProcs.length === 2);
    advisorProcs[1]!.finish(0);
    await t.round;
    for (const e of t.executors) await e.finish();
    expect(t.executors).toHaveLength(3);
    expect(t.calls.map((c) => c.phase)).toEqual(['start', 'end']);
  });

  it('ends when a participant fails and the others carry on', async () => {
    const t = setup();
    await waitFor(() => advisorProcs.length === 1);
    advisorProcs[0]!.finish(1, '');
    await t.round;
    // The failed advisor gives no feedback, so no follow-up executor runs.
    expect(t.executors).toHaveLength(1);
    await t.executors[0]!.finish();
    expect(t.calls.map((c) => c.phase)).toEqual(['start', 'end']);
  });

  it('ends when an advisor CLI cannot be spawned', async () => {
    const t = setup();
    spawnThrows = true;
    await t.round;
    await t.executors[0]!.finish();
    expect(t.calls.map((c) => c.phase)).toEqual(['start', 'end']);
  });

  it('ends on cancel once the stopped CLIs have exited', async () => {
    const t = setup();
    await waitFor(() => advisorProcs.length === 1);
    handleMultiAgentCancel(t.sessionId);
    await t.round;
    expect(t.executors).toHaveLength(1);
    expect(t.calls.map((c) => c.phase)).toEqual(['start']);
    await t.executors[0]!.finish();
    expect(t.calls.map((c) => c.phase)).toEqual(['start', 'end']);
  });

  it('cancels a snapshot main never answers and runs the round anyway', async () => {
    const sent: string[] = [];
    const snapper = createTurnSnapshotter({
      send: (m) => sent.push(m.type),
      timeoutMs: 20,
      logger: { warn: () => {} },
    });
    const t = setup({ snapshotFn: snapper.snapshot });
    await waitFor(() => advisorProcs.length === 1);
    expect(sent).toEqual([
      DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
      DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
    ]);
    advisorProcs[0]!.finish(0);
    await t.round;
    for (const e of t.executors) await e.finish();
    expect(t.executors).toHaveLength(2);
    expect(sent).toEqual([
      DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
      DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
      DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
      DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
    ]);
  });

  it('sends nothing on a server that takes no snapshots', async () => {
    const t = setup({ snapshots: false });
    await waitFor(() => advisorProcs.length === 1);
    advisorProcs[0]!.finish(0);
    await t.round;
    for (const e of t.executors) await e.finish();
    expect(t.begin).toHaveBeenCalledTimes(1);
    expect(t.calls).toEqual([]);
    expect(t.executors).toHaveLength(2);
  });
});
