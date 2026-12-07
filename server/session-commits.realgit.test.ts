/**
 * Session commits against a real temporary repository: the range is the
 * session's own work since its base, a commit's files are diffed against its
 * first parent, and a root commit against the empty tree.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  computeCommitFileDiff,
  computeCommitFiles,
  listSessionCommits,
  parseCommitLogZ,
  parseCommitSha,
  UnsafePathError,
} from './session-changes.js';
import { HostWorktreeIo } from './session-env/worktree-io.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
  }).toString();
}

describe('session commits (real git)', () => {
  let repo: string;
  let rootSha: string;
  let baseSha: string;
  let firstSha: string;
  let secondSha: string;

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'agenthub-commits-'));
    git(repo, ['-c', 'init.defaultBranch=main', 'init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'root']);
    rootSha = git(repo, ['rev-parse', 'HEAD']).trim();
    writeFileSync(path.join(repo, 'b.txt'), 'base\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'base']);
    baseSha = git(repo, ['rev-parse', 'HEAD']).trim();
    writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    writeFileSync(path.join(repo, 'new.txt'), 'x\ny\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'session work']);
    firstSha = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['rm', '-q', 'b.txt']);
    git(repo, ['commit', '-m', 'drop b']);
    secondSha = git(repo, ['rev-parse', 'HEAD']).trim();
  });

  afterAll(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it('lists only commits since the base, newest first', async () => {
    const result = await listSessionCommits({ io: new HostWorktreeIo(repo), baseBranch: baseSha });
    expect(result.baseSha).toBe(baseSha);
    expect(result.commits.map((c) => c.sha)).toEqual([secondSha, firstSha]);
    expect(result.commits[0]).toMatchObject({ subject: 'drop b', author: 'Test' });
    expect(result.commits[0].shortSha).toBe(secondSha.slice(0, result.commits[0].shortSha.length));
    expect(result.truncated).toBe(false);
  });

  it('follows a different base: the range moves with it', async () => {
    const result = await listSessionCommits({ io: new HostWorktreeIo(repo), baseBranch: rootSha });
    expect(result.commits.map((c) => c.subject)).toEqual(['drop b', 'session work', 'base']);
  });

  it('lists nothing for a folder edited in place', async () => {
    const result = await listSessionCommits({
      io: new HostWorktreeIo(repo),
      diffBase: 'working-tree',
    });
    expect(result.commits).toEqual([]);
  });

  it("lists a commit's own files with status and counts", async () => {
    const io = new HostWorktreeIo(repo);
    const first = await computeCommitFiles({ io, sha: firstSha });
    expect(first.parentSha).toBe(baseSha);
    expect(first.files).toEqual([
      { path: 'a.txt', status: 'modified', additions: 1, deletions: 0, binary: false },
      { path: 'new.txt', status: 'added', additions: 2, deletions: 0, binary: false },
    ]);
    const second = await computeCommitFiles({ io, sha: secondSha });
    expect(second.files).toEqual([
      { path: 'b.txt', status: 'deleted', additions: 0, deletions: 1, binary: false },
    ]);
  });

  it('diffs a root commit against the empty tree', async () => {
    const io = new HostWorktreeIo(repo);
    const root = await computeCommitFiles({ io, sha: rootSha });
    expect(root.parentSha).toBeNull();
    expect(root.files.map((f) => [f.path, f.status])).toEqual([['a.txt', 'added']]);
    const diff = await computeCommitFileDiff({ io, sha: rootSha, file: 'a.txt' });
    expect(diff.status).toBe('added');
    expect(diff.unifiedDiff).toContain('+one');
  });

  it("returns one file's diff inside a commit, and refuses unsafe paths", async () => {
    const io = new HostWorktreeIo(repo);
    const diff = await computeCommitFileDiff({ io, sha: firstSha, file: 'a.txt' });
    expect(diff.unifiedDiff).toContain('+two');
    expect(diff.unifiedDiff).not.toContain('new.txt');
    await expect(computeCommitFileDiff({ io, sha: firstSha, file: '../x' })).rejects.toThrow(
      UnsafePathError,
    );
  });
});

describe('renames in a commit (real git)', () => {
  let repo: string;
  let pure: string;
  let edited: string;
  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'agenthub-rename-'));
    git(repo, ['-c', 'init.defaultBranch=main', 'init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';
    writeFileSync(path.join(repo, 'old.txt'), body);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add']);
    git(repo, ['mv', 'old.txt', 'new.txt']);
    git(repo, ['commit', '-m', 'pure rename']);
    pure = git(repo, ['rev-parse', 'HEAD']).trim();
    git(repo, ['mv', 'new.txt', 'newer.txt']);
    writeFileSync(path.join(repo, 'newer.txt'), body.replace('line 3\n', 'line three\n'));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'rename with edit']);
    edited = git(repo, ['rev-parse', 'HEAD']).trim();
  });
  afterAll(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it('lists a rename with its source path', async () => {
    const files = await computeCommitFiles({ io: new HostWorktreeIo(repo), sha: edited });
    expect(files.files).toEqual([
      expect.objectContaining({ path: 'newer.txt', oldPath: 'new.txt', status: 'renamed' }),
    ]);
  });

  it('diffs a pure rename as a rename with no content lines', async () => {
    const diff = await computeCommitFileDiff({
      io: new HostWorktreeIo(repo),
      sha: pure,
      file: 'new.txt',
    });
    expect(diff.status).toBe('renamed');
    expect(diff.unifiedDiff).toContain('rename from old.txt');
    expect(diff.unifiedDiff).toContain('rename to new.txt');
    expect(diff.unifiedDiff).not.toMatch(/^\+line/m);
  });

  it('diffs a rename with edits as only the edited lines', async () => {
    const diff = await computeCommitFileDiff({
      io: new HostWorktreeIo(repo),
      sha: edited,
      file: 'newer.txt',
    });
    expect(diff.status).toBe('renamed');
    expect(diff.unifiedDiff).toContain('rename from new.txt');
    expect(diff.unifiedDiff).toContain('-line 3');
    expect(diff.unifiedDiff).toContain('+line three');
    expect(diff.unifiedDiff).not.toContain('+line 10');
  });
});

describe('commit parsing', () => {
  it('accepts only full lowercase SHAs', () => {
    expect(parseCommitSha('a'.repeat(40))).toBe('a'.repeat(40));
    expect(parseCommitSha('abc1234')).toBeNull();
    expect(parseCommitSha('HEAD')).toBeNull();
    expect(parseCommitSha('A'.repeat(40))).toBeNull();
    expect(parseCommitSha(undefined)).toBeNull();
  });

  it('parses NUL-separated log records, keeping subjects with separators intact', () => {
    const sha = 'b'.repeat(40);
    const out = `${sha}\x1fbbbbbbb\x1ffix: a | b\x1fAna\x1f2026-01-02T03:04:05+00:00\0\ngarbage\0`;
    expect(parseCommitLogZ(out)).toEqual([
      {
        sha,
        shortSha: 'bbbbbbb',
        subject: 'fix: a | b',
        author: 'Ana',
        date: '2026-01-02T03:04:05+00:00',
      },
    ]);
  });
});
