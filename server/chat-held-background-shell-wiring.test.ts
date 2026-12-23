/**
 * A Hub background shell that ended during a turn starts no turn of its own.
 * Its result has to reach the agent with whatever turn comes next, exactly once.
 *
 * Uses an argv-recording fake CLI; no real `claude` is ever spawned.
 */
import './test/setup.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { ActiveChatProcess } from './active-chat-process.js';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { WakePromptShell } from './background-shells/background-shell-watch.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const testPrefix = `held-shell-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'held-shell-wiring-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function makeDeps(
  activeProcesses: Map<string, ActiveChatProcess>,
  bin: string,
  held: Map<string, WakePromptShell>,
): ChatHandlerDeps {
  const agent = { id: agentId, name: 'BG target', engine: 'claude-code' } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'BG target project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'BG target',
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
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
    listHeldBackgroundShells: () => [...held.values()],
    markHeldBackgroundShellsDelivered: (ids) => ids.forEach((id) => held.delete(id)),
  };
}

function seedSession(): string {
  const sessionId = `${testPrefix}-session-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'BG shells', 'claude-code', 'auto', 1, 0, 1);
  return sessionId;
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const SHELL: WakePromptShell = {
  id: 'shell-1',
  label: 'server test suite',
  command: 'npm run test:server',
  status: 'exited',
  exit_code: 0,
  logTail: ['389 passed'],
};

function makeFakeCli(delaySeconds = 0): { bin: string; prompts: () => string[] } {
  const argFile = path.join(tmpRoot, `${randomUUID()}.args`);
  const bin = path.join(tmpRoot, `${randomUUID()}-fake-cli.sh`);
  writeFileSync(
    bin,
    `#!/bin/sh\nfor a in "$@"; do last="$a"; done\n` +
      `printf '%s\\000' "$last" >> "${argFile}"\n` +
      `cat >/dev/null 2>&1\nsleep ${delaySeconds}\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    prompts: () =>
      existsSync(argFile) ? readFileSync(argFile, 'utf8').split('\u0000').slice(0, -1) : [],
  };
}

function finishedInTurnNotices(sessionId: string): string[] {
  const messages = getStmts().getMessages.all(sessionId) as {
    content: string;
    metadata: string | null;
  }[];
  return messages
    .filter((m) => m.metadata?.includes('background_shell_finished_in_turn'))
    .map((m) => m.content);
}

describe('background shells that ended during a turn', () => {
  it('leads the next turn with the result, once', async () => {
    const sessionId = seedSession();
    const held = new Map([[SHELL.id, SHELL]]);
    const { bin, prompts } = makeFakeCli();
    const activeProcesses = new Map<string, ActiveChatProcess>();
    const { handleChat } = createChatHandler(makeDeps(activeProcesses, bin, held));

    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'What next?' });
    await waitFor(() => prompts().length === 1 && activeProcesses.size === 0);
    expect(prompts()[0]).toContain('server test suite');
    expect(prompts()[0]).toContain('389 passed');
    expect(prompts()[0]).toContain('What next?');
    expect(held.size).toBe(0);
    expect(finishedInTurnNotices(sessionId)).toEqual([]);

    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'And now?' });
    await waitFor(() => prompts().length === 2 && activeProcesses.size === 0);
    expect(prompts()[1]).not.toContain('finished while an earlier turn was running');
  });

  it('delivers every result it clears when more finished than get full output', async () => {
    const sessionId = seedSession();
    const shells = Array.from({ length: 11 }, (_, i): WakePromptShell => {
      const failed = i === 10;
      return {
        ...SHELL,
        id: `overflow-${i}`,
        label: `shard ${i}`,
        status: failed ? 'failed' : 'exited',
        exit_code: failed ? 3 : 0,
      };
    });
    const held = new Map(shells.map((shell) => [shell.id, shell]));
    const { bin, prompts } = makeFakeCli();
    const activeProcesses = new Map<string, ActiveChatProcess>();
    const { handleChat } = createChatHandler(makeDeps(activeProcesses, bin, held));

    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'What next?' });
    await waitFor(() => prompts().length === 1 && activeProcesses.size === 0);

    const cleared = shells.filter((shell) => !held.has(shell.id));
    expect(cleared).toHaveLength(11);
    for (const shell of cleared) expect(prompts()[0]).toContain(`(shell id: ${shell.id}): `);
    expect(prompts()[0]).toContain('(shell id: overflow-10): failed (exit 3)');
  });

  it('keeps the result when the CLI fails to spawn', async () => {
    const sessionId = seedSession();
    const held = new Map([[SHELL.id, SHELL]]);
    const activeProcesses = new Map<string, ActiveChatProcess>();
    const missing = path.join(tmpRoot, 'does-not-exist');
    const { handleChat } = createChatHandler(makeDeps(activeProcesses, missing, held));

    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'What next?' });
    await waitFor(() => activeProcesses.size === 0);
    expect(held.size).toBe(1);
  });

  it('tells the human at turn end and starts no turn', async () => {
    const sessionId = seedSession();
    const held = new Map<string, WakePromptShell>();
    const { bin, prompts } = makeFakeCli(1);
    const activeProcesses = new Map<string, ActiveChatProcess>();
    const { handleChat } = createChatHandler(makeDeps(activeProcesses, bin, held));

    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Run the suite.' });
    await waitFor(() => prompts().length === 1);
    held.set(SHELL.id, SHELL);
    await waitFor(() => finishedInTurnNotices(sessionId).length > 0);

    expect(finishedInTurnNotices(sessionId)[0]).toContain('server test suite');
    expect(prompts()).toHaveLength(1);
    expect(held.size).toBe(1);
  });
});
