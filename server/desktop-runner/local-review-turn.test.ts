/**
 * The machine's reviewer spawn and review diff. No real CLI or git runs:
 * spawn and git are injected fakes.
 */
import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import {
  collectLocalReviewDiff,
  createLocalReviewTurnRunner,
  reviewSpawnEnv,
} from './local-review-turn.js';
import { ReviewTurnError } from './local-host.js';
import { createReviewSpendCollector } from './review-spend.js';
import { createStreamParser } from '../stream-parser.js';
import type { ReviewSpend } from '../../shared/utils/desktopRunnerProtocol.js';
import { CODEX_LAUNCHER_DUMP } from '../../shared/utils/__fixtures__/codexLauncherDump.js';
import { BLOCK_GIT_WRITES_ENV } from '../finalize/spawn-ship-guards.js';
import type { AppConfig } from '../types.js';
import {
  LANDLOCK_EXEC_PATH,
  ReviewerWorktreeUnreadableError,
} from '../finalize/reviewer-read-access.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

describe('collectLocalReviewDiff', () => {
  it('fetches the base from origin before diffing against it', async () => {
    const calls: string[][] = [];
    const runGit = vi.fn(async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'rev-parse') return { stdout: args[1] === 'HEAD' ? HEAD : BASE, stderr: '' };
      if (args.includes('--name-only')) return { stdout: 'server/foo.ts\n', stderr: '' };
      if (args[0] === 'diff')
        return { stdout: 'diff --git a/server/foo.ts b/server/foo.ts\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const diff = await collectLocalReviewDiff(
      { folder: '/wt', baseBranch: 'main' },
      runGit as never,
    );
    expect(calls[0]).toEqual([
      'fetch',
      '--quiet',
      'origin',
      '+refs/heads/main:refs/remotes/origin/main',
    ]);
    expect(calls[1]).toEqual(['rev-parse', 'origin/main']);
    expect(diff).toMatchObject({
      baseSha: BASE,
      headSha: HEAD,
      changedFiles: ['server/foo.ts'],
      omittedFileCount: 0,
      diffDegraded: false,
    });
    // Committed work only: base..head, like the Hub's own review diff.
    expect(calls).toContainEqual(['diff', `${BASE}..${HEAD}`]);
  });

  it('refuses to diff against a stale base when the fetch fails', async () => {
    const runGit = vi.fn(async () => {
      throw Object.assign(new Error('fatal: unable to access'), {
        stderr: 'Could not resolve host',
      });
    });
    await expect(
      collectLocalReviewDiff({ folder: '/wt', baseBranch: 'main' }, runGit as never),
    ).rejects.toMatchObject({ code: 'fetch_failed' });
    expect(runGit).toHaveBeenCalledTimes(1);
  });
});

describe('reviewSpawnEnv', () => {
  it('blocks git writes and puts the git shim first on PATH', () => {
    const env = reviewSpawnEnv({ PATH: '/usr/bin', [BLOCK_GIT_WRITES_ENV]: '0' }, 's1');
    expect(env[BLOCK_GIT_WRITES_ENV]).toBe('1');
    expect(env.AGENT_HUB_SESSION_ID).toBe('s1');
    expect(env.PATH!.split(':')[0]).toMatch(/spawn-guards$/);
    expect(env.AGENT_HUB_NO_GUARDRAILS).toBeUndefined();
  });
});

const config = {
  engineValidModels: { 'claude-code': ['opus'] },
  engineDefaultModels: { 'claude-code': 'opus' },
  dataDir: '/tmp/ah',
} as unknown as AppConfig;

function fakeProc(): EventEmitter & Record<string, unknown> {
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = null;
  // No pid: a cancel must never signal a real process group from a test.
  proc.pid = undefined;
  proc.kill = () => true;
  return proc;
}

function runner(spawn: unknown, readAccess?: Record<string, unknown>) {
  return createLocalReviewTurnRunner({
    getConfig: () => config,
    bins: () => ({
      claude: '/fake/claude',
      cursor: '/fake/cursor',
      gemini: '/fake/gemini',
      codex: '/fake/codex',
      grok: '/fake/grok',
    }),
    spawnEnv: () => ({ PATH: '/usr/bin', HOME: '/Users/ryan' }),
    spawn: spawn as never,
    timeoutMs: 5_000,
    readAccess: (readAccess as never) ?? {
      check: async () => ({ mode: 'sandbox' as const, file: 'package.json' }),
    },
  });
}

function okSpawn(seen: Array<{ bin: string; args: string[]; cwd: string }>) {
  return (bin: string, args: string[], opts: { cwd: string }) => {
    seen.push({ bin, args, cwd: opts.cwd });
    const proc = fakeProc();
    setImmediate(() => {
      (proc.stdout as EventEmitter).emit(
        'data',
        Buffer.from(
          JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'ok' }] },
          }) + '\n',
        ),
      );
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  };
}

const baseArgs = {
  sessionId: 's1',
  engine: 'claude-code',
  model: 'opus',
  systemPrompt: 'SYS',
  userPrompt: 'PROMPT',
  reviewCorpus: 'CORPUS',
  tailReminder: 'TAIL',
  cwd: '/wt',
};

describe('createLocalReviewTurnRunner', () => {
  it('spawns the engine read-only, with no resume, in the worktree', async () => {
    const seen: Array<{
      bin: string;
      args: string[];
      opts: { cwd: string; env: NodeJS.ProcessEnv };
    }> = [];
    const spawn = (bin: string, args: string[], opts: never) => {
      seen.push({ bin, args, opts });
      const proc = fakeProc();
      setImmediate(() => {
        (proc.stdout as EventEmitter).emit(
          'data',
          Buffer.from(
            JSON.stringify({
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'ok' }] },
            }) + '\n',
          ),
        );
        proc.emit('close', 0);
      });
      return proc as unknown as ChildProcess;
    };
    const texts: string[] = [];
    const reply = await runner(spawn)({
      ...baseArgs,
      signal: new AbortController().signal,
      onText: (t) => texts.push(t),
    });
    expect(reply).toBe('ok');
    expect(texts).toEqual(['ok']);
    const [call] = seen;
    expect(call!.bin).toBe('/fake/claude');
    expect(call!.opts.cwd).toBe('/wt');
    expect(call!.args).toContain('--permission-mode');
    expect(call!.args[call!.args.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(call!.args).not.toContain('--resume');
    expect(call!.opts.env[BLOCK_GIT_WRITES_ENV]).toBe('1');
  });

  it('names the engine when its CLI is not installed', async () => {
    const spawn = () => {
      const proc = fakeProc();
      setImmediate(() =>
        proc.emit(
          'error',
          Object.assign(new Error('spawn /fake/claude ENOENT'), { code: 'ENOENT' }),
        ),
      );
      return proc as unknown as ChildProcess;
    };
    const err = await runner(spawn)({
      ...baseArgs,
      signal: new AbortController().signal,
      onText: () => {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewTurnError);
    expect((err as ReviewTurnError).code).toBe('engine_unavailable');
    expect((err as Error).message).toBe(
      'Claude Code is not installed on this computer. Install the Claude Code CLI on this computer, or review with another engine.',
    );
    expect((err as ReviewTurnError).engineStart?.kind).toBe('not_installed');
  });

  it('reads a launcher whose native binary is missing as a broken install, keeping the dump for the log only', async () => {
    const spawn = () => {
      const proc = fakeProc();
      setImmediate(() => {
        (proc.stderr as EventEmitter).emit('data', Buffer.from(CODEX_LAUNCHER_DUMP));
        proc.emit('close', 1);
      });
      return proc as unknown as ChildProcess;
    };
    const err = (await runner(spawn)({
      ...baseArgs,
      engine: 'codex-cli',
      signal: new AbortController().signal,
      onText: () => {},
    }).catch((e: unknown) => e)) as ReviewTurnError;
    expect(err.code).toBe('engine_unavailable');
    expect(err.engineStart?.kind).toBe('broken_install');
    expect(err.message).toBe(
      'Codex could not start on this computer. Its install looks incomplete. Reinstall the Codex CLI on this computer, or review with another engine.',
    );
    expect(err.message).not.toMatch(/spawnargs|\/opt\/|gpt-6-astra|PATH/);
    expect(err.engineStart?.detail).toContain('spawnargs');
  });

  it('reads a signed-out CLI as not signed in', async () => {
    const spawn = () => {
      const proc = fakeProc();
      setImmediate(() => {
        (proc.stderr as EventEmitter).emit(
          'data',
          Buffer.from('Error: Not logged in. Run codex login.'),
        );
        proc.emit('close', 1);
      });
      return proc as unknown as ChildProcess;
    };
    const err = (await runner(spawn)({
      ...baseArgs,
      engine: 'codex-cli',
      signal: new AbortController().signal,
      onText: () => {},
    }).catch((e: unknown) => e)) as ReviewTurnError;
    expect(err.engineStart?.kind).toBe('not_signed_in');
    expect(err.message).toMatch(/^Codex is not signed in on this computer\./);
  });

  it('kills the CLI when the review is cancelled', async () => {
    const proc = fakeProc();
    const controller = new AbortController();
    // The CLI exits once it is signalled.
    controller.signal.addEventListener('abort', () => setImmediate(() => proc.emit('close', null)));
    const pending = runner(() => proc as unknown as ChildProcess)({
      ...baseArgs,
      signal: controller.signal,
      onText: () => {},
    });
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
  });
});

describe('createLocalReviewTurnRunner: worktree read check', () => {
  it('fails the review with the reason, and never spawns, when the worktree is unreadable', async () => {
    const seen: Array<{ bin: string; args: string[]; cwd: string }> = [];
    const err = await runner(okSpawn(seen), {
      check: async () => {
        throw new ReviewerWorktreeUnreadableError('package.json: EACCES');
      },
    })({ ...baseArgs, signal: new AbortController().signal, onText: () => {} }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({
      code: 'worktree_unreadable',
      message: 'The reviewer could not read the worktree: package.json: EACCES',
    });
    expect(seen).toHaveLength(0);
  });

  it('runs a guarded Codex turn under the Landlock launcher in the worktree', async () => {
    const seen: Array<{ bin: string; args: string[]; cwd: string }> = [];
    const reply = await runner(okSpawn(seen), {
      check: async () => ({ mode: 'guarded' as const, file: 'package.json' }),
    })({
      ...baseArgs,
      engine: 'codex-cli',
      model: 'gpt-5.4',
      signal: new AbortController().signal,
      onText: () => {},
    });
    expect(reply).toBe('');
    expect(seen[0]!.bin).toBe('python3');
    expect(seen[0]!.args[1]).toBe(LANDLOCK_EXEC_PATH);
    expect(seen[0]!.cwd).toBe('/wt');
    expect(seen[0]!.args).toContain('--dangerously-bypass-approvals-and-sandbox');
  });
});

describe('createLocalReviewTurnRunner: reads refused at run time', () => {
  it('fails the review when the sandbox refused every read the reviewer tried', async () => {
    const BWRAP = 'bwrap: No permissions to create a new namespace';
    const spawn = () => {
      const proc = fakeProc();
      setImmediate(() => {
        const emit = (ev: unknown) =>
          (proc.stdout as EventEmitter).emit('data', Buffer.from(JSON.stringify(ev) + '\n'));
        emit({
          type: 'item.started',
          item: { id: 'c1', type: 'command_execution', command: 'cat a' },
        });
        emit({
          type: 'item.completed',
          item: { id: 'c1', type: 'command_execution', aggregated_output: BWRAP, exit_code: 1 },
        });
        emit({
          type: 'item.completed',
          item: { id: 'm', type: 'agent_message', text: 'approved' },
        });
        emit({ type: 'turn.completed' });
        proc.emit('close', 0);
      });
      return proc as unknown as ChildProcess;
    };
    const err = await runner(spawn)({
      ...baseArgs,
      engine: 'codex-cli',
      model: 'gpt-5.4',
      signal: new AbortController().signal,
      onText: () => {},
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'worktree_unreadable' });
    expect((err as Error).message).toContain('its sandbox refused every file read it tried');
  });
});

describe('createLocalReviewTurnRunner: read counts for the Hub', () => {
  const BWRAP = 'bwrap: No permissions to create a new namespace';
  function streamSpawn(events: unknown[]) {
    return () => {
      const proc = fakeProc();
      setImmediate(() => {
        for (const ev of events) {
          (proc.stdout as EventEmitter).emit('data', Buffer.from(JSON.stringify(ev) + '\n'));
        }
        proc.emit('close', 0);
      });
      return proc as unknown as ChildProcess;
    };
  }
  const codexEvents = (output: string, exitCode: number) => [
    { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'cat a' } },
    {
      type: 'item.completed',
      item: { id: 'c1', type: 'command_execution', aggregated_output: output, exit_code: exitCode },
    },
    { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'approved' } },
    { type: 'turn.completed' },
  ];
  const claudeEvents = (results: Array<{ content: string; isError: boolean }>) => [
    {
      type: 'assistant',
      message: {
        content: results.map((_, i) => ({
          type: 'tool_use',
          id: `t${i}`,
          name: 'Read',
          input: { file_path: `/wt/f${i}.ts` },
        })),
      },
    },
    {
      type: 'user',
      message: {
        content: results.map((r, i) => ({
          type: 'tool_result',
          tool_use_id: `t${i}`,
          content: r.content,
          is_error: r.isError,
        })),
      },
    },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'approved' }] } },
  ];

  it('returns the Codex counts instead of failing when the Hub asked for them', async () => {
    const readStats = { readAttempts: 0, readSuccesses: 0, sandboxDenials: 0 };
    const reply = await runner(streamSpawn(codexEvents(BWRAP, 1)))({
      ...baseArgs,
      engine: 'codex-cli',
      model: 'gpt-5.4',
      signal: new AbortController().signal,
      onText: () => {},
      readStats,
    });
    expect(reply).toContain('approved');
    expect(readStats).toEqual({ readAttempts: 1, readSuccesses: 0, sandboxDenials: 1 });
  });

  it('counts a Codex read that worked', async () => {
    const readStats = { readAttempts: 0, readSuccesses: 0, sandboxDenials: 0 };
    await runner(streamSpawn(codexEvents('{"name":"x"}', 0)))({
      ...baseArgs,
      engine: 'codex-cli',
      model: 'gpt-5.4',
      signal: new AbortController().signal,
      onText: () => {},
      readStats,
    });
    expect(readStats).toEqual({ readAttempts: 1, readSuccesses: 1, sandboxDenials: 0 });
  });

  it('counts Claude reads from its tool results', async () => {
    const denied = { readAttempts: 0, readSuccesses: 0, sandboxDenials: 0 };
    await runner(streamSpawn(claudeEvents([{ content: `${BWRAP}\n`, isError: true }])))({
      ...baseArgs,
      signal: new AbortController().signal,
      onText: () => {},
      readStats: denied,
    });
    expect(denied).toEqual({ readAttempts: 1, readSuccesses: 0, sandboxDenials: 1 });

    const mixed = { readAttempts: 0, readSuccesses: 0, sandboxDenials: 0 };
    await runner(
      streamSpawn(
        claudeEvents([
          { content: BWRAP, isError: true },
          { content: 'export const a = 1;', isError: false },
        ]),
      ),
    )({ ...baseArgs, signal: new AbortController().signal, onText: () => {}, readStats: mixed });
    expect(mixed).toEqual({ readAttempts: 2, readSuccesses: 1, sandboxDenials: 1 });
  });
});

describe('createLocalReviewTurnRunner: spend for the Hub', () => {
  /** Runs a review on recorded CLI lines and returns the figures it collected. */
  async function spendOf(engine: string, model: string, lines: unknown[], code = 0) {
    const spawn = () => {
      const proc = fakeProc();
      setImmediate(() => {
        for (const line of lines) {
          (proc.stdout as EventEmitter).emit('data', Buffer.from(JSON.stringify(line) + '\n'));
        }
        proc.emit('close', code);
      });
      return proc as unknown as ChildProcess;
    };
    const spend: ReviewSpend = { threadId: null, results: [] };
    const run = runner(spawn)({
      ...baseArgs,
      engine,
      model,
      signal: new AbortController().signal,
      onText: () => {},
      spend,
    });
    await (code === 0 ? run : expect(run).rejects.toThrow());
    return spend;
  }

  const claudeResult = {
    type: 'result',
    subtype: 'success',
    result: 'approved',
    total_cost_usd: 0.42,
    usage: {
      input_tokens: 100,
      cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 300,
      output_tokens: 50,
    },
  };
  const claudeFigures = {
    costUsd: 0.42,
    inputTokens: 100,
    cachedInputTokens: 2000,
    cacheWriteTokens: 300,
    outputTokens: 50,
  };

  it('collects the cost and tokens of a Claude review, and no text', async () => {
    const spend = await spendOf('claude-code', 'opus', [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'approved' }] } },
      claudeResult,
    ]);
    expect(spend.results).toEqual([claudeFigures]);
  });

  it('collects them from a review that fails', async () => {
    const spend = await spendOf('claude-code', 'opus', [{ ...claudeResult, is_error: true }], 1);
    expect(spend.results).toEqual([claudeFigures]);
  });

  it('collects the thread and its running totals from Codex', async () => {
    const spend = await spendOf('codex-cli', 'gpt-5.4', [
      { type: 'thread.started', thread_id: 'th-1' },
      { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'approved' } },
      {
        type: 'turn.completed',
        usage: { input_tokens: 900, cached_input_tokens: 600, output_tokens: 40 },
      },
    ]);
    expect(spend.threadId).toBe('th-1');
    expect(spend.results).toMatchObject([
      { costUsd: null, inputTokens: 900, cachedInputTokens: 600, outputTokens: 40 },
    ]);
  });

  it('leaves out a result without figures', async () => {
    const spend = await spendOf('claude-code', 'opus', [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'approved' }] } },
      { type: 'result', subtype: 'success', result: 'approved' },
    ]);
    expect(spend.results).toEqual([]);
  });
});

describe('createReviewSpendCollector', () => {
  it('keeps the counts Cursor reports for the ledger only', () => {
    const spend: ReviewSpend = { threadId: null, results: [] };
    const collector = createReviewSpendCollector(spend);
    const line = {
      type: 'result',
      subtype: 'success',
      result: 'approved',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 70, cacheWriteTokens: 0 },
    };
    const parser = createStreamParser('cursor-agent');
    for (const ev of parser.feed(Buffer.from(JSON.stringify(line) + '\n'))) collector.onEvent(ev);
    expect(spend.results).toMatchObject([
      {
        costUsd: null,
        spendTokens: {
          inputTokens: 10,
          outputTokens: 5,
          cachedInputTokens: 70,
          cacheWriteTokens: 0,
        },
      },
    ]);
  });
});
