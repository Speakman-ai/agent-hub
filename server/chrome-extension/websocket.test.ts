import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { WebSocket } from 'ws';
import {
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_SUBPROTOCOL,
  CHROME_EXTENSION_WS_PATH,
  chromeExtensionKeyProtocol,
  encodeChromeFrame,
  parseHubToChromeExtensionFrame,
  type HubToChromeExtensionFrame,
} from '../../shared/utils/chromeExtensionProtocol.js';
import { attachChromeExtensionWebSocket, isChromeExtensionWebSocketPath } from './websocket.js';
import { ChromeExtensionRegistry } from './registry.js';
import createChromeExtensionRoutes from '../routes/chrome-extension.js';
import type { AuthenticatedRequest } from '../auth.js';
import createWebSocket from '../websocket.js';
import type { WebSocketDeps } from '../types.js';

const ANA_KEY = `ahub_${'a'.repeat(43)}`;
const BOB_KEY = `ahub_${'b'.repeat(43)}`;
let KEYS: Record<string, string> = {};

let server: Server;
let registry: ChromeExtensionRegistry;
let handle: ReturnType<typeof attachChromeExtensionWebSocket>;
let url: string;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  KEYS = { [ANA_KEY]: 'ana', [BOB_KEY]: 'bob' };
  registry = new ChromeExtensionRegistry();
  server = createServer();
  handle = attachChromeExtensionWebSocket(server, {
    registry,
    verifyKey: (key) => (KEYS[key] ? { userId: KEYS[key] } : null),
    endedSessions: (_userId, ids) => ids.filter((id) => id.startsWith('gone')),
    helloTimeoutMs: 200,
    revalidateMs: 100,
    logger: { info: () => {}, warn: () => {} },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${CHROME_EXTENSION_WS_PATH}`;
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

function frames(ws: WebSocket): HubToChromeExtensionFrame[] {
  const got: HubToChromeExtensionFrame[] = [];
  ws.on('message', (raw) => {
    const parsed = parseHubToChromeExtensionFrame(raw.toString());
    if (parsed.ok) got.push(parsed.frame);
  });
  return got;
}

async function until<T>(fn: () => T | undefined, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function connectBrowser(key: string, sessions: string[] = []) {
  const ws = connect([CHROME_EXTENSION_SUBPROTOCOL, chromeExtensionKeyProtocol(key)]);
  const got = frames(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(
    encodeChromeFrame({
      type: 'hello',
      protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
      browserId: 'browser-1',
      browserName: 'Chrome 131',
      extensionVersion: '0.1.0',
      sessions,
    }),
  );
  await until(() => got.find((f) => f.type === 'welcome'));
  return { ws, got };
}

describe('chrome extension socket', () => {
  it('matches its path only', () => {
    expect(isChromeExtensionWebSocketPath('/api/chrome-extension/ws?x=1')).toBe(true);
    expect(isChromeExtensionWebSocketPath('/api/desktop-runner/ws')).toBe(false);
  });

  it('refuses an upgrade without a personal key, or with an unknown one', async () => {
    expect(await rejected(connect([CHROME_EXTENSION_SUBPROTOCOL]))).toBe(401);
    expect(
      await rejected(
        connect([
          CHROME_EXTENSION_SUBPROTOCOL,
          chromeExtensionKeyProtocol(`ahub_${'z'.repeat(43)}`),
        ]),
      ),
    ).toBe(401);
    expect(await rejected(connect([chromeExtensionKeyProtocol(ANA_KEY)]))).toBe(400);
  });

  it("registers the key's user, welcomes it, and closes groups of ended sessions", async () => {
    const { ws, got } = await connectBrowser(ANA_KEY, ['live-1', 'gone-1']);
    expect(ws.protocol).toBe(CHROME_EXTENSION_SUBPROTOCOL);
    expect(got[0]).toMatchObject({ type: 'welcome', userId: 'ana' });
    await until(() => got.find((f) => f.type === 'session-closed'));
    expect(got.filter((f) => f.type === 'session-closed')).toEqual([
      { type: 'session-closed', sessionId: 'gone-1' },
    ]);
    expect(registry.isConnected('ana')).toBe(true);
    expect(registry.isConnected('bob')).toBe(false);
  });

  it('round-trips an op and reports a drop as not connected', async () => {
    const { ws, got } = await connectBrowser(ANA_KEY);
    ws.on('message', (raw) => {
      const f = parseHubToChromeExtensionFrame(raw.toString());
      if (f.ok && f.frame.type === 'op') {
        ws.send(
          encodeChromeFrame({
            type: 'op-result',
            id: f.frame.id,
            result: { ok: true, tab: null, data: { op: 'tabs', tabs: [] } },
          }),
        );
      }
    });
    const r = await registry.drive('ana', 's1', { op: 'tabs' });
    expect(r).toMatchObject({ ok: true, data: { op: 'tabs' } });
    expect(got.some((f) => f.type === 'op')).toBe(true);
    ws.close();
    await until(() => !registry.isConnected('ana') || undefined);
    expect(await registry.drive('ana', 's1', { op: 'tabs' })).toMatchObject({ code: 'no_window' });
  });

  it('drops a connected browser as soon as its key is revoked', async () => {
    const { ws } = await connectBrowser(ANA_KEY);
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    delete KEYS[ANA_KEY];
    handle.revalidate();
    expect(registry.isConnected('ana')).toBe(false);
    expect(await registry.drive('ana', 's1', { op: 'tabs' })).toMatchObject({ code: 'no_window' });
    expect(await closed).toBe(4003);
  });

  it('drops a browser whose key stops verifying, on the periodic check', async () => {
    const { ws } = await connectBrowser(BOB_KEY);
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    KEYS[BOB_KEY] = 'someone-else';
    expect(await closed).toBe(4003);
    expect(registry.isConnected('bob')).toBe(false);
  });

  it('closes a socket whose first frame is not hello', async () => {
    const ws = connect([CHROME_EXTENSION_SUBPROTOCOL, chromeExtensionKeyProtocol(BOB_KEY)]);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    ws.send(JSON.stringify({ type: 'ping', at: 1 }));
    expect(await closed).toBe(4001);
  });
});

describe('chrome extension socket next to the chat socket', () => {
  it('is not claimed by the chat WebSocket registered before it, as in index.ts', async () => {
    const both = createServer();
    // Production order: the chat handler is attached first.
    const chat = createWebSocket(both, {
      getProjects: () => [],
      handleChat: vi.fn(),
      handleCancel: vi.fn(),
      handleDequeue: vi.fn(),
      handleEditQueueItem: vi.fn(),
      handleDesignChat: vi.fn(),
      handleDesignCancel: vi.fn(),
    } as unknown as WebSocketDeps);
    const reg = new ChromeExtensionRegistry();
    const ext = attachChromeExtensionWebSocket(both, {
      registry: reg,
      verifyKey: (key) => (KEYS[key] ? { userId: KEYS[key] } : null),
      logger: { info: () => {}, warn: () => {} },
    });
    await new Promise<void>((resolve) => both.listen(0, '127.0.0.1', resolve));
    const port = (both.address() as AddressInfo).port;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${CHROME_EXTENSION_WS_PATH}`, [
        CHROME_EXTENSION_SUBPROTOCOL,
        chromeExtensionKeyProtocol(ANA_KEY),
      ]);
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.send(
        encodeChromeFrame({
          type: 'hello',
          protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
          browserId: 'browser-1',
          browserName: 'Chrome',
          extensionVersion: '0.1.0',
          sessions: [],
        }),
      );
      await until(() => reg.isConnected('ana') || undefined);
      expect(chat.wss.clients.size).toBe(0);
    } finally {
      ext.close();
      chat.wss.close();
      await new Promise<void>((resolve) => both.close(() => resolve()));
    }
  });
});

describe('GET /api/chrome-extension/status', () => {
  function app(userId: string | null) {
    const a = express();
    a.use((req, _res, next) => {
      if (userId) (req as AuthenticatedRequest).authUserId = userId;
      next();
    });
    a.use(createChromeExtensionRoutes({ registry }));
    return a;
  }

  it("lists only the caller's browsers", async () => {
    await connectBrowser(ANA_KEY);
    const ana = await request(app('ana')).get('/api/chrome-extension/status');
    expect(ana.status).toBe(200);
    expect(ana.body).toMatchObject({
      connected: true,
      browsers: [{ browserName: 'Chrome 131', extensionVersion: '0.1.0' }],
    });
    const bob = await request(app('bob')).get('/api/chrome-extension/status');
    expect(bob.body).toEqual({ connected: false, browsers: [] });
    expect((await request(app(null)).get('/api/chrome-extension/status')).status).toBe(401);
  });
});
