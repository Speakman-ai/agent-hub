import { createServer, type Server } from 'http';
import { existsSync } from 'fs';
import type { AddressInfo } from 'net';
import { networkInterfaces } from 'os';
import { afterEach, describe, expect, it } from 'vitest';
import type { NetworkRecord } from '../shared/utils/devtoolsCapture.js';
import {
  __registerBrowserSessionForTests,
  __unregisterBrowserSessionForTests,
  resolveDefaultChromiumPath,
  type BrowserSession,
} from './browser.js';
import { __resetCloudCaptureForTests, startCloudCapture } from './browser-devtools.js';
import {
  collectSignInEvidence,
  diagnoseSignIn,
  newestSignIn,
  readSignInTraffic,
  signInAnswer,
  type SignInEvidence,
} from './qa-sign-in-diagnosis.js';

const ORIGIN = 'http://10.0.0.4:32111';
const request = (over: Partial<NetworkRecord> & { url: string }): NetworkRecord =>
  ({
    id: 1,
    kind: 'network',
    method: 'GET',
    status: 200,
    requestHeaders: {},
    responseHeaders: {},
    redirects: [],
    failure: null,
    ...over,
  }) as NetworkRecord;
const evidence = (over: Partial<SignInEvidence> = {}): SignInEvidence => ({
  droppedCookies: [],
  refused: [],
  redirectedTo: [],
  signIn: null,
  consoleErrors: [],
  ...over,
});
const refusal = (body: string, over = {}) => ({
  id: 1,
  method: 'POST',
  path: '/login',
  status: 403,
  corsError: null,
  body,
  ...over,
});

describe('readSignInTraffic', () => {
  const login = (setCookie: string, origin = ORIGIN) =>
    request({
      url: `${origin}/login`,
      method: 'POST',
      responseHeaders: { 'Set-Cookie': setCookie },
    });

  it('names Secure cookies the browser dropped, over several Set-Cookie lines', () => {
    const read = readSignInTraffic(
      [
        login('theme=[masked]; Path=/\nsid=[masked]; Path=/; HttpOnly; Secure'),
        request({ url: `${ORIGIN}/` }),
      ],
      ORIGIN,
    );
    expect(read.droppedCookies).toEqual(['sid']);
  });

  it('finds one set on a redirect', () => {
    const hop = {
      url: `${ORIGIN}/login`,
      status: 302,
      responseHeaders: { 'set-cookie': 'sid=x; Secure' },
    };
    expect(
      readSignInTraffic([request({ url: `${ORIGIN}/`, redirects: [hop] })], ORIGIN).droppedCookies,
    ).toEqual(['sid']);
  });

  it('does not count a cookie that came back, another site, https, or a loopback address', () => {
    const back = request({
      url: `${ORIGIN}/`,
      requestHeaders: { Cookie: 'a=[masked]; sid=[masked]' },
    });
    expect(readSignInTraffic([login('sid=x; Secure'), back], ORIGIN).droppedCookies).toEqual([]);
    expect(
      readSignInTraffic([login('sid=x; Secure', 'http://cdn.example')], ORIGIN).droppedCookies,
    ).toEqual([]);
    for (const origin of ['https://app.example', 'http://127.0.0.1:4000']) {
      expect(readSignInTraffic([login('sid=x; Secure', origin)], origin).droppedCookies).toEqual(
        [],
      );
    }
  });
});

describe('diagnoseSignIn', () => {
  it('names the cookie and the setting that relaxes it', () => {
    const d = diagnoseSignIn(evidence({ droppedCookies: ['sessionid'] }), 'Back at the login page');
    expect(d.blocker).toBe('secure_cookie');
    expect(d.detail).toContain('`sessionid`');
    expect(d.nextStep).toContain('SESSION_COOKIE_SECURE');
    expect(diagnoseSignIn(evidence({ droppedCookies: ['foo'] }), null).nextStep).toMatch(
      /Turn off the `Secure` flag/,
    );
  });

  it.each([
    ['Invalid Host header', 'devServer.allowedHosts'],
    ["DisallowedHost at / Invalid HTTP_HOST header: '10.0.0.4'", 'ALLOWED_HOSTS'],
    [
      'Origin checking failed - http://10.0.0.4 does not match any trusted origins.',
      'CSRF_TRUSTED_ORIGINS',
    ],
    [
      'Blocked request. This host ("app") is not allowed. To allow this host, add "app" to `server.allowedHosts` in vite.config.js.',
      'server.allowedHosts',
    ],
    ['{"message":"Invalid origin"}', 'trusted origins'],
  ])('recognizes the host or origin list in: %s', (body, setting) => {
    const d = diagnoseSignIn(evidence({ refused: [refusal(body)], droppedCookies: ['sid'] }), null);
    expect(d.blocker).toBe('allow_list');
    expect(d.nextStep).toContain(setting);
  });

  it('recognizes it from the page text alone, a CORS block, and a fixed address', () => {
    expect(diagnoseSignIn(null, 'Invalid Host header').blocker).toBe('allow_list');
    const cors = refusal('', { status: null, corsError: 'DisallowedByMode' });
    expect(diagnoseSignIn(evidence({ refused: [cors] }), null).blocker).toBe('allow_list');
    const fixed = diagnoseSignIn(evidence({ redirectedTo: ['http://localhost:3000'] }), null);
    expect(fixed).toMatchObject({ blocker: 'allow_list' });
    expect(fixed.detail).toContain('http://localhost:3000');
    // An identity provider is not the app's own address.
    expect(
      diagnoseSignIn(evidence({ redirectedTo: ['https://idp.example'] }), null).blocker,
    ).toBeNull();
  });

  it('tells a wrong password from a dropped cookie', () => {
    const wrong = refusal('{"error":"Invalid credentials"}', { status: 401 });
    expect(
      diagnoseSignIn(evidence({ refused: [wrong], droppedCookies: ['tracking'] }), null).blocker,
    ).toBe('wrong_password');
    const later = refusal('{"error":"unauthenticated"}', { status: 401, path: '/api/graphql' });
    expect(
      diagnoseSignIn(evidence({ refused: [later], droppedCookies: ['sid'] }), null).blocker,
    ).toBe('secure_cookie');
    expect(diagnoseSignIn(evidence({ refused: [later] }), null).blocker).toBe('wrong_password');
  });

  it('claims nothing it cannot show', () => {
    const d = diagnoseSignIn(evidence({ refused: [refusal('', { status: 500 })] }), 'Oops');
    expect(d.blocker).toBeNull();
    expect(d.detail).toContain('"Oops"');
    expect(d.detail).toContain('POST /login answered 500');
  });
});

describe('signInAnswer', () => {
  const answer = (refused: ReturnType<typeof refusal>[], message: string | null = null) =>
    signInAnswer(evidence({ refused, signIn: newestSignIn(refused) }), message);

  it.each([
    [401, '', 'refused'],
    [404, '{"error":"user not found"}', 'refused'],
    [400, 'Incorrect password', 'refused'],
    [500, 'TypeError: x is undefined', 'server_error'],
    [503, '', 'server_error'],
    [404, 'Cannot POST /login', null],
  ])('POST /login answered %s %s: %s', (status, body, expected) => {
    expect(answer([refusal(body, { status })])).toBe(expected);
  });

  it('goes by the newest sign-in, and by nothing else that failed', () => {
    const starting = refusal('', { status: 503 });
    const no = refusal('user not found', { status: 404 });
    const metrics = refusal('', { status: 500, path: '/metrics' });
    const page = refusal('', { status: 500, method: 'GET', path: '/login/logo.png' });
    expect(answer([starting, no, metrics, page])).toBe('refused');
    expect(answer([no, starting])).toBe('server_error');
    expect(answer([metrics, page])).toBeNull();
    expect(signInAnswer(null, 'User not found')).toBe('refused');
    expect(signInAnswer(null, 'A blank page')).toBeNull();
  });
});

describe('a server error next to a message about the credentials', () => {
  const MESSAGE = 'Invalid credentials';
  let id = 0;
  const call = (path: string, status: number, over: Partial<NetworkRecord> = {}) =>
    request({ id: ++id, method: 'POST', url: `${ORIGIN}${path}`, status, ...over });
  const read = (...requests: NetworkRecord[]) => evidence(readSignInTraffic(requests, ORIGIN));
  const answer = (...requests: NetworkRecord[]) => signInAnswer(read(...requests), MESSAGE);

  it.each([500, 503])('is a server error when the login answered %s', (status) => {
    const seen = read(call('/api/login', status));
    expect(signInAnswer(seen, MESSAGE)).toBe('server_error');
    const d = diagnoseSignIn(seen, MESSAGE);
    expect(d.blocker).toBeNull();
    expect(d.detail).toContain(`POST /api/login answered ${status}`);
    expect(d.detail).toContain(MESSAGE);
  });

  it('is a server error whatever the failed login says', () => {
    const seen = read(call('/api/login', 500));
    seen.signIn!.body = '{"error":"User not found"}';
    expect(signInAnswer(seen, null)).toBe('server_error');
  });

  it('goes by the latest attempt', () => {
    const broken = () => call('/login', 503);
    expect(answer(broken(), call('/login', 200))).toBe('refused');
    expect(answer(broken(), call('/login', 401))).toBe('refused');
    expect(answer(call('/login', 401), broken())).toBe('server_error');
    // A form login that ends in a redirect is recorded as the page it leads to.
    const redirects = [
      { url: `${ORIGIN}/login`, method: 'POST', status: 302, responseHeaders: {} },
    ];
    const form = call('/login?error=1', 200, { method: 'GET', redirects });
    expect(answer(broken(), form)).toBe('refused');
    const opened = call('/login/', 200, {
      method: 'GET',
      redirects: [{ ...redirects[0]!, method: 'GET' }],
    });
    expect(answer(broken(), opened)).toBe('server_error');
    const unanswered = call('/login', 0, { status: null });
    expect(answer(broken(), unanswered)).toBe('server_error');
  });

  it.each([
    '/metrics',
    '/api/auth/logout',
    '/users/sign_out',
    '/api/auth/refresh',
    '/api/token/refresh/',
    '/api/csrf-token',
    '/api/sessions/12/messages',
    '/api/device-tokens',
    '/api/authors',
    '/api/signing/documents',
    '/api/login-events',
  ])('is a refusal when only %s failed', (path) => {
    expect(answer(call(path, 500))).toBe('refused');
    expect(signInAnswer(read(call(path, 500)), 'A blank page')).toBeNull();
    expect(answer(call('/api/auth/login', 404), call(path, 500))).toBe('refused');
  });

  it.each([
    '/login',
    '/api/v1/auth/login',
    '/users/sign_in',
    '/api/signIn',
    '/v1/accounts:signInWithPassword',
    '/wp-login.php',
    '/accounts/login/',
    '/session',
    '/api/sessions',
    '/api/token/',
    '/auth/local',
    '/api/auth/callback/credentials',
    '/authenticate',
  ])('finds the login at %s', (path) => {
    expect(answer(call(path, 500))).toBe('server_error');
  });

  it('takes a route named after the login over one that only might be it', () => {
    expect(answer(call('/api/auth/login', 401), call('/api/sessions', 500))).toBe('refused');
  });
});

const chromiumPath = await resolveDefaultChromiumPath();
const address = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

describe.skipIf(!chromiumPath || !existsSync(chromiumPath) || !address)(
  'in real Chromium, over plain HTTP at an address that is not loopback',
  () => {
    let server: Server | undefined;
    afterEach(async () => {
      __resetCloudCaptureForTests();
      __unregisterBrowserSessionForTests('preview:t');
      await new Promise((r) => (server ? server.close(r) : r(null)));
    });

    /** An app that signs in with one cookie, at `host`. */
    async function signIn(host: string, attributes: string, status = 302) {
      server = createServer((req, res) => {
        if (req.method === 'POST') {
          const refused = status >= 400;
          res.writeHead(
            status,
            refused
              ? {}
              : { Location: '/', 'Set-Cookie': `sid=abc; Path=/; HttpOnly${attributes}` },
          );
          return res.end(refused ? 'Invalid Host header' : '');
        }
        const signedIn = /sid=/.test(req.headers.cookie ?? '');
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          signedIn
            ? '<h1>Home</h1>'
            : '<form method="post" action="/login"><button>Go</button></form>',
        );
      });
      await new Promise<void>((r) => server!.listen(0, '0.0.0.0', r));
      const origin = `http://${host}:${(server.address() as AddressInfo).port}`;
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({
        executablePath: chromiumPath ?? undefined,
        args: ['--no-sandbox'],
      });
      try {
        const context = await browser.newContext();
        const page = await context.newPage();
        const session = { id: 'preview:t', page, context } as unknown as BrowserSession;
        __registerBrowserSessionForTests(session);
        await startCloudCapture(session);
        await page.goto(origin);
        await page.click('button');
        await page.waitForLoadState('load');
        const found = await collectSignInEvidence('preview:t', origin);
        return { text: await page.innerText('body'), found };
      } finally {
        await browser.close();
      }
    }

    it('sees the dropped Secure cookie', async () => {
      const { text, found } = await signIn(address!, '; Secure');
      expect(text).toBe('Go');
      expect(found?.droppedCookies).toEqual(['sid']);
      expect(diagnoseSignIn(found, null).blocker).toBe('secure_cookie');
      expect(JSON.stringify(found)).not.toContain('abc');
    });

    it('reports nothing for a plain cookie, or for a Secure one on loopback', async () => {
      const plain = await signIn(address!, '');
      expect(plain.text).toBe('Home');
      expect(plain.found?.droppedCookies).toEqual([]);
      expect(plain.found?.signIn).toMatchObject({ method: 'POST', path: '/login', status: 302 });
      server!.close();
      __resetCloudCaptureForTests();
      __unregisterBrowserSessionForTests('preview:t');
      const local = await signIn('localhost', '; Secure');
      expect(local.text).toBe('Home');
      expect(local.found?.droppedCookies).toEqual([]);
    });

    it('reads the body of the refusal', async () => {
      const { found } = await signIn(address!, '', 403);
      expect(diagnoseSignIn(found, null).blocker).toBe('allow_list');
    });
  },
);
