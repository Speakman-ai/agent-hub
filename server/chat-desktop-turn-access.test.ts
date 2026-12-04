/**
 * A desktop-run turn on the desktop app's bundled server spawns its CLI with
 * the workspace access the Hub sent in the turn frame, not the access of the
 * local session row (which never carries the cloud session's mode). `spawn`
 * is mocked with an in-memory child process, so no executable is launched.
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
import type { DesktopTurnAccess } from '../shared/utils/desktopRunnerProtocol.js';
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
const spawns: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) {
        return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      }
      const [args, opts] = rest as [string[], { env?: NodeJS.ProcessEnv }];
      spawns.push({ args: [...args], env: { ...(opts?.env ?? {}) } });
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

const testPrefix = `turn-access-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'turn-access-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  procs.length = 0;
  spawns.length = 0;
});

function makeDeps(activeProcesses: Map<string, ActiveChatProcess>): ChatHandlerDeps {
  const agent = { id: agentId, name: 'Access', engine: 'claude-code' } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'Access project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Access',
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
    getClaudeBin: () => FAKE_CLI,
    getCursorBin: () => FAKE_CLI,
    getGeminiBin: () => FAKE_CLI,
    getCodexBin: () => FAKE_CLI,
    getGrokBin: () => FAKE_CLI,
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
}

function seedSession(engine: string): string {
  const sessionId = `${testPrefix}-s-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'Access', engine, 'auto', 0, 0, 1);
  return sessionId;
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const READ_ONLY: DesktopTurnAccess = {
  readOnly: true,
  blockCodeMutationTools: false,
  blockGitWrites: true,
};
const PLANNING: DesktopTurnAccess = {
  readOnly: false,
  blockCodeMutationTools: true,
  blockGitWrites: true,
};

/** Run one desktop-run turn with `access` and return its spawn. */
async function runTurn(engine: string, access: DesktopTurnAccess | null, sessionId?: string) {
  const id = sessionId ?? seedSession(engine);
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const { handleChat } = createChatHandler(makeDeps(activeProcesses));
  const index = procs.length;
  setDesktopRunnerSystemPrompt(id, 'hub prompt', access);
  try {
    await handleChat(null, { type: 'chat', agentId, sessionId: id, content: 'go' });
    await waitFor(() => procs.length > index);
    procs[index].finish(0);
    await waitFor(() => activeProcesses.size === 0);
  } finally {
    clearDesktopRunnerSystemPrompt(id);
  }
  return { sessionId: id, ...spawns[index] };
}

function after(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe('desktop-run turn access on the machine', () => {
  it('runs a read-only Claude turn in plan mode with git writes blocked', async () => {
    const { args, env } = await runTurn('claude-code', READ_ONLY);
    expect(after(args, '--permission-mode')).toBe('plan');
    expect(env.AGENT_HUB_BLOCK_GIT_WRITES).toBe('1');
  });

  it('blocks Claude edit tools and git writes for a planning turn, keeping its shell', async () => {
    const { args, env } = await runTurn('claude-code', PLANNING);
    expect(after(args, '--permission-mode')).not.toBe('plan');
    const disallowed = args.slice(args.indexOf('--disallowedTools') + 1).join(' ');
    expect(disallowed).toMatch(/\bEdit\b/);
    expect(disallowed).toMatch(/\bWrite\b/);
    expect(disallowed).not.toMatch(/\bBash\b/);
    expect(env.AGENT_HUB_BLOCK_GIT_WRITES).toBe('1');
  });

  it('runs an unrestricted turn as before', async () => {
    const { args, env } = await runTurn('claude-code', null);
    expect(after(args, '--permission-mode')).not.toBe('plan');
    expect(args.join(' ')).not.toMatch(/--disallowedTools[^-]*\bEdit\b/);
    expect(env.AGENT_HUB_BLOCK_GIT_WRITES).toBeUndefined();
  });

  it('drops the access once the turn ends, so the next turn takes its own', async () => {
    const first = await runTurn('claude-code', READ_ONLY);
    const second = await runTurn('claude-code', null, first.sessionId);
    expect(after(first.args, '--permission-mode')).toBe('plan');
    expect(after(second.args, '--permission-mode')).not.toBe('plan');
    expect(second.env.AGENT_HUB_BLOCK_GIT_WRITES).toBeUndefined();
  });

  it('gives Gemini its read-only flags (no --yolo)', async () => {
    const ro = await runTurn('gemini-cli', READ_ONLY);
    const rw = await runTurn('gemini-cli', null);
    expect(ro.args).not.toContain('--yolo');
    expect(rw.args).toContain('--yolo');
    expect(ro.env.AGENT_HUB_BLOCK_GIT_WRITES).toBe('1');
  });

  it('gives Codex its read-only sandbox', async () => {
    const ro = await runTurn('codex-cli', READ_ONLY);
    const rw = await runTurn('codex-cli', null);
    expect(ro.args).not.toEqual(rw.args);
    expect(ro.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(ro.env.AGENT_HUB_BLOCK_GIT_WRITES).toBe('1');
  });
});
