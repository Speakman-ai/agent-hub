import '../test/setup.js';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn() };
});

import { spawn } from 'child_process';
import {
  buildToolEnv,
  parseJsonOutput,
  resetToolVersionCacheForTests,
  runTool,
  toolVersion,
} from './tool-runner.js';

const spawnMock = vi.mocked(spawn);

/** Fake child: no pid, so the runner's group kill falls back to child.kill. */
class MockProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = undefined;
  kill = vi.fn((sig?: string) => {
    setImmediate(() => this.emit('close', null, sig ?? 'SIGTERM'));
    return true;
  });
  exit(code: number): void {
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('close', code, null));
  }
}

function nextProc(): MockProc {
  const proc = new MockProc();
  spawnMock.mockImplementationOnce(() => proc as never);
  return proc;
}

beforeEach(() => {
  spawnMock.mockReset();
  resetToolVersionCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('runTool', () => {
  it('spawns with an argv array and no shell', async () => {
    const proc = nextProc();
    const pending = runTool({
      bin: '/usr/local/bin/gitleaks',
      args: ['dir', '.; rm -rf /'],
      cwd: '/tmp/x',
    });
    proc.stdout.write('{"a":1}');
    proc.exit(0);
    const result = await pending;
    expect(result).toEqual({ ok: true, stdout: '{"a":1}', stderr: '', exitCode: 0 });
    const [bin, args, opts] = spawnMock.mock.calls[0]!;
    expect(bin).toBe('/usr/local/bin/gitleaks');
    expect(args).toEqual(['dir', '.; rm -rf /']);
    expect(opts).toMatchObject({ shell: false, cwd: '/tmp/x', detached: true });
  });

  it('kills the process with SIGKILL on timeout', async () => {
    vi.useFakeTimers();
    const proc = nextProc();
    const pending = runTool({ bin: 'trivy', args: ['config', '.'], timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    vi.useRealTimers();
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('kills the process when the abort signal fires', async () => {
    const proc = nextProc();
    const ac = new AbortController();
    const pending = runTool({ bin: 'opengrep', args: ['scan'], signal: ac.signal });
    ac.abort();
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'aborted' });
  });

  it('does not start when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(runTool({ bin: 'trivy', args: [], signal: ac.signal })).resolves.toMatchObject({
      ok: false,
      reason: 'aborted',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('maps a missing binary (ENOENT) to unavailable', async () => {
    const proc = nextProc();
    const pending = runTool({ bin: '/usr/local/bin/gitleaks', args: ['version'] });
    proc.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
      message: 'gitleaks is not installed on this host',
    });
  });

  it('maps a synchronous spawn throw to a typed result instead of throwing', async () => {
    spawnMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    });
    await expect(runTool({ bin: 'trivy', args: [] })).resolves.toMatchObject({
      reason: 'unavailable',
    });
  });

  it('stops the process once output passes the cap', async () => {
    const proc = nextProc();
    const pending = runTool({ bin: 'trivy', args: [], maxOutputBytes: 10 });
    proc.stdout.write('0123456789abc');
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'output_too_large' });
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('treats an exit code outside okExitCodes as failed with the stderr tail', async () => {
    const proc = nextProc();
    const pending = runTool({ bin: 'gitleaks', args: [] });
    proc.stderr.write('bad flag');
    proc.exit(2);
    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'failed',
      message: 'gitleaks exited with code 2: bad flag',
    });
  });

  it('accepts a findings exit code the caller allows', async () => {
    const proc = nextProc();
    const pending = runTool({ bin: 'gitleaks', args: [], okExitCodes: [0, 1] });
    proc.stdout.write('[]');
    proc.exit(1);
    await expect(pending).resolves.toMatchObject({ ok: true, exitCode: 1, stdout: '[]' });
  });

  it('does not pass Hub or cloud secrets to the tool', async () => {
    const saved = { ...process.env };
    process.env.AGENT_HUB_API_KEY = 'hub-key';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret';
    process.env.GH_TOKEN = 'gh';
    try {
      const proc = nextProc();
      const pending = runTool({
        bin: 'trivy',
        args: [],
        env: { TRIVY_FOO: '1', AWS_PROFILE: 'prod', SOME_API_KEY: 'x' },
      });
      proc.exit(0);
      await pending;
      const env = (spawnMock.mock.calls[0]![2] as { env: Record<string, string> }).env;
      expect(env.AGENT_HUB_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.AWS_PROFILE).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
      expect(env.SOME_API_KEY).toBeUndefined();
      expect(env.TRIVY_FOO).toBe('1');
      expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:9');
    } finally {
      process.env = saved;
    }
  });
});

describe('buildToolEnv', () => {
  it('keeps only the allowlisted variables from the parent env', () => {
    const env = buildToolEnv(
      {},
      { PATH: '/bin', HOME: '/home/node', SECRET_THING: 'x', LANG: 'en' },
    );
    expect(Object.keys(env)).not.toContain('SECRET_THING');
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin');
    expect(buildToolEnv({ PATH: '/evil' }).PATH).toBe('/usr/local/bin:/usr/bin:/bin');
    expect(env.HOME).not.toBe('/home/node');
  });
});

describe('parseJsonOutput', () => {
  it('parses JSON and reports empty or invalid output as failed', () => {
    expect(parseJsonOutput<{ a: number }>('{"a":1}\n')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonOutput('', 'trivy')).toMatchObject({ ok: false, reason: 'failed' });
    expect(parseJsonOutput('not json', 'trivy')).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('never echoes the payload in a parse error', () => {
    const result = parseJsonOutput('[{"Secret":"AKIAQWERTYUIOPASDF12"', 'gitleaks');
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('AKIA');
  });
});

describe('toolVersion', () => {
  it('runs --version once and caches the first line', async () => {
    const proc = nextProc();
    const first = toolVersion('/usr/local/bin/trivy');
    proc.stdout.write('Version: 0.76.2\nVulnerability DB: none\n');
    proc.exit(0);
    expect(await first).toBe('Version: 0.76.2');
    expect(await toolVersion('/usr/local/bin/trivy')).toBe('Version: 0.76.2');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]![1]).toEqual(['--version']);
  });

  it('returns null for a missing tool and does not cache the miss', async () => {
    const proc = nextProc();
    const pending = toolVersion('/usr/local/bin/opengrep');
    proc.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    expect(await pending).toBeNull();
    const again = nextProc();
    const second = toolVersion('/usr/local/bin/opengrep');
    again.stdout.write('2.1.0\n');
    again.exit(0);
    expect(await second).toBe('2.1.0');
  });
});
