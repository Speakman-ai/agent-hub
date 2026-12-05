/**
 * A mode switch or Stop that lands while a turn is still preparing (no CLI
 * registered yet) must keep the CLI from launching. Preparation is paused in
 * `beginLocalTurnSnapshot`, the last await before spawn; `spawn` is mocked so
 * no executable ever runs.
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
import { cancelSessionChatRun } from './session-chat-cancel.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

const FAKE_CLI = '/fake-cli/claude';

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = null;
  pid = undefined;
  kill() {
    return true;
  }
}

const procs: FakeProc[] = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      const proc = new FakeProc();
      procs.push(proc);
      setImmediate(() => proc.emit('spawn'));
      return proc;
    }),
  };
});

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const testPrefix = `launch-gate-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'launch-gate-'));
});
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  procs.length = 0;
});

function setup(duringPrep: (sessionId: string, active: Map<string, ActiveChatProcess>) => void) {
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const frames: Array<Record<string, unknown>> = [];
  const agent = { id: agentId, name: 'Gate', engine: 'claude-code' } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'Gate project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Gate',
    engine: 'claude-code',
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
  } as EnrichedAgent;
  const deps: ChatHandlerDeps = {
    broadcast: (frame) => frames.push(frame as Record<string, unknown>),
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => FAKE_CLI,
    getCursorBin: () => FAKE_CLI,
    getGeminiBin: () => FAKE_CLI,
    getCodexBin: () => FAKE_CLI,
    getGrokBin: () => FAKE_CLI,
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    beginLocalTurnSnapshot: async (sessionId) => {
      duringPrep(sessionId, activeProcesses);
      return { end: async () => undefined };
    },
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
  const sessionId = `${testPrefix}-s-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'Gate', 'claude-code', 'auto', 1, 0, 1);
  return { handleChat: createChatHandler(deps).handleChat, frames, sessionId };
}

function systemLines(sessionId: string): string[] {
  return (getStmts().getMessages.all(sessionId) as Array<{ role: string; content: string }>)
    .filter((m) => m.role === 'system')
    .map((m) => m.content);
}

describe('pre-launch mode gate', () => {
  it('does not start the CLI when the mode is switched while the turn prepares', async () => {
    const { handleChat, frames, sessionId } = setup((id, active) => {
      // What the mode routes do: persist the new mode, then cancel the run.
      getStmts().updateSessionMode.run('consult', id);
      cancelSessionChatRun({ sessionId: id, activeProcesses: active, reason: 'mode_change' });
    });

    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'build it' });

    expect(procs).toHaveLength(0);
    expect(frames.some((f) => f.type === 'interrupted' && f.sessionId === sessionId)).toBe(true);
    const lines = systemLines(sessionId).filter((l) => l.includes('session mode changed'));
    expect(lines).toHaveLength(1);
  });

  it('does not start the CLI when the stored mode moved without a cancel', async () => {
    const { handleChat, sessionId } = setup((id) => {
      getStmts().updateSessionMode.run('consult', id);
    });
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'build it' });
    expect(procs).toHaveLength(0);
  });

  it('starts the CLI when nothing changed during preparation', async () => {
    const { handleChat, sessionId } = setup(() => {});
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'build it' });
    const start = Date.now();
    while (procs.length === 0 && Date.now() - start < 10_000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(procs).toHaveLength(1);
  });
});
