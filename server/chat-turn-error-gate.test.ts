/**
 * Turn-error gate lifecycle — `sessions.last_turn_error` must clear ONLY on
 * a verifiably clean turn close, never at spawn.
 *
 * Regression for the review finding on the turn-error gate PR: the first
 * implementation cleared the flag when the CLI process spawned. In the
 * transient retry paths the recovery spawn immediately nulled the flag, so a
 * parked ready_to_push Finalize run (or an auto-start check) could fire
 * while the recovery turn was still in flight — violating the fail-closed
 * contract. These tests drive real handleChat turns against stub CLI
 * scripts (never the real claude/cursor/gemini/codex binaries — see
 * server/test/setup.ts) and assert the gate's observable lifecycle.
 */
import './test/setup.js';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { once } from 'node:events';
import {
  buildRunCancelledSystemMessage,
  consumeSessionTermination,
  markSessionTermination,
} from './process-termination.js';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { ChildProcess } from 'child_process';
import type { ActiveChatProcess } from './active-chat-process.js';
import type { Agent, EnrichedAgent, Project, SessionRow } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const testPrefix = `teg-${randomUUID().slice(0, 8)}`;
let binDir: string;
let slowCleanBin: string;
let failBin: string;

beforeAll(() => {
  binDir = mkdtempSync(path.join(tmpdir(), 'turn-error-gate-'));
  // Clean turn that stays in flight long enough for the mid-flight assert.
  slowCleanBin = path.join(binDir, 'slow-clean.sh');
  writeFileSync(slowCleanBin, '#!/bin/sh\ncat > /dev/null 2>&1\nsleep 0.5\nexit 0\n');
  chmodSync(slowCleanBin, 0o755);
  // Turn that ends in an error with no output.
  failBin = path.join(binDir, 'fail.sh');
  writeFileSync(failBin, '#!/bin/sh\ncat > /dev/null 2>&1\nexit 1\n');
  chmodSync(failBin, 0o755);
});

afterAll(() => {
  rmSync(binDir, { recursive: true, force: true });
});

function makeDeps(agentId: string, bin: string): ChatHandlerDeps {
  const agent = {
    id: agentId,
    name: 'Turn-error gate agent',
    engine: 'claude-code',
  } as Agent;
  const project = {
    id: 'proj-turn-error-gate',
    name: 'Turn-error gate project',
    cwd: '/tmp',
    ahw: '',
    agents: [],
  } as unknown as Project;
  const enriched = {
    id: agentId,
    name: 'Turn-error gate agent',
    engine: 'claude-code',
    projectId: 'proj-turn-error-gate',
    cwd: '/tmp',
    ahw: '',
    workspace: '/tmp',
  } as unknown as EnrichedAgent;
  return {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses: new Map<string, ActiveChatProcess>(),
    autonomousProjects: new Set(),
    getClaudeBin: () => bin,
    getCursorBin: () => bin,
    getGeminiBin: () => bin,
    getCodexBin: () => bin,
    getGrokBin: () => bin,
    uploadsDir: '/tmp',
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => '/tmp'),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
}

function seedSession(suffix: string): { agentId: string; sessionId: string } {
  const agentId = `${testPrefix}-agent-${suffix}`;
  const sessionId = `${testPrefix}-sess-${suffix}`;
  getStmts().createSession.run(
    sessionId,
    agentId,
    'turn-error gate test',
    'claude-code',
    'claude-opus-4-8',
    0,
    0,
    1,
  );
  return { agentId, sessionId };
}

function getFlag(sessionId: string): string | null {
  const row = getStmts().getSession.get(sessionId) as SessionRow | undefined;
  return row?.last_turn_error ?? null;
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('turn-error gate lifecycle (sessions.last_turn_error)', () => {
  it.each([
    { code: null, signal: 'SIGKILL' as const },
    { code: 0, signal: null },
  ])(
    'preserves the replacement cancellation when an old close arrives ($code, $signal)',
    async ({ code, signal }) => {
      const { agentId, sessionId } = seedSession(`late-close-${code ?? signal}`);
      const deps = makeDeps(agentId, slowCleanBin);
      const broadcast = vi.fn();
      deps.broadcast = broadcast;
      const { handleChat } = createChatHandler(deps);
      const stmts = getStmts();

      // Capture the actual chat close handler and reap the fixture process now,
      // so callback delivery order is controlled without timers or real CLIs.
      const startTurnWithDelayedClose = async () => {
        await handleChat(null, { type: 'chat', agentId, sessionId, content: 'do work' });
        const handle = deps.activeProcesses.get(sessionId)!;
        expect(handle?.hostChild).toBeDefined();
        const child = handle.hostChild as ChildProcess;
        const close = child.listeners('close').at(-1)!;
        expect(close).toBeTypeOf('function');
        child.removeListener('close', close);
        const closed = once(child, 'close');
        handle.kill('SIGKILL');
        await closed;
        return {
          handle,
          close: (code: number | null, signal: NodeJS.Signals | null) =>
            close.call(child, code, signal),
        };
      };

      try {
        const old = await startTurnWithDelayedClose();
        // Model the deregistration/replacement that makes the old callback stale.
        deps.activeProcesses.delete(sessionId);
        stmts.deleteActiveTask.run(sessionId);
        const replacement = await startTurnWithDelayedClose();
        const replacementTask = stmts.getActiveTask.get(sessionId);
        expect(replacementTask).toBeDefined();
        markSessionTermination(sessionId, 'user_cancel');
        broadcast.mockClear();
        vi.mocked(deps.drainQueue).mockClear();

        await old.close(code, signal);
        expect(deps.activeProcesses.get(sessionId)).toBe(replacement.handle);
        expect(stmts.getActiveTask.get(sessionId)).toEqual(replacementTask);
        expect(broadcast).not.toHaveBeenCalled();
        expect(deps.drainQueue).not.toHaveBeenCalled();

        // Its own close must still see the explicit Stop reason, not unknown_signal.
        await replacement.close(null, 'SIGTERM');
        expect(broadcast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'message',
            sessionId,
            message: expect.objectContaining({
              role: 'system',
              content: buildRunCancelledSystemMessage('user_cancel'),
            }),
          }),
        );
        expect(broadcast).toHaveBeenCalledWith({ type: 'interrupted', sessionId });
        expect(deps.drainQueue).toHaveBeenCalledTimes(1);
        expect(deps.activeProcesses.has(sessionId)).toBe(false);
        expect(stmts.getActiveTask.get(sessionId)).toBeUndefined();
        expect(consumeSessionTermination(sessionId)).toBeNull();
      } finally {
        consumeSessionTermination(sessionId);
        deps.activeProcesses.delete(sessionId);
        stmts.deleteActiveTask.run(sessionId);
      }
    },
  );

  it('sets the error gate before draining after an ENOENT spawn and preserves it on close', async () => {
    const { agentId, sessionId } = seedSession('enoent');
    const deps = makeDeps(agentId, path.join(binDir, 'missing-fixture'));
    const flagsAtDrain: Array<string | null> = [];
    deps.drainQueue = vi.fn(() => flagsAtDrain.push(getFlag(sessionId)));
    const { handleChat } = createChatHandler(deps);
    expect(getFlag(sessionId)).toBeNull();
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'do work' });
    await waitFor(() => flagsAtDrain.length > 0);
    expect(flagsAtDrain[0]).toBe('claude-code failed to spawn');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getFlag(sessionId)).toBe('claude-code failed to spawn');
    expect(deps.activeProcesses.has(sessionId)).toBe(false);
  });

  it('an errored close sets the flag (no-output, non-transient exit)', async () => {
    const { agentId, sessionId } = seedSession('err');
    const { handleChat } = createChatHandler(makeDeps(agentId, failBin));

    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'do work' });

    await waitFor(() => getFlag(sessionId) !== null);
    expect(getFlag(sessionId)).toContain('exited with code 1');
  });

  // The reviewer-flagged race: a recovery turn spawning must NOT reopen the
  // automation gate. The flag stays set while the replacement turn is in
  // flight and clears only after its clean close.
  it('keeps the flag set while a recovery turn is in flight; clears only on clean close', async () => {
    const { agentId, sessionId } = seedSession('recover');
    const priorError = 'API Error: The socket connection was closed unexpectedly';
    getStmts().updateSessionLastTurnError.run(priorError, sessionId);

    const { handleChat } = createChatHandler(makeDeps(agentId, slowCleanBin));
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'continue the work' });

    // handleChat resolved => the CLI process spawned and is sleeping. A
    // parked ready_to_push auto-push checking the session NOW must still see
    // the errored state.
    expect(getFlag(sessionId)).toBe(priorError);

    // Clean close is the only event that reopens the gate.
    await waitFor(() => getFlag(sessionId) === null);
  });

  it('a turn that errors again keeps the gate closed after the recovery attempt', async () => {
    const { agentId, sessionId } = seedSession('still-bad');
    getStmts().updateSessionLastTurnError.run('API Error: 529 overloaded_error', sessionId);

    const { handleChat } = createChatHandler(makeDeps(agentId, failBin));
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'retry the work' });

    // Wait for the errored close to land its own flag value.
    await waitFor(
      () => getFlag(sessionId) !== null && getFlag(sessionId) !== 'API Error: 529 overloaded_error',
    );
    expect(getFlag(sessionId)).toContain('exited with code 1');
  });
});

describe('a CLI that exits with code 0', () => {
  const DIAGNOSTIC = '[claude-code:unrecognized_model] {"model":"m","query_source":"sdk"}';
  const INIT = '{"type":"system","subtype":"init","session_id":"s","model":"m"}';
  const RESULT = '{"type":"result","subtype":"success","is_error":false,"result":""}';
  const TEXT = '{"type":"assistant","message":{"content":[{"type":"text","text":"Done."}]}}';

  async function run(name: string, stdout: string[]) {
    const bin = path.join(binDir, `${name}.sh`);
    const lines = stdout.map((l) => `printf '%s\\n' '${l}'`).join('\n');
    writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\n${lines}\necho '${DIAGNOSTIC}' >&2\nexit 0\n`);
    chmodSync(bin, 0o755);
    const { agentId, sessionId } = seedSession(name);
    const { handleChat } = createChatHandler(makeDeps(agentId, bin));
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'do work' });
    const replies = () =>
      (getStmts().getMessages.all(sessionId) as Array<{ role: string; content: string }>)
        .filter((m) => m.role === 'assistant')
        .map((m) => m.content);
    await waitFor(() => replies().length > 0);
    expect(replies().join()).not.toContain('unrecognized_model');
    return { replies: replies(), error: getFlag(sessionId) };
  }

  it.each([
    ['only a diagnostic line', 'cut-diagnostic', []],
    ['output that breaks off', 'cut-output', [INIT, '{"type":"user","message":{"content":[{"typ']],
  ])('and leaves %s has failed', async (_what, name, stdout) => {
    const { replies, error } = await run(name, stdout);
    expect(error).toBe('claude-code stopped before it finished the turn.');
    expect(replies).toEqual([`⚠️ Error: ${error}`]);
  });

  it('and breaks off after some text has failed, and keeps the text', async () => {
    expect(await run('cut-text', [INIT, TEXT])).toEqual({
      replies: ['Done.'],
      error: 'claude-code stopped before it finished the turn.',
    });
  });

  it('while it waits for an answer has not failed', async () => {
    const ask =
      'Pick:\\n```agenthub:ask\\n[{\\"question\\":\\"A?\\",\\"header\\":\\"A\\",\\"options\\":[{\\"label\\":\\"x\\"},{\\"label\\":\\"y\\"}]}]\\n```';
    const { error } = await run('asks', [INIT, TEXT.replace('Done.', ask)]);
    expect(error).toBeNull();
  });

  it('after its final result has finished the turn, with or without a text', async () => {
    expect(await run('full-text', [INIT, TEXT, RESULT])).toEqual({
      replies: ['Done.'],
      error: null,
    });
    expect(await run('full-empty', [INIT, RESULT])).toEqual({
      replies: ['(empty response)'],
      error: null,
    });
  });
});

describe('handleChat _acceptTurn gate', () => {
  function messageCount(sessionId: string): number {
    return (getStmts().getMessages.all(sessionId) as unknown[]).length;
  }

  it('drops a withdrawn turn before persisting or spawning', async () => {
    const { agentId, sessionId } = seedSession('accept-closed');
    const deps = makeDeps(agentId, slowCleanBin);
    const accepted = vi.fn();
    const { handleChat } = createChatHandler(deps);
    await handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: 'late verify turn',
      _acceptTurn: () => false,
      _onUserMessagePersisted: accepted,
    });
    expect(accepted).toHaveBeenCalledWith(false);
    expect(messageCount(sessionId)).toBe(0);
    expect(deps.activeProcesses.has(sessionId)).toBe(false);
  });

  it('tells the gate the session is busy, and a refusal is not queued', async () => {
    const { agentId, sessionId } = seedSession('accept-busy');
    const deps = makeDeps(agentId, slowCleanBin);
    deps.activeProcesses.set(sessionId, {} as ActiveChatProcess);
    const accepted = vi.fn();
    const gate = vi.fn(({ busy }: { busy: boolean }) => !busy);
    const { handleChat } = createChatHandler(deps);
    try {
      await handleChat(null, {
        type: 'chat',
        agentId,
        sessionId,
        content: 'late verify turn',
        _acceptTurn: gate,
        _onUserMessagePersisted: accepted,
      });
      expect(gate).toHaveBeenCalledWith({ busy: true });
      expect(accepted).toHaveBeenCalledWith(false);
      expect(messageCount(sessionId)).toBe(0);
      expect(getStmts().getNextQueuedMessage.get(sessionId)).toBeUndefined();
    } finally {
      deps.activeProcesses.delete(sessionId);
    }
  });

  it('persists when the gate is open', async () => {
    const { agentId, sessionId } = seedSession('accept-open');
    const deps = makeDeps(agentId, slowCleanBin);
    deps.activeProcesses.set(sessionId, {} as ActiveChatProcess);
    const accepted = vi.fn();
    const { handleChat } = createChatHandler(deps);
    try {
      await handleChat(null, {
        type: 'chat',
        agentId,
        sessionId,
        content: 'verify turn',
        _acceptTurn: () => true,
        _onUserMessagePersisted: accepted,
      });
      expect(accepted).toHaveBeenCalledWith(true);
      expect(getStmts().getNextQueuedMessage.get(sessionId)).toBeDefined();
    } finally {
      deps.activeProcesses.delete(sessionId);
      getStmts().clearSessionQueue.run(sessionId);
    }
  });
});
