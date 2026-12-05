import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  createLocalNetworkGate,
  createSettingsCache,
  hashPairingToken,
  readLocalNetworkSettings,
} from '../local-network.js';
import createLocalNetworkRoutes from './local-network.js';

let dir: string;
let revoked = 0;

function app(opts: { localMode?: boolean; boundHost?: string; remote?: string } = {}) {
  const cache = createSettingsCache(dir);
  const a = express();
  a.use(express.json());
  if (opts.remote) {
    a.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: opts.remote,
        configurable: true,
      });
      next();
    });
  }
  a.use(
    createLocalNetworkRoutes({
      localMode: () => opts.localMode ?? true,
      dataDir: dir,
      settings: cache.get,
      invalidate: cache.invalidate,
      boundHost: () => opts.boundHost ?? '127.0.0.1',
      configuredHost: () => '0.0.0.0',
      port: () => 3051,
      reachableAddresses: () => ['http://192.168.1.20:3051'],
      revokePairedConnections: () => {
        revoked += 1;
      },
      now: () => new Date('2026-12-05T00:00:00Z'),
    }),
  );
  return a;
}

beforeEach(() => {
  revoked = 0;
  dir = mkdtempSync(path.join(tmpdir(), 'local-net-routes-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('local network routes', () => {
  it('reports state and flags a restart when the setting changes the bind address', async () => {
    const res = await request(app()).put('/api/local-network').send({ networkAccess: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      networkAccess: true,
      boundHost: '127.0.0.1',
      restartRequired: true,
      addresses: ['http://192.168.1.20:3051'],
    });
    expect(readLocalNetworkSettings(dir).networkAccess).toBe(true);
  });

  it('rejects a non-boolean networkAccess', async () => {
    const res = await request(app()).put('/api/local-network').send({ networkAccess: 'yes' });
    expect(res.status).toBe(400);
  });

  it('dismisses the upgrade notice', async () => {
    const a = app();
    await request(a).put('/api/local-network').send({ networkAccess: true });
    const settingsFile = readLocalNetworkSettings(dir);
    expect(settingsFile.upgradeNoticePending).toBe(false);
    const res = await request(a).put('/api/local-network').send({ dismissUpgradeNotice: true });
    expect(res.body.upgradeNoticePending).toBe(false);
  });

  it('returns a new token once and stores only its hash', async () => {
    const res = await request(app()).post('/api/local-network/pairing-token');
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^ahpair_/);
    expect(res.body.pairingTokenSet).toBe(true);
    const stored = readLocalNetworkSettings(dir);
    expect(stored.pairingTokenHash).toBe(hashPairingToken(res.body.token));
    expect(JSON.stringify(stored)).not.toContain(res.body.token);
  });

  it('pairs with the right token and sets a strict HttpOnly cookie', async () => {
    const a = app();
    const { body } = await request(a).post('/api/local-network/pairing-token');
    const ok = await request(a).post('/api/local-network/pair').send({ token: body.token });
    expect(ok.status).toBe(204);
    const cookie = String(ok.headers['set-cookie']);
    expect(cookie).toContain('ahub_pairing=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');

    const bad = await request(a).post('/api/local-network/pair').send({ token: 'ahpair_nope' });
    expect(bad.status).toBe(401);
  });

  it('closes paired connections when the token is regenerated or access turns off', async () => {
    const a = app();
    await request(a).put('/api/local-network').send({ networkAccess: true });
    expect(revoked).toBe(0);
    await request(a).post('/api/local-network/pairing-token');
    expect(revoked).toBe(1);
    await request(a).put('/api/local-network').send({ dismissUpgradeNotice: true });
    expect(revoked).toBe(1);
    await request(a).put('/api/local-network').send({ networkAccess: false });
    expect(revoked).toBe(2);
  });

  it('regenerating invalidates the old token', async () => {
    const a = app();
    const first = (await request(a).post('/api/local-network/pairing-token')).body.token;
    await request(a).post('/api/local-network/pairing-token');
    const res = await request(a).post('/api/local-network/pair').send({ token: first });
    expect(res.status).toBe(401);
  });

  it('refuses management calls from another device, even a paired one', async () => {
    const a = app({ remote: '100.88.1.2' });
    expect((await request(a).get('/api/local-network')).status).toBe(403);
    expect((await request(a).post('/api/local-network/pairing-token')).status).toBe(403);
    expect((await request(a).put('/api/local-network').send({ networkAccess: false })).status).toBe(
      403,
    );
  });

  it('does not exist outside local mode', async () => {
    const a = app({ localMode: false });
    expect((await request(a).get('/api/local-network')).status).toBe(404);
    expect((await request(a).post('/api/local-network/pair').send({ token: 'x' })).status).toBe(
      404,
    );
  });
});

describe('local network gate and routes together', () => {
  it('a paired device relayed over loopback with a LAN Host cannot manage pairing', async () => {
    const cache = createSettingsCache(dir);
    const a = express();
    a.use(express.json());
    a.use(
      createLocalNetworkGate({
        settings: cache.get,
        identity: () => ({ localAddresses: ['192.168.1.20'], localHostnames: [] }),
        extraOrigins: () => [],
        serverPort: () => 3051,
      }).middleware(),
    );
    a.use(
      createLocalNetworkRoutes({
        localMode: () => true,
        dataDir: dir,
        settings: cache.get,
        invalidate: cache.invalidate,
        boundHost: () => '0.0.0.0',
        configuredHost: () => '0.0.0.0',
        port: () => 3051,
        reachableAddresses: () => [],
        revokePairedConnections: () => {},
      }),
    );

    // The owner, at the desktop, turns access on and issues a token.
    await request(a).put('/api/local-network').set('Host', 'localhost:3051').send({
      networkAccess: true,
    });
    const token = (
      await request(a).post('/api/local-network/pairing-token').set('Host', 'localhost:3051')
    ).body.token as string;

    // A device relayed by a local proxy: loopback socket, LAN Host, valid token.
    const relayed = (r: request.Test) =>
      r.set('Host', '192.168.1.20:3051').set('x-agent-hub-pairing', token);
    expect((await relayed(request(a).get('/api/local-network'))).status).toBe(403);
    expect((await relayed(request(a).post('/api/local-network/pairing-token'))).status).toBe(403);
    expect(
      (await relayed(request(a).put('/api/local-network')).send({ networkAccess: false })).status,
    ).toBe(403);
    expect(readLocalNetworkSettings(dir).networkAccess).toBe(true);
    expect(readLocalNetworkSettings(dir).pairingTokenHash).toBe(hashPairingToken(token));
  });
});

describe('cross-site requests to the owner routes', () => {
  function stack(revocations: { count: number }) {
    const cache = createSettingsCache(dir);
    const a = express();
    a.use(express.json());
    a.use(express.urlencoded({ extended: false }));
    a.use(
      createLocalNetworkGate({
        settings: cache.get,
        identity: () => ({ localAddresses: [], localHostnames: [] }),
        extraOrigins: () => ['http://localhost:3050'],
        serverPort: () => 3051,
      }).middleware(),
    );
    a.use(
      createLocalNetworkRoutes({
        localMode: () => true,
        dataDir: dir,
        settings: cache.get,
        invalidate: cache.invalidate,
        boundHost: () => '127.0.0.1',
        configuredHost: () => '0.0.0.0',
        port: () => 3051,
        reachableAddresses: () => [],
        revokePairedConnections: () => {
          revocations.count += 1;
        },
      }),
    );
    return a;
  }

  it('refuses a form POST from a foreign page and leaves the token alone', async () => {
    const revocations = { count: 0 };
    const a = stack(revocations);
    const first = await request(a)
      .post('/api/local-network/pairing-token')
      .set('Host', 'localhost:3051');
    expect(first.status).toBe(200);
    const hash = readLocalNetworkSettings(dir).pairingTokenHash;

    const forged = await request(a)
      .post('/api/local-network/pairing-token')
      .set('Host', 'localhost:3051')
      .set('Origin', 'https://evil.example')
      .type('form')
      .send('x=1');
    expect(forged.status).toBe(403);
    expect(forged.body.code).toBe('local_origin_not_allowed');
    expect(readLocalNetworkSettings(dir).pairingTokenHash).toBe(hash);
    expect(revocations.count).toBe(1);

    const turnOff = await request(a)
      .put('/api/local-network')
      .set('Host', 'localhost:3051')
      .set('Origin', 'https://evil.example')
      .type('form')
      .send('networkAccess=false');
    expect(turnOff.status).toBe(403);
  });

  it("accepts the app's own origin, the dev origin and no origin", async () => {
    const a = stack({ count: 0 });
    for (const origin of ['http://localhost:3051', 'http://localhost:3050', undefined]) {
      const r = request(a).post('/api/local-network/pairing-token').set('Host', 'localhost:3051');
      const res = origin ? await r.set('Origin', origin) : await r;
      expect(res.status).toBe(200);
    }
  });

  it('still serves reads from any page (CORS decides who may read them)', async () => {
    const a = stack({ count: 0 });
    const res = await request(a)
      .get('/api/local-network')
      .set('Host', 'localhost:3051')
      .set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
  });
});
