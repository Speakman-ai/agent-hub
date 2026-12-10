import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applySessionGitGuards } from '../finalize/spawn-ship-guards.js';
import {
  currentBranch,
  ensureLocalSessionWorktree,
  gitFailureReason,
  handoffReadiness,
  localSessionBranchName,
  localSessionWorktreePath,
  MovedBranchMissingError,
} from './local-worktree.js';

const SESSION = '1234abcd-0000-4000-8000-000000000000';
const AGENT = 'proj-dev';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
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
let upstream: string;
let linked: string;
let root: string;

beforeEach(() => {
  for (const k of GUARD_VARS) {
    savedEnv[k] = process.env[k];
    if (k !== 'PATH') delete process.env[k];
  }
  process.env.PATH = (savedEnv.PATH ?? '')
    .split(path.delimiter)
    .filter((d) => !d.endsWith(`${path.sep}spawn-guards`))
    .join(path.delimiter);
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'local-wt-')));
  origin = path.join(tmp, 'origin.git');
  upstream = path.join(tmp, 'upstream');
  linked = path.join(tmp, 'linked');
  root = path.join(tmp, 'data', 'runner-worktrees');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, upstream);
  git(upstream, 'checkout', '-q', '-b', 'main');
  commit(upstream, 'a.txt', 'one');
  git(upstream, 'push', '-q', 'origin', 'main');
  git(tmp, 'clone', '-q', origin, linked);
  // Origin moves on after the user's clone, so only a fetch sees it.
  commit(upstream, 'b.txt', 'two');
  git(upstream, 'push', '-q', 'origin', 'main');
});

afterEach(() => {
  for (const k of GUARD_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

const args = (extra: Partial<Parameters<typeof ensureLocalSessionWorktree>[0]> = {}) => ({
  repoDir: linked,
  rootDir: root,
  projectId: 'proj',
  agentId: AGENT,
  sessionId: SESSION,
  ...extra,
});

describe('ensureLocalSessionWorktree', () => {
  it('cuts the session branch from the target branch the Hub names', async () => {
    git(upstream, 'checkout', '-q', '-b', 'feature/epic');
    commit(upstream, 'epic.txt', 'epic');
    git(upstream, 'push', '-q', 'origin', 'feature/epic');
    const r = await ensureLocalSessionWorktree(args({ baseBranch: 'feature/epic' }));
    expect(r).toMatchObject({ kind: 'worktree', created: true, note: null });
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(existsSync(path.join(r.path, 'epic.txt'))).toBe(true);
    expect(git(r.path, 'rev-parse', 'HEAD')).toBe(git(upstream, 'rev-parse', 'HEAD'));
  });

  it('falls back to the default branch with a note when origin lacks the target', async () => {
    const r = await ensureLocalSessionWorktree(args({ baseBranch: 'feature/missing' }));
    expect(r).toMatchObject({ kind: 'worktree', created: true });
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(r.note).toContain('feature/missing');
    expect(existsSync(path.join(r.path, 'b.txt'))).toBe(true);
  });

  it('fetches, then cuts the session branch from the updated origin default branch', async () => {
    const provision = vi.fn();
    const r = await ensureLocalSessionWorktree(args({ provisionDependencies: provision }));
    expect(r).toMatchObject({
      kind: 'worktree',
      branch: 'agent-hub/proj-dev/session-1234abcd',
      created: true,
      note: null,
    });
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(r.path).toBe(path.join(root, 'proj', 'session-1234abcd'));
    expect(existsSync(path.join(r.path, 'b.txt'))).toBe(true);
    expect(git(r.path, 'rev-parse', 'HEAD')).toBe(git(upstream, 'rev-parse', 'HEAD'));
    // The linked folder is left where the user had it.
    expect(existsSync(path.join(linked, 'b.txt'))).toBe(false);
    expect(await currentBranch(linked)).toBe('main');
    // No upstream: a bare `git push` never targets main.
    expect(() => git(r.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow();
    await vi.waitFor(() => expect(provision).toHaveBeenCalledWith(linked, r.path));
  });

  it('reuses the worktree on later calls, without fetching again', async () => {
    const first = await ensureLocalSessionWorktree(args());
    git(tmp, '-C', linked, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'));
    const again = await ensureLocalSessionWorktree(args());
    expect(again).toMatchObject({ kind: 'worktree', created: false, note: null });
    expect(again.kind === 'worktree' && again.path).toBe(first.kind === 'worktree' && first.path);
  });

  it('cuts from the local default branch and says so when the fetch fails', async () => {
    git(linked, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'));
    const r = await ensureLocalSessionWorktree(args());
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(r.branch).toBe(localSessionBranchName(AGENT, SESSION));
    expect(r.note).toMatch(/Could not fetch origin/);
    expect(r.note).toMatch(/cut from the local main/);
    expect(git(r.path, 'rev-parse', 'HEAD')).toBe(git(linked, 'rev-parse', 'main'));
  });

  it('asks origin for its default branch when origin/HEAD is unset (git init + remote add)', async () => {
    const trunkOrigin = path.join(tmp, 'trunk.git');
    const seed = path.join(tmp, 'seed');
    git(tmp, 'init', '-q', '--bare', '-b', 'trunk', trunkOrigin);
    git(tmp, 'init', '-q', '-b', 'trunk', seed);
    commit(seed, 't.txt', 'trunk');
    git(seed, 'remote', 'add', 'origin', trunkOrigin);
    git(seed, 'push', '-q', 'origin', 'trunk');
    const repo = path.join(tmp, 'by-hand');
    git(tmp, 'init', '-q', '-b', 'scratch', repo);
    git(repo, 'remote', 'add', 'origin', trunkOrigin);
    git(repo, 'fetch', '-q', 'origin');
    // The checkout sits on an unrelated branch the session must not start from.
    git(repo, 'checkout', '-q', '-b', 'unrelated-feature', 'origin/trunk');
    commit(repo, 'wip.txt', 'wip');
    expect(() => git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toThrow();

    const r = await ensureLocalSessionWorktree(args({ repoDir: repo }));
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(r.note).toBeNull();
    expect(git(r.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'origin/trunk'));
    expect(existsSync(path.join(r.path, 'wip.txt'))).toBe(false);
  });

  it("follows origin's current default branch when it changed after the clone", async () => {
    // The clone cached origin/HEAD -> main; the remote then moved its default to develop.
    git(upstream, 'checkout', '-q', '-b', 'develop');
    commit(upstream, 'dev.txt', 'develop');
    git(upstream, 'push', '-q', 'origin', 'develop');
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/develop');
    expect(git(linked, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe(
      'refs/remotes/origin/main',
    );

    const r = await ensureLocalSessionWorktree(args());
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(r.note).toBeNull();
    expect(git(r.path, 'rev-parse', 'HEAD')).toBe(git(upstream, 'rev-parse', 'develop'));
    expect(existsSync(path.join(r.path, 'dev.txt'))).toBe(true);
  });

  it('fetches the default branch even when the refspec does not cover it', async () => {
    git(upstream, 'checkout', '-q', '-b', 'develop');
    commit(upstream, 'dev.txt', 'develop');
    git(upstream, 'push', '-q', 'origin', 'develop');
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/develop');
    // As `git clone --single-branch` leaves it: only main is fetched.
    git(linked, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');

    const r = await ensureLocalSessionWorktree(args());
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(r.note).toBeNull();
    expect(git(r.path, 'rev-parse', 'HEAD')).toBe(git(upstream, 'rev-parse', 'develop'));
  });

  it('uses the cached origin/HEAD when origin cannot be reached', async () => {
    git(linked, 'checkout', '-q', '-b', 'side');
    commit(linked, 'side.txt', 'side');
    git(linked, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'));
    const r = await ensureLocalSessionWorktree(args());
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    // Cut from local main, not from the checkout's current branch.
    expect(git(r.path, 'rev-parse', 'HEAD')).toBe(git(linked, 'rev-parse', 'main'));
    expect(r.note).toMatch(/cut from the local main/);
  });

  it('still works with no origin at all', async () => {
    git(linked, 'remote', 'remove', 'origin');
    const r = await ensureLocalSessionWorktree(args());
    expect(r).toMatchObject({ kind: 'worktree', created: true });
    expect(r.kind === 'worktree' && r.note).toMatch(/Could not fetch origin/);
  });

  it('runs in place when the linked folder is not a git repo', async () => {
    const plain = path.join(tmp, 'plain');
    execFileSync('mkdir', ['-p', plain]);
    expect(await ensureLocalSessionWorktree(args({ repoDir: plain }))).toEqual({
      kind: 'in-place',
      reason: 'not-git',
    });
  });

  it('opens the worktree on the branch a session moved here on', async () => {
    git(upstream, 'checkout', '-q', '-b', 'agent-hub/proj-dev/session-hubwork');
    commit(upstream, 'hub.txt', 'from the hub');
    git(upstream, 'push', '-q', 'origin', 'agent-hub/proj-dev/session-hubwork');
    // What main's fetch on `adopt-branch` leaves: a local branch of that name.
    git(
      linked,
      'fetch',
      '-q',
      'origin',
      'refs/heads/agent-hub/proj-dev/session-hubwork:refs/heads/agent-hub/proj-dev/session-hubwork',
    );
    const r = await ensureLocalSessionWorktree(
      args({ checkoutBranch: 'agent-hub/proj-dev/session-hubwork' }),
    );
    expect(r).toMatchObject({
      kind: 'worktree',
      created: true,
      branch: 'agent-hub/proj-dev/session-hubwork',
    });
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(existsSync(path.join(r.path, 'hub.txt'))).toBe(true);
    await expect(currentBranch(r.path)).resolves.toBe('agent-hub/proj-dev/session-hubwork');
  });

  it('fetches the moved branch again from origin when the local copy was deleted', async () => {
    const moved = localSessionBranchName(AGENT, SESSION);
    git(upstream, 'checkout', '-q', '-b', moved);
    commit(upstream, 'moved.txt', 'moved work');
    git(upstream, 'push', '-q', 'origin', moved);
    const r = await ensureLocalSessionWorktree(args({ checkoutBranch: moved }));
    expect(r).toMatchObject({ kind: 'worktree', branch: moved, created: true });
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    expect(existsSync(path.join(r.path, 'moved.txt'))).toBe(true);
  });

  it('refuses instead of opening a new branch when the moved branch is nowhere', async () => {
    const moved = localSessionBranchName(AGENT, SESSION);
    await expect(ensureLocalSessionWorktree(args({ checkoutBranch: moved }))).rejects.toThrow(
      MovedBranchMissingError,
    );
    expect(existsSync(localSessionWorktreePath(root, 'proj', SESSION))).toBe(false);
    expect(() => git(linked, 'rev-parse', '--verify', `refs/heads/${moved}`)).toThrow();
  });

  it('reuse-only never cuts a new branch', async () => {
    expect(await ensureLocalSessionWorktree(args({ reuseOnly: true }))).toEqual({
      kind: 'in-place',
      reason: 'reuse-only',
    });
    expect(() =>
      git(linked, 'rev-parse', '--verify', `refs/heads/${localSessionBranchName(AGENT, SESSION)}`),
    ).toThrow();
  });

  it('re-adds a deleted worktree folder on its existing branch', async () => {
    const first = await ensureLocalSessionWorktree(args());
    if (first.kind !== 'worktree') throw new Error('expected a worktree');
    commit(first.path, 'work.txt', 'mine');
    rmSync(first.path, { recursive: true, force: true });
    const again = await ensureLocalSessionWorktree(args({ reuseOnly: true }));
    expect(again).toMatchObject({ kind: 'worktree', path: first.path, branch: first.branch });
    expect(existsSync(path.join(first.path, 'work.txt'))).toBe(true);
  });

  it('places worktrees per project with a filesystem-safe name', () => {
    expect(localSessionWorktreePath('/r', 'a/b', SESSION)).toBe(
      path.join('/r', 'a_b', 'session-1234abcd'),
    );
  });
});

describe('desktop-run worktrees have no branch guard', () => {
  it('lets the agent create and switch branches, and reports the new branch', async () => {
    const r = await ensureLocalSessionWorktree(args());
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    // The env chat.ts builds for a desktop-run turn: no Hub worktree, no guardrails.
    // test/setup.ts sets the operator override; a real session has none.
    const base: NodeJS.ProcessEnv = { ...process.env, AGENT_HUB_SESSION_ID: SESSION };
    delete base.AGENT_HUB_ALLOW_BRANCH_OPS;
    const env: NodeJS.ProcessEnv = { ...base };
    applySessionGitGuards(env, null, { noGuardrails: true });
    expect(env.AGENT_HUB_PROTECT_SESSION_BRANCH).toBeUndefined();
    // Through a shell, as the agent's Bash tool runs it, so PATH picks up the shim.
    const sh = (cmd: string, e: NodeJS.ProcessEnv) =>
      execFileSync('sh', ['-c', cmd], { cwd: r.path, env: e, stdio: 'pipe' });
    sh('git checkout -q -b my-feature', env);
    expect(await currentBranch(r.path)).toBe('my-feature');
    sh(`git switch -q ${r.branch}`, env);
    expect(await currentBranch(r.path)).toBe(r.branch);

    // A Hub worktree's guard allows branch work too, and refuses only a second worktree.
    const hubEnv: NodeJS.ProcessEnv = { ...base };
    applySessionGitGuards(hubEnv, r.path, { noGuardrails: true });
    sh('git checkout -q -b hub-feature', hubEnv);
    expect(await currentBranch(r.path)).toBe('hub-feature');
    expect(() => sh('git worktree add -q ../second', hubEnv)).toThrow(/works in one worktree/);
  });

  it('reports a detached HEAD as no branch', async () => {
    const r = await ensureLocalSessionWorktree(args());
    if (r.kind !== 'worktree') throw new Error('expected a worktree');
    git(r.path, 'checkout', '-q', '--detach');
    expect(await currentBranch(r.path)).toBeNull();
  });
});

describe('gitFailureReason', () => {
  const fail = (stderr: string) => Object.assign(new Error('Command failed'), { stderr });
  it('turns git errors into fixed reasons that name no local path', () => {
    const cases: Array<[unknown, string]> = [
      [
        fail("fatal: '/Users/alice/private/repo.git' does not appear to be a git repository"),
        'origin is missing or is not a git repository',
      ],
      [fail("fatal: No such remote 'origin'"), 'origin is missing or is not a git repository'],
      [
        fail('fatal: could not read Username for https://github.com: terminal prompts disabled'),
        'authentication failed',
      ],
      [fail('git@github.com: Permission denied (publickey).'), 'authentication failed'],
      [
        fail("fatal: unable to access 'https://x/': Could not resolve host: x"),
        'the remote is unreachable',
      ],
      [Object.assign(new Error('x'), { killed: true }), 'it timed out'],
      [fail('error: /Users/alice/repo/.git/index.lock exists'), 'git failed'],
    ];
    for (const [err, reason] of cases) {
      expect(gitFailureReason(err)).toBe(reason);
      expect(gitFailureReason(err)).not.toMatch(/\//);
    }
  });
});

describe('handoffReadiness', () => {
  it('reports untracked and modified files, a detached HEAD, then the branch and commit', async () => {
    git(linked, 'checkout', '-q', '-b', 'feat/x');
    writeFileSync(path.join(linked, 'new.txt'), 'x');
    writeFileSync(path.join(linked, 'a.txt'), 'changed');
    expect(await handoffReadiness(linked)).toEqual({ kind: 'dirty', changed: 2 });

    git(linked, 'add', '.');
    git(linked, 'commit', '-q', '-m', 'work');
    const head = git(linked, 'rev-parse', 'HEAD');
    expect(await handoffReadiness(linked)).toEqual({
      kind: 'ready',
      branch: 'feat/x',
      headSha: head,
    });

    git(linked, 'checkout', '-q', '--detach');
    expect(await handoffReadiness(linked)).toEqual({ kind: 'detached' });
  });

  it('ignores files git ignores', async () => {
    writeFileSync(path.join(linked, '.gitignore'), 'build/\n');
    git(linked, 'add', '.gitignore');
    git(linked, 'commit', '-q', '-m', 'ignore');
    mkdirSync(path.join(linked, 'build'), { recursive: true });
    writeFileSync(path.join(linked, 'build', 'out.js'), 'x');
    expect((await handoffReadiness(linked)).kind).toBe('ready');
  });
});
