/**
 * What a Slack reply writes to the spend ledger, and that the posted text does
 * not show it. Bolt and the CLIs are in-memory stand-ins.
 */
import { randomUUID } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbModule from './db.js';
import { startSlack } from './slack.js';
import type { EnrichedAgent, Stmts } from './types.js';

const slack = vi.hoisted(() => ({
  onMessage: null as ((args: unknown) => Promise<void>) | null,
  projects: [] as Array<{ id: string }>,
}));

vi.mock('@slack/bolt', () => ({
  App: class {
    client = { auth: { test: async () => ({ user_id: 'BOT' }) } };
    message(handler: (args: unknown) => Promise<void>) {
      slack.onMessage = handler;
    }
    error() {}
    async start() {}
  },
}));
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
vi.mock('./project-model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-model.js')>()),
  getProjects: () => slack.projects,
}));

function cli(stdout: string, { stderr = '', code = 0 } = {}): void {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const proc = new EventEmitter() as ChildProcess;
    const out = new PassThrough();
    const err = new PassThrough();
    Object.assign(proc, { stdout: out, stderr: err });
    setImmediate(() => {
      out.write(stdout);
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
  slack.projects = [{ id: projectId }];
  vi.mocked(spawn).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

/** Sends the agent one Slack message and returns what it posts. */
async function reply(engine: string, agentProject: string | undefined = projectId) {
  const agent = {
    id: 'agent-1',
    engine,
    projectId: agentProject,
    systemPrompt: 'be kind',
    cwd: '/tmp',
  } as unknown as EnrichedAgent;
  const row = {
    name: 'bot',
    bot_token: 'xoxb',
    app_token: 'xapp',
    agent_id: 'agent-1',
    enabled: 1,
  };
  await startSlack([agent], {
    listSlackBots: { all: () => [row] },
    addSlackMessage: { run: vi.fn() },
  } as unknown as Stmts);
  return new Promise<string>((resolve) => {
    void slack.onMessage!({
      client: { reactions: { add: async () => {}, remove: async () => {} } },
      message: { user: 'U1', text: 'hello', ts: '1.0', channel: 'C1' },
      say: async ({ text }: { text: string }) => resolve(text),
    });
  });
}

const rows = () =>
  dbModule
    .getDb()
    .prepare(
      `SELECT epic_id, agent_id, engine, model, cost_usd, input_tokens AS input,
              output_tokens AS output
         FROM model_spend_turns WHERE project_id = ? ORDER BY rowid`,
    )
    .all(projectId) as Array<Record<string, unknown>>;
const spawnArgs = () => vi.mocked(spawn).mock.calls.at(-1)![1] as string[];

const CLAUDE_OK = jsonl({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Hi *there*  \n',
  total_cost_usd: 0.03,
  usage: { input_tokens: 5, output_tokens: 6 },
});

describe('a Slack reply by an agent of a project', () => {
  it('adds one row with what Claude Code reports, and posts the plain text', async () => {
    cli(CLAUDE_OK);
    expect(await reply('claude-code')).toBe('Hi *there*');
    expect(spawnArgs().join(' ')).toContain('--output-format json');
    expect(rows()).toEqual([
      {
        epic_id: null,
        agent_id: 'agent-1',
        engine: 'claude-code',
        model: null,
        cost_usd: 0.03,
        input: 5,
        output: 6,
      },
    ]);
  });

  it('reads the tokens of Cursor', async () => {
    cli(
      jsonl(
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Hi',
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      ),
    );
    expect(await reply('cursor-agent')).toBe('Hi');
    expect(rows()).toMatchObject([{ engine: 'cursor-agent', input: 10, output: 5 }]);
  });

  it.each(['codex-cli', 'gemini-cli'])('leaves %s in plain mode, unpriced', async (engine) => {
    const answer = '{"type":"turn.completed","usage":{"input_tokens":9,"output_tokens":9}}';
    cli(`${answer}\n`);
    expect(await reply(engine)).toBe(answer);
    expect(spawnArgs()).not.toContain('--json');
    expect(rows()).toMatchObject([{ engine, cost_usd: null, input: null, output: null }]);
  });

  it('records the CLI that ran when the engine has no Slack arguments', async () => {
    cli(CLAUDE_OK);
    expect(await reply('grok-cli')).toBe('Hi *there*');
    expect(rows()).toMatchObject([{ engine: 'claude-code', cost_usd: 0.03 }]);
  });

  it('posts the error and records nothing when the CLI did not run the model', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    cli('', { stderr: 'not signed in', code: 1 });
    expect(await reply('codex-cli')).toBe('⚠️ Error: not signed in');
    expect(rows()).toEqual([]);
  });
});

it('records nothing for an agent with no project', async () => {
  const all = () => dbModule.getDb().prepare('SELECT COUNT(*) AS n FROM model_spend_turns').get();
  const before = all();
  cli('Hi\n');
  expect(await reply('claude-code', 'no-such-project')).toBe('Hi');
  expect(spawnArgs()).not.toContain('--output-format');
  expect(all()).toEqual(before);
});
