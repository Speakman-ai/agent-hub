/** The configuration as text. `production-edge-config.caddy.test.ts` runs it. */
import { describe, expect, it } from 'vitest';
import {
  HUB_COOKIE_PREFIXES,
  HUB_CREDENTIAL_SHAPES,
  HUB_HEADER_PREFIXES,
} from '../hub-credentials.js';
import {
  buildEdgeConfig,
  certificateNames,
  edgeConfigText,
  type EdgeApp,
} from './production-edge-config.js';

const app = (label: string, over: Partial<EdgeApp> = {}): EdgeApp => ({
  ...{ orgId: 'org', projectId: label, label, domains: [], primary: null },
  ...{ upstream: { host: '10.0.153.7', port: 20001 } },
  ...over,
});
const input = (apps: EdgeApp[]) => ({
  appsBase: 'example-apps.com',
  acme: { email: 'ops@example.com', directory: 'https://ca.example/dir' },
  route53: { zoneId: 'Z1', region: 'us-east-2' },
  limits: { appPerSecond: 200, visitorPerSecond: 30, maxBodyMb: 25 },
  hubSecrets: { salt: 'salt', fingerprints: ['abc123'] },
  apps,
});
const build = (...apps: EdgeApp[]) => buildEdgeConfig(input(apps)) as any;
const named = app('named', {
  primary: 'example.org',
  domains: [
    { hostname: 'example.org', redirectTo: null },
    { hostname: 'www.example.org', redirectTo: 'example.org' },
  ],
});
/** The handlers of the route for a host, in order. */
const handlersOf = (config: any, host: string): any[] =>
  config.apps.http.servers.edge.routes.find((r: any) => r.match?.[0].host.includes(host)).handle[0]
    .routes[0].handle;

describe('the edge configuration', () => {
  it('asks for certificates by name only: one for all built-in addresses, one per domain', () => {
    const { tls } = build(app('shop'), named).apps;
    expect(tls.certificates.automate).toEqual([
      'example-apps.com',
      '*.example-apps.com',
      'example.org',
      'www.example.org',
    ]);
    expect(certificateNames(input([app('shop')]))).not.toContain('shop.example-apps.com');
    expect(JSON.stringify(tls)).not.toMatch(/on_demand|permission|ask/);
    expect(tls.automation.policies[0]).toMatchObject({
      subjects: ['example-apps.com', '*.example-apps.com'],
      issuers: [{ challenges: { dns: { provider: { name: 'route53', hosted_zone_id: 'Z1' } } } }],
    });
    expect(tls.automation.policies[1].issuers[0]).not.toHaveProperty('challenges');
  });

  it('holds everything itself: it names no address of the Hub and no secret', () => {
    const text = JSON.stringify(build(app('shop'), named));
    expect(text).not.toMatch(/agenthub\.|\/api\/|secret_access|access_key/i);
    expect(build().admin).toEqual({
      listen: 'unix//run/edge/admin.sock',
      config: { persist: true },
    });
  });

  it('limits each app by itself, before anything else is done with a request', () => {
    const config = build(app('one'), app('two'));
    const zones = ['one', 'two'].map((a) => {
      const handlers = handlersOf(config, `${a}.example-apps.com`);
      const limits = handlers.filter((h) => h.handler === 'rate_limit');
      const order = handlers.map((h) => h.handler);
      expect(order.indexOf('request_body')).toBeLessThan(order.indexOf('reverse_proxy'));
      expect(order.lastIndexOf('rate_limit')).toBeLessThan(order.indexOf('reverse_proxy'));
      return Object.assign({}, ...limits.map((l) => l.rate_limits));
    });
    expect(zones[0]).toEqual({
      'visitor/org/one': { key: '{http.request.remote.host}', window: '10s', max_events: 300 },
      'app/org/one': { key: 'app', window: '1s', max_events: 200 },
    });
    expect(Object.keys(zones[1])).toEqual(['visitor/org/two', 'app/org/two']);
  });

  it('takes the Hub’s credentials out before anything passes a request on', () => {
    const config = build(app('shop'), app('down', { upstream: null }), named);
    for (const host of [
      ...['shop.example-apps.com', 'down.example-apps.com', 'named.example-apps.com'],
      ...['example.org', 'www.example.org'],
    ]) {
      const handlers = handlersOf(config, host);
      const at = handlers.findIndex((h) => h.handler === 'hub_credentials');
      expect(handlers[at], host).toEqual({
        handler: 'hub_credentials',
        shapes: HUB_CREDENTIAL_SHAPES,
        cookies: HUB_COOKIE_PREFIXES,
        headers: HUB_HEADER_PREFIXES,
        ...{ salt: 'salt', digests: ['abc123'] },
      });
      // Before it only what neither shows the request to anyone nor writes it down.
      const before = handlers.slice(0, at);
      expect(new Set(before.map((h) => h.handler)), host).toEqual(
        new Set(['log_append', 'headers', 'rate_limit']),
      );
      expect(before.filter((h) => h.handler === 'log_append').map((h) => h.key)).toEqual([
        'org',
        'project',
      ]);
      expect(before.find((h) => h.handler === 'headers')).not.toHaveProperty('request');
      // Flooding it with work costs what a request costs.
      expect(at).toBeGreaterThan(handlers.map((h) => h.handler).lastIndexOf('rate_limit'));
    }
  });

  it('answers for an app that is down without saying whose page it is', () => {
    const [last] = handlersOf(
      build(app('down', { upstream: null })),
      'down.example-apps.com',
    ).slice(-1);
    expect(last).toMatchObject({ handler: 'static_response', status_code: 503 });
    expect(last.body).not.toMatch(/hub|caddy|pool|10\.0/i);
  });

  it('lets the bare and www names change places for someone who was redirected before', () => {
    const names = (primary: string, other: string) =>
      build(
        app('named', {
          primary,
          domains: [
            { hostname: primary, redirectTo: null },
            { hostname: other, redirectTo: primary },
          ],
        }),
      );
    const redirectOf = (config: any, host: string) =>
      handlersOf(config, host).find((h) => h.headers?.Location);
    /** Where a browser ends up. It answers from what it kept, if it may keep anything. */
    const kept = new Map<string, string>();
    const visit = (config: any, host: string): string => {
      for (let hops = 0; hops < 5; hops++) {
        const sent = redirectOf(config, host);
        const next =
          kept.get(host) ?? (sent && new URL(sent.headers.Location[0].split('{')[0]).host);
        if (!next) return host;
        const lasting = [301, 308].includes(sent?.status_code);
        const control = sent?.headers['Cache-Control'][0] ?? '';
        if (!control.includes('no-store') && (lasting || /max-age/.test(control))) {
          kept.set(host, next);
        }
        host = next;
      }
      return 'a circle';
    };
    const before = names('example.org', 'www.example.org');
    expect(visit(before, 'www.example.org')).toBe('example.org');
    expect(visit(before, 'named.example-apps.com')).toBe('example.org');
    const after = names('www.example.org', 'example.org');
    expect(visit(after, 'example.org')).toBe('www.example.org');
    expect(visit(after, 'www.example.org')).toBe('www.example.org');
    expect(kept.size).toBe(0);
    for (const config of [before, after]) {
      expect(JSON.stringify(config)).not.toMatch(/"status_code":30[18]|max-age/);
    }
  });

  it('sends request lines to the visit counter only where the edge has one', () => {
    const shop = app('shop', { signUpPath: '/join' });
    const plain = build(shop, named);
    expect(JSON.stringify(plain)).not.toMatch(/visit_stream|sign_up|User-Agent/);
    const config = buildEdgeConfig({ ...input([shop, named]), countVisits: true }) as any;
    const { access, visits } = config.logging.logs;
    expect(visits.writer).toEqual({
      ...{ output: 'visit_stream', socket: '/run/edge-visits/counter.sock' },
    });
    const appended = (host: string): Record<string, string> =>
      Object.fromEntries(
        handlersOf(config, host)
          .filter((h) => h.handler === 'log_append')
          .map((h) => [h.key, h.value]),
      );
    expect(appended('shop.example-apps.com')).toMatchObject({
      ...{ sign_up: '/join', hosts: 'shop.example-apps.com' },
    });
    expect(appended('example.org')).toMatchObject({
      ...{ sign_up: '', hosts: 'named.example-apps.com example.org www.example.org' },
    });
    for (const [host, sent] of [
      ['named.example-apps.com', 'yes'],
      ['www.example.org', 'yes'],
      ['example.org', undefined],
    ] as const) {
      expect(appended(host).sent_on, host).toBe(sent);
    }
    // The stored log says no more than before, and the stream no cookie or other header.
    const added = Object.keys({
      ...appended('example.org'),
      ...appended('www.example.org'),
    }).filter((key) => !['org', 'project', 'uri', 'referrer'].includes(key));
    expect(added).toHaveLength(9);
    for (const value of Object.values(appended('example.org'))) {
      // Caddy takes any other use of a placeholder as it is written.
      if (value.includes('{')) expect(value).toMatch(/^\{[^{}]+\}$/);
    }
    for (const field of [...added, 'request>remote_ip']) {
      expect(access.encoder.fields[field], field).toEqual({ filter: 'delete' });
      expect(visits.encoder.fields, field).not.toHaveProperty(field);
    }
    for (const field of Object.keys(plain.logging.logs.access.encoder.fields)) {
      expect(access.encoder.fields).toHaveProperty(field);
    }
    expect(visits.encoder.fields['request>headers']).toEqual({ filter: 'delete' });
  });

  it('keeps what Caddy says about single requests out of its own log', () => {
    const { logs } = build(app('shop')).logging;
    expect(logs.default.exclude).toEqual(
      expect.arrayContaining(['http.log', 'http.handlers', 'http.stdlib']),
    );
  });

  it('has one version per content, whatever order the apps come in', () => {
    const version = (...apps: EdgeApp[]) => edgeConfigText(build(...apps)).version;
    expect(version(app('a'), app('b'))).toBe(version(app('b'), app('a')));
    expect(version(app('a'))).not.toBe(
      version(app('a', { upstream: { host: '10.0.153.7', port: 20002 } })),
    );
  });

  it('carries its version, for the edge to read from what Caddy runs', () => {
    const config = build(app('a'));
    const { version, body } = edgeConfigText(config);
    expect(version).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(body)).toEqual({ '@id': version, ...config });
  });
});
