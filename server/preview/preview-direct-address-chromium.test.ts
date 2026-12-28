/**
 * Login and form posts through the preview tool when the app is reached at a
 * bare `http://<ip>:<port>`, as a Finalize QA environment is. Real Chromium:
 * the point is which Origin, Host and cookies it sends while the origin pin
 * intercepts requests, which a fake cannot tell us.
 */
import '../test/setup.js';
import { existsSync, mkdtempSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { networkInterfaces, tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { closeBrowserSession } from '../browser.js';
import { previewBrowserSessionId, type PreviewRuntimeForReact } from './preview-react.js';
import { runEnvironmentPreviewStep, type SessionPreviewTarget } from '../qa-run-preview-target.js';

const chromiumPath = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return '';
  }
})();
const haveChromium = !!chromiumPath && existsSync(chromiumPath);

/** A non-loopback address when the host has one: loopback gets extra browser trust. */
const HOST =
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a && a.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1';
const SESSION = 'direct-address-login';
const CSRF = 'csrf-token-1';

interface Post {
  path: string;
  origin: string | undefined;
  host: string | undefined;
}

describe.skipIf(!haveChromium)('preview tool on a direct address (real Chromium)', () => {
  let server: http.Server;
  let elsewhere: http.Server;
  let elsewhereHits = 0;
  let target: Extract<SessionPreviewTarget, { kind: 'environment' }>;
  let origin = '';
  const posts: Post[] = [];

  beforeAll(async () => {
    process.env.AGENT_HUB_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'ah-direct-address-'));
    elsewhere = http.createServer((_req, res) => {
      elsewhereHits++;
      res.end('elsewhere');
    });
    await new Promise<void>((r) => elsewhere.listen(0, HOST, r));
    const elsewhereUrl = `http://${HOST}:${(elsewhere.address() as AddressInfo).port}/`;

    server = http.createServer((req, res) => {
      const html = (body: string, status = 200) => {
        res.writeHead(status, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>app</title>${body}`);
      };
      const signedIn = /\bsid=ok\b/.test(req.headers.cookie ?? '');
      if (req.method !== 'POST') {
        if (req.url === '/login') {
          res.setHeader('set-cookie', `csrf=${CSRF}; HttpOnly; SameSite=Strict; Path=/`);
          return html(
            `<form method="post" action="/login"><input type="hidden" name="csrf" value="${CSRF}"><input id="pw" name="pw" type="password"><button id="go">Sign in</button></form>`,
          );
        }
        if (!signedIn) return html('Please sign in', 401);
        return html(
          `<p>Signed in</p><button id="save" onclick="fetch('/api/save',{method:'POST',body:'{}'}).then(r=>r.text()).then(t=>{out.textContent=t})">Save</button><p id="out"></p><form method="post" action="${elsewhereUrl}"><button id="leave">Leave</button></form>`,
        );
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        posts.push({ path: req.url!, origin: req.headers.origin, host: req.headers.host });
        // The usual framework check: Origin must be the address the app was asked for.
        if (req.headers.origin !== `http://${req.headers.host}`) return html('Bad origin', 403);
        if (req.url === '/api/save') {
          return signedIn ? res.end('saved') : html('Please sign in', 401);
        }
        const form = new URLSearchParams(body);
        const cookieOk = (req.headers.cookie ?? '').includes(`csrf=${CSRF}`);
        if (!cookieOk || form.get('csrf') !== CSRF) return html('CSRF check failed', 403);
        if (form.get('pw') !== 'seed-pw') return html('Wrong password', 401);
        res.writeHead(303, {
          'set-cookie': 'sid=ok; HttpOnly; SameSite=Lax; Path=/',
          location: '/home',
        });
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, HOST, r));
    const port = (server.address() as AddressInfo).port;
    origin = `http://${HOST}:${port}`;
    const runtime: PreviewRuntimeForReact = {
      getActiveBySessionId: () => ({
        id: 'env',
        status: 'ready',
        url: origin,
        port,
        started_at: '',
        last_active_at: '',
      }),
      getLogTail: () => [],
      touchPreview: () => {},
      serverReachableUrlForPort: () => origin,
    };
    target = { kind: 'environment', runtime, ownerSessionId: 'env', goneReason: async () => null };
  });

  afterAll(async () => {
    await closeBrowserSession(previewBrowserSessionId(SESSION));
    for (const s of [server, elsewhere]) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  const step = (input: { op: string; route?: string; target?: string; text?: string }) =>
    runEnvironmentPreviewStep(SESSION, input, target, { typedLogins: [] });

  it('signs in and posts past same-origin and CSRF checks, and still cannot leave', async () => {
    expect((await step({ op: 'navigate', route: '/login' })).hostExit).toBe(0);
    await step({ op: 'type', target: '#pw', text: 'seed-pw' });
    await step({ op: 'click', target: '#go' });
    await step({ op: 'wait', target: '', ...{ condition: 'selector:#save' } });
    expect((await step({ op: 'read_page' })).markdown).toContain('Signed in');

    await step({ op: 'click', target: '#save' });
    await expect
      .poll(async () => (await step({ op: 'read_page' })).markdown, { timeout: 10_000 })
      .toContain('saved');

    const host = new URL(origin).host;
    expect(posts).toEqual([
      { path: '/login', origin, host },
      { path: '/api/save', origin, host },
    ]);

    await step({ op: 'click', target: '#leave' });
    const after = await step({ op: 'read_page' });
    expect(after.markdown).not.toContain('elsewhere');
    expect(elsewhereHits).toBe(0);
  }, 60_000);
});
