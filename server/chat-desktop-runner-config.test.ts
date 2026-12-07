import './test/setup.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import config from './config.js';
import { createLocalRunnerHost, DESKTOP_RUNNER_IPC_IN } from './desktop-runner/local-host.js';
import {
  setDesktopRunnerSystemPrompt,
  clearDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

const FAKE_CLI = '/local-machine/claude';
const originalClaudeBin = config.claudeBin;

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
  config.claudeBin = FAKE_CLI;
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'launch-gate-'));
});
afterAll(() => {
  config.claudeBin = originalClaudeBin;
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
    agents: [agent],
    remoteLink: { hubId: 'hub', hubUrl: 'https://hub.example.com', projectId: 'cloud-project' },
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
    getClaudeBin: () => config.claudeBin,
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
  return {
    handleChat: createChatHandler(deps).handleChat,
    frames,
    sessionId,
    project,
    activeProcesses,
  };
}

describe('desktop runner machine settings', () => {
  it('spawns with the local claudeBin even when a Hub frame carries a different config and environment', async () => {
    const t = setup(() => {});
    const stmts = getStmts();
    const host = createLocalRunnerHost({
      getProjects: () => [t.project],
      getSession: (id) => stmts.getSession.get(id) as any,
      createSession: () => {
        throw new Error('Session already exists');
      },
      setSessionEngine: (id, engine, model) => {
        stmts.updateSessionEngine.run(engine, id);
        stmts.updateSessionModel.run(model, id);
      },
      setEngineSessionId: (id, cli) => stmts.updateSessionEngineSessionId.run(cli, id),
      defaultModel: () => 'auto',
      isKnownEngine: (engine) => engine === 'claude-code',
      handleChat: (message) => t.handleChat(null, message),
      handleCancel: () => {},
      isSessionBusy: () => false,
      addBroadcastTap: () => () => {},
      setSystemPrompt: setDesktopRunnerSystemPrompt,
      clearSystemPrompt: clearDesktopRunnerSystemPrompt,
      ptyHost: { attach: vi.fn(), get: vi.fn() },
      send: vi.fn(),
      idlePollMs: 1,
      idleChecks: 1,
    });
    host.handleMessage({
      type: DESKTOP_RUNNER_IPC_IN,
      hubUrl: 'https://hub.example.com',
      hubId: 'hub',
      frame: {
        type: 'turn',
        turnId: 't1',
        sessionId: t.sessionId,
        remoteProjectId: 'cloud-project',
        agentId,
        engine: 'claude-code',
        model: 'auto',
        message: 'work locally',
        systemPrompt: 'Hub prompt',
        config: { claudeBin: '/hub/claude', defaultCwd: '/hub/repo' },
        extraEnv: { CLAUDE_BIN: '/hub/claude', HOME: '/hub/home' },
      },
    });
    await vi.waitFor(() => expect(procs).toHaveLength(1));
    const { spawn } = await import('child_process');
    expect(spawn).toHaveBeenCalledWith(
      FAKE_CLI,
      expect.any(Array),
      expect.objectContaining({ cwd: tmpRoot }),
    );
    expect(vi.mocked(spawn).mock.calls.some(([bin]) => bin === '/hub/claude')).toBe(false);
    expect(config.claudeBin).toBe(FAKE_CLI);
    procs[0].emit('close', 0);
  });
});
