/**
 * A failed `git rev-parse` is not proof that a directory holds no repository.
 * When the host ran out of processes, every probe failed, and the self-heal
 * deleted healthy project checkouts in order to clone them again.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import type { MessageRow, SessionRow, Stmts } from './types.js';
import { classifyWorktreeFailure } from './worktree-failure-cause.js';
import { handleWorktreeFailure } from './worktree-failure.js';
import type { BaseBranchAdvancedInfo } from './worktree.js';

vi.mock('./config.js', () => ({
  default: { defaultCwd: '/tmp' },
}));

// Session clones go under ~/.agent-hub/workspaces, resolved when the module
// loads. Keep them out of the real one.
const home = mkdtempSync(path.join(os.tmpdir(), 'git-probe-home-'));
const originalHome = process.env.HOME;
process.env.HOME = home;

const {
  GitProbeError,
  HostExhaustedError,
  ensureProjectCwdFromHostedRepo,
  ensureProjectRepoCloned,
  ensureSessionWorkspace,
  getOrCreateProcessWorktree,
  isGitRepo,
  probeGitRepo,
  switchSessionWorkspaceBranch,
  __test,
  SESSION_DEPENDENCY_INSTALL_FAILURE_MARKER,
  WORKSPACES_ROOT,
} = await import('./worktree.js');
const { configureWorkspaceOwnership } = await import('./workspace-ownership.js');
// The clones these tests make are this Hub's own.
configureWorkspaceOwnership({ hubId: () => 'this-hub', ownsSession: () => true });

afterAll(() => {
  process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const REPO_URL = 'https://github.com/owner/repo.git';

let tmp = '';
let bare = '';
let checkout = '';
let originalPath: string | undefined;

/** Put a `git` that fails the given way first on PATH. */
function breakGit(body: string): void {
  const bin = path.join(tmp, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${body}\n`);
  chmodSync(path.join(bin, 'git'), 0o755);
  process.env.PATH = `${bin}:${originalPath}`;
}

const OUT_OF_PROCESSES = 'echo "git: 1: Cannot fork" >&2; exit 2';

/** Real git, except that commands matching the shell pattern cannot start. */
function cannotFork(pattern: string): string {
  return `case " $* " in ${pattern}) echo "error: cannot fork() for child: Resource temporarily unavailable" >&2; exit 128;; esac
PATH="${originalPath}" exec git "$@"`;
}

const DUBIOUS_OWNER = 'echo "fatal: detected dubious ownership in repository" >&2; exit 128';

function expectCheckoutIntact(): void {
  expect(existsSync(path.join(checkout, '.git', 'HEAD'))).toBe(true);
  expect(readFileSync(path.join(checkout, 'uncommitted.txt'), 'utf8')).toBe('work\n');
}

/** One report, of a kind that never disables the worktree. */
function expectOnlyTransientReport(onFailure: ReturnType<typeof vi.fn>): void {
  expect(onFailure).toHaveBeenCalledOnce();
  expect(classifyWorktreeFailure(onFailure.mock.calls[0][1]).transient).toBe(true);
}

beforeEach(() => {
  originalPath = process.env.PATH;
  tmp = mkdtempSync(path.join(os.tmpdir(), 'git-probe-'));
  const seed = path.join(tmp, 'seed');
  bare = path.join(tmp, 'hosted.git');
  checkout = path.join(tmp, 'checkout');
  const git = (args: string[], cwd = tmp) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(['init', '--quiet', '--initial-branch=main', seed]);
  writeFileSync(path.join(seed, 'README.md'), 'hello\n');
  git(['add', '.'], seed);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init'], seed);
  git(['clone', '--quiet', '--bare', seed, bare]);
  git(['clone', '--quiet', bare, checkout]);
  writeFileSync(path.join(checkout, 'uncommitted.txt'), 'work\n');
});

afterEach(() => {
  process.env.PATH = originalPath;
  rmSync(tmp, { recursive: true, force: true });
});

describe('probeGitRepo', () => {
  it('answers from git when git can run', async () => {
    const plain = path.join(tmp, 'plain');
    mkdirSync(plain);
    expect(await probeGitRepo(checkout)).toBe(true);
    expect(await probeGitRepo(plain)).toBe(false);
  });

  it.each([
    ['out of processes', OUT_OF_PROCESSES],
    ['killed', 'kill -9 $$'],
    ['refused directory', DUBIOUS_OWNER],
  ])('throws instead of answering when git failed: %s', async (_label, body) => {
    breakGit(body);
    const err = await probeGitRepo(checkout).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitProbeError);
    expect(await isGitRepo(checkout)).toBe(false);
  });
});

describe('project checkout self-heal', () => {
  it.each([
    ['out of processes', OUT_OF_PROCESSES],
    ['refused directory', DUBIOUS_OWNER],
  ])('never deletes the checkout when git failed: %s', async (_label, body) => {
    breakGit(body);
    await expect(ensureProjectCwdFromHostedRepo(checkout, bare)).rejects.toThrow(GitProbeError);
    await expect(ensureProjectRepoCloned(checkout, REPO_URL)).rejects.toThrow(GitProbeError);
    expectCheckoutIntact();
  });

  it('still replaces a directory git says is not a repo', async () => {
    rmSync(path.join(checkout, '.git'), { recursive: true });
    expect(await ensureProjectCwdFromHostedRepo(checkout, bare)).toBe(true);
    expect(await probeGitRepo(checkout)).toBe(true);
  });
});

describe('sessions while the host cannot run git', () => {
  const session = { id: 'aaaaaaaa-1111', use_worktree: 1 } as unknown as SessionRow;

  function ensure(onFailure: () => void, hosted: string | null): Promise<string> {
    return ensureSessionWorkspace(
      session,
      checkout,
      'agent',
      vi.fn(),
      null,
      onFailure,
      null,
      null,
      'proj',
      undefined,
      null,
      hosted,
    );
  }

  it.each([
    ['hosted project', true],
    ['project without a clone source', false],
  ])('fails the turn without giving up the worktree: %s', async (_label, hosted) => {
    breakGit(OUT_OF_PROCESSES);
    const onFailure = vi.fn();
    await expect(ensure(onFailure, hosted ? bare : null)).rejects.toThrow(HostExhaustedError);
    expectOnlyTransientReport(onFailure);
    expectCheckoutIntact();
  });

  it('reports a lasting refusal through onFailure', async () => {
    breakGit(DUBIOUS_OWNER);
    const onFailure = vi.fn();
    expect(await ensure(onFailure, bare)).toBe(checkout);
    expect(onFailure).toHaveBeenCalledOnce();
    expectCheckoutIntact();
  });

  it('reports a project folder that is not a repo through onFailure', async () => {
    rmSync(path.join(checkout, '.git'), { recursive: true });
    const onFailure = vi.fn();
    expect(await ensure(onFailure, null)).toBe(checkout);
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it('does not run a background process in the shared checkout', async () => {
    breakGit(OUT_OF_PROCESSES);
    await expect(
      getOrCreateProcessWorktree(checkout, 'bg', null, null, null, 'proj', null, bare),
    ).rejects.toThrow(HostExhaustedError);
    expectCheckoutIntact();
  });
});

describe('host exhaustion after a successful probe', () => {
  let session: SessionRow;
  let persist: ReturnType<typeof vi.fn<(dir: string, branch: string, id: string) => void>>;
  let onFailure: ReturnType<typeof vi.fn<(id: string, message: string, kept?: string) => void>>;
  let run = 0;

  beforeEach(() => {
    run += 1;
    session = {
      id: `bbbbbb${String(run).padStart(2, '0')}-1111`,
      use_worktree: 1,
    } as unknown as SessionRow;
    persist = vi.fn();
    onFailure = vi.fn();
  });

  const ensure = (opts: { hosted?: boolean; repoUrl?: string } = {}) =>
    ensureSessionWorkspace(
      session,
      checkout,
      'agent',
      persist,
      null,
      onFailure,
      null,
      opts.repoUrl ?? null,
      'proj',
      undefined,
      null,
      opts.hosted === false ? null : bare,
    );

  const branchOf = (dir: string) =>
    execFileSync('git', ['branch', '--show-current'], { cwd: dir, encoding: 'utf8' }).trim();

  async function expectRetryWorks(opts?: { hosted?: boolean }): Promise<void> {
    process.env.PATH = originalPath;
    const dir = await ensure(opts);
    expect(dir.startsWith(WORKSPACES_ROOT)).toBe(true);
    expect(branchOf(dir)).toBe(`agent-hub/agent/session-${session.id.slice(0, 8)}`);
    expect(
      execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: dir }).toString().trim(),
    ).toBe(bare);
    expect(persist).toHaveBeenCalledOnce();
    expectOnlyTransientReport(onFailure);
  }

  it.each([
    ['session clone, hosted', '*" clone "*', true],
    ['session clone, own remote', '*" clone "*', false],
    ['base branch fetch', '*" fetch origin +"*', true],
    ['session branch checkout', '*" checkout -b "*', true],
    ['remote lookup, whose error is swallowed', '*" get-url "*', false],
    ['default branch lookup, whose error is swallowed', '*" symbolic-ref "*', true],
  ])('fails only this call, and a retry starts clean: %s', async (_label, pattern, hosted) => {
    breakGit(cannotFork(pattern));
    await expect(ensure({ hosted })).rejects.toThrow(HostExhaustedError);
    expectOnlyTransientReport(onFailure);
    expect(persist).not.toHaveBeenCalled();
    await expectRetryWorks({ hosted });
  });

  it('positions on a chosen branch: a fork failure is not a lasting one', async () => {
    execFileSync('git', ['branch', 'feature', 'main'], { cwd: bare });
    session.worktree_checkout_branch = 'feature';
    breakGit(cannotFork('*" ls-remote "*'));
    await expect(ensure()).rejects.toThrow(HostExhaustedError);
    expectOnlyTransientReport(onFailure);

    process.env.PATH = originalPath;
    expect(branchOf(await ensure())).toBe('feature');
  });

  it.each([
    ['hosted project', true],
    ['GitHub project', false],
  ])('keeps the session when a missing checkout cannot be cloned: %s', async (_label, hosted) => {
    rmSync(checkout, { recursive: true });
    breakGit(cannotFork('*" clone "*'));
    await expect(ensure({ hosted, repoUrl: REPO_URL })).rejects.toThrow(HostExhaustedError);
    expectOnlyTransientReport(onFailure);
  });

  it('reports a workspace directory that cannot be created', async () => {
    // A dangling link where the project's workspace folder goes.
    const blocked = path.join(WORKSPACES_ROOT, 'blocked');
    mkdirSync(WORKSPACES_ROOT, { recursive: true });
    const project = path.join(tmp, 'blocked');
    execFileSync('git', ['clone', '--quiet', bare, project]);
    symlinkSync(path.join(tmp, 'missing', 'target'), blocked);
    try {
      const dir = await ensureSessionWorkspace(session, project, 'agent', persist, null, onFailure);
      expect(dir).toBe(project);
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(session.id, expect.stringMatching(/mkdir/));
      expect(classifyWorktreeFailure(onFailure.mock.calls[0][1]).transient).toBe(false);
      expect(persist).not.toHaveBeenCalled();
    } finally {
      rmSync(blocked, { force: true });
    }
  });

  it('still reports a clone that failed for its own reasons', async () => {
    breakGit(
      `case " $* " in *" clone "*) echo "fatal: Authentication failed" >&2; exit 128;; esac
PATH="${originalPath}" exec git "$@"`,
    );
    expect(await ensure()).toBe(checkout);
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it.each(['*" clone "*', '*" reset --hard "*'])(
    'fails a background process instead of using a copy: %s',
    async (pattern) => {
      const key = `bg-${run}`;
      const start = () => getOrCreateProcessWorktree(checkout, key, null, null, null, 'proj');
      breakGit(cannotFork(pattern));
      await expect(start()).rejects.toThrow(HostExhaustedError);
      process.env.PATH = originalPath;
      expect(await probeGitRepo(await start())).toBe(true);
    },
  );

  it.each([
    ['host exhausted', 'echo "sh: Cannot fork" >&2; exit 2', false],
    ['broken install', 'echo "bad lockfile" >&2; exit 1', true],
  ])('install failure marker: %s', async (_label, command, marked) => {
    writeFileSync(path.join(checkout, 'package.json'), '{"dependencies":{"x":"1"}}');
    await expect(
      __test.setupDependencies(checkout, checkout, command, {
        awaitInstall: true,
        preferInstallAllScript: false,
      }),
    ).rejects.toThrow(/Dependency install failed/);
    expect(existsSync(path.join(checkout, SESSION_DEPENDENCY_INSTALL_FAILURE_MARKER))).toBe(marked);
  });
});

describe('host exhaustion while reusing a workspace', () => {
  const IDENTITY = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];
  let session: SessionRow;
  let onFailure: ReturnType<typeof vi.fn<(id: string, message: string, kept?: string) => void>>;
  let persist: ReturnType<typeof vi.fn<(dir: string, branch: string, id: string) => void>>;
  let advanced: ReturnType<typeof vi.fn<(info: BaseBranchAdvancedInfo) => void>>;
  let run = 0;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

  function commit(dir: string, file: string, text: string): string {
    writeFileSync(path.join(dir, file), text);
    git(dir, 'add', file);
    git(dir, 'commit', '--no-verify', '-qm', `write ${file}`);
    return git(dir, 'rev-parse', 'HEAD');
  }

  const ensure = (base: string | null = null) =>
    ensureSessionWorkspace(
      session,
      checkout,
      'agent',
      persist,
      null,
      onFailure,
      base,
      null,
      'proj',
      advanced,
      null,
      bare,
    );

  beforeEach(() => {
    run += 1;
    session = {
      id: `cccccc${String(run).padStart(2, '0')}-1111`,
      use_worktree: 1,
    } as unknown as SessionRow;
    onFailure = vi.fn();
    persist = vi.fn();
    advanced = vi.fn();
  });

  describe.each(['persisted', 'discovered'])('%s session workspace', (kind) => {
    it.each([
      ['fetch', '*" fetch origin --quiet "*'],
      ['base branch fetch', '*" fetch origin +"*'],
      ['default branch lookup', '*" symbolic-ref "*'],
      ['origin lookup', '*" get-url "*'],
    ])('fails the call and keeps the work when %s cannot start', async (_label, pattern) => {
      const dir = await ensure();
      const tip = commit(dir, 'mine.txt', 'committed');
      writeFileSync(path.join(dir, 'draft.txt'), 'uncommitted');
      if (kind === 'persisted') session.worktree_path = dir;
      persist.mockClear();

      breakGit(cannotFork(pattern));
      await expect(ensure()).rejects.toThrow(HostExhaustedError);
      expectOnlyTransientReport(onFailure);
      expect(persist).not.toHaveBeenCalled();

      process.env.PATH = originalPath;
      expect(await ensure()).toBe(dir);
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(tip);
      expect(readFileSync(path.join(dir, 'draft.txt'), 'utf8')).toBe('uncommitted');
    });
  });

  it.each([
    ['cannot fork', () => cannotFork('*" fetch "*')],
    ['EAGAIN', () => 'echo "spawn git EAGAIN" >&2; exit 1'],
  ])('keeps use_worktree on and notes an exhausted host once: %s', async (_label, git) => {
    const dir = await ensure();
    session.worktree_path = dir;
    const messages: MessageRow[] = [];
    const disable = vi.fn();
    const stmts = {
      updateSessionWorktree: { run: disable },
      getMessages: { all: () => messages },
      addMessage: {
        run: (id: string, _sid: string, role: string, content: string) =>
          messages.push({ id, role, content } as MessageRow),
      },
      touchSession: { run: vi.fn() },
      getMessageById: { get: (id: string) => messages.find((m) => m.id === id) },
    } as unknown as Stmts;
    onFailure.mockImplementation((id, message, kept) =>
      handleWorktreeFailure({ stmts, broadcast: vi.fn() }, id, message, kept),
    );

    breakGit(git());
    await expect(ensure()).rejects.toThrow(HostExhaustedError);
    await expect(ensure()).rejects.toThrow(HostExhaustedError);
    expect(onFailure).toHaveBeenLastCalledWith(session.id, expect.any(String), dir);
    expect(disable).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('worktree stays enabled');
  });

  it('never puts a credential from the origin URL into the report', async () => {
    const dir = await ensure();
    session.worktree_path = dir;
    const url = 'https://x-access-token:ghs_someoneElses@github.com/owner/repo.git/';
    const failFetch = (stderr: string) =>
      breakGit(`case " $* " in *" fetch "*) echo "${stderr}" >&2; exit 128;; esac
PATH="${originalPath}" exec git "$@"`);

    failFetch(`fatal: unable to access '${url}': The requested URL returned error: 403`);
    expect(await ensure()).toBe(dir);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0][1]).toContain('https://***@github.com/owner/repo.git');
    expect(onFailure.mock.calls[0][1]).not.toContain('ghs_someoneElses');

    failFetch(`fatal: unable to access '${url}': cannot fork()`);
    const err = (await ensure().catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(HostExhaustedError);
    expect(`${err.message} ${onFailure.mock.calls[1][1]}`).not.toContain('ghs_someoneElses');
  });

  it('adopts a finished clone the row does not name yet instead of giving it up', async () => {
    const dir = await ensure();
    persist.mockClear();
    breakGit(`[ "$PWD" = "${checkout}" ] && { ${DUBIOUS_OWNER}; }
PATH="${originalPath}" exec git "$@"`);
    expect(await ensure()).toBe(dir);
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      dir,
      `agent-hub/agent/session-${session.id.slice(0, 8)}`,
      session.id,
    );
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(session.id, expect.any(String), dir);
  });

  it('stays in its worktree when the project checkout cannot be used', async () => {
    const dir = await ensure();
    session.worktree_path = dir;
    breakGit(`[ "$PWD" = "${checkout}" ] && { ${DUBIOUS_OWNER}; }
PATH="${originalPath}" exec git "$@"`);
    expect(await ensure()).toBe(dir);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(
      session.id,
      expect.stringContaining('dubious ownership'),
      dir,
    );
  });

  it('gives up on a recorded worktree that is no longer a repository', async () => {
    const dir = await ensure();
    session.worktree_path = dir;
    rmSync(path.join(dir, '.git'), { recursive: true });
    breakGit(DUBIOUS_OWNER);
    expect(await ensure()).toBe(checkout);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(session.id, expect.any(String));
  });

  it.each(['persisted', 'discovered'])(
    'reuses a workspace when the fetch fails for another reason, and says so: %s',
    async (kind) => {
      const dir = await ensure();
      if (kind === 'persisted') session.worktree_path = dir;
      breakGit(
        `case " $* " in *" fetch "*) echo "fatal: Authentication failed" >&2; exit 128;; esac
PATH="${originalPath}" exec git "$@"`,
      );
      expect(await ensure()).toBe(dir);
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(
        session.id,
        expect.stringContaining('Authentication failed'),
        dir,
      );

      process.env.PATH = originalPath;
      onFailure.mockClear();
      expect(await ensure()).toBe(dir);
      expect(onFailure).not.toHaveBeenCalled();
    },
  );

  it.each(['*" fetch origin --quiet "*', '*" reset --hard "*', '*" symbolic-ref "*'])(
    'fails a reused process workspace without deleting it: %s',
    async (pattern) => {
      const start = () =>
        getOrCreateProcessWorktree(checkout, `reuse-${run}`, null, null, null, 'proj');
      const dir = await start();
      writeFileSync(path.join(dir, 'scratch.txt'), 'keep');
      breakGit(cannotFork(pattern));
      await expect(start()).rejects.toThrow(HostExhaustedError);
      process.env.PATH = originalPath;
      expect(await start()).toBe(dir);
      expect(readFileSync(path.join(dir, 'scratch.txt'), 'utf8')).toBe('keep');
    },
  );

  it('undoes a rebase that was cut off, and never calls it a conflict', async () => {
    const seed = path.join(tmp, 'seed');
    git(seed, 'checkout', '-qb', 'epic');
    commit(seed, 'shared.txt', 'one');
    git(bare, 'fetch', '-q', seed, 'epic:epic');
    const dir = await ensure('epic');
    session.worktree_path = dir;
    const tip = commit(dir, 'shared.txt', 'session');
    const branch = git(dir, 'branch', '--show-current');
    commit(seed, 'shared.txt', 'two');
    git(bare, 'fetch', '-q', seed, 'epic:epic');

    // The rebase stops half way, then neither it nor its abort can run.
    breakGit(`case " $* " in
  *" rebase --abort "*) echo "error: cannot fork()" >&2; exit 128;;
  *" rebase "*) PATH="${originalPath}" git "$@" >/dev/null 2>&1; echo "error: cannot fork()" >&2; exit 128;;
esac
PATH="${originalPath}" exec git "$@"`);
    await expect(ensure('epic')).rejects.toThrow(HostExhaustedError);
    expect(advanced).not.toHaveBeenCalled();
    expectOnlyTransientReport(onFailure);
    expect(existsSync(path.join(dir, '.git', 'rebase-merge'))).toBe(true);

    process.env.PATH = originalPath;
    expect(await ensure('epic')).toBe(dir);
    expect(existsSync(path.join(dir, '.git', 'rebase-merge'))).toBe(false);
    expect(git(dir, 'branch', '--show-current')).toBe(branch);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(tip);
    expect(advanced).toHaveBeenCalledWith(expect.objectContaining({ conflict: true }));
  });

  it.each(['persisted', 'discovered'])(
    'recovers a transplant whose replay and rollback both failed: %s workspace',
    async (kind) => {
      const seed = path.join(tmp, 'seed');
      git(seed, 'checkout', '-qb', 'epic');
      commit(seed, 'epic.txt', 'one');
      git(seed, 'checkout', '-q', 'main');
      commit(seed, 'main-only.txt', 'main');
      git(bare, 'fetch', '-q', seed, 'epic:epic', 'main:main');
      const dir = await ensure('epic');
      if (kind === 'persisted') session.worktree_path = dir;
      const branch = git(dir, 'branch', '--show-current');
      git(dir, 'fetch', '-q', 'origin', 'main:refs/remotes/origin/main');
      git(dir, 'reset', '-q', '--hard', 'origin/main');
      git(dir, 'config', 'user.name', 'T');
      git(dir, 'config', 'user.email', 't@example.com');
      const tip = commit(dir, 'mine.txt', 'session work');

      breakGit(cannotFork('*" cherry-pick "*|*" checkout --force "*'));
      await expect(ensure('epic')).rejects.toThrow(HostExhaustedError);
      expect(git(dir, 'rev-parse', `refs/heads/${branch}`)).toBe(tip);
      expectOnlyTransientReport(onFailure);
      expect(advanced).not.toHaveBeenCalled();

      process.env.PATH = originalPath;
      expect(await ensure('epic')).toBe(dir);
      expect(git(dir, 'branch', '--show-current')).toBe(branch);
      expect(git(dir, 'log', '--format=%s', 'origin/epic..HEAD')).toBe('write mine.txt');
      expect(advanced).toHaveBeenCalledWith(expect.objectContaining({ rebased: true }));
    },
  );

  it.each(['*" --quiet refs/heads/feature "*', '*" symbolic-ref "*', '*" get-url "*'])(
    'a branch switch that cannot look around keeps unpushed commits: %s',
    async (pattern) => {
      git(bare, 'branch', 'feature', 'main');
      const dir = await ensure();
      session.worktree_path = dir;
      const own = git(dir, 'branch', '--show-current');
      git(dir, 'checkout', '-qb', 'feature');
      const unpushed = commit(dir, 'mine.txt', 'unpushed');
      git(dir, 'checkout', '-q', own);

      breakGit(cannotFork(pattern));
      const failed = await switchSessionWorkspaceBranch(session, 'feature', null, bare);
      expect(failed.kind).toBe('error');
      process.env.PATH = originalPath;
      expect(git(dir, 'rev-parse', 'feature')).toBe(unpushed);
      expect(git(dir, 'branch', '--show-current')).toBe(own);

      const ok = await switchSessionWorkspaceBranch(session, 'feature', null, bare);
      expect(ok.kind).toBe('switched');
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(unpushed);
    },
  );
});
