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
  cloneHubRepo,
  gitAuthEnv,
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
