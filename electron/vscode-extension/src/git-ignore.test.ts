import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ANSWER_TTL_MS,
  createDirectGit,
  createGitIgnoreCheck,
  excludeFileFor,
  FAILED_CHECK_RETRY_MS,
  gitConfigFilesFor,
  globalExcludesFileFor,
  repositoryFor,
  within,
  type GitApiLike,
  type GitRepositoryLike,
} from './git-ignore.js';

type StateListener = (state: 'uninitialized' | 'initialized') => unknown;

function fakeApi(
  repositories: GitRepositoryLike[],
  state: 'uninitialized' | 'initialized' = 'initialized',
) {
  const stateListeners: StateListener[] = [];
  const openListeners: Array<(r: GitRepositoryLike) => unknown> = [];
  const api = {
    state,
    repositories,
    onDidChangeState: (l: StateListener) => {
      stateListeners.push(l);
      return { dispose: () => stateListeners.splice(stateListeners.indexOf(l), 1) };
    },
    onDidOpenRepository: (l: (r: GitRepositoryLike) => unknown) => {
      openListeners.push(l);
      return { dispose: () => {} };
    },
    onDidCloseRepository: () => ({ dispose: () => {} }),
  };
  return {
    api: api as GitApiLike,
    initialize() {
      api.state = 'initialized';
      for (const l of [...stateListeners]) l('initialized');
    },
    open(repo: GitRepositoryLike) {
      repositories.push(repo);
      for (const l of openListeners) l(repo);
    },
  };
}

function fakeRepo(root: string, ignored: (p: string) => boolean) {
  const checkIgnore = vi.fn(async (paths: string[]) => new Set(paths.filter(ignored)));
  return { rootUri: { fsPath: root }, checkIgnore };
}

/** A repository whose checkIgnore runs real git, as the git extension does. */
function realRepo(root: string): GitRepositoryLike {
  return {
    rootUri: { fsPath: root },
    checkIgnore: (paths) =>
      new Promise((resolve, reject) => {
        const child = spawn('git', ['check-ignore', '-v', '-z', '--stdin'], { cwd: root });
        let out = '';
        child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0 && code !== 1) return reject(new Error(`git exited ${code}`));
          const parts = out.split('\0');
          const ignored = new Set<string>();
          for (let i = 0; i + 3 < parts.length; i += 4) {
            if (parts[i + 2] && !parts[i + 2].startsWith('!')) ignored.add(parts[i + 3]);
          }
          resolve(ignored);
        });
        child.stdin.end(paths.join('\0'));
      }),
  };
}

describe('repositoryFor', () => {
  it('picks the innermost repository holding the file', () => {
    const outer = fakeRepo('/w', () => false);
    const inner = fakeRepo('/w/vendor/lib', () => false);
    expect(repositoryFor([outer, inner], '/w/vendor/lib/a.ts', '/')).toBe(inner);
    expect(repositoryFor([outer, inner], '/w/src/a.ts', '/')).toBe(outer);
    expect(repositoryFor([outer, inner], '/w2/a.ts', '/')).toBeNull();
  });

  it('compares Windows paths without case', () => {
    const repo = fakeRepo('C:\\Work', () => false);
    expect(repositoryFor([repo], 'c:\\work\\a.ts', '\\')).toBe(repo);
  });
});

describe('git ignore check', () => {
  it('answers from checkIgnore and caches the answer', async () => {
    const repo = fakeRepo('/w', (p) => p.endsWith('.local'));
    const { api } = fakeApi([repo]);
    const check = createGitIgnoreCheck({ getApi: async () => api, sep: '/' });
    expect(check.peek('/w/app.local')).toBeUndefined();
    expect(await check.check('/w/app.local')).toBe(true);
    expect(await check.check('/w/app.ts')).toBe(false);
    expect(check.peek('/w/app.local')).toBe(true);
    expect(await check.check('/w/app.local')).toBe(true);
    expect(repo.checkIgnore).toHaveBeenCalledTimes(2);
  });

  it('asks git once per repository for lookups made together', async () => {
    const outer = fakeRepo('/w', () => false);
    const inner = fakeRepo('/w/nested', (p) => p.endsWith('secret.ts'));
    const { api } = fakeApi([outer, inner]);
    const check = createGitIgnoreCheck({ getApi: async () => api, sep: '/' });
    const answers = await Promise.all([
      check.check('/w/a.ts'),
      check.check('/w/b.ts'),
      check.check('/w/nested/secret.ts'),
      check.check('/w/a.ts'),
    ]);
    expect(answers).toEqual([false, false, true, false]);
    expect(outer.checkIgnore).toHaveBeenCalledTimes(1);
    expect(outer.checkIgnore).toHaveBeenCalledWith(['/w/a.ts', '/w/b.ts']);
    expect(inner.checkIgnore).toHaveBeenCalledWith(['/w/nested/secret.ts']);
  });

  it('allows a file outside the open repositories only when git confirms it is in none', async () => {
    const repo = fakeRepo('/w', () => true);
    const { api } = fakeApi([repo]);
    const direct = {
      rootFor: vi.fn(async (dir: string) => (dir.startsWith('/nested') ? '/nested' : null)),
      checkIgnore: vi.fn(async (_root: string, paths: string[]) => new Set(paths)),
    };
    const check = createGitIgnoreCheck({ getApi: async () => api, sep: '/', direct });
    expect(await check.check('/elsewhere/a.ts')).toBe(false);
    expect(repo.checkIgnore).not.toHaveBeenCalled();
    // A repository the extension has not opened (yet) is still asked.
    expect(await check.check('/nested/secret.json')).toBe(true);
    expect(direct.checkIgnore).toHaveBeenCalledWith('/nested', ['/nested/secret.json']);
  });

  it('never allows a file when the git extension is missing, off or failing and git cannot answer', async () => {
    const ignoredFile = '/w/config/local.json';
    for (const getApi of [async () => null, () => Promise.reject(new Error('activation failed'))]) {
      const blind = createGitIgnoreCheck({ getApi, sep: '/' });
      expect(await blind.check(ignoredFile)).toBe(true);
      expect(blind.peek(ignoredFile)).toBeUndefined();
      expect(blind.isBlocked(ignoredFile)).toBe(true);

      const failing = createGitIgnoreCheck({
        getApi,
        sep: '/',
        direct: {
          rootFor: async () => {
            throw new Error('spawn git ENOENT');
          },
          checkIgnore: async () => new Set(),
        },
      });
      expect(await failing.check(ignoredFile)).toBe(true);
      expect(failing.isBlocked(ignoredFile)).toBe(true);

      const answered = createGitIgnoreCheck({
        getApi,
        sep: '/',
        direct: { rootFor: async () => '/w', checkIgnore: async (_r, p) => new Set(p) },
      });
      expect(await answered.check(ignoredFile)).toBe(true);
      expect(answered.peek(ignoredFile)).toBe(true);
    }
  });

  it('asks for the git extension again on a later check when it was not available', async () => {
    const repo = fakeRepo('/w', () => false);
    let available = false;
    const getApi = vi.fn(async () => (available ? fakeApi([repo]).api : null));
    let t = 0;
    const check = createGitIgnoreCheck({ getApi, sep: '/', now: () => t });
    expect(await check.check('/w/a.ts')).toBe(true);
    available = true;
    t += FAILED_CHECK_RETRY_MS;
    expect(await check.check('/w/a.ts')).toBe(false);
    expect(getApi).toHaveBeenCalledTimes(2);
  });

  it('waits for the git extension to find repositories before answering', async () => {
    const repo = fakeRepo('/w', () => true);
    const fake = fakeApi([], 'uninitialized');
    const check = createGitIgnoreCheck({ getApi: async () => fake.api, sep: '/' });
    let answer: boolean | undefined;
    void check.check('/w/a.local').then((v) => (answer = v));
    await new Promise((r) => setTimeout(r, 5));
    expect(answer).toBeUndefined();
    (fake.api.repositories as GitRepositoryLike[]).push(repo);
    fake.initialize();
    await new Promise((r) => setTimeout(r, 0));
    expect(answer).toBe(true);
  });

  it('blocks a file when git fails, never caches it as allowed, and retries later', async () => {
    let fail = true;
    const repo = {
      rootUri: { fsPath: '/w' },
      checkIgnore: vi.fn(async (paths: string[]) => {
        if (fail) throw new Error("fatal: Pathspec 'x' is in submodule 'sub'");
        return new Set<string>(paths.filter(() => false));
      }),
    };
    const log = vi.fn();
    let t = 0;
    const check = createGitIgnoreCheck({
      getApi: async () => fakeApi([repo]).api,
      log,
      sep: '/',
      now: () => t,
    });
    expect(await check.check('/w/sub/x')).toBe(true);
    expect(check.peek('/w/sub/x')).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('is in submodule'));
    // Still blocked during the wait, with no new git process.
    fail = false;
    expect(await check.check('/w/sub/x')).toBe(true);
    expect(repo.checkIgnore).toHaveBeenCalledTimes(1);
    t += FAILED_CHECK_RETRY_MS;
    expect(await check.check('/w/sub/x')).toBe(false);
    expect(repo.checkIgnore).toHaveBeenCalledTimes(2);
  });

  it('watches each repository once, including ones opened later', async () => {
    const fake = fakeApi([fakeRepo('/w', () => false)]);
    const watchRepository = vi.fn(() => ({ dispose: () => {} }));
    const check = createGitIgnoreCheck({ getApi: async () => fake.api, sep: '/', watchRepository });
    await check.check('/w/a.ts');
    await check.check('/w/b.ts');
    expect(watchRepository).toHaveBeenCalledTimes(1);
    expect(watchRepository).toHaveBeenCalledWith('/w', expect.any(Function));
    fake.open(fakeRepo('/w/nested', () => false));
    expect(watchRepository).toHaveBeenCalledWith('/w/nested', expect.any(Function));
    // The callback drops cached answers.
    const calls = watchRepository.mock.calls as unknown as Array<[string, () => void]>;
    await check.check('/w/a.ts');
    calls[0][1]();
    expect(check.peek('/w/a.ts')).toBeUndefined();
  });

  it('forgets answers when invalidated, and drops a check that was running', async () => {
    let ignoredNow = false;
    const repo = fakeRepo('/w', () => ignoredNow);
    const check = createGitIgnoreCheck({ getApi: async () => fakeApi([repo]).api, sep: '/' });
    const changed = vi.fn();
    check.onDidChange(changed);
    expect(await check.check('/w/notes.md')).toBe(false);
    ignoredNow = true;
    expect(await check.check('/w/notes.md')).toBe(false);
    check.invalidate();
    expect(check.peek('/w/notes.md')).toBeUndefined();
    expect(await check.check('/w/notes.md')).toBe(true);
    expect(changed).toHaveBeenCalled();
  });

  it('trusts an answer only for a while, so an unwatched ignore source still applies', async () => {
    let ignoredNow = false;
    const repo = fakeRepo('/w', () => ignoredNow);
    let t = 0;
    const check = createGitIgnoreCheck({
      getApi: async () => fakeApi([repo]).api,
      sep: '/',
      now: () => t,
    });
    expect(await check.check('/w/local.json')).toBe(false);
    // Ignored through a source nothing watches; no invalidate happens.
    ignoredNow = true;
    t += ANSWER_TTL_MS - 1;
    expect(await check.check('/w/local.json')).toBe(false);
    expect(check.peek('/w/local.json')).toBe(false);
    t += 1;
    expect(check.peek('/w/local.json')).toBeUndefined();
    expect(await check.check('/w/local.json')).toBe(true);
    expect(repo.checkIgnore).toHaveBeenCalledTimes(2);
  });

  it('never hands out an answer git gave under rules that changed meanwhile', async () => {
    let ignoredNow = false;
    let release: (() => void) | null = null;
    const repo = {
      rootUri: { fsPath: '/w' },
      checkIgnore: vi.fn(async (paths: string[]) => {
        // Git reads the rules when it starts, so a slow answer reflects the old ones.
        const answer = new Set(paths.filter(() => ignoredNow));
        if (repo.checkIgnore.mock.calls.length === 1) {
          await new Promise<void>((r) => (release = r));
        }
        return answer;
      }),
    };
    const check = createGitIgnoreCheck({ getApi: async () => fakeApi([repo]).api, sep: '/' });
    const running = check.check('/w/notes.md');
    await vi.waitFor(() => expect(release).not.toBeNull());
    // The file is added to .gitignore while git is answering "not ignored".
    ignoredNow = true;
    check.invalidate();
    release!();
    expect(await running).toBe(true);
    expect(repo.checkIgnore).toHaveBeenCalledTimes(2);
    expect(check.peek('/w/notes.md')).toBe(true);
  });

  it('forgets answers when a repository opens', async () => {
    const fake = fakeApi([]);
    const check = createGitIgnoreCheck({
      getApi: async () => fake.api,
      sep: '/',
      // Git run directly does not see the folder as a repository yet.
      direct: { rootFor: async () => null, checkIgnore: async () => new Set() },
    });
    expect(await check.check('/w/nested/dump.sql')).toBe(false);
    fake.open(fakeRepo('/w/nested', () => true));
    expect(check.peek('/w/nested/dump.sql')).toBeUndefined();
    expect(await check.check('/w/nested/dump.sql')).toBe(true);
  });

  describe('with real git', () => {
    let root: string;
    beforeAll(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-gitignore-')));
      execFileSync('git', ['init', '-q'], { cwd: root });
      fs.writeFileSync(path.join(root, '.gitignore'), '*.log\n');
      fs.mkdirSync(path.join(root, 'config'));
      fs.writeFileSync(path.join(root, 'config', '.gitignore'), 'local.json\n!keep.log\n');
      fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'dump.sql\n');
    });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it('answers through git directly, without the git extension', async () => {
      const check = createGitIgnoreCheck({ getApi: async () => null, direct: createDirectGit() });
      const p = (rel: string) => path.join(root, rel);
      const answers = await Promise.all(
        ['app.log', 'config/local.json', 'config/keep.log', 'dump.sql', 'src/a.ts'].map((rel) =>
          check.check(p(rel)),
        ),
      );
      expect(answers).toEqual([true, true, false, true, false]);
    });

    it('confirms a folder outside any repository, and blocks when git cannot run', async () => {
      const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-norepo-')));
      try {
        const direct = createDirectGit();
        expect(await direct.rootFor(outside)).toBeNull();
        expect(await direct.rootFor(path.join(root, 'config'))).toBe(root);
        const missing = createDirectGit(async () => ({ code: null, stdout: '', stderr: 'ENOENT' }));
        await expect(missing.rootFor(outside)).rejects.toThrow('ENOENT');
        await expect(missing.checkIgnore(root, [path.join(root, 'a')])).rejects.toThrow();
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('follows nested .gitignore files, negations and the exclude file', async () => {
      const check = createGitIgnoreCheck({
        getApi: async () => fakeApi([realRepo(root)]).api,
      });
      const p = (rel: string) => path.join(root, rel);
      const answers = await Promise.all(
        [
          'app.log',
          'config/local.json',
          'local.json',
          'config/keep.log',
          'dump.sql',
          'src/a.ts',
        ].map((rel) => check.check(p(rel))),
      );
      expect(answers).toEqual([true, true, false, false, true, false]);
    });
  });
});

describe('within', () => {
  it('falls back when the promise is slow or fails', async () => {
    expect(await within(new Promise<boolean>(() => {}), 5, true)).toBe(true);
    expect(await within(Promise.resolve(false), 1000, true)).toBe(false);
    expect(await within(Promise.reject(new Error('x')), 1000, true)).toBe(true);
  });
});

describe('excludeFileFor', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-exclude-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('is in .git/info for a plain repository', () => {
    fs.mkdirSync(path.join(tmp, '.git'));
    expect(excludeFileFor(tmp)).toBe(path.join(tmp, '.git', 'info', 'exclude'));
  });

  it("is in the main repository's git directory for a linked worktree", () => {
    const main = path.join(tmp, 'main');
    const gitDir = path.join(main, '.git', 'worktrees', 'wt');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const wt = path.join(tmp, 'wt');
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`);
    expect(excludeFileFor(wt)).toBe(path.join(main, '.git', 'info', 'exclude'));
  });

  it("is in the submodule's own git directory, from a relative gitdir", () => {
    const modules = path.join(tmp, '.git', 'modules', 'lib');
    fs.mkdirSync(modules, { recursive: true });
    const sub = path.join(tmp, 'lib');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../.git/modules/lib\n');
    expect(excludeFileFor(sub)).toBe(path.join(modules, 'info', 'exclude'));
  });

  it('is null without a .git', () => {
    expect(excludeFileFor(tmp)).toBeNull();
    fs.writeFileSync(path.join(tmp, '.git'), 'not a pointer');
    expect(excludeFileFor(tmp)).toBeNull();
  });
});

describe('global excludes and the config that chooses it', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-global-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('lists the user, XDG, repository and worktree config files', () => {
    const main = path.join(tmp, 'main');
    const gitDir = path.join(main, '.git', 'worktrees', 'wt');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const wt = path.join(tmp, 'wt');
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`);
    expect(gitConfigFilesFor(wt, { home: '/h' })).toEqual([
      '/h/.gitconfig',
      '/h/.config/git/config',
      path.join(main, '.git', 'config'),
      path.join(gitDir, 'config.worktree'),
    ]);
    expect(gitConfigFilesFor(wt, { home: '/h', xdgConfigHome: '/x' })[1]).toBe('/x/git/config');
  });

  it('uses core.excludesFile when set, else the XDG default', async () => {
    const env = { home: '/h' };
    expect(await globalExcludesFileFor(tmp, env, async () => '/etc/ignores\n')).toBe(
      '/etc/ignores',
    );
    expect(await globalExcludesFileFor(tmp, env, async () => 'rel/ignores')).toBe(
      path.join(tmp, 'rel', 'ignores'),
    );
    const unset = async () => Promise.reject(new Error('exit 1'));
    expect(await globalExcludesFileFor(tmp, env, unset)).toBe('/h/.config/git/ignore');
    expect(await globalExcludesFileFor(tmp, { home: '/h', xdgConfigHome: '/x' }, unset)).toBe(
      '/x/git/ignore',
    );
  });
});
