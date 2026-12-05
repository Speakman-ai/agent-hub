import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import request from 'supertest';
import { WebSocketServer, WebSocket } from 'ws';
import { type LocalNetworkSettings } from '../shared/utils/localNetwork.js';
import { createPreviewProxyHandler, handlePreviewProxyUpgrade } from './preview/preview-proxy.js';
import { isPublicPath } from './auth.js';
import {
  buildUpgradeRequest as prBuildUpgradeRequest,
  upstreamHeaders as prUpstreamHeaders,
} from './preview/pr-environment-proxy.js';
import {
  createLocalNetworkGate,
  createSettingsCache,
  generatePairingToken,
  hashPairingToken,
  installUpgradeGuard,
  stripPairingCredentials,
  stripPairingFromPath,
  OAUTH_CALLBACKS,
  isLocalOwnerRequest,
  localMachineIdentity,
  readLocalNetworkSettings,
  writeLocalNetworkSettings,
} from './local-network.js';

const TOKEN = 'ahpair_test-token-value';

function settings(overrides: Partial<LocalNetworkSettings> = {}): LocalNetworkSettings {
  return {
    networkAccess: true,
    pairingTokenHash: hashPairingToken(TOKEN),
    pairingTokenCreatedAt: null,
    upgradeNoticePending: false,
    ...overrides,
  };
}

function gate(s: LocalNetworkSettings, serverPort = 3051) {
  return createLocalNetworkGate({
    settings: () => s,
    identity: () => ({ localAddresses: ['192.168.1.20'], localHostnames: ['mybox'] }),
    extraOrigins: () => ['http://localhost:3050'],
    serverPort: () => serverPort,
  });
}

function fakeReq(opts: {
  remote: string;
  host: string;
  url?: string;
  headers?: Record<string, string>;
}): IncomingMessage {
  return {
    url: opts.url ?? '/api/projects',
    headers: { host: opts.host, ...opts.headers },
    socket: { remoteAddress: opts.remote },
  } as unknown as IncomingMessage;
}

const rest = (pathname = '/api/projects') => ({ isUpgrade: false, pathname, method: 'GET' });

describe('local network gate: pairing', () => {
  const g = gate(settings());

  it('lets a loopback caller through with no token', () => {
    expect(g.check(fakeReq({ remote: '127.0.0.1', host: 'localhost:3051' }), rest()).ok).toBe(true);
    expect(g.check(fakeReq({ remote: '::1', host: '[::1]:3051' }), rest()).ok).toBe(true);
  });

  it('refuses a LAN caller without the token', () => {
    const v = g.check(fakeReq({ remote: '192.168.1.50', host: '192.168.1.20:3051' }), rest());
    expect(v).toMatchObject({ ok: false, status: 401, code: 'local_pairing_required' });
  });

  it('admits a LAN caller with the token in the header, cookie or API key field', () => {
    const variants: Record<string, string>[] = [
      { 'x-agent-hub-pairing': TOKEN },
      { cookie: `other=1; ahub_pairing=${TOKEN}` },
      { 'x-api-key': TOKEN },
    ];
    for (const headers of variants) {
      const req = fakeReq({ remote: '192.168.1.50', host: '192.168.1.20:3051', headers });
      expect(g.check(req, rest()).ok).toBe(true);
    }
  });

  it('admits a Tailscale caller with the token', () => {
    const req = fakeReq({
      remote: '100.88.1.2',
      host: 'mybox.tail1.ts.net:3051',
      headers: { 'x-agent-hub-pairing': TOKEN },
    });
    expect(g.check(req, rest()).ok).toBe(true);
  });

  it('refuses a wrong token', () => {
    const req = fakeReq({
      remote: '100.88.1.2',
      host: '100.70.0.1:3051',
      headers: { 'x-agent-hub-pairing': 'ahpair_wrong' },
    });
    expect(g.check(req, rest()).ok).toBe(false);
  });

  it('does not read the token from the REST query string', () => {
    const req = fakeReq({
      remote: '192.168.1.50',
      host: '192.168.1.20:3051',
      url: `/api/projects?pairing=${TOKEN}`,
    });
    expect(g.check(req, rest()).ok).toBe(false);
  });

  it('refuses an upgrade from another Tailscale machine even though its name is in the tailnet', () => {
    const req = fakeReq({
      remote: '127.0.0.1',
      host: 'localhost:3051',
      url: '/',
      headers: { origin: 'http://other.tail1.ts.net:3051' },
    });
    expect(g.checkUpgrade(req)).toMatchObject({ ok: false, code: 'local_origin_not_allowed' });
  });

  it('lets a CORS preflight from a paired remote client through to CORS', () => {
    const req = fakeReq({ remote: '100.88.1.2', host: '100.70.0.1:3051' });
    expect(
      g.check(req, { isUpgrade: false, pathname: '/api/projects', method: 'OPTIONS' }).ok,
    ).toBe(true);
  });

  it('reads ?pairing= and an ahpair_ ?apiKey= on upgrades', () => {
    for (const url of [`/?pairing=${TOKEN}`, `/api/sessions/s/terminal/ws?apiKey=${TOKEN}`]) {
      const req = fakeReq({ remote: '192.168.1.50', host: '192.168.1.20:3051', url });
      expect(g.checkUpgrade(req).ok).toBe(true);
    }
  });

  it('treats a loopback socket with a LAN Host (a dev proxy relaying a device) as remote', () => {
    const v = g.check(fakeReq({ remote: '127.0.0.1', host: '192.168.1.20:3050' }), rest());
    expect(v).toMatchObject({ ok: false, status: 401 });
  });

  it('serves the SPA shell and the pair call before pairing', () => {
    const remote = { remote: '192.168.1.50', host: '192.168.1.20:3051' };
    expect(g.check(fakeReq(remote), rest('/')).ok).toBe(true);
    expect(g.check(fakeReq(remote), rest('/assets/index-abc.js')).ok).toBe(true);
    expect(
      g.check(fakeReq(remote), {
        isUpgrade: false,
        pathname: '/api/local-network/pair',
        method: 'POST',
      }).ok,
    ).toBe(true);
    // Static mounts are served like a hosted Hub serves them; the API is not.
    expect(g.check(fakeReq(remote), rest('/uploads/shot.png')).ok).toBe(true);
    expect(g.check(fakeReq(remote), rest('/api/projects')).ok).toBe(false);
    expect(g.check(fakeReq(remote), rest('/git/agent-hub.git/info/refs')).ok).toBe(false);
  });

  it('refuses every non-loopback caller when network access is off', () => {
    const closed = gate(settings({ networkAccess: false }));
    const req = fakeReq({
      remote: '192.168.1.50',
      host: 'localhost:3051',
      headers: { 'x-agent-hub-pairing': TOKEN },
    });
    expect(closed.check(req, rest()).ok).toBe(false);
  });

  it('refuses a token when none has been generated', () => {
    const noToken = gate(settings({ pairingTokenHash: null }));
    const req = fakeReq({
      remote: '192.168.1.50',
      host: '192.168.1.20:3051',
      headers: { 'x-agent-hub-pairing': TOKEN },
    });
    expect(noToken.check(req, rest()).ok).toBe(false);
  });
});

describe('local network gate: token rotation', () => {
  it('admits a fresh cookie even when a stale token is still sent as the API key', () => {
    const rotated = gate(settings({ pairingTokenHash: hashPairingToken('ahpair_new') }));
    const req = fakeReq({
      remote: '192.168.1.50',
      host: '192.168.1.20:3051',
      headers: { 'x-api-key': TOKEN, cookie: 'ahub_pairing=ahpair_new' },
    });
    expect(rotated.check(req, rest())).toMatchObject({ ok: true, paired: true });
    expect(rotated.check(req, rest())).not.toHaveProperty('pairedToken');
  });

  it('admits a fresh header even when a stale cookie rides along, and reissues the cookie', () => {
    const rotated = gate(settings({ pairingTokenHash: hashPairingToken('ahpair_new') }));
    const req = fakeReq({
      remote: '192.168.1.50',
      host: '192.168.1.20:3051',
      headers: { 'x-agent-hub-pairing': 'ahpair_new', cookie: `ahub_pairing=${TOKEN}` },
    });
    expect(rotated.check(req, rest())).toMatchObject({ ok: true, pairedToken: 'ahpair_new' });
  });

  it('still refuses when every presented token is stale', () => {
    const rotated = gate(settings({ pairingTokenHash: hashPairingToken('ahpair_new') }));
    const req = fakeReq({
      remote: '192.168.1.50',
      host: '192.168.1.20:3051',
      headers: { 'x-api-key': TOKEN, cookie: `ahub_pairing=${TOKEN}` },
    });
    expect(rotated.check(req, rest()).ok).toBe(false);
  });
});

describe('local network gate: Host header (REST)', () => {
  function app(s: LocalNetworkSettings) {
    const a = express();
    a.use(gate(s).middleware());
    a.get('/api/ping', (_req, res) => res.json({ ok: true }));
    return a;
  }

  it('answers 403 to a rebinding Host', async () => {
    const res = await request(app(settings())).get('/api/ping').set('Host', 'attacker.example');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('local_host_not_allowed');
  });

  it('passes localhost and an allowed ts.net name', async () => {
    expect(
      (await request(app(settings())).get('/api/ping').set('Host', 'localhost:3051')).status,
    ).toBe(200);
    // supertest connects over loopback, so a ts.net Host is a relayed caller and needs the token.
    const res = await request(app(settings()))
      .get('/api/ping')
      .set('Host', 'mybox.tail1.ts.net:3051')
      .set('x-agent-hub-pairing', TOKEN);
    expect(res.status).toBe(200);
  });

  it('refuses a ts.net Host when network access is off', async () => {
    const res = await request(app(settings({ networkAccess: false })))
      .get('/api/ping')
      .set('Host', 'mybox.tail1.ts.net:3051');
    expect(res.status).toBe(403);
  });
});

describe('local network gate: CORS on refusals', () => {
  it('an unpaired cross-origin status request gets a readable 401 with CORS headers', async () => {
    const a = express();
    // Arrive from another device on the LAN.
    a.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '192.168.1.50',
        configurable: true,
      });
      next();
    });
    a.use(gate(settings()).middleware(cors({ origin: ['http://localhost:3050'] })));
    a.get('/api/auth/status', (_req, res) => res.json({ ok: true }));

    const res = await request(a)
      .get('/api/auth/status')
      .set('Host', '192.168.1.20:3051')
      .set('Origin', 'http://localhost:3050');
    expect(res.status).toBe(401);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3050');
    expect(res.body.code).toBe('local_pairing_required');

    const foreign = await request(a)
      .get('/api/auth/status')
      .set('Host', '192.168.1.20:3051')
      .set('Origin', 'https://evil.example');
    expect(foreign.status).toBe(401);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('installUpgradeGuard', () => {
  let server: Server;
  let port: number;
  let accepted: number;

  beforeEach(async () => {
    accepted = 0;
    server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    // A listener added before the guard, the way prependListener tunnels are.
    server.prependListener('upgrade', (req, socket, head) => {
      accepted += 1;
      wss.handleUpgrade(req, socket, head, (ws) => ws.close());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    const g = gate(settings({ networkAccess: false }), port);
    installUpgradeGuard(server, g.checkUpgrade);
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  function connect(opts: { origin?: string; host?: string }): Promise<number | 'open'> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(opts.host ? { headers: { host: opts.host } } : {}),
      });
      ws.on('open', () => {
        resolve('open');
        ws.close();
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => {});
    });
  }

  it('refuses an upgrade from a foreign origin before any listener runs', async () => {
    expect(await connect({ origin: 'https://evil.example' })).toBe(403);
    expect(accepted).toBe(0);
  });

  it('refuses an upgrade with a rebinding Host', async () => {
    expect(await connect({ host: `attacker.example:${port}` })).toBe(403);
    expect(accepted).toBe(0);
  });

  it("accepts the app's own origin and a missing origin", async () => {
    expect(await connect({ origin: `http://localhost:${port}`, host: `localhost:${port}` })).toBe(
      'open',
    );
    expect(await connect({ host: `localhost:${port}` })).toBe('open');
    expect(accepted).toBe(2);
  });
});

describe('revoking paired sockets', () => {
  it('closes a paired WebSocket that stays open across token regeneration', async () => {
    const s = settings();
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, () => {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const g = gate(s, port);
    installUpgradeGuard(server, g.checkUpgrade, g.trackPairedSocket);

    const open = (url: string, host: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(url, { headers: { host } });
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      });
    // A LAN Host over loopback is a relayed device, so it needs the token.
    const paired = await open(`ws://127.0.0.1:${port}/?pairing=${TOKEN}`, `192.168.1.20:${port}`);
    const local = await open(`ws://127.0.0.1:${port}/`, `localhost:${port}`);
    const closed = new Promise<void>((r) => paired.on('close', () => r()));

    // Rotation: new hash stored, then paired sockets closed.
    s.pairingTokenHash = hashPairingToken(generatePairingToken());
    expect(g.revokePairedSockets()).toBe(1);
    await closed;
    expect(local.readyState).toBe(WebSocket.OPEN);

    // The old token no longer opens a socket.
    await expect(
      open(`ws://127.0.0.1:${port}/?pairing=${TOKEN}`, `192.168.1.20:${port}`),
    ).rejects.toThrow();

    local.close();
    await new Promise<void>((r) => server.close(() => r()));
  });
});

describe('settings file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'local-net-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('starts a fresh install with network access off', () => {
    expect(readLocalNetworkSettings(dir).networkAccess).toBe(false);
  });

  it('does not treat a database it created itself as an older install', () => {
    // The server opens agent-hub.db during startup, before this read.
    writeFileSync(path.join(dir, 'agent-hub.db'), '');
    expect(readLocalNetworkSettings(dir).networkAccess).toBe(false);
  });

  it('keeps the decision the desktop app already wrote', () => {
    writeFileSync(
      path.join(dir, 'local-network.json'),
      JSON.stringify({ networkAccess: true, upgradeNoticePending: true }),
    );
    expect(readLocalNetworkSettings(dir)).toMatchObject({
      networkAccess: true,
      upgradeNoticePending: true,
    });
  });

  it('reads a corrupt file as loopback only', () => {
    writeFileSync(path.join(dir, 'local-network.json'), '{nope');
    expect(readLocalNetworkSettings(dir).networkAccess).toBe(false);
  });

  it('cache picks up a write after invalidate', () => {
    const cache = createSettingsCache(dir);
    expect(cache.get().pairingTokenHash).toBeNull();
    const hash = hashPairingToken(generatePairingToken());
    writeLocalNetworkSettings(dir, { ...cache.get(), pairingTokenHash: hash });
    cache.invalidate();
    expect(cache.get().pairingTokenHash).toBe(hash);
  });
});

describe('isLocalOwnerRequest behind a local proxy', () => {
  const req = (remote: string, host: string, xff?: string) =>
    fakeReq({ remote, host, headers: xff ? { 'x-forwarded-for': xff } : {} });

  it('trusts a loopback peer the proxy recorded', () => {
    expect(isLocalOwnerRequest(req('127.0.0.1', 'localhost:3050', '127.0.0.1'))).toBe(true);
    expect(isLocalOwnerRequest(req('127.0.0.1', 'localhost:3050', '::ffff:127.0.0.1'))).toBe(true);
  });

  it('refuses a LAN device that sends Host: localhost through the dev proxy', () => {
    expect(isLocalOwnerRequest(req('127.0.0.1', 'localhost:3050', '192.168.1.50'))).toBe(false);
    // A forged loopback entry does not help: the proxy appends the real peer after it.
    expect(isLocalOwnerRequest(req('127.0.0.1', 'localhost:3050', '127.0.0.1, 192.168.1.50'))).toBe(
      false,
    );
  });

  it("keeps the Hub preview viewer local: nginx's public address first, then the loopback hop", () => {
    expect(isLocalOwnerRequest(req('127.0.0.1', '127.0.0.1:4100', '203.0.113.7, 127.0.0.1'))).toBe(
      true,
    );
  });
});

describe('dev proxy on all interfaces (integration)', () => {
  const lanIp = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

  it.skipIf(!lanIp)(
    'a LAN request with Host: localhost through the proxy cannot reach owner routes',
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'local-net-proxy-'));
      const cache = createSettingsCache(dir);
      const backend = express();
      backend.use(
        createLocalNetworkGate({
          settings: cache.get,
          identity: localMachineIdentity,
          extraOrigins: () => [],
          serverPort: () => 0,
        }).middleware(),
      );
      backend.get('/api/projects', (_req, res) => res.json({ ok: true }));
      const api = createServer(backend);
      await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
      const apiPort = (api.address() as AddressInfo).port;

      // Same forwarding as Vite with xfwd: keep Host, append the real peer.
      const proxy = createServer((req, res) => {
        const prior = req.headers['x-forwarded-for'];
        const headers = {
          ...req.headers,
          'x-forwarded-for': `${prior ? `${prior},` : ''}${req.socket.remoteAddress}`,
        };
        const upstream = httpRequest(
          { host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers },
          (r) => {
            res.writeHead(r.statusCode ?? 502, r.headers);
            r.pipe(res);
          },
        );
        req.pipe(upstream);
      });
      await new Promise<void>((r) => proxy.listen(0, '0.0.0.0', r));
      const proxyPort = (proxy.address() as AddressInfo).port;

      const get = (host: string, xff?: string) =>
        new Promise<number>((resolve, reject) => {
          httpRequest(
            {
              host,
              port: proxyPort,
              path: '/api/projects',
              headers: {
                host: `localhost:${proxyPort}`,
                ...(xff ? { 'x-forwarded-for': xff } : {}),
              },
            },
            (r) => {
              r.resume();
              resolve(r.statusCode ?? 0);
            },
          )
            .on('error', reject)
            .end();
        });
      try {
        expect(await get('127.0.0.1')).toBe(200);
        expect(await get(lanIp!)).toBe(403);
        expect(await get(lanIp!, '127.0.0.1')).toBe(403);
      } finally {
        await new Promise<void>((r) => proxy.close(() => r()));
        await new Promise<void>((r) => api.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('nested preview behind the parent Hub preview proxy (integration)', () => {
  // The nested local-mode Agent Hub, as a session preview runs it, behind the
  // parent Hub's real preview proxy (HTTP handler and WebSocket tunnel).
  async function stack() {
    const nested = express();
    const nestedServer = createServer(nested);
    await new Promise<void>((r) => nestedServer.listen(0, '127.0.0.1', r));
    const nestedPort = (nestedServer.address() as AddressInfo).port;
    const g = createLocalNetworkGate({
      settings: () => settings({ networkAccess: false, pairingTokenHash: null }),
      identity: () => ({ localAddresses: [], localHostnames: [] }),
      extraOrigins: () => [],
      serverPort: () => nestedPort,
    });
    nested.use(g.middleware());
    nested.post('/api/thing', (_req, res) => res.json({ ok: true }));
    installUpgradeGuard(nestedServer, g.checkUpgrade);
    const wss = new WebSocketServer({ noServer: true });
    nestedServer.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => ws.close());
    });

    const deps = {
      getSessionPreviewPort: () => nestedPort,
      getSessionPreviewHost: () => '127.0.0.1',
      userOwnsSession: () => true,
    };
    const parent = express();
    parent.all('/api/sessions/:sessionId/preview/proxy/*', createPreviewProxyHandler(deps));
    const parentServer = createServer(parent);
    parentServer.on('upgrade', (req, socket, head) =>
      handlePreviewProxyUpgrade(req, socket, head, deps),
    );
    await new Promise<void>((r) => parentServer.listen(0, '127.0.0.1', r));
    const parentPort = (parentServer.address() as AddressInfo).port;
    return {
      parent,
      parentPort,
      close: async () => {
        await new Promise<void>((r) => parentServer.close(() => r()));
        await new Promise<void>((r) => nestedServer.close(() => r()));
      },
    };
  }

  const post = (app: express.Express, host: string, origin: string) =>
    request(app)
      .post('/api/sessions/s1/preview/proxy/api/thing')
      .set('Host', host)
      .set('Origin', origin);

  function upgrade(port: number, host: string, origin: string): Promise<number | 'open'> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/s1/preview/proxy/ws`, {
        origin,
        headers: { host },
      });
      ws.on('open', () => {
        resolve('open');
        ws.close();
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => {});
    });
  }

  // How the viewer reached the parent Hub: on the desktop, from the LAN, over Tailscale.
  const viewers = ['localhost:3051', '192.168.1.20:3051', 'mybox.tail1.ts.net:3051'];

  it('accepts writes and sockets from the parent Hub page under any name it was opened by', async () => {
    const { parent, parentPort, close } = await stack();
    try {
      for (const host of viewers) {
        expect((await post(parent, host, `http://${host}`)).status).toBe(200);
        expect(await upgrade(parentPort, host, `http://${host}`)).toBe('open');
      }
    } finally {
      await close();
    }
  });

  it('still refuses a foreign page, even through the parent proxy', async () => {
    const { parent, parentPort, close } = await stack();
    try {
      const foreign = await post(parent, '192.168.1.20:3051', 'https://evil.example');
      expect(foreign.status).toBe(403);
      expect(foreign.body.code).toBe('local_origin_not_allowed');
      // Another device's page naming a different host than the one requested.
      expect((await post(parent, '192.168.1.20:3051', 'http://192.168.1.99:3051')).status).toBe(
        403,
      );
      expect(await upgrade(parentPort, '192.168.1.20:3051', 'https://evil.example')).toBe(403);
    } finally {
      await close();
    }
  });
});

describe('static asset mounts and WebViews', () => {
  const SANDBOX = 'sandbox allow-scripts';
  function app() {
    const a = express();
    a.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '100.88.1.2',
        configurable: true,
      });
      next();
    });
    a.use(gate(settings()).middleware());
    // Design mounts answer with a sandbox CSP, which gives the page an opaque
    // origin: its sub-requests carry no cookie and no header at all.
    for (const mount of ['/session-files/s1/design', '/design-files/d1']) {
      a.get(`${mount}/:file`, (req, res) => {
        res.setHeader('Content-Security-Policy', SANDBOX);
        res.send(req.params.file);
      });
    }
    a.get('/uploads/a.png', (_req, res) => res.type('png').send('png'));
    a.get('/api/sessions/s1/preview/proxy/', (_req, res) => res.send('preview'));
    a.post('/uploads/a.png', (_req, res) => res.send('written'));
    return a;
  }
  const host = '100.70.0.1:3051';

  it('serves a sandboxed design and its sibling assets with no credential, like a hosted Hub', async () => {
    for (const path of [
      '/session-files/s1/design/index.html',
      '/session-files/s1/design/styles.css',
      '/design-files/d1/app.js',
      '/uploads/a.png',
    ]) {
      const res = await request(app()).get(path).set('Host', host);
      expect(res.status).toBe(200);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const page = await request(app()).get('/session-files/s1/design/index.html').set('Host', host);
    expect(page.headers['content-security-policy']).toBe(SANDBOX);
  });

  it('still applies the Host check and the write rules to asset mounts', async () => {
    expect(
      (await request(app()).get('/uploads/a.png').set('Host', 'attacker.example')).status,
    ).toBe(403);
    expect((await request(app()).post('/uploads/a.png').set('Host', host)).status).toBe(401);
  });

  it('pairs a preview WebView by its first request and sets the cookie for its sub-requests', async () => {
    const unpaired = await request(app()).get('/api/sessions/s1/preview/proxy/').set('Host', host);
    expect(unpaired.status).toBe(401);
    const res = await request(app())
      .get('/api/sessions/s1/preview/proxy/')
      .set('Host', host)
      .set('X-API-Key', TOKEN);
    expect(res.status).toBe(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toContain(`ahub_pairing=${TOKEN}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
  });

  it('does not reissue the cookie to a request that already carries it', async () => {
    const res = await request(app())
      .get('/api/sessions/s1/preview/proxy/')
      .set('Host', host)
      .set('Cookie', `ahub_pairing=${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('paired browser flows that cannot carry the pairing cookie', () => {
  it('lets an OAuth provider redirect back to its callback, which verifies its own signed state', async () => {
    for (const path of OAUTH_CALLBACKS) {
      // The handler is reached without the local Owner identity: hosted Hubs
      // serve the same path publicly and identify the user by the state JWT.
      expect(isPublicPath(path, 'GET')).toBe(true);
    }
    const a = express();
    a.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '100.88.1.2',
        configurable: true,
      });
      next();
    });
    a.use(gate(settings()).middleware());
    a.get('/api/auth/github/callback', (req, res) => res.json({ state: req.query.state }));
    a.post('/api/auth/github/callback', (_req, res) => res.send('no'));
    const host = '100.70.0.1:3051';
    // A cross-site redirect: no cookie, no pairing header.
    const back = await request(a)
      .get('/api/auth/github/callback?code=c&state=signed')
      .set('Host', host);
    expect(back.status).toBe(200);
    expect(back.body.state).toBe('signed');
    // Only the GET redirect target is open; other methods still need pairing.
    expect((await request(a).post('/api/auth/github/callback').set('Host', host)).status).toBe(401);
    // And the rest of the auth API is still gated.
    expect((await request(a).get('/api/auth/github/start').set('Host', host)).status).toBe(401);
  });

  it("accepts sockets from the dev client served on this machine's LAN name", () => {
    const g = createLocalNetworkGate({
      settings: () => settings(),
      identity: () => ({ localAddresses: ['192.168.1.20'], localHostnames: [] }),
      extraOrigins: () => [],
      serverPort: () => 3051,
      devClientPorts: () => [3050],
    });
    const upgrade = (origin: string) =>
      g.checkUpgrade(
        fakeReq({
          remote: '192.168.1.50',
          host: '192.168.1.20:3051',
          url: `/?pairing=${TOKEN}`,
          headers: { origin },
        }),
      );
    expect(upgrade('http://192.168.1.20:3050')).toMatchObject({ ok: true, paired: true });
    expect(upgrade('http://192.168.1.99:3050').ok).toBe(false);
  });
});

describe('pairing credentials never reach a proxied app', () => {
  const app = { cookie: 'app_session=keep; other=1' };

  it('strips the pairing cookie, header and ahpair_ API key, keeping the app’s own', () => {
    expect(
      stripPairingCredentials({
        cookie: `app_session=keep; ahub_pairing=${TOKEN}; other=1`,
        'x-agent-hub-pairing': TOKEN,
        'x-api-key': TOKEN,
        authorization: 'Bearer app-token',
      }),
    ).toEqual({ cookie: app.cookie, authorization: 'Bearer app-token' });
    expect(stripPairingCredentials({ 'x-api-key': 'app-key' })).toEqual({ 'x-api-key': 'app-key' });
    expect(stripPairingCredentials({ cookie: `ahub_pairing=${TOKEN}` })).toEqual({});
  });

  it('strips pairing from an upgrade path and leaves other parameters', () => {
    expect(stripPairingFromPath(`/hmr?pairing=${TOKEN}&token=vite`)).toBe('/hmr?token=vite');
    expect(stripPairingFromPath(`/ws?apiKey=${TOKEN}`)).toBe('/ws');
    expect(stripPairingFromPath('/ws?apiKey=app-key')).toBe('/ws?apiKey=app-key');
  });

  it('the session preview proxy forwards neither on HTTP nor on the WebSocket tunnel', async () => {
    const seen: { headers: Record<string, unknown>; url?: string }[] = [];
    const upstream = createServer((req, res) => {
      seen.push({ headers: req.headers, url: req.url });
      res.end('ok');
    });
    const wss = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => {
      seen.push({ headers: req.headers, url: req.url });
      wss.handleUpgrade(req, socket, head, (ws) => ws.close());
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const deps = {
      getSessionPreviewPort: () => upstreamPort,
      getSessionPreviewHost: () => '127.0.0.1',
      userOwnsSession: () => true,
    };
    const parent = express();
    parent.all('/api/sessions/:sessionId/preview/proxy/*', createPreviewProxyHandler(deps));
    const parentServer = createServer(parent);
    parentServer.on('upgrade', (req, socket, head) =>
      handlePreviewProxyUpgrade(req, socket, head, deps),
    );
    await new Promise<void>((r) => parentServer.listen(0, '127.0.0.1', r));
    const parentPort = (parentServer.address() as AddressInfo).port;
    const credentials = {
      cookie: `app_session=keep; ahub_pairing=${TOKEN}`,
      'x-agent-hub-pairing': TOKEN,
      'x-api-key': TOKEN,
    };
    try {
      await request(parentServer).get('/api/sessions/s1/preview/proxy/page').set(credentials);
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${parentPort}/api/sessions/s1/preview/proxy/hmr?pairing=${TOKEN}&v=1`,
          { headers: credentials },
        );
        ws.on('open', () => ws.close());
        ws.on('close', () => resolve());
        ws.on('error', () => resolve());
      });
      expect(seen).toHaveLength(2);
      for (const { headers, url } of seen) {
        expect(JSON.stringify(headers)).not.toContain(TOKEN);
        expect(headers.cookie).toBe('app_session=keep');
        expect(url).not.toContain(TOKEN);
      }
      expect(seen[1].url).toBe('/hmr?v=1');
    } finally {
      await new Promise<void>((r) => parentServer.close(() => r()));
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it('the PR environment proxy forwards neither', () => {
    const req = {
      method: 'GET',
      url: `/socket?pairing=${TOKEN}`,
      httpVersion: '1.1',
      headers: {
        host: 'pr-1--p.preview.example',
        cookie: `app_session=keep; ahub_pairing=${TOKEN}`,
        'x-agent-hub-pairing': TOKEN,
        'x-api-key': TOKEN,
        upgrade: 'websocket',
      },
    } as unknown as IncomingMessage;
    const headers = prUpstreamHeaders(req, { clientIp: '10.0.0.1', proto: 'https' });
    expect(JSON.stringify(headers)).not.toContain(TOKEN);
    expect(headers.cookie).toBe('app_session=keep');
    const raw = prBuildUpgradeRequest(req, { clientIp: '10.0.0.1', proto: 'https' });
    expect(raw).not.toContain(TOKEN);
    expect(raw.startsWith('GET /socket HTTP/1.1')).toBe(true);
  });
});

describe('pairing cookie survives an upstream that sets its own cookie', () => {
  it('a WebView first load through the preview proxy gets both cookies', async () => {
    const upstream = createServer((_req, res) => {
      res.setHeader('Set-Cookie', 'app_session=abc; Path=/');
      res.setHeader('Content-Type', 'text/plain');
      res.end('page');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const a = express();
    a.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '100.88.1.2',
        configurable: true,
      });
      next();
    });
    a.use(gate(settings()).middleware());
    a.all(
      '/api/sessions/:sessionId/preview/proxy/*',
      createPreviewProxyHandler({
        getSessionPreviewPort: () => upstreamPort,
        getSessionPreviewHost: () => '127.0.0.1',
        userOwnsSession: () => true,
      }),
    );
    try {
      const res = await request(a)
        .get('/api/sessions/s1/preview/proxy/index.html')
        .set('Host', '100.70.0.1:3051')
        .set('X-API-Key', TOKEN);
      expect(res.status).toBe(200);
      const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
      expect(cookies.some((c) => c.startsWith(`ahub_pairing=${TOKEN}`))).toBe(true);
      expect(cookies.some((c) => c.startsWith('app_session=abc'))).toBe(true);

      // The page's next request rides on the cookie alone.
      const pairing = cookies.find((c) => c.startsWith('ahub_pairing='))!.split(';')[0];
      const sub = await request(a)
        .get('/api/sessions/s1/preview/proxy/app.js')
        .set('Host', '100.70.0.1:3051')
        .set('Cookie', pairing);
      expect(sub.status).toBe(200);
    } finally {
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
