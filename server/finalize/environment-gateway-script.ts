/**
 * The proxy that runs inside a dev-server environment, on the one port the
 * container publishes. Plain CommonJS kept as a string, because it is written
 * into the container and run there by the runner image's Node.
 *
 * Usage: `node gateway.cjs '<EnvironmentGatewayConfig as JSON>'`.
 *
 * It mirrors what the session preview proxy (server/preview/preview-proxy.ts)
 * does for the app: the app sees a loopback Host and, for same-origin requests,
 * a matching Origin, so a host allowlist that accepts local development accepts
 * QA too. It dials 127.0.0.1 and then ::1, so it reaches a process listening
 * only on loopback as well as a port published by a nested container.
 *
 * With one port the app is served at `/` and bodies are never touched. With
 * several, everything stays on one origin:
 *   - `/...` and `<mount>/...` go to the primary port;
 *   - `<mount>/p/<port>/...` goes to that port;
 *   - HTML documents get `<base href="<mount>/">`, which is how an app finds
 *     its other ports in a session preview.
 * Only ports in the config are reachable.
 */
export interface EnvironmentGatewayConfig {
  listen: number;
  /** Primary first. */
  ports: number[];
  /** Set when there is more than one port. */
  mount: string | null;
}

export const ENVIRONMENT_GATEWAY_SCRIPT = String.raw`'use strict';
const http = require('node:http');
const net = require('node:net');

const config = JSON.parse(process.argv[2]);
const primary = config.ports[0];
const mount = config.mount;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailers', 'transfer-encoding']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

const dial = {
  host: 'localhost',
  autoSelectFamily: true,
  lookup: (_host, opts, cb) =>
    opts && opts.all
      ? cb(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }])
      : cb(null, '127.0.0.1', 4),
};

/** Where a request goes: { port, path, base } or null for an unknown port. */
function route(url) {
  if (!mount || !(url === mount || url.startsWith(mount + '/') || url.startsWith(mount + '?'))) {
    return { port: primary, path: url, base: mount };
  }
  const rest = url.slice(mount.length);
  const sub = /^\/p\/(\d+)(?=[/?]|$)/.exec(rest);
  if (!sub) return { port: primary, path: rest.startsWith('/') ? rest : '/' + rest, base: mount };
  const port = Number(sub[1]);
  if (!config.ports.includes(port)) return null;
  const tail = rest.slice(sub[0].length);
  return { port, path: tail.startsWith('/') ? tail : '/' + tail, base: mount + '/p/' + port };
}

/** The app's own address, without the default port, as a browser writes it. */
function authority(port) {
  return port === 80 ? 'localhost' : 'localhost:' + port;
}

function appHeaders(req, port) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(key)) headers[key] = value;
  }
  const origin = req.headers.origin;
  if (origin && origin === 'http://' + req.headers.host) headers.origin = 'http://' + authority(port);
  headers.host = authority(port);
  return headers;
}

/** Keep redirects on this origin: the app only knows its own loopback address. */
function location(value, target) {
  let port = target.port;
  let path = value;
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return value;
    }
    // URL drops a scheme's default port, written out or not.
    port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    if (!LOOPBACK.has(url.hostname) || !config.ports.includes(port)) return value;
    path = url.pathname + url.search + url.hash;
  } else if (!value.startsWith('/') || value.startsWith('//')) {
    return value;
  }
  if (port === primary || (mount && path.startsWith(mount + '/'))) return path;
  return mount + '/p/' + port + path;
}

function injectBase(html, base) {
  const tag = '<base href="' + base + '/">';
  if (/<base\b[^>]*>/i.test(html)) return html.replace(/<base\b[^>]*>/i, tag);
  if (/<head[\s>]/i.test(html)) return html.replace(/<head([^>]*)>/i, '<head$1>' + tag);
  if (/<html[\s>]/i.test(html)) return html.replace(/<html([^>]*)>/i, '<html$1>' + tag);
  return html;
}

function plain(res, status, text) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text + '\n');
}

const server = http.createServer({ maxHeaderSize: 65536 }, (req, res) => {
  const target = route(req.url);
  if (!target) return plain(res, 404, 'This port is not in the dev-server port map.');
  const headers = appHeaders(req, target.port);
  // HTML can only be edited uncompressed.
  if (target.base) delete headers['accept-encoding'];
  const out = http.request(
    { ...dial, port: target.port, method: req.method, path: target.path, headers },
    (app) => {
      const reply = {};
      for (const [key, value] of Object.entries(app.headers)) {
        if (!HOP_BY_HOP.has(key)) reply[key] = value;
      }
      if (reply.location) reply.location = location(reply.location, target);
      app.on('error', () => res.destroy());
      const encoding = String(reply['content-encoding'] || 'identity').toLowerCase();
      const hasBody = req.method !== 'HEAD' && app.statusCode !== 204 && app.statusCode !== 304;
      const html = String(reply['content-type'] || '').includes('text/html');
      if (!target.base || !html || !hasBody || encoding !== 'identity') {
        res.writeHead(app.statusCode, app.statusMessage, reply);
        app.pipe(res);
        return;
      }
      const chunks = [];
      app.on('data', (chunk) => chunks.push(chunk));
      app.on('end', () => {
        const original = Buffer.concat(chunks);
        // latin1 keeps every byte, whatever the page's charset is.
        const text = original.toString('latin1');
        const body = Buffer.from(injectBase(text, target.base), 'latin1');
        reply['content-length'] = String(body.length);
        res.writeHead(app.statusCode, app.statusMessage, reply);
        res.end(body);
      });
    },
  );
  out.on('error', (err) =>
    plain(res, 502, 'The app is not answering on port ' + target.port + ': ' + (err.code || err.message)),
  );
  res.on('close', () => {
    if (!res.writableFinished) out.destroy();
  });
  req.pipe(out);
});

server.on('upgrade', (req, socket, head) => {
  const target = route(req.url);
  if (!target) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  const app = net.connect({ ...dial, port: target.port }, () => {
    const lines = [req.method + ' ' + target.path + ' HTTP/1.1'];
    for (const [key, value] of Object.entries(appHeaders(req, target.port))) {
      for (const v of Array.isArray(value) ? value : [value]) lines.push(key + ': ' + v);
    }
    lines.push('connection: Upgrade');
    app.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) app.write(head);
    socket.pipe(app);
    app.pipe(socket);
  });
  app.on('error', () => socket.destroy());
  app.on('close', () => socket.destroy());
  socket.on('error', () => app.destroy());
  socket.on('close', () => app.destroy());
});

server.requestTimeout = 0;
server.keepAliveTimeout = 75000;
server.on('error', (err) => {
  console.error('gateway: ' + err.message);
  process.exit(1);
});
server.listen(config.listen, '0.0.0.0');
`;
