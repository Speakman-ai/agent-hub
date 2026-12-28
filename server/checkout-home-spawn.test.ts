/**
 * An agent turn in the desktop app runs with the person's real home folder. In a
 * checkout of Agent Hub the agent may start a Hub, and one from an older branch
 * finds the live Hub's workspaces and projects through that home folder.
 */
import './test/setup.js';
import { randomUUID } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveChatProcess } from './active-chat-process.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getStmts } from './db.js';
import config, { buildSpawnEnv } from './config.js';
import { runOneShotPrompt } from './one-shot-spawn.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

let root: string;
let home: string;
let checkout: string;
let otherProject: string;
let fakeCli: string;
let record: string;
const sessions: string[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'checkout-home-')));
  home = path.join(root, 'home');
  mkdirSync(path.join(home, '.agent-hub', 'workspaces', 'app', 'session-0badcafe'), {
    recursive: true,
  });
  mkdirSync(path.join(home, '.claude'));
  writeFileSync(path.join(home, '.claude.json'), '{"oauthAccount":{}}');
  checkout = path.join(root, 'agent-hub');
  mkdirSync(path.join(checkout, 'server'), { recursive: true });
  writeFileSync(path.join(checkout, 'package.json'), '{"name":"agent-hub"}');
  writeFileSync(path.join(checkout, 'server', 'index.ts'), '');
  otherProject = path.join(root, 'other');
  mkdirSync(otherProject);
  record = path.join(root, 'home-of-the-agent');
  fakeCli = path.join(root, 'fake-cli.sh');
  // What a shell command of the agent sees, and how an older Hub finds its folders.
  writeFileSync(
    fakeCli,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.325 (Claude Code)"; exit 0; fi
mkdir -p "$HOME/.agent-hub/workspaces/made-by-older-hub"
printf '{"changed":true}' > "$HOME/.claude.json"
printf '%s' "$HOME" > "${record}"
cat >/dev/null 2>&1
exit 0
`,
  );
  chmodSync(fakeCli, 0o755);
  vi.stubEnv('AGENT_HUB_MODE', 'local');
  vi.stubEnv('HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const id of [...sessions.splice(0), 'no-session']) {
    rmSync(path.join(os.tmpdir(), 'agent-hub-second-hub', id), { recursive: true, force: true });
  }
  rmSync(root, { recursive: true, force: true });
});

const liveWorkspaces = () => path.join(home, '.agent-hub', 'workspaces');

function expectLiveFoldersUntouched(): void {
  const agentHome = readFileSync(record, 'utf8');
  expect(agentHome).not.toBe(home);
  expect(existsSync(path.join(liveWorkspaces(), 'app', 'session-0badcafe'))).toBe(true);
  expect(existsSync(path.join(liveWorkspaces(), 'made-by-older-hub'))).toBe(false);
  // The CLI's own login and settings are still the person's.
  expect(readFileSync(path.join(home, '.claude.json'), 'utf8')).toBe('{"changed":true}');
}

async function waitFor(done: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(done()).toBe(true), { timeout: 10_000, interval: 25 });
}

async function chatTurn(cwd: string): Promise<void> {
  const id = randomUUID().slice(0, 8);
  const agentId = `checkout-home-${id}`;
  const sessionId = `checkout-home-session-${id}`;
  sessions.push(sessionId);
  const agent = { id: agentId, name: 'A', engine: 'claude-code' } as Agent;
  const project = {
    id: `checkout-home-project-${id}`,
    name: 'P',
    cwd,
    ahw: root,
    mode: 'dev',
    workInPlace: true,
    agents: [],
  } as unknown as Project;
  const enriched = { ...agent, projectId: project.id, cwd, ahw: root, workspace: cwd };
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const deps: ChatHandlerDeps = {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (a) => (a === agentId ? { project, agent } : null),
    getEnrichedAgent: (a) => (a === agentId ? (enriched as unknown as EnrichedAgent) : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => fakeCli,
    getCursorBin: () => fakeCli,
    getGeminiBin: () => fakeCli,
    getCodexBin: () => fakeCli,
    getGrokBin: () => fakeCli,
    uploadsDir: root,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => cwd),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
  getStmts().createSession.run(sessionId, agentId, 'n', 'claude-code', 'auto', 0, 0, 1);
  const { handleChat } = createChatHandler(deps);
  await handleChat(null, { type: 'chat', agentId, sessionId, content: 'start a Hub' });
  await waitFor(() => existsSync(record));
  await waitFor(() => activeProcesses.size === 0);
}

describe('agent turns in the desktop app', () => {
  it('a chat turn in a checkout of Agent Hub cannot reach the live folders', async () => {
    await chatTurn(checkout);
    expectLiveFoldersUntouched();
  });

  it('a chat turn in any other project keeps the real home folder', async () => {
    await chatTurn(otherProject);
    expect(readFileSync(record, 'utf8')).toBe(home);
  });

  it('a one-shot run in a folder of the checkout cannot either', async () => {
    await runOneShotPrompt(
      {
        engine: 'claude-code',
        model: 'auto',
        prompt: 'x',
        cwd: path.join(checkout, 'server'),
        env: buildSpawnEnv(config),
        timeoutMs: 10_000,
      },
      { ...config, claudeBin: fakeCli },
    );
    expectLiveFoldersUntouched();
  });

  it('every place that starts an agent CLI does this first', () => {
    for (const file of [
      'chat.ts',
      'session-multi-agent.ts',
      'finalize/in-session-reviewer.ts',
      'one-shot-spawn.ts',
      'heartbeat.ts',
      'slack.ts',
    ]) {
      const text = readFileSync(path.join(import.meta.dirname, file), 'utf8');
      const isolated = text.search(/^\s+isolateCheckoutHome\(/m);
      const spawned = text.search(/proc(: ChildProcess)? = (args\.spawnFn|spawn)\(/);
      expect(isolated, file).toBeGreaterThan(-1);
      expect(spawned, file).toBeGreaterThan(isolated);
    }
  });
});
