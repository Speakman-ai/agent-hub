import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { CODEX_LAUNCHER_DUMP } from '../../shared/utils/__fixtures__/codexLauncherDump.js';
import { createEnginePreflight, probeEngine, type EngineBins } from './engine-preflight.js';

const BINS: EngineBins = {
  claude: '/fake/claude',
  cursor: '/fake/cursor-agent',
  gemini: '/fake/gemini',
  codex: '/fake/codex',
  grok: '/fake/grok',
};

type Reply = { exit: number; out?: string } | { error: string } | { hang: true };

/** A spawn stub that answers each `bin args` with a scripted reply. */
function fakeSpawn(replies: Record<string, Reply>) {
  const calls: string[] = [];
  const fn = vi.fn((bin: string, args: string[]) => {
    const key = `${bin} ${args.join(' ')}`;
    calls.push(key);
    const proc = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
    };
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {};
    const reply = replies[key] ?? { exit: 0 };
    setImmediate(() => {
      if ('error' in reply) {
        const err = Object.assign(new Error(`spawn ${bin} ${reply.error}`), { code: reply.error });
        proc.emit('error', err);
        return;
      }
      if ('hang' in reply) return;
      if (reply.out) proc.stderr.write(reply.out);
      setImmediate(() => proc.emit('close', reply.exit));
    });
    return proc;
  });
  return { fn: fn as unknown as typeof import('node:child_process').spawn, calls };
}

describe('probeEngine', () => {
  it('a launcher present but its native binary missing is a broken install', async () => {
    const { fn } = fakeSpawn({ '/fake/codex --version': { exit: 1, out: CODEX_LAUNCHER_DUMP } });
    const r = await probeEngine({ engine: 'codex-cli', bins: BINS, env: {}, spawn: fn });
    expect(r).toMatchObject({ ok: false, kind: 'broken_install' });
    // The detail keeps everything for the local log.
    expect(r.ok ? '' : r.detail).toContain('spawnargs');
  });

  it('an absent CLI is not installed', async () => {
    const { fn } = fakeSpawn({ '/fake/codex --version': { error: 'ENOENT' } });
    const r = await probeEngine({ engine: 'codex-cli', bins: BINS, env: {}, spawn: fn });
    expect(r).toMatchObject({ ok: false, kind: 'not_installed' });
  });

  it('a signed-out CLI is not signed in', async () => {
    const { fn, calls } = fakeSpawn({
      '/fake/codex login status': { exit: 1, out: 'Not logged in' },
    });
    const r = await probeEngine({ engine: 'codex-cli', bins: BINS, env: {}, spawn: fn });
    expect(r).toMatchObject({ ok: false, kind: 'not_signed_in' });
    expect(calls).toEqual(['/fake/codex --version', '/fake/codex login status']);
  });

  it('an API key in the env skips the status command', async () => {
    const { fn, calls } = fakeSpawn({
      '/fake/claude auth status': { exit: 1, out: '{"loggedIn": false}' },
    });
    const r = await probeEngine({
      engine: 'claude-code',
      bins: BINS,
      env: { ANTHROPIC_API_KEY: 'k' },
      spawn: fn,
    });
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['/fake/claude --version']);
  });

  it('a status command the CLI does not know does not fail it', async () => {
    const { fn } = fakeSpawn({
      '/fake/cursor-agent status': { exit: 2, out: "error: unknown command 'status'" },
    });
    const r = await probeEngine({ engine: 'cursor-agent', bins: BINS, env: {}, spawn: fn });
    expect(r.ok).toBe(true);
  });

  it('says how a CLI that started is signed in', async () => {
    const signedIn = fakeSpawn({});
    expect(
      await probeEngine({ engine: 'codex-cli', bins: BINS, env: {}, spawn: signedIn.fn }),
    ).toEqual({ ok: true, auth: 'signed_in' });
    const keyed = fakeSpawn({});
    expect(
      await probeEngine({
        engine: 'codex-cli',
        bins: BINS,
        env: { OPENAI_API_KEY: 'k' },
        spawn: keyed.fn,
      }),
    ).toEqual({ ok: true, auth: 'api_key' });
    // Grok has no status command, so sign-in cannot be told cheaply.
    const grok = fakeSpawn({});
    expect(await probeEngine({ engine: 'grok-cli', bins: BINS, env: {}, spawn: grok.fn })).toEqual({
      ok: true,
      auth: 'unknown',
    });
    const unknownCmd = fakeSpawn({
      '/fake/cursor-agent status': { exit: 2, out: "error: unknown command 'status'" },
    });
    expect(
      await probeEngine({ engine: 'cursor-agent', bins: BINS, env: {}, spawn: unknownCmd.fn }),
    ).toEqual({ ok: true, auth: 'unknown' });
  });

  it('keeps the sign-in state on a cached pass', async () => {
    const { fn, calls } = fakeSpawn({});
    const pf = createEnginePreflight({ bins: () => BINS, env: () => ({}), spawn: fn });
    await pf.check('claude-code');
    expect(await pf.check('claude-code')).toEqual({ ok: true, auth: 'signed_in' });
    expect(calls).toHaveLength(2);
  });

  it('a hung start fails to start', async () => {
    const { fn } = fakeSpawn({ '/fake/grok --version': { hang: true } });
    const r = await probeEngine({
      engine: 'grok-cli',
      bins: BINS,
      env: {},
      spawn: fn,
      timeoutMs: 20,
    });
    expect(r).toMatchObject({ ok: false, kind: 'failed_to_start' });
  });
});

describe('createEnginePreflight', () => {
  it('caches a pass briefly, never a failure, and lists the usable engines', async () => {
    let t = 0;
    const { fn, calls } = fakeSpawn({ '/fake/codex --version': { error: 'ENOENT' } });
    const pf = createEnginePreflight({
      bins: () => BINS,
      env: () => ({}),
      spawn: fn,
      ttlMs: 1000,
      now: () => t,
    });
    expect(await pf.usable(['claude-code', 'codex-cli', 'cursor-agent'])).toEqual([
      'claude-code',
      'cursor-agent',
    ]);
    const before = calls.length;
    await pf.check('claude-code');
    expect(calls.length).toBe(before);
    await pf.check('codex-cli');
    expect(calls.length).toBe(before + 1);
    pf.invalidate('claude-code');
    await pf.check('claude-code');
    expect(calls.length).toBe(before + 3);
    t = 5000;
    await pf.check('cursor-agent');
    expect(calls.length).toBe(before + 5);
  });
});
