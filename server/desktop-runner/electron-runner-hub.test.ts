/**
 * The Electron runner (electron/desktop-runner.ts) against the real Hub
 * endpoint on loopback. Lives in the server suite because the endpoint needs
 * the server's `ws` package. Uses Node's
 * WHATWG WebSocket (what Electron main uses). A bad key is refused before
 * the upgrade, so the socket only sees close code 1006; the runner must
 * still stop and say why.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachDesktopRunnerWebSocket } from './hub-websocket.js';
import { DesktopRunnerRegistry } from './registry.js';
import {
  createDesktopRunner,
  type RunnerHub,
  type RunnerSocket,
} from '../../electron/desktop-runner.js';

const GOOD = `ahub_${'g'.repeat(43)}`;
const REVOKED = `ahub_${'r'.repeat(43)}`;

let server: Server;
let registry: DesktopRunnerRegistry;
let handle: ReturnType<typeof attachDesktopRunnerWebSocket>;
let base: string;

const verifyKey = (key: string) => (key === GOOD ? { userId: 'ana' } : null);

beforeEach(async () => {
  registry = new DesktopRunnerRegistry();
  // `/api/auth/me` stands in for the Hub's HTTP key check that main's verify uses.
  server = createServer((req, res) => {
    const key = String(req.headers['x-api-key'] ?? '');
    res.statusCode = req.url === '/api/auth/me' && verifyKey(key) ? 200 : 401;
    res.end();
  });
  handle = attachDesktopRunnerWebSocket(server, {
    registry,
    verifyKey,
    logger: { info: () => {}, warn: () => {} },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  handle.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function runnerFor(key: string) {
  const hub: RunnerHub = { id: 'hub-1', url: base, status: 'ok' };
  const timers: Array<() => void> = [];
  let cap: number | null = null;
  const runner = createDesktopRunner({
    settings: {
      machineId: () => 'mac-1',
      isAllowed: () => true,
      setAllowed: () => {},
      migrateAllow: () => {},
      automatedTurnsAllowed: () => true,
      setAutomatedTurnsAllowed: () => {},
      automatedTurnsOffUnsent: () => false,
      setAutomatedTurnsOffUnsent: () => {},
      claimFirstAutomatedTurnNotice: () => false,
      reviewerEngine: () => null,
      setReviewerEngine: () => {},
      workerSessionCap: () => cap,
      setWorkerSessionCap: (_url, next) => {
        cap = next;
      },
    },
    hubs: () => [hub],
    getKey: () => key,
    listFolders: async () => [{ remoteProjectId: 'proj', folderName: 'proj' }],
    forwardToServer: () => true,
    checkKey: async (h) => {
      const res = await fetch(`${h.url}/api/auth/me`, { headers: { 'X-API-Key': key } });
      return res.status === 401 || res.status === 403 ? 'rejected' : res.ok ? 'ok' : 'unknown';
    },
    createSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as RunnerSocket,
    machineName: () => 'Ana Mac',
    appVersion: () => '1.0.0',
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
    logger: { info: () => {}, warn: () => {} },
  });
  return { runner, hub, timers };
}

describe('desktop runner against the real Hub socket', () => {
  it('connects and registers with a valid personal key', async () => {
    const { runner } = runnerFor(GOOD);
    runner.sync();
    await vi.waitFor(() => expect(runner.status(base).state).toBe('connected'));
    expect(registry.getRunner('ana', 'mac-1')).toMatchObject({ machineName: 'Ana Mac' });
    runner.stopAll();
  });

  it("reports this machine's epic worker cap in hello and keeps the Hub in step when it changes", async () => {
    const { runner } = runnerFor(GOOD);
    runner.setWorkerSessionCap(base, 1);
    runner.sync();
    await vi.waitFor(() => expect(runner.status(base).state).toBe('connected'));
    expect(registry.getRunner('ana', 'mac-1')?.workerSessionCap).toBe(1);

    runner.setWorkerSessionCap(base, 4);
    await vi.waitFor(() => expect(registry.getRunner('ana', 'mac-1')?.workerSessionCap).toBe(4));
    // Cleared: the Hub falls back to its own default.
    runner.setWorkerSessionCap(base, null);
    await vi.waitFor(() =>
      expect(registry.getRunner('ana', 'mac-1')).not.toHaveProperty('workerSessionCap'),
    );
    expect(runner.status(base).state).toBe('connected');
    runner.stopAll();
  });

  it('stops with a sign-in message, without retrying, when the key was revoked', async () => {
    const { runner, timers } = runnerFor(REVOKED);
    runner.sync();
    await vi.waitFor(() =>
      expect(runner.status(base)).toMatchObject({
        state: 'stopped',
        message: 'The Hub rejected the saved key. Sign in again.',
      }),
    );
    expect(timers).toHaveLength(0);
    expect(registry.listRunners('ana')).toEqual([]);
  });
});
