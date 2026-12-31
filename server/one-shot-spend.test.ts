/** What a one-shot prompt writes to the spend ledger. The CLIs are in-memory processes. */
import { randomUUID } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbModule from './db.js';
import type { SupportedEngine } from './engine-availability.js';
import { runOneShotPromptWithFailover } from './one-shot-failover.js';
import { runOneShotPrompt, type OneShotDetailed } from './one-shot-spawn.js';
import { countedModelSpend } from './project-spend-limit.js';
import { projectSpend } from './project-spend.js';
import type { AppConfig } from './types.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('spawn must not be called');
  }),
}));
vi.mock('./process-groups.js', () => ({ trackChild: vi.fn(), killProcessGroup: vi.fn() }));
vi.mock('./cursor-auth-warm.js', () => ({ warmCursorAuthForHome: vi.fn(async () => {}) }));

const home = mkdtempSync(path.join(tmpdir(), 'one-shot-spend-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const bin = process.execPath;
const cfg = {
  claudeBin: bin,
  cursorBin: bin,
  geminiBin: bin,
  codexBin: bin,
  grokBin: bin,
  museBin: bin,
  dataDir: home,
} as AppConfig;

interface CliRun {
  stdout?: string | Buffer[];
  stderr?: string;
  code?: number;
}

/** The next spawn prints this and exits. */
function cli({ stdout = '', stderr = '', code = 0 }: CliRun): void {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const proc = new EventEmitter() as ChildProcess;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(proc, { stdout: out, stderr: err, pid: undefined });
    setImmediate(() => {
      for (const chunk of typeof stdout === 'string' ? [stdout] : stdout) out.write(chunk);
      err.write(stderr);
      setImmediate(() => proc.emit('close', code));
    });
    return proc;
  });
}

const jsonl = (...records: object[]) => records.map((r) => `${JSON.stringify(r)}\n`).join('');

let projectId: string;
beforeEach(() => {
  projectId = `project-${randomUUID()}`;
  vi.mocked(spawn).mockClear();
});

function run(
  engine: SupportedEngine,
  model: string,
  opts: { spend?: { projectId: string; agentId?: string }; timeoutMs?: number } = {
    spend: { projectId },
  },
): Promise<OneShotDetailed> {
  return runOneShotPrompt(
    {
      engine,
      model,
      prompt: 'the prompt',
      cwd: home,
      timeoutMs: opts.timeoutMs ?? 10_000,
      env: { HOME: home },
      detailed: true,
      spend: opts.spend,
    },
    cfg,
  );
}

const rows = () =>
  dbModule
    .getDb()
    .prepare(
      `SELECT epic_id, agent_id, engine, model, cost_usd, estimated_usd, input_tokens AS input,
              cached_input_tokens AS cached, cache_write_tokens AS written, output_tokens AS output
         FROM model_spend_turns WHERE project_id = ? ORDER BY rowid`,
    )
    .all(projectId) as Array<Record<string, unknown>>;
const spawnArgs = () => vi.mocked(spawn).mock.calls.at(-1)![1] as string[];

const CLAUDE_OK = jsonl({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Second block é.  \n\n',
  total_cost_usd: 0.00056,
  usage: {
    input_tokens: 200,
    cache_creation_input_tokens: 40,
    cache_read_input_tokens: 100,
    output_tokens: 60,
  },
});

describe('a one-shot prompt for a project', () => {
  it('records what Claude Code says it cost', async () => {
    // The reply arrives in two pieces, cut inside a character.
    const bytes = Buffer.from(CLAUDE_OK);
    const cut = bytes.indexOf(Buffer.from('é')) + 1;
    cli({ stdout: [bytes.subarray(0, cut), bytes.subarray(cut)] });
    const out = await run('claude-code', 'claude-haiku-4-5', {
      spend: { projectId, agentId: 'agent-1' },
    });
    expect(out).toEqual({ stdout: 'Second block é.', stderr: '', code: 0, timedOut: false });
    expect(spawnArgs().join(' ')).toContain('--output-format json');
    expect(rows()).toEqual([
      {
        epic_id: null,
        agent_id: 'agent-1',
        engine: 'claude-code',
        model: 'claude-haiku-4-5',
        cost_usd: 0.00056,
        estimated_usd: null,
        input: 200,
        cached: 100,
        written: 40,
        output: 60,
      },
    ]);
  });

  it('prices the tokens Codex reports', async () => {
    cli({
      stdout: jsonl(
        { type: 'thread.started', thread_id: 't1' },
        { type: 'item.completed', item: { type: 'agent_message', text: 'Hi' } },
        {
          type: 'turn.completed',
          usage: { input_tokens: 1_000_000, cached_input_tokens: 400_000, output_tokens: 1000 },
        },
      ),
    });
    expect((await run('codex-cli', 'gpt-6-sol')).stdout).toBe('Hi');
    expect(rows()).toMatchObject([{ cost_usd: null, input: 600_000, cached: 400_000 }]);
    expect(rows()[0]!.estimated_usd).toBeCloseTo(0.6 * 2 + 0.4 * 0.2 + 0.01, 6);
  });

  it('reads the tokens on the result of Cursor', async () => {
    cli({
      stdout: jsonl(
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Hi',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 3 },
        },
      ),
    });
    expect((await run('cursor-agent', 'composer')).stdout).toBe('Hi');
    expect(spawnArgs().join(' ')).toContain('--output-format stream-json');
    expect(rows()).toMatchObject([{ input: 10, cached: 20, written: 3, output: 5 }]);
  });

  it('records the cost Grok reports, and its tokens when it reports none', async () => {
    const usage = {
      input_tokens: 100,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 20,
      output_tokens: 30,
    };
    for (const cost of [{ total_cost_usd: 0.25 }, {}]) {
      cli({
        stdout: jsonl(
          { type: 'text', data: 'Hi' },
          { type: 'end', stopReason: 'x', usage, ...cost },
        ),
      });
      expect((await run('grok-cli', 'grok-4.6')).stdout).toBe('Hi');
    }
    expect(spawnArgs().join(' ')).toContain('--output-format streaming-json');
    expect(rows()).toMatchObject([
      { cost_usd: 0.25 },
      { cost_usd: null, input: 100, cached: 50, written: 20, output: 30 },
    ]);
    expect(rows()[1]!.estimated_usd).toBeGreaterThan(0);
  });

  it('records a run whose CLI reports nothing as unpriced', async () => {
    cli({ stdout: 'Hi\n' });
    expect((await run('muse-code', '')).stdout).toBe('Hi');
    expect(rows()).toMatchObject([{ model: null, cost_usd: null, input: null, output: null }]);
    expect(projectSpend(dbModule.getDb(), projectId).totals).toMatchObject({
      complete: false,
      unpriced: { turns: 1, turns_without_tokens: 1 },
    });
  });

  it('counts toward the spend cap', async () => {
    cli({ stdout: CLAUDE_OK });
    await run('claude-code', 'claude-haiku-4-5');
    expect(countedModelSpend(dbModule.getDb(), projectId, '2000-01-01 00:00:00')).toEqual({
      usd: 0.00056,
      estimatedUsd: 0,
      estimatedRuns: 0,
    });
  });

  it('records a run that ran out of time as unpriced', async () => {
    let end = () => {};
    vi.mocked(spawn).mockImplementationOnce(() => {
      const proc = new EventEmitter() as ChildProcess;
      Object.assign(proc, { stdout: new PassThrough(), stderr: new PassThrough() });
      end = () => proc.emit('close', null);
      return proc;
    });
    await expect(
      run('claude-code', 'm', { spend: { projectId }, timeoutMs: 5 }),
    ).rejects.toMatchObject({ message: 'Timed out after 0 minutes', stdout: '', stderr: '' });
    end();
    expect(rows()).toMatchObject([{ cost_usd: null, output: null }]);
  });

  it('records nothing for a run that failed before the model did anything', async () => {
    cli({
      stdout: jsonl({ type: 'error', message: 'Not signed in' }),
      stderr: 'Error: Not signed in\n',
      code: 1,
    });
    expect(await run('grok-cli', 'grok-4.6')).toEqual({
      stdout: '',
      stderr: 'Not signed in\nError: Not signed in',
      code: 1,
      timedOut: false,
    });
    cli({ stdout: jsonl({ type: 'turn.failed', error: { message: 'usage limit' } }), code: 1 });
    await run('codex-cli', '');
    cli({ stderr: 'quota', code: 1 });
    await run('muse-code', '');
    expect(rows()).toEqual([]);
  });

  it.each([
    [
      'cursor-agent',
      'the last text, sent without a time',
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Half' }] } },
    ],
    [
      'cursor-agent',
      'a file edit whose content comes later',
      {
        type: 'tool_call',
        subtype: 'started',
        call_id: 'c1',
        tool_call: { editToolCall: { args: { path: 'a.ts' } } },
        timestamp_ms: 1,
      },
    ],
    [
      'codex-cli',
      'a plan',
      { type: 'item.started', item: { id: 'i1', type: 'todo_list', items: [] } },
    ],
    ['grok-cli', 'a closed response', { type: 'usage', messageId: 'm', usage: {} }],
  ] as const)('records %s as unpriced when it fails after %s', async (engine, _what, record) => {
    cli({ stdout: jsonl(record), stderr: 'Error: connection lost\n', code: 1 });
    expect(await run(engine, '')).toMatchObject({ stdout: '', code: 1 });
    expect(rows()).toMatchObject([{ engine, cost_usd: null, input: null, output: null }]);
  });

  it('records nothing when Cursor fails before the model answers', async () => {
    cli({
      stdout: jsonl(
        { type: 'system', subtype: 'init', session_id: 's1' },
        { type: 'user', message: { content: [{ type: 'text', text: 'the prompt' }] } },
      ),
      code: 1,
    });
    await run('cursor-agent', '');
    expect(rows()).toEqual([]);
  });

  it('records one row per engine that failover tried', async () => {
    cli({
      stdout: jsonl({
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: "You've hit your usage limit",
        total_cost_usd: 0.01,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      code: 1,
    });
    cli({ stdout: jsonl({ type: 'item.completed', item: { type: 'agent_message', text: 'Hi' } }) });
    const available = { available: true };
    const outcome = await runOneShotPromptWithFailover(
      {
        engine: 'claude-code',
        model: 'm',
        prompt: 'the prompt',
        cwd: home,
        timeoutMs: 10_000,
        buildEnv: () => ({ HOME: home }),
        scope: 'test',
        spend: { projectId },
      },
      { ...cfg, engineDefaultModels: {}, engineValidModels: {} } as unknown as AppConfig,
      { probeAvailability: async () => ({ 'codex-cli': available }) as never },
    );
    expect(outcome.engine).toBe('codex-cli');
    expect(rows()).toMatchObject([
      { engine: 'claude-code', cost_usd: 0.01 },
      { engine: 'codex-cli' },
    ]);
  });

  it('is recorded in the organization it started in', async () => {
    const own = dbModule.getDb();
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'one-shot-org-'));
    cli({ stdout: CLAUDE_OK });
    const ended = run('claude-code', 'm');
    dbModule.initDb(elsewhere);
    try {
      await ended;
      expect(projectSpend(dbModule.getDb(), projectId).totals.priced.turns).toBe(0);
    } finally {
      dbModule.initDb(path.dirname(own.name));
    }
    expect(projectSpend(own, projectId).totals.priced.turns).toBe(1);
  });

  it('answers as usual when the ledger cannot be written', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const locked = () => {
      throw new Error('database is locked');
    };
    const db = vi
      .spyOn(dbModule, 'getDb')
      .mockReturnValue({ prepare: locked, transaction: locked } as never);
    try {
      cli({ stdout: CLAUDE_OK });
      expect((await run('claude-code', 'm')).stdout).toBe('Second block é.');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('[spend]'), 'database is locked');
    } finally {
      db.mockRestore();
      log.mockRestore();
    }
  });
});

describe('a one-shot prompt for no project', () => {
  it.each(['claude-code', 'cursor-agent', 'grok-cli', 'gemini-cli', 'muse-code'] as const)(
    'runs %s in plain mode and records nothing',
    async (engine) => {
      const all = () =>
        dbModule.getDb().prepare('SELECT COUNT(*) AS n FROM model_spend_turns').get();
      const before = all();
      cli({ stdout: '{"type":"result","result":"kept as it is"}\n' });
      const out = await run(engine, '', {});
      expect(out.stdout).toBe('{"type":"result","result":"kept as it is"}');
      expect(spawnArgs()).not.toContain('--output-format');
      expect(all()).toEqual(before);
    },
  );
});
