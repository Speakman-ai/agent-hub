/**
 * The Stripe account of a project from the routes to the environments, with a stand-in for
 * Stripe. The last test looks for every key used here in all that was answered, logged,
 * asked and stored on the way.
 */
import './setup.js';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initAlwaysAsk, sweepWaitingApprovals } from '../always-ask.js';
import { PAYMENT_ACCOUNT_CHANGE, asksPersonFor, withAlwaysAsk } from '../always-ask-kinds.js';
import { settleApprovalRequest } from '../approvals-store.js';
import {
  stripeSecretsToMask,
  withStripeKeys,
  withStripePlaceholders,
  withTestStripe,
} from '../billing/stripe-app-env.js';
import {
  StripeRefusedError,
  StripeUnreachableError,
  askStripe,
  encodeParams,
  hubStripe,
  setStripeTransport,
  type StripeRequest,
  type StripeTransport,
} from '../billing/stripe-client.js';
import { createStripeConnectionWatch } from '../billing/stripe-connection-watch.js';
import {
  checkStripeConnection,
  connectStripe,
  forgetStripe,
  initStripeChangeApproval,
  initStripeConnections,
  stripeFor,
  stripeStatus,
} from '../billing/stripe-connection.js';
import { getStripeConnection, readStripeKeys } from '../billing/stripe-connection-store.js';
import { checkKeys } from '../billing/stripe-key-check.js';
import { CHILD_MAY_INHERIT } from '../child-env.js';
import { secretValuesFromEnv } from '../secret-env.js';
import { HUB_JOBS } from '../hub-jobs.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { currentDbHandle } from '../db.js';
import { planProductionApp } from '../preview/production-app-plan.js';
import {
  standInAccount,
  standInKey,
  stripeStandIn,
  type StandInVariant,
} from '../preview-fixture/stripe-stand-in.js';
import createBillingConnectionRoutes from '../routes/billing-connection.js';
import type { Project } from '../types.js';
import { autonomy } from './autonomy.js';
import { runningApp, setUpEdgeHub } from './production-edge.js';
import {
  STRIPE_KEY_PERMISSIONS,
  connectionBadge,
  type ConnectStripeInput,
  type StripeMode,
} from '../../shared/utils/billingConnection.js';

const WEBHOOK = 'whsec_fixtureLiveSigning';
const TEST_WEBHOOK = 'whsec_fixtureTestSigning';
const DAY = 24 * 60 * 60_000;

let projects: Project[];
let hub: ReturnType<typeof setUpEdgeHub>;
let stopListening: () => void;
let asked: StripeRequest[] = [];
let answerAs: StripeTransport = stripeStandIn;

/** Everything that left the Hub's own process or memory in any test. */
const seen: string[] = [];
const usedKeys = new Set<string>([WEBHOOK, TEST_WEBHOOK]);
const spies: Array<{ mockRestore: () => void }> = [];

type Caller = { role?: string; agent?: boolean; apiKey?: boolean; gateway?: string };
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
    if (caller.gateway) req.headers['x-agent-hub-gateway-caller'] = caller.gateway;
    next();
  });
  a.use(createBillingConnectionRoutes({ findProject } as never));
  return a;
}
const findProject = (id: string) => projects.find((p) => p.id === id) ?? null;
const project = (id = 'shop') => findProject(id)!;
const key = (projectId = 'shop') => ({ orgId: getActiveOrgId(), projectId });
const urlOf = (id = 'shop') => `/api/projects/${id}/billing/connection`;

async function call(
  method: 'get' | 'put' | 'delete' | 'post',
  url: string,
  body?: object,
  caller: Caller = {},
) {
  const res = await request(app(caller))[method](url).send(body);
  seen.push(res.text);
  return res;
}

type Variants = { hub?: StandInVariant; app?: StandInVariant; account?: string };
function keysOf(mode: StripeMode, { hub: h, app: a, account = 'Shop' }: Variants = {}) {
  const keys = {
    hubKey: standInKey(mode, 'hub', account, h),
    appKey: standInKey(mode, 'app', account, a),
  };
  usedKeys.add(keys.hubKey).add(keys.appKey);
  return keys;
}
const input = (
  mode: StripeMode,
  variants: Variants = {},
  over: Partial<ConnectStripeInput> = {},
): ConnectStripeInput => ({
  ...keysOf(mode, variants),
  ...{ levelsConfirmed: true, managedPayments: true },
  ...over,
});
const connect = (
  mode: StripeMode = 'live',
  variants: Variants = {},
  over: Partial<ConnectStripeInput> = {},
  id = 'shop',
  caller: Caller = {},
) => call('put', `${urlOf(id)}/${mode}`, input(mode, variants, over), caller);

const approvals = () =>
  getOrgsDb().prepare('SELECT * FROM approval_requests ORDER BY requested_at').all() as Array<
    Record<string, string>
  >;
async function answer(outcome: 'allowed' | 'denied') {
  const { id } = approvals().find((a) => a.status === 'pending')!;
  settleApprovalRequest(id, {
    status: outcome,
    resolution: outcome === 'allowed' ? 'allow_once' : 'deny',
    resolvedBy: 'owner-1',
  });
  await sweepWaitingApprovals();
}

let notices: Array<{ title: string; message: string; notifyUserIds: string[] }> = [];
let clock = 0;
const watch = (settle = true) =>
  createStripeConnectionWatch({
    findProject,
    projectViewers: () => ['viewer'],
    now: () => clock,
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null } as never],
    notify: async (event) => {
      if (!settle) return { settled: [] };
      seen.push(JSON.stringify(event));
      notices.push(event as never);
      return { settled: event.notifyUserIds as string[] };
    },
  });
/** One daily round, a day and a bit after the last. */
async function nextDay(variant?: Parameters<typeof become>[0], w = watch()) {
  clock += DAY + 60_000;
  if (variant) become(variant);
  await w.tick();
}
/** The keys behave like another variant from now on, as after a change in the Dashboard. */
function become(as: { hub?: StandInVariant; app?: StandInVariant }) {
  answerAs = (r) =>
    stripeStandIn({
      ...r,
      key: r.key.replace(/_(hub|app)_[a-z]+_/, (m, name: 'hub' | 'app') =>
        as[name] ? `_${name}_${as[name]}_` : m,
      ),
    });
}

beforeAll(() => {
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    spies.push(
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        seen.push(
          args
            .map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : String(a)))
            .join(' '),
        );
      }),
    );
  }
});
beforeEach(() => {
  hub = setUpEdgeHub();
  projects = [
    { id: 'shop', name: 'Shop', autonomy: autonomy(), agents: [] } as unknown as Project,
    { id: 'other', name: 'Other', autonomy: autonomy(), agents: [] } as unknown as Project,
    { id: 'plain', name: 'Plain', agents: [] } as unknown as Project,
  ];
  asked = [];
  notices = [];
  clock = Date.now();
  answerAs = stripeStandIn;
  setStripeTransport((r) => {
    asked.push(r);
    return answerAs(r);
  });
  initStripeConnections({
    projectName: ({ projectId }) => findProject(projectId)?.name ?? projectId,
  });
  initAlwaysAsk({ broadcast: (e) => void seen.push(JSON.stringify(e)), findProject });
  stopListening = initStripeChangeApproval();
});
afterEach(() => {
  // What is stored, apart from nothing: keys have to be encrypted there too.
  for (const table of ['stripe_connections', 'stripe_connection_requests', 'approval_requests']) {
    seen.push(JSON.stringify(getOrgsDb().prepare(`SELECT * FROM ${table}`).all()));
  }
  seen.push(JSON.stringify(getOrgsDb().prepare('SELECT * FROM stripe_connection_notices').all()));
  stopListening();
  hub.tearDown();
});
afterAll(() => spies.forEach((s) => s.mockRestore()));

describe('a project created without the option', () => {
  it('has none of the routes, its environments are untouched and nobody is asked', async () => {
    const body = input('live');
    for (const caller of [{}, { agent: true }]) {
      expect((await call('get', urlOf('plain'), undefined, caller)).status).toBe(404);
      expect((await call('put', `${urlOf('plain')}/live`, body, caller)).status).toBe(404);
      expect((await call('delete', `${urlOf('plain')}/live`, undefined, caller)).status).toBe(404);
      expect((await call('post', `${urlOf('plain')}/check`, undefined, caller)).status).toBe(404);
      const secret = `${urlOf('plain')}/live/webhook-secret`;
      expect((await call('put', secret, { secret: WEBHOOK }, caller)).status).toBe(404);
    }
    const env = { STRIPE_SECRET_KEY: 'sk_live_mine', A: '1' };
    expect(withTestStripe(project('plain'), env)).toBe(env);
    expect(asksPersonFor(project('plain'), PAYMENT_ACCOUNT_CHANGE)).toBe(false);
    expect(approvals()).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe('connecting', () => {
  it('shows the account as connected with Managed Payments active', async () => {
    runningApp('shop', 20001);
    expect((await call('get', urlOf())).body).toMatchObject({
      ...{ live: null, sandbox: null, request: null, canChange: true },
      webhookUrl: 'https://shop.example-apps.com/api/stripe/webhook',
    });
    const res = await connect('live', {}, { webhookSecret: WEBHOOK });
    expect(res.status).toBe(200);
    const wanted = {
      ...{ accountId: standInAccount('live', 'Shop'), accountFrom: 'stripe', state: 'working' },
      ...{ problems: [], hubKeyLast4: 'Shop', appKeyLast4: 'Shop', hasWebhookSecret: true },
      managedPayments: { state: 'active', from: 'person' },
      ...{ lastCheck: { result: 'working' }, sharedWith: [] },
    };
    expect(res.body).toMatchObject({ live: wanted, sandbox: null });
    expect((await call('get', urlOf())).body.live).toMatchObject(wanted);
    expect(stripeStatus(key(), 'live')).toMatchObject({
      connected: true,
      managedPayments: 'active',
    });
  });

  it('says that Stripe itself showed Managed Payments when a checkout used it', async () => {
    const res = await connect('live', { app: 'managed' });
    expect(res.body.live.managedPayments).toMatchObject({ state: 'active', from: 'stripe' });
  });

  it('asks Stripe with read requests for one object at most, and nothing else', async () => {
    await connect('live');
    await call('post', `${urlOf()}/check`);
    expect(asked.length).toBeGreaterThan(20);
    for (const r of asked) {
      expect(r.method).toBe('GET');
      expect(r.params.limit ?? 1).toBe(1);
      expect(r.idempotencyKey).toBeUndefined();
    }
    for (const at of ['/v1/payouts', '/v1/transfers', '/v2/money_management/payout_methods']) {
      expect(asked.filter((r) => r.path === at)).toHaveLength(2);
    }
  });

  it.each([
    ['hub', 'payouts', 'The Hub key has the permission "Payouts", which it must not have.'],
    ['hub', 'transfers', 'The Hub key has the permission "Transfers", which it must not have.'],
    ['app', 'payouts', 'The App key has the permission "Payouts", which it must not have.'],
    ['app', 'transfers', 'The App key has the permission "Transfers", which it must not have.'],
    ['hub', 'partial', 'The Hub key does not have the permission "Payment Disputes"'],
    ['app', 'partial', 'The App key does not have the permission "Customer Portal"'],
  ] as const)('refuses a %s key: %s', async (name, variant, text) => {
    const res = await connect('live', { [name]: variant });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('stripe_key_refused');
    expect(res.body.error).toContain(text);
    expect((await call('get', urlOf())).body.live).toBeNull();
  });

  it('refuses an app key that can read refunds, since it could then also make them', async () => {
    answerAs = (r) =>
      r.path === '/v1/refunds' ? Promise.resolve({ status: 200, body: {} }) : stripeStandIn(r);
    const res = await connect('live');
    expect(res.body.error).toBe(
      'The App key has the permission "Charges and Refunds", which it must not have.',
    );
  });

  it('refuses an app key that can read prices, and withholds one that was widened later', async () => {
    const withPrices: StripeTransport = (r) =>
      r.path === '/v1/prices' ? Promise.resolve({ status: 200, body: {} }) : stripeStandIn(r);
    answerAs = withPrices;
    const error = 'The App key has the permission "Prices", which it must not have.';
    expect((await connect('live')).body.error).toBe(error);
    answerAs = stripeStandIn;
    await connect('live');
    answerAs = withPrices;
    await nextDay();
    expect((await call('get', urlOf())).body.live.problems).toEqual([error]);
    const plan = { services: [{ env: { K: 'agent-hub-stripe-app-key' } }] } as never;
    expect(withStripeKeys(key(), plan).services[0]!.env.K).toBe('');
  });

  it('accepts an app key that reads products, which Checkout Sessions includes', async () => {
    const res = await askStripe({
      ...{ key: keysOf('live').appKey, method: 'GET', path: '/v1/products', params: {} },
    });
    expect(res.status).toBe(200);
    expect((await connect('live')).status).toBe(200);
  });

  it('names each permission the walkthrough lists when a key lacks it', async () => {
    answerAs = (r) => stripeStandIn({ ...r, path: '/nothing' });
    const res = await connect('live');
    for (const rows of Object.values(STRIPE_KEY_PERMISSIONS)) {
      for (const { permission } of rows) expect(res.body.error).toContain(`"${permission}"`);
    }
  });

  it.each([
    ['live', { hubKey: standInKey('sandbox', 'hub', 'Shop') }, /Hub key is a sandbox key/],
    ['live', { appKey: standInKey('sandbox', 'app', 'Shop') }, /App key is a sandbox key/],
    ['sandbox', { hubKey: standInKey('live', 'hub', 'Shop') }, /Hub key is a live key/],
    ['sandbox', { appKey: standInKey('live', 'app', 'Shop') }, /App key is a live key/],
    ['live', { hubKey: 'sk_live_every_thing' }, /not restricted/],
    ['live', { hubKey: 'sk_org_live_everything' }, /not restricted/],
    ['live', { appKey: 'pk_live_publishable' }, /publishable key/],
    ['live', { appKey: 'hunter2' }, /not a Stripe API key/],
    ['live', { appKey: standInKey('live', 'hub', 'Shop') }, /Both keys are the same/],
    ['live', { webhookSecret: 'rk_live_hub_ok_Shop' }, /not a webhook signing secret/],
    ['live', { levelsConfirmed: false }, /Confirm that you set the levels/],
    ['live', { managedPayments: false }, /Turn on Managed Payments/],
  ] as Array<[StripeMode, Partial<ConnectStripeInput>, RegExp]>)(
    'refuses for %s without asking Stripe: %o',
    async (mode, over, text) => {
      for (const v of Object.values(over)) if (typeof v === 'string') usedKeys.add(v);
      const res = await connect(mode, {}, over);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(text);
      expect(asked).toEqual([]);
      expect((await call('get', urlOf())).body[mode]).toBeNull();
    },
  );

  it('saves nothing when Stripe does not answer, and does not call the key broken', async () => {
    const res = await connect('live', { hub: 'silent' });
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'stripe_no_answer' });
    expect(res.body.error).toContain('nothing was saved');
    expect(getStripeConnection(key(), 'live')).toBeNull();
  });

  it('asks for the account ID when Stripe does not say it, and checks it', async () => {
    answerAs = async (r) => {
      const { status, body } = await stripeStandIn(r);
      return status === 403
        ? { status, body: { error: { message: 'This key lacks a required permission.' } } }
        : { status, body };
    };
    expect((await connect()).body.code).toBe('stripe_account_unknown');
    expect((await connect('live', {}, { accountId: 'shop' })).body.code).toBe('invalid_account_id');
    const res = await connect('live', {}, { accountId: 'acct_typed1' });
    expect(res.body.live).toMatchObject({ accountId: 'acct_typed1', accountFrom: 'person' });
  });

  it('refuses two keys of different accounts', async () => {
    const other = keysOf('live', { account: 'Elsewhere' });
    const res = await connect('live', {}, { appKey: other.appKey });
    expect(res.body).toMatchObject({ code: 'stripe_accounts_differ' });
  });

  it('does not store keys for a project that was deleted while Stripe answered', async () => {
    const result = await connectStripe({
      ...{ project: project(), mode: 'live', input: input('live'), userId: 'u1' },
      stillThere: () => false,
    });
    expect(result).toMatchObject({ ok: false, code: 'no_such_project' });
    expect(getStripeConnection(key(), 'live')).toBeNull();
  });

  it('needs the Admin role, for a change and for a check', async () => {
    const user = { role: 'User' };
    expect((await connect('live', {}, {}, 'shop', user)).status).toBe(403);
    expect((await call('delete', `${urlOf()}/live`, undefined, user)).status).toBe(403);
    expect((await call('post', `${urlOf()}/check`, undefined, user)).status).toBe(403);
    expect((await call('get', urlOf(), undefined, user)).body.canChange).toBe(false);
  });
});

describe('an account another project uses', () => {
  it('needs a confirmation that names it and says what the keys can read', async () => {
    await connect('live');
    const refused = await connect('live', {}, {}, 'other');
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'stripe_account_shared',
      sharedWith: [{ id: 'shop', name: 'Shop' }],
    });
    expect(refused.body.error).toMatch(/used by Shop.*read the customers and subscriptions of the/);
    expect((await call('get', urlOf('other'))).body.live).toBeNull();
    const wrong = await connect('live', {}, { confirmSharedWith: ['plain'] }, 'other');
    expect(wrong.body.code).toBe('stripe_account_shared');
    const res = await connect('live', {}, { confirmSharedWith: ['shop'] }, 'other');
    expect(res.status).toBe(200);
    expect(res.body.live.sharedWith).toEqual(['Shop']);
    expect((await call('get', urlOf())).body.live.sharedWith).toEqual(['Other']);
  });

  it('is found by the account, not by comparing keys', async () => {
    await connect('live');
    // Other keys of the same account.
    const res = await connect('live', { app: 'managed', hub: 'managed' }, {}, 'other');
    expect(res.body.code).toBe('stripe_account_shared');
  });

  it('does not name a project of another organization', async () => {
    await connect('live', {}, {}, 'other');
    getOrgsDb().prepare("UPDATE stripe_connections SET org_id = 'elsewhere'").run();
    const res = await connect('live');
    expect(res.body.error).toContain('a project in another organization of this Hub');
    expect(JSON.stringify(res.body)).not.toMatch(/Other|"other"|elsewhere/);
  });
});

describe('replacing and disconnecting', () => {
  it('uses the new keys at once, and keeps the signing secret of the same account', async () => {
    await connect('live', {}, { webhookSecret: WEBHOOK });
    await connect('live', { app: 'managed', hub: 'managed' });
    const { appKey } = keysOf('live', { app: 'managed' });
    expect(readStripeKeys(key(), 'live')).toMatchObject({ app: appKey, webhook: WEBHOOK });
    await connect('live', { account: 'Moved' });
    expect(readStripeKeys(key(), 'live')!.webhook).toBeNull();
  });

  it('keeps the old keys when the new ones are refused', async () => {
    await connect('live');
    const before = readStripeKeys(key(), 'live');
    expect((await connect('live', { hub: 'payouts' })).status).toBe(409);
    expect(readStripeKeys(key(), 'live')).toEqual(before);
  });

  it('stores, replaces and removes the signing secret alone', async () => {
    const url = `${urlOf()}/live/webhook-secret`;
    expect((await call('put', url, { secret: WEBHOOK })).status).toBe(404);
    await connect('live');
    expect((await call('put', url, { secret: 'nonsense' })).status).toBe(400);
    expect((await call('put', url, { secret: WEBHOOK })).body.live.hasWebhookSecret).toBe(true);
    const agent = await call('put', url, { secret: null }, { agent: true });
    expect(agent.body.code).toBe('person_required');
    expect((await call('put', url, { secret: null })).body.live.hasWebhookSecret).toBe(false);
  });

  /** Sends keys whose check hangs until `finish` is called. */
  function hanging(account: string) {
    let finish = () => {};
    const held = new Promise<void>((r) => (finish = r));
    const own = keysOf('live', { account });
    const before = answerAs;
    answerAs = async (r) => {
      if (r.key === own.hubKey || r.key === own.appKey) await held;
      return before(r);
    };
    const sent = connectStripe({
      ...{ project: project(), mode: 'live', userId: 'u1' },
      input: input('live', { account }),
    });
    return async () => {
      finish();
      return sent;
    };
  }
  const late = { ok: false, code: 'stripe_changed_meanwhile' };

  it('does not connect again what was disconnected while the new keys were checked', async () => {
    await connect('live');
    const finish = hanging('Late');
    await call('delete', `${urlOf()}/live`);
    expect(await finish()).toMatchObject(late);
    expect(getStripeConnection(key(), 'live')).toBeNull();
  });

  it('does not overwrite keys that were saved while it was checking others', async () => {
    await connect('live');
    const finish = hanging('Late');
    await connect('live', { account: 'Newer' });
    expect(await finish()).toMatchObject(late);
    expect(getStripeConnection(key(), 'live')!.accountId).toBe('acct_liveNewer');
    // Of two first connects at once, the one that is saved first stays.
    await call('delete', `${urlOf()}/live`);
    const [first, second] = [hanging('First'), hanging('Second')];
    expect(await second()).toEqual({ ok: true });
    expect(await first()).toMatchObject(late);
    expect(getStripeConnection(key(), 'live')!.accountId).toBe('acct_liveSecond');
  });

  it('notices a connection that came and went while it was checking', async () => {
    const finish = hanging('Late');
    await connect('live');
    await call('delete', `${urlOf()}/live`);
    expect(await finish()).toMatchObject(late);
    expect(getStripeConnection(key(), 'live')).toBeNull();
    // The other mode is a connection of its own.
    const again = hanging('Late');
    await connect('sandbox');
    expect(await again()).toEqual({ ok: true });
  });

  it('deletes both keys, and everything when the project is deleted', async () => {
    await connect('live');
    await connect('sandbox');
    expect((await call('delete', `${urlOf()}/live`)).body).toMatchObject({ live: null });
    expect((await call('delete', `${urlOf()}/live`)).status).toBe(404);
    expect((await call('delete', `${urlOf()}/other`)).status).toBe(404);
    expect(getStripeConnection(key(), 'sandbox')).not.toBeNull();
    forgetStripe(key());
    expect(getStripeConnection(key(), 'sandbox')).toBeNull();
  });
});

describe('an agent', () => {
  const agent = { agent: true };

  it('cannot connect: a person is asked, and its keys are not even looked at', async () => {
    const res = await connect('live', {}, {}, 'shop', agent);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      live: null,
      request: { action: 'connect', mode: 'live', state: 'waiting' },
    });
    expect(asked).toEqual([]);
    expect(approvals()[0]).toMatchObject({
      ...{ ask_kind: PAYMENT_ACCOUNT_CHANGE, status: 'pending', user_id: 'owner-1' },
      ...{ action: 'connect the live Stripe account', target: 'of Shop' },
    });
    await answer('allowed');
    const after = (await call('get', urlOf())).body;
    expect(after).toMatchObject({ live: null, request: { state: 'allowed' } });
    expect(after.request.detail).toContain('keys still have to be entered');
    expect((await connect('live')).body.request.state).toBe('done');
  });

  it('cannot disconnect before a person allows it', async () => {
    await connect('live');
    const ask = () => call('delete', `${urlOf()}/live`, undefined, agent);
    expect((await ask()).status).toBe(202);
    expect((await ask()).status).toBe(202);
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]!.details).toMatch(/An agent wants to disconnect.*acct_liveShop of Shop/);
    await answer('denied');
    expect((await call('get', urlOf())).body).toMatchObject({
      live: { state: 'working' },
      request: { state: 'denied', detail: 'A person said no.' },
    });
    await ask();
    await answer('allowed');
    expect((await call('get', urlOf())).body).toMatchObject({
      live: null,
      request: { state: 'done' },
    });
  });

  it('cannot replace, and only one change waits at a time', async () => {
    await connect('live');
    const res = await connect('live', { account: 'Mine' }, {}, 'shop', agent);
    expect(res.body.request).toMatchObject({ action: 'replace', state: 'waiting' });
    const second = await call('delete', `${urlOf()}/live`, undefined, agent);
    expect(second.body.code).toBe('stripe_change_waiting');
    // A person disconnects instead of entering keys.
    await call('delete', `${urlOf()}/live`);
    expect(approvals()[0]!.status).toBe('cancelled');
    expect((await call('get', urlOf())).body.request.state).toBe('failed');
  });

  it.each([
    ['the global key or a session', agent],
    ["a person's key through an old desktop app", { apiKey: true }],
    [
      "a person's key that the desktop gateway says an agent used",
      { apiKey: true, gateway: 'agent' },
    ],
  ])('is whoever calls with %s', async (_, caller) => {
    expect((await connect('live', {}, {}, 'shop', caller)).status).toBe(202);
  });

  it("is not a person's own window of the desktop app", async () => {
    const window = { apiKey: true, gateway: 'person' };
    expect((await connect('live', {}, {}, 'shop', window)).status).toBe(200);
  });

  it('is still held when the kind was taken off the list, and refused with the option off', async () => {
    await connect('live');
    project().autonomy = withAlwaysAsk(project().autonomy!, []);
    expect(asksPersonFor(project(), PAYMENT_ACCOUNT_CHANGE)).toBe(false);
    expect((await call('delete', `${urlOf()}/live`, undefined, agent)).status).toBe(202);
    expect(getStripeConnection(key(), 'live')).not.toBeNull();
    project().autonomy = autonomy({ enabled: false });
    const off = await call('delete', `${urlOf()}/live`, undefined, agent);
    expect(off.body.code).toBe('person_required');
    expect(getStripeConnection(key(), 'live')).not.toBeNull();
  });
});

describe('the daily check', () => {
  it('tells the owner once that a key stopped working, and once that it works again', async () => {
    await connect('live');
    await nextDay();
    expect(notices).toEqual([]);
    const w = watch();
    await nextDay({ app: 'gone' }, w);
    await nextDay(undefined, w);
    await nextDay(undefined, w);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      title: 'Shop: a Stripe key stopped working',
      notifyUserIds: ['owner-1'],
    });
    expect(notices[0]!.message).toContain('does not accept the App key');
    expect((await call('get', urlOf())).body.live).toMatchObject({ state: 'broken' });
    await nextDay({ app: 'ok' }, w);
    await nextDay(undefined, w);
    expect(notices.map((n) => n.title).slice(1)).toEqual(['Shop: the Stripe keys work again']);
  });

  it('tells the owner once that Managed Payments is off, and when it is back', async () => {
    await connect('live');
    await nextDay({ app: 'unmanaged' });
    await nextDay();
    expect(notices.map((n) => n.title)).toEqual(['Shop: Managed Payments is turned off']);
    expect((await call('get', urlOf())).body.live).toMatchObject({
      ...{ state: 'working', managedPayments: { state: 'off', from: 'stripe' } },
    });
    await nextDay({ app: 'managed' });
    expect(notices.map((n) => n.title).slice(1)).toEqual([
      'Shop: Managed Payments is active again',
    ]);
  });

  it('does not take a checkout from before the connection, or without the field, as off', async () => {
    await connect('live');
    answerAs = async (r) => {
      const res = await stripeStandIn(r);
      if (r.path !== '/v1/checkout/sessions') return res;
      const created = Math.floor(Date.now() / 1000) - (asked.length % 2 ? 0 : DAY);
      return { status: 200, body: { data: [{ created, managed_payments: null }] } };
    };
    await nextDay();
    answerAs = async (r) => {
      const res = await stripeStandIn(r);
      if (r.path !== '/v1/checkout/sessions') return res;
      return {
        status: 200,
        body: { data: [{ created: 1, managed_payments: { enabled: false } }] },
      };
    };
    await nextDay();
    expect(notices).toEqual([]);
    expect(stripeStatus(key(), 'live')).toMatchObject({ managedPayments: 'active' });
  });

  it('keeps an outage apart from a broken key: no notice, no change, an earlier next try', async () => {
    await connect('live');
    await nextDay({ hub: 'silent', app: 'silent' });
    expect(notices).toEqual([]);
    const c = getStripeConnection(key(), 'live')!;
    expect(c).toMatchObject({ state: 'working', checkResult: 'unknown' });
    expect(c.nextCheckAt - clock).toBe(60 * 60_000);
    expect(stripeFor(key(), 'live').ok).toBe(true);
    // Nor does it end a fault or announce it again.
    await nextDay({ hub: 'gone' });
    await nextDay({ hub: 'silent' });
    expect(getStripeConnection(key(), 'live')).toMatchObject({ state: 'broken' });
    await nextDay({ hub: 'gone' });
    expect(notices).toHaveLength(1);
  });

  it.each([
    [429, {}],
    [500, {}],
    [403, { error: { message: 'Request blocked by an access policy.' } }],
  ])('takes %i as no answer', async (status, body) => {
    answerAs = async () => ({ status, body });
    const check = await checkKeys({ hub: 'rk_live_hub_ok_x', app: 'rk_live_app_ok_x' });
    expect(check).toMatchObject({ result: 'unknown', problems: [] });
  });

  /** One path answers this, the rest as always. */
  const answerAt = (at: string, status: number, error: object) => {
    answerAs = (r) =>
      r.path === at ? Promise.resolve({ status, body: { error } }) : stripeStandIn(r);
  };

  it('knows a product the account lacks by the documented code, and only where it can lack it', async () => {
    const code = { code: 'capability_not_active', message: 'Missing capabilities.' };
    answerAt('/v1/issuing/cards', 400, code);
    expect((await connect('live')).status).toBe(200);
    // Every account has payouts.
    answerAt('/v1/payouts', 400, code);
    expect((await connect('live')).body.code).toBe('stripe_no_answer');
  });

  it.each([
    [400, { message: 'Received unknown parameter: limit' }],
    [404, { code: 'resource_missing', message: 'Unrecognized request URL' }],
  ])('refuses a key while a forbidden permission answers any other %i', async (status, error) => {
    answerAt('/v1/issuing/cards', status, error);
    const res = await connect('live');
    expect(res.status).toBe(502);
    expect(res.body.error).toContain(`answered ${status} when asked about Issuing Cards`);
    expect(getStripeConnection(key(), 'live')).toBeNull();
  });

  const TREASURY = ['outbound_payments', 'outbound_transfers', 'credit_reversals'];
  it.each(TREASURY.flatMap((kind) => [404, 400, 200].map((status) => [kind, status] as const)))(
    'refuses a key with Treasury %s that cannot read financial accounts (answer %i)',
    async (kind, status) => {
      const at = `/v1/treasury/${kind}`;
      const error =
        status === 404
          ? { code: 'resource_missing', message: 'No such financial_account.' }
          : { message: 'Received unknown parameter.' };
      answerAs = (r) =>
        r.path === at && r.key.includes('_app_')
          ? Promise.resolve({ status, body: status === 200 ? { data: [] } : { error } })
          : stripeStandIn(r);
      const res = await connect('live');
      // The permission beside it was denied, which says nothing about this one.
      expect(asked.some((r) => r.path === '/v1/treasury/financial_accounts')).toBe(true);
      expect(asked.find((r) => r.path === at)!.params).toHaveProperty('financial_account');
      expect(res.status).toBe(status === 400 ? 502 : 409);
      const name = kind.replace('_', ' ').replace(/\b./g, (c) => c.toUpperCase());
      expect(res.body.error).toContain(`Treasury ${name}`);
      expect(getStripeConnection(key(), 'live')).toBeNull();
    },
  );

  it.each([
    ['/v1/treasury/outbound_payments', 'Treasury Outbound Payments'],
    ['/v2/money_management/received_debits', 'Received Debits'],
    ['/v1/issuing/funding_obligations', 'Issuing Funding Obligations'],
    ['/v1/application_fees', 'Application Fees'],
  ])('withholds an app key that got %s after it was connected', async (at, name) => {
    await connect('live');
    // The Treasury lists are asked about an account that does not exist.
    const granted = at.startsWith('/v1/treasury/')
      ? { status: 404, body: { error: { code: 'resource_missing', message: 'No such account.' } } }
      : { status: 200, body: { data: [] } };
    answerAs = (r) => (r.path === at ? Promise.resolve(granted) : stripeStandIn(r));
    await nextDay();
    expect(stripeStatus(key(), 'live')).toMatchObject({
      problems: expect.arrayContaining([
        `The App key has the permission "${name}", which it must not have.`,
      ]),
    });
    const plan = { services: [{ env: { K: 'agent-hub-stripe-app-key' } }] } as never;
    expect(withStripeKeys(key(), plan).services[0]!.env.K).toBe('');
  });

  it('keeps a fault while its own question gets no answer, whatever else is found', async () => {
    await connect('live');
    const plan = { services: [{ env: { K: 'agent-hub-stripe-app-key' } }] } as never;
    const given = () => withStripeKeys(key(), plan).services[0]!.env.K;
    await nextDay({ app: 'payouts' });
    expect(given()).toBe('');
    // The Hub key is refused while the app key gets no answer.
    await nextDay({ hub: 'gone', app: 'silent' });
    const problems = () => getStripeConnection(key(), 'live')!.problems;
    expect(problems()).toEqual([
      { key: 'hub', what: 'refused' },
      { key: 'app', what: 'forbidden', permission: 'Payouts' },
    ]);
    expect(given()).toBe('');
    // A refused key says nothing about its permissions either.
    await nextDay({ hub: 'ok', app: 'gone' });
    expect(problems()).toContainEqual({ key: 'app', what: 'forbidden', permission: 'Payouts' });
    await nextDay({ hub: 'ok', app: 'ok' });
    expect(problems()).toEqual([]);
    expect(given()).not.toBe('');
    expect(notices).toHaveLength(2);
  });

  it('runs while the project is paused or turned off, and not in a second Hub', async () => {
    await connect('live');
    for (const over of [{ paused: true }, { enabled: false }]) {
      project().autonomy = autonomy(over);
      const before = asked.length;
      await nextDay();
      expect(asked.length).toBeGreaterThan(before);
    }
    expect(HUB_JOBS['stripe-connections'].secondHub).toBe('live-only');
  });

  it('sends a notice again until it is in the inbox', async () => {
    await connect('live');
    await nextDay({ hub: 'gone' }, watch(false));
    expect(notices).toEqual([]);
    await watch().tick();
    await watch().tick();
    expect(notices).toHaveLength(1);
  });

  it('writes nothing about keys that were replaced while it asked', async () => {
    await connect('live');
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    answerAs = async (r) => {
      await held;
      return stripeStandIn({ ...r, key: standInKey('live', 'hub', 'Shop', 'gone') });
    };
    const check = checkStripeConnection(key(), 'live');
    answerAs = stripeStandIn;
    await connect('live', { app: 'managed', hub: 'managed' });
    release();
    await check;
    expect(getStripeConnection(key(), 'live')).toMatchObject({ state: 'working', notified: [] });
  });

  it('does not tell about a sandbox that is meant to use ordinary Checkout', async () => {
    const res = await connect('sandbox', {}, { managedPayments: false });
    expect(res.body.sandbox.managedPayments).toMatchObject({ state: 'off', from: 'person' });
    // Its first checkout, seen by the daily check.
    await nextDay({ app: 'unmanaged' });
    expect(notices).toEqual([]);
    const { sandbox } = (await call('get', urlOf())).body;
    expect(sandbox.managedPayments).toMatchObject({
      expected: false,
      state: 'off',
      from: 'stripe',
    });
    expect(connectionBadge(sandbox)).toEqual({ label: 'Connected', tone: 'ok' });
  });
});

describe('environments', () => {
  const secretsOf = (mode: StripeMode) => readStripeKeys(key(), mode)!;
  async function both() {
    await connect('live', {}, { webhookSecret: WEBHOOK });
    await connect('sandbox', {}, { webhookSecret: TEST_WEBHOOK, managedPayments: false });
  }
  const planWith = (env: Record<string, string>) =>
    planProductionApp(
      { services: { web: { environment: env } } },
      { size: 'small', service: 'web', port: 3000, health: '/', healthTimeoutMs: 1000 },
      { web: { image: 'a/b:1', volumes: [], hasHealthcheck: false } },
    );

  it('production gets the live app key alone, and only when its host starts it', async () => {
    await both();
    const build = withStripePlaceholders(key(), { A: '1', COPIED: secretsOf('sandbox').app });
    expect(build).toEqual({
      ...{ A: '1', STRIPE_MANAGED_PAYMENTS: 'on' },
      STRIPE_SECRET_KEY: 'agent-hub-stripe-app-key',
      STRIPE_WEBHOOK_SECRET: 'agent-hub-stripe-webhook-secret',
    });
    const plan = planWith(build);
    const env = withStripeKeys(key(), plan).services[0]!.env;
    expect(env).toEqual({
      ...{ A: '1', STRIPE_MANAGED_PAYMENTS: 'on' },
      ...{ STRIPE_SECRET_KEY: secretsOf('live').app, STRIPE_WEBHOOK_SECRET: WEBHOOK },
    });
    for (const secret of [...Object.values(secretsOf('sandbox')), secretsOf('live').hub]) {
      expect(JSON.stringify(env)).not.toContain(secret);
    }
    expect(stripeSecretsToMask(key())).toEqual([secretsOf('live').app, WEBHOOK]);
  });

  it('a test environment gets the sandbox app key alone, whatever it copied', async () => {
    await both();
    const env = withTestStripe(project(), {
      ...{ A: '1', STRIPE_SECRET_KEY: secretsOf('live').app, OTHER: secretsOf('live').hub },
      ...{ FULL: 'sk_live_copied', URL: `https://x/?k=${WEBHOOK}` },
      STRIPE_WEBHOOK_SECRET: WEBHOOK,
    });
    expect(env).toEqual({
      ...{ A: '1', STRIPE_MANAGED_PAYMENTS: 'off', STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK },
      STRIPE_SECRET_KEY: secretsOf('sandbox').app,
    });
    // What its containers print is masked by these, and by nothing else of the three.
    expect(secretValuesFromEnv(env).sort()).toEqual(
      [secretsOf('sandbox').app, TEST_WEBHOOK].sort(),
    );
  });

  it('a test environment without a sandbox gets no key, and never the live one', async () => {
    await connect('live', {}, { webhookSecret: WEBHOOK });
    const copied = { A: '1', STRIPE_SECRET_KEY: secretsOf('live').app };
    expect(withTestStripe(project(), copied)).toEqual({ A: '1' });
  });

  it('production without a live account gets no sandbox key', async () => {
    await connect('sandbox');
    const copied = { A: '1', STRIPE_SECRET_KEY: secretsOf('sandbox').app };
    expect(withStripePlaceholders(key(), copied)).toEqual({ A: '1' });
  });

  it('an app started after a disconnect, or with a key that was widened, gets an empty one', async () => {
    await both();
    const plan = planWith(withStripePlaceholders(key(), {}));
    await nextDay({ app: 'payouts' });
    expect(withStripeKeys(key(), plan).services[0]!.env.STRIPE_SECRET_KEY).toBe('');
    answerAs = stripeStandIn;
    await connect('live');
    expect(withStripeKeys(key(), plan).services[0]!.env.STRIPE_SECRET_KEY).not.toBe('');
    await call('delete', `${urlOf()}/live`);
    expect(withStripeKeys(key(), plan).services[0]!.env).toMatchObject({
      ...{ STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' },
    });
  });

  it('no child process may inherit a Stripe setting of the Hub', () => {
    expect(Object.keys(CHILD_MAY_INHERIT).filter((name) => /stripe|billing/i.test(name))).toEqual(
      [],
    );
  });
});

describe('the client other modules get', () => {
  it('exists only for a connected account whose Hub key is in order', async () => {
    expect(stripeFor(key(), 'live')).toMatchObject({ ok: false });
    await connect('live');
    const got = stripeFor(key(), 'live');
    expect(got).toMatchObject({ ok: true, accountId: 'acct_liveShop' });
    expect(stripeFor(key(), 'sandbox').ok).toBe(false);
    expect(JSON.stringify(got)).not.toContain('rk_');
    await nextDay({ hub: 'payouts' });
    expect(stripeFor(key(), 'live')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Payouts'),
    });
  });

  it('writes products and prices and nothing else', async () => {
    const { hubKey } = keysOf('live');
    const stripe = hubStripe(hubKey);
    answerAs = async () => ({ status: 200, body: { id: 'price_1' } });
    await stripe.write('prices', null, { recurring: { interval: 'month' } }, 'idem');
    expect(asked[0]).toMatchObject({
      ...{ method: 'POST', path: '/v1/prices', idempotencyKey: 'idem' },
    });
    await expect(stripe.write('refunds' as never, null, {}, 'i')).rejects.toThrow(
      'does not change',
    );
    await expect(stripe.read('payouts' as never, null)).rejects.toThrow('does not read');
    expect(asked).toHaveLength(1);
  });

  it('reports a key without Write at the first write, until the keys are entered again', async () => {
    await connect('live');
    const got = stripeFor(key(), 'live');
    if (!got.ok) throw new Error(got.reason);
    // The stand-in refuses every write, as Stripe does for a key with Read.
    for (const idem of ['i', 'j']) {
      const refused = got.stripe.write('products', null, { name: 'Pro' }, idem);
      await expect(refused).rejects.toBeInstanceOf(StripeRefusedError);
    }
    const { live } = (await call('get', urlOf())).body;
    expect(live).toMatchObject({ state: 'broken' });
    expect(live.problems).toEqual([expect.stringContaining('not have Write on "Products"')]);
    // A daily check can read products, which proves nothing about Write.
    await nextDay();
    expect(stripeFor(key(), 'live').ok).toBe(false);
    expect(notices).toHaveLength(1);
    await connect('live');
    expect(stripeFor(key(), 'live').ok).toBe(true);
  });

  it('is not confirmed for writing until a real write went through, for these keys', async () => {
    const waiting = async () =>
      (await call('get', urlOf())).body.live.unconfirmedWrites.map(
        (w: { permission: string }) => w.permission,
      );
    await connect('live');
    await nextDay();
    const app = ['Checkout Sessions', 'Customer Portal'];
    expect(await waiting()).toEqual(['Products', 'Prices', ...app]);
    const got = stripeFor(key(), 'live');
    if (!got.ok) throw new Error(got.reason);
    answerAs = async () => ({ status: 200, body: { id: 'prod_1' } });
    expect(await got.stripe.write('products', null, { name: 'Pro' }, 'i')).toEqual({
      id: 'prod_1',
    });
    expect(await waiting()).toEqual(['Prices', ...app]);
    answerAs = async () => ({ status: 400, body: { error: { message: 'No currency.' } } });
    await expect(got.stripe.write('prices', null, {}, 'j')).rejects.toThrow('No currency');
    expect(await waiting()).toEqual(['Prices', ...app]);
    answerAs = stripeStandIn;
    await connect('live');
    expect(await waiting()).toEqual(['Products', 'Prices', ...app]);
    // The client of the keys before says nothing about the new ones.
    answerAs = async () => ({ status: 200, body: { id: 'prod_2' } });
    await got.stripe.write('products', null, { name: 'Pro' }, 'k');
    expect(await waiting()).toContain('Products');
  });

  it('takes a write refused for another reason as no fault of the key', async () => {
    await connect('live');
    const got = stripeFor(key(), 'live');
    if (!got.ok) throw new Error(got.reason);
    answerAs = async () => ({ status: 403, body: { error: { message: 'Blocked address.' } } });
    await expect(got.stripe.write('prices', null, {}, 'i')).rejects.toThrow('Blocked');
    expect(getStripeConnection(key(), 'live')!.state).toBe('working');
  });

  it('keeps a refusal, an outage and keys in the words of Stripe apart', async () => {
    const { hubKey } = keysOf('live');
    const stripe = hubStripe(hubKey);
    answerAs = async () => ({
      status: 403,
      body: { error: { message: `The provided key '${hubKey}' does not have it.` } },
    });
    const refused = await stripe.read('products', null).catch((e) => e);
    expect(refused).toBeInstanceOf(StripeRefusedError);
    expect(refused).toMatchObject({
      keyProblem: true,
      message: "The provided key '[key]' does not have it.",
    });
    answerAs = async () => {
      throw new Error(`socket closed for ${hubKey}`);
    };
    const silent: Error = await stripe.read('products', null).then(
      () => new Error('it answered'),
      (e) => e,
    );
    expect(silent).toBeInstanceOf(StripeUnreachableError);
    expect(String(silent.stack)).not.toContain(hubKey);
  });

  it('encodes nested parameters as the v1 API reads them', () => {
    const encoded = encodeParams({ a: 1, b: { c: [true, 'x y'] }, d: undefined });
    expect(decodeURIComponent(encoded)).toBe('a=1&b[c][0]=true&b[c][1]=x+y');
  });
});

it('has never asked the real Stripe: a request without a stand-in is stopped', async () => {
  setStripeTransport(stripeStandIn)();
  await expect(
    askStripe({ key: 'rk_test_none', method: 'GET', path: '/v1/balance', params: {} }),
  ).rejects.toThrow(/live deployment|network/i);
});

it('no key is in anything that was answered, logged, asked, notified or stored', () => {
  expect(seen.length).toBeGreaterThan(200);
  expect(usedKeys.size).toBeGreaterThan(10);
  const all = seen.join('\n');
  for (const secret of usedKeys) expect(all.includes(secret), secret).toBe(false);
});
