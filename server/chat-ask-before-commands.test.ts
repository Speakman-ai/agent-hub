import './test/setup.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { ActiveChatProcess } from './active-chat-process.js';
import { projectHasPreparingTurn } from './project-link-transfer.js';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const testPrefix = `ask-cmds-${randomUUID().slice(0, 8)}`;
let tmpRoot: string;
const broadcasts: Record<string, unknown>[] = [];

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'ask-cmds-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function makeDeps(
  engine: string,
  activeProcesses: Map<string, ActiveChatProcess>,
  argvRecorderBin: string,
  projectMode = 'dev',
  askBeforeCommands = true,
): ChatHandlerDeps {
  const agentId = `${testPrefix}-${engine}-agent`;
  const agent = { id: agentId, name: 'Ask before commands agent', engine } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'Ask before commands project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: projectMode,
    workInPlace: true,
    askBeforeCommands,
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Ask before commands agent',
    engine,
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
  } as EnrichedAgent;

  return {
    broadcast: (d) => broadcasts.push(d as Record<string, unknown>),
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => argvRecorderBin,
    getCursorBin: () => argvRecorderBin,
    getGeminiBin: () => argvRecorderBin,
    getCodexBin: () => argvRecorderBin,
    getGrokBin: () => argvRecorderBin,
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
}

function seedSession(
  engine: string,
  sessionMode: string,
  askMode = 0,
): { agentId: string; sessionId: string } {
  const agentId = `${testPrefix}-${engine}-agent`;
  const sessionId = `${testPrefix}-${engine}-session-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(
    sessionId,
    agentId,
    'ask before commands test',
    engine,
    'auto',
    0,
    askMode,
    1,
  );
  getStmts().updateSessionMode.run(sessionMode, sessionId);
  return { agentId, sessionId };
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function spawnTurn(
  engine: string,
  options: {
    projectMode?: string;
    sessionMode?: string;
    askMode?: number;
    askBeforeCommands?: boolean;
    cliVersion?: string;
  } = {},
): Promise<string[]> {
  const cliVersion = options.cliVersion ?? '2.1.325 (Claude Code)';
  const argFile = path.join(tmpRoot, `${engine}-${randomUUID()}.args`);
  const argvRecorderBin = path.join(tmpRoot, `${engine}-${randomUUID()}-record-argv.sh`);
  writeFileSync(
    argvRecorderBin,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${cliVersion}"; exit 0; fi\nprintf "%s\\n" "$@" > "${argFile}"\ncat >/dev/null 2>&1\nexit 0\n`,
  );
  chmodSync(argvRecorderBin, 0o755);
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const { handleChat } = createChatHandler(
    makeDeps(
      engine,
      activeProcesses,
      argvRecorderBin,
      options.projectMode,
      options.askBeforeCommands ?? true,
    ),
  );
  const { agentId, sessionId } = seedSession(
    engine,
    options.sessionMode ?? 'chat',
    options.askMode ?? 0,
  );

  await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Can you inspect this?' });
  await waitFor(() => existsSync(argFile));
  await waitFor(() => activeProcesses.size === 0);

  return readFileSync(argFile, 'utf8').trimEnd().split('\n');
}

beforeEach(() => {
  vi.stubEnv('AGENT_HUB_MODE', 'local');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Ask before commands spawn', () => {
  it('runs Claude in default mode with a Hub-owned --settings hook file', async () => {
    const args = await spawnTurn('claude-code');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    const settingsPath = args[args.indexOf('--settings') + 1]!;
    expect(settingsPath).toMatch(/ask-before-commands/);
    expect(path.relative(tmpRoot, settingsPath).startsWith('..')).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(settings.hooks.PreToolUse[0].matcher).toBe('*');
    expect(existsSync(path.join(tmpRoot, '.claude', 'settings.json'))).toBe(false);
  });

  it('keeps full access when the toggle is off', async () => {
    const args = await spawnTurn('claude-code', { askBeforeCommands: false });
    expect(args[args.indexOf('--permission-mode') + 1]).not.toBe('default');
    expect(args).not.toContain('--settings');
  });

  it('refuses engines that cannot route approvals to chat', async () => {
    const recorder = path.join(tmpRoot, `codex-${randomUUID()}-record-argv.sh`);
    const argFile = `${recorder}.args`;
    writeFileSync(recorder, `#!/bin/sh\nprintf "%s\\n" "$@" > "${argFile}"\nexit 0\n`);
    chmodSync(recorder, 0o755);
    const { handleChat } = createChatHandler(makeDeps('codex-cli', new Map(), recorder));
    const { agentId, sessionId } = seedSession('codex-cli', 'chat');
    broadcasts.length = 0;
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'hi' });
    await waitFor(() => broadcasts.some((b) => b.type === 'error' && b.sessionId === sessionId));
    const err = broadcasts.find((b) => b.type === 'error' && b.sessionId === sessionId)!;
    expect(String(err.error)).toMatch(/Ask before commands is on/);
    expect(projectHasPreparingTurn(`${testPrefix}-project`)).toBe(false);
    expect(existsSync(argFile)).toBe(false);
  });

  it('refuses a Claude Code too old to block on hook failure', async () => {
    const recorder = path.join(tmpRoot, `claude-old-${randomUUID()}-record-argv.sh`);
    const argFile = `${recorder}.args`;
    writeFileSync(
      recorder,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.100 (Claude Code)"; exit 0; fi\nprintf "%s\\n" "$@" > "${argFile}"\nexit 0\n`,
    );
    chmodSync(recorder, 0o755);
    const { handleChat } = createChatHandler(makeDeps('claude-code', new Map(), recorder));
    const { agentId, sessionId } = seedSession('claude-code', 'chat');
    broadcasts.length = 0;
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'hi' });
    await waitFor(() => broadcasts.some((b) => b.type === 'error' && b.sessionId === sessionId));
    const err = broadcasts.find((b) => b.type === 'error' && b.sessionId === sessionId)!;
    expect(String(err.error)).toMatch(/needs Claude Code 2\.1\.295 or later/);
    expect(existsSync(argFile)).toBe(false);
  });
});
