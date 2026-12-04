import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { gitHeadPath, parseHead, readBranch, watchBranch } from './branch.js';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'ah-branch-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('parseHead', () => {
  it('reads a branch ref, a detached commit, and nothing else', () => {
    expect(parseHead('ref: refs/heads/agent-hub/dev/session-1\n')).toBe('agent-hub/dev/session-1');
    expect(parseHead(`${'a1b2c3d'.padEnd(40, '0')}\n`)).toBe('a1b2c3d');
    expect(parseHead('garbage')).toBeNull();
  });
});

describe('gitHeadPath', () => {
  it('follows a worktree .git file to its HEAD', () => {
    const gitdir = path.join(tmp, 'repo', '.git', 'worktrees', 'wt');
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(path.join(gitdir, 'HEAD'), 'ref: refs/heads/feature\n');
    const wt = path.join(tmp, 'wt');
    mkdirSync(wt);
    writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdir}\n`);
    expect(gitHeadPath(wt)).toBe(path.join(gitdir, 'HEAD'));
    expect(readBranch(gitHeadPath(wt))).toBe('feature');
  });

  it('uses .git/HEAD in a normal checkout and null outside a repo', () => {
    mkdirSync(path.join(tmp, '.git'));
    expect(gitHeadPath(tmp)).toBe(path.join(tmp, '.git', 'HEAD'));
    expect(gitHeadPath(path.join(tmp, 'nope'))).toBeNull();
  });
});

describe('watchBranch', () => {
  it('reports a branch switch', async () => {
    mkdirSync(path.join(tmp, '.git'));
    const head = path.join(tmp, '.git', 'HEAD');
    writeFileSync(head, 'ref: refs/heads/main\n');
    const seen: Array<string | null> = [];
    const watch = watchBranch(tmp, (b) => seen.push(b), 10);
    try {
      expect(watch.current()).toBe('main');
      // A different size guarantees the stat change even within the mtime resolution.
      writeFileSync(head, 'ref: refs/heads/feature/longer-name\n');
      await vi.waitFor(() => expect(seen).toEqual(['feature/longer-name']), { timeout: 2_000 });
      expect(watch.current()).toBe('feature/longer-name');
    } finally {
      watch.dispose();
    }
  });

  it('shows no branch outside a repository, then picks up a repository created later', async () => {
    const seen: Array<string | null> = [];
    const watch = watchBranch(tmp, (b) => seen.push(b), 10);
    try {
      expect(watch.current()).toBeNull();
      mkdirSync(path.join(tmp, '.git'));
      writeFileSync(path.join(tmp, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      await vi.waitFor(() => expect(seen).toEqual(['main']), { timeout: 2_000 });
      expect(watch.current()).toBe('main');
    } finally {
      watch.dispose();
    }
  });
});
