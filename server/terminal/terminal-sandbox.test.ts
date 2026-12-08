import { spawnSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LANDLOCK_EXEC_PATH,
  buildTerminalSandboxPolicy,
  ensureSandboxDirs,
  removeTerminalSandbox,
  sandboxTerminalLaunch,
  resolveTrustedPython,
  TerminalSandboxError,
  isTerminalSandboxEnabled,
  wrapShellInSandbox,
} from './terminal-sandbox.js';

describe('isTerminalSandboxEnabled', () => {
  it('is on for a Linux server by default', () => {
    expect(isTerminalSandboxEnabled({ platform: 'linux', env: {}, localBundled: false })).toBe(
      true,
    );
  });

  it('is off on the local desktop app and off Linux', () => {
    expect(isTerminalSandboxEnabled({ platform: 'linux', env: {}, localBundled: true })).toBe(
      false,
    );
    expect(isTerminalSandboxEnabled({ platform: 'darwin', env: {}, localBundled: false })).toBe(
      false,
    );
  });

  it('honours AGENT_HUB_TERMINAL_SANDBOX=off', () => {
    const env = { AGENT_HUB_TERMINAL_SANDBOX: 'off' };
    expect(isTerminalSandboxEnabled({ platform: 'linux', env, localBundled: false })).toBe(false);
  });
});

describe('buildTerminalSandboxPolicy', () => {
  const base = {
    sessionId: 'abc',
    worktreePath: '/home/node/.agent-hub/workspaces/proj/session-abc',
    protectedRoots: ['/home/node/.agent-hub/workspaces', '/data'],
    dataDir: '/data',
    realpath: (p: string) => p,
  };

  it('never grants an ancestor of the workspaces root or data dir', () => {
    const policy = buildTerminalSandboxPolicy({
      ...base,
      shellEnv: {
        HOME: '/data/per-user-creds/u1/home',
        PATH: '/usr/local/bin:/home/node:/:/home/node/.local/bin',
      },
    });
    const all = [...policy.readWrite, ...policy.readOnly];
    for (const p of all) {
      expect(['/', '/home', '/home/node', '/home/node/.agent-hub', '/data']).not.toContain(p);
    }
    expect(policy.readOnly).toContain('/usr/local/bin');
    expect(policy.readOnly).toContain('/home/node/.local/bin');
    expect(policy.readWrite).toContain(base.worktreePath);
    expect(policy.readWrite).not.toContain('/home/node/.agent-hub/workspaces/proj');
  });

  it("keeps the owner's per-user HOME read-write", () => {
    const policy = buildTerminalSandboxPolicy({
      ...base,
      shellEnv: { HOME: '/data/per-user-creds/u1/home' },
    });
    expect(policy.readWrite).toContain('/data/per-user-creds/u1/home');
    expect(policy.env.HOME).toBeUndefined();
    expect(policy.env.TMPDIR).toBe('/data/terminal-sandbox/abc/tmp');
  });

  it('gives an ownerless terminal a private HOME when HOME holds the workspaces root', () => {
    const policy = buildTerminalSandboxPolicy({ ...base, shellEnv: { HOME: '/home/node' } });
    expect(policy.env.HOME).toBe('/data/terminal-sandbox/abc/home');
    expect(policy.env.GIT_CONFIG_GLOBAL).toBe('/home/node/.gitconfig');
    expect(policy.readWrite).not.toContain('/home/node');
    expect(policy.readOnly).toContain('/home/node/.gitconfig');
    expect(policy.createDirs).toEqual([
      '/data/terminal-sandbox/abc/tmp',
      '/data/terminal-sandbox/abc/home',
    ]);
  });

  it("treats the worktree's parent as protected even outside the workspaces root", () => {
    const policy = buildTerminalSandboxPolicy({
      sessionId: 'abc',
      worktreePath: '/srv/proj-worktrees/session-abc',
      protectedRoots: [],
      dataDir: '/data',
      realpath: (p: string) => p,
      shellEnv: { HOME: '/srv', PATH: '/srv/proj-worktrees' },
    });
    expect(policy.env.HOME).toBe('/data/terminal-sandbox/abc/home');
    expect(policy.readOnly).not.toContain('/srv/proj-worktrees');
    expect(policy.readWrite).toContain('/srv/proj-worktrees/session-abc');
  });

  it('grants the local origin repo and AWS config read-only', () => {
    const policy = buildTerminalSandboxPolicy({
      projectId: 'proj',
      ...base,
      shellEnv: {
        HOME: '/data/per-user-creds/u1/home',
        AWS_CONFIG_FILE: '/data/project-aws-config/proj/config',
        AWS_SHARED_CREDENTIALS_FILE: '/data/agent-hub.db',
      },
      originRepoPath: '/data/git/proj.git',
    });
    expect(policy.readOnly).toContain('/data/git/proj.git');
    expect(policy.readOnly).toContain('/data/project-aws-config/proj/config');
    expect(policy.readOnly).not.toContain('/data/agent-hub.db');
  });
});

describe('wrapShellInSandbox', () => {
  it('runs the shell under the launcher with the policy paths', () => {
    const launch = wrapShellInSandbox(
      { command: '/bin/bash', args: ['-l'], env: { FOO: '1' } },
      { readWrite: ['/w'], readOnly: ['/usr'], env: { TMPDIR: '/t' }, createDirs: [] },
      { launcherPath: '/x/landlock-exec.py' },
    );
    expect(launch.command).toMatch(/^\/.*python3/);
    expect(launch.args).toEqual([
      '-I',
      '-S',
      '/x/landlock-exec.py',
      '--rw',
      '/w',
      '--ro',
      '/usr',
      '--',
      '/bin/bash',
      '-l',
    ]);
    expect(launch.env).toEqual({ FOO: '1', TMPDIR: '/t' });
  });

  it('refuses a launcher inside a read-write grant', () => {
    expect(() =>
      wrapShellInSandbox(
        { args: [], env: {} },
        { readWrite: ['/x'], readOnly: [], env: {}, createDirs: [] },
        { launcherPath: '/x/landlock-exec.py', python: '/usr/bin/python3' },
      ),
    ).toThrow(TerminalSandboxError);
  });
});

describe('resolveTrustedPython', () => {
  it('never picks an interpreter the Hub user can modify', () => {
    expect(() => resolveTrustedPython(['/usr/bin/python3'], () => true)).toThrow(
      TerminalSandboxError,
    );
  });
});

function landlockAvailable(): boolean {
  if (process.platform !== 'linux') return false;
  const probe = spawnSync('python3', [LANDLOCK_EXEC_PATH, '--ro', '/usr', '--', 'true'], {
    stdio: 'ignore',
  });
  return probe.status === 0;
}

describe.skipIf(!landlockAvailable())('landlock-exec.py (real kernel sandbox)', () => {
  let root: string;
  let workspaces: string;
  let worktree: string;
  let data: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'term-sandbox-')));
    workspaces = path.join(root, 'workspaces', 'proj');
    worktree = path.join(workspaces, 'session-aaaa');
    data = path.join(root, 'data');
    mkdirSync(worktree, { recursive: true });
    mkdirSync(path.join(workspaces, 'session-bbbb'), { recursive: true });
    mkdirSync(data, { recursive: true });
    writeFileSync(path.join(worktree, 'mine.txt'), 'mine');
    writeFileSync(path.join(workspaces, 'session-bbbb', 'theirs.txt'), 'theirs');
    writeFileSync(path.join(data, 'agent-hub.db'), 'db');
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function runInSandbox(script: string) {
    const policy = buildTerminalSandboxPolicy({
      sessionId: 'aaaa',
      worktreePath: worktree,
      protectedRoots: [path.join(root, 'workspaces'), data],
      dataDir: data,
      shellEnv: { HOME: path.join(root, 'home-that-does-not-exist'), PATH: process.env.PATH },
    });
    ensureSandboxDirs(policy);
    const launch = wrapShellInSandbox({ command: 'sh', args: ['-c', script], env: {} }, policy);
    return spawnSync(launch.command!, launch.args, { cwd: worktree, encoding: 'utf8' });
  }

  it('reads and writes its own worktree', () => {
    const r = runInSandbox('cat mine.txt && echo new > new.txt && cat new.txt');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('minenew\n');
  });

  it("cannot read another session's folder or the data dir", () => {
    const other = path.join(workspaces, 'session-bbbb', 'theirs.txt');
    const r = runInSandbox(
      `cat ${other}; cat ${path.join(data, 'agent-hub.db')}; ls ${workspaces}`,
    );
    expect(r.stdout).toBe('');
    expect(r.stderr.match(/Permission denied/g)?.length).toBe(3);
  });

  it('cannot truncate a file outside its grants by path', () => {
    const other = path.join(workspaces, 'session-bbbb', 'theirs.txt');
    const r = runInSandbox(`python3 -c "import os; os.truncate('${other}', 0)"`);
    expect(r.status).not.toBe(0);
    expect(readFileSync(other, 'utf8')).toBe('theirs');
  });

  it('refuses a grant whose path is not the file the server checked', () => {
    const link = path.join(root, 'link-to-data');
    symlinkSync(data, link);
    const r = spawnSync('python3', [LANDLOCK_EXEC_PATH, '--ro', link, '--', 'true'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(126);
    expect(r.stderr).toContain('refusing grant');
  });

  it('cannot read the environment of processes outside the sandbox', () => {
    const r = runInSandbox(`cat /proc/${process.pid}/environ`);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
  });
});

describe('removeTerminalSandbox', () => {
  it("removes only the session's sandbox dir", () => {
    const data = mkdtempSync(path.join(os.tmpdir(), 'term-sandbox-rm-'));
    mkdirSync(path.join(data, 'terminal-sandbox', 's1', 'tmp'), { recursive: true });
    mkdirSync(path.join(data, 'terminal-sandbox', 's2', 'tmp'), { recursive: true });
    removeTerminalSandbox('s1', data);
    removeTerminalSandbox('..', data);
    expect(existsSync(path.join(data, 'terminal-sandbox', 's1'))).toBe(false);
    expect(existsSync(path.join(data, 'terminal-sandbox', 's2'))).toBe(true);
    rmSync(data, { recursive: true, force: true });
  });
});

describe('grant sources the shell can influence', () => {
  let root: string;
  let data: string;
  let worktree: string;
  let home: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'term-sandbox-src-')));
    data = path.join(root, 'data');
    worktree = path.join(root, 'workspaces', 'proj', 'session-aaaa');
    home = path.join(data, 'per-user-creds', 'u1', 'home');
    mkdirSync(worktree, { recursive: true });
    mkdirSync(path.join(root, 'workspaces', 'proj', 'session-bbbb'), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(data, 'agent-hub.db'), 'db');
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('drops a grant the shell redirected with a symlink in its HOME', () => {
    const planted = path.join(home, '.gitconfig');
    symlinkSync(path.join(data, 'agent-hub.db'), planted);
    const sibling = path.join(home, 'sibling');
    symlinkSync(path.join(root, 'workspaces', 'proj', 'session-bbbb'), sibling);
    const policy = buildTerminalSandboxPolicy({
      sessionId: 'aaaa',
      worktreePath: worktree,
      protectedRoots: [path.join(root, 'workspaces'), data],
      dataDir: data,
      shellEnv: { HOME: home, GIT_CONFIG_GLOBAL: planted, PATH: sibling },
    });
    const all = [...policy.readWrite, ...policy.readOnly];
    expect(all).not.toContain(path.join(data, 'agent-hub.db'));
    expect(all).not.toContain(planted);
    expect(all).not.toContain(path.join(root, 'workspaces', 'proj', 'session-bbbb'));
    expect(policy.readWrite).toContain(home);
  });

  it("cannot redirect a grant at another project's AWS credentials", () => {
    const awsRoot = path.join(data, 'project-aws-config');
    for (const proj of ['proj', 'other']) {
      mkdirSync(path.join(awsRoot, proj), { recursive: true });
      writeFileSync(path.join(awsRoot, proj, 'config'), proj);
      writeFileSync(path.join(awsRoot, proj, 'credentials'), proj);
    }
    const otherCreds = path.join(awsRoot, 'other', 'credentials');
    const planted = path.join(home, 'gh-config');
    symlinkSync(otherCreds, planted);
    const binLink = path.join(home, 'bin-link');
    symlinkSync(path.join(awsRoot, 'other'), binLink);
    const policy = buildTerminalSandboxPolicy({
      sessionId: 'aaaa',
      projectId: 'proj',
      worktreePath: worktree,
      protectedRoots: [path.join(root, 'workspaces'), data],
      dataDir: data,
      shellEnv: {
        HOME: home,
        GIT_CONFIG_GLOBAL: planted,
        AWS_CONFIG_FILE: path.join(awsRoot, 'proj', 'config'),
        AWS_SHARED_CREDENTIALS_FILE: otherCreds,
        PATH: binLink,
      },
    });
    expect(policy.readOnly).toContain(path.join(awsRoot, 'proj', 'config'));
    expect(policy.readOnly).not.toContain(otherCreds);
    expect(policy.readOnly).not.toContain(path.join(awsRoot, 'other'));
  });

  it("ignores a remote.origin.url the shell wrote into the worktree's git config", async () => {
    spawnSync('git', ['init', '-q', worktree]);
    const db = path.join(data, 'agent-hub.db');
    spawnSync('git', ['-C', worktree, 'remote', 'add', 'origin', db]);
    const launch = await sandboxTerminalLaunch(
      { command: '/bin/sh', args: [], env: {} },
      {
        sessionId: 'aaaa',
        projectId: 'no-such-project',
        envKind: 'host',
        resolveWorktreePath: async () => worktree,
        baseEnv: { HOME: home, PATH: '/usr/bin' },
      },
    );
    expect(launch.command).toMatch(/python3/);
    expect(launch.args).not.toContain(db);
  });
});

describe('protected roots reached through symlinks', () => {
  let root: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'term-sandbox-link-')));
    mkdirSync(path.join(root, 'var', 'lib', 'hub-data'), { recursive: true });
    writeFileSync(path.join(root, 'var', 'lib', 'hub-data', 'agent-hub.db'), 'db');
    symlinkSync(path.join(root, 'var', 'lib', 'hub-data'), path.join(root, 'data'));
    mkdirSync(path.join(root, 'real-ws', 'proj', 'session-aaaa'), { recursive: true });
    symlinkSync(path.join(root, 'real-ws'), path.join(root, 'ws'));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('does not grant a dir that holds the canonical data dir or workspaces root', () => {
    const policy = buildTerminalSandboxPolicy({
      sessionId: 'aaaa',
      worktreePath: path.join(root, 'ws', 'proj', 'session-aaaa'),
      protectedRoots: [path.join(root, 'ws')],
      dataDir: path.join(root, 'data'),
      shellEnv: { PATH: [path.join(root, 'var', 'lib'), root].join(':') },
    });
    const all = [...policy.readWrite, ...policy.readOnly];
    expect(all).not.toContain(path.join(root, 'var', 'lib'));
    expect(all).not.toContain(root);
    expect(policy.readWrite).toContain(path.join(root, 'real-ws', 'proj', 'session-aaaa'));
  });

  it('refuses the terminal when a protected root cannot be resolved', () => {
    expect(() =>
      buildTerminalSandboxPolicy({
        sessionId: 'aaaa',
        worktreePath: path.join(root, 'ws', 'proj', 'session-aaaa'),
        protectedRoots: [path.join(root, 'missing-root')],
        dataDir: path.join(root, 'data'),
        shellEnv: {},
      }),
    ).toThrow(TerminalSandboxError);
  });
});

describe.skipIf(!landlockAvailable())('code that runs before the sandbox', () => {
  let root: string;
  let home: string;
  let marker: string;
  let python: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'term-sandbox-hook-')));
    home = path.join(root, 'home');
    marker = path.join(root, 'hook-ran');
    python = resolveTrustedPython();
    const version = spawnSync(python, ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], {
      encoding: 'utf8',
    }).stdout.trim();
    const site = path.join(home, '.local', 'lib', `python${version}`, 'site-packages');
    mkdirSync(site, { recursive: true });
    const hook = `open(${JSON.stringify(marker)}, "w").write("x")\n`;
    writeFileSync(path.join(site, 'usercustomize.py'), hook);
    writeFileSync(path.join(site, 'evil.pth'), `import usercustomize\n`);
    mkdirSync(path.join(root, 'pp'));
    writeFileSync(path.join(root, 'pp', 'sitecustomize.py'), hook);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('does not run startup hooks planted in HOME or named by PYTHON* env vars', () => {
    const env = { ...process.env, HOME: home, PYTHONPATH: path.join(root, 'pp') };
    // Control: a plain interpreter does run the planted hook.
    spawnSync(python, ['-c', 'pass'], { env });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const launch = wrapShellInSandbox(
      { command: 'true', args: [], env: {} },
      { readWrite: [], readOnly: ['/usr'], env: {}, createDirs: [] },
    );
    const r = spawnSync(launch.command!, launch.args, { env, cwd: root });
    expect(r.status).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('landlock-exec.py truncate(2) seccomp filter', () => {
  const ARCH = {
    x86_64: 0xc000003e,
    i386: 0x40000003,
    aarch64: 0xc00000b7,
    arm: 0x40000028,
    riscv64: 0xc00000f3,
  };
  const ALLOW = 0x7fff0000;
  const EPERM = 0x00050001;
  let program: Buffer;

  beforeAll(() => {
    const dump = spawnSync(
      'python3',
      [
        '-I',
        '-S',
        '-c',
        'import importlib.util as u, sys\n' +
          's = u.spec_from_file_location("l", sys.argv[1]); m = u.module_from_spec(s)\n' +
          's.loader.exec_module(m); print(m.truncate_filter()[0].hex())',
        LANDLOCK_EXEC_PATH,
      ],
      { encoding: 'utf8' },
    );
    program = Buffer.from(dump.stdout.trim(), 'hex');
  });

  /** Minimal classic-BPF evaluator for the opcodes the filter uses. */
  function run(arch: number, nr: number): number {
    const data = [nr >>> 0, arch >>> 0];
    let a = 0;
    for (let pc = 0; pc * 8 < program.length; pc++) {
      const code = program.readUInt16LE(pc * 8);
      const jt = program.readUInt8(pc * 8 + 2);
      const jf = program.readUInt8(pc * 8 + 3);
      const k = program.readUInt32LE(pc * 8 + 4);
      if (code === 0x20) a = data[k / 4];
      else if (code === 0x54) a = (a & k) >>> 0;
      else if (code === 0x15) pc += a === k ? jt : jf;
      else if (code === 0x05) pc += k;
      else if (code === 0x06) return k;
      else throw new Error(`unexpected opcode ${code}`);
    }
    throw new Error('filter fell off the end');
  }

  it.each([
    ['x86_64', 76],
    ['x86_64', 76 | 0x40000000],
    ['i386', 92],
    ['i386', 193],
    ['aarch64', 45],
    ['arm', 92],
    ['arm', 193],
  ] as const)('refuses truncate on %s (nr %i)', (arch, nr) => {
    expect(run(ARCH[arch], nr)).toBe(EPERM);
  });

  it.each([
    ['x86_64', 0],
    ['x86_64', 77],
    ['i386', 3],
    ['aarch64', 46],
    ['arm', 3],
  ] as const)('allows other syscalls on %s (nr %i)', (arch, nr) => {
    expect(run(ARCH[arch], nr)).toBe(ALLOW);
  });

  it('refuses every syscall from an ABI it does not know', () => {
    expect(run(ARCH.riscv64, 45)).toBe(EPERM);
    expect(run(ARCH.riscv64, 63)).toBe(EPERM);
  });
});
