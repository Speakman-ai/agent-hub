/**
 * A forward proxy in front of one browser that keeps its pages off the Hub.
 *
 * The browser of a Finalize QA run is on the Hub, but the app it shows runs
 * elsewhere. A page that calls `http://127.0.0.1:8000` means its own machine,
 * and would reach whatever listens there on the Hub instead. The browser's
 * document pin does not see fetches, workers or WebSockets; every connection
 * goes through a proxy, so the rule is applied here: no address of this
 * machine (loopback, unspecified, or one of its interfaces), except the one
 * origin under test. A name is resolved first and the checked address is the
 * one dialled, so DNS cannot point past the rule.
 *
 * This is not an egress policy: any other address is passed through, unless the caller
 * confines the browser ({@link BrowserConfinement}).
 */
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { isRestrictedAddress } from './browser-navigation-url.js';
import { isLoopbackHost } from './loopback-host.js';

/**
 * Keeps every request of a browser, whatever made it, to the addresses `allows` accepts:
 * pages, redirects, scripts, fetches, beacons, WebSockets, workers and other windows. Names
 * that lead to an address that is not public are refused as well.
 */
export interface BrowserConfinement {
  /** Asked with the origin, such as `https://example.com`. The path is not known for HTTPS. */
  allows: (origin: string) => boolean;
  onRefused?: (hostname: string) => void;
}

export interface BrowserEgressProxyDeps {
  resolve?: (hostname: string) => Promise<string[]>;
  /** Addresses of this machine's interfaces. */
  ownAddresses?: () => string[];
  confine?: BrowserConfinement | undefined;
}

export interface BrowserEgressProxy {
  /** For Chromium's proxy setting. */
  url: string;
  close: () => void;
}

const REFUSED =
  'Refused: this address is the Hub machine, not the environment under test. ' +
  "The app must reach its other ports on the page's own origin, under " +
  '/api/sessions/<id>/preview/proxy/p/<port>/ (take the prefix from document.baseURI).';

const OUTSIDE = 'Refused: this browser is kept on one site, and this address is not on it.';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
]);

function interfaceAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((list) =>
    (list ?? []).map((a) => a.address),
  );
}

const thisMachine = new net.BlockList();
thisMachine.addSubnet('0.0.0.0', 8, 'ipv4');
thisMachine.addAddress('::', 'ipv6');
thisMachine.addSubnet('127.0.0.0', 8, 'ipv4');
thisMachine.addAddress('::1', 'ipv6');

/** Is `address` this machine? IPv4-mapped IPv6 counts as its IPv4 address. */
export function isOwnAddress(address: string, own: readonly string[]): boolean {
  const family = net.isIP(address);
  if (family === 0) return true;
  const list = new net.BlockList();
  for (const a of own) {
    const bare = a.split('%')[0];
    const version = net.isIP(bare);
    if (version) list.addAddress(bare, version === 6 ? 'ipv6' : 'ipv4');
  }
  const type = family === 6 ? 'ipv6' : 'ipv4';
  return thisMachine.check(address, type) || list.check(address, type);
}

function bareHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function portOf(url: URL): number {
  return Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
}

export async function startBrowserEgressProxy(
  /** The origin under test, asked on every connection because it can change. */
  allowedOrigin: () => string,
  deps: BrowserEgressProxyDeps = {},
): Promise<BrowserEgressProxy> {
  const resolve =
    deps.resolve ??
    (async (host: string) => (await lookup(host, { all: true })).map((a) => a.address));
  const ownAddresses = deps.ownAddresses ?? interfaceAddresses;
  const { confine } = deps;

  /** The address to dial, or null when it is this machine. Throws when the name does not resolve. */
  async function target(hostname: string, port: number): Promise<string | null> {
    const host = bareHost(hostname);
    if (confine) {
      const scheme = port === 443 ? 'https' : 'http';
      const origin = new URL(`${scheme}://${hostname}:${port}`).origin;
      if (!confine.allows(origin)) {
        confine.onRefused?.(host);
        return null;
      }
    }
    try {
      const allowed = new URL(allowedOrigin());
      if (bareHost(allowed.hostname) === host && portOf(allowed) === port) return host;
    } catch {
      // No environment right now, so nothing is exempt.
    }
    if (isLoopbackHost(host) || host.endsWith('.localhost')) return null;
    const addresses = net.isIP(host) ? [host] : await resolve(host);
    if (addresses.length === 0) throw new Error(`${host} did not resolve`);
    if (confine && addresses.some(isRestrictedAddress)) return null;
    const own = ownAddresses();
    return addresses.some((a) => isOwnAddress(a, own)) ? null : addresses[0];
  }

  const sockets = new Set<Duplex>();
  const server = http.createServer((req, res) => {
    const fail = (status: number, text: string) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${text}\n`);
    };
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? '');
      } catch {
        return fail(400, 'Not a proxy request.');
      }
      if (url.protocol !== 'http:') return fail(400, 'Unsupported scheme.');
      const address = await target(url.hostname, portOf(url));
      if (!address) return fail(403, confine ? OUTSIDE : REFUSED);
      const headers: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP.has(key)) headers[key] = value;
      }
      const out = http.request(
        {
          host: address,
          port: portOf(url),
          method: req.method,
          path: url.pathname + url.search,
          headers,
        },
        (reply) => {
          const replyHeaders: http.OutgoingHttpHeaders = {};
          for (const [key, value] of Object.entries(reply.headers)) {
            if (!HOP_BY_HOP.has(key)) replyHeaders[key] = value;
          }
          reply.on('error', () => res.destroy());
          res.writeHead(reply.statusCode ?? 502, replyHeaders);
          reply.pipe(res);
        },
      );
      out.on('error', (err) => fail(502, err.message));
      res.on('close', () => {
        if (!res.writableFinished) out.destroy();
      });
      req.pipe(out);
    })().catch((err: unknown) => fail(502, err instanceof Error ? err.message : String(err)));
  });

  // HTTPS and every WebSocket.
  server.on('connect', (req, client: Duplex, head: Buffer) => {
    client.on('error', () => client.destroy());
    const refuse = (status: string) =>
      client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    void (async () => {
      let url: URL;
      try {
        url = new URL(`http://${req.url ?? ''}`);
      } catch {
        return refuse('400 Bad Request');
      }
      const port = portOf(url);
      const address = await target(url.hostname, port);
      if (!address) return refuse('403 Forbidden');
      if (client.destroyed) return;
      const upstream = net.connect({ host: address, port }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => {
        sockets.delete(upstream);
        client.destroy();
      });
      client.on('close', () => upstream.destroy());
    })().catch(() => refuse('502 Bad Gateway'));
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.requestTimeout = 0;
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  server.unref();
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
