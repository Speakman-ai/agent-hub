import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalFinalizeGitError, runLocalFinalizeGit } from './local-finalize-git.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

let root: string;
let origin: string;
/** Where the base branch gets new commits (origin itself). */
let other: string;
let work: string;

function commit(cwd: string, file: string, content: string, msg: string) {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'local-finalize-git-'));
  // A plain repo as origin: the base moves by committing in it directly.
  origin = path.join(root, 'origin');
  other = origin;
  work = path.join(root, 'work');
  git(root, 'init', '-q', '-b', 'main', origin);
  commit(other, 'a.txt', 'one\n', 'base');
  git(root, 'clone', '-q', origin, work);
  git(work, 'checkout', '-q', '-b', 'feature');
  commit(work, 'b.txt', 'feature\n', 'feature work');
  // The rebase writes commits with the process identity.
  vi.stubEnv('GIT_COMMITTER_NAME', 't');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 't@t');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('runLocalFinalizeGit', () => {
  it('reads the branch, head and dirty tracked files without changing anything', async () => {
    writeFileSync(path.join(work, 'b.txt'), 'edited\n');
    writeFileSync(path.join(work, 'untracked.txt'), 'x\n');
    const state = await runLocalFinalizeGit({ folder: work, op: 'status', baseBranch: 'main' });
    expect(state.branch).toBe('feature');
    expect(state.headSha).toBe(git(work, 'rev-parse', 'HEAD'));
    expect(state.dirtyFiles).toEqual(['b.txt']);
  });

  it('reports up to date when the base has not moved', async () => {
    const before = git(work, 'rev-parse', 'HEAD');
    const state = await runLocalFinalizeGit({ folder: work, op: 'rebase', baseBranch: 'main' });
    expect(state.rebase).toBe('up_to_date');
    expect(state.headSha).toBe(before);
  });

  it('rebases onto a moved base', async () => {
    commit(other, 'c.txt', 'base moved\n', 'base moved');
    const before = git(work, 'rev-parse', 'HEAD');
    const state = await runLocalFinalizeGit({ folder: work, op: 'rebase', baseBranch: 'main' });
    expect(state.rebase).toBe('rebased');
    expect(state.headSha).not.toBe(before);
    expect(git(work, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD')).toBe('');
  });

  it('aborts a conflicting rebase and leaves the branch as it was', async () => {
    commit(other, 'b.txt', 'base side\n', 'conflicting');
    const before = git(work, 'rev-parse', 'HEAD');
    const state = await runLocalFinalizeGit({ folder: work, op: 'rebase', baseBranch: 'main' });
    expect(state.rebase).toBe('conflict');
    expect(state.conflictFiles).toEqual(['b.txt']);
    expect(state.headSha).toBe(before);
    expect(state.branch).toBe('feature');
    expect(git(work, 'status', '--porcelain')).toBe('');
  });

  it('refuses to rebase once another branch is checked out, rewriting nothing', async () => {
    const pre = await runLocalFinalizeGit({
      folder: work,
      op: 'status',
      baseBranch: 'main',
      expectedBranch: 'feature',
    });
    expect(pre.branch).toBe('feature');
    // The user switches branches while Finalize reviews; the base moves too.
    git(work, 'checkout', '-q', '-b', 'other');
    commit(work, 'o.txt', 'other\n', 'other work');
    commit(other, 'c.txt', 'base moved\n', 'base moved');
    const before = git(work, 'rev-parse', 'HEAD');
    await expect(
      runLocalFinalizeGit({
        folder: work,
        op: 'rebase',
        baseBranch: 'main',
        expectedBranch: 'feature',
      }),
    ).rejects.toMatchObject({ code: 'wrong_branch', state: { branch: 'other' } });
    expect(git(work, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(work, 'symbolic-ref', '--short', 'HEAD')).toBe('other');
    await expect(
      runLocalFinalizeGit({
        folder: work,
        op: 'status',
        baseBranch: 'main',
        expectedBranch: 'feature',
      }),
    ).rejects.toMatchObject({ code: 'wrong_branch' });
  });

  it('refuses to rebase a dirty worktree and never stashes it', async () => {
    writeFileSync(path.join(work, 'b.txt'), 'edited\n');
    await expect(
      runLocalFinalizeGit({ folder: work, op: 'rebase', baseBranch: 'main' }),
    ).rejects.toMatchObject({ code: 'dirty', state: { dirtyFiles: ['b.txt'] } });
    expect(git(work, 'stash', 'list')).toBe('');
  });

  it('reports the overlap with the base on a dirty refusal when asked', async () => {
    commit(other, 'b.txt', 'base edit\n', 'base touches b');
    commit(other, 'c.txt', 'c\n', 'base adds c');
    writeFileSync(path.join(work, 'a.txt'), 'uncommitted\n');
    const err = await runLocalFinalizeGit({
      folder: work,
      op: 'rebase',
      baseBranch: 'main',
      changedFiles: true,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalFinalizeGitError);
    // b.txt is committed on the branch, c.txt only on the base, a.txt only dirty here.
    expect((err as LocalFinalizeGitError).state?.overlapFiles).toEqual(['b.txt']);
    expect(git(work, 'status', '--porcelain')).toBe('M a.txt');
  });

  it('reports no overlap when the dirty session and the base touch different files', async () => {
    commit(other, 'c.txt', 'c\n', 'base adds c');
    writeFileSync(path.join(work, 'b.txt'), 'edited\n');
    const err = await runLocalFinalizeGit({
      folder: work,
      op: 'rebase',
      baseBranch: 'main',
      changedFiles: true,
    }).catch((e: unknown) => e);
    expect((err as LocalFinalizeGitError).state?.overlapFiles).toEqual([]);
  });

  it('leaves the overlap out of a dirty refusal unless asked', async () => {
    commit(other, 'b.txt', 'base edit\n', 'base touches b');
    writeFileSync(path.join(work, 'b.txt'), 'edited\n');
    const err = await runLocalFinalizeGit({ folder: work, op: 'rebase', baseBranch: 'main' }).catch(
      (e: unknown) => e,
    );
    expect((err as LocalFinalizeGitError).state?.overlapFiles).toBeUndefined();
  });

  it('refuses a fetch that fails', async () => {
    git(work, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
    const err = await runLocalFinalizeGit({
      folder: work,
      op: 'rebase',
      baseBranch: 'main',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalFinalizeGitError);
    expect((err as LocalFinalizeGitError).code).toBe('fetch_failed');
  });
});
