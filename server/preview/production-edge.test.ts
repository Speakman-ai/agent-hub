/** The Hub and the edge over HTTP. The edge is a fake that loads what it is given. */
import '../test/setup.js';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../config.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import createProductionEdgeRoutes from '../routes/production-edge.js';
import { autonomy } from '../test/autonomy.js';
import { fakeDns, runningApp, setUpEdgeHub } from '../test/production-edge.js';
import type { Project } from '../types.js';
import { changeDomain, checkDomain, reserveAddress } from './production-domains.js';
import { stopProductionInstance, takeDownProductionInstance } from './production-environment.js';
import {
  getCurrentInstanceId,
  getInstance,
  insertInstance,
  patchInstance,
} from './production-environment-store.js';
import { APP_PORT_RANGE } from './production-app-ports.js';
import {
  getDomain,
  getEdgeState,
  listAddresses,
  listDomains,
  setEdgeState,
  takeAppPort,
} from './production-domains-store.js';
import { saveSignUpPage } from '../project-acquisition-store.js';
import {
  EDGE_SILENCE_MS,
  currentEdgeConfig,
  edgeProblem,
  edgeReportedSince,
  moveProductionTraffic,
  nextEdgeConfig,
  recordRefusedConfig,
  syncAddresses,
  watchEdge,
} from './production-edge.js';

let hub: ReturnType<typeof setUpEdgeHub>;
let server: Server;
let url: string;

beforeEach(async () => {
  hub = setUpEdgeHub();
  const app = express().use(createProductionEdgeRoutes({ holdMs: 400 }));
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => r());
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/production-edge`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  hub.tearDown();
});

const ask = (loaded = '', token = 'edge-token', signal?: AbortSignal) =>
  fetch(`${url}/config`, {
    headers: { Authorization: `Bearer ${token}`, 'If-None-Match': `"${loaded}"` },
    ...(signal ? { signal } : {}),
  });
const versionOf = (res: Response) => res.headers.get('etag')!.replaceAll('"', '');
/** Where the edge would send visitors of a host. */
const dialOf = (config: any, host: string): string | undefined =>
  config.apps.http.servers.edge.routes
    .find((r: any) => r.match?.[0].host.includes(host))
    ?.handle[0].routes[0].handle.find((h: any) => h.handler === 'reverse_proxy')?.upstreams[0].dial;

/** An edge that loads everything, until it is stopped. */
function edge(over: { refuses?: boolean } = {}) {
  const stop = new AbortController();
  const loads: any[] = [];
  const loop = (async () => {
    let loaded = '';
    while (!stop.signal.aborted) {
      const res = await ask(loaded, 'edge-token', stop.signal).catch(() => null);
      if (res?.status !== 200) continue;
      const body = await res.json();
      if (over.refuses && loaded) {
        await fetch(`${url}/refused`, {
          method: 'POST',
          headers: { Authorization: 'Bearer edge-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: versionOf(res), error: 'unknown module' }),
        });
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      loads.push(body);
      loaded = versionOf(res);
    }
  })();
  return { loads, stop: () => (stop.abort(), loop) };
}

const second = (id: string, port: number, edgeHost: string | null = '10.0.153.8') => {
  insertInstance({
    ...{ id, orgId: getActiveOrgId(), projectId: 'shop', slot: 'next', size: 'small' },
    ...{ commitSha: 'd'.repeat(40), imageId: id, copyPlanOf: null, startedBy: null, now: 2 },
  });
  patchInstance(id, { state: 'live', edgeHost, edgePort: port });
};
const notices = () =>
  getOrgsDb().prepare('SELECT key FROM production_pool_notices').pluck().all() as string[];

describe('counting visits', () => {
  const config = async (features?: string) => {
    const res = await fetch(`${url}/config`, {
      headers: {
        Authorization: 'Bearer edge-token',
        ...(features !== undefined && { 'X-Agent-Hub-Edge-Features': features }),
      },
    });
    return JSON.stringify(await res.json());
  };

  it('is part of the configuration only for an edge that says it can', async () => {
    runningApp('shop', 20001);
    saveSignUpPage(
      { orgId: getActiveOrgId(), projectId: 'shop' },
      { path: '/join', problem: null },
    );
    // Caddy refuses a configuration with a part it has not, and then no app can be moved.
    expect(await config()).not.toContain('visit_stream');
    expect(await config('visits')).toMatch(/visit_stream.*\/join/);
    // The image could not be asked just now.
    expect(await config('unknown')).toContain('visit_stream');
    expect(await config('none')).not.toContain('visit_stream');
  });

  it('gives the edge a new sign-up page', async () => {
    runningApp('shop', 20001);
    const before = await config('visits');
    saveSignUpPage(
      { orgId: getActiveOrgId(), projectId: 'shop' },
      { path: '/join', problem: null },
    );
    expect(await config('visits')).not.toBe(before);
  });
});

describe('the edge asks for its configuration', () => {
  it('with its own token only', async () => {
    for (const token of ['', 'pool-token', 'edge-token2']) {
      expect((await ask('', token)).status).toBe(401);
    }
    const refused = await fetch(`${url}/refused`, { method: 'POST' });
    expect(refused.status).toBe(401);
    expect(getEdgeState('last_seen_at')).toBeNull();
  });

  it('gets the apps that run, then waits until something changes', async () => {
    const id = runningApp('shop', 20001);
    const first = await ask();
    const config = await first.json();
    expect(dialOf(config, 'shop.example-apps.com')).toBe('10.0.153.7:20001');

    expect((await ask(versionOf(first))).status).toBe(304);
    expect(getEdgeState('applied_version')).toBe(versionOf(first));

    // Moved to another host, while the edge waits.
    patchInstance(id, { edgeHost: '10.0.153.9', edgePort: 20002 });
    const next = await ask(versionOf(first));
    expect(dialOf(await next.json(), 'shop.example-apps.com')).toBe('10.0.153.9:20002');
  });

  it('is told to show the status page for an app that was stopped or has no place', async () => {
    const id = runningApp('shop', 20001);
    for (const patch of [{ edgeHost: null }, { edgeHost: '10.0.153.7', stopRequestedAt: 5 }]) {
      patchInstance(id, patch);
      const config = JSON.parse(currentEdgeConfig()!.body);
      expect(dialOf(config, 'shop.example-apps.com')).toBeUndefined();
      expect(JSON.stringify(config)).toContain('shop.example-apps.com');
    }
  });

  it('keeps the route of an app whose host is silent: it may well run', () => {
    const id = runningApp('shop', 20001);
    patchInstance(id, { state: 'unhealthy', reason: 'production_host_unreachable' });
    expect(dialOf(JSON.parse(currentEdgeConfig()!.body), 'shop.example-apps.com')).toBe(
      '10.0.153.7:20001',
    );
  });
});

it('does not give the edge the secrets it has to look for', () => {
  const before = config.apiKey;
  const set = (value: unknown) =>
    Object.defineProperty(config, 'apiKey', { value, writable: true, configurable: true });
  const without = currentEdgeConfig()!;
  // The same salt each time, or the edge would load a new one at every look.
  expect(currentEdgeConfig()!.version).toBe(without.version);
  runningApp('shop', 20001);
  set('open sesame');
  const { body } = currentEdgeConfig()!;
  set('another key');
  expect(currentEdgeConfig()!.body).not.toBe(body);
  set(before);
  expect(body).toContain('"digests":["');
  expect(body).not.toMatch(/open sesame|edge-token/);
});

describe('a project whose app was never started', () => {
  const shop = { id: 'shop', name: 'Shop', autonomy: autonomy() } as Project;
  const config = () => JSON.parse(currentEdgeConfig()!.body);

  it('has its address from the start, with the status page', () => {
    reserveAddress(shop);
    reserveAddress({ id: 'plain', name: 'Plain' } as Project);
    const text = JSON.stringify(config());
    expect(text).toContain('shop.example-apps.com');
    expect(text).not.toContain('plain.example-apps.com');
    expect(dialOf(config(), 'shop.example-apps.com')).toBeUndefined();
  });

  it('can have its custom domain live before the first start', async () => {
    const result = changeDomain({
      ...{ project: shop, action: 'set', hostname: 'example.org' },
      by: { person: true, userId: 'u' },
    });
    expect(result.ok).toBe(true);
    const { id } = listDomains({ orgId: getActiveOrgId(), projectId: 'shop' })[0]!;
    const certificates = () => config().apps.tls.certificates.automate as string[];
    const deps = {
      dns: fakeDns({ 'example.org': { A: ['203.0.113.10'] } }),
      // As the real one: there is none until the edge was told of the name.
      certificateProblem: async (h: string) => (certificates().includes(h) ? null : 'none'),
    };
    await checkDomain(id, deps);
    expect(certificates()).toContain('example.org');
    await checkDomain(id, deps);
    expect(getDomain(id)!.state).toBe('live');
  });

  it('gets one later when it was made before there were addresses, and loses it with its organization', () => {
    const orgId = getActiveOrgId();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const plain = { id: 'plain', name: 'Plain' } as Project;
    syncAddresses([orgId, 'org-2'], (id) => (id === orgId ? [shop, plain] : [shop]));
    expect(listAddresses().map((a) => a.orgId)).toEqual([orgId, 'org-2']);
    // Projects that cannot be read are no deleted ones.
    syncAddresses([orgId, 'org-2'], () => {
      throw new Error('unreadable');
    });
    expect(listAddresses()).toHaveLength(2);
    syncAddresses([orgId], () => [shop]);
    expect(listAddresses().map((a) => a.orgId)).toEqual([orgId]);
  });
});

describe('a refused configuration', () => {
  const refuse = (version: string) => recordRefusedConfig(version, 'unknown module');

  it('stays refused while the edge names the one before it', async () => {
    const id = runningApp('shop', 20001);
    const first = versionOf(await ask());
    await ask(first);
    patchInstance(id, { edgePort: 20002 });
    const second = versionOf(await ask(first));
    refuse(second);
    // It asks again with what it still has, more than once.
    for (let i = 0; i < 2; i++) expect(versionOf(await ask(first))).toBe(second);
    expect(getEdgeState('refused_version')).toBe(second);
    expect(edgeProblem()).toMatch(/refused/);
    expect(notices()).toEqual(['edge_refused']);

    // The next one works.
    patchInstance(id, { edgePort: 20003 });
    const third = versionOf(await ask(first));
    expect(getEdgeState('refused_version')).toBe(second);
    await ask(third);
    expect(edgeProblem()).toBeNull();
    expect(notices()).toEqual([]);
  });

  it('is settled when the Hub wants the one before it again', async () => {
    const id = runningApp('shop', 20001);
    const first = versionOf(await ask());
    await ask(first);
    patchInstance(id, { edgePort: 20002 });
    refuse(versionOf(await ask(first)));
    patchInstance(id, { edgePort: 20001 });
    expect((await ask(first)).status).toBe(304);
    expect(edgeProblem()).toBeNull();
    expect(notices()).toEqual([]);
  });
});

describe('moveProductionTraffic', () => {
  it('resolves once the edge has the new instance, and moves back the same way', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    const e = edge();
    await expect.poll(() => e.loads.length).toBe(1);
    expect(await moveProductionTraffic('new')).toEqual({ ok: true });
    expect(dialOf(e.loads.at(-1), 'shop.example-apps.com')).toBe('10.0.153.8:20002');
    expect(await moveProductionTraffic(old)).toEqual({ ok: true });
    expect(dialOf(e.loads.at(-1), 'shop.example-apps.com')).toBe('10.0.153.7:20001');
    await e.stop();
  });

  it('leaves visitors where they are when the instance is not live', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    patchInstance('new', { state: 'starting' });
    expect(await moveProductionTraffic('new')).toMatchObject({ reason: 'instance_not_live' });
    expect(getCurrentInstanceId(getActiveOrgId(), 'shop')).toBe(old);
  });

  it('says when the edge has not confirmed it, or refuses it', async () => {
    runningApp('shop', 20001);
    second('new', 20002);
    expect(await moveProductionTraffic('new', { timeoutMs: 100 })).toMatchObject({
      reason: 'edge_not_confirmed',
    });
    const e = edge({ refuses: true });
    await expect.poll(() => e.loads.length).toBe(1);
    expect(await moveProductionTraffic('run-shop')).toMatchObject({
      reason: 'edge_refused',
      message: 'The edge refused: unknown module',
    });
    expect(edgeProblem()).toMatch(/refused its last configuration/);
    expect(notices()).toContain('edge_refused');
    await e.stop();
  });

  it('does not count a version without the host as done', async () => {
    runningApp('shop', 20001);
    second('new', 20002, null);
    expect(await moveProductionTraffic('new', { timeoutMs: 50 })).toMatchObject({
      reason: 'edge_not_confirmed',
    });
  });
});

describe('two switches of one app', () => {
  /** The edge asks by hand here, so that a test decides when it confirms. */
  const loadNext = async (loaded?: string) => versionOf(await ask(loaded));
  const confirm = (version: string) => ask(version).then(() => undefined);

  it('tells the first that the second took its place, whichever the edge confirms', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    const first = await loadNext();
    await confirm(first);
    const toNew = moveProductionTraffic('new');
    const back = moveProductionTraffic(old);
    // The edge never had the new one, and names the old one: a success for one of them.
    await confirm(first);
    expect(await toNew).toMatchObject({ ok: false, reason: 'superseded' });
    expect(await back).toEqual({ ok: true });
    expect(getCurrentInstanceId(getActiveOrgId(), 'shop')).toBe(old);
    expect(stopProductionInstance(old)).toBe(false);
  });

  it('both succeed when the second comes after the first was applied', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    const e = edge();
    const order: string[] = [];
    const move = (id: string) => moveProductionTraffic(id).then((r) => (order.push(id), r));
    expect(await move('new')).toEqual({ ok: true });
    expect(await move(old)).toEqual({ ok: true });
    expect(order).toEqual(['new', old]);
    await e.stop();
  });

  it('does not take the version from before a lost one for a confirmation', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    const first = await loadNext();
    await confirm(first);
    const lost = moveProductionTraffic('new', { timeoutMs: 100 });
    // Handed out, perhaps loaded, and not a word since.
    await loadNext(first);
    expect(await lost).toMatchObject({ reason: 'edge_not_confirmed' });
    expect(await moveProductionTraffic(old, { timeoutMs: 100 })).toMatchObject({
      reason: 'edge_not_confirmed',
    });
    expect(stopProductionInstance('new')).toBe(false);
    await confirm(first);
    expect(await moveProductionTraffic(old)).toEqual({ ok: true });
    expect(stopProductionInstance('new')).toBe(true);
  });

  it('confirms it with a version that came from the change of another app', async () => {
    runningApp('shop', 20001);
    second('new', 20002);
    const other = runningApp('blog', 20003);
    await confirm(await loadNext());
    const moved = moveProductionTraffic('new');
    patchInstance(other, { edgePort: 20004 });
    const both = await loadNext();
    patchInstance(other, { edgePort: 20005 });
    await confirm(both);
    expect(await moved).toEqual({ ok: true });
  });

  it('ends at once when the instance is stopped meanwhile', async () => {
    runningApp('shop', 20001);
    second('new', 20002);
    const moved = moveProductionTraffic('new');
    takeDownProductionInstance('new');
    expect(await moved).toMatchObject({ reason: 'instance_not_live' });
  });
});

describe('an edge that cannot say what it runs', () => {
  it('confirms no switch and lets no instance be stopped, until it names a version', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    const first = versionOf(await ask());
    await ask(first);
    expect(stopProductionInstance('new')).toBe(true);
    patchInstance('new', { stopRequestedAt: null, state: 'live' });

    const at = Date.now() - 1;
    await ask('');
    expect(edgeReportedSince(at)).toBe(false);
    for (const id of ['new', old]) expect(stopProductionInstance(id)).toBe(false);
    // Also not the one it had confirmed before.
    for (const id of ['new', old]) {
      expect(await moveProductionTraffic(id, { timeoutMs: 50 })).toMatchObject({
        reason: 'edge_not_confirmed',
      });
    }
    await ask(first);
    expect(edgeReportedSince(at)).toBe(true);
    expect(await moveProductionTraffic(old)).toEqual({ ok: true });
    expect(stopProductionInstance('new')).toBe(true);
  });

  it('ends a switch that waits as soon as it names the version', async () => {
    runningApp('shop', 20001);
    second('new', 20002);
    await ask(versionOf(await ask()));
    const moved = moveProductionTraffic('new');
    const next = versionOf(await ask(''));
    await ask('');
    await ask(next);
    expect(await moved).toEqual({ ok: true });
  });

  it('that names an older version, as after a restart, gets the one the Hub wants', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    const first = versionOf(await ask());
    await ask(first);
    const moved = moveProductionTraffic('new');
    const next = versionOf(await ask(first));
    await ask(next);
    expect(await moved).toEqual({ ok: true });

    const again = await ask(first);
    expect(versionOf(again)).toBe(next);
    expect(stopProductionInstance(old)).toBe(false);
    expect(await moveProductionTraffic('new', { timeoutMs: 50 })).toMatchObject({
      reason: 'edge_not_confirmed',
    });
    await ask(next);
    expect(stopProductionInstance(old)).toBe(true);
  });

  it('is told to the owners when it goes on, and taken back', async () => {
    const start = 1_000_000_000_000;
    const contact = (loaded: string | null, now: number) =>
      nextEdgeConfig(loaded, { holdMs: 0, now: () => now });
    await contact(null, start);
    const later = start + EDGE_SILENCE_MS;
    const config = await contact(null, later);
    expect(edgeProblem(later - 1)).toBeNull();
    expect(edgeProblem(later)).toMatch(/cannot say which configuration/);
    watchEdge(start + 1, later);
    expect(notices()).toEqual([]);
    watchEdge(start, later);
    watchEdge(start, later);
    expect(notices()).toEqual(['edge_unknown']);
    await contact(config!.version, later);
    watchEdge(start, later);
    expect(notices()).toEqual([]);
    expect(edgeProblem(later)).toBeNull();
  });

  it('means nothing to a Hub without an edge', async () => {
    const id = runningApp('shop', 20001);
    await ask('');
    expect(stopProductionInstance(id)).toBe(false);
    vi.unstubAllEnvs();
    expect(edgeProblem()).toBeNull();
    expect(stopProductionInstance(id)).toBe(true);
  });
});

describe('stopping an instance', () => {
  it('waits for the edge to say that no visitors go there', async () => {
    const old = runningApp('shop', 20001);
    second('new', 20002);
    const e = edge();
    await expect.poll(() => getEdgeState('applied_routes')).toContain('20001');
    expect(stopProductionInstance(old)).toBe(false);
    expect(getInstance(old)!.stopRequestedAt).toBeNull();
    // Its host does not name the address for a moment. The edge goes on using it.
    patchInstance(old, { edgeHost: null });
    expect(stopProductionInstance(old)).toBe(false);
    patchInstance(old, { edgeHost: '10.0.153.7' });
    await expect.poll(() => getEdgeState('applied_routes')).toContain('20001');
    expect(await moveProductionTraffic('new')).toEqual({ ok: true });
    expect(stopProductionInstance('new')).toBe(false);
    expect(stopProductionInstance(old)).toBe(true);
    await e.stop();
  });

  it('is refused while nobody knows what the version of the edge says', async () => {
    const id = runningApp('shop', 20001);
    setEdgeState('applied_version', 'f00');
    expect(stopProductionInstance(id)).toBe(false);
    second('new', 20002);
    expect(stopProductionInstance('new')).toBe(false);
    // As stored by a Hub from before routes were: known again when the edge asks next.
    const { version } = currentEdgeConfig()!;
    setEdgeState('applied_version', version);
    await ask(version);
    expect(stopProductionInstance('new')).toBe(true);
    expect(stopProductionInstance(id)).toBe(false);
  });

  it('can be done all the same with the whole app, and on a Hub without an edge', async () => {
    const id = runningApp('shop', 20001);
    await ask(versionOf(await ask()));
    second('new', 20002);
    patchInstance('new', { edgePort: 20001, edgeHost: '10.0.153.7' });
    expect(stopProductionInstance('new')).toBe(false);
    expect(takeDownProductionInstance(id)).toBe(true);
    vi.unstubAllEnvs();
    expect(stopProductionInstance('new')).toBe(true);
  });
});

describe('a silent edge', () => {
  it('is told to the owners once, not right after the Hub started, and taken back', () => {
    const start = 1_000_000_000_000;
    setEdgeState('last_seen_at', String(start - EDGE_SILENCE_MS));
    watchEdge(start, start + 60_000);
    expect(notices()).toEqual([]);
    watchEdge(start, start + EDGE_SILENCE_MS);
    watchEdge(start, start + EDGE_SILENCE_MS + 60_000);
    expect(notices()).toEqual(['edge_silent']);
    expect(edgeProblem(start + EDGE_SILENCE_MS)).toMatch(/not in contact/);
    setEdgeState('last_seen_at', String(start + EDGE_SILENCE_MS));
    watchEdge(start, start + EDGE_SILENCE_MS + 60_000);
    expect(notices()).toEqual([]);
    expect(edgeProblem(start + EDGE_SILENCE_MS)).toBeNull();
  });
});

it('an edge that never came is told to the owners as well, after the same wait', () => {
  const start = 1_000_000_000_000;
  watchEdge(start, start + EDGE_SILENCE_MS - 1);
  expect(notices()).toEqual([]);
  watchEdge(start, start + EDGE_SILENCE_MS);
  expect(notices()).toEqual(['edge_silent']);
  const body = getOrgsDb().prepare('SELECT body FROM production_pool_notices').pluck().get();
  expect(body).toMatch(/never been in contact/);
  setEdgeState('last_seen_at', String(start + EDGE_SILENCE_MS));
  watchEdge(start, start + EDGE_SILENCE_MS + 60_000);
  expect(notices()).toEqual([]);
});

it('ports of apps are not given out again until all were used', () => {
  runningApp('shop', APP_PORT_RANGE.from + 1);
  const first = takeAppPort();
  expect(first).toBe(APP_PORT_RANGE.from);
  // The next one is taken by the app above.
  expect(takeAppPort()).toBe(APP_PORT_RANGE.from + 2);
  setEdgeState('app_port', String(APP_PORT_RANGE.to));
  expect(takeAppPort()).toBe(APP_PORT_RANGE.from);
  vi.unstubAllEnvs();
  expect(currentEdgeConfig()).toBeNull();
});
