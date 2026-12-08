import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { WebSocket } from 'ws';
import {
  DESKTOP_RUNNER_CLOSE,
  DESKTOP_RUNNER_SUBPROTOCOL,
  DESKTOP_RUNNER_WS_PATH,
  encodeFrame,
  parseHubToRunnerFrame,
  runnerKeyProtocol,
  type HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  attachDesktopRunnerWebSocket,
  closeReason,
  desktopRunnerKeyOwner,
  isDesktopRunnerWebSocketPath,
  MAX_CLOSE_REASON_BYTES,
} from './hub-websocket.js';
import { DesktopRunnerRegistry, DesktopRunnerTurnError } from './registry.js';
import createDesktopRunnersRoutes from '../routes/desktop-runners.js';

const ANA_KEY = `ahub_${'a'.repeat(43)}`;
const BOB_KEY = `ahub_${'b'.repeat(43)}`;
const KEYS: Record<string, string> = { [ANA_KEY]: 'ana', [BOB_KEY]: 'bob' };

let server: Server;
let registry: DesktopRunnerRegistry;
let handle: ReturnType<typeof attachDesktopRunnerWebSocket>;
let url: string;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  registry = new DesktopRunnerRegistry();
  server = createServer();
  handle = attachDesktopRunnerWebSocket(server, {
    registry,
    verifyKey: (key) => (KEYS[key] ? { userId: KEYS[key] } : null),
    helloTimeoutMs: 200,
    logger: { info: () => {}, warn: () => {} },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${DESKTOP_RUNNER_WS_PATH}`;
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  handle.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function connect(protocols: string[]): WebSocket {
  const ws = new WebSocket(url, protocols);
  sockets.push(ws);
  return ws;
}

function rejected(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => resolve(-1));
  });
}

function nextFrame(ws: WebSocket): Promise<HubToRunnerFrame> {
  return new Promise((resolve, reject) => {
    ws.once('message', (raw) => {
      const parsed = parseHubToRunnerFrame(raw.toString());
      if (parsed.ok) resolve(parsed.frame);
      else reject(new Error(parsed.error));
    });
  });
}

async function connectRunner(
  key: string,
  machineId = 'mac-1',
  hello: { workerSessionCap?: number } = {},
): Promise<WebSocket> {
  const ws = connect([DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(key)]);
  await new Promise((resolve) => ws.once('open', resolve));
  expect(ws.protocol).toBe(DESKTOP_RUNNER_SUBPROTOCOL);
  const welcome = nextFrame(ws);
  ws.send(
    encodeFrame({
      type: 'hello',
      protocolVersion: 1,
      machineId,
      machineName: 'Ana Mac',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
      ...hello,
    }),
  );
  expect(await welcome).toMatchObject({ type: 'welcome', userId: KEYS[key] });
  return ws;
}

describe('desktop runner Hub socket', () => {
  it("keeps the machine's epic worker cap from hello and runner-settings, and ignores bad values", async () => {
    const settings = vi.fn();
    registry.on('settings', settings);
    const ws = await connectRunner(ANA_KEY, 'mac-1', { workerSessionCap: 3 });
    expect(registry.getRunner('ana', 'mac-1')?.workerSessionCap).toBe(3);

    const settled = async (count: number) =>
      vi.waitFor(() => expect(settings).toHaveBeenCalledTimes(count));
    ws.send(encodeFrame({ type: 'runner-settings', automatedTurns: true, workerSessionCap: 1 }));
    await settled(1);
    expect(registry.getRunner('ana', 'mac-1')?.workerSessionCap).toBe(1);

    // Out of range: the frame is dropped and the last good value stays.
    ws.send(
      JSON.stringify({ type: 'runner-settings', automatedTurns: true, workerSessionCap: 40 }),
    );
    ws.send(
      JSON.stringify({ type: 'runner-settings', automatedTurns: true, workerSessionCap: 'x' }),
    );
    ws.send(encodeFrame({ type: 'runner-settings', automatedTurns: false, workerSessionCap: 1 }));
    await settled(2);
    expect(registry.getRunner('ana', 'mac-1')).toMatchObject({
      automatedTurns: false,
      workerSessionCap: 1,
    });

    // Absent: the user cleared it, so the Hub default applies again.
    ws.send(encodeFrame({ type: 'runner-settings', automatedTurns: true }));
    await settled(3);
    expect(registry.getRunner('ana', 'mac-1')).not.toHaveProperty('workerSessionCap');
  });

  it('refuses a hello with an out-of-range worker cap', async () => {
    const ws = connect([DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(ANA_KEY)]);
    await new Promise((resolve) => ws.once('open', resolve));
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    ws.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        machineId: 'mac-1',
        machineName: 'Ana Mac',
        appVersion: '1.0.0',
        folders: [],
        workerSessionCap: 0,
      }),
    );
    expect(await closed).toBe(DESKTOP_RUNNER_CLOSE.protocolError);
    expect(registry.getRunner('ana', 'mac-1')).toBeNull();
  });

  it('matches only its own path', () => {
    expect(isDesktopRunnerWebSocketPath('/api/desktop-runner/ws?x=1')).toBe(true);
    expect(isDesktopRunnerWebSocketPath('/api/desktop-runner/ws/')).toBe(true);
    expect(isDesktopRunnerWebSocketPath('/api/desktop-runner/wsx')).toBe(false);
    expect(isDesktopRunnerWebSocketPath('/ws')).toBe(false);
  });

  it('rejects a missing, unknown or non-personal key before upgrading', async () => {
    expect(await rejected(connect([DESKTOP_RUNNER_SUBPROTOCOL]))).toBe(401);
    expect(
      await rejected(
        connect([DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(`ahub_${'z'.repeat(43)}`)]),
      ),
    ).toBe(401);
    expect(await rejected(connect([DESKTOP_RUNNER_SUBPROTOCOL, 'agenthub.key.global-key']))).toBe(
      401,
    );
    expect(await rejected(connect([runnerKeyProtocol(ANA_KEY)]))).toBe(400);
    expect(registry.listRunners('ana')).toEqual([]);
  });

  it('closes a connection that never says hello', async () => {
    const ws = connect([DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(ANA_KEY)]);
    const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
    expect(code).toBe(DESKTOP_RUNNER_CLOSE.helloTimeout);
  });

  it('closes cleanly on a malformed pre-hello frame with a huge type, and keeps serving', async () => {
    for (const type of ['x'.repeat(200), 'é'.repeat(200)]) {
      const ws = connect([DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(ANA_KEY)]);
      await new Promise((resolve) => ws.once('open', resolve));
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })),
      );
      ws.send(JSON.stringify({ type }));
      const { code, reason } = await closed;
      expect(code).toBe(DESKTOP_RUNNER_CLOSE.protocolError);
      expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(MAX_CLOSE_REASON_BYTES);
    }
    await connectRunner(ANA_KEY);
    expect(registry.listRunners('ana')).toHaveLength(1);
  });

  it('truncates close reasons by bytes without splitting a character', () => {
    expect(closeReason('short')).toBe('short');
    const cut = closeReason('é'.repeat(100));
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(MAX_CLOSE_REASON_BYTES);
    expect(cut).toBe('é'.repeat(61));
  });

  it('refuses another protocol version', async () => {
    const ws = connect([DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(ANA_KEY)]);
    await new Promise((resolve) => ws.once('open', resolve));
    const closed = new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
    ws.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: 99,
        machineId: 'm',
        machineName: 'm',
        appVersion: '1',
        folders: [],
      }),
    );
    expect(await closed).toBe(DESKTOP_RUNNER_CLOSE.protocolError);
  });

  it('registers under the key owner, streams a turn, and forgets the machine on disconnect', async () => {
    const connected = vi.fn();
    const disconnected = vi.fn();
    registry.on('connect', connected);
    registry.on('disconnect', disconnected);
    const ws = await connectRunner(ANA_KEY);

    expect(registry.getRunner('ana', 'mac-1')).toMatchObject({ machineName: 'Ana Mac' });
    expect(registry.getRunner('bob', 'mac-1')).toBeNull();
    expect(connected).toHaveBeenCalledTimes(1);

    const turnFrame = nextFrame(ws);
    const turn = registry.sendTurn('ana', 'mac-1', {
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'proj-dev',
      engine: 'claude-code',
      model: null,
      message: 'hi',
      systemPrompt: 'sys',
    });
    const sent = await turnFrame;
    expect(sent).toMatchObject({ type: 'turn', turnId: turn.turnId, message: 'hi' });

    ws.send(
      encodeFrame({
        type: 'event',
        turnId: turn.turnId,
        sessionId: 's1',
        event: { type: 'stream', chunk: 'a' },
      }),
    );
    ws.send(encodeFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 's1' }));
    const events: unknown[] = [];
    for await (const e of turn.events) events.push(e);
    expect(events).toEqual([{ type: 'stream', chunk: 'a' }]);
    await expect(turn.done).resolves.toEqual({ cancelled: false });

    const pending = registry.sendTurn('ana', 'mac-1', {
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'proj-dev',
      engine: 'claude-code',
      model: null,
      message: 'again',
      systemPrompt: 'sys',
    });
    ws.close();
    await expect(pending.done).rejects.toMatchObject({ code: 'disconnected' });
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledTimes(1));
    expect(registry.getRunner('ana', 'mac-1')).toBeNull();
  });

  it('refuses turns for projects the machine has no folder for, and offline machines', async () => {
    await connectRunner(ANA_KEY);
    const req = {
      sessionId: 's1',
      remoteProjectId: 'other',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'x',
      systemPrompt: 'y',
    };
    expect(() => registry.sendTurn('ana', 'mac-1', req)).toThrow(DesktopRunnerTurnError);
    expect(() => registry.sendTurn('ana', 'mac-1', req)).toThrow(/no folder linked/);
    expect(() => registry.sendTurn('bob', 'mac-1', { ...req, remoteProjectId: 'proj' })).toThrow(
      /not connected/,
    );
  });

  it('refuses a duplicate turn id and ignores completions for the wrong session', async () => {
    const ws = await connectRunner(ANA_KEY);
    const req = {
      turnId: 'same',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'x',
      systemPrompt: 'y',
    };
    const sent = nextFrame(ws);
    const turn = registry.sendTurn('ana', 'mac-1', req);
    await sent;
    expect(() => registry.sendTurn('ana', 'mac-1', { ...req, sessionId: 's2' })).toThrow(
      /already running/,
    );
    ws.send(encodeFrame({ type: 'turn-done', turnId: 'same', sessionId: 's2' }));
    ws.send(encodeFrame({ type: 'turn-done', turnId: 'same', sessionId: 's1' }));
    await expect(turn.done).resolves.toEqual({ cancelled: false });
  });

  it('relays cancel and turn errors', async () => {
    const ws = await connectRunner(ANA_KEY);
    const turnFrame = nextFrame(ws);
    const turn = registry.sendTurn('ana', 'mac-1', {
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'x',
      systemPrompt: 'y',
    });
    await turnFrame;
    const cancelFrame = nextFrame(ws);
    turn.cancel();
    expect(await cancelFrame).toEqual({ type: 'cancel', turnId: turn.turnId });
    ws.send(
      encodeFrame({
        type: 'turn-error',
        turnId: turn.turnId,
        sessionId: 's1',
        code: 'failed',
        message: 'boom',
      }),
    );
    await expect(turn.done).rejects.toMatchObject({ code: 'failed', message: 'boom' });
  });

  it('a reconnect from the same machine replaces the old connection', async () => {
    const first = await connectRunner(ANA_KEY);
    const closed = new Promise<number>((resolve) => first.on('close', (c) => resolve(c)));
    await connectRunner(ANA_KEY);
    expect(await closed).toBe(DESKTOP_RUNNER_CLOSE.replaced);
    expect(registry.listRunners('ana')).toHaveLength(1);
  });

  it('ignores frames and unregister from a connection after it was replaced', () => {
    const fake = () => ({ send: vi.fn(() => true), close: vi.fn() });
    const info = {
      userId: 'ana',
      machineId: 'mac-1',
      machineName: 'Ana Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
    };
    const oldTransport = fake();
    const old = registry.register(info, oldTransport);
    const fresh = registry.register(info, fake());
    expect(oldTransport.close).toHaveBeenCalledWith(4409, expect.any(String));
    expect(old.active).toBe(false);
    expect(fresh.active).toBe(true);

    const pty = vi.fn();
    registry.on('pty', pty);
    old.handleFrame({ type: 'folders', folders: [] });
    old.handleFrame({ type: 'pty-data', sessionId: 's1', data: 'aGk=' });
    old.handleFrame({ type: 'pty-exit', sessionId: 's1', exitCode: 0, signal: null });
    expect(registry.getRunner('ana', 'mac-1')!.folders).toEqual(info.folders);
    expect(pty).not.toHaveBeenCalled();

    old.unregister();
    expect(registry.getRunner('ana', 'mac-1')).not.toBeNull();

    fresh.handleFrame({ type: 'pty-data', sessionId: 's1', data: 'aGk=' });
    expect(pty).toHaveBeenCalledTimes(1);
    fresh.unregister();
    expect(registry.getRunner('ana', 'mac-1')).toBeNull();
  });

  it('lists only the caller’s machines over REST', async () => {
    await connectRunner(ANA_KEY);
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { authUserId?: string }).authUserId = req.get('x-test-user') || undefined;
      next();
    });
    app.use(createDesktopRunnersRoutes({ registry }));
    const ana = await request(app).get('/api/desktop-runners').set('x-test-user', 'ana');
    expect(ana.status).toBe(200);
    expect(ana.body.runners).toEqual([
      expect.objectContaining({
        machineId: 'mac-1',
        folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
      }),
    ]);
    expect((await request(app).get('/api/desktop-runners').set('x-test-user', 'bob')).body).toEqual(
      {
        runners: [],
      },
    );
    expect((await request(app).get('/api/desktop-runners')).status).toBe(401);
  });
});

describe('desktopRunnerKeyOwner', () => {
  const exists = (id: string) => id === 'alice';

  it('registers a personal key under its user', () => {
    expect(desktopRunnerKeyOwner({ userId: 'alice', name: 'Desktop app' }, exists)).toEqual({
      userId: 'alice',
    });
  });

  it("refuses an agent's per-session spawn key, though it carries the owner's id", () => {
    expect(desktopRunnerKeyOwner({ userId: 'alice', name: 'spawn:s-1' }, exists)).toBeNull();
  });

  it('refuses recovery and autopilot keys, which agents hold too', () => {
    for (const name of ['spawn-recovery (abcd1234)', 'autopilot:agent-hub:run-1']) {
      expect(desktopRunnerKeyOwner({ userId: 'alice', name }, exists), name).toBeNull();
    }
  });

  it('refuses unknown keys and deleted users', () => {
    expect(desktopRunnerKeyOwner(null, exists)).toBeNull();
    expect(desktopRunnerKeyOwner({ userId: 'gone', name: 'Desktop app' }, exists)).toBeNull();
  });
});
