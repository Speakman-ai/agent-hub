/**
 * The generated configuration in a real Caddy, with certificates of its own local
 * authority. Run by hand after a change to the configuration or to the versions in
 * `ops/edge/Dockerfile`, with a Caddy built from it:
 *
 *   EDGE_CADDY_BIN=/path/to/caddy npx vitest run preview/production-edge-config.caddy.test.ts
 *
 * Everything stays on this machine. Skipped without that variable.
 */
import { spawn, type ChildProcess } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import http from 'http';
import https from 'https';
import net, { type AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signAgentToken } from '../finalize/runner-auth.js';
import { hubSecretFingerprints } from '../hub-credentials.js';
import { signJwt } from '../jwt.js';
import { createVisitCounter } from '../visit-counter/visit-counter.js';
import { buildEdgeConfig, edgeConfigText, type EdgeApp } from './production-edge-config.js';

const CADDY = process.env.EDGE_CADDY_BIN;
const HTTPS_PORT = 18443;
const HTTP_PORT = 18080;
/** The operator can choose any text. */
const OPERATOR_KEY = 'open sesame, please';
const BODY = 'A0-_'.repeat(11);

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function ask(
  host: string,
  opts: { path?: string; headers?: Record<string, string>; body?: Buffer; plain?: boolean } = {},
): Promise<Reply> {
  const { plain } = opts;
  return new Promise((resolve, reject) => {
    const req = (plain ? http : https).request(
      {
        host: '127.0.0.1',
        port: plain ? HTTP_PORT : HTTPS_PORT,
        path: opts.path ?? '/',
        method: opts.body ? 'POST' : 'GET',
        servername: host,
        rejectUnauthorized: false,
        agent: false,
        headers: { Host: host, ...opts.headers },
      } as https.RequestOptions,
      (res) => {
        let body = '';
        res.on('data', (d: Buffer) => (body += d.toString()));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

describe.skipIf(!CADDY)('the edge configuration in a real Caddy', () => {
  let dir: string;
  let caddy: ChildProcess;
  let out = '';
  let err = '';
  const upstreams: http.Server[] = [];
  const ports: number[] = [];

  const app = (label: string, over: Partial<EdgeApp> = {}): EdgeApp => ({
    ...{ orgId: 'org', projectId: label, label, upstream: null, domains: [], primary: null },
    ...over,
  });
  const config = (apps: EdgeApp[]) => {
    const text = JSON.stringify(
      buildEdgeConfig({
        appsBase: 'apps.test',
        acme: { email: 'ops@example.com', directory: 'https://ca.invalid/dir' },
        route53: { zoneId: 'Z1', region: 'us-east-2' },
        limits: { appPerSecond: 50, visitorPerSecond: 3, maxBodyMb: 1 },
        hubSecrets: { salt: 'salt', fingerprints: hubSecretFingerprints('salt', [OPERATOR_KEY]) },
        apps,
        unsubscribe: at(1),
        countVisits: true,
      }),
    );
    const c = JSON.parse(text);
    c.admin.listen = `unix/${dir}/admin.sock`;
    c.logging.logs.visits.writer.socket = `${dir}/visits.sock`;
    c.storage.root = `${dir}/storage`;
    c.apps.http.servers.edge.listen = [`127.0.0.1:${HTTPS_PORT}`];
    c.apps.http.servers.plain.listen = [`127.0.0.1:${HTTP_PORT}`];
    c.apps.tls.automation.policies = [{ issuers: [{ module: 'internal' }] }];
    c.apps.pki = { certificate_authorities: { local: { install_trust: false } } };
    return JSON.stringify(c);
  };
  const load = (body: string) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: `${dir}/admin.sock`,
          path: '/load',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Host: 'localhost' },
        },
        (res) => res.resume().on('end', () => resolve(res.statusCode!)),
      );
      req.on('error', reject);
      req.end(body);
    });
  const at = (n: number) => ({ host: '127.0.0.1', port: ports[n]! });
  const everything = () => [
    app('shop', { upstream: at(0) }),
    app('busy', { upstream: at(0) }),
    app('down'),
    app('gone', { upstream: { host: '127.0.0.1', port: 1 } }),
    app('named', {
      signUpPath: '/join',
      upstream: at(0),
      primary: 'example.test',
      domains: [
        { hostname: 'example.test', redirectTo: null },
        { hostname: 'www.example.test', redirectTo: 'example.test' },
      ],
    }),
  ];

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'edge-'));
    for (const name of ['one', 'two']) {
      const server = http.createServer((req, res) => {
        const answer = () => {
          res.setHeader('X-App', name);
          res.end(JSON.stringify({ name, url: req.url, headers: req.headers }));
        };
        req.resume().on('end', () => (req.url === '/slow' ? setTimeout(answer, 1500) : answer()));
      });
      server.on('upgrade', (_req, socket) => {
        socket.write('HTTP/1.1 101 Switching\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        socket.on('data', (d) => socket.write(`${name}:${d}`)).on('error', () => {});
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      upstreams.push(server);
      ports.push((server.address() as AddressInfo).port);
    }
    writeFileSync(path.join(dir, 'config.json'), config(everything()));
    caddy = spawn(CADDY!, ['run', '--config', path.join(dir, 'config.json')], {
      env: { HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir },
    });
    caddy.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    caddy.stderr!.on('data', (d: Buffer) => (err += d.toString()));
    for (let i = 0; ; i++) {
      const up = await ask('shop.apps.test').catch(() => null);
      if (up && (await ask('www.example.test').catch(() => null))) break;
      if (i > 100) throw new Error(`Caddy did not come up:\n${err}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 10_500));
  }, 40_000);
  afterAll(() => {
    caddy?.kill();
    for (const s of upstreams) s.close().closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  it('passes a request on without what is the Hub’s, and says itself who asked', async () => {
    const res = await ask('shop.apps.test', {
      path: '/a?b=c',
      headers: {
        Cookie: 'ah_pr_env=1; theme=dark; ah_preview_abc=2; ahub_pairing=3; cart=9',
        Authorization: `Bearer ahub_${BODY}`,
        'X-Api-Key': `ahub_${BODY}`,
        'X-Agent-Hub-Session-Id': 's',
        'X-Agent-Hub-Pairing': 'p',
        'X-Forwarded-For': '6.6.6.6',
        'X-Forwarded-Host': 'evil.test',
        'X-Real-IP': '6.6.6.6',
        X_Forwarded_For: '6.6.6.6',
        True_Client_IP: '6.6.6.6',
        Forwarded: 'for=6.6.6.6',
      },
    });
    expect(res.status).toBe(200);
    const { url, headers } = JSON.parse(res.body);
    expect(url).toBe('/a?b=c');
    expect(headers.cookie).toBe('theme=dark; cart=9');
    expect(headers).toMatchObject({
      host: 'shop.apps.test',
      'x-forwarded-for': '127.0.0.1',
      'x-forwarded-host': 'shop.apps.test',
      'x-forwarded-proto': 'https',
      'x-real-ip': '127.0.0.1',
    });
    expect(JSON.stringify(headers)).not.toMatch(/ahub_|6\.6\.6\.6|evil|agent-hub/);
    expect(res.headers).not.toHaveProperty('server');
    expect(res.headers).not.toHaveProperty('via');
  });

  it("leaves an app's own credentials alone, and drops a cookie header left empty", async () => {
    const own = { Authorization: 'Bearer mine', 'X-Api-Key': 'mine', Cookie: 'ah_pr_env=1' };
    const { headers } = JSON.parse((await ask('shop.apps.test', { headers: own })).body);
    expect(headers).toMatchObject({ authorization: 'Bearer mine', 'x-api-key': 'mine' });
    expect(headers).not.toHaveProperty('cookie');
  });

  it('drops every credential of the Hub wherever it stands, and none of an app', async () => {
    const seen = async (headers: Record<string, string>, path = '/') => {
      // The visitor limit is three a second here.
      await new Promise((r) => setTimeout(r, 340));
      return JSON.parse((await ask('shop.apps.test', { headers, path })).body);
    };
    const basic = (pair: string) => `Basic ${Buffer.from(pair).toString('base64')}`;
    const claims = { role: 'Owner', uid: 'u1', credentialVersion: 0 };
    process.env.FINALIZE_RUNNER_TOKEN_SECRET = 'secret';
    const tokens = [
      ...['ahub_', 'ahlog_', 'ahhealth_', 'ahpair_', 'ahpt_', 'ahpc_', 'ahs_', 'aht_', 'rum_'].map(
        (prefix) => prefix + BODY,
      ),
      signJwt('admin', 'secret', { claims }),
      signAgentToken({ agentId: 'a', orgScope: 'shared' }),
      OPERATOR_KEY,
    ];
    delete process.env.FINALIZE_RUNNER_TOKEN_SECRET;
    for (const token of tokens) {
      const query = `/x?a=1&token=${encodeURIComponent(token)}&b=2`;
      const { url, headers } = await seen(
        {
          Authorization: `Bearer ${token}`,
          'X-Api-Key': token,
          'X-Log-Token': token,
          'X-Rum-Token': token,
          'X-AgentHub-Log-Token': token,
          'X-AgentHub-Health-Token': token,
          'X-AgentHub-Secret': 'anything',
          'X-Any-Name': `proto, ${token}`,
          'X-Basic': basic(`user:${token}`),
          Cookie: `a=1; s=${encodeURIComponent(token)}; b=2`,
          Referer: `https://hub.test/?apiKey=${encodeURIComponent(token)}`,
        },
        query,
      );
      expect(url, token).toBe('/x?a=1&b=2');
      expect(headers.cookie, token).toBe('a=1; b=2');
      const left = Object.keys(headers).filter((h) =>
        /^(authorization|referer|x-(?!forw|real))/.test(h),
      );
      expect(left, token).toEqual([]);
    }
    const { createHmac } = await import('crypto');
    const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ ...claims, sub: 'me' })}`;
    const appJwt = `${unsigned}.${createHmac('sha256', 'app').update(unsigned).digest('base64url')}`;
    for (const own of [`Bearer ${appJwt}`, basic('me:my-password')]) {
      const mine = { Authorization: own, 'X-Api-Key': 'open sesame' };
      const { url, headers } = await seen(mine, `/x?token=${appJwt}`);
      expect(url).toBe(`/x?token=${appJwt}`);
      expect(headers).toMatchObject({ authorization: own, 'x-api-key': 'open sesame' });
    }
  }, 30_000);

  it('redirects the built-in address and www to the custom domain', async () => {
    expect((await ask('example.test')).status).toBe(200);
    const builtIn = await ask('named.apps.test', { path: '/x?y=1' });
    expect([builtIn.status, builtIn.headers.location]).toEqual([307, 'https://example.test/x?y=1']);
    const www = await ask('www.example.test', { path: '/x' });
    expect([www.status, www.headers.location]).toEqual([307, 'https://example.test/x']);
    const plain = await ask('shop.apps.test', { path: '/x', plain: true });
    expect([plain.status, plain.headers.location]).toEqual([307, 'https://shop.apps.test/x']);
    await expect(ask('unknown.test', { plain: true })).rejects.toThrow();
  });

  it('passes unsubscribe links to the relay on every address, without a redirect or a log line', async () => {
    out = '';
    const link = '/_mail/unsubscribe/abcdefghijklmnopqrstuvwxyz';
    const body = Buffer.from('List-Unsubscribe=One-Click');
    for (const host of ['named.apps.test', 'example.test', 'www.example.test', 'down.apps.test']) {
      const res = await ask(host, { path: link, body, headers: { Cookie: 'a=1' } });
      expect(res.status, host).toBe(200);
      const got = JSON.parse(res.body);
      expect(got).toMatchObject({ name: 'two', url: link });
      expect(got.headers).toMatchObject({ 'content-length': String(body.length) });
      expect(got.headers).not.toHaveProperty('cookie');
    }
    // Everything else of the app stays with the app.
    expect((await ask('named.apps.test', { path: '/_mail/other' })).status).toBe(307);
    await expect.poll(() => out).toContain('/_mail/other');
    expect(out).not.toContain('unsubscribe');
  });

  it('answers for an app that is down, and for one that does not exist', async () => {
    for (const host of ['down.apps.test', 'gone.apps.test']) {
      const res = await ask(host);
      expect(res.status).toBe(503);
      expect(res.body).toContain('Not available right now');
      expect(res.body).not.toMatch(/hub|caddy|127\.0/i);
    }
    expect((await ask('nobody.apps.test')).status).toBe(404);
    await expect(ask('unknown.test')).rejects.toThrow();
  });

  it('refuses a request that is too large', async () => {
    const res = await ask('gone.apps.test', { body: Buffer.alloc(10) });
    expect(res.status).toBe(503);
    expect((await ask('shop.apps.test', { body: Buffer.alloc(2 << 20) })).status).toBe(413);
  });

  it('logs no credential of the Hub, however a request ends', async () => {
    out = '';
    const token = `ahub_${BODY}`;
    const headers = { Referer: `https://hub.test/${token}`, 'X-Api-Key': token };
    const path = (end: string) =>
      `/${end}/${token}?x=${token}&y=${encodeURIComponent(OPERATOR_KEY)}&a=1`;
    const statusOf = async (host: string, end: string, body?: Buffer) =>
      (await ask(host, { path: path(end), headers, ...(body ? { body } : {}) })).status;
    expect(await statusOf('shop.apps.test', 'large', Buffer.alloc(2 << 20))).toBe(413);
    expect(await statusOf('shop.apps.test', 'served')).toBe(200);
    expect(await statusOf('down.apps.test', 'down')).toBe(503);
    expect(await statusOf('gone.apps.test', 'gone')).toBe(503);
    expect(await statusOf('named.apps.test', 'redirected')).toBe(307);
    const uris = () =>
      out
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        // A request of the test before can be logged this late.
        .filter((entry) => entry.uri !== '/')
        .map((entry) => [entry.status, entry.uri]);
    await expect.poll(() => uris().length).toBe(5);
    expect(uris()).toEqual([
      [413, '/large/-?a=1'],
      [200, '/served/-?a=1'],
      [503, '/down/-?a=1'],
      [503, '/gone/-?a=1'],
      [307, '/redirected/-?a=1'],
    ]);
    expect(out).not.toMatch(/ahub_|sesame/);
  });

  it('answers 429 to a burst, while another app answers', async () => {
    const burst = await Promise.all(Array.from({ length: 60 }, () => ask('busy.apps.test')));
    const statuses = burst.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.filter((s) => s === 429)).toHaveLength(30);
    const refused = burst.find((r) => r.status === 429)!;
    expect(refused.body).toContain('Too many requests');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect((await ask('shop.apps.test')).status).toBe(200);
  });

  it('writes nothing about a refused or failed request beside the request log', async () => {
    err = '';
    out = '';
    const burst = await Promise.all(Array.from({ length: 60 }, () => ask('gone.apps.test')));
    expect(burst.some((r) => r.status === 429)).toBe(true);
    expect(burst.some((r) => r.status === 503)).toBe(true);
    await expect.poll(() => out).toContain('"status":503');
    expect(out).not.toContain('"status":429');
    expect(err).toBe('');
    expect(out).not.toMatch(/127\.0\.0\.1|remote_ip/);
  });

  it('moves traffic without cutting a request or a WebSocket', async () => {
    const socket = net.connect(HTTP_PORT, '127.0.0.1');
    socket.destroy();
    const tls = await import('tls');
    const ws = tls.connect({
      host: '127.0.0.1',
      port: HTTPS_PORT,
      servername: 'shop.apps.test',
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    });
    let got = '';
    ws.on('data', (d) => (got += d.toString()));
    ws.write(
      'GET /ws HTTP/1.1\r\nHost: shop.apps.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    await expect.poll(() => got).toContain('101');
    const slow = ask('shop.apps.test', { path: '/slow' });
    await new Promise((r) => setTimeout(r, 200));
    const apps = everything();
    apps[0]!.upstream = at(1);
    expect(await load(config(apps))).toBe(200);
    expect((await ask('shop.apps.test')).headers['x-app']).toBe('two');
    expect((await slow).headers['x-app']).toBe('one');
    ws.write('hello');
    await expect.poll(() => got).toContain('one:hello');
    ws.destroy();
    // Caddy moves its socket before it finds a configuration wrong, so this one names it.
    const { admin } = JSON.parse(config(apps));
    expect(await load(JSON.stringify({ admin, apps: { nope: {} } }))).toBe(400);
    expect((await ask('shop.apps.test')).headers['x-app']).toBe('two');
  });

  it('says which configuration it runs, and keeps that on disk', async () => {
    const runs = () =>
      new Promise<string>((resolve, reject) => {
        http
          .get(
            { socketPath: `${dir}/admin.sock`, path: '/config/', headers: { Host: 'localhost' } },
            (res) => {
              let body = '';
              res.on('data', (d: Buffer) => (body += d.toString()));
              res.on('end', () => resolve(JSON.parse(body)['@id']));
            },
          )
          .on('error', reject);
      });
    const { version, body } = edgeConfigText(JSON.parse(config(everything())));
    expect(await load(body)).toBe(200);
    expect(await runs()).toBe(version);
    const { admin } = JSON.parse(body);
    expect(await load(JSON.stringify({ '@id': 'bad', admin, apps: { nope: {} } }))).toBe(400);
    expect(await runs()).toBe(version);
    const stored = readFileSync(path.join(dir, 'caddy/autosave.json'), 'utf8');
    expect(JSON.parse(stored)['@id']).toBe(version);
  });

  it('logs what counting visitors needs, and nothing that says who they are', async () => {
    out = '';
    await ask('named.apps.test', {
      path: `/land?utm_source=news&token=hush&x=ahub_${BODY}`,
      headers: { Referer: 'https://news.test/post?user=bob', Cookie: 'a=b' },
    });
    await ask('nobody.apps.test');
    await expect.poll(() => out).toContain('/land');
    const lines = out.trim().split('\n');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!);
    expect(entry).toMatchObject({
      org: 'org',
      project: 'named',
      referrer: 'https://news.test/post',
      status: 307,
      uri: '/land?utm_source=news',
      request: { host: 'named.apps.test', method: 'GET' },
    });
    expect(lines[0]).not.toMatch(/127\.0\.0\.1|hush|bob|ahub_/);
  });

  it('hands visits to the counter, and writes nothing about them while it is away', async () => {
    const page = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    const browser = {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0',
      Cookie: 'session=mine',
    };
    const open = (host: string, path: string, headers: Record<string, string> = {}) =>
      ask(host, { path, headers: { ...browser, ...page, ...headers } });
    // Requests of the tests before count against the limit.
    await new Promise((r) => setTimeout(r, 10_500));
    [out, err] = ['', ''];
    await open('example.test', '/before');
    await expect.poll(() => out).toContain('/before');
    await new Promise((r) => setTimeout(r, 1_500));
    expect(err).toBe('');

    const counter = createVisitCounter();
    let stream = '';
    const listening = net.createServer((c) => c.on('data', (d) => (stream += d.toString())));
    await new Promise<void>((r) => listening.listen(`${dir}/visits.sock`, () => r()));
    await open('named.apps.test', '/?utm_campaign=spring&token=hush', {
      Referer: 'https://news.test/post?user=bob',
    });
    await open('example.test', '/?utm_campaign=spring&token=hush', {
      Referer: 'https://news.test/post?user=bob',
    });
    await open('example.test', '/join', { Referer: 'https://example.test/' });
    await expect.poll(() => stream).toContain('"uri":"/join"');
    listening.close();

    const lines = stream.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(stream).not.toMatch(/hush|bob|mine|before/);
    expect(out + err).not.toMatch(/Firefox|127\.0\.0\.1|navigate|sign_up|hosts|next_prefetch/);
    lines.forEach(counter.line);
    expect(counter.waiting().sources).toMatchObject([
      { org: 'org', project: 'named', kind: 'campaign', name: 'spring', visits: 1, signUps: 1 },
    ]);
  }, 40_000);
});
