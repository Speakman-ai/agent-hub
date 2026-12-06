import { parse } from 'jsonc-parser';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import {
  symlinkSync,
  lstatSync,
  realpathSync,
  promises as fsPromisesForSpy,
  readdirSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { runInNewContext } from 'vm';
import type { MockInstance } from 'vitest';

const fixture = vi.hoisted(() => {
  // Plain bytes stand in for the tarball; tar is mocked.
  const body = new Uint8Array(3 * 1024 * 1024).fill(7);
  return { body };
});

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('./code-server-release.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./code-server-release.js')>();
  const { createHash: hash } = await import('crypto');
  const sha256 = hash('sha256').update(fixture.body).digest('hex');
  const assets = Object.fromEntries(
    Object.entries(real.CODE_SERVER_ASSETS).map(([k, a]) => [
      k,
      { ...a, sha256, size: fixture.body.length },
    ]),
  );
  return { ...real, CODE_SERVER_ASSETS: assets };
});

import { execFile, spawn } from 'child_process';
import { CODE_SERVER_ASSETS, CODE_SERVER_VERSION } from './code-server-release.js';
import {
  CodeServerError,
  createCodeServerQuitGuard,
  CODE_SERVER_PRELOAD_SOURCE,
  RESTORE_ENV_KEY,
  codeServerEnv,
  builtinExtensionsDirName,
  isBundledExtensionInstalled,
  removeBuiltinExtensionsDir,
  publishFile,
  readBundledExtension,
  createCodeServerRuntime,
  sha256Hex,
  staleInstallDirs,
  type CodeServerProgress,
} from './code-server-runtime.js';
import {
  codeServerDefaultArgv,
  machineSettingsText,
  managedMachineSettings,
  managedUserSettingsText,
} from './code-server-defaults.js';
import { ENFORCED_SETTINGS_ENV } from './code-mode-editor-protocol.js';

const spawnMock = vi.mocked(spawn);
const execFileMock = vi.mocked(execFile);

class FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn((signal?: NodeJS.Signals) => {
    this.exit(null, signal ?? 'SIGTERM');
    return true;
  });
  /** The wrapper's own SIGTERM handling. */
  wrapperIgnoresTerm = false;
  /** The code-server child in the same process group. */
  descendant: 'none' | 'alive' | 'ignoresTerm' = 'alive';
  constructor(pid: number) {
    super();
    this.pid = pid;
  }
  get wrapperAlive() {
    return this.exitCode === null && this.signalCode === null;
  }
  groupAlive() {
    return this.wrapperAlive || this.descendant !== 'none';
  }
  deliver(signal: NodeJS.Signals) {
    if (signal === 'SIGKILL') {
      this.descendant = 'none';
      this.exit(null, 'SIGKILL');
      return;
    }
    if (this.descendant === 'alive') this.descendant = 'none';
    if (!this.wrapperIgnoresTerm) this.exit(null, signal);
  }
  exit(code: number | null, signal: NodeJS.Signals | null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

let tmp: string;
let children: FakeChild[];
let processKill: MockInstance<typeof process.kill>;
let fetchMock: ReturnType<typeof vi.fn>;
let downloadBody: Uint8Array<ArrayBuffer>;
let healthy: boolean;

const DOWNLOAD_BASE = 'https://releases-test.s3.us-east-2.amazonaws.com';

function assetUrl() {
  return `${DOWNLOAD_BASE}/code-server/${CODE_SERVER_VERSION}/${CODE_SERVER_ASSETS['linux-x64'].name}`;
}

function runtime(overrides: Partial<Parameters<typeof createCodeServerRuntime>[0]> = {}) {
  return createCodeServerRuntime({
    rootDir: path.join(tmp, 'code-server'),
    platform: 'linux',
    arch: 'x64',
    fetch: fetchMock as unknown as typeof fetch,
    downloadBase: { configured: true, baseUrl: DOWNLOAD_BASE, source: 'release-feed' },
    env: { PATH: '/usr/bin', CODE_SERVER_HOST: '0.0.0.0', PORT: '80', PASSWORD: 'leak' },
    socketDir: path.join(tmp, 'sock'),
    healthTimeoutMs: 500,
    healthIntervalMs: 5,
    stopGraceMs: 50,
    stopPollMs: 2,
    ...overrides,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-runtime-'));
  mkdirSync(path.join(tmp, 'sock'));
  children = [];
  downloadBody = fixture.body;
  healthy = true;

  fetchMock = vi.fn(async (url: string) => {
    if (url === assetUrl() || url.endsWith('.tar.gz')) {
      return new Response(downloadBody, {
        status: 200,
        headers: { 'content-length': String(downloadBody.length) },
      });
    }
    if (url.endsWith('/healthz')) {
      if (!healthy) throw new Error('ECONNREFUSED');
      return new Response('{"status":"alive"}', { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });

  execFileMock.mockReset();
  execFileMock.mockImplementation(((
    file: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (file === 'tar' || file.endsWith('tar.exe')) {
      const dest = args[args.indexOf('-C') + 1];
      mkdirSync(path.join(dest, 'lib'), { recursive: true });
      writeFileSync(path.join(dest, 'lib', 'node'), '');
      writeFileSync(path.join(dest, 'lib', 'node.exe'), '');
      const stock = path.join(dest, 'lib', 'vscode', 'extensions');
      mkdirSync(path.join(stock, 'git'), { recursive: true });
      writeFileSync(path.join(stock, 'git', 'package.json'), '{"name":"git"}');
      mkdirSync(path.join(stock, 'node_modules', 'typescript'), { recursive: true });
      writeFileSync(path.join(stock, 'package.json'), '{"private":true}');
    }
    cb(null, '', '');
    return new EventEmitter();
  }) as unknown as typeof execFile);

  spawnMock.mockReset();
  spawnMock.mockImplementation((() => {
    const child = new FakeChild(4000 + children.length);
    children.push(child);
    return child;
  }) as unknown as typeof spawn);

  // Group semantics: kill(-pgid, sig) reaches the wrapper and its descendant;
  // signal 0 probes whether any member is left.
  processKill = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: string | number,
  ) => {
    const child = children.find((c) => c.pid === -pid);
    if (!child || !child.groupAlive()) {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    }
    if (signal !== 0) child.deliver((signal ?? 'SIGTERM') as NodeJS.Signals);
    return true;
  }) as typeof process.kill);
});

afterEach(() => {
  processKill.mockRestore();
  rmSync(tmp, { recursive: true, force: true });
});

function workFolder(name = 'wt') {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('ensureCodeServer', () => {
  it('downloads, verifies, extracts and caches under the version dir', async () => {
    const rt = runtime();
    const progress: CodeServerProgress[] = [];
    const install = await rt.ensureCodeServer((p) => progress.push(p));

    const installDir = path.join(tmp, 'code-server', CODE_SERVER_VERSION);
    expect(install).toEqual({
      version: CODE_SERVER_VERSION,
      installDir,
      nodePath: path.join(installDir, 'lib', 'node'),
    });
    expect(readFileSync(path.join(installDir, '.agent-hub-sha256'), 'utf8').trim()).toBe(
      CODE_SERVER_ASSETS['linux-x64'].sha256,
    );
    expect(fetchMock).toHaveBeenCalledWith(assetUrl(), expect.anything());
    const tarCall = execFileMock.mock.calls.find((c) => c[0] === 'tar')!;
    expect(tarCall[1]).toEqual(
      expect.arrayContaining(['-xzf', '-C', `${installDir}.partial`, '--strip-components=1']),
    );
    // No leftover archive or staging dir.
    expect(existsSync(`${installDir}.partial`)).toBe(false);
    expect(
      existsSync(
        path.join(tmp, 'code-server', 'downloads', `${CODE_SERVER_ASSETS['linux-x64'].name}.part`),
      ),
    ).toBe(false);

    const downloads = progress.filter((p) => p.phase === 'download');
    expect(downloads[0]).toEqual({
      phase: 'download',
      receivedBytes: 0,
      totalBytes: fixture.body.length,
    });
    expect(downloads.at(-1)).toEqual({
      phase: 'download',
      receivedBytes: fixture.body.length,
      totalBytes: fixture.body.length,
    });
    expect(progress.map((p) => p.phase)).toEqual(expect.arrayContaining(['verify', 'extract']));
  });

  it('reuses the cache on a later launch without downloading', async () => {
    await runtime().ensureCodeServer();
    fetchMock.mockClear();
    execFileMock.mockClear();

    const install = await runtime().ensureCodeServer();
    expect(install.installDir).toBe(path.join(tmp, 'code-server', CODE_SERVER_VERSION));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('shares one download between concurrent callers', async () => {
    const rt = runtime();
    await Promise.all([rt.ensureCodeServer(), rt.ensureCodeServer()]);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('.tar.gz'))).toHaveLength(1);
  });

  it('rejects a checksum mismatch and leaves no cached dir', async () => {
    downloadBody = new Uint8Array(1024).fill(1);
    const err = await runtime()
      .ensureCodeServer()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeServerError);
    expect((err as CodeServerError).code).toBe('checksum');
    expect((err as CodeServerError).message).toMatch(/integrity check/);
    const root = path.join(tmp, 'code-server');
    expect(existsSync(path.join(root, CODE_SERVER_VERSION))).toBe(false);
    expect(existsSync(path.join(root, `${CODE_SERVER_VERSION}.partial`))).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('reports an HTTP failure as a readable download error', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('nope', { status: 503 }));
    const err = (await runtime()
      .ensureCodeServer()
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('download');
    expect(err.message).toBe(
      'Could not download the code editor (HTTP 503 from releases-test.s3.us-east-2.amazonaws.com).',
    );
  });

  it('never falls back to another source when ours cannot be fetched', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('.tar.gz')) throw new TypeError('fetch failed');
      throw new Error(`unexpected fetch ${url}`);
    });
    const err = (await runtime()
      .ensureCodeServer()
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('download');
    expect(err.message).toMatch(/Could not download the code editor: fetch failed/);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual([assetUrl()]);
    expect(urls.join(' ')).not.toMatch(/github|coder/);
  });

  it('does not keep or fall back to a cached stock build when ours fails its checksum', async () => {
    const root = path.join(tmp, 'code-server');
    const stock = path.join(root, '4.146.0');
    mkdirSync(path.join(stock, 'lib'), { recursive: true });
    writeFileSync(path.join(stock, 'lib', 'node'), '');
    writeFileSync(path.join(stock, '.agent-hub-sha256'), 'cf7e82ca\n');
    downloadBody = new Uint8Array(1024).fill(1);
    const err = (await runtime()
      .ensureCodeServer()
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('checksum');
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([assetUrl()]);
    expect(spawnMock).not.toHaveBeenCalled();
    // The failed upgrade leaves the old install alone; only a successful start removes it.
    expect(existsSync(stock)).toBe(true);
  });

  it('reports a build without a download location as not configured, without fetching', async () => {
    const err = (await runtime({
      downloadBase: { configured: false, reason: 'Code mode’s editor is not configured.' },
    })
      .ensureCodeServer()
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err).toBeInstanceOf(CodeServerError);
    expect(err.code).toBe('not-configured');
    expect(err.message).toBe('Code mode’s editor is not configured.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a missing download location as not configured', async () => {
    const err = (await runtime({ downloadBase: undefined })
      .ensureCodeServer()
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('not-configured');
    expect(err.message).toMatch(/not configured in this build/);
  });

  it('still runs an installed build when the download location is not configured', async () => {
    await runtime().ensureCodeServer();
    fetchMock.mockClear();
    const install = await runtime({
      downloadBase: { configured: false, reason: 'not configured' },
    }).ensureCodeServer();
    expect(install.version).toBe(CODE_SERVER_VERSION);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a platform without a build', async () => {
    const err = (await runtime({ platform: 'win32', arch: 'arm64' })
      .ensureCodeServer()
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('unsupported-platform');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['darwin', 'arm64', 'macos-arm64'],
    ['darwin', 'x64', 'macos-amd64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['win32', 'x64', 'windows-amd64'],
  ] as const)('fetches the %s %s asset', async (platform, arch, suffix) => {
    const install = await runtime({ platform, arch }).ensureCodeServer();
    expect(String(fetchMock.mock.calls[0][0])).toMatch(new RegExp(`${suffix}\\.tar\\.gz$`));
    expect(install.nodePath).toBe(
      path.join(install.installDir, 'lib', platform === 'win32' ? 'node.exe' : 'node'),
    );
  });

  it('clears the macOS quarantine attribute on the extracted tree', async () => {
    await runtime({ platform: 'darwin', arch: 'arm64' }).ensureCodeServer();
    const xattr = execFileMock.mock.calls.find((c) => c[0] === 'xattr');
    expect(xattr?.[1]).toEqual([
      '-dr',
      'com.apple.quarantine',
      `${path.join(tmp, 'code-server', CODE_SERVER_VERSION)}.partial`,
    ]);
  });

  it('extracts with the Windows system tar on win32', async () => {
    await runtime({ platform: 'win32', arch: 'x64' }).ensureCodeServer();
    expect(execFileMock.mock.calls[0][0]).toBe(path.join('C:\\Windows', 'System32', 'tar.exe'));
  });
});

describe('startCodeServer', () => {
  it('spawns the bundled node bound to loopback with auth, telemetry and update checks off', async () => {
    const rt = runtime();
    const folder = workFolder();
    const instance = await rt.startCodeServer({ folder });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, argv, opts] = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv; detached: boolean; cwd: string },
    ];
    const root = path.join(tmp, 'code-server');
    const installDir = path.join(root, CODE_SERVER_VERSION);
    expect(cmd).toBe(path.join(installDir, 'lib', 'node'));
    expect(argv.slice(0, 3)).toEqual([
      '--require',
      path.join(root, 'agent-hub-preload.cjs'),
      installDir,
    ]);
    expect(readFileSync(path.join(root, 'agent-hub-preload.cjs'), 'utf8')).toBe(
      CODE_SERVER_PRELOAD_SOURCE,
    );
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    expect(flag('--bind-addr')).toBe(`127.0.0.1:${instance.port}`);
    expect(flag('--auth')).toBe('password');
    expect(argv).toContain('--disable-telemetry');
    expect(argv).toContain('--disable-update-check');
    expect(flag('--user-data-dir')).toBe(path.join(root, 'user-data'));
    expect(flag('--extensions-dir')).toBe(path.join(root, 'extensions'));
    expect(flag('--config')).toBe(path.join(root, 'config.yaml'));
    expect(flag('--session-socket')).toMatch(/ahcs-[0-9a-f]{16}\.sock$/);
    expect(argv.at(-1)).toBe(folder);
    expect(argv.join(' ')).not.toMatch(/0\.0\.0\.0|--host/);
    expect(opts.cwd).toBe(folder);
    expect(opts.detached).toBe(true);

    // Env overrides that would move the bind address or auth are gone.
    expect(opts.env.CODE_SERVER_HOST).toBeUndefined();
    expect(opts.env.PORT).toBeUndefined();
    expect(opts.env.PASSWORD).toBeUndefined();
    expect(opts.env.HASHED_PASSWORD).toBe(instance.cookie.value);
    // The wrapper's log dir (paths.data/coder-logs) lands under our root, and
    // the user's own value (unset here) rides along for the preload.
    expect(opts.env.XDG_DATA_HOME).toBe(path.join(root, 'data'));
    expect(JSON.parse(opts.env[RESTORE_ENV_KEY]!)).toEqual({ XDG_DATA_HOME: null });

    expect(instance.origin).toBe(`http://127.0.0.1:${instance.port}`);
    expect(instance.url).toBe(`${instance.origin}/`);
    expect(instance.cookie.name).toBe(`code-server-session-${flag('--cookie-suffix')}`);
    expect(instance.cookie.value).toMatch(/^[0-9a-f]{64}$/);
    expect(fetchMock).toHaveBeenCalledWith(`${instance.origin}/healthz`, expect.anything());
  });

  it('launches with the Agent Hub editor defaults before the folder', async () => {
    await runtime().startCodeServer({ folder: workFolder() });
    const argv = spawnMock.mock.calls[0][1] as string[];
    expect(argv).toContain('--disable-workspace-trust');
    expect(argv).toContain('--disable-getting-started-override');
    expect(argv[argv.indexOf('--app-name') + 1]).toBe('Agent Hub');
    expect(argv.slice(-1 - codeServerDefaultArgv().length, -1)).toEqual(codeServerDefaultArgv());
    expect(argv.join(' ')).not.toMatch(/VSCODE_OPTIONS|--vscode-option/);
  });

  it('writes managed defaults while preserving user settings and comments', async () => {
    const userDir = path.join(tmp, 'code-server', 'user-data', 'User');
    mkdirSync(userDir, { recursive: true });
    const userText =
      '{\n  // mine\n  "chat.disableAIFeatures": false,\n  "workbench.startupEditor": "readme",\n}\n';
    writeFileSync(path.join(userDir, 'settings.json'), userText);

    await runtime().startCodeServer({ folder: workFolder() });

    expect(readFileSync(path.join(userDir, 'settings.json'), 'utf8')).toBe(
      managedUserSettingsText(userText),
    );
    const machine = readFileSync(
      path.join(tmp, 'code-server', 'user-data', 'Machine', 'settings.json'),
      'utf8',
    );
    const expected = managedMachineSettings(userText);
    expect(machine).toBe(machineSettingsText(expected.settings));
    expect(expected.settings['chat.disableAIFeatures']).toBe(true);
    expect(expected.settings).not.toHaveProperty('workbench.startupEditor');
    const env = (spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
    expect(env[ENFORCED_SETTINGS_ENV]).toBe('chat.disableAIFeatures');
  });

  it('migrates a machine menu choice to application settings once and preserves later choices', async () => {
    const root = path.join(tmp, 'code-server', 'user-data');
    const machine = path.join(root, 'Machine', 'settings.json');
    const user = path.join(root, 'User', 'settings.json');
    mkdirSync(path.dirname(machine), { recursive: true });
    writeFileSync(machine, '{"window.menuBarVisibility":"classic"}');
    const rt = runtime();
    await rt.startCodeServer({ folder: workFolder() });
    expect(parse(readFileSync(user, 'utf8'))['window.menuBarVisibility']).toBe('classic');
    expect(parse(readFileSync(machine, 'utf8'))).not.toHaveProperty('window.menuBarVisibility');
    await rt.stopAll();
    writeFileSync(user, '// chosen in Settings\n{"window.menuBarVisibility":"visible"}');
    await runtime().startCodeServer({ folder: workFolder() });
    expect(readFileSync(user, 'utf8')).toBe(
      '// chosen in Settings\n{"window.menuBarVisibility":"visible"}',
    );
  });

  it('keeps a theme picked in the editor, which the editor saved in the machine file', async () => {
    const machinePath = path.join(tmp, 'code-server', 'user-data', 'Machine', 'settings.json');
    mkdirSync(path.dirname(machinePath), { recursive: true });
    writeFileSync(
      machinePath,
      machineSettingsText({
        ...managedMachineSettings(null).settings,
        'workbench.colorTheme': 'Default Light Modern',
      }),
    );

    await runtime().startCodeServer({ folder: workFolder() });

    const machine = parse(readFileSync(machinePath, 'utf8')) as Record<string, unknown>;
    expect(machine['workbench.colorTheme']).toBe('Default Light Modern');
    expect(machine['chat.disableAIFeatures']).toBe(true);
  });

  it('passes no override notice when the user settings agree', async () => {
    await runtime().startCodeServer({ folder: workFolder() });
    const env = (spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
    expect(env[ENFORCED_SETTINGS_ENV]).toBeUndefined();
    expect(
      readFileSync(path.join(tmp, 'code-server', 'user-data', 'Machine', 'settings.json'), 'utf8'),
    ).toBe(machineSettingsText(managedMachineSettings(null).settings));
  });

  it('returns the running instance for the same folder, by real path', async () => {
    const rt = runtime();
    const folder = workFolder();
    const a = await rt.startCodeServer({ folder });
    const b = await rt.startCodeServer({ folder: path.join(folder, '.', '') });
    expect(b).toBe(a);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    const c = await rt.startCodeServer({ folder: workFolder('other') });
    expect(c.port).not.toBe(a.port);
    expect(c.cookie.name).not.toBe(a.cookie.name);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('times out with a readable error and kills the child when health never passes', async () => {
    healthy = false;
    const rt = runtime();
    const err = (await rt
      .startCodeServer({ folder: workFolder() })
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('timeout');
    expect(err.message).toMatch(/did not start within/);
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGTERM');
    expect(children[0].groupAlive()).toBe(false);
    expect(rt.list()).toEqual([]);
  });

  it('reports an early exit with the output tail', async () => {
    healthy = false;
    spawnMock.mockImplementationOnce((() => {
      const child = new FakeChild(5000);
      children.push(child);
      setTimeout(() => {
        child.stderr.emit('data', 'EADDRINUSE: address already in use');
        child.exit(1, null);
      }, 1);
      return child;
    }) as unknown as typeof spawn);
    const err = (await runtime()
      .startCodeServer({ folder: workFolder() })
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('exited');
    expect(err.message).toMatch(/exited during startup \(code 1\)\.\nEADDRINUSE/);
  });

  it('rejects a missing folder', async () => {
    const err = (await runtime()
      .startCodeServer({ folder: path.join(tmp, 'nope') })
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('folder');
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe.each(['4.146.0', '4.146.0-ah2'])('upgrade from cached %s', (previousVersion) => {
  /** The shared profile and versioned install left by the previous app. */
  function seedPreviousInstall() {
    const root = path.join(tmp, 'code-server');
    const previousInstall = path.join(root, previousVersion);
    mkdirSync(path.join(previousInstall, 'lib'), { recursive: true });
    writeFileSync(path.join(previousInstall, 'lib', 'node'), '');
    writeFileSync(
      path.join(previousInstall, '.agent-hub-sha256'),
      previousVersion === '4.146.0-ah2'
        ? '4035380e30f027a5b8653c4094974bfa598a3f587900ad33c7c4ddd3643dc348\n'
        : 'cf7e82ca5fe1df664d43a43d900c3c9710f8f3403a5e8d0e18f6a12d10d7401b\n',
    );
    mkdirSync(path.join(root, '4.145.0.partial'), { recursive: true });
    const profile = {
      settings: path.join(root, 'user-data', 'User', 'settings.json'),
      keybindings: path.join(root, 'user-data', 'User', 'keybindings.json'),
      state: path.join(root, 'user-data', 'User', 'globalStorage', 'state.vscdb'),
      workspaceState: path.join(
        root,
        'user-data',
        'User',
        'workspaceStorage',
        'session',
        'state.vscdb',
      ),
      backup: path.join(root, 'user-data', 'Backups', 'session', 'file', 'unsaved'),
      extension: path.join(root, 'extensions', 'acme.theme-1.0.0', 'package.json'),
      extensionsJson: path.join(root, 'extensions', 'extensions.json'),
      log: path.join(root, 'data', 'code-server', 'coder-logs', 'x.log'),
    };
    const contents: Record<string, string> = {
      settings: '{ "editor.fontSize": 15, "window.menuBarVisibility": "classic" }',
      keybindings: '[]',
      state: 'sqlite bytes',
      workspaceState: 'open tabs and cursor positions',
      backup: 'unsaved editor buffer',
      extension: '{ "name": "theme", "version": "1.0.0" }',
      extensionsJson: '[]',
      log: 'old log',
    };
    for (const [key, file] of Object.entries(profile)) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, contents[key]);
    }
    const previousSettings = managedMachineSettings(null).settings;
    // The previous app did not manage this newly added layout default.
    delete previousSettings['workbench.experimental.modernUI'];
    mkdirSync(path.join(root, 'user-data', 'Machine'), { recursive: true });
    writeFileSync(
      path.join(root, 'user-data', 'Machine', 'settings.json'),
      machineSettingsText({
        ...previousSettings,
        'workbench.colorTheme': 'Solarized Dark',
      }),
    );
    return { root, previousInstall, profile, contents };
  }

  it('downloads the pin once with progress, cleans the previous install and preserves the profile', async () => {
    const { root, previousInstall, profile, contents } = seedPreviousInstall();
    const progress: CodeServerProgress[] = [];
    const logs: string[] = [];
    const rt = runtime({ log: (m) => logs.push(m) });
    const instance = await rt.startCodeServer({
      folder: workFolder(),
      onProgress: (p) => progress.push(p),
    });

    expect(fetchMock).toHaveBeenCalledWith(assetUrl(), expect.anything());
    expect(progress.filter((p) => p.phase === 'download').length).toBeGreaterThan(1);
    const [cmd] = spawnMock.mock.calls[0] as unknown as [string];
    expect(cmd).toBe(path.join(root, CODE_SERVER_VERSION, 'lib', 'node'));
    expect(instance.port).toBeGreaterThan(0);
    expect(progress.map((p) => p.phase)).toEqual([
      'download',
      'download',
      'download',
      'verify',
      'extract',
      'start',
    ]);
    const machine = parse(
      readFileSync(path.join(root, 'user-data', 'Machine', 'settings.json'), 'utf8'),
    );
    expect(machine['workbench.colorTheme']).toBe('Solarized Dark');
    expect(machine['workbench.experimental.modernUI']).toBe(false);

    await vi.waitFor(() => {
      expect(existsSync(previousInstall)).toBe(false);
      expect(existsSync(path.join(root, '4.145.0.partial'))).toBe(false);
    });
    expect(existsSync(path.join(root, CODE_SERVER_VERSION, 'lib', 'node'))).toBe(true);
    for (const [key, file] of Object.entries(profile)) {
      expect(readFileSync(file, 'utf8')).toBe(contents[key]);
    }
    expect(existsSync(path.join(root, 'config.yaml'))).toBe(true);
    expect(logs).toContain(`code-server: removed the old editor install ${previousVersion}`);
    await rt.stopAll();
    const reopened = runtime();
    const nextProgress: CodeServerProgress[] = [];
    await reopened.startCodeServer({
      folder: workFolder(),
      onProgress: (p) => nextProgress.push(p),
    });
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('.tar.gz'))).toHaveLength(1);
    expect(nextProgress).toEqual([{ phase: 'start' }]);
    await reopened.stopAll();
  });

  it('keeps the old install after startup failure and reuses the new download on Retry', async () => {
    const { previousInstall } = seedPreviousInstall();
    const rt = runtime();
    const folder = workFolder();
    healthy = false;
    await expect(rt.startCodeServer({ folder })).rejects.toMatchObject({ code: 'timeout' });
    expect(existsSync(previousInstall)).toBe(true);
    healthy = true;
    await rt.startCodeServer({ folder });
    await vi.waitFor(() => expect(existsSync(previousInstall)).toBe(false));
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('.tar.gz'))).toHaveLength(1);
    await rt.stopAll();
  });

  it('offline on the first open after the update: reports the download failure and never runs the previous build', async () => {
    const { previousInstall } = seedPreviousInstall();
    fetchMock.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    const err = (await runtime()
      .startCodeServer({ folder: workFolder() })
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err).toBeInstanceOf(CodeServerError);
    expect(err.code).toBe('download');
    expect(spawnMock).not.toHaveBeenCalled();
    expect(existsSync(previousInstall)).toBe(true);
  });

  it('retries a failed download on the same runtime and only cleans up after success', async () => {
    const { previousInstall, profile, contents } = seedPreviousInstall();
    const rt = runtime();
    const folder = workFolder();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await expect(rt.startCodeServer({ folder })).rejects.toMatchObject({ code: 'download' });
    expect(existsSync(previousInstall)).toBe(true);
    expect(spawnMock).not.toHaveBeenCalled();
    for (const [key, file] of Object.entries(profile)) {
      expect(readFileSync(file, 'utf8')).toBe(contents[key]);
    }
    await rt.startCodeServer({ folder });
    await vi.waitFor(() => expect(existsSync(previousInstall)).toBe(false));
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('.tar.gz'))).toHaveLength(2);
    await rt.stopAll();
  });

  it('keeps the old install and profile when verification fails, then retries cleanly', async () => {
    const { root, previousInstall, profile, contents } = seedPreviousInstall();
    const rt = runtime();
    const folder = workFolder();
    downloadBody = new Uint8Array(1024).fill(1);
    await expect(rt.startCodeServer({ folder })).rejects.toMatchObject({ code: 'checksum' });
    expect(existsSync(previousInstall)).toBe(true);
    expect(existsSync(path.join(root, CODE_SERVER_VERSION))).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(readdirSync(path.join(root, 'downloads'))).toEqual([]);
    downloadBody = fixture.body;
    await rt.startCodeServer({ folder });
    await vi.waitFor(() => expect(existsSync(previousInstall)).toBe(false));
    for (const [key, file] of Object.entries(profile)) {
      expect(readFileSync(file, 'utf8')).toBe(contents[key]);
    }
    await rt.stopAll();
  });

  it('opens successfully when the previous install is locked and retries cleanup on the next app run', async () => {
    const { previousInstall, profile, contents } = seedPreviousInstall();
    const logs: string[] = [];
    const remove = fsPromisesForSpy.rm.bind(fsPromisesForSpy);
    const rm = vi.spyOn(fsPromisesForSpy, 'rm').mockImplementation(async (...args) => {
      if (args[0] === previousInstall)
        throw Object.assign(new Error('file in use'), { code: 'EPERM' });
      return remove(...args);
    });
    const rt = runtime({ log: (m) => logs.push(m) });
    try {
      await rt.startCodeServer({ folder: workFolder() });
      await vi.waitFor(() => expect(logs.some((m) => m.includes('file in use'))).toBe(true));
      expect(existsSync(previousInstall)).toBe(true);
    } finally {
      rm.mockRestore();
      await rt.stopAll();
    }
    const next = runtime();
    await next.startCodeServer({ folder: workFolder() });
    await vi.waitFor(() => expect(existsSync(previousInstall)).toBe(false));
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('.tar.gz'))).toHaveLength(1);
    for (const [key, file] of Object.entries(profile)) {
      expect(readFileSync(file, 'utf8')).toBe(contents[key]);
    }
    await next.stopAll();
  });

  it('lists only editor install dirs as stale', async () => {
    const { root } = seedPreviousInstall();
    mkdirSync(path.join(root, CODE_SERVER_VERSION), { recursive: true });
    mkdirSync(path.join(root, '4.140.0-ah1'), { recursive: true });
    mkdirSync(path.join(root, 'downloads'), { recursive: true });
    symlinkSync(path.join(root, 'user-data'), path.join(root, '4.100.0'), 'junction');
    writeFileSync(path.join(root, '4.0.0'), 'a file, not an install');
    expect(
      (await staleInstallDirs(root, CODE_SERVER_VERSION)).map((d) => path.basename(d)),
    ).toEqual(['4.140.0-ah1', '4.145.0.partial', previousVersion]);
    expect(await staleInstallDirs(path.join(tmp, 'missing'), CODE_SERVER_VERSION)).toEqual([]);
  });
});

describe('shutdown', () => {
  it('stopCodeServer kills the process group and forgets the folder', async () => {
    const rt = runtime();
    const folder = workFolder();
    await rt.startCodeServer({ folder });
    await rt.stopCodeServer(folder);
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGTERM');
    expect(rt.list()).toEqual([]);

    await rt.startCodeServer({ folder });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('escalates to SIGKILL when the group ignores SIGTERM', async () => {
    const rt = runtime();
    await rt.startCodeServer({ folder: workFolder() });
    children[0].wrapperIgnoresTerm = true;
    await rt.stopAll();
    expect(processKill.mock.calls.map((c) => c[1]).filter((sig) => sig !== 0)).toEqual([
      'SIGTERM',
      'SIGKILL',
    ]);
    expect(children[0].groupAlive()).toBe(false);
  });

  it('SIGKILLs a descendant that survives SIGTERM after the wrapper exits', async () => {
    const rt = runtime();
    await rt.startCodeServer({ folder: workFolder() });
    children[0].descendant = 'ignoresTerm';
    await rt.stopAll();
    expect(children[0].signalCode).toBe('SIGTERM');
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGKILL');
    expect(children[0].groupAlive()).toBe(false);
  });

  it('reaps the group when the wrapper crashes after startup', async () => {
    const rt = runtime();
    await rt.startCodeServer({ folder: workFolder() });
    children[0].exit(1, null);
    await vi.waitFor(() => expect(children[0].groupAlive()).toBe(false));
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGTERM');
    expect(rt.list()).toEqual([]);
  });

  it('does not spawn when stopAll runs right after a start is requested', async () => {
    const rt = runtime();
    await rt.ensureCodeServer();
    const starting = rt.startCodeServer({ folder: workFolder() }).catch((e: unknown) => e);
    await rt.stopAll();
    const err = (await starting) as CodeServerError;
    expect(err.code).toBe('stopped');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not spawn when stopCodeServer runs right after a start is requested', async () => {
    const rt = runtime();
    await rt.ensureCodeServer();
    const folder = workFolder();
    const starting = rt.startCodeServer({ folder }).catch((e: unknown) => e);
    // Stop by a different spelling of the same folder: lookup is by real path.
    await rt.stopCodeServer(path.join(folder, '.'));
    const err = (await starting) as CodeServerError;
    expect(err.code).toBe('stopped');
    expect(spawnMock).not.toHaveBeenCalled();
    expect(rt.list()).toEqual([]);
  });

  it('keys a symlinked folder to its real path', async () => {
    const rt = runtime();
    const folder = workFolder();
    const link = path.join(tmp, 'link');
    symlinkSync(folder, link);
    const a = await rt.startCodeServer({ folder });
    const b = await rt.startCodeServer({ folder: link });
    expect(b).toBe(a);
    await rt.stopCodeServer(link);
    expect(rt.list()).toEqual([]);
  });

  it('stopAll signals every server before its first await, for the quit path', async () => {
    const rt = runtime();
    await rt.startCodeServer({ folder: workFolder('a') });
    await rt.startCodeServer({ folder: workFolder('b') });
    const done = rt.stopAll();
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGTERM');
    expect(processKill).toHaveBeenCalledWith(-children[1].pid, 'SIGTERM');
    await done;
    expect(rt.list()).toEqual([]);
    const err = (await rt
      .startCodeServer({ folder: workFolder('a') })
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('stopped');
  });

  it('uses taskkill /T on Windows', async () => {
    const rt = runtime({ platform: 'win32', arch: 'x64' });
    await rt.startCodeServer({ folder: workFolder() });
    const [, , opts] = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      { detached: boolean },
    ];
    expect(opts.detached).toBe(false);
    const stopping = rt.stopAll();
    const taskkill = execFileMock.mock.calls.find((c) => c[0] === 'taskkill');
    expect(taskkill?.[1]).toEqual(['/pid', String(children[0].pid), '/T', '/F']);
    children[0].exit(1, null);
    await stopping;
  });
});

describe('editor processes for local preview', () => {
  it('reports each editor from spawn, while still starting, until its tree is gone', async () => {
    const onProcessesChange = vi.fn();
    healthy = false;
    const rt = runtime({ onProcessesChange, healthTimeoutMs: 5_000 });
    const folder = workFolder();
    const started = rt.startCodeServer({ folder });
    // Spawned but not healthy yet: already excluded from the preview.
    await vi.waitFor(() => expect(rt.processes()).toHaveLength(1));
    const [proc] = rt.processes();
    expect(proc.pid).toBe(children[0].pid);
    expect(onProcessesChange).toHaveBeenCalledTimes(1);
    healthy = true;
    const instance = await started;
    expect(rt.processes()).toEqual([
      { pid: instance.pid, port: instance.port, folder: instance.folder },
    ]);

    // A descendant outliving the wrapper keeps the entry until the tree is gone.
    children[0].descendant = 'ignoresTerm';
    onProcessesChange.mockClear();
    await rt.stopCodeServer(folder);
    expect(rt.processes()).toEqual([]);
    expect(onProcessesChange).toHaveBeenCalled();
    expect(rt.rootDir).toBe(path.join(tmp, 'code-server'));
  });

  it('a listener error never breaks a start', async () => {
    const rt = runtime({
      onProcessesChange: () => {
        throw new Error('boom');
      },
    });
    await expect(rt.startCodeServer({ folder: workFolder() })).resolves.toBeTruthy();
  });
});

describe('codeServerEnv', () => {
  it('strips overrides case-insensitively and sets the hashed password', () => {
    const env = codeServerEnv(
      {
        Path: 'x',
        port: '1',
        VSCODE_IPC_HOOK_CLI: '/s',
        CS_DISABLE_PROXY: '1',
        NODE_OPTIONS: '--x',
      },
      sha256Hex('secret'),
    );
    expect(env).toEqual({
      Path: 'x',
      HASHED_PASSWORD: createHash('sha256').update('secret').digest('hex'),
    });
  });
});

describe('createCodeServerQuitGuard', () => {
  it('cancels quit until stopAll settles, then quits once and lets it through', async () => {
    let finish!: () => void;
    const stopAll = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const quit = vi.fn();
    const guard = createCodeServerQuitGuard({ stopAll, quit });
    const first = { preventDefault: vi.fn() };
    expect(guard(first)).toBe(false);
    expect(first.preventDefault).toHaveBeenCalled();

    const repeat = { preventDefault: vi.fn() };
    expect(guard(repeat)).toBe(false);
    expect(repeat.preventDefault).toHaveBeenCalled();
    expect(stopAll).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledTimes(1));
    const final = { preventDefault: vi.fn() };
    expect(guard(final)).toBe(true);
    expect(final.preventDefault).not.toHaveBeenCalled();
  });

  it('quits after the cap when a child never exits', async () => {
    const quit = vi.fn();
    const guard = createCodeServerQuitGuard({
      stopAll: () => new Promise<void>(() => {}),
      quit,
      maxWaitMs: 10,
    });
    guard({ preventDefault: () => {} });
    await vi.waitFor(() => expect(quit).toHaveBeenCalledTimes(1));
  });
});

describe('quit path with a running server', () => {
  it('holds quit until a server that ignores SIGTERM is SIGKILLed', async () => {
    const rt = runtime();
    await rt.startCodeServer({ folder: workFolder() });
    children[0].wrapperIgnoresTerm = true;
    const quit = vi.fn();
    const guard = createCodeServerQuitGuard({ stopAll: () => rt.stopAll(), quit });

    const event = { preventDefault: vi.fn() };
    expect(guard(event)).toBe(false);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGTERM');
    expect(quit).not.toHaveBeenCalled();
    expect(children[0].signalCode).toBeNull();

    await vi.waitFor(() => expect(quit).toHaveBeenCalledTimes(1));
    expect(children[0].signalCode).toBe('SIGKILL');
    expect(guard({ preventDefault: vi.fn() })).toBe(true);
  });
});

describe('stop during launch', () => {
  it('never spawns when stopped after the install but before spawn', async () => {
    const rt = runtime();
    const folder = workFolder();
    const err = (await rt
      .startCodeServer({
        folder,
        // 'start' fires after the install check, before the port and dir awaits.
        onProgress: (p) => {
          if (p.phase === 'start') void rt.stopCodeServer(folder);
        },
      })
      .catch((e: unknown) => e)) as CodeServerError;
    expect(err.code).toBe('stopped');
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('stop while the health check is in flight', () => {
  it.each(['stopCodeServer', 'stopAll'] as const)(
    'rejects with stopped when %s lands before a 200 health response',
    async (how) => {
      const rt = runtime();
      const folder = workFolder();
      await rt.ensureCodeServer();
      let respond!: (res: Response) => void;
      const realFetch = fetchMock.getMockImplementation() as (url: string) => Promise<Response>;
      fetchMock.mockImplementation((url: string) =>
        url.endsWith('/healthz')
          ? new Promise<Response>((resolve) => (respond = resolve))
          : realFetch(url),
      );
      const starting = rt.startCodeServer({ folder }).catch((e: unknown) => e);
      await vi.waitFor(() => expect(respond).toBeTypeOf('function'));
      await (how === 'stopAll' ? rt.stopAll() : rt.stopCodeServer(folder));
      respond(new Response('{"status":"alive"}', { status: 200 }));
      const err = (await starting) as CodeServerError;
      expect(err).toBeInstanceOf(CodeServerError);
      expect(err.code).toBe('stopped');
      expect(rt.list()).toEqual([]);
      expect(children[0].groupAlive()).toBe(false);
    },
  );
});

describe('code-server data dir isolation', () => {
  it('overrides LOCALAPPDATA on Windows and keeps the user value for the child', () => {
    const env = codeServerEnv({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'h', {
      platform: 'win32',
      dataDir: 'D:\\ah\\data',
    });
    expect(env.LOCALAPPDATA).toBe('D:\\ah\\data');
    expect(JSON.parse(env[RESTORE_ENV_KEY]!)).toEqual({
      LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    });
  });

  function runPreload(env: Record<string, string | undefined>) {
    const proc = { env: { ...env } };
    runInNewContext(CODE_SERVER_PRELOAD_SOURCE, { process: proc });
    return proc.env;
  }

  it('preload restores the user env in the forked server child', () => {
    const wrapperEnv = codeServerEnv(
      { XDG_DATA_HOME: '/home/me/.local/share', PATH: '/bin' },
      'h',
      {
        platform: 'linux',
        dataDir: '/ah/data',
      },
    );
    // The wrapper itself keeps the override.
    expect(runPreload(wrapperEnv).XDG_DATA_HOME).toBe('/ah/data');
    // Its child (fork adds CODE_SERVER_PARENT_PID) gets the user's value back.
    const childEnv = runPreload({ ...wrapperEnv, CODE_SERVER_PARENT_PID: '1' });
    expect(childEnv.XDG_DATA_HOME).toBe('/home/me/.local/share');
    expect(childEnv[RESTORE_ENV_KEY]).toBeUndefined();
    expect(childEnv.PATH).toBe('/bin');
  });

  it('preload unsets a data var the user never had', () => {
    const wrapperEnv = codeServerEnv({}, 'h', { platform: 'darwin', dataDir: '/ah/data' });
    const childEnv = runPreload({ ...wrapperEnv, CODE_SERVER_PARENT_PID: '1' });
    expect('XDG_DATA_HOME' in childEnv).toBe(false);
  });
});

describe('shared files', () => {
  it('concurrent starts each read a complete preload and config, written once', async () => {
    const rt = runtime();
    await rt.ensureCodeServer();
    const root = path.join(tmp, 'code-server');
    const preloadPath = path.join(root, 'agent-hub-preload.cjs');
    const configPath = path.join(root, 'config.yaml');
    const writes = vi.spyOn(fsPromisesForSpy, 'writeFile');
    const seen: Array<{ preload: string; config: string }> = [];
    spawnMock.mockImplementation(((_cmd: string, argv: string[]) => {
      // What the wrapper loads via --require and code-server via --config.
      seen.push({
        preload: readFileSync(argv[1], 'utf8'),
        config: readFileSync(argv[argv.indexOf('--config') + 1], 'utf8'),
      });
      const child = new FakeChild(6000 + children.length);
      children.push(child);
      return child;
    }) as unknown as typeof spawn);

    await Promise.all([
      rt.startCodeServer({ folder: workFolder('a') }),
      rt.startCodeServer({ folder: workFolder('b') }),
      rt.startCodeServer({ folder: workFolder('c') }),
    ]);

    expect(seen).toHaveLength(3);
    for (const s of seen) {
      expect(s.preload).toBe(CODE_SERVER_PRELOAD_SOURCE);
      expect(s.config).toBe('auth: password\n');
    }
    const targets = writes.mock.calls.map((c) => String(c[0]));
    // Never truncated in place: only temp siblings are written, once each.
    expect(targets).not.toContain(preloadPath);
    expect(targets).not.toContain(configPath);
    expect(targets.filter((t) => t.startsWith(`${preloadPath}.`))).toHaveLength(1);
    expect(targets.filter((t) => t.startsWith(`${configPath}.`))).toHaveLength(1);
    writes.mockRestore();
  });

  it('publishFile leaves an unchanged file alone and replaces a stale one', async () => {
    const target = path.join(tmp, 'f.txt');
    writeFileSync(target, 'old');
    const writes = vi.spyOn(fsPromisesForSpy, 'writeFile');
    await publishFile(target, 'old');
    expect(writes).not.toHaveBeenCalled();
    await publishFile(target, 'new');
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(String(writes.mock.calls[0][0])).toMatch(/f\.txt\.[0-9a-f]{12}\.tmp$/);
    expect(readdirSync(tmp).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    writes.mockRestore();
  });
});

describe('bundled Agent Hub extension', () => {
  const EXT_ID = 'agent-hub.agent-hub';

  function bundle(version: string) {
    const dist = path.join(tmp, 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, 'agent-hub.vsix'), `vsix ${version}`);
    writeFileSync(
      path.join(dist, 'bundle.json'),
      JSON.stringify({ id: EXT_ID, version, vsix: 'agent-hub.vsix' }),
    );
    return readBundledExtension(dist)!;
  }

  /** Lay out an extensions dir the way code-server's --install-extension leaves it. */
  function seedInstalled(extensionsDir: string, version: string) {
    const folder = `${EXT_ID}-${version}`;
    mkdirSync(path.join(extensionsDir, folder), { recursive: true });
    writeFileSync(path.join(extensionsDir, folder, 'package.json'), JSON.stringify({ version }));
    writeFileSync(
      path.join(extensionsDir, 'extensions.json'),
      JSON.stringify([{ identifier: { id: EXT_ID }, version, relativeLocation: folder }]),
    );
  }

  function installCalls() {
    return execFileMock.mock.calls.filter(([, args]) =>
      (args as string[]).includes('--install-extension'),
    );
  }
  function uninstallCalls() {
    return execFileMock.mock.calls.filter(([, args]) =>
      (args as string[]).includes('--uninstall-extension'),
    );
  }
  const root = () => path.join(tmp, 'code-server');
  const stockDir = () => path.join(root(), CODE_SERVER_VERSION, 'lib', 'vscode', 'extensions');
  const builtinsParent = () => path.join(root(), 'builtin-extensions');
  function serverArg(call: number, flag: string): string | undefined {
    const args = spawnMock.mock.calls[call][1] as string[];
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args[i + 1];
  }

  let installed: Array<{ vsix: string; contents: string; args: string[] }>;
  beforeEach(() => {
    installed = [];
    const base = execFileMock.getMockImplementation()!;
    execFileMock.mockImplementation(((
      file: string,
      args: string[],
      opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (args.includes('--install-extension')) {
        const vsix = args[args.indexOf('--install-extension') + 1];
        installed.push({ vsix, contents: readFileSync(vsix, 'utf8'), args });
        const dir = args[args.indexOf('--extensions-dir') + 1];
        seedInstalled(
          dir,
          JSON.parse(readFileSync(path.join(tmp, 'dist', 'bundle.json'), 'utf8')).version,
        );
        cb(null, '', '');
        return new EventEmitter();
      }
      if (args.includes('--uninstall-extension')) {
        const dir = args[args.indexOf('--extensions-dir') + 1];
        writeFileSync(path.join(dir, 'extensions.json'), '[]');
        cb(null, '', '');
        return new EventEmitter();
      }
      return (base as unknown as (...a: unknown[]) => unknown)(file, args, opts, cb);
    }) as unknown as typeof execFile);
  });

  it('builds it in with the stock builtins before the first server starts', async () => {
    const ext = bundle('0.1.0-ha');
    await runtime({ extension: ext }).startCodeServer({ folder: workFolder() });

    const dir = serverArg(0, '--builtin-extensions-dir')!;
    expect(dir).toBe(path.join(builtinsParent(), builtinExtensionsDirName(ext)));
    // Stock builtins are linked, not copied; top-level files are copied.
    expect(lstatSync(path.join(dir, 'git')).isSymbolicLink()).toBe(true);
    expect(realpathSync(path.join(dir, 'git'))).toBe(realpathSync(path.join(stockDir(), 'git')));
    expect(lstatSync(path.join(dir, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe('{"private":true}');
    expect(readFileSync(path.join(dir, `${EXT_ID}-0.1.0-ha`, 'package.json'), 'utf8')).toContain(
      '0.1.0-ha',
    );
    expect(readdirSync(builtinsParent())).toEqual([builtinExtensionsDirName(ext)]);

    // Unpacked into throwaway dirs, never the shared extensions or user data.
    const calls = installCalls();
    expect(calls).toHaveLength(1);
    const [cmd, args, opts] = calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(cmd).toBe(path.join(root(), CODE_SERVER_VERSION, 'lib', 'node'));
    expect(args[args.indexOf('--extensions-dir') + 1]).not.toBe(path.join(root(), 'extensions'));
    expect(args[args.indexOf('--user-data-dir') + 1]).not.toBe(path.join(root(), 'user-data'));
    expect(args[args.indexOf('--config') + 1]).toBe(path.join(root(), 'config.yaml'));
    expect(installed[0].contents).toBe('vsix 0.1.0-ha');
    expect(existsSync(installed[0].vsix)).toBe(false);
    expect(readdirSync(path.join(root(), 'extensions'))).toEqual([]);
    expect(opts.env.PASSWORD).toBeUndefined();
    expect(opts.env.XDG_DATA_HOME).toBe(path.join(root(), 'data'));
    expect(execFileMock.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      spawnMock.mock.invocationCallOrder[0],
    );
    expect(uninstallCalls()).toHaveLength(0);
  });

  it('reuses a complete dir on the next app run', async () => {
    const ext = bundle('0.1.0-ha');
    await runtime({ extension: ext }).startCodeServer({ folder: workFolder('a') });
    await runtime({ extension: ext }).startCodeServer({ folder: workFolder('b') });
    expect(installCalls()).toHaveLength(1);
    expect(serverArg(1, '--builtin-extensions-dir')).toBe(serverArg(0, '--builtin-extensions-dir'));
  });

  it('replaces the dir on a new version without touching the stock builtins', async () => {
    await runtime({ extension: bundle('0.1.0-ha') }).startCodeServer({ folder: workFolder('a') });
    const ext = bundle('0.2.0-hb');
    await runtime({ extension: ext }).startCodeServer({ folder: workFolder('b') });
    expect(installCalls()).toHaveLength(2);
    expect(readdirSync(builtinsParent())).toEqual([builtinExtensionsDirName(ext)]);
    expect(readFileSync(path.join(stockDir(), 'git', 'package.json'), 'utf8')).toBe(
      '{"name":"git"}',
    );
    expect(existsSync(path.join(stockDir(), 'node_modules', 'typescript'))).toBe(true);
  });

  it('replaces an incomplete dir left by an interrupted build', async () => {
    const ext = bundle('0.1.0-ha');
    const leftover = path.join(builtinsParent(), builtinExtensionsDirName(ext));
    mkdirSync(leftover, { recursive: true });
    symlinkSync(path.join(stockDir(), '..'), path.join(leftover, 'partial'), 'dir');
    await runtime({ extension: ext }).startCodeServer({ folder: workFolder() });
    expect(readdirSync(leftover)).toContain(`${EXT_ID}-0.1.0-ha`);
    expect(readdirSync(leftover)).not.toContain('partial');
  });

  it('removes the copy an earlier version installed into the Default profile', async () => {
    seedInstalled(path.join(root(), 'extensions'), '0.0.9');
    const logs: string[] = [];
    await runtime({ extension: bundle('0.1.0-ha'), log: (m) => logs.push(m) }).startCodeServer({
      folder: workFolder(),
    });
    const calls = uninstallCalls();
    expect(calls).toHaveLength(1);
    const args = calls[0][1] as string[];
    expect(args[args.indexOf('--uninstall-extension') + 1]).toBe(EXT_ID);
    expect(args[args.indexOf('--extensions-dir') + 1]).toBe(path.join(root(), 'extensions'));
    expect(logs.join('\n')).toMatch(/removed the Default-profile copy/);
    expect(serverArg(0, '--builtin-extensions-dir')).toBeDefined();
  });

  it('checks once per app run, not on every window', async () => {
    const rt = runtime({ extension: bundle('0.1.0-ha') });
    await rt.startCodeServer({ folder: workFolder('a') });
    await rt.startCodeServer({ folder: workFolder('b') });
    expect(installCalls()).toHaveLength(1);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('still opens the editor when the build fails, and retries on the next start', async () => {
    const ext = bundle('0.1.0-ha');
    const base = execFileMock.getMockImplementation()!;
    let failures = 1;
    execFileMock.mockImplementation(((
      file: string,
      args: string[],
      opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (args.includes('--install-extension') && failures-- > 0) {
        cb(new Error('install failed'), '', 'corrupt vsix');
        return new EventEmitter();
      }
      return (base as unknown as (...a: unknown[]) => unknown)(file, args, opts, cb);
    }) as unknown as typeof execFile);
    const logs: string[] = [];
    const rt = runtime({ extension: ext, log: (m) => logs.push(m) });
    await rt.startCodeServer({ folder: workFolder('a') });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(serverArg(0, '--builtin-extensions-dir')).toBeUndefined();
    expect(logs.join('\n')).toMatch(/installing the Agent Hub extension failed.*corrupt vsix/);
    expect(readdirSync(builtinsParent())).toEqual([]);
    await rt.startCodeServer({ folder: workFolder('b') });
    expect(installCalls()).toHaveLength(2);
    expect(serverArg(1, '--builtin-extensions-dir')).toBeDefined();
  });

  it('does nothing without a bundled extension', async () => {
    await runtime().startCodeServer({ folder: workFolder() });
    expect(installCalls()).toHaveLength(0);
    expect(serverArg(0, '--builtin-extensions-dir')).toBeUndefined();
  });

  it('removeBuiltinExtensionsDir never follows a link into its target', async () => {
    const target = path.join(tmp, 'target');
    mkdirSync(path.join(target, 'inner'), { recursive: true });
    writeFileSync(path.join(target, 'inner', 'keep.txt'), 'keep');
    const dir = path.join(tmp, 'links');
    mkdirSync(dir);
    symlinkSync(target, path.join(dir, 'linked'), 'dir');
    mkdirSync(path.join(dir, 'own'));
    await removeBuiltinExtensionsDir(dir);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(path.join(target, 'inner', 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('treats a version queued in .obsolete as not installed', async () => {
    const extensionsDir = path.join(tmp, 'code-server', 'extensions');
    seedInstalled(extensionsDir, '0.1.0-ha');
    const ext = { id: EXT_ID, version: '0.1.0-ha' };
    expect(await isBundledExtensionInstalled(extensionsDir, ext)).toBe(true);
    writeFileSync(
      path.join(extensionsDir, '.obsolete'),
      JSON.stringify({ [`${EXT_ID}-0.1.0-ha`]: true }),
    );
    expect(await isBundledExtensionInstalled(extensionsDir, ext)).toBe(false);
  });

  it('treats a listed version whose folder is gone as not installed', async () => {
    const extensionsDir = path.join(tmp, 'code-server', 'extensions');
    seedInstalled(extensionsDir, '0.1.0-ha');
    rmSync(path.join(extensionsDir, `${EXT_ID}-0.1.0-ha`), { recursive: true });
    expect(
      await isBundledExtensionInstalled(extensionsDir, { id: EXT_ID, version: '0.1.0-ha' }),
    ).toBe(false);
  });

  it('readBundledExtension returns null when the extension was not built', () => {
    expect(readBundledExtension(path.join(tmp, 'missing'))).toBeNull();
    const dist = path.join(tmp, 'dist');
    mkdirSync(dist);
    writeFileSync(
      path.join(dist, 'bundle.json'),
      JSON.stringify({ id: EXT_ID, version: '1', vsix: '../escape.vsix' }),
    );
    expect(readBundledExtension(dist)).toBeNull();
  });
});

describe('editor bridge env', () => {
  it('passes Code mode env through to the server and its extension host', async () => {
    await runtime().startCodeServer({
      folder: workFolder(),
      env: { AGENT_HUB_CODE_MODE_BRIDGE_PORT: '5000', AGENT_HUB_CODE_MODE_BRIDGE_TOKEN: 't' },
    });
    const opts = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(opts.env.AGENT_HUB_CODE_MODE_BRIDGE_PORT).toBe('5000');
    expect(opts.env.AGENT_HUB_CODE_MODE_BRIDGE_TOKEN).toBe('t');
  });

  it('refuses names outside the Code mode prefix', () => {
    expect(() => codeServerEnv({}, 'h', undefined, { PASSWORD: 'x' })).toThrow(CodeServerError);
    expect(() => codeServerEnv({}, 'h', undefined, { NODE_OPTIONS: '--inspect' })).toThrow(
      /Refusing to pass NODE_OPTIONS/,
    );
  });

  it('drops Code mode values inherited from the app env', () => {
    const env = codeServerEnv({ AGENT_HUB_CODE_MODE_BRIDGE_TOKEN: 'stale', PATH: '/bin' }, 'h');
    expect(env.AGENT_HUB_CODE_MODE_BRIDGE_TOKEN).toBeUndefined();
    expect(env.PATH).toBe('/bin');
  });
});

describe('server owners', () => {
  it('runs one server per owner on a shared folder, each with its own env', async () => {
    const rt = runtime();
    const folder = workFolder();
    const a = await rt.startCodeServer({
      folder,
      owner: 's1',
      env: { AGENT_HUB_CODE_MODE_BRIDGE_TOKEN: 'tok-1' },
    });
    const b = await rt.startCodeServer({
      folder,
      owner: 's2',
      env: { AGENT_HUB_CODE_MODE_BRIDGE_TOKEN: 'tok-2' },
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(a.port).not.toBe(b.port);
    expect(a.folder).toBe(b.folder);
    const envs = spawnMock.mock.calls.map(
      (c) => (c[2] as { env: NodeJS.ProcessEnv }).env.AGENT_HUB_CODE_MODE_BRIDGE_TOKEN,
    );
    expect(envs).toEqual(['tok-1', 'tok-2']);
    // The same owner reuses its server.
    expect(await rt.startCodeServer({ folder, owner: 's1' })).toBe(a);

    await rt.stopCodeServer(folder, 's1');
    expect(children[0].wrapperAlive).toBe(false);
    expect(children[1].wrapperAlive).toBe(true);
    expect(rt.list()).toEqual([b]);
  });
});

it('flushes hosted layouts before stopping servers on application quit', async () => {
  let flushed!: () => void;
  const prepareLayouts = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        flushed = resolve;
      }),
  );
  const stopAll = vi.fn(async () => {});
  const quit = vi.fn();
  const guard = createCodeServerQuitGuard({ prepareLayouts, stopAll, quit });
  const event = { preventDefault: vi.fn() };
  guard(event);
  guard(event);
  expect(prepareLayouts).toHaveBeenCalledOnce();
  expect(stopAll).not.toHaveBeenCalled();
  expect(quit).not.toHaveBeenCalled();
  flushed();
  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  expect(stopAll).toHaveBeenCalledOnce();
  expect(guard(event)).toBe(true);
});
