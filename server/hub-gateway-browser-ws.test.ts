import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachHubGatewayBrowserWs,
  hubBrowserWsUrl,
  type HubGatewayBrowserWsDeps,
} from './hub-gateway-browser-ws.js';
import type { GatewayTarget } from './hub-gateway.js';
import { isUpgradeClaimed } from './upgrade-claim.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

/** A Hub whose browser socket echoes frames and reports what it was asked. */
async function fakeHub(opts: { reject?: number } = {}) {
  const server = createServer();
  const seen: Array<{ url?: string; key?: string }> = [];
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    seen.push({ url: req.url, key: req.headers['x-api-key'] as string });
    if (opts.reject) {
      socket.write(`HTTP/1.1 ${opts.reject} No\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'state', status: 'waiting' }));
      ws.on('message', (data) => ws.send(JSON.stringify({ type: 'echo', got: data.toString() })));
    });
  });
  cleanups.push(() => wss.close());
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, seen };
}

/** The desktop server: the relay first, then a local listener answering 404. */
async function localServer(deps: Partial<HubGatewayBrowserWsDeps> & { hubUrl: string }) {
  const server = createServer();
  const target = { project: { id: 'local-proj' }, link: { hubUrl: deps.hubUrl } } as GatewayTarget;
  const handle = attachHubGatewayBrowserWs(server, {
    hasLocalSession: () => false,
    hasGateway: () => true,
    resolveSession: async (id) => ({ target, path: `/api/sessions/${id}` }),
    credential: async () => ({ key: 'ahub_secret' }),
    ...deps,
  });
  let localUpgrades = 0;
  server.on('upgrade', (req, socket) => {
    if (!req.url?.includes('/browser/ws') || isUpgradeClaimed(req)) return;
    // Mirrors the local screencast listener: it has no Hub session.
    localUpgrades += 1;
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
  });
  cleanups.push(() => handle.close());
  const port = await listen(server);
  return { port, localUpgrades: () => localUpgrades };
}

function open(
  port: number,
  sessionId: string,
  opts: { query?: string; headers?: Record<string, string> } = {},
): Promise<{ ws: WebSocket; frames: any[] }> {
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/api/sessions/${sessionId}/browser/ws${opts.query ?? ''}`,
    { headers: opts.headers },
  );
  const frames: any[] = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
  cleanups.push(() => ws.terminate());
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve({ ws, frames }));
    ws.on('unexpected-response', (_q, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on('error', reject);
  });
}

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('hub gateway agent-browser socket', () => {
  it('relays a Hub session browser socket instead of answering 404', async () => {
    const hub = await fakeHub();
    const local = await localServer({ hubUrl: hub.url });
    const { ws, frames } = await open(local.port, 'sess-1');
    ws.send(JSON.stringify({ type: 'attach', maxWidth: 1280, maxHeight: 800 }));
    await until(() => frames.length >= 2);
    expect(frames[0]).toEqual({ type: 'state', status: 'waiting' });
    expect(JSON.parse(frames[1].got)).toMatchObject({ type: 'attach' });
    expect(hub.seen).toEqual([{ url: '/api/sessions/sess-1/browser/ws', key: 'ahub_secret' }]);
    expect(local.localUpgrades()).toBe(0);
  });

  it("relays the QA watch socket, also for this computer's copy of a Hub session", async () => {
    const hub = await fakeHub();
    const local = await localServer({
      hubUrl: hub.url,
      hasLocalSession: () => true,
      isRunnerSession: () => true,
    });
    const { frames } = await open(local.port, 'sess-1/finalize-qa');
    await until(() => frames.length >= 1);
    expect(hub.seen.map((s) => s.url)).toEqual(['/api/sessions/sess-1/finalize-qa/browser/ws']);
  });

  it('leaves a local session to the local listener', async () => {
    const hub = await fakeHub();
    const local = await localServer({ hubUrl: hub.url, hasLocalSession: () => true });
    await expect(open(local.port, 'sess-local')).rejects.toThrow('HTTP 404');
    expect(hub.seen).toHaveLength(0);
  });

  it('relays the desktop window carrying its login JWT', async () => {
    const hub = await fakeHub();
    const local = await localServer({ hubUrl: hub.url });
    const { frames } = await open(local.port, 'sess-jwt', { query: '?token=eyJhbGciOi.x.y' });
    await until(() => frames.length >= 1);
    expect(hub.seen).toHaveLength(1);
  });

  it.each([
    ['an x-api-key header', { headers: { 'x-api-key': 'ahub_agent' } }],
    ['a Bearer key', { headers: { authorization: 'Bearer ahub_agent' } }],
    ['a session header', { headers: { 'x-agent-hub-session-id': 'sess-agent' } }],
    ['an apiKey query', { query: '?apiKey=global-key' }],
    ['an ahub_ token query', { query: '?token=ahub_agent' }],
  ])('never relays an agent caller with %s on the owner key', async (_label, opts) => {
    const hub = await fakeHub();
    let resolved = 0;
    let credentials = 0;
    const local = await localServer({
      hubUrl: hub.url,
      resolveSession: async () => {
        resolved += 1;
        return null;
      },
      credential: async () => {
        credentials += 1;
        return { key: 'ahub_owner' };
      },
    });
    await expect(open(local.port, 'other-hub-session', opts)).rejects.toThrow('HTTP 404');
    expect(local.localUpgrades()).toBe(1);
    expect(resolved).toBe(0);
    expect(credentials).toBe(0);
    expect(hub.seen).toHaveLength(0);
  });

  it('shows why the Hub refused rather than retrying silently', async () => {
    const hub = await fakeHub({ reject: 401 });
    const local = await localServer({ hubUrl: hub.url });
    const { frames } = await open(local.port, 'sess-2');
    await until(() => frames.length >= 1);
    expect(frames[0]).toMatchObject({ type: 'error', code: 'hub_gateway' });
    expect(frames[0].message).toMatch(/Signed out of/);
  });

  it('reports a session no linked Hub owns', async () => {
    const hub = await fakeHub();
    const local = await localServer({ hubUrl: hub.url, resolveSession: async () => null });
    const { frames } = await open(local.port, 'missing');
    await until(() => frames.length >= 1);
    expect(frames[0].message).toMatch(/not found/);
  });

  it('builds the Hub socket URL from its base', () => {
    expect(hubBrowserWsUrl('https://hub.example.com/', '/api/sessions/a')).toBe(
      'wss://hub.example.com/api/sessions/a/browser/ws',
    );
  });
});
