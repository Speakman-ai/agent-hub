/** The live site check against a stand-in site. No request leaves the test. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractFixHint } from '../fix-session.js';
import {
  LIVE_SITE_MAX_REQUESTS,
  LIVE_SITE_MAX_ROUTES,
  MISSING_PAGE,
  checkLiveSite,
  routeOnSite,
} from './check.js';
import { LIVE_SITE_RULES } from './rules.js';
import { createLiveSiteScanner } from './scanner.js';
import { liveSiteTransport, setLiveSiteTransport, type SiteAnswer } from './transport.js';

const SITE = 'https://shop.apps.example.com';
const NOW = Date.UTC(2026, 11, 30);
const DAY = 86_400_000;

const GOOD = {
  'content-type': 'text/html',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'self'; frame-ancestors 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};
const page = (over: Partial<SiteAnswer> = {}): SiteAnswer => ({
  ...{ status: 200, headers: GOOD, cookies: [], body: '<h1>Shop</h1>' },
  ...over,
});

function site(
  pages: Record<string, Partial<SiteAnswer>> = {},
  certificate = { validTo: NOW + 60 * DAY, problem: null as string | null },
) {
  const asked: string[] = [];
  const transport = {
    get: vi.fn(async (url: string) => {
      asked.push(url);
      const { protocol, pathname } = new URL(url);
      if (protocol === 'http:') return page({ status: 308, headers: { location: `${SITE}/` } });
      if (pathname === MISSING_PAGE && !pages[pathname]) return page({ status: 404, body: 'Gone' });
      return page(pages[pathname]);
    }),
    certificate: vi.fn(async () => certificate),
  };
  return { asked, transport };
}

const check = (s: ReturnType<typeof site>, signInRoutes: string[] = [], origins = [SITE]) =>
  checkLiveSite({ origins, signInRoutes }, { transport: s.transport, now: () => NOW, pauseMs: 0 });
const rules = async (s: ReturnType<typeof site>, signInRoutes?: string[]) =>
  (await check(s, signInRoutes)).findings.map((f) => f.ruleId).sort();

describe('the live site check', () => {
  it('finds nothing on a site that does it right', async () => {
    expect(await rules(site())).toEqual([]);
  });

  it('reports a missing HSTS header with a hint how to repair it', async () => {
    const headers: Record<string, string> = { ...GOOD };
    delete headers['strict-transport-security'];
    const { findings } = await check(site({ '/': { headers } }));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: 'hsts-missing', resource: `${SITE}/` });
    expect(extractFixHint(findings[0]!.description)).toContain('max-age=31536000');
  });

  it('reports a session cookie without Secure, by name and never with its value', async () => {
    const { findings } = await check(
      site({ '/': { cookies: ['sessionid=s3cr3t-value; HttpOnly; SameSite=Lax; Path=/'] } }),
    );
    expect(findings.map((f) => [f.ruleId, f.severity])).toEqual([
      ['session-cookie-not-secure', 'high'],
    ]);
    expect(findings[0]!.title).toContain('sessionid');
    expect(extractFixHint(findings[0]!.description)).toContain('Secure');
    expect(JSON.stringify(findings)).not.toContain('s3cr3t-value');
  });

  it('tells a session cookie from another one, and skips one that is removed', async () => {
    const found = await rules(
      site({ '/': { cookies: ['theme=dark', 'sid=x; Secure', 'token=; Max-Age=0'] } }),
    );
    expect(found).toEqual([
      'cookie-not-secure',
      'cookie-samesite-missing',
      'session-cookie-not-httponly',
    ]);
  });

  it.each([
    [
      'another page',
      ['sessionid=a; HttpOnly; SameSite=Lax'],
      ['sessionid=b; Secure; HttpOnly; SameSite=Lax'],
    ],
    [
      'the same page, for another path',
      [
        'sessionid=a; Path=/; HttpOnly; SameSite=Lax',
        'sessionid=b; Path=/app; Secure; HttpOnly; SameSite=Lax',
      ],
      [],
    ],
  ])('keeps an insecure cookie when %s sets a safe one of that name', async (_w, home, later) => {
    const s = site({ '/': { cookies: home }, '/account': { status: 401, cookies: later } });
    const { findings } = await check(s, ['/account']);
    expect(findings.map((f) => [f.ruleId, f.resource])).toEqual([
      ['session-cookie-not-secure', `${SITE}/`],
    ]);
  });

  it('finds an insecure cookie that only a later page sets, once', async () => {
    const safe = 'sessionid=a; Secure; HttpOnly; SameSite=Lax';
    const weak = 'sessionid=b; HttpOnly; SameSite=Lax; Path=/account';
    const answer = { status: 401, cookies: [weak] };
    const s = site({ '/': { cookies: [safe] }, '/account': answer, '/orders': answer });
    const { findings } = await check(s, ['/account', '/orders']);
    expect(findings.map((f) => [f.ruleId, f.resource])).toEqual([
      ['session-cookie-not-secure', `${SITE}/account`],
    ]);
  });

  it('reports a stack trace on the error page', async () => {
    const body = 'TypeError: x\n    at load (/app/server/pages.js:12:9)';
    expect(await rules(site({ [MISSING_PAGE]: { status: 500, body } }))).toEqual([
      'stack-trace-shown',
    ]);
  });

  describe('routes that need signing in', () => {
    const json = { ...GOOD, 'content-type': 'application/json' };
    it('reports data as critical and a page as high', async () => {
      const s = site({
        '/api/orders': { headers: json, body: '[{"id":1}]' },
        '/account': { body: '<h1>Your orders</h1>' },
      });
      const { findings } = await check(s, ['/api/orders', '/account']);
      expect(findings.map((f) => [f.fingerprint, f.severity])).toEqual([
        ['/api/orders', 'critical'],
        ['/account', 'high'],
      ]);
    });

    it.each([
      ['a refusal', { status: 401, body: 'no' }],
      ['a redirect', { status: 302, headers: { location: '/login' } }],
      ['a sign-in page', { body: '<form><input type="password"></form>' }],
      ['the shell every page has', { body: '<h1>Shop</h1><script>1</script>' }],
      ['empty data', { headers: json, body: '[]' }],
    ])('takes %s as no finding', async (_what, answer) => {
      expect(await rules(site({ '/account': answer }), ['/account'])).toEqual([]);
    });

    it('asks only for paths of the site itself', async () => {
      const s = site();
      await check(s, ['//evil.example.com/x', '/\\evil.example.com', '/#/orders', '/orders/:id']);
      expect(s.asked.every((url) => new URL(url).hostname === 'shop.apps.example.com')).toBe(true);
      expect(routeOnSite('/orders?open=1', SITE)).toBe('/orders?open=1');
      expect(routeOnSite('https://evil.example.com', SITE)).toBeNull();
    });

    it('leaves what it could not ask for undecided', async () => {
      const { findings, notEvaluated } = await check(site({ '/account': { status: 503 } }), [
        '/account',
      ]);
      expect(findings).toEqual([]);
      expect(notEvaluated?.map((n) => n.ruleId)).toContain('data-without-sign-in');
    });
  });

  it('keeps to its budget of requests, whatever the feature map says', async () => {
    const s = site();
    const many = Array.from({ length: 200 }, (_, i) => `/r${i}`);
    const { notEvaluated } = await check(s, many);
    expect(s.asked.length).toBeLessThanOrEqual(LIVE_SITE_MAX_REQUESTS);
    expect(notEvaluated?.[0]?.reason).toContain(String(LIVE_SITE_MAX_ROUTES));
  });

  it('reports a bad certificate and then asks the site nothing', async () => {
    const s = site({}, { validTo: NOW - DAY, problem: 'CERT_HAS_EXPIRED' });
    const { findings, notEvaluated } = await check(s);
    expect(findings.map((f) => f.ruleId)).toEqual(['tls-certificate-invalid']);
    expect(notEvaluated!.length).toBe(
      Object.keys(LIVE_SITE_RULES).filter((id) => !id.startsWith('tls-')).length,
    );
    expect(s.asked).toEqual([]);
    expect(await rules(site({}, { validTo: NOW + 3 * DAY, problem: null }))).toEqual([
      'tls-certificate-expiring',
    ]);
  });

  it('fails instead of finding nothing when the site is down', async () => {
    await expect(check(site({ '/': { status: 503 } }))).rejects.toThrow('503');
  });

  it('gives a finding the same identity under another address', async () => {
    const headers = { 'content-type': 'text/html' };
    const first = await check(site({ '/': { headers } }));
    const other = await checkLiveSite(
      { origins: ['https://shop.example.com'], signInRoutes: [] },
      { transport: site({ '/': { headers } }).transport, now: () => NOW, pauseMs: 0 },
    );
    const keys = (r: typeof first) => r.findings.map((f) => `${f.ruleId}:${f.fingerprint}`);
    expect(keys(other)).toEqual(keys(first));
  });
});

describe('the scanner', () => {
  let restore = () => {};
  // It reads the real clock, and the certificate of the sample site runs out.
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => {
    vi.useRealTimers();
    restore();
  });

  it('cannot run without an address, and uses the stand-in when one is set', async () => {
    const s = site();
    restore = setLiveSiteTransport(s.transport);
    const scanner = (origins: string[]) =>
      createLiveSiteScanner({ origins: () => origins, signInRoutes: async () => [], pauseMs: 0 });
    const ctx = { projectId: 'shop', ref: 'live' };
    expect((await scanner([]).run(ctx)).unavailable).toContain('no public address');
    expect(s.asked).toEqual([]);
    expect((await scanner([SITE]).run(ctx)).findings.map((f) => f.ruleId)).not.toContain(
      'hsts-missing',
    );
    expect(s.asked.length).toBeGreaterThan(0);
  });

  it('never asks an address that is not public', async () => {
    restore();
    for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://10.0.0.8/']) {
      await expect(liveSiteTransport().get(url)).rejects.toThrow('not a public');
    }
    await expect(liveSiteTransport().certificate('localhost')).rejects.toThrow('not a public');
  });
});
