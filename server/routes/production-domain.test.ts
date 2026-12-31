import '../test/setup.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALWAYS_ASK_SWEEP_MS,
  MAX_TELL_TRIES,
  initAlwaysAsk,
  sweepWaitingApprovals,
} from '../always-ask.js';
import { APPROVAL_TIMEOUT_MS } from '../approval-requests.js';
import { getApprovalRequest, settleApprovalRequest } from '../approvals-store.js';
import { getStmts } from '../db.js';
import { getActiveOrgId, getOrgsDb, setActiveOrgId } from '../orgs.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { checkDomain, initDomainChangeApproval } from '../preview/production-domains.js';
import { latestRequest, listDomains } from '../preview/production-domains-store.js';
import { autonomy } from '../test/autonomy.js';
import { fakeDns, setUpEdgeHub } from '../test/production-edge.js';
import type { Project } from '../types.js';
import createProductionDomainRoutes from './production-domain.js';
import createProductionEdgeRoutes from './production-edge.js';

const duringCheck = vi.hoisted(() => ({ run: null as (() => void) | null }));
vi.mock('../preview/production-domains.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../preview/production-domains.js')>();
  const checkDomain: typeof real.checkDomain = async (...args) =>
    duringCheck.run ? duringCheck.run() : real.checkDomain(...args);
  return { ...real, checkDomain };
});

const URL = '/api/projects/shop/production/domain';
let projects: Project[];
let hub: ReturnType<typeof setUpEdgeHub>;
let stopListening: () => void;

type Caller = { role?: string; agent?: boolean; apiKey?: boolean };
function app(caller: Caller = {}) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, {
      authRole: caller.role ?? 'Admin',
      authUserId: 'u1',
      ...(caller.agent ? { authViaSpawnKey: true, authViaUserApiKey: true } : {}),
      ...(caller.apiKey ? { authViaUserApiKey: true } : {}),
    });
    if (caller.agent) req.headers['x-agent-hub-session-id'] = 's1';
    next();
  });
  const deps = { findProject: (id: string) => projects.find((p) => p.id === id) ?? null } as never;
  a.use(createProductionDomainRoutes(deps));
  return a;
}
const put = (hostname: string, caller: Caller = {}, url = URL) =>
  request(app(caller)).put(url).send({ hostname });
const agent = { agent: true };

const key = (projectId = 'shop') => ({ orgId: getActiveOrgId(), projectId });
const domains = (projectId = 'shop') => listDomains(key(projectId)).map((d) => d.hostname);
const approvals = () =>
  getOrgsDb()
    .prepare('SELECT id, status, action, target, details, ask_kind FROM approval_requests')
    .all() as Array<Record<string, string>>;

async function answer(outcome: 'allowed' | 'denied') {
  const { id } = approvals().find((a) => a.status === 'pending')!;
  settleApprovalRequest(id, {
    status: outcome,
    resolution: outcome === 'allowed' ? 'allow_once' : 'deny',
    resolvedBy: 'owner-1',
  });
  await sweepWaitingApprovals();
  return id;
}

/** Take a domain live, with DNS and the certificate authority as fakes. */
async function goLive(hostname: string, projectId = 'shop') {
  const { id } = listDomains(key(projectId)).find((d) => d.hostname === hostname)!;
  const dns = fakeDns({ [hostname]: { A: ['203.0.113.10'] } });
  await checkDomain(id, { dns, certificateProblem: async () => null });
  await checkDomain(id, { dns, certificateProblem: async () => null });
}

beforeEach(() => {
  hub = setUpEdgeHub();
  projects = [
    { id: 'shop', name: 'Shop', autonomy: autonomy(), agents: [] } as unknown as Project,
    { id: 'other', name: 'Other', autonomy: autonomy(), agents: [] } as unknown as Project,
    { id: 'plain', name: 'Plain', agents: [] } as unknown as Project,
  ];
  initAlwaysAsk({
    broadcast: () => {},
    findProject: (id) => projects.find((p) => p.id === id) ?? null,
  });
  stopListening = initDomainChangeApproval();
});
afterEach(() => {
  stopListening();
  vi.useRealTimers();
  hub.tearDown();
});

describe('a project created without the option', () => {
  it('has none of the routes, and nothing is stored for it', async () => {
    const url = '/api/projects/plain/production/domain';
    await request(app()).get(url).expect(404);
    await put('example.com', {}, url).expect(404);
    await request(app()).delete(`${url}/example.com`).expect(404);
    await request(app()).post(`${url}/check`).expect(404);
    expect(getOrgsDb().prepare('SELECT * FROM production_addresses').all()).toEqual([]);
    expect(approvals()).toEqual([]);
  });
});

describe('a person with the Admin role', () => {
  it('sees the built-in address before any domain is added', async () => {
    const { body } = await request(app()).get(URL).expect(200);
    expect(body).toMatchObject({
      address: { url: 'https://shop.example-apps.com', redirectsTo: null },
      domains: [],
      request: null,
      canChange: true,
    });
  });

  it('adds a domain and is shown the records to create', async () => {
    const sub = await put('Shop.Example.com').expect(200);
    expect(sub.body.domains).toHaveLength(1);
    expect(sub.body.domains[0]).toMatchObject({
      hostname: 'shop.example.com',
      state: 'checking',
      names: [
        {
          hostname: 'shop.example.com',
          records: [{ type: 'CNAME', name: 'shop.example.com', value: 'shop.example-apps.com' }],
          alternative: null,
        },
      ],
    });
    const bare = await put('example.com').expect(200);
    expect(bare.body.domains[0].names).toMatchObject([
      {
        hostname: 'example.com',
        redirects: false,
        records: [
          { type: 'A', name: 'example.com', value: '203.0.113.10' },
          { type: 'AAAA', name: 'example.com', value: '2001:db8::a' },
        ],
        alternative: { type: 'CNAME', name: 'example.com', value: 'shop.example-apps.com' },
      },
      {
        hostname: 'www.example.com',
        redirects: true,
        records: [{ type: 'CNAME', value: 'shop.example-apps.com' }],
      },
    ]);
    // The first one never worked, so it is simply replaced.
    expect(domains()).toEqual(['example.com']);
    expect(approvals()).toEqual([]);
  });

  it('removes one', async () => {
    await put('example.com').expect(200);
    const { body } = await request(app()).delete(`${URL}/example.com`).expect(200);
    expect(body.domains).toEqual([]);
    await request(app()).delete(`${URL}/example.com`).expect(404);
  });

  it.each([
    ['', 400],
    ['not a domain', 400, 'invalid_domain'],
    ['localhost', 400, 'invalid_domain'],
    ['203.0.113.10', 400, 'invalid_domain'],
    ['*.example.com', 400, 'invalid_domain'],
    ['co.uk', 400, 'invalid_domain'],
    ['shop.internal', 400, 'invalid_domain'],
    ['shop.example-apps.com', 400, 'reserved_domain'],
    ['example-apps.com', 400, 'reserved_domain'],
    ['hub.agenthub.dev', 400, 'reserved_domain'],
    ['preview.hub.agenthub.dev', 400, 'reserved_domain'],
    ['shop.agenthub.dev', 400, 'reserved_domain'],
  ])('is refused %j', async (hostname, status, code?: string) => {
    const { body } = await put(hostname).expect(status);
    if (code) expect(body.code).toBe(code);
    expect(domains()).toEqual([]);
  });

  it('takes an international name in the form DNS has it', async () => {
    await put('https://bücher.example/').expect(400);
    const { body } = await put('https://bücher.com/').expect(200);
    expect(body.domains[0].hostname).toBe('xn--bcher-kva.com');
  });

  it('is refused a domain another project has, also as its www name', async () => {
    await put('example.com').expect(200);
    const url = '/api/projects/other/production/domain';
    for (const taken of ['example.com', 'www.example.com']) {
      expect((await put(taken, {}, url).expect(409)).body.code).toBe('domain_taken');
    }
    await put('shop.example.com', {}, url).expect(200);
    await request(app()).delete(`${URL}/example.com`).expect(200);
    await put('example.com', {}, url).expect(200);
  });
});

it('someone below Admin can look but not change', async () => {
  const user = { role: 'User' };
  expect((await request(app(user)).get(URL).expect(200)).body.canChange).toBe(false);
  await put('example.com', user).expect(403);
  await put('example.com', { ...user, ...agent }).expect(403);
  await request(app(user)).delete(`${URL}/example.com`).expect(403);
  await request(app(user)).post(`${URL}/check`).expect(403);
  expect(domains()).toEqual([]);
});

describe('an agent', () => {
  it('changes nothing until a person allows it', async () => {
    const { body } = await put('example.com', agent).expect(202);
    expect(body).toMatchObject({
      domains: [],
      request: { action: 'set', hostname: 'example.com', state: 'waiting' },
      canChange: false,
    });
    expect(domains()).toEqual([]);
    expect(approvals()).toEqual([
      expect.objectContaining({
        status: 'pending',
        ask_kind: 'custom_domain_change',
        action: 'use the domain',
        target: 'example.com for Shop',
      }),
    ]);
    // Neither a second request nor the sweep changes that.
    await put('example.com', agent).expect(202);
    await sweepWaitingApprovals();
    expect(domains()).toEqual([]);
    expect(approvals()).toHaveLength(1);

    await answer('allowed');
    expect(domains()).toEqual(['example.com']);
    expect(latestRequest(key())!.state).toBe('done');
    // An answer told twice does it once.
    await sweepWaitingApprovals();
    expect(domains()).toEqual(['example.com']);
  });

  it('changes nothing when a person denies it', async () => {
    await put('example.com').expect(200);
    await goLive('example.com');
    const before = listDomains(key());

    await request(app(agent)).delete(`${URL}/example.com`).expect(202);
    expect(listDomains(key())).toEqual(before);
    await answer('denied');
    expect(listDomains(key())).toEqual(before);
    expect(latestRequest(key())).toMatchObject({
      action: 'remove',
      state: 'denied',
      detail: 'A person said no.',
    });

    // Changing the domain is asked for as well, and leaves it the same way.
    await put('elsewhere.com', agent).expect(202);
    await answer('denied');
    expect(listDomains(key())).toEqual(before);
  });

  it('removes a domain once a person allows it', async () => {
    await put('example.com').expect(200);
    await request(app(agent)).delete(`${URL}/example.com`).expect(202);
    expect(domains()).toEqual(['example.com']);
    await answer('allowed');
    expect(domains()).toEqual([]);
  });

  it('is denied when nobody answers for a day', async () => {
    await put('example.com', agent).expect(202);
    await sweepWaitingApprovals(Date.now() + APPROVAL_TIMEOUT_MS + ALWAYS_ASK_SWEEP_MS);
    expect(domains()).toEqual([]);
    expect(latestRequest(key())).toMatchObject({
      state: 'denied',
      detail: 'Nobody answered within 24 hours, so it was not done.',
    });
  });

  it('has one change waiting at a time', async () => {
    await put('example.com', agent).expect(202);
    const { body } = await put('elsewhere.com', agent).expect(409);
    expect(body.code).toBe('domain_change_waiting');
    expect(approvals()).toHaveLength(1);
  });

  it('is asked about with a key that no person is behind', async () => {
    await put('example.com', { apiKey: true }).expect(202);
    expect(domains()).toEqual([]);
  });

  it('may change it when a person took it off the list, but not while the option is off', async () => {
    projects[0]!.autonomy = autonomy({ alwaysAskRemoved: ['custom_domain_change'] });
    await put('example.com', agent).expect(200);
    projects[0]!.autonomy = autonomy({ enabled: false });
    const { body } = await put('elsewhere.com', agent).expect(403);
    expect(body.code).toBe('person_required');
    expect(domains()).toEqual(['example.com']);
  });

  it('gets a refusal at once for a domain that cannot be used', async () => {
    await put('hub.agenthub.dev', agent).expect(400);
    expect(approvals()).toEqual([]);
  });
});

describe('an answer that cannot be carried out', () => {
  it('is an end: the domain was taken meanwhile, and the owner is told', async () => {
    await put('example.com', agent).expect(202);
    await put('example.com', {}, '/api/projects/other/production/domain').expect(200);
    const id = await answer('allowed');
    expect(domains()).toEqual([]);
    expect(latestRequest(key())).toMatchObject({ state: 'failed' });
    const row = getOrgsDb()
      .prepare('SELECT undelivered FROM approval_requests WHERE id = ?')
      .get(id) as { undelivered: string };
    expect(row.undelivered).toMatch(/not changed: example\.com is used by another project/);
    // It is over: with the name free again, nothing takes it later.
    await request(app()).delete('/api/projects/other/production/domain/example.com').expect(200);
    for (let i = 0; i < 3; i++) await sweepWaitingApprovals();
    expect(domains()).toEqual([]);
  });

  it('is an end: telling failed too often, and it is not done later', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await put('example.com', agent).expect(202);
    // The real handler, whose database is unavailable whenever it is told.
    const db = getOrgsDb();
    const real = db.transaction.bind(db);
    let broken = true;
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((fn: never) => {
      if (broken) throw new Error('database is locked');
      return real(fn);
    }) as never);
    db.prepare(
      "UPDATE approval_requests SET status = 'allowed', resolution = 'allow_once' WHERE status = 'pending'",
    ).run();
    for (let i = 0; i < MAX_TELL_TRIES + 1; i++) await sweepWaitingApprovals();
    broken = false;
    for (let i = 0; i < 3; i++) await sweepWaitingApprovals();
    spy.mockRestore();
    expect(domains()).toEqual([]);
    expect(latestRequest(key())).toMatchObject({
      state: 'failed',
      detail: expect.stringMatching(/could not pass on the answer/),
    });
  });

  it('is told after a restart of the Hub', async () => {
    await put('example.com', agent).expect(202);
    stopListening();
    await answer('allowed');
    expect(domains()).toEqual([]);
    stopListening = initDomainChangeApproval();
    await sweepWaitingApprovals();
    expect(domains()).toEqual(['example.com']);
  });

  it('means nothing once a person did it, or something else, themselves', async () => {
    await put('example.com', agent).expect(202);
    await put('example.com').expect(200);
    expect(latestRequest(key())!.state).toBe('done');
    expect(approvals()[0]!.status).toBe('allowed');

    await put('later.com', agent).expect(202);
    await put('mine.com').expect(200);
    expect(latestRequest(key())!.state).toBe('failed');
    expect(approvals().at(-1)!.status).toBe('cancelled');
    await sweepWaitingApprovals();
    expect(domains()).toEqual(['mine.com']);
  });
});

it('a deleted project gives its names back and withdraws what it asked', async () => {
  await put('example.com').expect(200);
  await put('elsewhere.com', agent).expect(202);
  const { id } = approvals()[0]!;
  deleteProjectScopedRows(getStmts(), projects[0]!);
  expect(domains()).toEqual([]);
  expect(getApprovalRequest(id!)!.status).toBe('cancelled');
  await put('example.com', {}, '/api/projects/other/production/domain').expect(200);
});

it('without an edge it says so, and adds nothing', async () => {
  vi.stubEnv('AGENT_HUB_PRODUCTION_EDGE_APPS_BASE', '');
  const { body } = await request(app()).get(URL).expect(200);
  expect(body).toMatchObject({ address: null, problem: expect.stringMatching(/not set up/) });
  expect((await put('example.com').expect(409)).body.code).toBe('production_edge_not_set_up');
  expect((await request(app()).post(`${URL}/check`).expect(409)).body.code).toBe(
    'production_edge_not_set_up',
  );
  const edge = express().use(createProductionEdgeRoutes());
  await request(edge).get('/api/production-edge/config').expect(404);
});

it('a check answers for its own organization when another becomes active meanwhile', async () => {
  const home = getActiveOrgId();
  setActiveOrgId('another-org');
  await put('secret.example.net').expect(200);
  setActiveOrgId(home);
  await put('shop.example.com').expect(200);
  duringCheck.run = () => setActiveOrgId('another-org');
  try {
    const res = await request(app()).post(`${URL}/check`).expect(200);
    expect(getActiveOrgId()).toBe('another-org');
    expect(res.body.domains.map((d: { hostname: string }) => d.hostname)).toEqual([
      'shop.example.com',
    ]);
    expect(JSON.stringify(res.body)).not.toContain('secret.example.net');
  } finally {
    duringCheck.run = null;
    setActiveOrgId(home);
  }
});
