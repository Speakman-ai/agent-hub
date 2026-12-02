import { EventEmitter } from 'events';
import { execFileSync, spawn } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cloneFolderName,
  cloneGithubRepo,
  cloneHubRepo,
  cloneProjectRepo,
  gitAuthEnv,
  parseGhGitProtocol,
  hubProjectCloneUrl,
  lastProgressLine,
  redactSecret,
  type GitChildLike,
  type SpawnGit,
} from './hub-repo-clone.js';

const HUB = 'https://hub.example.com';
const KEY = 'ahub_supersecretkey123';
const tmpDirs: string[] = [];

function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hub-clone-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

class FakeGit extends EventEmitter {
  stderr = new EventEmitter();
  kill = vi.fn();
}

/** A spawnGit that runs `script` against the target dir instead of real git. */
function fakeSpawn(
  script: (child: FakeGit, target: string) => void,
): SpawnGit & { mock: { calls: unknown[][] } } {
  return vi.fn((args: string[]) => {
    const child = new FakeGit();
    const target = args[args.length - 1];
    setImmediate(() => script(child, target));
    return child as unknown as GitChildLike;
  }) as unknown as SpawnGit & { mock: { calls: unknown[][] } };
}

describe('clone helpers', () => {
  it('builds the Hub git URL the server checks links against', () => {
    expect(hubProjectCloneUrl(`${HUB}/`, 'agent-hub')).toBe(`${HUB}/git/agent-hub.git`);
    expect(hubProjectCloneUrl('https://x.example/prefix', 'a b')).toBe(
      'https://x.example/prefix/git/a%20b.git',
    );
    expect(hubProjectCloneUrl('https://u:p@x.example', 'a')).toBeNull();
    expect(hubProjectCloneUrl('file:///etc', 'a')).toBeNull();
  });

  it('names the folder after the project id, safe for every OS', () => {
    expect(cloneFolderName('agent-hub')).toBe('agent-hub');
    expect(cloneFolderName('org:proj')).toBe('org-proj');
    expect(cloneFolderName('..')).toBe('project');
  });

  it('passes the key as a URL-scoped header through env only', () => {
    expect(gitAuthEnv(`${HUB}/git/p.git`, KEY)).toEqual({
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.${HUB}/git/p.git.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${KEY}`,
    });
  });

  it('reads the latest progress line and redacts secrets', () => {
    expect(lastProgressLine('Receiving objects:  10%\rReceiving objects:  42%\r')).toBe(
      'Receiving objects:  42%',
    );
    expect(lastProgressLine('\n\n')).toBeNull();
    expect(redactSecret(`bad header Authorization: Bearer ${KEY}`, KEY)).not.toContain(KEY);
    expect(redactSecret(`token ${KEY} leaked`, KEY)).toBe('token [redacted] leaked');
  });
});

describe('cloneHubRepo', () => {
  it('clones into <parent>/<project id> and streams progress, keeping the key out of argv', async () => {
    const parent = tmp();
    const progress: string[] = [];
    const spawnGit = fakeSpawn((child, target) => {
      mkdirSync(path.join(target, '.git'), { recursive: true });
      child.stderr.emit('data', 'Receiving objects:  42% (1/2)\r');
      child.emit('close', 0);
    });
    const result = await cloneHubRepo(
      { spawnGit, env: { PATH: '/usr/bin' } },
      {
        hubUrl: HUB,
        projectId: 'remote-app',
        parent,
        key: KEY,
        onProgress: (l) => progress.push(l),
      },
    );
    const target = path.join(parent, 'remote-app');
    expect(result).toEqual({ ok: true, path: target });
    const [args, opts] = spawnGit.mock.calls[0] as [
      string[],
      { cwd: string; env: Record<string, string> },
    ];
    expect(args).toEqual([
      'clone',
      '--progress',
      '--origin',
      'origin',
      `${HUB}/git/remote-app.git`,
      target,
    ]);
    expect(args.join(' ')).not.toContain(KEY);
    expect(opts.env.PATH).toBe('/usr/bin');
    expect(opts.env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Bearer ${KEY}`);
    expect(progress).toContain('Receiving objects:  42% (1/2)');
  });

  it('refuses a non-empty existing target without touching it', async () => {
    const parent = tmp();
    const target = path.join(parent, 'remote-app');
    mkdirSync(target);
    writeFileSync(path.join(target, 'keep.txt'), 'mine');
    const spawnGit = fakeSpawn(() => {});
    const result = await cloneHubRepo(
      { spawnGit },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('not empty') });
    expect(spawnGit).not.toHaveBeenCalled();
    expect(readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('mine');
  });

  it("removes the partial clone and reports git's error with the key redacted", async () => {
    const parent = tmp();
    const spawnGit = fakeSpawn((child, target) => {
      writeFileSync(path.join(target, 'partial'), 'x');
      child.stderr.emit('data', `Cloning into '${target}'...\n`);
      child.stderr.emit('data', `fatal: unable to access: header Authorization: Bearer ${KEY}\n`);
      child.emit('close', 128);
    });
    const result = await cloneHubRepo(
      { spawnGit },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('fatal: unable to access');
    expect(error).not.toContain(KEY);
    expect(existsSync(path.join(parent, 'remote-app'))).toBe(false);
  });

  it('keeps an existing empty target folder but empties it on failure', async () => {
    const parent = tmp();
    const target = path.join(parent, 'remote-app');
    mkdirSync(target);
    const spawnGit = fakeSpawn((child, t) => {
      writeFileSync(path.join(t, 'partial'), 'x');
      child.emit('close', 1);
    });
    const result = await cloneHubRepo(
      { spawnGit },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('git exited with 1'),
    });
    expect(readdirSync(target)).toEqual([]);
  });

  it('explains a missing git binary', async () => {
    const parent = tmp();
    const spawnGit = fakeSpawn((child) => {
      child.emit('error', Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }));
    });
    const result = await cloneHubRepo(
      { spawnGit },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('git is not installed'),
    });
  });

  it('waits for git to exit after SIGTERM before cleaning up', async () => {
    const parent = tmp();
    const target = path.join(parent, 'remote-app');
    let child: FakeGit | null = null;
    let lateWriteDone = false;
    const spawnGit = fakeSpawn((c, t) => {
      child = c;
      // Ignores SIGTERM for a while and keeps writing, then exits.
      c.kill.mockImplementation((signal: string) => {
        if (signal !== 'SIGTERM') return;
        setTimeout(() => {
          writeFileSync(path.join(t, 'late'), 'x');
          lateWriteDone = true;
          c.emit('close', null);
        }, 30);
      });
    });
    const result = await cloneHubRepo(
      { spawnGit, timeoutMs: 10, killGraceMs: 1_000 },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('took too long') });
    expect(lateWriteDone).toBe(true);
    expect(child!.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child!.kill).not.toHaveBeenCalledWith('SIGKILL');
    expect(existsSync(target)).toBe(false);
  });

  it('escalates to SIGKILL and cleans up once git finally exits', async () => {
    const parent = tmp();
    let child: FakeGit | null = null;
    const spawnGit = fakeSpawn((c) => {
      child = c;
      c.kill.mockImplementation((signal: string) => {
        if (signal === 'SIGKILL') setTimeout(() => c.emit('close', null), 5);
      });
    });
    const result = await cloneHubRepo(
      { spawnGit, timeoutMs: 10, killGraceMs: 20 },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('took too long') });
    expect(child!.kill.mock.calls.map((c) => c[0])).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(path.join(parent, 'remote-app'))).toBe(false);
  });

  it('leaves the folder alone when git never exits, and says so', async () => {
    const parent = tmp();
    const target = path.join(parent, 'remote-app');
    const spawnGit = fakeSpawn((_c, t) => {
      writeFileSync(path.join(t, 'partial'), 'x');
    });
    const result = await cloneHubRepo(
      { spawnGit, timeoutMs: 10, killGraceMs: 10 },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('git did not exit'),
    });
    expect(existsSync(path.join(target, 'partial'))).toBe(true);
  });

  it('rejects a parent that is not a folder and a missing key', async () => {
    const spawnGit = fakeSpawn(() => {});
    expect(
      (
        await cloneHubRepo(
          { spawnGit },
          { hubUrl: HUB, projectId: 'p', parent: '/nope/x', key: KEY },
        )
      ).ok,
    ).toBe(false);
    expect(
      (await cloneHubRepo({ spawnGit }, { hubUrl: HUB, projectId: 'p', parent: tmp(), key: '' }))
        .ok,
    ).toBe(false);
    expect(spawnGit).not.toHaveBeenCalled();
  });
});

const GH_URLS = {
  https: 'https://github.com/octo/app.git',
  ssh: 'git@github.com:octo/app.git',
};

type SpawnCall = [string[], { cwd: string; env: Record<string, string | undefined> }];

function succeed(child: FakeGit, target: string) {
  mkdirSync(path.join(target, '.git'), { recursive: true });
  child.emit('close', 0);
}

describe('cloneProjectRepo source selection', () => {
  it('clones a Hub-hosted repo from the Hub with the stored key', async () => {
    const parent = tmp();
    const spawnGit = fakeSpawn(succeed);
    const getKey = vi.fn(() => KEY);
    const result = await cloneProjectRepo(
      { spawnGit, env: {}, getKey },
      { hubUrl: HUB, projectId: 'remote-app', projectName: 'App', repo: { source: 'hub' }, parent },
    );
    expect(result.ok).toBe(true);
    expect(getKey).toHaveBeenCalledWith(HUB);
    const [args, opts] = spawnGit.mock.calls[0] as SpawnCall;
    expect(args).toContain(`${HUB}/git/remote-app.git`);
    expect(opts.env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Bearer ${KEY}`);
  });

  it('clones a GitHub repo over https with no Hub key, header, or auth env', async () => {
    const parent = tmp();
    const spawnGit = fakeSpawn(succeed);
    const getKey = vi.fn(() => KEY);
    const result = await cloneProjectRepo(
      { spawnGit, env: { PATH: '/usr/bin', HOME: '/home/u' }, getKey },
      {
        hubUrl: HUB,
        projectId: 'remote-app',
        projectName: 'App',
        repo: { source: 'github', githubRepo: 'octo/app', githubUrls: GH_URLS },
        parent,
      },
    );
    expect(result).toEqual({ ok: true, path: path.join(parent, 'remote-app') });
    expect(getKey).not.toHaveBeenCalled();
    const [args, opts] = spawnGit.mock.calls[0] as SpawnCall;
    expect(args).toEqual([
      'clone',
      '--progress',
      '--origin',
      'origin',
      GH_URLS.https,
      path.join(parent, 'remote-app'),
    ]);
    expect(opts.env).toEqual({ PATH: '/usr/bin', HOME: '/home/u', GIT_TERMINAL_PROMPT: '0' });
    const everything = JSON.stringify([args, opts.env]);
    expect(everything).not.toContain(KEY);
    expect(everything).not.toMatch(/authorization|extraheader/i);
  });

  it('uses ssh when gh prefers it, and https when gh is missing or says nothing', async () => {
    const req = { githubRepo: 'octo/app', urls: GH_URLS, projectId: 'remote-app' };
    const ssh = fakeSpawn(succeed);
    await cloneGithubRepo(
      { spawnGit: ssh, env: {}, preferredTransport: async () => 'ssh' },
      { ...req, parent: tmp() },
    );
    expect((ssh.mock.calls[0] as SpawnCall)[0]).toContain(GH_URLS.ssh);
    const failing = fakeSpawn(succeed);
    await cloneGithubRepo(
      {
        spawnGit: failing,
        env: {},
        preferredTransport: async () => {
          throw new Error('gh: not found');
        },
      },
      { ...req, parent: tmp() },
    );
    expect((failing.mock.calls[0] as SpawnCall)[0]).toContain(GH_URLS.https);
    expect(parseGhGitProtocol('ssh\n')).toBe('ssh');
    expect(parseGhGitProtocol('https\n')).toBe('https');
    expect(parseGhGitProtocol('')).toBeNull();
  });

  it('explains a GitHub sign-in failure and removes the partial clone', async () => {
    const parent = tmp();
    const spawnGit = fakeSpawn((child, target) => {
      writeFileSync(path.join(target, 'partial'), 'x');
      child.stderr.emit(
        'data',
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
      );
      child.emit('close', 128);
    });
    const result = await cloneGithubRepo(
      { spawnGit, env: {} },
      { githubRepo: 'octo/app', urls: GH_URLS, projectId: 'remote-app', parent },
    );
    expect(result.ok).toBe(false);
    const error = !result.ok ? result.error : '';
    expect(error).toContain(`Could not clone octo/app from GitHub (${GH_URLS.https})`);
    expect(error).toContain('terminal prompts disabled');
    expect(error).toContain('gh auth login');
    expect(existsSync(path.join(parent, 'remote-app'))).toBe(false);
  });

  it('points at the SSH key when an ssh clone is refused', async () => {
    const spawnGit = fakeSpawn((child) => {
      child.stderr.emit('data', 'git@github.com: Permission denied (publickey).\n');
      child.stderr.emit('data', 'fatal: Could not read from remote repository.\n');
      child.emit('close', 128);
    });
    const result = await cloneGithubRepo(
      { spawnGit, env: {}, preferredTransport: async () => 'ssh' },
      { githubRepo: 'octo/app', urls: GH_URLS, projectId: 'remote-app', parent: tmp() },
    );
    expect(!result.ok && result.error).toMatch(/SSH key/);
  });

  it('leaves out the sign-in help for unrelated git failures', async () => {
    const spawnGit = fakeSpawn((child) => {
      child.stderr.emit('data', 'fatal: unable to access: Could not resolve host: github.com\n');
      child.emit('close', 128);
    });
    const result = await cloneGithubRepo(
      { spawnGit, env: {} },
      { githubRepo: 'octo/app', urls: GH_URLS, projectId: 'remote-app', parent: tmp() },
    );
    expect(!result.ok && result.error).toContain('Could not resolve host');
    expect(!result.ok && result.error).not.toContain('gh auth login');
  });

  it('says there is nothing to clone when the project has no repo anywhere', async () => {
    const spawnGit = fakeSpawn(succeed);
    const result = await cloneProjectRepo(
      { spawnGit, env: {}, getKey: () => KEY },
      { hubUrl: HUB, projectId: 'p', projectName: 'App', repo: { source: null }, parent: tmp() },
    );
    expect(result).toEqual({
      ok: false,
      error: expect.stringMatching(
        /^App has no repository hosted on https:\/\/hub\.example\.com and no GitHub repository set/,
      ),
    });
    expect(spawnGit).not.toHaveBeenCalled();
  });

  it('reports a missing Hub key without running git', async () => {
    const spawnGit = fakeSpawn(succeed);
    const result = await cloneProjectRepo(
      {
        spawnGit,
        env: {},
        getKey: () => {
          throw new Error('No key stored for that Hub.');
        },
      },
      { hubUrl: HUB, projectId: 'p', projectName: 'App', repo: { source: 'hub' }, parent: tmp() },
    );
    expect(result).toEqual({ ok: false, error: 'No key stored for that Hub.' });
    expect(spawnGit).not.toHaveBeenCalled();
  });
});

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasGit())('cloneHubRepo with real git (local repo, no network)', () => {
  it("leaves the key out of the clone's git config and remote URL", async () => {
    const root = tmp();
    const seed = path.join(root, 'seed');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    };
    execFileSync('git', ['init', '-q', seed], { env: gitEnv });
    writeFileSync(path.join(seed, 'README.md'), 'hi');
    execFileSync('git', ['-C', seed, 'add', '.'], { env: gitEnv });
    execFileSync('git', ['-C', seed, 'commit', '-qm', 'init'], { env: gitEnv });

    const parent = path.join(root, 'clones');
    mkdirSync(parent);
    // The clone URL is a file:// path standing in for the Hub, so nothing
    // touches the network; the key still travels the same env route.
    const spawnGit: SpawnGit = (args, opts) => {
      const fileUrl = `file://${seed}`;
      const real = args.map((a) => (a.startsWith(HUB) ? fileUrl : a));
      const env = { ...opts.env, ...gitAuthEnv(fileUrl, KEY) };
      return spawn('git', real, { cwd: opts.cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
    };
    const result = await cloneHubRepo(
      { spawnGit, env: gitEnv },
      { hubUrl: HUB, projectId: 'remote-app', parent, key: KEY },
    );
    expect(result).toEqual({ ok: true, path: path.join(parent, 'remote-app') });
    const clone = path.join(parent, 'remote-app');
    expect(readFileSync(path.join(clone, 'README.md'), 'utf8')).toBe('hi');
    const config = readFileSync(path.join(clone, '.git', 'config'), 'utf8');
    expect(config).not.toContain(KEY);
    expect(config).not.toMatch(/extraHeader/i);
    const remoteUrl = execFileSync('git', ['-C', clone, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
    });
    expect(remoteUrl).not.toContain(KEY);
  });
});

describe.skipIf(!hasGit())('cloneGithubRepo with real git (local repo, no network)', () => {
  it('clones with a plain remote URL and no auth config', async () => {
    const root = tmp();
    const seed = path.join(root, 'seed');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    };
    execFileSync('git', ['init', '-q', seed], { env: gitEnv });
    writeFileSync(path.join(seed, 'README.md'), 'hi');
    execFileSync('git', ['-C', seed, 'add', '.'], { env: gitEnv });
    execFileSync('git', ['-C', seed, 'commit', '-qm', 'init'], { env: gitEnv });
    const parent = path.join(root, 'clones');
    mkdirSync(parent);
    const fileUrl = `file://${seed}`;
    const result = await cloneGithubRepo(
      {
        env: gitEnv,
        spawnGit: (args, opts) =>
          spawn('git', args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'ignore', 'pipe'] }),
      },
      { githubRepo: 'octo/app', urls: { https: fileUrl, ssh: fileUrl }, projectId: 'app', parent },
    );
    expect(result).toEqual({ ok: true, path: path.join(parent, 'app') });
    const config = readFileSync(path.join(parent, 'app', '.git', 'config'), 'utf8');
    expect(config).not.toMatch(/extraHeader|authorization/i);
    expect(
      execFileSync('git', ['-C', path.join(parent, 'app'), 'remote', 'get-url', 'origin'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe(fileUrl);
  });
});
