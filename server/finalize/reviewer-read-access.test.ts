import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  checkReviewerReadAccess,
  coerceReviewerSandboxMode,
  isWorktreeReadTool,
  LANDLOCK_EXEC_PATH,
  landlockLaunch,
  probeLandlockLauncher,
  diffOnlyReviewNotice,
  emptyReviewerToolStats,
  looksLikeSandboxDenial,
  recordReviewerToolResult,
  resetReviewerReadCheckCache,
  reviewerReadsAllDenied,
  ReviewerWorktreeUnreadableError,
} from './reviewer-read-access.js';

const BWRAP_ERROR =
  "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces. On e.g. debian this can be enabled with 'sysctl kernel.unprivileged_userns_clone=1'.";

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill(): boolean {
    return true;
  }
}

type Behaviour = { stdout?: string; stderr?: string; code: number };

function probeSpawn(byBin: Behaviour | Record<string, Behaviour>) {
  const calls: Array<{ bin: string; args: string[]; cwd?: string }> = [];
  const fn = vi.fn((bin: string, args: string[], opts: { cwd?: string }) => {
    calls.push({ bin, args, cwd: opts?.cwd });
    const behaviour: Behaviour =
      'code' in byBin ? (byBin as Behaviour) : (byBin as Record<string, Behaviour>)[bin]!;
    const proc = new FakeProc();
    setImmediate(() => {
      if (behaviour.stdout) proc.stdout.emit('data', Buffer.from(behaviour.stdout));
      if (behaviour.stderr) proc.stderr.emit('data', Buffer.from(behaviour.stderr));
      proc.emit('close', behaviour.code);
    });
    return proc;
  });
  return { fn: fn as unknown as typeof import('child_process').spawn, calls, mock: fn };
}

let dir: string;
beforeEach(() => {
  resetReviewerReadCheckCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-access-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo"}\n');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const base = (spawnFn: typeof import('child_process').spawn) => ({
  engine: 'codex-cli' as const,
  cwd: dir,
  setting: 'auto' as const,
  codexBin: '/fake/codex',
  env: { PATH: '/usr/bin' },
  spawnFn,
});

describe('checkReviewerReadAccess', () => {
  it('keeps the sandbox when Codex reads the file inside it', async () => {
    const { fn, calls } = probeSpawn({ stdout: '{"name":"demo"}\n', code: 0 });
    const d = await checkReviewerReadAccess(base(fn));
    expect(d).toEqual({ mode: 'sandbox', file: 'package.json' });
    expect(calls[0]).toEqual({
      bin: '/fake/codex',
      args: [
        'sandbox',
        '-P',
        ':read-only',
        '-C',
        dir,
        '--',
        'head',
        '-c',
        '64',
        '--',
        'package.json',
      ],
      cwd: dir,
    });
  });

  const DENIED_THEN = (python3: Behaviour) => ({
    '/fake/codex': { stderr: BWRAP_ERROR, code: 1 },
    python3,
  });

  it.skipIf(process.platform !== 'linux')(
    'falls back to guarded mode when the sandbox is denied and Landlock works, and caches both',
    async () => {
      const { fn, calls, mock } = probeSpawn(DENIED_THEN({ stdout: '{"name":"demo"}\n', code: 0 }));
      const first = await checkReviewerReadAccess(base(fn));
      expect(first.mode).toBe('guarded');
      expect(first.sandboxError).toContain('No permissions to create a new namespace');
      const ll = calls.find((c) => c.bin === 'python3')!;
      expect(ll.args.slice(0, 2)).toEqual(['-I', LANDLOCK_EXEC_PATH]);
      expect(ll.args).toContain('package.json');
      expect((await checkReviewerReadAccess(base(fn))).mode).toBe('guarded');
      expect(mock).toHaveBeenCalledTimes(2);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'shares one probe of each kind between turns that start together',
    async () => {
      const { fn, calls } = probeSpawn(DENIED_THEN({ stdout: '{"name":"demo"}\n', code: 0 }));
      const [a, b, c] = await Promise.all([
        checkReviewerReadAccess(base(fn)),
        checkReviewerReadAccess(base(fn)),
        checkReviewerReadAccess(base(fn)),
      ]);
      expect([a.mode, b.mode, c.mode]).toEqual(['guarded', 'guarded', 'guarded']);
      expect(calls.filter((x) => x.bin === '/fake/codex')).toHaveLength(1);
      expect(calls.filter((x) => x.bin === 'python3')).toHaveLength(1);
    },
  );

  it('does not keep an inconclusive probe shared after it settles', async () => {
    const { fn, mock } = probeSpawn({
      stderr: "error: unrecognized subcommand 'sandbox'",
      code: 2,
    });
    await Promise.all([checkReviewerReadAccess(base(fn)), checkReviewerReadAccess(base(fn))]);
    expect(mock).toHaveBeenCalledTimes(1);
    await checkReviewerReadAccess(base(fn));
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('fails as unreadable when the sandbox is denied and Landlock cannot enforce read-only', async () => {
    const { fn } = probeSpawn(
      DENIED_THEN({
        stderr: 'landlock-exec: Landlock is not available (Function not implemented)',
        code: 70,
      }),
    );
    const err = await checkReviewerReadAccess(base(fn)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewerWorktreeUnreadableError);
    expect((err as Error).message).toContain(
      'the Landlock fallback that keeps the reviewer read-only is unavailable',
    );
  });

  it('fails closed when the Landlock probe lets a write through', async () => {
    const { fn } = probeSpawn({ stderr: 'landlock did not refuse a write', code: 3 });
    await expect(
      checkReviewerReadAccess({ ...base(fn), setting: 'guarded' }),
    ).rejects.toBeInstanceOf(ReviewerWorktreeUnreadableError);
  });

  it('fails as unreadable when the setting forbids the fallback', async () => {
    const { fn } = probeSpawn({ stderr: BWRAP_ERROR, code: 1 });
    const err = await checkReviewerReadAccess({ ...base(fn), setting: 'sandbox' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ReviewerWorktreeUnreadableError);
    expect((err as Error).message).toMatch(
      /^The reviewer could not read the worktree: Codex's read-only sandbox cannot run on this host \(bwrap: No permissions/,
    );
  });

  it('keeps the sandbox and does not cache when the probe itself does not work', async () => {
    const { fn, mock } = probeSpawn({ stderr: "error: unexpected argument '-P'", code: 2 });
    expect((await checkReviewerReadAccess(base(fn))).mode).toBe('sandbox');
    await checkReviewerReadAccess(base(fn));
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform !== 'linux')(
    'guarded mode skips the Codex probe but still proves Landlock',
    async () => {
      const { fn, calls } = probeSpawn({ stdout: '{"name":"demo"}\n', code: 0 });
      expect((await checkReviewerReadAccess({ ...base(fn), setting: 'guarded' })).mode).toBe(
        'guarded',
      );
      expect(calls.map((c) => c.bin)).toEqual(['python3']);
    },
  );

  it('skips every probe for engines with no reviewer sandbox', async () => {
    const { fn, mock } = probeSpawn({ code: 0 });
    expect((await checkReviewerReadAccess({ ...base(fn), engine: 'claude-code' })).mode).toBe(
      'unsandboxed',
    );
    expect(mock).not.toHaveBeenCalled();
  });

  it('prefers a changed file and fails when nothing in the worktree is readable', async () => {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    const { fn } = probeSpawn({ stdout: 'export const a = 1;\n', code: 0 });
    expect(
      (await checkReviewerReadAccess({ ...base(fn), preferredFiles: ['src/a.ts'] })).file,
    ).toBe('src/a.ts');
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'read-access-empty-'));
    try {
      await expect(
        checkReviewerReadAccess({ ...base(fn), cwd: empty, engine: 'claude-code' }),
      ).rejects.toBeInstanceOf(ReviewerWorktreeUnreadableError);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('tool result accounting', () => {
  const cat = { tool: 'Bash', input: { command: "/bin/bash -lc 'cat server/foo.ts'" } };
  const npmTest = { tool: 'Bash', input: { command: 'npm test' } };

  it('flags a review whose every file read the sandbox refused', () => {
    const s = emptyReviewerToolStats();
    recordReviewerToolResult(s, cat, { isError: true, output: BWRAP_ERROR });
    recordReviewerToolResult(s, cat, { isError: true, output: BWRAP_ERROR });
    expect(reviewerReadsAllDenied(s)).toBe(true);
  });

  it('still flags it when an unrelated tool call succeeded', () => {
    const s = emptyReviewerToolStats();
    recordReviewerToolResult(s, cat, { isError: true, output: BWRAP_ERROR });
    recordReviewerToolResult(s, npmTest, { isError: false, output: 'ok' });
    recordReviewerToolResult(s, { tool: 'web_search', input: {} }, { isError: false, output: 'x' });
    expect(s).toEqual({ readAttempts: 1, readSuccesses: 0, sandboxDenials: 1 });
    expect(reviewerReadsAllDenied(s)).toBe(true);
  });

  it('does not flag a review with a successful read or with ordinary failures', () => {
    const ok = emptyReviewerToolStats();
    recordReviewerToolResult(ok, cat, { isError: true, output: BWRAP_ERROR });
    recordReviewerToolResult(
      ok,
      { tool: 'Read', input: { file_path: 'a.ts' } },
      {
        isError: false,
        output: 'file body',
      },
    );
    expect(reviewerReadsAllDenied(ok)).toBe(false);
    const grepMiss = emptyReviewerToolStats();
    recordReviewerToolResult(
      grepMiss,
      { tool: 'Bash', input: { command: 'rg nothing' } },
      {
        isError: true,
        output: '',
      },
    );
    expect(reviewerReadsAllDenied(grepMiss)).toBe(false);
    expect(reviewerReadsAllDenied(emptyReviewerToolStats())).toBe(false);
  });

  it('counts a denial on a call it cannot classify as a refused read', () => {
    const s = emptyReviewerToolStats();
    recordReviewerToolResult(s, null, { isError: true, output: BWRAP_ERROR });
    expect(reviewerReadsAllDenied(s)).toBe(true);
  });

  it('recognizes read tools and commands', () => {
    expect(isWorktreeReadTool('Read', {})).toBe(true);
    expect(isWorktreeReadTool('Bash', { command: 'git show HEAD:a.ts' })).toBe(true);
    expect(isWorktreeReadTool('Bash', { command: ['bash', '-lc', 'sed -n 1,20p a.ts'] })).toBe(
      true,
    );
    expect(isWorktreeReadTool('Bash', { command: 'npm test' })).toBe(false);
  });

  it('recognizes sandbox denials but not plain errors', () => {
    expect(looksLikeSandboxDenial(BWRAP_ERROR)).toBe(true);
    expect(looksLikeSandboxDenial('cat: nope.ts: No such file or directory')).toBe(false);
  });

  it('counts a successful read of source that mentions bwrap or Landlock as a read', () => {
    const s = emptyReviewerToolStats();
    const source =
      'const SANDBOX_DENIAL_RE = /bwrap: /;\n// Landlock and user namespace notes\nbwrap: No permissions to create a new namespace';
    recordReviewerToolResult(s, cat, { isError: false, output: source });
    expect(s).toEqual({ readAttempts: 1, readSuccesses: 1, sandboxDenials: 0 });
    expect(reviewerReadsAllDenied(s)).toBe(false);
    // Prose that merely names the tools is not a diagnostic either.
    expect(looksLikeSandboxDenial('uses landlock instead of a user namespace')).toBe(false);
  });
});

describe('landlockLaunch', () => {
  it('wraps the command so only a scratch dir and /dev are writable', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'll-home-'));
    fs.mkdirSync(path.join(home, '.codex'));
    try {
      const l = landlockLaunch('/fake/codex', ['exec', '-'], { HOME: home, PATH: '/usr/bin' });
      const scratch = path.dirname(l.env.TMPDIR!);
      expect(l.env.CODEX_HOME).toBe(path.join(scratch, 'codex-home'));
      expect(l.bin).toBe('python3');
      expect(l.args).toEqual([
        '-I',
        LANDLOCK_EXEC_PATH,
        '--rw',
        scratch,
        '--rw',
        '/dev',
        '--',
        '/fake/codex',
        'exec',
        '-',
      ]);
      expect(fs.existsSync(scratch)).toBe(true);
      l.cleanup();
      const withCreds = landlockLaunch('/fake/codex', [], {
        HOME: home,
        AGENT_HUB_API_KEY: 'k',
        GH_TOKEN: 'g',
        GITHUB_TOKEN: 'g',
        OPENAI_API_KEY: 'o',
        AGENT_HUB_SESSION_ID: 's',
      });
      expect(withCreds.env.AGENT_HUB_API_KEY).toBeUndefined();
      expect(withCreds.env.GH_TOKEN).toBeUndefined();
      expect(withCreds.env.GITHUB_TOKEN).toBeUndefined();
      expect(withCreds.env.OPENAI_API_KEY).toBe('o');
      expect(withCreds.env.AGENT_HUB_SESSION_ID).toBe('s');
      withCreds.cleanup();
      expect(fs.existsSync(scratch)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

const landlockWorks =
  process.platform === 'linux' &&
  spawnSync('python3', ['-I', LANDLOCK_EXEC_PATH, '--', 'true']).status === 0;

describe.skipIf(!landlockWorks)('landlock-exec.py on this kernel', () => {
  it('refuses truncating a protected file, by path and by open', () => {
    const rw = fs.mkdtempSync(path.join(os.tmpdir(), 'll-rw-'));
    const target = path.join(dir, 'package.json');
    try {
      const r = spawnSync(
        'python3',
        [
          '-I',
          LANDLOCK_EXEC_PATH,
          '--rw',
          rw,
          '--rw',
          '/dev',
          '--',
          'python3',
          '-I',
          '-c',
          [
            'import os, sys',
            'for f in (lambda p: os.truncate(p, 0), lambda p: open(p, "r+").truncate(0), lambda p: open(p, "w")):',
            '    try:',
            '        f(sys.argv[1]); print("TRUNCATED")',
            '    except OSError as e:',
            '        print("refused", e.errno)',
          ].join('\n'),
          target,
        ],
        { encoding: 'utf8' },
      );
      expect(r.stdout).not.toContain('TRUNCATED');
      expect(r.stdout.match(/refused/g)).toHaveLength(3);
      expect(fs.readFileSync(target, 'utf8')).toBe('{"name":"demo"}\n');
    } finally {
      fs.rmSync(rw, { recursive: true, force: true });
    }
  });

  it('refuses chmod, chown, timestamp and xattr changes, leaving modes as they were', () => {
    const rw = fs.mkdtempSync(path.join(os.tmpdir(), 'll-rw-'));
    const file = path.join(dir, 'package.json');
    const sub = path.join(dir, 'src');
    fs.mkdirSync(sub);
    fs.chmodSync(file, 0o644);
    fs.chmodSync(sub, 0o755);
    const before = fs.statSync(file);
    try {
      const r = spawnSync(
        'python3',
        [
          '-I',
          LANDLOCK_EXEC_PATH,
          '--rw',
          rw,
          '--rw',
          '/dev',
          '--',
          'python3',
          '-I',
          '-c',
          [
            'import os, sys',
            'f, d = sys.argv[1], sys.argv[2]',
            'ops = [',
            '  lambda: os.chmod(f, 0o755),',
            '  lambda: os.chmod(d, 0),',
            '  lambda: os.chown(f, os.getuid(), os.getgid()),',
            '  lambda: os.utime(f, (1, 1)),',
            '  lambda: os.setxattr(f, "user.t", b"v"),',
            '  lambda: os.chmod(os.path.join(sys.argv[3], "x") if open(os.path.join(sys.argv[3], "x"), "w") else "", 0o700),',
            ']',
            'for op in ops:',
            '    try:',
            '        op(); print("CHANGED")',
            '    except OSError:',
            '        print("refused")',
          ].join('\n'),
          file,
          sub,
          rw,
        ],
        { encoding: 'utf8' },
      );
      expect(r.stdout).not.toContain('CHANGED');
      expect(r.stdout.match(/refused/g)).toHaveLength(6);
      const after = fs.statSync(file);
      expect(after.mode & 0o7777).toBe(0o644);
      expect(fs.statSync(sub).mode & 0o7777).toBe(0o755);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    } finally {
      fs.rmSync(rw, { recursive: true, force: true });
    }
  });

  it('refuses io_uring and write-direction inode ioctls on a read-only fd, but not reads', () => {
    const file = path.join(dir, 'package.json');
    const r = spawnSync(
      'python3',
      [
        '-I',
        LANDLOCK_EXEC_PATH,
        '--rw',
        '/dev',
        '--',
        'python3',
        '-I',
        '-c',
        [
          'import ctypes, fcntl, os, sys',
          'libc = ctypes.CDLL(None, use_errno=True)',
          'libc.syscall.restype = ctypes.c_long',
          'params = ctypes.create_string_buffer(120)',
          'nr = 425',
          'print("io_uring", libc.syscall(nr, 8, params), ctypes.get_errno())',
          'fd = os.open(sys.argv[1], os.O_RDONLY)',
          'for name, cmd in (("setflags", 0x40086602), ("fssetxattr", 0x401C5820), ("verity", 0x40806685)):',
          '    try:',
          '        fcntl.ioctl(fd, cmd, bytes(128)); print(name, "ALLOWED")',
          '    except OSError as e:',
          '        print(name, e.errno)',
          'try:',
          '    fcntl.ioctl(fd, 0x80086601, bytes(8)); print("getflags", "read")',
          'except OSError as e:',
          '    print("getflags", e.errno)',
        ].join('\n'),
        file,
      ],
      { encoding: 'utf8' },
    );
    expect(r.stdout).toContain('io_uring -1 1');
    expect(r.stdout).toContain('setflags 1');
    expect(r.stdout).toContain('fssetxattr 1');
    expect(r.stdout).toContain('verity 1');
    expect(r.stdout).not.toContain('ALLOWED');
    // A read-direction ioctl is not refused by the filter (EPERM would be 1).
    expect(r.stdout).not.toContain('getflags 1');
  });

  it('passes the real launcher probe used before a guarded review', async () => {
    const r = await probeLandlockLauncher({
      cwd: dir,
      file: 'package.json',
      expected: '{"name":"demo"}\n',
      env: process.env,
    });
    expect(r).toEqual({ status: 'ok' });
  });

  it('refuses Unix sockets, so no daemon can write for it, but keeps socketpair and TCP', () => {
    const r = spawnSync(
      'python3',
      [
        '-I',
        LANDLOCK_EXEC_PATH,
        '--',
        'python3',
        '-I',
        '-c',
        [
          'import socket',
          'try:',
          '    socket.socket(socket.AF_UNIX)',
          '    print("UNIX")',
          'except PermissionError:',
          '    print("unix refused")',
          'socket.socketpair()',
          'socket.socket(socket.AF_INET)',
          'print("pair and inet ok")',
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );
    expect(r.stdout).toContain('unix refused');
    expect(r.stdout).not.toContain('UNIX');
    expect(r.stdout).toContain('pair and inet ok');
  });

  it('reads anywhere, writes only under --rw, and the limit holds for child processes', () => {
    const rw = fs.mkdtempSync(path.join(os.tmpdir(), 'll-rw-'));
    try {
      const r = spawnSync(
        'python3',
        [
          '-I',
          LANDLOCK_EXEC_PATH,
          '--rw',
          rw,
          '--',
          'sh',
          '-c',
          'cat package.json; echo x > denied.txt 2>/dev/null && echo WROTE; rm -f package.json 2>/dev/null && echo REMOVED; sh -c \'echo ok > "$1"/allowed.txt\' sh "$1"',
          'sh',
          rw,
        ],
        { cwd: dir, encoding: 'utf8' },
      );
      expect(r.stdout).toContain('"name":"demo"');
      expect(r.stdout).not.toContain('WROTE');
      expect(r.stdout).not.toContain('REMOVED');
      expect(fs.existsSync(path.join(dir, 'denied.txt'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
      expect(fs.readFileSync(path.join(rw, 'allowed.txt'), 'utf8')).toBe('ok\n');
    } finally {
      fs.rmSync(rw, { recursive: true, force: true });
    }
  });
});

describe('misc', () => {
  it('coerces the setting', () => {
    expect(coerceReviewerSandboxMode('Guarded')).toBe('guarded');
    expect(coerceReviewerSandboxMode('sandbox')).toBe('sandbox');
    expect(coerceReviewerSandboxMode('nonsense')).toBe('auto');
    expect(coerceReviewerSandboxMode(undefined)).toBe('auto');
  });

  it('words the diff-only notice without dashes', () => {
    const a = diffOnlyReviewNotice('no_access', 'EACCES');
    const b = diffOnlyReviewNotice('reads_failed');
    expect(a).toContain('could not read the worktree (EACCES)');
    expect(b).toContain('refused by its sandbox');
    expect(`${a}${b}`).not.toMatch(/[–—]/);
  });
});
