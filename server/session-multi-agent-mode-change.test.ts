/**
 * Advisor turns and session mode: the advisor's prompt states the mode, and a
 * mode switch that lands while an advisor prepares keeps its CLI from
 * launching and says why. `spawn` is mocked; no executable runs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import {
  activeMultiAgentRounds,
  handleMultiAgentCancel,
  handleMultiAgentChat,
  initSessionMultiAgent,
} from './session-multi-agent.js';
import { getDb, initDb } from './db.js';
import {
  CURSOR_SPEND_ROW,
  SPEND_ROW_COLUMNS,
  cursorResultLine,
} from './test/cursor-result-line.js';
import type { AppConfig, EnrichedAgent, SessionRow, Stmts } from './types.js';

const FAKE_CLI = '/fake-cli/advisor';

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
  finish(code: number | null, text = 'looks fine') {
    if (text) this.stdout.write(`${JSON.stringify({ type: 'result', result: text })}\n`);
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

const advisorSpawns: Array<{ proc: FakeProc; args: string[] }> = [];
const engine = vi.hoisted(() => ({ name: 'claude-code' }));
const prep = vi.hoisted(() => ({ hook: null as null | (() => void) }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      const proc = new FakeProc();
      advisorSpawns.push({ proc, args: [...((rest[0] as string[]) ?? [])] });
      return proc;
    }),
  };
});

vi.mock('./process-groups.js', () => ({
  trackChild: vi.fn(),
  killProcessGroup: vi.fn((proc: FakeProc) => setImmediate(() => proc.finish(null, ''))),
}));

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

vi.mock('./session-ownership.js', () => ({
  getSessionOwner: vi.fn(() => 'user-1'),
  getWsAuthUserId: vi.fn(() => null),
}));

const found = vi.hoisted(() => ({ primary: null as unknown }));
vi.mock('./project-model.js', () => ({ findAgent: vi.fn(() => found.primary) }));

vi.mock('./cursor-auth-warm.js', () => ({
  warmCursorAuthForSpawn: vi.fn(async () => {
    prep.hook?.();
  }),
}));

vi.mock('./cursor-create-chat.js', () => ({
  createCursorChatBounded: vi.fn(async () => 'cursor-chat-1'),
}));

vi.mock('./session-multi-engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-multi-engine.js')>();
  return {
    ...actual,
    resolveAdvisorEngineAndModel: vi.fn(() => ({ engine: engine.name, model: 'm' })),
  };
});

const primary = {
  id: 'primary',
  name: 'Lead',
  color: '#f00',
  engine: 'claude-code',
  projectId: 'p1',
  cwd: '/tmp/project',
} as EnrichedAgent;
const advisor = { ...primary, id: 'advisor', name: 'Reviewer', color: '#0f0' } as EnrichedAgent;

let counter = 0;

function setup(sessionMode: string) {
  const sessionId = `multi-agent-mode-${++counter}`;
  const session = {
    id: sessionId,
    agent_id: primary.id,
    use_worktree: 0,
    max_turns: 10,
    worktree_path: '/tmp/multi-agent',
    session_mode: sessionMode,
  } as SessionRow;
  const added: string[] = [];
  initSessionMultiAgent({
    stmts: {
      getSession: { get: vi.fn(() => session) },
      getSessionAgents: {
        all: vi.fn(() => [
          {
            id: 'participant-0',
            session_id: sessionId,
            agent_id: advisor.id,
            model: null,
            engine: null,
            position: 0,
            added_at: '',
          },
        ]),
      },
      getMessages: { all: vi.fn(() => []) },
      addMessage: { run: vi.fn((...a: unknown[]) => added.push(String(a[3]))) },
      touchSession: { run: vi.fn() },
      getNextQueuedMessage: { get: vi.fn(() => undefined) },
    } as unknown as Stmts,
    broadcast: vi.fn(),
    getEnrichedAgent: vi.fn((id: string) => (id === primary.id ? primary : advisor)),
    buildEnrichedPrompt: vi.fn(() => ''),
    getClaudeBin: () => FAKE_CLI,
    getCursorBin: () => FAKE_CLI,
    getGeminiBin: () => FAKE_CLI,
    getCodexBin: () => FAKE_CLI,
    getGrokBin: () => FAKE_CLI,
    getConfig: () => ({ multiAgentTurnTimeoutMs: 60_000 }) as AppConfig,
    getMaxQueueSize: () => 10,
    runExecutorTurn: vi.fn(async () => {}),
  });
  const round = handleMultiAgentChat(null, {
    type: 'chat',
    agentId: primary.id,
    sessionId,
    content: 'fix the bug',
  });
  return { sessionId, round, added };
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  advisorSpawns.length = 0;
  engine.name = 'claude-code';
  prep.hook = null;
  found.primary = null;
  activeMultiAgentRounds.clear();
});

describe('advisor turns and session mode', () => {
  it("states the session's current mode in the advisor's prompt and message", async () => {
    const t = setup('consult');
    await waitFor(() => advisorSpawns.length === 1);
    const { proc, args } = advisorSpawns[0]!;
    const sent = `${args.join('\n')}\n${proc.stdinText}`;
    proc.finish(0);
    await t.round;
    expect(sent).toContain('this turn runs in Consult mode (`consult`)');
  });

  it('books the tokens of an advisor that runs on Cursor', async () => {
    engine.name = 'cursor-agent';
    found.primary = {
      project: { id: 'p1', name: 'P', cwd: '/tmp/project', agents: [] },
      agent: {},
    };
    const t = setup('chat');
    await waitFor(() => advisorSpawns.length === 1);
    const { proc } = advisorSpawns[0]!;
    proc.stdout.write(`${cursorResultLine('looks fine')}\n`);
    proc.finish(0, '');
    await t.round;
    expect(
      getDb()
        .prepare(`SELECT ${SPEND_ROW_COLUMNS} FROM model_spend_turns WHERE session_id = ?`)
        .all(t.sessionId),
    ).toEqual([CURSOR_SPEND_ROW]);
  });

  it('books it in the organization the round began in', async () => {
    engine.name = 'cursor-agent';
    found.primary = {
      project: { id: 'p1', name: 'P', cwd: '/tmp/project', agents: [] },
      agent: {},
    };
    const own = getDb();
    prep.hook = () => initDb(mkdtempSync(path.join(tmpdir(), 'advisor-org-')));
    const booked = (id: string) =>
      getDb().prepare('SELECT 1 FROM model_spend_turns WHERE session_id = ?').all(id).length;
    const t = setup('chat');
    try {
      await waitFor(() => advisorSpawns.length === 1);
      advisorSpawns[0]!.proc.stdout.write(`${cursorResultLine('looks fine')}\n`);
      advisorSpawns[0]!.proc.finish(0, '');
      await t.round;
      expect(booked(t.sessionId)).toBe(0);
    } finally {
      initDb(path.dirname(own.name));
    }
    expect(booked(t.sessionId)).toBe(1);
  });

  it('does not launch an advisor when a mode switch lands while it prepares', async () => {
    engine.name = 'cursor-agent';
    let sessionId = '';
    prep.hook = () => handleMultiAgentCancel(sessionId, 'mode_change');
    const t = setup('chat');
    sessionId = t.sessionId;
    await t.round;
    expect(advisorSpawns).toHaveLength(0);
    expect(t.added).toContain('(stopped: the session mode changed)');
  });
});
