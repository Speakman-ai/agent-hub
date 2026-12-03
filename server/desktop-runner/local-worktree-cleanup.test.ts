/**
 * Removing a desktop-run session's worktree on the machine: a temp origin,
 * the user's linked clone, and session worktrees made the way a turn makes
 * them.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ensureLocalSessionWorktree,
  localSessionBranchName,
  localSessionWorktreePath,
  removeLocalSessionWorktree,
} from './local-worktree.js';

const SESSION = '1234abcd-0000-4000-8000-000000000000';
const OTHER = '9876fedc-0000-4000-8000-000000000000';
const AGENT = 'proj-dev';
const PROJECT = 'proj';
const NAME = 'session-1234abcd';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
}

function commit(dir: string, file: string, body: string) {
  writeFileSync(path.join(dir, file), body);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', `add ${file}`);
}

const hasBranch = (dir: string, branch: string) =>
  git(dir, 'branch', '--list', branch).trim().length > 0;

// A test run inside an Agent Hub session inherits that session's git guard.
const GUARD_VARS = [
  'PATH',
  'AGENT_HUB_REAL_GIT',
  'AGENT_HUB_SESSION_ID',
  'AGENT_HUB_PROTECT_SESSION_BRANCH',
  'AGENT_HUB_BLOCK_GIT_WRITES',
] as const;
const savedEnv: Record<string, string | undefined> = {};

let tmp: string;
let origin: string;
let linked: string;
let root: string;

async function makeWorktree(sessionId = SESSION): Promise<string> {
  const r = await ensureLocalSessionWorktree({
    repoDir: linked,
    rootDir: root,
    projectId: PROJECT,
    agentId: AGENT,
    sessionId,
  });
  if (r.kind !== 'worktree') throw new Error('no worktree');
  return r.path;
}

const remove = (extra: { worktreeName?: string; pushedSha?: string | null } = {}) =>
  removeLocalSessionWorktree({
    rootDir: root,
    projectId: PROJECT,
    sessionId: SESSION,
    worktreeName: extra.worktreeName ?? NAME,
    pushedSha: extra.pushedSha ?? null,
  });

beforeEach(() => {
  for (const k of GUARD_VARS) {
    savedEnv[k] = process.env[k];
    if (k !== 'PATH') delete process.env[k];
  }
  process.env.PATH = (savedEnv.PATH ?? '')
    .split(path.delimiter)
    .filter((d) => !d.endsWith(`${path.sep}spawn-guards`))
    .join(path.delimiter);
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'local-wt-clean-')));
  origin = path.join(tmp, 'origin.git');
  linked = path.join(tmp, 'linked');
  root = path.join(tmp, 'data', 'runner-worktrees');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, linked);
  git(linked, 'checkout', '-q', '-b', 'main');
  writeFileSync(path.join(linked, '.gitignore'), 'node_modules\n');
  git(linked, 'add', '.gitignore');
  git(linked, 'commit', '-q', '-m', 'ignore');
  git(linked, 'push', '-q', 'origin', 'main');
});

afterEach(() => {
  for (const k of GUARD_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('removeLocalSessionWorktree', () => {
  it('removes a clean worktree and its branch, keeping ignored files out of the check', async () => {
    const wt = await makeWorktree();
    const other = await makeWorktree(OTHER);
    mkdirSync(path.join(wt, 'node_modules'));
    writeFileSync(path.join(wt, 'node_modules', 'x.js'), '1');
    const branch = localSessionBranchName(AGENT, SESSION);

    const r = await remove();

    expect(r).toEqual({ outcome: 'removed', branch, branchKept: null });
    expect(existsSync(wt)).toBe(false);
    expect(hasBranch(linked, branch)).toBe(false);
    expect(git(linked, 'worktree', 'list')).not.toContain(NAME);
    // The linked checkout and the other session are untouched.
    expect(git(linked, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(existsSync(path.join(linked, '.gitignore'))).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(hasBranch(linked, localSessionBranchName(AGENT, OTHER))).toBe(true);
  });

  it('keeps a folder with uncommitted or untracked files, and prunes nothing', async () => {
    const wt = await makeWorktree();
    writeFileSync(path.join(wt, 'notes.txt'), 'wip');

    const r = await remove();

    expect(r).toEqual({
      outcome: 'kept-dirty',
      changed: 1,
      branch: localSessionBranchName(AGENT, SESSION),
    });
    expect(existsSync(path.join(wt, 'notes.txt'))).toBe(true);
    expect(git(linked, 'worktree', 'list')).toContain(NAME);
  });

  it('keeps the branch when it has commits on no remote', async () => {
    const wt = await makeWorktree();
    commit(wt, 'work.txt', 'done');
    const branch = localSessionBranchName(AGENT, SESSION);

    const r = await remove();

    expect(r).toEqual({
      outcome: 'removed',
      branch,
      branchKept: { reason: 'unpushed', commits: 1 },
    });
    expect(existsSync(wt)).toBe(false);
    expect(hasBranch(linked, branch)).toBe(true);
  });

  it('deletes the branch after a hand-off when nothing is past the adopted commit', async () => {
    const wt = await makeWorktree();
    commit(wt, 'work.txt', 'done');
    const head = git(wt, 'rev-parse', 'HEAD');
    const branch = localSessionBranchName(AGENT, SESSION);

    const r = await remove({ pushedSha: head });

    expect(r).toEqual({ outcome: 'removed', branch, branchKept: null });
    expect(hasBranch(linked, branch)).toBe(false);
  });

  it('keeps the branch when it moved past the adopted commit', async () => {
    const wt = await makeWorktree();
    commit(wt, 'work.txt', 'done');
    const adopted = git(wt, 'rev-parse', 'HEAD');
    commit(wt, 'more.txt', 'later');

    const r = await remove({ pushedSha: adopted });

    expect(r).toMatchObject({ outcome: 'removed', branchKept: { reason: 'unpushed', commits: 1 } });
  });

  it('keeps the branch when its commit is only on a remote other than origin', async () => {
    const wt = await makeWorktree();
    commit(wt, 'work.txt', 'done');
    const fork = path.join(tmp, 'fork.git');
    git(tmp, 'init', '-q', '--bare', '-b', 'main', fork);
    git(linked, 'remote', 'add', 'fork', fork);
    const branch = localSessionBranchName(AGENT, SESSION);
    git(wt, 'push', '-q', 'fork', branch);
    expect(git(linked, 'branch', '-r', '--contains', branch)).toContain('fork/');

    const r = await remove();

    expect(r).toEqual({
      outcome: 'removed',
      branch,
      branchKept: { reason: 'unpushed', commits: 1 },
    });
    expect(hasBranch(linked, branch)).toBe(true);
  });

  it('keeps a detached worktree whose commits are on no branch and not on origin', async () => {
    const wt = await makeWorktree();
    git(wt, 'switch', '-q', '--detach');
    commit(wt, 'loose.txt', 'only here');
    const loose = git(wt, 'rev-parse', 'HEAD');

    const r = await remove();

    expect(r).toEqual({ outcome: 'kept-detached', commits: 1 });
    expect(existsSync(wt)).toBe(true);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(loose);
  });

  it('removes a detached worktree whose HEAD is already on origin', async () => {
    const wt = await makeWorktree();
    git(wt, 'switch', '-q', '--detach');

    expect(await remove()).toEqual({ outcome: 'removed', branch: null, branchKept: null });
    expect(existsSync(wt)).toBe(false);
  });

  it('never deletes a branch the worktree was switched to', async () => {
    const wt = await makeWorktree();
    git(wt, 'switch', '-q', '-c', 'feature/x');

    const r = await remove();

    expect(r).toEqual({
      outcome: 'removed',
      branch: 'feature/x',
      branchKept: { reason: 'not-session-branch' },
    });
    expect(hasBranch(linked, 'feature/x')).toBe(true);
  });

  it('refuses a crafted worktree name and touches nothing', async () => {
    const wt = await makeWorktree();
    for (const worktreeName of ['../linked', 'session-9876fedc', 'session-1234abcd/..', 'linked']) {
      expect(await remove({ worktreeName })).toMatchObject({ outcome: 'refused' });
    }
    expect(existsSync(wt)).toBe(true);
    expect(existsSync(linked)).toBe(true);
  });

  it('refuses a session folder that is a symlink or a repository of its own', async () => {
    const wtPath = localSessionWorktreePath(root, PROJECT, SESSION);
    mkdirSync(path.dirname(wtPath), { recursive: true });
    symlinkSync(linked, wtPath);
    expect(await remove()).toMatchObject({ outcome: 'refused' });
    expect(existsSync(path.join(linked, '.gitignore'))).toBe(true);

    rmSync(wtPath);
    git(tmp, 'clone', '-q', origin, wtPath);
    expect(await remove()).toMatchObject({ outcome: 'refused' });
    expect(existsSync(wtPath)).toBe(true);
  });

  it('asks to proceed only after its checks pass, and removes nothing on no', async () => {
    const wt = await makeWorktree();
    const confirm = vi.fn(async () => false);
    writeFileSync(path.join(wt, 'notes.txt'), 'wip');
    const dirty = await removeLocalSessionWorktree({
      rootDir: root,
      projectId: PROJECT,
      sessionId: SESSION,
      worktreeName: NAME,
      confirm,
    });
    expect(dirty).toMatchObject({ outcome: 'kept-dirty' });
    expect(confirm).not.toHaveBeenCalled();

    rmSync(path.join(wt, 'notes.txt'));
    const r = await removeLocalSessionWorktree({
      rootDir: root,
      projectId: PROJECT,
      sessionId: SESSION,
      worktreeName: NAME,
      confirm,
    });
    expect(r).toEqual({ outcome: 'cancelled' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(existsSync(wt)).toBe(true);
    expect(hasBranch(linked, localSessionBranchName(AGENT, SESSION))).toBe(true);
  });

  it('throws, rather than refusing, when git cannot read the worktree', async () => {
    const wt = await makeWorktree();
    // The worktree's git dir pointer is broken: git fails on every command.
    writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(tmp, 'gone')}\n`);
    await expect(remove()).rejects.toThrow();
    expect(existsSync(wt)).toBe(true);
  });

  it('answers missing when there is no worktree', async () => {
    expect(await remove()).toEqual({ outcome: 'missing' });
  });
});
