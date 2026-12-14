/**
 * A chat turn's CLI gets the script browser's endpoint in its env (and the
 * live DevTools URL once the browser runs), only when the agent's browser
 * tools are on. `spawn` is mocked with an in-memory child process and the
 * script browser with fake Playwright, so nothing real is launched.
 */
import './test/setup.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import type { ActiveChatProcess } from './active-chat-process.js';
import { __resetBrowserRegistryForTests } from './browser.js';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { ensureScriptBrowser, type ScriptBrowserContext } from './script-browser.js';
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
  finish() {
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', 0, null);
    this.emit('close', 0, null);
  }
}

const spawned: Array<{ proc: FakeProc; env: NodeJS.ProcessEnv }> = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      const opts = rest.find((r) => r && typeof r === 'object' && !Array.isArray(r)) as
        | { env?: NodeJS.ProcessEnv }
        | undefined;
      const proc = new FakeProc();
      spawned.push({ proc, env: opts?.env ?? {} });
      setImmediate(() => proc.emit('spawn'));
      return proc;
    }),
  };
});

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const prefix = `script-env-${randomUUID().slice(0, 8)}`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'script-env-'));
});
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
beforeEach(() => {
  spawned.length = 0;
  __resetBrowserRegistryForTests();
});
afterEach(() => __resetBrowserRegistryForTests());

function handler(agentId: string, browserToolsEnabled: boolean) {
  const agent = { id: agentId, name: 'Env', engine: 'claude-code', browserToolsEnabled } as Agent;
  const project = {
    id: `${prefix}-project`,
    name: 'Env project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Env',
    engine: 'claude-code',
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
    browserToolsEnabled,
  } as EnrichedAgent;
  const deps: ChatHandlerDeps = {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses: new Map<string, ActiveChatProcess>(),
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
  return createChatHandler(deps).handleChat;
}

async function runTurn(
  browserToolsEnabled: boolean,
  before?: (sessionId: string) => Promise<void>,
) {
  const agentId = `${prefix}-agent-${randomUUID().slice(0, 6)}`;
  const sessionId = `${prefix}-s-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'Env', 'claude-code', 'auto', 1, 0, 1);
  await before?.(sessionId);
  await handler(agentId, browserToolsEnabled)(null, {
    type: 'chat',
    agentId,
    sessionId,
    content: 'hi',
  });
  const start = Date.now();
  while (spawned.length === 0) {
    if (Date.now() - start > 10_000) throw new Error('CLI never spawned');
    await new Promise((r) => setTimeout(r, 20));
  }
  spawned[0].proc.finish();
  return { sessionId, env: spawned[0].env };
}

function fakeContext(): ScriptBrowserContext {
  return { pages: () => [], on: () => undefined, close: async () => {} };
}

describe('script browser spawn env', () => {
  it('gives the CLI the endpoint that starts the script browser, without starting it', async () => {
    const { sessionId, env } = await runTurn(true);
    expect(env.AGENT_HUB_SCRIPT_BROWSER_ENDPOINT).toBe(
      `${env.AGENT_HUB_URL}/api/sessions/${sessionId}/script-browser`,
    );
    expect(env.AGENT_HUB_SCRIPT_BROWSER_CDP_URL).toBeUndefined();
  });

  it('adds the DevTools URL when the script browser is already running', async () => {
    const { env } = await runTurn(true, async (sessionId) => {
      await ensureScriptBrowser(sessionId, {
        launchPersistentContext: async () => fakeContext(),
        readDevToolsPort: async () => 45617,
        makeUserDataDir: async () => '/tmp/fake',
        removeUserDataDir: async () => {},
        resolveExecutablePath: async () => undefined,
        openProxy: async () => ({ port: 45617, close: async () => {} }),
      });
    });
    expect(env.AGENT_HUB_SCRIPT_BROWSER_CDP_URL).toBe('http://127.0.0.1:45617');
  });

  it('leaves both out when the agent has browser tools off', async () => {
    const { env } = await runTurn(false);
    expect(env.AGENT_HUB_SCRIPT_BROWSER_ENDPOINT).toBeUndefined();
    expect(env.AGENT_HUB_SCRIPT_BROWSER_CDP_URL).toBeUndefined();
  });
});
