import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import path from 'path';

vi.mock('../per-user-cli-spawn.js', () => ({
  resolveSessionCliSpawnEnv: vi.fn(() => ({ PATH: '/usr/bin' })),
}));

import { runReviewerTurn, type ReviewerReadAccessDeps } from './in-session-reviewer.js';
import { LANDLOCK_EXEC_PATH, ReviewerWorktreeUnreadableError } from './reviewer-read-access.js';
import type { AppConfig, EnrichedAgent, KanbanCardRow, Project } from '../types.js';

const BWRAP_ERROR =
  'bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.';

const APPROVED = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;

const card = { id: 'card-1', session_id: 'sess-1', description: '' } as unknown as KanbanCardRow;
const project = {
  id: 'proj-1',
  name: 'agent-hub',
  agents: [{ id: 'rev-1', name: 'Reviewer', engine: 'codex-cli', role: 'reviewer' }],
} as unknown as Project;
const inputs = {
  baseSha: 'aaa1111',
  headSha: 'bbb2222',
  changedFiles: ['server/foo.ts'],
  unifiedDiff: 'diff --git a/server/foo.ts b/server/foo.ts\n+const x = 1;\n',
};
const config = {
  engineValidModels: { 'codex-cli': ['gpt-5.4'] },
  engineDefaultModels: { 'codex-cli': 'gpt-5.4' },
  codexDangerBypass: true,
  codexProfile: null,
} as unknown as AppConfig;

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = null;
  pid = undefined;
  kill(): boolean {
    return true;
  }
}

interface Spawned {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** A Codex reviewer that optionally runs shell commands before answering. */
function codexSpawn(opts: { toolOutputs?: Array<{ output: string; exit: number }> } = {}) {
  const calls: Spawned[] = [];
  const fn = ((bin: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => {
    calls.push({ bin, args, cwd: o.cwd, env: o.env });
    const proc = new FakeProc();
    setImmediate(() => {
      const emit = (ev: unknown) =>
        proc.stdout.emit('data', Buffer.from(JSON.stringify(ev) + '\n'));
      (opts.toolOutputs ?? []).forEach((t, i) => {
        emit({
          type: 'item.started',
          item: { id: `cmd-${i}`, type: 'command_execution', command: 'cat server/foo.ts' },
        });
        emit({
          type: 'item.completed',
          item: {
            id: `cmd-${i}`,
            type: 'command_execution',
            command: 'cat server/foo.ts',
            aggregated_output: t.output,
            exit_code: t.exit,
          },
        });
      });
      emit({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: APPROVED } });
      emit({ type: 'turn.completed' });
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;
  return { fn, calls };
}

function makeDeps(
  spawnFn: typeof import('child_process').spawn,
  readAccess: Partial<ReviewerReadAccessDeps>,
) {
  const messages: string[] = [];
  return {
    messages,
    deps: {
      stmts: {
        addSessionAgent: { run: vi.fn() },
        removeSessionAgent: { run: vi.fn() },
        getSessionAgents: { all: vi.fn(() => []) },
        addMessage: {
          run: vi.fn((_id: string, _s: string, _role: string, content: string) => {
            messages.push(content);
          }),
        },
        touchSession: { run: vi.fn() },
        getSession: {
          get: vi.fn(() => ({ id: 'sess-1', worktree_path: '/tmp/wt', owner_user_id: 'u1' })),
        },
      } as never,
      broadcast: vi.fn(),
      getEnrichedAgent: vi.fn(
        () =>
          ({
            id: 'rev-1',
            name: 'Reviewer',
            engine: 'codex-cli',
            role: 'reviewer',
            cwd: '/tmp/wt',
          }) as unknown as EnrichedAgent,
      ),
      buildEnrichedPrompt: () => 'PROMPT',
      getClaudeBin: () => '/fake/claude',
      getCursorBin: () => '/fake/cursor',
      getGeminiBin: () => '/fake/gemini',
      getCodexBin: () => '/fake/codex',
      getGrokBin: () => '/fake/grok',
      getConfig: () => config,
      spawn: spawnFn,
      timeoutMs: 5_000,
      newId: () => 'msg-1',
      log: vi.fn(),
      readAccess: { checkHub: async () => {}, ...readAccess },
    },
  };
}

const run = (deps: Parameters<typeof runReviewerTurn>[0], p: Project = project) =>
  runReviewerTurn(deps, {
    runId: 'run-1',
    worktreePath: '/tmp/wt',
    card,
    project: p,
    inputs,
    sessionId: 'sess-1',
  });

const allowDiffOnly = { ...project, finalizeReview: { allowDiffOnly: true } } as Project;

describe('reviewer read check', () => {
  it('keeps the read-only sandbox in the real worktree when the check passes', async () => {
    const { fn, calls } = codexSpawn();
    const check = vi.fn(async () => ({ mode: 'sandbox' as const, file: 'server/foo.ts' }));
    const { deps } = makeDeps(fn, { check });
    const result = await run(deps);
    expect(result.verdict).toBe('approved');
    expect(result.diffOnly).toBeUndefined();
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ engine: 'codex-cli', cwd: '/tmp/wt', setting: 'auto' }),
    );
    expect(calls[0]!.cwd).toBe('/tmp/wt');
    expect(calls[0]!.args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
    expect(calls[0]!.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(calls[0]!.env.AGENT_HUB_BLOCK_GIT_WRITES).toBe('1');
  });

  it('fails as unreadable, with no reviewer spawn, when the check fails', async () => {
    const { fn, calls } = codexSpawn();
    const { deps } = makeDeps(fn, {
      check: async () => {
        throw new ReviewerWorktreeUnreadableError('package.json: EACCES');
      },
    });
    await expect(run(deps)).rejects.toBeInstanceOf(ReviewerWorktreeUnreadableError);
    expect(calls).toHaveLength(0);
  });

  it('reviews diff-only and says so when the project allows it', async () => {
    const { fn, calls } = codexSpawn();
    const { deps, messages } = makeDeps(fn, {
      check: async () => {
        throw new ReviewerWorktreeUnreadableError('package.json: EACCES');
      },
    });
    const result = await run(deps, allowDiffOnly);
    expect(calls).toHaveLength(1);
    expect(result.diffOnly).toEqual({ reason: 'no_access', detail: 'package.json: EACCES' });
    expect(messages[0]).toMatch(/^\*\*Diff-only review\*\*: the reviewer could not read/);
  });
});

describe('guarded mode', () => {
  it('runs Codex without its sandbox only under the Landlock launcher, in the real worktree', async () => {
    const { fn, calls } = codexSpawn();
    const { deps } = makeDeps(fn, {
      check: async () => ({ mode: 'guarded' as const, file: 'server/foo.ts' }),
    });
    const result = await run(deps);
    expect(result.verdict).toBe('approved');
    const c = calls[0]!;
    expect(c.bin).toBe('python3');
    expect(c.args.slice(0, 2)).toEqual(['-I', LANDLOCK_EXEC_PATH]);
    const cmd = c.args.slice(c.args.indexOf('--') + 1);
    expect(cmd[0]).toBe('/fake/codex');
    expect(cmd).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(cmd).not.toContain('read-only');
    const writable = c.args
      .slice(0, c.args.indexOf('--'))
      .flatMap((a, i, all) => (all[i - 1] === '--rw' ? [a] : []));
    expect(writable).not.toContain('/tmp/wt');
    expect(writable.some((d) => d.startsWith('/tmp/wt'))).toBe(false);
    expect(writable).toContain('/dev');
    // TMPDIR and the shadow Codex home both sit inside the one writable scratch dir.
    const scratch = path.dirname(c.env.TMPDIR!);
    expect(writable).toContain(scratch);
    expect(c.env.CODEX_HOME).toBe(path.join(scratch, 'codex-home'));
    expect(c.cwd).toBe('/tmp/wt');
    expect(c.env.AGENT_HUB_BLOCK_GIT_WRITES).toBe('1');
  });
});

describe('diff-only detected from the event stream', () => {
  const deniedReads = [
    { output: BWRAP_ERROR, exit: 1 },
    { output: BWRAP_ERROR, exit: 1 },
  ];

  it('fails as unreadable, with no verdict, when the sandbox refused every read', async () => {
    const { fn } = codexSpawn({ toolOutputs: deniedReads });
    const { deps, messages } = makeDeps(fn, {
      check: async () => ({ mode: 'sandbox' as const, file: 'server/foo.ts' }),
    });
    const err = await run(deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewerWorktreeUnreadableError);
    expect((err as Error).message).toContain('its sandbox refused every file read it tried');
    expect(messages).toHaveLength(0);
  });

  it('marks the review diff-only when the sandbox refused every read and the project allows it', async () => {
    const { fn } = codexSpawn({ toolOutputs: deniedReads });
    const { deps, messages } = makeDeps(fn, {
      check: async () => ({ mode: 'sandbox' as const, file: 'server/foo.ts' }),
    });
    const result = await run(deps, allowDiffOnly);
    expect(result.diffOnly).toEqual({ reason: 'reads_failed', detail: null });
    expect(messages[0]).toContain('**Diff-only review**: every file read the reviewer tried');
  });

  it('leaves a review that read a file unmarked', async () => {
    const { fn } = codexSpawn({
      toolOutputs: [
        { output: BWRAP_ERROR, exit: 1 },
        { output: 'const x = 1;', exit: 0 },
      ],
    });
    const { deps } = makeDeps(fn, {
      check: async () => ({ mode: 'sandbox' as const, file: 'server/foo.ts' }),
    });
    expect((await run(deps)).diffOnly).toBeUndefined();
  });
});
