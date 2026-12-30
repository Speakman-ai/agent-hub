/**
 * The two doors of the mail relay, on two ports so that the network can tell them
 * apart. Apps reach the first one, with a token of their own. Only the edge reaches
 * the second one, which answers the unsubscribe links of announcements.
 */
import http, { type IncomingMessage, type RequestListener, type ServerResponse } from 'http';
import { UNSUBSCRIBE_PATH, refusal, type MailAnswer } from './mail-rules.js';
import type { RelayApp } from './mail-wire.js';
import type { MailRelay } from './relay.js';

const MAX_BODY = 512 * 1024;
const MAX_FORM = 16 * 1024;
/** Requests of one app in a second. The relay is shared. */
export const REQUESTS_PER_SECOND = 20;

class TooLargeError extends Error {}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += (part as Buffer).length;
    if (size > max) throw new TooLargeError();
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

function sendJson(res: ServerResponse, { status, body }: MailAnswer): void {
  if (body === null) return void res.writeHead(status).end();
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

const bearer = (req: IncomingMessage): string =>
  /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';

const NOT_FOUND = refusal(404, 'not_found', 'There is nothing at this address.');

/** What apps use. A token opens the mail of its own app and nothing else. */
export function appDoor(relay: MailRelay, now: () => number = Date.now): RequestListener {
  let second = 0;
  const seen = new Map<string, number>();
  const tooMany = (key: string): boolean => {
    const at = Math.floor(now() / 1000);
    if (at !== second) seen.clear();
    second = at;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    return seen.get(key)! > REQUESTS_PER_SECOND;
  };

  async function answer(req: IncomingMessage, app: RelayApp): Promise<MailAnswer> {
    const path = (req.url ?? '').split('?')[0]!;
    const [, version, what, id, ...more] = path.split('/');
    if (version !== 'v1' || more.length) return NOT_FOUND;
    const route = `${req.method} ${what}${id ? '/:id' : ''}`;
    const json = async (use: (app: RelayApp, body: unknown) => MailAnswer) => {
      const raw = await readBody(req, MAX_BODY);
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return refusal(400, 'invalid_request', 'The body must be JSON.');
      }
      return use(app, body);
    };
    switch (route) {
      case 'POST messages':
        return json(relay.submitMessage);
      case 'GET messages/:id':
        return relay.messageStatus(app, id!);
      case 'POST subscribers':
        return json(relay.subscribe);
      case 'DELETE subscribers/:id':
        return relay.removeSubscriber(app, decodeURIComponent(id!));
      case 'POST announcements':
        return json(relay.submitAnnouncement);
      case 'GET announcements/:id':
        return relay.announcementStatus(app, id!);
      default:
        return NOT_FOUND;
    }
  }

  return (req, res) => {
    void (async () => {
      // Before the body is read, which costs memory.
      const app = relay.appOf(bearer(req));
      if (!app) return sendJson(res, refusal(401, 'unauthorized', 'Not the token of an app.'));
      if (tooMany(app.key)) {
        return sendJson(res, refusal(429, 'too_many_requests', 'Too many requests. Try again.'));
      }
      sendJson(res, await answer(req, app));
    })().catch((err: unknown) => fail(res, err));
  };
}

function fail(res: ServerResponse, err: unknown): void {
  if (res.headersSent) return void res.destroy();
  if (err instanceof TooLargeError) {
    res.setHeader('Connection', 'close');
    return sendJson(res, refusal(413, 'too_large', 'The request is too large.'));
  }
  if (err instanceof URIError) return sendJson(res, NOT_FOUND);
  // Never the request: it can hold an address.
  console.error(`[mail-relay] a request failed: ${err instanceof Error ? err.name : 'unknown'}`);
  sendJson(res, refusal(500, 'internal', 'The mail relay had a problem. Try again.'));
}

const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(res: ServerResponse, status: number, title: string, text: string, form = ''): void {
  res
    .writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    })
    .end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;color:#222;background:#fafafa}main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.4rem}button{font:inherit;padding:.5rem 1rem;cursor:pointer}</style></head><body><main><h1>${title}</h1><p>${text}</p>${form}</main></body></html>`,
    );
}

const button = (label: string, again = false): string =>
  `<form method="post">${again ? '<input type="hidden" name="action" value="subscribe">' : ''}<button>${label}</button></form>`;

/**
 * One POST unsubscribes, with no sign-in and no further question, which is what mail
 * programs send (RFC 8058). A GET only shows the button, because spam filters open
 * every link in a mail.
 */
export function unsubscribeDoor(relay: MailRelay): RequestListener {
  return (req, res) => {
    void (async () => {
      const path = (req.url ?? '').split('?')[0]!;
      const token = path.startsWith(UNSUBSCRIBE_PATH) ? path.slice(UNSUBSCRIBE_PATH.length) : '';
      const found = /^[\w-]{20,64}$/.test(token) ? relay.subscription(token) : null;
      if (!found) return page(res, 404, 'Nothing here', 'This link is not complete.');
      const name = escape(found.appName);
      if (req.method === 'POST') {
        const again = /(^|&)action=subscribe(&|$)/.test(await readBody(req, MAX_FORM));
        relay.setUnsubscribed(token, !again);
        return again
          ? page(
              res,
              200,
              'Subscribed again',
              `You get news from ${name} again.`,
              button('Unsubscribe'),
            )
          : page(
              res,
              200,
              'Unsubscribed',
              `You get no more news from ${name}.`,
              button('That was a mistake, subscribe again', true),
            );
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD, POST');
        return page(res, 405, 'Not possible', 'Open the link in a browser.');
      }
      return found.unsubscribed
        ? page(
            res,
            200,
            'Unsubscribed',
            `You get no news from ${name}.`,
            button('Subscribe again', true),
          )
        : page(res, 200, 'Unsubscribe', `Stop getting news from ${name}?`, button('Unsubscribe'));
    })().catch((err: unknown) => fail(res, err));
  };
}

export function listen(
  door: RequestListener,
  { host, port }: { host: string; port: number },
): Promise<http.Server> {
  const server = http.createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, door);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
