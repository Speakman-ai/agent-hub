import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { askModeUnreadableMessage, resolveCodexAskModeAccess } from './codex-ask-mode-access.js';
import { appendCodexExecSandboxFlags } from './codex-exec-sandbox.js';
import {
  checkReviewerReadAccess,
  LANDLOCK_EXEC_PATH,
  landlockLaunch,
  ReviewerWorktreeUnreadableError,
} from './finalize/reviewer-read-access.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mode-access-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"demo"}\n');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const base = { setting: 'auto' as const, codexBin: '/fake/codex', env: { PATH: '/usr/bin' } };

describe('resolveCodexAskModeAccess', () => {
  it('names the advisor in the message and probe subject for advisor turns', async () => {
    const check = vi.fn(async () => {
      throw new ReviewerWorktreeUnreadableError('Landlock is not available');
    });
    const r = await resolveCodexAskModeAccess({ ...base, cwd: dir, check, kind: 'advisor' });
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ subject: 'the advisor' }));
    expect(r.mode === 'unusable' && r.message).toBe(
      askModeUnreadableMessage('Landlock is not available', 'advisor'),
    );
    expect(r.mode === 'unusable' && r.message).toMatch(/^An advisor cannot read files/);
    expect(r.mode === 'unusable' && r.message).toContain('give this advisor another engine');
  });

  it('keeps the Codex sandbox when the probe passes (also what a macOS machine sees)', async () => {
    const check = vi.fn(async () => ({ mode: 'sandbox' as const, file: 'package.json' }));
    const r = await resolveCodexAskModeAccess({ ...base, cwd: dir, check });
    expect(r).toEqual({ mode: 'sandbox' });
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ engine: 'codex-cli', cwd: dir, setting: 'auto' }),
    );
    // No bypass flag reaches the check, so Ask Mode is never run unsandboxed.
    const [checkArgs] = check.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(checkArgs).not.toHaveProperty('codexBypass');
  });

  it('picks guarded mode when the sandbox is denied and Landlock works', async () => {
    const check = vi.fn(async () => ({
      mode: 'guarded' as const,
      file: 'package.json',
      sandboxError: 'bwrap: No permissions to create a new namespace',
    }));
    const r = await resolveCodexAskModeAccess({ ...base, cwd: dir, check });
    expect(r).toEqual({
      mode: 'guarded',
      sandboxError: 'bwrap: No permissions to create a new namespace',
    });
  });

  it('returns a readable message when nothing can keep the session read-only', async () => {
    const check = vi.fn(async () => {
      throw new ReviewerWorktreeUnreadableError('Landlock is not available');
    });
    const r = await resolveCodexAskModeAccess({ ...base, cwd: dir, check });
    expect(r.mode).toBe('unusable');
    expect(r.mode === 'unusable' && r.message).toBe(
      askModeUnreadableMessage('Landlock is not available'),
    );
    expect(askModeUnreadableMessage('x')).toMatch(/^Ask Mode cannot read files on this Hub/);
    expect(askModeUnreadableMessage('x')).not.toMatch(/[–—]/);
  });

  it('rethrows unexpected errors', async () => {
    const check = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(resolveCodexAskModeAccess({ ...base, cwd: dir, check })).rejects.toThrow('boom');
  });

  it('keeps the sandbox without probing an empty folder', async () => {
    fs.rmSync(path.join(dir, 'package.json'));
    const check = vi.fn();
    const r = await resolveCodexAskModeAccess({ ...base, cwd: dir, check });
    expect(r).toEqual({ mode: 'sandbox' });
    expect(check).not.toHaveBeenCalled();
  });

  it('names Ask Mode and its setting in the shared check errors', async () => {
    const r = await resolveCodexAskModeAccess({
      ...base,
      cwd: dir,
      setting: 'sandbox',
      check: (a) =>
        checkReviewerReadAccess({
          ...a,
          spawnFn: (() => {
            throw new Error(
              'bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.',
            );
          }) as unknown as typeof import('child_process').spawn,
        }),
    });
    expect(r.mode === 'unusable' && r.message).toContain('askModeSandboxMode is set to sandbox');
  });
});

describe('Codex Ask Mode spawn flags', () => {
  it('uses the read-only sandbox on new and resumed turns, even with the bypass setting on', () => {
    const fresh: string[] = [];
    appendCodexExecSandboxFlags(fresh, { askMode: true, dangerBypass: true });
    expect(fresh).toEqual(['--sandbox', 'read-only']);
    const resumed: string[] = [];
    appendCodexExecSandboxFlags(resumed, { askMode: true, dangerBypass: true, resume: true });
    expect(resumed).toEqual(['-c', 'sandbox_mode=read-only']);
  });

  it('turns the CLI sandbox off only for guarded Ask Mode', () => {
    for (const resume of [false, true]) {
      const a: string[] = [];
      appendCodexExecSandboxFlags(a, {
        askMode: true,
        askModeGuarded: true,
        dangerBypass: false,
        resume,
      });
      expect(a).toEqual(['--dangerously-bypass-approvals-and-sandbox']);
    }
    const notAsk: string[] = [];
    appendCodexExecSandboxFlags(notAsk, {
      askMode: false,
      askModeGuarded: true,
      dangerBypass: false,
    });
    expect(notAsk).toEqual(['--full-auto']);
  });
});

const landlockWorks =
  process.platform === 'linux' &&
  spawnSync('python3', ['-I', LANDLOCK_EXEC_PATH, '--', 'true']).status === 0;

/** Run `script` the way a guarded Ask Mode turn launches Codex. */
async function guardedRun(script: string): Promise<{ stdout: string }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mode-home-'));
  const launch = await landlockLaunch(
    'sh',
    ['-c', script],
    { HOME: home, PATH: process.env.PATH },
    { cwd: dir },
  );
  try {
    const r = spawnSync(launch.bin, launch.args, { cwd: dir, env: launch.env, encoding: 'utf8' });
    return { stdout: r.stdout };
  } finally {
    launch.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe.skipIf(!landlockWorks)('guarded Ask Mode on this kernel', () => {
  it('reads the worktree but no write into it lands', async () => {
    const { stdout } = await guardedRun(
      [
        'cat package.json',
        'echo x > new.txt 2>/dev/null && echo WROTE',
        'echo x >> package.json 2>/dev/null && echo APPENDED',
        'rm -f package.json 2>/dev/null && echo REMOVED',
        'mkdir sub 2>/dev/null && echo MKDIR',
        'echo ok > "$TMPDIR/scratch.txt" && echo SCRATCH',
      ].join('\n'),
    );
    expect(stdout).toContain('"name":"demo"');
    expect(stdout).toContain('SCRATCH');
    for (const w of ['WROTE', 'APPENDED', 'REMOVED', 'MKDIR']) expect(stdout).not.toContain(w);
    expect(fs.readdirSync(dir)).toEqual(['package.json']);
    expect(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe('{"name":"demo"}\n');
  });

  it('sees worktree changes made between turns, since there is no copy', async () => {
    expect((await guardedRun('cat package.json')).stdout).toContain('"name":"demo"');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"changed"}\n');
    fs.writeFileSync(path.join(dir, 'added.txt'), 'later\n');
    const second = (await guardedRun('cat package.json added.txt')).stdout;
    expect(second).toContain('"name":"changed"');
    expect(second).toContain('later');
  });
});
