/**
 * Local chat turns on the desktop app's bundled server ask Electron main for
 * a snapshot before the CLI starts and after it stops, for Code mode's Agent
 * changes view. `spawn` is mocked with an in-memory child process, so no
 * executable is launched.
 */
import './test/setup.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import type { ActiveChatProcess } from './active-chat-process.js';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import {
  createLocalTurnSnapshots,
  createMultiAgentTurnSnapshot,
  type SnapshotTurnFn,
} from './desktop-runner/turn-snapshot.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

const FAKE_CLI = '/fake-cli/claude';

/** A CLI process the test ends by hand. No pid, so the kill paths never signal a real group. */
class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = null;
  pid = undefined;
  killed: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals = 'SIGTERM') {
    this.killed.push(signal);
    return true;
  }
  /** The CLI exits: stdio ends, then `close`. */
  finish(code: number | null, signal: NodeJS.Signals | null = null) {
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

const procs: FakeProc[] = [];
let spawnBehavior: 'ok' | 'enoent' = 'ok';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) {
        return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      }
      const proc = new FakeProc();
      procs.push(proc);
      setImmediate(() => {
        if (spawnBehavior === 'enoent') {
          proc.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
          proc.finish(-2);
        } else {
          proc.emit('spawn');
        }
      });
      return proc;
    }),
  };
});

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const testPrefix = `turn-snap-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'turn-snap-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

type Log = string[];

function makeDeps(
  activeProcesses: Map<string, ActiveChatProcess>,
  bin: string,
  beginLocalTurnSnapshot?: ChatHandlerDeps['beginLocalTurnSnapshot'],
): ChatHandlerDeps {
  const agent = { id: agentId, name: 'Snap', engine: 'claude-code' } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'Snap project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Snap',
    engine: 'claude-code',
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
  } as EnrichedAgent;
  return {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => bin,
    getCursorBin: () => bin,
    getGeminiBin: () => bin,
    getCodexBin: () => bin,
    getGrokBin: () => bin,
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    beginLocalTurnSnapshot,
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
}

function seedSession(): string {
  const sessionId = `${testPrefix}-s-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'Snap', 'claude-code', 'auto', 1, 0, 1);
  return sessionId;
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A main stand-in that answers every request at once and logs it. */
function recordingSnapshots(log: Log, activeProcesses: Map<string, ActiveChatProcess>) {
  const calls: Array<{ phase: string; sessionId: string; turnId: string; folder: string | null }> =
    [];
  const snapshot: SnapshotTurnFn = async (phase, sessionId, turnId, folder) => {
    calls.push({ phase, sessionId, turnId, folder });
    log.push(`${phase}:spawned=${procs.length}:active=${activeProcesses.has(sessionId)}`);
  };
  return { calls, local: createLocalTurnSnapshots(snapshot) };
}

beforeEach(() => {
  procs.length = 0;
  spawnBehavior = 'ok';
});

function handler(begin?: ChatHandlerDeps['beginLocalTurnSnapshot']) {
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const { handleChat } = createChatHandler(makeDeps(activeProcesses, FAKE_CLI, begin));
  return { activeProcesses, handleChat };
}

/** Run one turn up to its spawn and return the fake CLI process. */
async function startTurn(
  handleChat: ReturnType<typeof handler>['handleChat'],
  sessionId: string,
  index: number,
): Promise<FakeProc> {
  await handleChat(null, { type: 'chat', agentId, sessionId, content: `turn ${index}` });
  await waitFor(() => procs.length > index);
  return procs[index];
}

describe('local chat turn snapshots', () => {
  it('snapshots the turn folder before the CLI starts and after it stops, before the turn ends', async () => {
    const sessionId = seedSession();
    const log: Log = [];
    const h = handler((s, t, f) => local.begin(s, t, f));
    const { calls, local } = recordingSnapshots(log, h.activeProcesses);
    const proc = await startTurn(h.handleChat, sessionId, 0);
    expect(calls.map((c) => c.phase)).toEqual(['start']);
    expect(calls[0].folder).toBe(tmpRoot);
    expect(log[0]).toBe('start:spawned=0:active=false');

    proc.finish(0);
    await waitFor(() => calls.length >= 2 && h.activeProcesses.size === 0);
    expect(calls[1]).toMatchObject({ phase: 'end', turnId: calls[0].turnId });
    // Taken while the turn still counts as running, so clients hear it ended afterwards.
    expect(log[1]).toBe('end:spawned=1:active=true');
    expect(local.openSessions()).toEqual([]);
  });

  it('takes the end snapshot when the CLI fails', async () => {
    const sessionId = seedSession();
    const h = handler((s, t, f) => local.begin(s, t, f));
    const { calls, local } = recordingSnapshots([], h.activeProcesses);
    const proc = await startTurn(h.handleChat, sessionId, 0);
    proc.stderr.write('boom');
    proc.finish(1);
    await waitFor(() => calls.length >= 2 && h.activeProcesses.size === 0);
    expect(calls.map((c) => c.phase)).toEqual(['start', 'end']);
  });

  it('takes the end snapshot when the CLI never spawns', async () => {
    spawnBehavior = 'enoent';
    const sessionId = seedSession();
    const h = handler((s, t, f) => local.begin(s, t, f));
    const { calls, local } = recordingSnapshots([], h.activeProcesses);
    await startTurn(h.handleChat, sessionId, 0);
    await waitFor(() => calls.length >= 2);
    expect(calls.map((c) => c.phase)).toEqual(['start', 'end']);
  });

  it('takes the end snapshot only once the stopped CLI has exited', async () => {
    const sessionId = seedSession();
    const h = handler((s, t, f) => local.begin(s, t, f));
    const { calls, local } = recordingSnapshots([], h.activeProcesses);
    const proc = await startTurn(h.handleChat, sessionId, 0);
    h.activeProcesses.get(sessionId)!.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 20));
    // Stopping is asked for, but the CLI may still be writing: no end yet.
    expect(calls.map((c) => c.phase)).toEqual(['start']);
    proc.finish(null, 'SIGTERM');
    await waitFor(() => calls.length >= 2);
    expect(calls.map((c) => c.phase)).toEqual(['start', 'end']);
  });

  it('gives the next turn its own start after the previous end', async () => {
    const sessionId = seedSession();
    const h = handler((s, t, f) => local.begin(s, t, f));
    const { calls, local } = recordingSnapshots([], h.activeProcesses);
    (await startTurn(h.handleChat, sessionId, 0)).finish(0);
    await waitFor(() => h.activeProcesses.size === 0 && calls.length >= 2);
    (await startTurn(h.handleChat, sessionId, 1)).finish(0);
    await waitFor(() => h.activeProcesses.size === 0 && calls.length >= 4);
    expect(calls.map((c) => c.phase)).toEqual(['start', 'end', 'start', 'end']);
    expect(calls[2].turnId).not.toBe(calls[0].turnId);
    expect(calls[3].turnId).toBe(calls[2].turnId);
  });

  it('leaves desktop-run turns to the runner host', async () => {
    const sessionId = seedSession();
    const begin = vi.fn(() => null);
    const h = handler(begin);
    setDesktopRunnerSystemPrompt(sessionId, 'hub prompt');
    try {
      (await startTurn(h.handleChat, sessionId, 0)).finish(0);
      await waitFor(() => h.activeProcesses.size === 0);
    } finally {
      clearDesktopRunnerSystemPrompt(sessionId);
    }
    expect(begin).not.toHaveBeenCalled();
  });

  it('runs the turn untouched on a server that takes no snapshots', async () => {
    const sessionId = seedSession();
    const begin = vi.fn(() => null);
    const h = handler(begin);
    (await startTurn(h.handleChat, sessionId, 0)).finish(0);
    await waitFor(() => h.activeProcesses.size === 0);
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('has a multi-agent executor turn hold the round pair instead of taking its own', async () => {
    const sessionId = seedSession();
    const begin = vi.fn(() => null);
    const h = handler(begin);
    const { calls, local } = recordingSnapshots([], h.activeProcesses);
    const round = createMultiAgentTurnSnapshot((folder) =>
      local.begin(sessionId, 'multi-agent-turn', folder),
    );
    await h.handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: 'executor turn',
      _multiAgentInternal: true,
      _multiAgentTurnSnapshot: round,
    });
    await waitFor(() => procs.length > 0);
    expect(begin).not.toHaveBeenCalled();
    expect(calls).toEqual([
      { phase: 'start', sessionId, turnId: 'multi-agent-turn', folder: tmpRoot },
    ]);
    await round.close();
    // The round is over but this CLI still runs: no end yet.
    expect(calls).toHaveLength(1);
    procs[0].finish(0);
    await waitFor(() => calls.length >= 2 && h.activeProcesses.size === 0);
    expect(calls[1]).toMatchObject({ phase: 'end', turnId: 'multi-agent-turn' });
  });
});
