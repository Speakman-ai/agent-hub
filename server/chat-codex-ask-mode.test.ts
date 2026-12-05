/**
 * Codex Ask Mode turns pick how they stay read-only from the read check
 * (mocked here): Codex's own sandbox, the Landlock-guarded launch, or a
 * readable failure. `spawn` is mocked, so no CLI or launcher runs.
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
import type { CodexAskModeAccess } from './codex-ask-mode-access.js';
import { LANDLOCK_EXEC_PATH } from './finalize/reviewer-read-access.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

const FAKE_CLI = '/fake-cli/codex';

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = null;
  pid = undefined;
  kill() {
    return true;
  }
  finish(code: number | null) {
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

const procs: FakeProc[] = [];
const spawns: Array<{ bin: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
const broadcasts: Array<{ type?: string; error?: string }> = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI && bin !== 'python3') {
        return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      }
      const [args, opts] = rest as [string[], { env?: NodeJS.ProcessEnv }];
      spawns.push({ bin, args: [...args], env: { ...(opts?.env ?? {}) } });
      const proc = new FakeProc();
      procs.push(proc);
      setImmediate(() => proc.emit('spawn'));
      return proc;
    }),
  };
});

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({ AGENT_HUB_API_KEY: 'hub-key', PATH: '/usr/bin' })),
}));

const access = vi.hoisted(() => ({
  next: { mode: 'sandbox' } as { mode: string; message?: string },
  calls: 0,
}));
vi.mock('./codex-ask-mode-access.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./codex-ask-mode-access.js')>();
  return {
    ...actual,
    resolveCodexAskModeAccess: vi.fn(async () => {
      access.calls++;
      return access.next as CodexAskModeAccess;
    }),
  };
});

const testPrefix = `codex-ask-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'codex-ask-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  procs.length = 0;
  spawns.length = 0;
});

function makeDeps(activeProcesses: Map<string, ActiveChatProcess>): ChatHandlerDeps {
  const agent = { id: agentId, name: 'Ask', engine: 'claude-code' } as Agent;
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
    name: 'Ask',
    engine: 'claude-code',
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
  } as EnrichedAgent;
  return {
    broadcast: (m: unknown) => {
      broadcasts.push(m as { type?: string; error?: string });
    },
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
  getStmts().createSession.run(sessionId, agentId, 'Ask', engine, 'auto', 0, 0, 1);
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

beforeEach(() => {
  procs.length = 0;
  spawns.length = 0;
  broadcasts.length = 0;
  access.calls = 0;
  access.next = { mode: 'sandbox' };
});

async function runTurn(turnAccess: DesktopTurnAccess | null, sessionId?: string) {
  const id = sessionId ?? seedSession('codex-cli');
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const deps = makeDeps(activeProcesses);
  const { handleChat } = createChatHandler(deps);
  const index = procs.length;
  setDesktopRunnerSystemPrompt(id, 'hub prompt', turnAccess);
  try {
    await handleChat(null, { type: 'chat', agentId, sessionId: id, content: 'go' });
    if (access.next.mode === 'unusable' && turnAccess?.readOnly) {
      await waitFor(() => broadcasts.some((b) => b.type === 'error'));
      return { sessionId: id, spawn: undefined };
    }
    await waitFor(() => procs.length > index);
    procs[index].finish(0);
    await waitFor(() => activeProcesses.size === 0);
  } finally {
    clearDesktopRunnerSystemPrompt(id);
  }
  return { sessionId: id, spawn: spawns[index] };
}

describe('Codex Ask Mode read access', () => {
  it('keeps the Codex read-only sandbox when it works here', async () => {
    const { spawn } = await runTurn(READ_ONLY);
    expect(access.calls).toBe(1);
    expect(spawn!.bin).toBe(FAKE_CLI);
    expect(spawn!.args.join(' ')).toContain('--sandbox read-only');
    expect(spawn!.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('runs Codex without its sandbox under the Landlock launcher in guarded mode', async () => {
    access.next = { mode: 'guarded' };
    const { spawn } = await runTurn(READ_ONLY);
    expect(spawn!.bin).toBe('python3');
    const sep = spawn!.args.indexOf('--');
    expect(spawn!.args.slice(0, 2)).toEqual(['-I', LANDLOCK_EXEC_PATH]);
    const flag = (name: string): string[] =>
      spawn!.args.slice(2, sep).flatMap((a, i, all) => (all[i - 1] === name ? [a] : []));
    // The worktree is never among the writable dirs, only the readable ones.
    expect(flag('--rw').some((d) => tmpRoot.startsWith(d) || d.startsWith(tmpRoot))).toBe(false);
    expect(flag('--ro').some((d) => d.startsWith(tmpRoot))).toBe(true);
    expect(flag('--deny-read').length).toBeGreaterThan(0);
    expect(spawn!.args[sep + 1]).toBe(FAKE_CLI);
    expect(spawn!.args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(spawn!.args.join(' ')).not.toContain('--sandbox read-only');
    expect(spawn!.env.AGENT_HUB_API_KEY).toBeUndefined();
    expect(spawn!.env.AGENT_HUB_BLOCK_GIT_WRITES).toBe('1');
  });

  it('decides again every turn and drops the guard when Ask Mode is turned off', async () => {
    access.next = { mode: 'guarded' };
    const first = await runTurn(READ_ONLY);
    const second = await runTurn(null, first.sessionId);
    expect(first.spawn!.bin).toBe('python3');
    expect(access.calls).toBe(1);
    expect(second.spawn!.bin).toBe(FAKE_CLI);
    expect(second.spawn!.args.join(' ')).not.toContain('read-only');
    expect(second.spawn!.env.AGENT_HUB_API_KEY).toBe('hub-key');
  });

  it('fails the turn with a readable message when nothing keeps it read-only', async () => {
    access.next = {
      mode: 'unusable',
      message: 'Ask Mode cannot read files on this Hub with the Codex engine: no Landlock.',
    };
    const { spawn } = await runTurn(READ_ONLY);
    expect(spawn).toBeUndefined();
    expect(procs).toHaveLength(0);
    expect(broadcasts.find((b) => b.type === 'error')?.error).toContain(
      'Ask Mode cannot read files on this Hub',
    );
  });

  it('does not run the check outside Ask Mode', async () => {
    const { spawn } = await runTurn(null);
    expect(access.calls).toBe(0);
    expect(spawn!.bin).toBe(FAKE_CLI);
  });
});
