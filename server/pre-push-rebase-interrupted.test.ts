/**
 * A rebase can stop at any git command, and the command that would undo it can
 * fail for the same reason (the host has no processes left, or the Hub was
 * killed). The session's commits must stay on its branch throughout, and the
 * next call must pick up from there.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  rebaseOntoBase,
  restoreInterruptedReplay,
  type RebaseOntoBaseOptions,
} from './pre-push-rebase.js';

const execFileP = promisify(execFile);
const BRANCH = 'session/work';

let tmp = '';
let bare = '';
let seed = '';
let clone = '';
let original = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(dir: string, file: string, text: string): void {
  writeFileSync(path.join(dir, file), text);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', `write ${file}`);
}

/** Bring a branch of `seed` into the bare origin. */
function publish(branch: string): void {
  git(bare, 'fetch', '-q', seed, `+${branch}:${branch}`);
}

type RunGit = NonNullable<RebaseOntoBaseOptions['runGit']>;

/** Real git, except that commands for which `fails` answers true cannot start. */
function gitFailing(fails: (command: string) => boolean): RunGit {
  return async (args, { cwd, env, timeoutMs }) => {
    if (fails(args.join(' '))) {
      throw Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN' });
    }
    return execFileP('git', args, { cwd, env, timeout: timeoutMs });
  };
}

/** From the first matching command on, nothing can start. */
function outageFrom(matches: (command: string) => boolean): RunGit {
  let down = false;
  return gitFailing((command) => (down ||= matches(command)));
}

function secondPick(): (command: string) => boolean {
  let picks = 0;
  return (command) => command.startsWith('cherry-pick ') && ++picks === 2;
}

const recordPath = () => path.join(clone, '.git', 'agent-hub-replay.json');
const branchTip = () => git(clone, 'rev-parse', `refs/heads/${BRANCH}`);

function expectOriginalCheckedOut(): void {
  expect(git(clone, 'branch', '--show-current')).toBe(BRANCH);
  expect(git(clone, 'rev-parse', 'HEAD')).toBe(original);
  expect(git(clone, 'status', '--porcelain')).toBe('');
  expect(existsSync(recordPath())).toBe(false);
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'rebase-interrupted-'));
  seed = path.join(tmp, 'seed');
  bare = path.join(tmp, 'origin.git');
  clone = path.join(tmp, 'clone');
  git(tmp, 'init', '-q', '--initial-branch=main', seed);
  for (const [key, value] of [
    ['user.name', 'T'],
    ['user.email', 't@example.com'],
  ]) {
    git(seed, 'config', key, value);
  }
  commit(seed, 'base.txt', 'base');
  git(tmp, 'clone', '-q', '--bare', seed, bare);
  git(seed, 'checkout', '-qb', 'epic');
  commit(seed, 'epic.txt', 'epic');
  publish('epic');
  git(seed, 'checkout', '-q', 'main');
  commit(seed, 'main-only.txt', 'main');
  publish('main');

  // Branched from main while targeting the epic, so the rebase transplants.
  git(tmp, 'clone', '-q', bare, clone);
  git(clone, 'config', 'user.name', 'T');
  git(clone, 'config', 'user.email', 't@example.com');
  git(clone, 'checkout', '-qb', BRANCH, 'origin/main');
  commit(clone, 'first.txt', 'first');
  commit(clone, 'second.txt', 'second');
  original = branchTip();
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('transplant onto an epic base', () => {
  const STEPS: Array<[string, () => (command: string) => boolean]> = [
    ['leaving the branch', () => (c) => c.startsWith('checkout --detach')],
    ['the first commit', () => (c) => c.startsWith('cherry-pick ')],
    ['the second commit', secondPick],
    ['moving the branch', () => (c) => c.startsWith('checkout -B')],
  ];

  it.each(STEPS)('keeps every commit when %s and the rollback cannot run', async (_l, at) => {
    const out = await rebaseOntoBase({
      cwd: clone,
      baseBranch: 'epic',
      runGit: outageFrom(at()),
    });
    // Finalize stops on `skipped`, so nothing half done is pushed.
    if (git(clone, 'branch', '--show-current') !== BRANCH) expect(out.kind).toBe('skipped');
    expect(out.kind).not.toBe('rebased');
    expect(branchTip()).toBe(original);

    expect((await rebaseOntoBase({ cwd: clone, baseBranch: 'epic' })).kind).toBe('rebased');
    expect(git(clone, 'branch', '--show-current')).toBe(BRANCH);
    expect(git(clone, 'log', '--format=%s', '--reverse', 'origin/epic..HEAD')).toBe(
      'write first.txt\nwrite second.txt',
    );
    expect(existsSync(path.join(clone, 'main-only.txt'))).toBe(false);
    expect(existsSync(recordPath())).toBe(false);
  });

  it.each(STEPS)('restores the branch at once when only %s fails', async (_l, at) => {
    const out = await rebaseOntoBase({
      cwd: clone,
      baseBranch: 'epic',
      runGit: gitFailing(at()),
    });
    expect(out.kind).toBe('conflict');
    expectOriginalCheckedOut();
  });

  it('restores without rebasing when the caller only asks for that', async () => {
    await rebaseOntoBase({ cwd: clone, baseBranch: 'epic', runGit: outageFrom(secondPick()) });
    expect(git(clone, 'branch', '--show-current')).toBe('');
    await restoreInterruptedReplay(clone);
    expectOriginalCheckedOut();
  });

  it('does not drop a commit whose pick applied but could not be committed', async () => {
    const real = gitFailing(() => false);
    const out = await rebaseOntoBase({
      cwd: clone,
      baseBranch: 'epic',
      runGit: (args, opts) =>
        real(
          args[0] === 'cherry-pick' && !args[1].startsWith('--')
            ? ['-c', 'commit.gpgsign=true', '-c', 'gpg.program=false', ...args]
            : args,
          opts,
        ),
    });
    expect(out.kind).toBe('conflict');
    expectOriginalCheckedOut();
  });

  it('still drops a commit whose change is already on the base', async () => {
    git(seed, 'checkout', '-q', 'epic');
    commit(seed, 'first.txt', 'first');
    publish('epic');
    expect((await rebaseOntoBase({ cwd: clone, baseBranch: 'epic' })).kind).toBe('rebased');
    expect(git(clone, 'log', '--format=%s', 'origin/epic..HEAD')).toBe('write second.txt');
  });
});

describe('plain rebase', () => {
  it('recovers when the rebase stopped and its abort could not run', async () => {
    commit(seed, 'first.txt', 'someone else');
    publish('main');
    const out = await rebaseOntoBase({
      cwd: clone,
      baseBranch: 'main',
      runGit: gitFailing((c) => c === 'rebase --abort' || c.startsWith('checkout --force')),
    });
    expect(out.kind).toBe('skipped');
    expect(branchTip()).toBe(original);
    await restoreInterruptedReplay(clone);
    expectOriginalCheckedOut();
  });
});

describe('restoreInterruptedReplay', () => {
  it("leaves someone else's rebase alone", async () => {
    commit(seed, 'first.txt', 'someone else');
    publish('main');
    git(clone, 'fetch', '-q', 'origin');
    expect(() => git(clone, 'rebase', 'origin/main')).toThrow();
    await restoreInterruptedReplay(clone);
    expect(existsSync(path.join(clone, '.git', 'rebase-merge'))).toBe(true);
  });

  it('keeps edits made after the branch was already back', async () => {
    writeFileSync(recordPath(), JSON.stringify({ branch: BRANCH, head: original }));
    writeFileSync(path.join(clone, 'first.txt'), 'edited since');
    await restoreInterruptedReplay(clone);
    expect(readFileSync(path.join(clone, 'first.txt'), 'utf8')).toBe('edited since');
    expect(existsSync(recordPath())).toBe(false);
  });
});
