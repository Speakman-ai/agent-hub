/** What a turn summary writes to the spend ledger. The CLIs are in-memory processes. */
import { randomUUID } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbModule from './db.js';
import { countedModelSpend } from './project-spend-limit.js';
import { summarizeTranscript } from './routes/sessions.js';
import type { AppConfig, Project } from './types.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('spawn must not be called');
  }),
}));
vi.mock('./process-groups.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./process-groups.js')>()),
  trackChild: vi.fn(),
  killProcessGroup: vi.fn(),
}));
vi.mock('./per-user-cli-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./per-user-cli-spawn.js')>()),
  resolveSessionCliSpawnEnv: () => ({}),
}));

const cfg = {
  claudeBin: 'claude-bin',
  cursorBin: 'cursor-bin',
  geminiBin: 'gemini-bin',
  codexBin: 'codex-bin',
  grokBin: 'grok-bin',
  museBin: 'muse-bin',
  engineDefaultModels: {},
  engineValidModels: {},
  defaultTimeoutMs: 10_000,
} as unknown as AppConfig;

function cli(stdout: string | Buffer[], { stderr = '', code = 0 } = {}): void {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const proc = new EventEmitter() as ChildProcess;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(proc, { stdout: out, stderr: err });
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

const summarize = (engine: string, model?: string, config = cfg) =>
  summarizeTranscript('[User]:\nhello', { engine, model, cwd: '/tmp' }, config, {
    ownerId: null,
    agentId: 'agent-1',
    project: { id: projectId, name: 'P', agents: [] } as unknown as Project,
  });

const rows = () =>
  dbModule
    .getDb()
    .prepare(
      `SELECT epic_id, agent_id, engine, model, cost_usd, estimated_usd, input_tokens AS input,
              cached_input_tokens AS cached, cache_write_tokens AS written, output_tokens AS output
         FROM model_spend_turns WHERE project_id = ? ORDER BY rowid`,
    )
    .all(projectId) as Array<Record<string, unknown>>;
const allRows = () => dbModule.getDb().prepare('SELECT COUNT(*) AS n FROM model_spend_turns').get();
const spawnArgs = () => vi.mocked(spawn).mock.calls.at(-1)![1] as string[];

const CLAUDE_OK = jsonl({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '## Summary é\n\n- one  \n',
  total_cost_usd: 0.02,
  usage: {
    input_tokens: 200,
    cache_creation_input_tokens: 40,
    cache_read_input_tokens: 100,
    output_tokens: 60,
  },
});

describe('a turn summary for a project', () => {
  it('adds exactly one row with the cost Claude Code reports, and returns the plain text', async () => {
    const bytes = Buffer.from(CLAUDE_OK);
    const cut = bytes.indexOf(Buffer.from('é')) + 1;
    cli([bytes.subarray(0, cut), bytes.subarray(cut)]);
    expect(await summarize('claude-code', 'claude-opus-5')).toBe('## Summary é\n\n- one');
    expect(spawnArgs().join(' ')).toContain('--print --output-format json --model claude-opus-5');
    expect(rows()).toEqual([
      {
        epic_id: null,
        agent_id: 'agent-1',
        engine: 'claude-code',
        model: 'claude-opus-5',
        cost_usd: 0.02,
        estimated_usd: null,
        input: 200,
        cached: 100,
        written: 40,
        output: 60,
      },
    ]);
    expect(countedModelSpend(dbModule.getDb(), projectId, '2000-01-01 00:00:00').usd).toBe(0.02);
  });

  it('reads the tokens of Cursor', async () => {
    cli(
      jsonl(
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Short' }] } },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Short',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 3 },
        },
      ),
    );
    expect(await summarize('cursor-agent', 'auto')).toBe('Short');
    expect(spawnArgs().join(' ')).toContain('--output-format stream-json');
    expect(rows()).toMatchObject([
      { engine: 'cursor-agent', input: 10, cached: 20, written: 3, output: 5 },
    ]);
  });

  it('reads the cost of Grok', async () => {
    cli(
      jsonl(
        { type: 'text', data: 'Sho' },
        { type: 'text', data: 'rt' },
        {
          type: 'end',
          stopReason: 'x',
          usage: { input_tokens: 1, output_tokens: 2 },
          total_cost_usd: 0.25,
        },
      ),
    );
    expect(await summarize('grok-cli', 'grok-4.6')).toBe('Short');
    expect(spawnArgs().join(' ')).toContain('--output-format streaming-json');
    expect(rows()).toMatchObject([{ engine: 'grok-cli', model: 'grok-4.6', cost_usd: 0.25 }]);
  });

  it('prices the tokens of Codex and returns its stdout as before', async () => {
    const stdout = jsonl(
      { type: 'item.completed', item: { type: 'agent_message', text: 'Short' } },
      {
        type: 'turn.completed',
        usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 },
      },
    );
    cli(stdout);
    expect(await summarize('codex-cli', 'gpt-6-sol')).toBe(stdout.trim());
    expect(rows()).toMatchObject([{ engine: 'codex-cli', model: 'gpt-6-sol', input: 1_000_000 }]);
    expect(rows()[0]!.estimated_usd).toBeCloseTo(2, 6);
  });

  it('records no model when none was passed to the CLI', async () => {
    cli(jsonl({ type: 'item.completed', item: { type: 'agent_message', text: 'Short' } }));
    await summarize('codex-cli');
    expect(rows()).toMatchObject([{ engine: 'codex-cli', model: null }]);
  });

  it('records Gemini as unpriced', async () => {
    cli('Short\n');
    expect(await summarize('gemini-cli', 'auto')).toBe('Short');
    expect(spawnArgs()).not.toContain('--output-format');
    expect(rows()).toMatchObject([{ engine: 'gemini-cli', cost_usd: null, output: null }]);
  });

  it('records the CLI that ran when the engine has no summary arguments', async () => {
    cli(CLAUDE_OK);
    expect(await summarize('muse-code', 'm')).toBe('## Summary é\n\n- one');
    expect(rows()).toMatchObject([{ engine: 'claude-code', cost_usd: 0.02 }]);
  });

  it('records nothing when the CLI failed before the model did anything', async () => {
    cli('', { stderr: 'boom\n', code: 1 });
    await expect(summarize('claude-code')).rejects.toThrow('boom\n');
    cli(jsonl({ type: 'turn.failed', error: { message: 'usage limit' } }), { code: 1 });
    await summarize('codex-cli');
    expect(rows()).toEqual([]);
  });

  it('records a summary that ran out of time as unpriced', async () => {
    const proc = new EventEmitter() as ChildProcess;
    Object.assign(proc, { stdout: new PassThrough(), stderr: new PassThrough() });
    vi.mocked(spawn).mockImplementationOnce(() => proc);
    await expect(
      summarize('claude-code', 'm', { ...cfg, defaultTimeoutMs: 5 } as AppConfig),
    ).rejects.toThrow('Summary timed out after 0 minutes');
    proc.emit('close', null);
    expect(rows()).toMatchObject([{ cost_usd: null, output: null }]);
  });

  it('returns the summary when the ledger cannot be written', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    cli(CLAUDE_OK);
    const pending = summarize('claude-code', 'm');
    const db = vi.spyOn(dbModule.getDb(), 'prepare').mockImplementation(() => {
      throw new Error('database is locked');
    });
    try {
      expect(await pending).toBe('## Summary é\n\n- one');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('[spend]'), 'database is locked');
    } finally {
      db.mockRestore();
      log.mockRestore();
    }
    expect(rows()).toEqual([]);
  });
});

describe('a summary with no project', () => {
  it.each(['claude-code', 'cursor-agent', 'grok-cli', 'codex-cli', 'gemini-cli'])(
    'runs %s in plain mode and records nothing',
    async (engine) => {
      const before = allRows();
      cli('{"type":"result","result":"kept as it is"}\n');
      expect(
        await summarizeTranscript('hello', { engine, model: 'm', cwd: '/tmp' }, cfg, undefined),
      ).toBe('{"type":"result","result":"kept as it is"}');
      expect(spawnArgs()).not.toContain('--output-format');
      expect(allRows()).toEqual(before);
    },
  );
});
