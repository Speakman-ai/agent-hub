/**
 * A guard must never end up calling a guard: the chain does not end, and it
 * takes every process slot in the container, so nothing on the host can start.
 *
 * These cases run the shims with no session env, where they only `exec`. If
 * the protection breaks, the test sees one looping process that the timeout
 * kills, not a growing chain.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { applySessionGitGuards } from './spawn-ship-guards.js';

const GUARD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'spawn-guards');

let tmp = '';

function script(file: string, body: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

function run(shim: string, args: string[], env: Record<string, string>) {
  return spawnSync(shim, args, {
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
    env: { PATH: '/usr/bin:/bin', ...env },
  });
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'guard-recursion-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe.each([
  { name: 'git', realVar: 'AGENT_HUB_REAL_GIT' },
  { name: 'gh', realVar: 'AGENT_HUB_REAL_GH' },
])('$name guard', ({ name, realVar }) => {
  const shim = path.join(GUARD_DIR, name);

  it('refuses when the configured real binary is this guard', () => {
    const r = run(shim, ['--version'], { [realVar]: shim });
    expect(r.signal).toBeNull();
    expect(r.status).toBe(126);
    expect(r.stderr).toContain('is itself an Agent Hub guard');
  });

  it("refuses when the configured real binary is another Hub's guard", () => {
    const other = path.join(tmp, 'other-hub-guards');
    cpSync(GUARD_DIR, other, { recursive: true });
    const r = run(shim, ['--version'], { [realVar]: path.join(other, name) });
    expect(r.status).toBe(126);
  });

  it('refuses when no real binary is configured and PATH finds the guard', () => {
    const r = run(shim, ['--version'], { PATH: `${GUARD_DIR}:/usr/bin:/bin` });
    expect(r.signal).toBeNull();
    expect(r.status).toBe(126);
  });

  it('stops a loop that goes through another wrapper', () => {
    const wrapper = script(path.join(tmp, 'bin', name), `exec "${shim}" "$@"`);
    const r = run(shim, ['--version'], { [realVar]: wrapper });
    expect(r.signal).toBeNull();
    expect(r.status).toBe(126);
    expect(r.stderr).toContain('levels deep');
  });

  it('still runs when a hook or script nests the guard', () => {
    const real = script(path.join(tmp, 'real', name), 'echo "REAL $*"');
    const r = run(shim, ['--version'], { [realVar]: real, AGENT_HUB_GUARD_DEPTH: '3' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('REAL --version');
  });
});

describe('applySessionGitGuards inside a Hub session', () => {
  it("skips another Hub's guard directory when finding the real binaries", () => {
    const outerGuards = path.join(tmp, 'outer');
    cpSync(GUARD_DIR, outerGuards, { recursive: true });
    const git = script(path.join(tmp, 'real', 'git'), 'exit 0');
    const gh = script(path.join(tmp, 'real', 'gh'), 'exit 0');
    const env: NodeJS.ProcessEnv = { PATH: `${outerGuards}:${path.join(tmp, 'real')}` };

    applySessionGitGuards(env, null);

    expect(env.AGENT_HUB_REAL_GIT).toBe(git);
    expect(env.AGENT_HUB_REAL_GH).toBe(gh);
  });
});
