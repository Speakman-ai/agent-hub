/**
 * DesktopRuntime contract for the container backend. Ops go through the real
 * control daemon (parseOp/executeOp); only the display itself
 * (scrot/xdotool/bash) and the container host are faked.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import {
  __resetSecretCryptoForTests,
  __setSecretCryptoKeyFilePathForTests,
} from '../secret-crypto.js';
import {
  executeOp,
  OpValidationError,
  parseOp,
  type DesktopBackend,
  type ExecResult,
} from './control-daemon.js';
import { createContainerDesktopRuntime } from './container-desktop-runtime.js';
import type { DesktopContainerHost, DesktopHostStatus } from './container-desktop-host.js';
import { DesktopOpError, type DesktopControlClient } from './desktop-control-client.js';
import {
  DESKTOP_IDLE_STOP_MS,
  DESKTOP_SCREEN,
  type DesktopComputerKey,
  type DesktopInputEvent,
  type DesktopRuntime,
} from './desktop-runtime.js';
const KEY: DesktopComputerKey = { userId: 'u1', agentId: 'a1', projectId: 'p1' };

/** The X display the backend drives: records xdotool argv and shell commands. */
class FakeDisplay {
  png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  readonly xdotool: string[][] = [];
  readonly shell: string[] = [];
  captures = 0;

  run(command: string): ExecResult {
    this.shell.push(command);
    const echo = /^echo (.*)$/.exec(command);
    return {
      exitCode: 0,
      signal: null,
      stdout: echo ? `${echo[1]}\n` : '',
      stderr: '',
      timedOut: false,
      truncated: false,
    };
  }

  /** The container's control-daemon backend. */
  daemonBackend(): DesktopBackend {
    return {
      screenshot: async () => {
        this.captures++;
        return this.png;
      },
      input: async (args) => {
        this.xdotool.push(args);
      },
      cursorPosition: async () => ({ x: 0, y: 0 }),
      exec: async (command) => this.run(command),
    };
  }
}

interface Harness {
  name: 'container';
  runtime: DesktopRuntime;
  display: FakeDisplay;
  advance(ms: number): void;
  sweepIdle(): Promise<unknown>;
  cleanup(): Promise<void>;
}

// Container backend

function containerHarness(): Harness {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'desktop-contract-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  __resetSecretCryptoForTests();
  __setSecretCryptoKeyFilePathForTests(path.join(dir, 'secret.key'));
  initOrgsDb();
  let clock = 1_000_000;
  const display = new FakeDisplay();
  const statuses = new Map<string, DesktopHostStatus>();
  let n = 0;
  const host: DesktopContainerHost = {
    placement: 'hub-docker',
    allocateRef: () => `ref-${++n}`,
    async start(req) {
      statuses.set(req.runnerRef, {
        state: 'running',
        endpoint: { host: '127.0.0.1', port: 40000 + n },
        detail: null,
      });
      return { homeRef: `vol-${req.computerId}` };
    },
    async status(ref) {
      return statuses.get(ref) ?? { state: 'lost', endpoint: null, detail: 'gone' };
    },
    async stop(ref) {
      statuses.set(ref, { state: 'stopped', endpoint: null, detail: null });
      return { confirmed: true };
    },
    async deleteHome() {},
  };
  // The real daemon's validation and dispatch, minus HTTP.
  const client: DesktopControlClient = {
    healthy: async () => true,
    async op(_endpoint, _token, body) {
      let op;
      try {
        op = parseOp(body, DESKTOP_SCREEN);
      } catch (err) {
        if (err instanceof OpValidationError) throw new DesktopOpError(err.message, 400);
        throw err;
      }
      return executeOp(op, display.daemonBackend(), DESKTOP_SCREEN);
    },
  };
  const runtime = createContainerDesktopRuntime({
    host,
    client,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    startTimer: () => ({ stop: () => {} }),
    newToken: () => 'tok',
    log: () => {},
  });
  return {
    name: 'container',
    runtime,
    display,
    advance: (ms) => {
      clock += ms;
    },
    sweepIdle: () => runtime.sweepIdle(),
    async cleanup() {
      runtime.dispose();
      setOrgsDbPathForTests(null);
      __setSecretCryptoKeyFilePathForTests(null);
      __resetSecretCryptoForTests();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// The contract

describe('DesktopRuntime contract: container', () => {
  let h: Harness;
  beforeEach(async () => {
    h = containerHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('reports a computer that was never used as stopped', async () => {
    const st = await h.runtime.status(KEY);
    expect(st).toMatchObject({ kind: h.name, state: 'stopped', lastActiveAt: null });
  });

  it('starts on first use and reports running', async () => {
    const st = await h.runtime.ensureStarted(KEY);
    expect(st).toMatchObject({ kind: h.name, state: 'running' });
    expect(st.lastActiveAt).not.toBeNull();
  });

  it('screenshot returns the display as PNG, starting the computer if needed', async () => {
    await expect(h.runtime.screenshot(KEY)).resolves.toEqual(h.display.png);
    expect((await h.runtime.status(KEY)).state).toBe('running');
  });

  it('viewFrame never starts a computer', async () => {
    await expect(h.runtime.viewFrame(KEY)).resolves.toBeNull();
    expect((await h.runtime.status(KEY)).state).toBe('stopped');
    expect(h.display.captures).toBe(0);
  });

  it('viewFrame shows the running display without counting as activity', async () => {
    await h.runtime.ensureStarted(KEY);
    const before = (await h.runtime.status(KEY)).lastActiveAt;
    h.advance(60_000);
    await expect(h.runtime.viewFrame(KEY)).resolves.toEqual(h.display.png);
    expect((await h.runtime.status(KEY)).lastActiveAt).toBe(before);
  });

  it('turns input events into the same xdotool argv', async () => {
    const events: DesktopInputEvent[] = [
      { type: 'click', x: 10, y: 20 },
      { type: 'click', x: 1279, y: 799, button: 'right' },
      { type: 'double_click', x: 5, y: 6, button: 'middle' },
      { type: 'type', text: "it's $(rm -rf ~)" },
      { type: 'key', combo: 'ctrl+l Return' },
      { type: 'scroll', x: 100, y: 200, direction: 'down', amount: 4 },
      { type: 'drag', fromX: 1, fromY: 2, toX: 300, toY: 400 },
    ];
    for (const event of events) await h.runtime.input(KEY, event);
    expect(h.display.xdotool).toEqual([
      ['mousemove', '10', '20', 'click', '1'],
      ['mousemove', '1279', '799', 'click', '3'],
      ['mousemove', '5', '6', 'click', '--repeat', '2', '--delay', '100', '2'],
      ['type', '--delay', '12', '--', "it's $(rm -rf ~)"],
      ['key', '--delay', '50', '--', 'ctrl+l', 'Return'],
      ['mousemove', '100', '200', 'click', '--repeat', '4', '--delay', '30', '5'],
      ['mousemove', '1', '2', 'mousedown', '1', 'mousemove', '300', '400', 'mouseup', '1'],
    ]);
  });

  it('accepts a pointer move', async () => {
    await expect(h.runtime.input(KEY, { type: 'move', x: 640, y: 400 })).resolves.toBeUndefined();
  });

  it.each([
    [{ type: 'click', x: 1280, y: 0 }],
    [{ type: 'move', x: 0, y: 800 }],
    [{ type: 'click', x: 1.5, y: 0 }],
    [{ type: 'key', combo: 'ctrl+l; xdotool type pwned' }],
    [{ type: 'type', text: '' }],
    [{ type: 'scroll', x: 1, y: 1, direction: 'sideways' }],
  ])('refuses %j before starting the computer', async (event) => {
    await expect(h.runtime.input(KEY, event as DesktopInputEvent)).rejects.toThrow(/must be/);
    expect((await h.runtime.status(KEY)).state).toBe('stopped');
    expect(h.display.xdotool).toHaveLength(0);
  });

  it('runs exec inside the computer and returns its output', async () => {
    const res = await h.runtime.exec(KEY, 'echo hello');
    expect(res).toMatchObject({ exitCode: 0, stdout: 'hello\n', timedOut: false });
  });

  it('stop keeps the computer resumable', async () => {
    await h.runtime.ensureStarted(KEY);
    await h.runtime.stop(KEY);
    expect((await h.runtime.status(KEY)).state).toBe('stopped');
    await expect(h.runtime.viewFrame(KEY)).resolves.toBeNull();
    await expect(h.runtime.screenshot(KEY)).resolves.toEqual(h.display.png);
    expect((await h.runtime.status(KEY)).state).toBe('running');
  });

  it('stops after 30 idle minutes and not before', async () => {
    await h.runtime.ensureStarted(KEY);
    h.advance(DESKTOP_IDLE_STOP_MS - 1_000);
    await h.sweepIdle();
    expect((await h.runtime.status(KEY)).state).toBe('running');
    h.advance(1_000);
    await h.sweepIdle();
    expect((await h.runtime.status(KEY)).state).toBe('stopped');
  });
});
