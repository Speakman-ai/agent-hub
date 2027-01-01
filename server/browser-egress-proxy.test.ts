import http from 'http';
import net, { type AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isOwnAddress,
  startBrowserEgressProxy,
  type BrowserEgressProxy,
} from './browser-egress-proxy.js';

let app: http.Server;
let hub: http.Server;
let proxy: BrowserEgressProxy;
let hubHits: number;

const listen = (s: http.Server) =>
  new Promise<number>((resolve) =>
    s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)),
  );
const portOf = (s: http.Server) => (s.address() as AddressInfo).port;

beforeEach(async () => {
  hubHits = 0;
  app = http.createServer((req, res) => res.end(`app ${req.url} ${req.headers.host}`));
  hub = http.createServer((_req, res) => {
    hubHits++;
    res.end('hub');
  });
  hub.on('connection', () => hubHits++);
  await listen(app);
  await listen(hub);
  proxy = await startBrowserEgressProxy(() => `http://127.0.0.1:${portOf(app)}`, {
    ownAddresses: () => ['10.9.8.7'],
    resolve: async (host) =>
      ({ 'lvh.me': ['127.0.0.1'], 'mixed.test': ['203.0.113.9', '::ffff:127.0.0.1'] })[host] ?? [],
  });
});
afterEach(() => {
  proxy.close();
  app.close();
  hub.close();
});

const viaProxy = (url: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const p = new URL(proxy.url);
    http
      .get(
        { host: p.hostname, port: p.port, path: url, headers: { host: new URL(url).host } },
        (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode!, body }));
        },
      )
      .on('error', reject);
  });

const connect = (target: string, send = '') =>
  new Promise<string>((resolve, reject) => {
    const s = net.connect(Number(new URL(proxy.url).port), '127.0.0.1', () =>
      s.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n${send}`),
    );
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('error', reject);
    s.on('close', () => resolve(out));
  });

describe('browser egress proxy', () => {
  it('passes the environment through, plain and tunnelled', async () => {
    const host = `127.0.0.1:${portOf(app)}`;
    expect(await viaProxy(`http://${host}/x?y=1`)).toEqual({
      status: 200,
      body: `app /x?y=1 ${host}`,
    });
    const out = await connect(host, 'GET /ws HTTP/1.1\r\nhost: h\r\nconnection: close\r\n\r\n');
    expect(out).toContain('200 Connection Established');
    expect(out).toContain('app /ws h');
  });

  it('refuses this machine under every name, without connecting', async () => {
    const port = portOf(hub);
    for (const host of [
      '127.0.0.1',
      '127.1.2.3',
      'localhost',
      'api.localhost',
      '0.0.0.0',
      '[::1]',
      '[::ffff:7f00:1]',
      '10.9.8.7',
      'lvh.me',
      'mixed.test',
    ]) {
      const res = await viaProxy(`http://${host}:${port}/`);
      expect(res.status, host).toBe(403);
      expect(res.body).toContain('/preview/proxy/p/<port>/');
      expect(await connect(`${host}:${port}`), host).toMatch(/^HTTP\/1.1 403/);
    }
    expect(hubHits).toBe(0);
  });

  it('answers 502 for a name that does not resolve', async () => {
    expect((await viaProxy('http://nowhere.test/')).status).toBe(502);
  });

  it('exempts nothing once the environment is gone', async () => {
    const closed = await startBrowserEgressProxy(() => '');
    const old = proxy;
    proxy = closed;
    expect((await viaProxy(`http://127.0.0.1:${portOf(app)}/`)).status).toBe(403);
    old.close();
  });
});

it('isOwnAddress leaves other private addresses alone', () => {
  expect(isOwnAddress('10.0.3.4', ['10.0.3.5', 'fe80::1%eth0'])).toBe(false);
  expect(isOwnAddress('10.0.3.5', ['10.0.3.5'])).toBe(true);
  expect(isOwnAddress('fe80::1', ['fe80::1%eth0'])).toBe(true);
});

describe('a confined browser', () => {
  it('reaches only what is allowed, over HTTP and through a tunnel', async () => {
    const refused: string[] = [];
    const site = `http://127.0.0.1:${portOf(app)}`;
    proxy.close();
    proxy = await startBrowserEgressProxy(() => site, {
      resolve: async () => ['10.0.0.5'],
      confine: {
        allows: (origin) => origin === site || origin === 'https://inside.test',
        onRefused: (host) => void refused.push(host),
      },
    });
    expect(await viaProxy(`${site}/a`)).toMatchObject({ status: 200 });
    expect(await viaProxy(`http://localhost:${portOf(hub)}/`)).toMatchObject({ status: 403 });
    expect(await viaProxy('http://other.test/')).toMatchObject({ status: 403 });
    expect(await connect('other.test:443')).toContain('403 Forbidden');
    expect(refused).toEqual(['localhost', 'other.test', 'other.test']);
    // An allowed name that leads into a private network.
    expect(await connect('inside.test:443')).toContain('403 Forbidden');
    expect(hubHits).toBe(0);
  });
});
