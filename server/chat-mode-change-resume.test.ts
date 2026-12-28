/**
 * A resumed Codex session receives only the user message on a normal turn.
 * After a mode switch the next resumed turn must carry the new mode's system
 * prompt and the mode-change notice. `spawn` is mocked; the test reads the
 * prompt argument the Codex CLI would have received.
 */
import './test/setup.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import type TestAgent from 'supertest/lib/agent.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getRequest } from './test/helpers.js';
import { cancelSessionChatRun } from './session-chat-cancel.js';
import { consumeSessionTermination } from './process-termination.js';
import {
  clearDesktopRunnerSystemPrompt,
  setDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

const FAKE_CLI = '/fake-cli/codex';

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  stdinText = '';
  pid = undefined;
  constructor() {
    super();
    this.stdin.on('data', (c: Buffer) => (this.stdinText += c.toString('utf8')));
  }
  kill() {
    return true;
  }
  finish(code: number | null, claudeReply?: string, claudeInitId?: string) {
    if (claudeInitId) {
      this.stdout.write(
        `${JSON.stringify({ type: 'system', subtype: 'init', session_id: claudeInitId })}\n`,
      );
    }
    if (claudeReply) {
      this.stdout.write(
        `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: claudeReply }] } })}\n`,
      );
      this.stdout.write(`${JSON.stringify({ type: 'result', result: claudeReply })}\n`);
    }
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

const procs: FakeProc[] = [];
/** 'enoent' makes the next spawn fail the way Node reports a missing binary. */
const nextSpawn = { fail: false };
const spawns: string[][] = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      spawns.push([...(rest[0] as string[])]);
      const proc = new FakeProc();
      procs.push(proc);
      const fail = nextSpawn.fail;
      nextSpawn.fail = false;
      setImmediate(() => {
        if (fail) {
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
  resolveSessionCliSpawnEnv: vi.fn(() => ({ PATH: '/usr/bin' })),
}));

const testPrefix = `mode-resume-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;
let request: TestAgent;

beforeAll(async () => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'mode-resume-'));
  request = await getRequest();
});
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  procs.length = 0;
  spawns.length = 0;
});

function handler(beginLocalTurnSnapshot?: ChatHandlerDeps['beginLocalTurnSnapshot']) {
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const agent = { id: agentId, name: 'Resume', engine: 'codex-cli' } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'Resume project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Resume',
    engine: 'codex-cli',
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
  } as EnrichedAgent;
  const deps: ChatHandlerDeps = {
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
    beginLocalTurnSnapshot,
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
    worktreeSettleMs: 0,
  };
  return { activeProcesses, handleChat: createChatHandler(deps).handleChat };
}

/** A Codex session with an established CLI conversation, so the next turn resumes it. */
function resumedSession(): string {
  const sessionId = `${testPrefix}-s-${randomUUID().slice(0, 8)}`;
  const stmts = getStmts();
  stmts.createSession.run(sessionId, agentId, 'Resume', 'codex-cli', 'auto', 0, 0, 1);
  stmts.updateSessionEngineSessionId.run('thread-1', sessionId);
  return sessionId;
}

/**
 * Run one turn to a clean finish. Returns what the CLI got and whether it
 * resumed the conversation; the fake CLI reports no thread id, so a turn that
 * started a new conversation leaves the session with none.
 */
async function nextTurn(sessionId: string): Promise<{ sent: string; resumed: boolean }> {
  const h = handler();
  const index = procs.length;
  await h.handleChat(null, { type: 'chat', agentId, sessionId, content: 'next step' });
  await vi.waitFor(() => expect(procs.length).toBeGreaterThan(index), { timeout: 10_000 });
  procs[index].finish(0);
  await vi.waitFor(() => expect(h.activeProcesses.size).toBe(0), { timeout: 10_000 });
  const args = spawns[index];
  return {
    sent: `${args.join('\n')}\n${procs[index].stdinText}`,
    resumed: args[1] === 'resume',
  };
}

const FULL_CONSULT_PROMPT = 'This turn runs in **Consult** mode';
const FULL_BUILD_PROMPT = 'This turn runs in **Chat** mode';

function switchTo(sessionId: string, mode: string) {
  return request.put(`/api/sessions/${sessionId}/mode`).send({ mode }).expect(200);
}

describe('mode switches and the CLI conversation', () => {
  it('resumes and tags every turn with the mode while the mode stays', async () => {
    const turn = await nextTurn(resumedSession());
    expect(turn.resumed).toBe(true);
    expect(turn.sent).toContain('next step');
    expect(turn.sent).toContain('this turn runs in Chat mode (`chat`)');
    expect(turn.sent).not.toContain('## Current session mode');
  });

  it("states the session row's automation level on a resumed turn and in a new prompt", async () => {
    const sessionId = resumedSession();
    await request
      .patch(`/api/sessions/${sessionId}`)
      .send({ finalize_automation: 'merge' })
      .expect(200);
    const level = "this session's Finalize automation level is Auto Merge (`merge`)";
    const resumed = await nextTurn(sessionId);
    expect(resumed.resumed).toBe(true);
    expect(resumed.sent).toContain(level);

    getStmts().updateSessionEngineSessionId.run(null, sessionId);
    const fresh = await nextTurn(sessionId);
    expect(fresh.sent).toMatch(
      /## Current session mode\n.*\*\*Chat\*\* mode.*level is Auto Merge \(`merge`\)/,
    );
  });

  it('starts a new conversation with the new mode prompt after a switch', async () => {
    const sessionId = resumedSession();
    await switchTo(sessionId, 'consult');

    const turn = await nextTurn(sessionId);
    expect(turn.resumed).toBe(false);
    expect(turn.sent).toContain(FULL_CONSULT_PROMPT);
    expect(turn.sent).toContain('next step');

    // Once the new conversation has an id, later turns resume it.
    getStmts().updateSessionEngineSessionId.run('thread-2', sessionId);
    const later = await nextTurn(sessionId);
    expect(later.resumed).toBe(true);
    expect(later.sent).toContain('this turn runs in Consult mode (`consult`)');
  });

  it('still starts a new conversation after a Stop during preparation', async () => {
    const sessionId = resumedSession();
    await switchTo(sessionId, 'consult');

    const stopped = handler(async (id) => {
      cancelSessionChatRun({ sessionId: id, activeProcesses: stopped.activeProcesses });
      return { end: async () => undefined };
    });
    await stopped.handleChat(null, { type: 'chat', agentId, sessionId, content: 'first try' });
    expect(procs).toHaveLength(0);

    const turn = await nextTurn(sessionId);
    expect(turn.resumed).toBe(false);
    expect(turn.sent).toContain(FULL_CONSULT_PROMPT);
  });

  it('still starts a new conversation after the binary fails to start', async () => {
    const sessionId = resumedSession();
    await switchTo(sessionId, 'consult');

    nextSpawn.fail = true;
    const failed = handler();
    const index = procs.length;
    await failed.handleChat(null, { type: 'chat', agentId, sessionId, content: 'first try' });
    await vi.waitFor(() => expect(procs.length).toBeGreaterThan(index), { timeout: 10_000 });
    await vi.waitFor(() => expect(failed.activeProcesses.size).toBe(0), { timeout: 10_000 });

    const turn = await nextTurn(sessionId);
    expect(turn.resumed).toBe(false);
    expect(turn.sent).toContain(FULL_CONSULT_PROMPT);
  });

  it('starts a new Build conversation after switching back while a Consult turn ran', async () => {
    const sessionId = resumedSession();
    await switchTo(sessionId, 'consult');

    const h = handler();
    const index = procs.length;
    await h.handleChat(null, { type: 'chat', agentId, sessionId, content: 'consult this' });
    await vi.waitFor(() => expect(procs.length).toBeGreaterThan(index), { timeout: 10_000 });
    expect(procs[index].stdinText).toContain(FULL_CONSULT_PROMPT);
    // The Consult conversation got an id, then the user switches back to Build.
    getStmts().updateSessionEngineSessionId.run('thread-consult', sessionId);
    await switchTo(sessionId, 'chat');
    procs[index].finish(143);
    await vi.waitFor(() => expect(h.activeProcesses.size).toBe(0), { timeout: 10_000 });

    const turn = await nextTurn(sessionId);
    expect(turn.resumed).toBe(false);
    expect(turn.sent).toContain(FULL_BUILD_PROMPT);
  });

  it('follows the latest mode when a second switch lands while a turn prepares', async () => {
    const sessionId = resumedSession();
    await switchTo(sessionId, 'consult');

    const switched = handler(async () => {
      await switchTo(sessionId, 'chat');
      return { end: async () => undefined };
    });
    await switched.handleChat(null, { type: 'chat', agentId, sessionId, content: 'first try' });
    expect(procs).toHaveLength(0);

    const turn = await nextTurn(sessionId);
    expect(turn.sent).toContain(FULL_BUILD_PROMPT);
    expect(turn.sent).not.toContain(FULL_CONSULT_PROMPT);
  });
});

describe('a mode switch while a finished turn is still closing', () => {
  it('writes the mode-change line once and leaves no stale stop reason', async () => {
    const sessionId = resumedSession();
    let releaseEnd!: () => void;
    const endHeld = new Promise<void>((resolve) => {
      releaseEnd = resolve;
    });
    let endStarted = false;
    const h = handler(async () => ({
      end: async () => {
        endStarted = true;
        await endHeld;
      },
    }));
    const index = procs.length;
    await h.handleChat(null, { type: 'chat', agentId, sessionId, content: 'next step' });
    await vi.waitFor(() => expect(procs.length).toBeGreaterThan(index), { timeout: 10_000 });

    // The CLI exits cleanly; the close handler waits on the end snapshot with
    // the process still registered, and the user switches mode then.
    procs[index].finish(0);
    await vi.waitFor(() => expect(endStarted).toBe(true), { timeout: 10_000 });
    expect(h.activeProcesses.has(sessionId)).toBe(true);
    cancelSessionChatRun({
      sessionId,
      activeProcesses: h.activeProcesses,
      reason: 'mode_change',
      scheduleEscalation: () => undefined,
    });
    releaseEnd();
    await vi.waitFor(() => expect(h.activeProcesses.size).toBe(0), { timeout: 10_000 });

    const lines = (
      getStmts().getMessages.all(sessionId) as Array<{ role: string; content: string }>
    ).filter((m) => m.role === 'system' && m.content.includes('session mode changed'));
    expect(lines).toHaveLength(1);
    expect(consumeSessionTermination(sessionId)).toBeNull();
  });
});

describe('Claude conversations across a mode switch', () => {
  function claudeSession(withHistory: boolean): string {
    const sessionId = `${testPrefix}-c-${randomUUID().slice(0, 8)}`;
    const stmts = getStmts();
    stmts.createSession.run(sessionId, agentId, 'Claude', 'claude-code', 'auto', 0, 0, 1);
    if (withHistory) {
      for (const [role, content] of [
        ['user', 'earlier question'],
        ['assistant', 'earlier answer'],
      ]) {
        stmts.addMessage.run(
          randomUUID(),
          sessionId,
          role,
          content,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        );
      }
      // The first conversation was created under the session id.
      stmts.updateSessionEngineSessionId.run(sessionId, sessionId);
    }
    return sessionId;
  }

  async function claudeTurn(sessionId: string): Promise<string[]> {
    const h = handler();
    const index = procs.length;
    await h.handleChat(null, { type: 'chat', agentId, sessionId, content: 'next step' });
    await vi.waitFor(() => expect(procs.length).toBeGreaterThan(index), { timeout: 10_000 });
    procs[index].finish(0, 'done');
    await vi.waitFor(() => expect(h.activeProcesses.size).toBe(0), { timeout: 10_000 });
    return spawns[index];
  }

  const sessionIdArg = (args: string[]) => args[args.indexOf('--session-id') + 1];

  it('names the first conversation after the session', async () => {
    const sessionId = claudeSession(false);
    const args = await claudeTurn(sessionId);
    expect(sessionIdArg(args)).toBe(sessionId);
    expect(getStmts().getSession.get(sessionId)).toMatchObject({ engine_session_id: sessionId });
  });

  it('does not bring back a conversation a mode switch dropped while the turn ran', async () => {
    const sessionId = claudeSession(false);
    const h = handler();
    const index = procs.length;
    await h.handleChat(null, { type: 'chat', agentId, sessionId, content: 'first turn' });
    await vi.waitFor(() => expect(procs.length).toBeGreaterThan(index), { timeout: 10_000 });
    const started = sessionIdArg(spawns[index]);

    // The user switches mode while the first turn is still going; its init
    // event and end-of-turn write arrive afterwards.
    await switchTo(sessionId, 'consult');
    procs[index].finish(0, 'done', started);
    await vi.waitFor(() => expect(h.activeProcesses.size).toBe(0), { timeout: 10_000 });
    expect(getStmts().getSession.get(sessionId)).toMatchObject({ engine_session_id: null });

    const next = await claudeTurn(sessionId);
    expect(next).not.toContain('--resume');
    expect(sessionIdArg(next)).not.toBe(started);
  });

  it('gives the conversation after a switch its own id, and resumes that one', async () => {
    const sessionId = claudeSession(true);
    await switchTo(sessionId, 'consult');

    const args = await claudeTurn(sessionId);
    expect(args).not.toContain('--resume');
    const fresh = sessionIdArg(args);
    expect(fresh).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh).not.toBe(sessionId);
    expect(getStmts().getSession.get(sessionId)).toMatchObject({ engine_session_id: fresh });

    const later = await claudeTurn(sessionId);
    expect(later[later.indexOf('--resume') + 1]).toBe(fresh);
  });
});

describe('desktop app running a Hub turn', () => {
  it("tags the message and the machine's own follow-ups with the Hub's mode", async () => {
    const sessionId = resumedSession();
    setDesktopRunnerSystemPrompt(sessionId, 'HUB PROMPT FOR CONSULT', null, {
      sessionMode: 'consult',
      finalizeAutomation: 'push',
    });
    try {
      const first = await nextTurn(sessionId);
      expect(first.sent).toContain('this turn runs in Consult mode (`consult`)');
      expect(first.sent).not.toContain('Chat mode');
      expect(first.sent).toContain('Finalize automation level is Build and Push (`push`)');

      // A ReAct follow-up the machine builds itself, while the Hub turn runs.
      const h = handler();
      const index = procs.length;
      await h.handleChat(null, {
        type: 'chat',
        agentId,
        sessionId,
        content: 'continue',
        _autoContinuation: true,
        _continuationDepth: 1,
      });
      await vi.waitFor(() => expect(procs.length).toBeGreaterThan(index), { timeout: 10_000 });
      procs[index].finish(0);
      await vi.waitFor(() => expect(h.activeProcesses.size).toBe(0), { timeout: 10_000 });
      const followUp = `${spawns[index].join('\n')}\n${procs[index].stdinText}`;
      expect(followUp).toContain('this turn runs in Consult mode (`consult`)');
      expect(followUp).toContain('Finalize automation level is Build and Push (`push`)');
    } finally {
      clearDesktopRunnerSystemPrompt(sessionId);
    }
  });

  it('adds no tag of its own when the Hub sent none (an older Hub tags the message)', async () => {
    const sessionId = resumedSession();
    setDesktopRunnerSystemPrompt(sessionId, 'HUB PROMPT', null);
    try {
      const turn = await nextTurn(sessionId);
      expect(turn.sent).not.toContain('this turn runs in');
    } finally {
      clearDesktopRunnerSystemPrompt(sessionId);
    }
  });
});
