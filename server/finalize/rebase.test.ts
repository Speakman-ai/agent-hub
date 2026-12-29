/**
 * Integration tests for the Finalize rebase phase. We stub the bottom-most
 * I/O layer (`runGit`, `rebase`, `regenerateLockfile`, `dispatchAndWaitForTurnEnd`)
 * so the loop is deterministic, and verify:
 *
 *   - Clean rebase → `success`, phase set to `rebasing`, no dispatch.
 *   - Trivial conflict → resolver applied, `git add`/`git rebase --continue`
 *     spawned, loop retries and succeeds.
 *   - Non-trivial conflict → dispatch fires with the conflict body, the
 *     orchestrator awaits turn-end, then re-rebases on the next pass.
 *   - Budget exhaustion → terminal `timed_out`.
 *   - Dispatch with `userMessagePersisted = false` → terminal `failed`.
 */
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KanbanCardRow, Project } from '../types.js';
import type { RebaseOutcome } from '../pre-push-rebase.js';
import { buildConflictDispatchMessage, runRebasePhase } from './rebase.js';

interface FakeStmts {
  getFinalizeRun: { get: ReturnType<typeof vi.fn> };
  updateFinalizeRunPhase: { run: ReturnType<typeof vi.fn> };
  updateFinalizeRunActiveSeconds: { run: ReturnType<typeof vi.fn> };
  failFinalizeRun: { run: ReturnType<typeof vi.fn> };
}

function makeStmts(rowOverrides: Partial<{ session_id: string | null }> = {}): FakeStmts {
  return {
    getFinalizeRun: {
      get: vi.fn().mockReturnValue({ session_id: rowOverrides.session_id ?? 'sess-1' }),
    },
    updateFinalizeRunPhase: { run: vi.fn() },
    updateFinalizeRunActiveSeconds: { run: vi.fn() },
    failFinalizeRun: { run: vi.fn() },
  };
}

const fakeCard: KanbanCardRow = {
  id: 'card-1',
  column_id: 'col-1',
  board_id: 'board-1',
  title: 'Test card',
  description: '',
  priority: 'medium',
  assignee: 'agent-1',
  labels: '',
  session_id: 'sess-1',
  github_issue_url: null,
  pr_url: null,
  position: 0,
  created_by: 'user-1',
  assign_model: null,
  assign_engine: null,
  epic_id: null,
  pr_base_branch: null,
  documented: 0,
  autofix_dispatch_count: 0,
  last_dispatched_review_id: null,
  last_dispatched_check_run_id: null,
  last_dispatched_review_comment_id: null,
  review_status: null,
  created_at: '',
  updated_at: '',
} as unknown as KanbanCardRow;

const fakeProject: Project = { id: 'proj-1', name: 'p' } as Project;

let tmpRoot: string;
beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'finalize-rebase-'));
});
afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('runRebasePhase — happy path', () => {
  it('clean rebase sets phase=rebase status=rebasing and exits success', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValue({ kind: 'rebased', commitsBehind: 1 });
    const dispatch = vi.fn();

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: dispatch,
        rebase,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.rebaseKind).toBe('rebased');
      expect(result.requiredFix).toBe(false);
      // Clean rebase ⇒ no conflict dispatched. Card-lifecycle uses this
      // to distinguish "Rebase: clean" from "Rebase: conflict dispatched".
      expect(result.conflictsDispatchedCount).toBe(0);
    }
    expect(stmts.updateFinalizeRunPhase.run).toHaveBeenCalledWith('rebase', 'rebasing', 'run-1');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'finalize_run_phase_changed',
        run_id: 'run-1',
        phase: 'rebase',
        status: 'rebasing',
      }),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(rebase).toHaveBeenCalledTimes(1);
  });

  it('noop rebase still reports success', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const rebase = vi.fn().mockResolvedValue({ kind: 'noop' });
    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );
    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.rebaseKind).toBe('noop');
    }
  });
});

describe('runRebasePhase — trivial conflict auto-resolved', () => {
  it('applies whitespace fix, git-adds, continues, then succeeds on re-rebase', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();

    // First rebase call (top-level) → conflict.
    // Second rebase call (re-rebase after fix) → success.
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'CONFLICT in foo.ts' })
      .mockResolvedValueOnce({ kind: 'rebased', commitsBehind: 1 });

    // Write a conflict file with a whitespace-only conflict.
    const conflictedRel = 'foo.ts';
    await fs.writeFile(
      path.join(tmpRoot, conflictedRel),
      ['<<<<<<< HEAD', '\tfoo', '=======', '    foo', '>>>>>>> z', ''].join('\n'),
      'utf8',
    );

    const runGit = vi.fn(async (args: string[]) => {
      // Reject the "re-issue rebase" inside attemptInlineConflictFix so the
      // conflict-listing branch runs. Other commands succeed.
      if (args[0] === 'rebase' && args.includes('origin/main')) {
        throw new Error('CONFLICT');
      }
      if (args[0] === 'diff' && args.includes('--diff-filter=U')) {
        return { stdout: `${conflictedRel}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const dispatch = vi.fn();
    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: dispatch,
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.requiredFix).toBe(true);
      // Trivial-only resolve: no session dispatch. Card-lifecycle treats
      // this as "Rebase: clean" rather than "Rebase: conflict dispatched".
      expect(result.conflictsDispatchedCount).toBe(0);
    }
    expect(dispatch).not.toHaveBeenCalled();

    // File was rewritten to whitespace-resolved (the base branch's tab-foo).
    const after = await fs.readFile(path.join(tmpRoot, conflictedRel), 'utf8');
    expect(after).toContain('\tfoo');
    expect(after).not.toContain('<<<<<<<');

    // git add + git rebase --continue were spawned.
    const calls = runGit.mock.calls.map((c) => c[0]);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.arrayContaining(['add', '--', conflictedRel]),
        expect.arrayContaining(['rebase', '--continue']),
      ]),
    );
  });

  it('walks multi-commit conflicts: trivial conflict on commit #1 + trivial on commit #2', async () => {
    // Regression test for the bug where `git rebase --continue` exits
    // non-zero on a subsequent commit's conflict and the run aborts
    // instead of looping. We simulate two consecutive commit conflicts,
    // each trivially resolvable (whitespace), and assert the inner loop
    // walks both before reporting success.
    const stmts = makeStmts();
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'commit #1 conflict' })
      .mockResolvedValueOnce({ kind: 'rebased', commitsBehind: 2 });

    const relA = 'a.ts';
    const relB = 'b.ts';
    const wsConflict = ['<<<<<<< HEAD', '\tfoo', '=======', '    foo', '>>>>>>> z', ''].join('\n');
    await fs.writeFile(path.join(tmpRoot, relA), wsConflict, 'utf8');

    // Track the inner-loop state machine: how many `--continue` calls
    // have happened, and which file should be in conflict on each pass.
    let continueCalls = 0;
    let activeConflict: string | null = relA;

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) {
        // The re-issued rebase fails with conflict #1.
        throw new Error('CONFLICT');
      }
      if (args[0] === 'diff' && args.includes('--diff-filter=U')) {
        return { stdout: activeConflict ? `${activeConflict}\n` : '', stderr: '' };
      }
      if (args.includes('--continue')) {
        continueCalls += 1;
        if (continueCalls === 1) {
          // First --continue → next commit conflicts on b.ts.
          activeConflict = relB;
          // Stage the new conflict file in the worktree.
          await fs.writeFile(path.join(tmpRoot, relB), wsConflict, 'utf8');
          throw new Error('CONFLICT');
        }
        // Second --continue → rebase finishes.
        activeConflict = null;
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const dispatch = vi.fn();
    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast: vi.fn(),
        dispatchAndWaitForTurnEnd: dispatch,
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.requiredFix).toBe(true);
      // Both conflicts auto-resolved; nothing went out to the session.
      expect(result.conflictsDispatchedCount).toBe(0);
    }
    // No dispatch — both conflicts were trivial, so the loop walked them
    // both without ever needing the agent.
    expect(dispatch).not.toHaveBeenCalled();
    // Both files were rewritten + git-added.
    const addCalls = runGit.mock.calls
      .map((c) => c[0])
      .filter((args) => args[0] === 'add')
      .map((args) => args[2]);
    expect(addCalls).toEqual(expect.arrayContaining([relA, relB]));
    // Two `--continue` invocations — one per commit conflict in the chain.
    expect(continueCalls).toBe(2);
  });

  it('regenerates package-lock.json via injected regenLock', async () => {
    const stmts = makeStmts();
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'lockfile conflict' })
      .mockResolvedValueOnce({ kind: 'rebased', commitsBehind: 1 });

    // Write the lockfile with conflict markers (body is ignored by the
    // lockfile branch — regeneration is authoritative).
    await fs.writeFile(
      path.join(tmpRoot, 'package-lock.json'),
      '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> z\n',
      'utf8',
    );

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) {
        throw new Error('CONFLICT');
      }
      if (args[0] === 'diff' && args.includes('--diff-filter=U')) {
        return { stdout: 'package-lock.json\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const regen = vi.fn().mockResolvedValue({ ok: true });
    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast: vi.fn(),
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
        runGit,
        regenerateLockfile: regen,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('success');
    expect(regen).toHaveBeenCalledTimes(1);
  });
});

describe('runRebasePhase: registry files, on real git', () => {
  const entries = (...rows: string[]): string => rows.map((r) => `- ${r}\n`).join('');
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

  /** Main and a branch each change list.yaml, from `first`; returns the rebased branch. */
  async function rebaseLists(main: string, branch: string[]) {
    const seed = path.join(tmpRoot, 'seed');
    const work = path.join(tmpRoot, 'work');
    const write = async (dir: string, files: Record<string, string>): Promise<void> => {
      for (const [file, text] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await fs.writeFile(path.join(dir, file), text);
      }
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'change');
    };
    const identify = (dir: string): void => {
      git(dir, 'config', 'user.name', 't');
      git(dir, 'config', 'user.email', 't@t');
    };
    git(tmpRoot, 'init', '-q', '-b', 'main', 'seed');
    identify(seed);
    await write(seed, {
      'list.yaml': entries('id: first'),
      '.agent-hub/base-drift.yaml':
        'version: 1\nregistries: [{ path: list.yaml, merge: additive }]\n',
    });
    git(tmpRoot, 'clone', '-q', '--depth', '1', `file://${seed}`, 'work');
    identify(work);
    git(work, 'switch', '-qc', 'feature');
    for (const text of branch) await write(work, { 'list.yaml': text });
    await write(seed, { 'list.yaml': main });

    const dispatch = vi.fn().mockResolvedValue({ userMessagePersisted: false });
    const outcome = await runRebasePhase(
      { stmts: makeStmts() as never, broadcast: vi.fn(), dispatchAndWaitForTurnEnd: dispatch },
      {
        ...{ runId: 'run-1', worktreePath: work, baseBranch: 'main', featureBranch: 'feature' },
        ...{ card: fakeCard, project: fakeProject },
      },
    );
    return { outcome, dispatch, list: await fs.readFile(path.join(work, 'list.yaml'), 'utf8') };
  }

  it('keeps the entries of both sides, commit by commit, without asking the session', async () => {
    const { outcome, dispatch, list } = await rebaseLists(entries('id: first', 'id: main'), [
      entries('id: first', 'id: one'),
      entries('id: first', 'id: one', 'id: two'),
    ]);
    expect(outcome).toMatchObject({ kind: 'success', conflictsDispatchedCount: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(list).toBe(entries('id: first', 'id: main', 'id: one', 'id: two'));
  });

  it('asks the session when keeping both would leave a duplicate', async () => {
    const { dispatch, list } = await rebaseLists(entries('id: first', '{ id: same, by: main }'), [
      entries('id: first', '{ id: same, by: branch }'),
    ]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0].body).toContain('list.yaml');
    expect(list).toBe(entries('id: first', '{ id: same, by: branch }'));
  });
});

describe('runRebasePhase: which side is which, on real git', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

  /** Main and the session's branch each rewrite one line of app.ts, then Finalize rebases. */
  async function rebaseLine(baseBranch: string, main: string, branch: string) {
    const file = (line: string): string => `top\n${line}\nbottom\n`;
    const seed = path.join(tmpRoot, 'seed');
    const work = path.join(tmpRoot, 'work');
    const commit = async (dir: string, line: string): Promise<void> => {
      await fs.writeFile(path.join(dir, 'app.ts'), file(line));
      git(dir, 'add', '-A');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'change');
    };
    git(tmpRoot, 'init', '-q', '-b', baseBranch, 'seed');
    await commit(seed, 'original');
    git(tmpRoot, 'clone', '-q', `file://${seed}`, 'work');
    git(work, 'config', 'user.name', 't');
    git(work, 'config', 'user.email', 't@t');
    git(work, 'switch', '-qc', 'feature');
    await commit(work, branch);
    await commit(seed, main);

    const dispatch = vi.fn().mockResolvedValue({ userMessagePersisted: false });
    const outcome = await runRebasePhase(
      { stmts: makeStmts() as never, broadcast: vi.fn(), dispatchAndWaitForTurnEnd: dispatch },
      {
        runId: 'run-1',
        worktreePath: work,
        baseBranch,
        featureBranch: 'feature',
        card: fakeCard,
        project: fakeProject,
      },
    );
    return { outcome, dispatch, text: await fs.readFile(path.join(work, 'app.ts'), 'utf8') };
  }

  it.each(['main', 'develop'])("labels each side's code by where it is from (%s)", async (base) => {
    const { dispatch } = await rebaseLine(base, 'written on the base', 'written in the session');
    expect(dispatch).toHaveBeenCalledTimes(1);
    const { body } = dispatch.mock.calls[0][0] as { body: string };
    expect(body).toContain(`On \`origin/${base}\`:\n\`\`\`\nwritten on the base\n\`\`\``);
    expect(body).toContain('On this branch (your commit):\n```\nwritten in the session\n```');
    expect(body).not.toMatch(/\b(ours|theirs)\b/i);
  });

  it('keeps the base indentation when only whitespace differs', async () => {
    const { outcome, dispatch, text } = await rebaseLine('main', '\tcall()', '    call()');
    expect(dispatch).not.toHaveBeenCalled();
    // The session's only change was that indentation, so nothing of it is left.
    expect(outcome).toMatchObject({ kind: 'failed', failureReason: 'rebase_dropped_commits' });
    expect(text).toBe('top\n\tcall()\nbottom\n');
  });
});

describe('runRebasePhase — dispatch path', () => {
  it('dispatches conflict message to session, awaits turn-end, retries, succeeds', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();

    // First (outer) rebase → conflict. After the dispatch-and-wait turnaround,
    // the next outer rebase succeeds.
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'real conflict' })
      .mockResolvedValueOnce({ kind: 'rebased', commitsBehind: 1 });

    // Write a non-trivial conflict (semantic difference, not whitespace).
    const rel = 'src/math.ts';
    await fs.mkdir(path.join(tmpRoot, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(tmpRoot, rel),
      [
        'export function add(a, b) {',
        '<<<<<<< HEAD',
        '  return a + b',
        '=======',
        '  return a * b',
        '>>>>>>> z',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) {
        throw new Error('CONFLICT');
      }
      if (args[0] === 'diff' && args.includes('--diff-filter=U')) {
        return { stdout: `${rel}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    let dispatchResolved = false;
    const dispatch = vi.fn(async (args: { sessionId: string; cardId: string; body: string }) => {
      dispatchResolved = true;
      expect(args.sessionId).toBe('sess-1');
      expect(args.cardId).toBe('card-1');
      expect(args.body).toContain('rebase conflict needs your eyes');
      expect(args.body).toContain('src/math.ts');
      return { userMessagePersisted: true };
    });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: dispatch,
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(dispatchResolved).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.requiredFix).toBe(true);
      // Non-trivial conflict went out to the session — card-lifecycle
      // surfaces this as "Rebase: conflict dispatched to session".
      expect(result.conflictsDispatchedCount).toBe(1);
    }

    // The phase change to 'dispatching' was broadcast.
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'rebase',
        status: 'dispatching',
      }),
    );
    // Then back to 'rebasing' for the retry.
    const lastCall = broadcast.mock.calls.at(-1)?.[0] as { phase: string; status: string };
    expect(lastCall.phase).toBe('rebase');
    expect(lastCall.status).toBe('rebasing');
  });

  it('fails terminal when dispatch reports userMessagePersisted=false', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'real conflict' });

    const rel = 'a.ts';
    await fs.writeFile(
      path.join(tmpRoot, rel),
      ['<<<<<<< HEAD', 'one()', '=======', 'two()', '>>>>>>> z', ''].join('\n'),
      'utf8',
    );

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) throw new Error('CONFLICT');
      if (args[0] === 'diff') return { stdout: `${rel}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const dispatch = vi.fn().mockResolvedValue({ userMessagePersisted: false });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: dispatch,
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('rebase_aborted');
    }
    expect(stmts.failFinalizeRun.run).toHaveBeenCalledWith('failed', 'rebase_aborted', 'run-1');
  });
});

describe('runRebasePhase — rebase fails with zero conflicted files', () => {
  /** Build an execFile-style error carrying git's stderr. */
  function gitError(stderr: string): Error & { stderr: string } {
    const e = new Error(`Command failed: git rebase\n${stderr}`) as Error & { stderr: string };
    e.stderr = stderr;
    return e;
  }

  it('dirty worktree: dispatches commit-or-revert message to session, retries, succeeds', async () => {
    // Regression: a worktree with uncommitted tracked changes makes
    // `git rebase` refuse to start (exit 1, zero --diff-filter=U files).
    // This used to fail terminal with the misleading detail "rebase paused
    // with no conflicted files (possibly an empty commit)" — chronic on
    // Resolve PR sessions. It must instead dispatch into the session.
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'cannot rebase' })
      .mockResolvedValueOnce({ kind: 'rebased', commitsBehind: 1 });

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) {
        throw gitError('error: cannot rebase: You have unstaged changes.');
      }
      if (args[0] === 'diff' && args.includes('--diff-filter=U')) {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'status' && args.includes('--untracked-files=no')) {
        return { stdout: ' M package-lock.json\nM  src/app.ts\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const dispatch = vi.fn(async (args: { sessionId: string; cardId: string; body: string }) => {
      expect(args.body).toContain('uncommitted changes are blocking the rebase');
      expect(args.body).toContain('package-lock.json');
      expect(args.body).toContain('src/app.ts');
      expect(args.body).toContain('You have unstaged changes');
      return { userMessagePersisted: true };
    });

    const result = await runRebasePhase(
      { stmts: stmts as never, broadcast, dispatchAndWaitForTurnEnd: dispatch, rebase, runGit },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.requiredFix).toBe(true);
      expect(result.conflictsDispatchedCount).toBe(1);
    }
    // No rebase was in progress — nothing to abort.
    const calls = runGit.mock.calls.map((c) => c[0] as string[]);
    expect(calls).not.toEqual(expect.arrayContaining([expect.arrayContaining(['--abort'])]));
  });

  it('never-started with clean tree: fails with git stderr, not the empty-commit guess', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'x' });

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) {
        throw gitError('fatal: invalid upstream origin/main');
      }
      return { stdout: '', stderr: '' };
    });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('rebase_aborted');
      expect(result.detail).toContain('rebase could not start');
      expect(result.detail).toContain('fatal: invalid upstream origin/main');
      expect(result.detail).not.toContain('possibly an empty commit');
    }
  });

  it('genuinely paused rebase (rebase-merge on disk): aborts and keeps the empty-commit hint plus stderr', async () => {
    // A rebase that actually started and stopped with no unmerged paths
    // (e.g. an empty commit). The .git/rebase-merge dir marks it.
    await fs.mkdir(path.join(tmpRoot, '.git', 'rebase-merge'), { recursive: true });

    const stmts = makeStmts();
    const broadcast = vi.fn();
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValueOnce({ kind: 'conflict', detail: 'x' });

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) {
        throw gitError('hint: you might want to skip this patch');
      }
      return { stdout: '', stderr: '' };
    });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.detail).toContain('possibly an empty commit');
      expect(result.detail).toContain('you might want to skip this patch');
    }
    // The paused rebase was aborted to unstick the worktree.
    const calls = runGit.mock.calls.map((c) => c[0] as string[]);
    expect(calls).toEqual(expect.arrayContaining([expect.arrayContaining(['--abort'])]));
  });
});

describe('runRebasePhase — budget exhaustion', () => {
  it('terminates with timed_out when active seconds exceed budget', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    // Always conflict; trivial fix path keeps looping. We cap budget tiny.
    const rebase = vi
      .fn<(opts: unknown) => Promise<RebaseOutcome>>()
      .mockResolvedValue({ kind: 'conflict', detail: 'loop' });

    const rel = 'ws.ts';
    await fs.writeFile(
      path.join(tmpRoot, rel),
      ['<<<<<<< HEAD', '\tfoo', '=======', '    foo', '>>>>>>> z', ''].join('\n'),
      'utf8',
    );

    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase' && args.includes('origin/main')) throw new Error('CONFLICT');
      if (args[0] === 'diff') return { stdout: `${rel}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
        runGit,
        budgetSeconds: 10, // first pass bills 15s and trips the cap
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('timeout');
    }
    expect(stmts.failFinalizeRun.run).toHaveBeenCalledWith('timed_out', 'timeout', 'run-1');
  });
});

describe('runRebasePhase — guard rails', () => {
  it('fails fast when worktreePath missing AND emits no phantom phase event', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase: vi.fn(),
      },
      {
        runId: 'run-1',
        worktreePath: '',
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('no_worktree');
    }
    // No `rebasing` phase change should have hit the wire before the
    // guaranteed failure — the UI shouldn't render a phantom phase.
    expect(broadcast).not.toHaveBeenCalled();
    expect(stmts.updateFinalizeRunPhase.run).not.toHaveBeenCalled();
  });

  it('fails fast when baseBranch missing AND emits no phantom phase event', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase: vi.fn(),
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: '',
        card: fakeCard,
        project: fakeProject,
      },
    );
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('unsafe_base_branch');
    }
    expect(broadcast).not.toHaveBeenCalled();
    expect(stmts.updateFinalizeRunPhase.run).not.toHaveBeenCalled();
  });
});

describe('runRebasePhase — commit-loss guard (regression: AH-1219)', () => {
  // runGit reports net changes vs base BEFORE the rebase and none AFTER —
  // i.e., the rebase dropped the session's commits (the exact AH-1219 shape:
  // a competing implementation already on base made the session's work
  // patch-equivalent, so the rebased tip carried zero net diff).
  function makeDropRunGit() {
    let diffCalls = 0;
    return vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse') return { stdout: 'feedface\n', stderr: '' };
      if (args[0] === 'update-ref') return { stdout: '', stderr: '' };
      if (args[0] === 'diff') {
        diffCalls += 1;
        // 1st diff = pre-rebase baseline (has changes); 2nd = post-rebase (none).
        return diffCalls === 1
          ? { stdout: ' 4 files changed, 220 insertions(+)\n', stderr: '' }
          : { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
  }

  it('fails with rebase_dropped_commits when a clean rebase empties the branch', async () => {
    const stmts = makeStmts();
    const broadcast = vi.fn();
    const runGit = makeDropRunGit();
    const rebase = vi.fn().mockResolvedValue({ kind: 'rebased', commitsBehind: 3 });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast,
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('rebase_dropped_commits');
      // The failure detail points at the recovery ref so the work isn't lost.
      expect(result.detail).toContain('refs/finalize/prerebase/run-1');
    }
    // Pre-rebase tip was snapshotted to the backup ref before the rewrite.
    expect(runGit).toHaveBeenCalledWith(
      ['update-ref', 'refs/finalize/prerebase/run-1', 'feedface'],
      expect.objectContaining({ cwd: tmpRoot }),
    );
    expect(stmts.failFinalizeRun.run).toHaveBeenCalledWith(
      'failed',
      'rebase_dropped_commits',
      'run-1',
    );
  });

  it('still succeeds when the post-rebase branch retains its changes', async () => {
    const stmts = makeStmts();
    // Both diffs report changes ⇒ nothing was dropped.
    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse') return { stdout: 'feedface\n', stderr: '' };
      if (args[0] === 'diff') return { stdout: ' 4 files changed\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const rebase = vi.fn().mockResolvedValue({ kind: 'rebased', commitsBehind: 1 });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast: vi.fn(),
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('success');
    expect(stmts.failFinalizeRun.run).not.toHaveBeenCalled();
  });

  it('does not fire for an intentionally empty session (no pre-rebase changes)', async () => {
    const stmts = makeStmts();
    // Both diffs empty ⇒ the session never had net changes; not a drop.
    const runGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse') return { stdout: 'feedface\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const rebase = vi.fn().mockResolvedValue({ kind: 'noop' });

    const result = await runRebasePhase(
      {
        stmts: stmts as never,
        broadcast: vi.fn(),
        dispatchAndWaitForTurnEnd: vi.fn(),
        rebase,
        runGit,
      },
      {
        runId: 'run-1',
        worktreePath: tmpRoot,
        baseBranch: 'main',
        card: fakeCard,
        project: fakeProject,
      },
    );

    expect(result.kind).toBe('success');
    expect(stmts.failFinalizeRun.run).not.toHaveBeenCalled();
  });
});

describe('buildConflictDispatchMessage', () => {
  it('includes file paths and base branch', () => {
    const body = buildConflictDispatchMessage(
      [
        {
          path: 'src/a.ts',
          hunks: [{ start: 0, end: 3, fromBase: ['o'], fromBranch: ['t'] }],
        },
      ],
      'main',
    );
    expect(body).toContain('src/a.ts');
    expect(body).toContain('origin/main');
    expect(body).toContain('1 hunk');
  });

  it('truncates display to 3 sample hunks per file with a more-suffix', () => {
    const hunks = Array.from({ length: 5 }, (_, i) => ({
      start: i,
      end: i + 2,
      fromBase: [`o${i}`],
      fromBranch: [`t${i}`],
    }));
    const body = buildConflictDispatchMessage([{ path: 'x.ts', hunks }], 'main');
    expect(body).toContain('and 2 more hunk');
    // Only 3 sample blocks rendered.
    expect(body.match(/Hunk \d+/g)?.length).toBe(3);
  });
});
