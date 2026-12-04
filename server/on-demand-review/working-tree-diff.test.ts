import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectWorkingTreeReviewDiff, WorkingTreeDiffError } from './working-tree-diff.js';
import { listReviewBranches, orderReviewBranches } from './branches.js';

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

describe('collectWorkingTreeReviewDiff with a chosen base', () => {
  function originBranch(name: string, file: string) {
    git(origin, 'checkout', '-q', '-b', name);
    writeFileSync(path.join(origin, file), `${name}\n`);
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', name);
    git(origin, 'checkout', '-q', 'main');
  }

  it('compares with the freshly fetched origin copy of the branch', async () => {
    originBranch('release/2.3', 'release.txt');
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({
      folder: work,
      baseBranch: 'release/2.3',
      strictBase: true,
    });
    expect(diff.baseSource).toBe('remote');
    // Fetched into the remote-tracking ref only; no local branch appears.
    expect(git(work, 'rev-parse', 'origin/release/2.3')).toBe(
      git(origin, 'rev-parse', 'release/2.3'),
    );
    expect(git(work, 'branch', '--list', 'release/2.3')).toBe('');
    // The merge base is main's commit, so the release commit is not shown reversed.
    expect(diff.changedFiles).toEqual(['mine.txt']);
  });

  it('compares with the local branch when origin has none, and says so', async () => {
    git(work, 'branch', 'wip-experiment', 'main');
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({
      folder: work,
      baseBranch: 'wip-experiment',
      strictBase: true,
    });
    expect(diff.baseSource).toBe('local');
    expect(diff.baseNote).toMatch(/No remote has wip-experiment/);
    expect(diff.changedFiles).toEqual(['mine.txt']);
  });

  it('refuses a stale origin copy when the fetch fails, where the default falls back', async () => {
    originBranch('release/2.3', 'release.txt');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'remote', 'set-url', 'origin', path.join(root, 'missing'));
    write('mine.txt', 'm\n');
    await expect(
      collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'release/2.3', strictBase: true }),
    ).rejects.toMatchObject({
      code: 'fetch_failed',
      message: expect.stringMatching(/no up-to-date copy/),
    });
    const fallback = await collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'main' });
    expect(fallback.baseNote).toMatch(/last fetched copy/);
  });

  it('uses the local branch when origin deleted it, not the stale tracking ref', async () => {
    originBranch('old', 'old.txt');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'branch', 'old', 'main');
    git(origin, 'branch', '-q', '-D', 'old');
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({
      folder: work,
      baseBranch: 'old',
      strictBase: true,
    });
    expect(diff.baseSource).toBe('local');
    expect(diff.changedFiles).toEqual(['mine.txt']);
  });

  it('fetches a branch only another remote has, and names that remote', async () => {
    const upstream = path.join(root, 'upstream');
    git(root, 'clone', '-q', origin, upstream);
    git(upstream, 'checkout', '-q', '-b', 'release/3.0');
    writeFileSync(path.join(upstream, 'up.txt'), 'u\n');
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-q', '-m', 'up');
    git(work, 'remote', 'add', 'upstream', upstream);
    git(work, 'fetch', '-q', 'upstream');
    // A newer commit lands upstream after the last fetch.
    writeFileSync(path.join(upstream, 'up2.txt'), 'u\n');
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-q', '-m', 'up2');
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({
      folder: work,
      baseBranch: 'release/3.0',
      strictBase: true,
    });
    expect(diff).toMatchObject({ baseSource: 'remote', baseRemote: 'upstream' });
    expect(git(work, 'rev-parse', 'upstream/release/3.0')).toBe(git(upstream, 'rev-parse', 'HEAD'));
    expect(diff.changedFiles).toEqual(['mine.txt']);
    const listed = await listReviewBranches({ folder: work, query: 'release/3' });
    expect(listed).toEqual([expect.objectContaining({ name: 'release/3.0', remote: true })]);
  });

  function upstreamWith(branch: string): string {
    const upstream = path.join(root, 'upstream');
    git(root, 'clone', '-q', origin, upstream);
    git(upstream, 'checkout', '-q', '-b', branch);
    writeFileSync(path.join(upstream, 'up.txt'), 'u\n');
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-q', '-m', 'up');
    git(work, 'remote', 'add', 'upstream', upstream);
    return upstream;
  }

  it('asks the next remote when origin does not have a never-fetched branch', async () => {
    const upstream = upstreamWith('release/4.0');
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({
      folder: work,
      baseBranch: 'release/4.0',
      strictBase: true,
    });
    expect(diff).toMatchObject({ baseSource: 'remote', baseRemote: 'upstream' });
    expect(git(work, 'rev-parse', 'upstream/release/4.0')).toBe(git(upstream, 'rev-parse', 'HEAD'));
    expect(diff.changedFiles).toEqual(['mine.txt']);
  });

  it('asks origin first even when only upstream was fetched before', async () => {
    const upstream = upstreamWith('release/7.0');
    git(work, 'fetch', '-q', 'upstream');
    // origin has its own, different release/7.0 that this clone never fetched.
    originBranch('release/7.0', 'origin-only.txt');
    expect(git(work, 'for-each-ref', 'refs/remotes/origin/release/7.0')).toBe('');
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({
      folder: work,
      baseBranch: 'release/7.0',
      strictBase: true,
    });
    expect(diff).toMatchObject({ baseSource: 'remote', baseRemote: 'origin' });
    const originTip = git(origin, 'rev-parse', 'release/7.0');
    expect(originTip).not.toBe(git(upstream, 'rev-parse', 'release/7.0'));
    expect(git(work, 'rev-parse', 'origin/release/7.0')).toBe(originTip);
    expect(diff.changedFiles).toEqual(['mine.txt']);
  });

  it('skips a stale origin copy of a branch origin deleted and uses upstream', async () => {
    originBranch('release/5.0', 'five.txt');
    git(work, 'fetch', '-q', 'origin');
    git(origin, 'branch', '-q', '-D', 'release/5.0');
    const upstream = upstreamWith('release/5.0');
    write('mine.txt', 'm\n');
    const diff = await collectWorkingTreeReviewDiff({
      folder: work,
      baseBranch: 'release/5.0',
      strictBase: true,
    });
    expect(diff).toMatchObject({ baseSource: 'remote', baseRemote: 'upstream' });
    expect(git(work, 'rev-parse', 'upstream/release/5.0')).toBe(git(upstream, 'rev-parse', 'HEAD'));
    expect(diff.changedFiles).toEqual(['mine.txt']);
  });

  it('lists the remotes that have each branch, origin first', async () => {
    upstreamWith('release/6.0');
    git(work, 'fetch', '-q', 'upstream');
    const all = await listReviewBranches({ folder: work });
    const byName = Object.fromEntries(all.map((b) => [b.name, b]));
    expect(byName.main.remotes).toEqual(['origin', 'upstream']);
    expect(byName['release/6.0']).toMatchObject({ remote: true, remotes: ['upstream'] });
    expect(byName.feature).toMatchObject({ local: true, remote: false, remotes: [] });
  });

  it('refuses a branch that exists nowhere', async () => {
    await expect(
      collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'nope', strictBase: true }),
    ).rejects.toMatchObject({
      code: 'no_base',
      message: expect.stringMatching(/no branch named nope/),
    });
    // The default path keeps falling back instead.
    const fallback = await collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'nope' });
    expect(fallback.baseSource).toBe('none');
  });

  it("refuses the session's own branch", async () => {
    await expect(
      collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'feature', strictBase: true }),
    ).rejects.toMatchObject({ code: 'same_branch' });
  });

  it('refuses a branch with no common history', async () => {
    git(work, 'checkout', '-q', '--orphan', 'island');
    git(work, 'rm', '-rqf', '.');
    write('island.txt', 'i\n');
    git(work, 'add', 'island.txt');
    git(work, 'commit', '-q', '-m', 'island');
    git(work, 'checkout', '-q', 'feature');
    await expect(
      collectWorkingTreeReviewDiff({ folder: work, baseBranch: 'island', strictBase: true }),
    ).rejects.toMatchObject({ code: 'no_merge_base' });
  });

  it('passes a hostile-looking name to git as an argument, never as an option', async () => {
    const calls: string[][] = [];
    const runGit = async (args: string[], opts: { cwd: string }) => {
      calls.push(args);
      return {
        stdout: execFileSync('git', args, { cwd: opts.cwd, env: ENV, encoding: 'utf8' }),
        stderr: '',
      };
    };
    await collectWorkingTreeReviewDiff(
      { folder: work, baseBranch: 'release/2.3', strictBase: true },
      runGit as never,
    ).catch(() => undefined);
    for (const args of calls) {
      expect(args.filter((a) => a.includes('release/2.3')).every((a) => !a.startsWith('-'))).toBe(
        true,
      );
    }
  });
});

describe('listReviewBranches', () => {
  it('lists local and origin branches once each, newest first, with search and no paths', async () => {
    git(origin, 'checkout', '-q', '-b', 'release/2.3');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'r');
    git(origin, 'checkout', '-q', 'main');
    git(work, 'fetch', '-q', 'origin');
    git(work, 'branch', 'wip');
    const all = await listReviewBranches({ folder: work });
    const byName = Object.fromEntries(all.map((b) => [b.name, b]));
    expect(Object.keys(byName).sort()).toEqual(['feature', 'main', 'release/2.3', 'wip']);
    expect(byName.main).toMatchObject({ local: true, remote: true });
    expect(byName['release/2.3']).toMatchObject({ local: false, remote: true });
    expect(byName.wip).toMatchObject({ local: true, remote: false });
    expect(JSON.stringify(all)).not.toContain(root);
    expect((await listReviewBranches({ folder: work, query: 'REL' })).map((b) => b.name)).toEqual([
      'release/2.3',
    ]);
  });
});

describe('orderReviewBranches', () => {
  const refs = Array.from({ length: 80 }, (_, i) => ({
    name: `b${i}`,
    local: true,
    remote: false,
    committedAt: 1000 - i,
  }));

  it('puts the remembered choice, then recent ones, then newest commits; caps the list', () => {
    const out = orderReviewBranches(refs, {
      defaultBranch: 'b5',
      remembered: 'b70',
      recent: ['b70', 'b60', 'b65'],
    });
    expect(out).toHaveLength(50);
    expect(out.slice(0, 4).map((b) => b.name)).toEqual(['b70', 'b60', 'b65', 'b0']);
    expect(out.find((b) => b.name === 'b5')?.isDefault).toBe(true);
    expect(out[0]).toMatchObject({ remembered: true, recent: true });
  });

  it('filters by search and keeps a remembered branch the machine did not list', () => {
    const out = orderReviewBranches(refs, {
      defaultBranch: 'main',
      remembered: 'release/9',
      recent: [],
      query: 'release',
      limit: 5,
    });
    expect(out.map((b) => b.name)).toEqual(['release/9']);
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
