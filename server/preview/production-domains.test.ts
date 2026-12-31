/** A custom domain from its first DNS check to its removal. Resolver and certificates are fakes. */
import '../test/setup.js';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { startProductionInstance } from './production-environment.js';
import { autonomy } from '../test/autonomy.js';
import { fakeDns, runningApp, setUpEdgeHub } from '../test/production-edge.js';
import type { Project } from '../types.js';
import { checkAddress } from './production-dns-check.js';
import {
  GIVE_UP_AFTER_MS,
  MOVED_AWAY_AFTER_MS,
  changeDomain,
  checkDueDomains,
  publicUrlOf,
  readProductionDomain,
  servedNames,
  type DomainCheckDeps,
} from './production-domains.js';
import {
  addressLabelOrNull,
  addressLabels,
  ensureAddressLabel,
  listDomainRecords,
  listDomains,
  listDueDomains,
  setDomainRecords,
} from './production-domains-store.js';
import { edgeSetup } from './production-edge-settings.js';
import { currentEdgeConfig, syncAddresses } from './production-edge.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const EDGE4 = '203.0.113.10';
const project = { id: 'shop', name: 'Shop', autonomy: autonomy() } as Project;

let hub: ReturnType<typeof setUpEdgeHub>;
let clock: number;
let zone: Parameters<typeof fakeDns>[0];
let certificate: string | null;
let asked: string[];

const key = (projectId = 'shop') => ({ orgId: getActiveOrgId(), projectId });
const change = (action: 'set' | 'remove', hostname: string, p = project) => {
  const result = changeDomain({
    ...{ project: p, action, hostname, now: clock },
    by: { person: true, userId: 'u' },
  });
  if (!result.ok) throw new Error(result.message);
};
const deps = (): DomainCheckDeps => ({
  dns: fakeDns(zone),
  certificateProblem: async (hostname, address) => {
    asked.push(`${hostname}@${address}`);
    return certificate;
  },
});
const check = (after = 0) => {
  clock += after;
  return checkDueDomains(deps(), () => clock);
};
const domain = (hostname = 'example.com') =>
  listDomains(key()).find((d) => d.hostname === hostname)!;
const certificates = () =>
  JSON.parse(currentEdgeConfig()!.body).apps.tls.certificates.automate as string[];

async function live(hostname = 'example.com') {
  change('set', hostname);
  zone[hostname] = { A: [EDGE4] };
  await check();
  await check(MINUTE);
  expect(domain(hostname).state).toBe('live');
}

beforeEach(() => {
  hub = setUpEdgeHub();
  clock = Date.UTC(2026, 11, 1);
  zone = {};
  certificate = null;
  asked = [];
  runningApp('shop', 20001);
});
afterEach(() => hub.tearDown());

describe('a new domain', () => {
  it('is served, and gets a certificate, only after its DNS points at the edge', async () => {
    change('set', 'example.com');
    await check();
    expect(domain()).toMatchObject({
      state: 'checking',
      detail: `There is no record for example.com yet. Expected a CNAME record to shop.example-apps.com, or an A record with ${EDGE4}.`,
    });
    expect(certificates()).not.toContain('example.com');
    expect(asked).toEqual([]);

    zone['example.com'] = { A: ['198.51.100.4'] };
    await check(MINUTE);
    expect(domain().detail).toMatch(/^example\.com points at 198\.51\.100\.4\. Expected/);
    expect(certificates()).not.toContain('example.com');

    zone['example.com'] = { A: [EDGE4] };
    certificate = 'self-signed certificate';
    await check(MINUTE);
    expect(domain().state).toBe('issuing');
    expect(certificates()).toContain('example.com');
    // The built-in address does not lead to a domain that does not work yet.
    expect(servedNames(key())).toEqual({
      primary: null,
      domains: [{ hostname: 'example.com', redirectTo: null }],
    });
    await check(MINUTE);
    expect(domain().state).toBe('issuing');

    certificate = null;
    await check(MINUTE);
    expect(domain()).toMatchObject({ state: 'live', detail: null });
    expect(asked.at(-1)).toBe(`example.com@${EDGE4}`);
    expect(servedNames(key()).primary).toBe('example.com');
    expect(publicUrlOf('shop')).toBe('https://example.com');
  });

  it('has www redirect to it once that one points at the edge too', async () => {
    await live();
    expect(servedNames(key()).domains).toEqual([{ hostname: 'example.com', redirectTo: null }]);
    zone['www.example.com'] = { CNAME: ['shop.example-apps.com'] };
    zone['shop.example-apps.com'] = { A: [EDGE4], AAAA: ['2001:db8::a'] };
    await check(HOUR);
    expect(servedNames(key()).domains).toEqual([
      { hostname: 'example.com', redirectTo: null },
      { hostname: 'www.example.com', redirectTo: 'example.com' },
    ]);
  });

  it('works the other way round, with the bare domain redirecting', async () => {
    change('set', 'www.example.com');
    expect(domain('www.example.com').names.map((n) => [n.hostname, n.redirects])).toEqual([
      ['www.example.com', false],
      ['example.com', true],
    ]);
    change('remove', 'www.example.com');
    change('set', 'shop.example.co.uk');
    expect(domain('shop.example.co.uk').names).toHaveLength(1);
  });

  it('is checked often at first, then less, and not for ever', async () => {
    change('set', 'example.com');
    let checks = 0;
    const start = clock;
    while (domain().state === 'checking') {
      if (listDueDomains(clock).length) checks++;
      await check();
      if (clock === start + HOUR) expect(checks).toBeGreaterThan(55);
      clock += MINUTE;
      if (clock - start > GIVE_UP_AFTER_MS + 2 * HOUR) break;
    }
    expect(clock - start).toBeGreaterThanOrEqual(GIVE_UP_AFTER_MS);
    expect(checks).toBeLessThan(400);
    expect(domain()).toMatchObject({ state: 'gave_up' });
    expect(domain().detail).toMatch(/stopped checking after 7 days\. There is no record/);
    // The name is free, and the project can try again.
    zone['example.com'] = { A: [EDGE4] };
    await check(HOUR);
    expect(domain().state).toBe('gave_up');
    change('set', 'example.com');
    await check();
    expect(listDomains(key()).map((d) => d.state)).toEqual(['issuing']);
  });
});

describe('a live domain', () => {
  it('brings the built-in address back when it is removed', async () => {
    await live();
    change('remove', 'example.com');
    expect(servedNames(key())).toEqual({ primary: null, domains: [] });
    expect(publicUrlOf('shop')).toBe('https://shop.example-apps.com');
    expect(certificates()).toEqual(['example-apps.com', '*.example-apps.com']);
  });

  it('is given up once its DNS points elsewhere for hours, and does not come back by itself', async () => {
    await live();
    zone['example.com'] = { A: ['198.51.100.4'] };
    await check(HOUR);
    expect(domain()).toMatchObject({ state: 'live', detail: expect.stringMatching(/198\.51/) });
    await check(MOVED_AWAY_AFTER_MS - 10 * MINUTE);
    expect(domain().state).toBe('live');
    await check(10 * MINUTE);
    expect(domain().state).toBe('moved_away');
    expect(certificates()).not.toContain('example.com');
    expect(servedNames(key())).toEqual({ primary: null, domains: [] });

    // Someone else registers it and points it here: the old claim serves nothing.
    zone['example.com'] = { A: [EDGE4] };
    await check(24 * HOUR);
    expect(domain().state).toBe('moved_away');
    expect(certificates()).not.toContain('example.com');
    change('set', 'example.com', { ...project, id: 'other' } as Project);
  });

  it('stays through a passing mistake, and while name servers do not answer', async () => {
    await live();
    zone['example.com'] = { A: ['198.51.100.4'] };
    await check(HOUR);
    zone['example.com'] = { A: [EDGE4] };
    await check(HOUR);
    expect(domain()).toMatchObject({ state: 'live', detail: null, wrongSince: null });
    zone['example.com'] = 'fails';
    for (let i = 0; i < 72; i++) await check(HOUR);
    expect(domain()).toMatchObject({ state: 'live', wrongSince: null });
    expect(domain().detail).toMatch(/did not answer \(ETIMEOUT\)/);
    expect(servedNames(key()).primary).toBe('example.com');
  });

  it('keeps serving until the one that replaces it works', async () => {
    await live();
    change('set', 'example.org');
    await check();
    expect(servedNames(key()).primary).toBe('example.com');
    expect(listDomains(key()).map((d) => [d.hostname, d.state])).toEqual([
      ['example.com', 'live'],
      ['example.org', 'checking'],
    ]);
    zone['example.org'] = { A: [EDGE4] };
    await check(MINUTE);
    await check(MINUTE);
    expect(listDomains(key()).map((d) => [d.hostname, d.state])).toEqual([['example.org', 'live']]);
  });

  it('can change places with its www name', async () => {
    zone['www.example.com'] = { A: [EDGE4] };
    await live();
    change('set', 'www.example.com');
    await check();
    expect(servedNames(key()).primary).toBe('example.com');
    await check(MINUTE);
    expect(servedNames(key())).toEqual({
      primary: 'www.example.com',
      domains: [
        { hostname: 'www.example.com', redirectTo: null },
        { hostname: 'example.com', redirectTo: 'www.example.com' },
      ],
    });
  });

  it('says so when its certificate is not right', async () => {
    await live();
    certificate = 'certificate has expired';
    await check(HOUR);
    expect(domain()).toMatchObject({
      state: 'live',
      detail: 'Its certificate could not be confirmed: certificate has expired.',
    });
  });
});

it('another module adds records to a domain, which are shown and looked up', async () => {
  await live();
  const { id } = domain();
  const spf = { type: 'TXT', name: 'example.com', value: 'v=spf1 -all', purpose: 'Email' } as const;
  const dkim = { ...spf, name: 'k._domainkey.example.com', value: 'p=abcdefgh' };
  setDomainRecords(id, 'email', [spf, dkim]);
  zone['example.com'] = { A: [EDGE4], TXT: ['something else', 'v=spf1 -all'] };
  await check();
  expect(listDomainRecords(id).map((r) => [r.name, r.ok, r.detail])).toEqual([
    ['example.com', true, null],
    [dkim.name, false, `There is no TXT record for ${dkim.name} yet.`],
  ]);
  expect(domain().state).toBe('live');
  expect(readProductionDomain(project, null, true).domains[0]!.otherRecords).toMatchObject([
    { purpose: 'Email', ok: true },
    { ok: false },
  ]);
  setDomainRecords(id, 'email', [spf]);
  expect(listDomainRecords(id)).toMatchObject([{ ok: true }]);
  change('remove', 'example.com');
  expect(listDomainRecords(id)).toEqual([]);
});

describe('checkAddress', () => {
  const edge = {
    ...{ appsBase: 'example-apps.com', ipv4: EDGE4, ipv6: '2001:db8::a' },
    ...{ target: 'shop.example-apps.com', authority: 'letsencrypt.org' },
  };
  const verdict = (z: typeof zone) => checkAddress(fakeDns(z), 'app.example.com', edge);

  it('accepts a CNAME to the app, and addresses of the edge', async () => {
    const target = { A: [EDGE4], AAAA: ['2001:DB8:0:0::A'] };
    const cname = { CNAME: ['Shop.Example-Apps.com.'] };
    expect(
      await verdict({
        'app.example.com': cname,
        'Shop.Example-Apps.com.': target,
      }),
    ).toMatchObject({ ok: true });
    expect(await verdict({ 'app.example.com': target })).toMatchObject({ ok: true });
  });

  it.each<[string, typeof zone, RegExp]>([
    [
      'a CNAME to another app',
      {
        'app.example.com': { CNAME: ['blog.example-apps.com'] },
        'blog.example-apps.com': { A: [EDGE4] },
      },
      /the address of another app/,
    ],
    ['a CNAME to nowhere', { 'app.example.com': { CNAME: ['x.test'] } }, /which has no address/],
    ['a second address', { 'app.example.com': { A: [EDGE4, '192.0.2.1'] } }, /at 192\.0\.2\.1\./],
    ['IPv6 alone', { 'app.example.com': { AAAA: ['2001:db8::a'] } }, /has no A record/],
    [
      'an IPv6 address of another server',
      { 'app.example.com': { A: [EDGE4], AAAA: ['2001:db8::b'] } },
      /AAAA record .* points at 2001:db8::b\. Remove it, or set it to 2001:db8::a/,
    ],
    [
      'a CAA record of the domain above it for another authority',
      { 'app.example.com': { A: [EDGE4] }, 'example.com': { CAA: ['digicert.com'] } },
      /CAA record of example\.com allows certificates only from digicert\.com\. Add one for letsencrypt\.org/,
    ],
  ])('says what is wrong with %s', async (_what, z, detail) => {
    expect(await verdict(z)).toMatchObject({ ok: false, certain: true });
    expect((await verdict(z)).detail).toMatch(detail);
  });

  it('lets the nearest CAA record count', async () => {
    const z = {
      'app.example.com': { A: [EDGE4], CAA: ['letsencrypt.org; validationmethods=http-01'] },
      'example.com': { CAA: ['digicert.com'] },
    };
    expect(await verdict(z)).toMatchObject({ ok: true });
  });
});

describe('the built-in address', () => {
  it('is the project id where that is a DNS label, and otherwise one made from it', () => {
    const label = (projectId: string, orgId = 'o') => addressLabels({ orgId, projectId })[0]!;
    expect(label('my-shop-2')).toBe('my-shop-2');
    for (const id of ['www', 'My_Shop', '-shop', 'xn--shop', 'é', 'a.b', 'x'.repeat(80), 'admin']) {
      expect(label(id), id).toMatch(/^[a-z0-9][a-z0-9-]{0,54}-[0-9a-f]{8}$/);
    }
    expect(label('My_Shop')).not.toBe(label('My-Shop'));
  });

  it('is kept, and differs for the same project id in another organization', () => {
    const mine = ensureAddressLabel(key());
    const theirs = ensureAddressLabel({ orgId: 'another-org', projectId: 'shop' });
    expect(mine).toBe('shop');
    expect(theirs).toMatch(/^shop-[0-9a-f]{8}$/);
    expect(ensureAddressLabel({ orgId: 'another-org', projectId: 'shop' })).toBe(theirs);
  });

  describe('when other projects have the names it would get', () => {
    const shopOfB = { orgId: 'org-b', projectId: 'shop' };
    /** Projects of the first organization whose ids are `shop`'s names in the other one. */
    const occupy = (names: string[]) => {
      for (const id of names) expect(ensureAddressLabel(key(id))).toBe(id);
    };
    beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));

    it('gets the next one, the same after a crash, and keeps it', () => {
      const [, fallback, next] = addressLabels(shopOfB);
      expect(fallback).toBe('shop-7efb6ded');
      occupy([fallback!]);
      expect(ensureAddressLabel(shopOfB)).toBe(next);
      getOrgsDb().prepare("DELETE FROM production_addresses WHERE org_id = 'org-b'").run();
      expect(ensureAddressLabel(shopOfB)).toBe(next);
      // A better one that comes free later changes nothing.
      getOrgsDb().prepare('DELETE FROM production_addresses WHERE label = ?').run(fallback);
      expect(ensureAddressLabel(shopOfB)).toBe(next);
    });

    it('is given one by the next sync, and holds up no other project', () => {
      occupy(addressLabels(shopOfB).slice(1));
      const [last] = addressLabels(shopOfB).slice(-1);
      const projects = [project, { ...project, id: 'later' }];
      const sync = () =>
        syncAddresses([getActiveOrgId(), 'org-b'], (org) => (org === 'org-b' ? projects : []));
      sync();
      expect(publicUrlOf('shop', 'org-b')).toBeNull();
      expect(publicUrlOf('later', 'org-b')).toBe('https://later.example-apps.com');
      getOrgsDb().prepare('DELETE FROM production_addresses WHERE label = ?').run(last);
      sync();
      expect(publicUrlOf('shop', 'org-b')).toBe(`https://${last}.example-apps.com`);
    });

    it('says that the address is missing instead of failing when there is none left', () => {
      occupy(addressLabels(shopOfB).slice(1));
      expect(() => ensureAddressLabel(shopOfB)).toThrow(/Every address shop could have/);
      expect(addressLabelOrNull(shopOfB)).toBeNull();
      expect(readProductionDomain(project, null, true, 'org-b')).toMatchObject({
        address: null,
        problem: expect.stringMatching(/no web address yet/),
      });
      expect(
        changeDomain({
          ...{ project, action: 'set', hostname: 'example.net', orgId: 'org-b' },
          by: { person: true, userId: 'u' },
        }),
      ).toMatchObject({ ok: false, code: 'production_address_missing' });
      expect(listDomains(shopOfB)).toEqual([]);
      // Refused for the pool, which is off here, and not by an error.
      const start = startProductionInstance({
        ...{ project, orgId: 'org-b' },
        by: { kind: 'person', userId: 'u' },
      });
      expect(start).toMatchObject({ ok: false });
    });

    it('does not get one that is being given away at the same moment', async () => {
      const wanted = { orgId: getActiveOrgId(), projectId: 'race' };
      // Another connection has written the label and not committed it yet.
      const rival = new Worker(
        `const { workerData, parentPort } = require('worker_threads');
         const db = require(workerData.driver)(workerData.file);
         db.exec('BEGIN IMMEDIATE');
         db.prepare("INSERT INTO production_addresses VALUES ('org-b', 'race', 'race', 1)").run();
         parentPort.postMessage('written');
         setTimeout(() => { db.exec('COMMIT'); db.close(); }, 150);`,
        {
          eval: true,
          workerData: {
            file: getOrgsDb().name,
            driver: createRequire(import.meta.url).resolve('better-sqlite3'),
          },
        },
      );
      await once(rival, 'message');
      expect(ensureAddressLabel(wanted)).toBe(addressLabels(wanted)[1]);
      await once(rival, 'exit');
    });
  });

  it('is never a reserved name or one that is no label, whichever is taken', () => {
    for (const projectId of ['www', 'xn--shop', '-', 'x'.repeat(80), 'ab--cd']) {
      const labels = addressLabels({ orgId: 'o', projectId });
      expect(new Set(labels).size).toBe(20);
      for (const l of labels) expect(l).toMatch(/^(?!..--)[a-z0-9][a-z0-9-]{0,54}-[0-9a-f]{8}$/);
    }
  });
});

describe('the domain for apps', () => {
  const setup = (base: string) => {
    vi.stubEnv('AGENT_HUB_PRODUCTION_EDGE_APPS_BASE', base);
    return edgeSetup();
  };

  it('has to be another registered domain than the Hub and the previews', () => {
    expect(setup('example-apps.com').state).toBe('ready');
    for (const base of [
      'hub.agenthub.dev',
      'apps.hub.agenthub.dev',
      'agenthub.dev',
      'apps.agenthub.dev',
      'preview.hub.agenthub.dev',
    ]) {
      expect(setup(base), base).toMatchObject({
        state: 'invalid',
        problem: expect.stringMatching(
          /shares agenthub\.dev with .* registered domain of their own/,
        ),
      });
      expect(currentEdgeConfig()).toBeNull();
      expect(readProductionDomain(project, null, true)).toMatchObject({
        address: null,
        problem: expect.stringMatching(/no cookie is shared/),
      });
    }
  });

  it('is off when it is not set, and on a second Hub', () => {
    expect(setup('')).toEqual({ state: 'off' });
    setup('example-apps.com');
    expect(edgeSetup({ ...process.env, AGENT_HUB_PREVIEW: '1' })).toEqual({ state: 'off' });
  });
});
