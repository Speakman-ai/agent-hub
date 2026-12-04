import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectWorkingTreeReviewDiff, WorkingTreeDiffError } from './working-tree-diff.js';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  // `git status` would otherwise refresh the index stat cache and change its bytes.
  GIT_OPTIONAL_LOCKS: '0',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
}

let root: string;
let origin: string;
let work: string;

function write(rel: string, text: string): void {
  writeFileSync(path.join(work, rel), text);
}

function repoState() {
  const index = readFileSync(path.join(work, '.git', 'index'));
  return {
    index: createHash('sha256').update(index).digest('hex'),
    head: git(work, 'rev-parse', 'HEAD'),
    branch: git(work, 'rev-parse', '--abbrev-ref', 'HEAD'),
    stash: git(work, 'stash', 'list'),
    status: git(work, 'status', '--porcelain'),
    refs: git(
      work,
      'for-each-ref',
      '--format=%(refname) %(objectname)',
      'refs/heads',
      'refs/stash',
    ),
  };
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'odr-diff-'));
  origin = path.join(root, 'origin');
  work = path.join(root, 'work');
  git(root, 'init', '-q', '-b', 'main', origin);
  writeFileSync(path.join(origin, '.gitignore'), 'secret.env\n');
  writeFileSync(path.join(origin, 'base.txt'), 'one\ntwo\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'base');
  git(root, 'clone', '-q', origin, work);
  git(work, 'checkout', '-q', '-b', 'feature');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('collectWorkingTreeReviewDiff', () => {
  it('includes committed, staged, unstaged and untracked work but not ignored files', async () => {
    write('committed.txt', 'c\n');
    git(work, 'add', 'committed.txt');
    git(work, 'commit', '-q', '-m', 'committed');
    write('staged.txt', 's\n');
    git(work, 'add', 'staged.txt');
    write('base.txt', 'one\nTWO\n');
    write('untracked.txt', 'u\n');
    write('secret.env', 'TOKEN=x\n');

    const before = repoState();
    const diff = await collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'main' });
    const after = repoState();

    expect(diff.noChanges).toBe(false);
    expect(diff.changedFiles.sort()).toEqual(
      ['base.txt', 'committed.txt', 'staged.txt', 'untracked.txt'].sort(),
    );
    expect(diff.unifiedDiff).toContain('+TWO');
    expect(diff.unifiedDiff).not.toContain('TOKEN=x');
    expect(diff.baseSha).toBe(git(work, 'rev-parse', 'origin/main'));
    // The snapshot is a real commit whose parent is HEAD, on no ref.
    expect(git(work, 'rev-parse', `${diff.headSha}^`)).toBe(before.head);
    expect(git(work, 'show', `${diff.headSha}:untracked.txt`)).toBe('u');
    // Index, HEAD, branch, branches and stash untouched.
    expect(after).toEqual(before);
  });

  it('reports no changes when the working tree matches the base', async () => {
    const diff = await collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'main' });
    expect(diff.noChanges).toBe(true);
    expect(diff.changedFiles).toEqual([]);
  });

  it('ignores commits that landed on the base after the session branched', async () => {
    // Another commit on origin/main the session does not have.
    writeFileSync(path.join(origin, 'upstream.txt'), 'x\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'upstream');
    write('mine.txt', 'm\n');

    const diff = await collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'main' });
    expect(diff.changedFiles).toEqual(['mine.txt']);
    // The base was fetched into the remote-tracking ref only.
    expect(git(work, 'rev-parse', 'origin/main')).toBe(git(origin, 'rev-parse', 'HEAD'));
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature');
  });

  it('notes when origin cannot be fetched and compares with the last fetched copy', async () => {
    git(work, 'remote', 'set-url', 'origin', path.join(root, 'missing'));
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'main' });
    expect(diff.changedFiles).toEqual(['mine.txt']);
    expect(diff.baseNote).toMatch(/Could not fetch main/);
  });

  it('refuses a folder that is not a git repository', async () => {
    const plain = mkdtempSync(path.join(root, 'plain-'));
    await expect(
      collectWorkingTreeReviewDiff({ folder: plain, baseBranch: 'main' }),
    ).rejects.toBeInstanceOf(WorkingTreeDiffError);
  });
});

describe('collectWorkingTreeReviewDiff racy edits', () => {
  it('includes a same-size edit made in the same second the index was written', async () => {
    // Rewrite a tracked file with same-size content and the index's own mtime,
    // so only git's racy-clean check can tell it changed.
    const file = path.join(work, 'base.txt');
    const indexPath = path.join(work, '.git', 'index');
    writeFileSync(file, 'one\nTWO\n');
    const stamp = statSync(indexPath).mtime;
    utimesSync(file, stamp, stamp);
    const diff = await collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'main' });
    expect(diff.changedFiles).toEqual(['base.txt']);
    expect(diff.unifiedDiff).toContain('+TWO');
  });
});
