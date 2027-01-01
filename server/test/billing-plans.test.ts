/**
 * Plans and prices from the routes to Stripe and to the app, with a stand-in for Stripe.
 * Nothing here calls Stripe.
 */
import './setup.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initAlwaysAsk, sweepWaitingApprovals } from '../always-ask.js';
import { PLAN_CHANGE, asksPersonFor, withAlwaysAsk } from '../always-ask-kinds.js';
import { listUntoldWaiting, settleApprovalRequest } from '../approvals-store.js';
import { initPlanCatalog } from '../billing/plan-apply.js';
import {
  PLANS_PLACEHOLDER,
  appPlans,
  forgetPlans,
  planOfPrice,
  withPlansPlaceholder,
  withProductionPlans,
  withTestPlans,
} from '../billing/plan-catalog.js';
import { listPlans, listPrices } from '../billing/plan-catalog-store.js';
import { createPlanReconciler, reconcilePlans } from '../billing/plan-reconcile.js';
import { initPlanChangeApproval } from '../billing/price-change.js';
import {
  setStripeTransport,
  type StripeRequest,
  type StripeTransport,
} from '../billing/stripe-client.js';
import { disconnectStripe, readBillingConnection } from '../billing/stripe-connection.js';
import { createStripeConnectionWatch } from '../billing/stripe-connection-watch.js';
import { onStripeNotice, saveStripeConnection } from '../billing/stripe-connection-store.js';
import { currentDbHandle, getDb, getStmts } from '../db.js';
import { HUB_JOBS } from '../hub-jobs.js';
import { createMembership } from '../memberships-store.js';
import { buildReport } from '../operations-report-content.js';
import { getActiveOrgId, getOrgsDb, setActiveOrgId } from '../orgs.js';
import type { ProductionAppPlan } from '../preview/production-app-plan.js';
import { patchInstance, savePlan } from '../preview/production-environment-store.js';
import { getQueuedDeploy, unqueueDeploy } from '../preview/production-release-store.js';
import {
  emptyStripeStandIn,
  standInAccount,
  standInKey,
  standInObjects,
  standInSubscribers,
  stripeStandIn,
  type StandInVariant,
} from '../preview-fixture/stripe-stand-in.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import { readSetupStatus } from '../project-setup-status.js';
import createBillingPlansRoutes from '../routes/billing-plans.js';
import { readEvidenceLog } from '../security-evidence-log.js';
import { createUser } from '../users-store.js';
import type { Project } from '../types.js';
import { autonomy, PAUSED } from './autonomy.js';
import { runningApp, setUpEdgeHub } from './production-edge.js';
import type { StripeMode } from '../../shared/utils/billingConnection.js';
import type {
  BillingPlansResponse,
  PlanChangeWire,
  PlanWire,
} from '../../shared/utils/billingPlans.js';

const DAY = 24 * 60 * 60_000;
let projects: Project[];
let hub: ReturnType<typeof setUpEdgeHub>;
let stopListening: () => void;
let asked: StripeRequest[];
let answerAs: StripeTransport;

const findProject = (id: string) => projects.find((p) => p.id === id) ?? null;
const project = (id = 'shop') => findProject(id)!;
const key = (projectId = 'shop') => ({ orgId: getActiveOrgId(), projectId });
const urlOf = (id = 'shop') => `/api/projects/${id}/billing/plans`;

type Caller = 'person' | 'product_owner' | 'dev' | 'script' | 'user' | 'old_gateway';
function app(caller: Caller) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { authRole: caller === 'user' ? 'User' : 'Admin', authUserId: 'owner-1' });
    if (caller === 'product_owner' || caller === 'dev') {
      Object.assign(req, { authViaSpawnKey: true, authViaUserApiKey: true });
      req.headers['x-agent-hub-session-id'] = `s-${caller}`;
    }
    if (caller === 'script' || caller === 'old_gateway') {
      Object.assign(req, { authViaUserApiKey: true });
    }
    next();
  });
  a.use(createBillingPlansRoutes({ findProject, broadcast: () => {} } as never));
  return a;
}
const put = (body: object, caller: Caller = 'person', id = 'shop') =>
  request(app(caller)).put(urlOf(id)).send(body);
const read = async (id = 'shop'): Promise<BillingPlansResponse> =>
  (await request(app('person')).get(urlOf(id))).body;
const only = async (): Promise<PlanWire> => (await read()).plans[0]!;
const newest = async (): Promise<PlanChangeWire> => (await read()).changes[0]!;

const LIMITS = { lowest: 15, highest: 30, step: 5, everyDays: 30 };
const TEAM = {
  ...{ name: 'Team', billing: 'month', price: 20, currency: 'usd', trialDays: 14 },
  ...{ taxCode: 'txcd_10103001', limits: LIMITS },
};
async function addTeam(over: object = {}): Promise<PlanWire> {
  const res = await put({ action: 'save', plan: { ...TEAM, ...over } });
  expect(res.body.error).toBeUndefined();
  expect(res.status).toBe(200);
  return res.body.plans.at(-1);
}
const price = (planId: string, value: number, over: object = {}) => ({
  ...{ action: 'save', planId, plan: { price: value }, reason: 'Nobody leaves over the price.' },
  ...over,
});

function connect(mode: StripeMode, variant: StandInVariant = 'ok', account = 'Shop', id = 'shop') {
  const now = Date.now();
  saveStripeConnection({
    ...{ ...key(id), mode, accountId: standInAccount(mode, account), accountFrom: 'stripe' },
    ...{ hubKey: standInKey(mode, 'hub', account, variant), webhookSecret: null },
    ...{ appKey: standInKey(mode, 'app', account), managedExpected: true },
    ...{ managedState: 'active', managedFrom: 'person', managedAt: now, connectedBy: 'owner-1' },
    ...{ now, nextCheckAt: now + DAY },
  });
}
const writes = () => asked.filter((r) => r.method === 'POST');
const made = (path: string) => writes().filter((r) => r.path === path);
const prices = () => standInObjects('/v1/prices');
const notices = () =>
  getOrgsDb().prepare('SELECT title, body FROM stripe_connection_notices').all() as Array<{
    title: string;
    body: string;
  }>;
const approvals = () =>
  getOrgsDb().prepare('SELECT * FROM approval_requests ORDER BY rowid').all() as Array<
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
  await reconcilePlans(project(), key());
}
/** Later, on the clock of the Hub's own round. */
const later = (ms: number) => reconcilePlans(project(), key(), () => Date.now() + ms);
const priceChangedLongAgo = () =>
  getOrgsDb().prepare('UPDATE billing_plans SET price_changed_at = 1').run();

function servicePlan(env: Record<string, string>): ProductionAppPlan {
  return {
    ...{ size: 'small', service: 'app', port: 80, health: '/', healthTimeoutMs: 1000 },
    services: [
      {
        ...{ name: 'app', image: 'app', env, memoryPaths: [], needs: [], oneShot: false },
        limits: { cpus: 0.5, memoryMb: 256, diskMb: 512 },
      } as never,
    ],
    ephemeral: [],
  } as ProductionAppPlan;
}
/** A version of the app that is live, started as its production host starts it. */
function startApp(id = 'run-1', slot = 'live') {
  runningApp('shop', 20001, id, slot);
  const plan = servicePlan(withPlansPlaceholder(key(), { A: '1' }));
  savePlan(id, plan);
  return withProductionPlans(key(), id, plan).services[0]!.env;
}

beforeEach(() => {
  hub = setUpEdgeHub();
  const agents = [
    { id: 'shop-dev', name: 'Dev', role: 'dev' },
    { id: 'shop-product', name: 'Shop Product owner', role: 'product' },
  ];
  projects = [
    { id: 'shop', name: 'Shop', autonomy: autonomy(), agents },
    { id: 'plain', name: 'Plain', agents },
  ] as unknown as Project[];
  for (const [id, agent] of [
    ['s-product_owner', 'shop-product'],
    ['s-dev', 'shop-dev'],
  ]) {
    getDb()
      .prepare(
        "INSERT INTO sessions (id, agent_id, name, engine) VALUES (?, ?, 's', 'claude-code')",
      )
      .run(id, agent);
  }
  expect(getStmts().getSession.get('s-dev')).toBeTruthy();
  const owner = { id: 'owner-1', username: 'olga', passwordHash: 'x' };
  createUser(owner);
  createMembership(owner.id, getActiveOrgId(), 'Owner');
  asked = [];
  emptyStripeStandIn();
  answerAs = stripeStandIn;
  setStripeTransport((r) => {
    asked.push(r);
    return answerAs(r);
  });
  initPlanCatalog({ projectName: ({ projectId }) => findProject(projectId)?.name ?? projectId });
  initAlwaysAsk({ broadcast: () => {}, findProject });
  stopListening = initPlanChangeApproval({ findProject });
});
afterEach(() => {
  stopListening();
  hub.tearDown();
});

describe('a project created without the option', () => {
  it('has no route, no variable, nothing in a build and nobody is asked', async () => {
    connect('live', 'ok', 'Plain', 'plain');
    for (const caller of ['person', 'product_owner', 'dev', 'script'] as const) {
      expect((await request(app(caller)).get(urlOf('plain'))).status).toBe(404);
      expect((await put({ action: 'save', plan: TEAM }, caller, 'plain')).status).toBe(404);
    }
    const env = { A: '1' };
    expect(withTestPlans(project('plain'), env)).toBe(env);
    expect(asksPersonFor(project('plain'), PLAN_CHANGE)).toBe(false);
    expect([approvals(), asked]).toEqual([[], []]);
  });
});

describe('creating a plan', () => {
  it('creates its product with the tax code and its price, and the next deploy brings it', async () => {
    connect('live');
    connect('sandbox');
    expect(JSON.parse(startApp('old').BILLING_PLANS!)).toEqual({ mode: 'live', plans: [] });
    const plan = await addTeam();
    expect(plan.values).toMatchObject({
      ...{ name: 'Team', amount: 2000, currency: 'usd', billing: 'month', trialDays: 14 },
      ...{ lowest: 1500, highest: 3000, step: 500, everyDays: 30, taxCode: 'txcd_10103001' },
    });
    expect(plan.stripe).toMatchObject({
      live: { state: 'applied' },
      sandbox: { state: 'applied' },
    });
    const live = (r: StripeRequest) => r.key.startsWith('rk_live_');
    expect(made('/v1/products').find(live)!.params).toMatchObject({
      ...{ name: 'Team', tax_code: 'txcd_10103001' },
    });
    expect(made('/v1/prices').find(live)!.params).toMatchObject({
      ...{ currency: 'usd', unit_amount: 2000, recurring: { interval: 'month' } },
    });
    expect(writes().every((r) => r.idempotencyKey)).toBe(true);
    expect(plan.stripe.live.priceId).not.toBe(plan.stripe.sandbox.priceId);

    // Live in Stripe is not live in the app.
    expect(plan.inApp).toBeNull();
    expect(await read()).toMatchObject({ app: 'behind', changes: [{ liveAt: null }] });
    expect(getQueuedDeploy('shop')).toMatchObject({
      ...{ commitSha: 'c'.repeat(40), meta: { triggeredByEvent: 'plans', sameCommit: true } },
    });
    const given = JSON.parse(startApp('new', 'next').BILLING_PLANS!);
    expect(given.plans).toEqual([
      {
        ...{ key: 'team', name: 'Team', trialDays: 14, billing: 'month', amount: 2000 },
        ...{ currency: 'usd', priceId: plan.stripe.live.priceId },
        productId: expect.stringMatching(/^agenthub_/),
      },
    ]);
    await later(0);
    expect(await read()).toMatchObject({
      ...{ app: 'current', plans: [{ inApp: { amount: 2000 } }] },
      changes: [{ liveAt: expect.any(String) }],
    });
    const test = JSON.parse(withTestPlans(project(), {}).BILLING_PLANS!);
    expect(test).toMatchObject({
      ...{ mode: 'sandbox', plans: [{ priceId: plan.stripe.sandbox.priceId }] },
    });
  });

  it('gives a build a valid, empty list instead of the prices', async () => {
    connect('live');
    await addTeam();
    expect(withPlansPlaceholder(key(), {}).BILLING_PLANS).toBe(PLANS_PLACEHOLDER);
    expect(JSON.parse(PLANS_PLACEHOLDER).plans).toEqual([]);
  });

  it('refuses a usage-based price and an invoice, and names the provider limit', async () => {
    connect('live');
    for (const billing of ['usage', 'invoice']) {
      for (const caller of ['person', 'product_owner'] as const) {
        const res = await put({ action: 'save', plan: { name: 'Metered', billing } }, caller);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('not_supported_by_provider');
        expect(res.body.error).toContain('Stripe Managed Payments does not support');
      }
    }
    expect((await read()).plans).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it('refuses what is no plan, without asking Stripe', async () => {
    connect('live');
    const code = async (over: object) =>
      (await put({ action: 'save', plan: { ...TEAM, ...over } })).body.code;
    expect(await code({ taxCode: 'txcd_99999999' })).toBe('invalid_request');
    expect(await code({ trialDays: 731 })).toBe('invalid_request');
    expect(await code({ currency: 'xyz' })).toBe('invalid_request');
    expect(await code({ price: 0.2, limits: undefined })).toBe('invalid_plan');
    expect(await code({ price: 20.005 })).toBe('invalid_plan');
    expect(await code({ currency: 'jpy', price: 1500.5, limits: undefined })).toBe('invalid_plan');
    expect(await code({ billing: 'once' })).toBe('invalid_plan');
    expect(await code({ limits: { ...LIMITS, lowest: 40 } })).toBe('invalid_plan');
    expect(await code({ price: 31 })).toBe('outside_limits');
    expect(writes()).toEqual([]);
    await addTeam();
    expect(await code({ name: 'team' })).toBe('name_taken');
  });

  it('keeps a free plan without Stripe, and refuses a paid one there', async () => {
    const res = await put({ action: 'save', plan: { name: 'Hobby', billing: 'free' } });
    expect(res.body.plans).toMatchObject([
      {
        values: { billing: 'free', amount: 0, taxCode: null },
        stripe: { live: { state: 'none' } },
      },
    ]);
    expect((await put({ action: 'save', plan: TEAM })).body.code).toBe('stripe_not_connected');
    expect(asked).toEqual([]);
    expect(JSON.parse(appPlans(key(), 'live')).plans).toMatchObject([
      { key: 'hobby', amount: 0, priceId: null },
    ]);
  });

  it('needs a name for a new free plan too, and keeps the one it has', async () => {
    const save = (plan: object, planId?: string) =>
      put({ action: 'save', plan, ...(planId && { planId }) });
    const refused = await save({ billing: 'free' });
    expect([refused.status, refused.body]).toEqual([
      400,
      { code: 'invalid_plan', error: 'The plan needs a name.' },
    ]);
    expect((await save({ billing: 'free', name: '  ' })).body.code).toBe('invalid_request');
    expect((await save({ billing: 'free', name: 'Hobby', trialDays: 7 })).body.code).toBe(
      'invalid_plan',
    );
    expect(await read()).toMatchObject({ plans: [], changes: [] });
    const made = await save({ billing: 'free', name: 'Hobby' });
    expect(made.status).toBe(200);
    expect((await save({ billing: 'free', name: 'hobby' })).body.code).toBe('name_taken');
    expect((await save({ billing: 'free' }, made.body.plans[0].id)).status).toBe(200);
    expect((await read()).plans).toMatchObject([{ values: { name: 'Hobby' } }]);
  });

  it('makes a one-time purchase without an interval', async () => {
    connect('live');
    await addTeam({ billing: 'once', trialDays: 0 });
    expect(made('/v1/prices')[0]!.params).not.toHaveProperty('recurring');
  });

  it('creates plans of the sandbox in a live account that is connected later', async () => {
    connect('sandbox');
    const plan = await addTeam();
    expect(plan.stripe).toMatchObject({ live: { state: 'off' }, sandbox: { state: 'applied' } });
    connect('live');
    await later(0);
    expect((await only()).stripe.live.state).toBe('applied');
    // And in another account that takes its place.
    connect('live', 'ok', 'Second');
    expect((await only()).stripe.live.state).toBe('pending');
    await later(0);
    expect((await only()).stripe.live).toMatchObject({
      ...{ state: 'applied', priceId: expect.stringContaining('Second') },
    });
  });
});

describe('a price change of the product owner', () => {
  beforeEach(() => connect('live'));

  it('inside the limits is applied with its reason, for new subscribers only', async () => {
    const plan = await addTeam();
    const old = plan.stripe.live.priceId!;
    standInSubscribers(old, 12);
    startApp();
    unqueueDeploy('shop');
    const res = await put(price(plan.id, 25), 'product_owner');
    expect(res.status).toBe(200);
    const after = await only();
    expect(after.values.amount).toBe(2500);
    expect(after.stripe.live.priceId).not.toBe(old);
    expect(after.earlier).toMatchObject([{ priceId: old, amount: 2000, subscribers: 12 }]);
    expect(after.inApp).toMatchObject({ amount: 2000 });
    expect(await newest()).toMatchObject({
      ...{ kind: 'price', state: 'applied', by: 'Shop Product owner', allowedBy: null },
      reason: 'Nobody leaves over the price.',
    });
    expect(approvals()).toEqual([]);
    // No request touches a subscription, and the old price is still sold by the app.
    expect(writes().every((r) => /^\/v1\/(products|prices)/.test(r.path))).toBe(true);
    expect(prices().find((p) => p.id === old)!.active).toBe(true);

    const log = readEvidenceLog(project(), getActiveOrgId(), { from: 0, to: Date.now() + DAY });
    expect(log.entries.filter((e) => e.kind === 'price').at(-1)).toMatchObject({
      title: '"Team": price 20 USD per month to 25 USD per month',
      people: [{ role: 'Proposed by', name: 'Shop Product owner' }],
      details: expect.arrayContaining([
        'For new subscribers only.',
        'Reason: Nobody leaves over the price.',
      ]),
    });
    const period = { from: 0, to: Date.now() + DAY, now: Date.now() + DAY };
    const report = await buildReport({ project: project(), orgId: getActiveOrgId(), ...period });
    expect(report.content.sections.find((s) => s.key === 'prices')).toMatchObject({
      figures: [{ value: 1 }],
      lists: [{ items: [{}, { detail: expect.stringContaining('Nobody leaves') }] }],
    });

    // Once the app sells the new one, and no version is kept to go back to, the old one ends.
    const second = startApp('run-2', 'next');
    expect(JSON.parse(second.BILLING_PLANS!).plans[0].amount).toBe(2500);
    await later(0);
    expect(prices().find((p) => p.id === old)!.active).toBe(true);
    patchInstance('run-1', { endedAt: Date.now() });
    await later(0);
    expect(prices().find((p) => p.id === old)!.active).toBe(false);
    expect(notices().map((n) => n.title)).toEqual([
      'Shop: the price of "Team" changed',
      'Shop: the new price of "Team" is live',
    ]);
  });

  it.each([
    ['above the highest', 31, 'above the highest price of 30 USD'],
    ['below the lowest', 14, 'below the lowest price of 15 USD'],
    ['in too large a step', 26, 'larger than the largest step of 5 USD'],
  ])('%s waits for a person, also with the kind off the list', async (_, value, why) => {
    const plan = await addTeam();
    project().autonomy = withAlwaysAsk(project().autonomy!, []);
    const res = await put(price(plan.id, value), 'product_owner');
    expect(res.status).toBe(202);
    expect((await only()).values.amount).toBe(2000);
    expect(approvals()).toMatchObject([
      {
        ...{ ask_kind: PLAN_CHANGE, status: 'pending', user_id: 'owner-1' },
        target: `"Team" of Shop to ${value} USD per month`,
      },
    ]);
    expect(approvals()[0]!.details).toContain(why);
    expect(approvals()[0]!.details).toContain('Reason: Nobody leaves over the price.');
    expect(made('/v1/prices')).toHaveLength(1);

    // The same request again asks nobody twice, and another one does not take its place.
    expect((await put(price(plan.id, value), 'product_owner')).status).toBe(202);
    expect((await put(price(plan.id, 22), 'product_owner')).body.code).toBe('change_waiting');
    expect(approvals()).toHaveLength(1);

    await answer('allowed');
    expect((await only()).values.amount).toBe(value * 100);
    const log = readEvidenceLog(project(), getActiveOrgId(), { from: 0, to: Date.now() + DAY });
    expect(log.entries.filter((e) => e.kind === 'price').at(-1)!.people).toMatchObject([
      { role: 'Proposed by', name: 'Shop Product owner' },
      { role: 'Approved by', name: 'olga' },
    ]);
  });

  it('too soon after the last one waits, and later it does not', async () => {
    const plan = await addTeam();
    await put(price(plan.id, 22), 'product_owner');
    expect((await only()).nextChangeAt).not.toBeNull();
    expect((await put(price(plan.id, 24), 'product_owner')).status).toBe(202);
    expect(approvals()[0]!.details).toContain('less than 30 days ago');
    await answer('denied');
    expect(await newest()).toMatchObject({ state: 'denied', detail: 'A person said no.' });
    priceChangedLongAgo();
    expect((await put(price(plan.id, 24), 'product_owner')).status).toBe(200);
    expect((await only()).values.amount).toBe(2400);
  });

  it('waits while a person has not set every limit', async () => {
    const plan = await addTeam({ limits: { lowest: 10, highest: 40 } });
    expect((await put(price(plan.id, 21), 'product_owner')).status).toBe(202);
    expect(approvals()[0]!.details).toContain('have not set all limits');
  });

  it('is denied when nobody answers, and ended when the answer cannot be passed on', async () => {
    const plan = await addTeam();
    await put(price(plan.id, 40), 'product_owner');
    await sweepWaitingApprovals(Date.now() + 2 * DAY);
    expect(await newest()).toMatchObject({ state: 'denied' });

    await put(price(plan.id, 41), 'product_owner');
    const { id } = approvals().find((a) => a.status === 'pending')!;
    settleApprovalRequest(id, { status: 'allowed', resolution: 'allow_once', resolvedBy: 'u' });
    getOrgsDb().prepare('UPDATE approval_requests SET tell_failures = 10 WHERE id = ?').run(id);
    await sweepWaitingApprovals();
    expect(listUntoldWaiting(getActiveOrgId()).map((a) => a.id)).not.toContain(undefined);
    expect(await newest()).toMatchObject({
      ...{ state: 'failed', detail: expect.stringContaining('could not pass on the answer') },
    });
    expect((await only()).values.amount).toBe(2000);
  });
});

describe('what an agent may not do alone', () => {
  let plan: PlanWire;
  beforeEach(async () => {
    connect('live');
    plan = await addTeam();
    asked = [];
  });

  it.each([
    ['add a plan', () => ({ action: 'save', plan: { name: 'Pro', price: 20 }, reason: 'r' })],
    [
      'rename one',
      () => ({ action: 'save', planId: plan.id, plan: { name: 'Crew' }, reason: 'r' }),
    ],
    [
      'change the trial',
      () => ({ action: 'save', planId: plan.id, plan: { trialDays: 7 }, reason: 'r' }),
    ],
    [
      'change the tax code',
      () => ({ action: 'save', planId: plan.id, plan: { taxCode: 'txcd_10103000' }, reason: 'r' }),
    ],
    [
      'change the period',
      () => ({ action: 'save', planId: plan.id, plan: { billing: 'year' }, reason: 'r' }),
    ],
    [
      'change a price and the trial',
      () => ({ action: 'save', planId: plan.id, plan: { price: 21, trialDays: 7 }, reason: 'r' }),
    ],
    ['end a plan', () => ({ action: 'archive', planId: plan.id, reason: 'r' })],
  ])('%s: it waits for a person', async (_, body) => {
    const before = (await read()).plans;
    const res = await put(body(), 'product_owner');
    expect(res.status).toBe(202);
    expect((await read()).plans).toEqual(before);
    expect(approvals()).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it('change limits: refused outright, as is taking back a change', async () => {
    for (const caller of ['product_owner', 'dev', 'script', 'old_gateway'] as const) {
      const body = {
        action: 'save',
        planId: plan.id,
        plan: { limits: { highest: 99 } },
        reason: 'r',
      };
      const res = await put(body, caller);
      expect([res.status, res.body.code]).toEqual([403, 'person_required']);
      const back = await put({ action: 'withdraw', changeId: 'x' }, caller);
      expect(back.status).toBe(403);
    }
    expect((await only()).values.highest).toBe(3000);
  });

  it('any other agent or script asks also inside the limits', async () => {
    for (const [i, caller] of (['dev', 'script', 'old_gateway'] as const).entries()) {
      expect((await put(price(plan.id, 21), caller)).status).toBe(202);
      expect(approvals()).toHaveLength(i + 1);
      await answer('denied');
    }
    expect((await only()).values.amount).toBe(2000);
  });

  it('needs a reason, and waits for a paused project or one with the option off', async () => {
    const body = price(plan.id, 21);
    expect((await put({ ...body, reason: ' ' }, 'product_owner')).body.code).toBe(
      'reason_required',
    );
    project().autonomy = PAUSED;
    expect((await put(body, 'product_owner')).body.code).toBe('automatic_work_held');
    project().autonomy = autonomy({ enabled: false });
    expect((await put(body, 'product_owner')).body.code).toBe('person_required');
    expect(approvals()).toEqual([]);
  });

  it('a User reads the plans and changes nothing', async () => {
    expect((await request(app('user')).get(urlOf())).body).toMatchObject({ canChange: false });
    expect((await put(price(plan.id, 21), 'user')).status).toBe(403);
  });
});

describe('a person', () => {
  let plan: PlanWire;
  beforeEach(async () => {
    connect('live');
    plan = await addTeam();
  });

  it('keeps to the limits too, and can move them in the same save', async () => {
    expect((await put(price(plan.id, 50))).body).toMatchObject({
      ...{ code: 'outside_limits', error: expect.stringContaining('above the highest price') },
    });
    const limits = { ...LIMITS, highest: 60, step: 40 };
    expect((await put(price(plan.id, 50, { plan: { price: 50, limits } }))).status).toBe(200);
    expect((await only()).values).toMatchObject({ amount: 5000, highest: 6000 });
  });

  it('overtakes what an agent asked for, which then no longer waits', async () => {
    await put(price(plan.id, 40), 'product_owner');
    expect((await put(price(plan.id, 24))).status).toBe(200);
    expect(approvals()).toMatchObject([{ status: 'cancelled' }]);
    expect((await read()).changes.map((c) => c.state)).toEqual(['applied', 'withdrawn', 'applied']);
  });

  it('takes a plan off sale: it is archived, never deleted, and its price still leads to it', async () => {
    const id = plan.stripe.live.priceId!;
    startApp();
    await put({ action: 'archive', planId: plan.id });
    expect((await read()).plans).toEqual([]);
    expect(standInObjects('/v1/products')[0]!.active).toBe(true);
    startApp('run-2', 'next');
    patchInstance('run-1', { endedAt: Date.now() });
    await later(0);
    expect(standInObjects('/v1/products')[0]!.active).toBe(false);
    expect(planOfPrice(key(), 'live', id)).toMatchObject({ key: 'team', current: false });
    // Its key is not given to another plan.
    expect((await addTeam()).key).toBe('team_2');
  });

  it('cannot turn a plan into another kind', async () => {
    const body = { action: 'save', planId: plan.id, plan: { billing: 'free' } };
    expect((await put(body)).body.code).toBe('another_kind_of_plan');
  });
});

describe('moving existing subscribers', () => {
  let plan: PlanWire;
  const move = (over: object = {}) => ({
    ...{ action: 'move_subscribers', planId: plan.id, reason: 'Two prices confuse support.' },
    ...over,
  });
  beforeEach(async () => {
    connect('live');
    plan = await addTeam();
    standInSubscribers(plan.stripe.live.priceId!, 12);
  });

  it('waits for a person with how many and what they pay, and a denial leaves them', async () => {
    expect((await put(move(), 'product_owner')).body.code).toBe('nobody_to_move');
    await put(price(plan.id, 25), 'product_owner');
    expect((await put(move(), 'product_owner')).status).toBe(202);
    const { details } = approvals()[0]!;
    for (const text of ['existing subscribers', '12 at 20 USD per month', 'pay 25 USD per month']) {
      expect(details).toContain(text);
    }
    await answer('denied');
    expect((await only()).earlier).toMatchObject([{ amount: 2000, subscribers: 12 }]);
    expect(await newest()).toMatchObject({ kind: 'move_subscribers', state: 'denied' });
    expect(writes().some((r) => r.path.includes('subscriptions'))).toBe(false);
  });

  it('once allowed is a task for the person in Stripe, over when nobody is left', async () => {
    await put(price(plan.id, 25), 'product_owner');
    await put(move(), 'product_owner');
    await answer('allowed');
    expect(await newest()).toMatchObject({
      ...{ state: 'allowed', detail: expect.stringContaining('Stripe Dashboard') },
    });
    standInSubscribers(plan.stripe.live.priceId!, 0);
    await later(2 * 60 * 60_000);
    expect(await newest()).toMatchObject({ state: 'applied' });
    expect((await put(move())).body).toMatchObject({ code: 'move_in_stripe' });
  });

  it.each(['key broken', 'disconnected', 'replaced'])(
    'stays open while its live account cannot be asked (%s), whatever the sandbox says',
    async (how) => {
      const state = async () =>
        (await read()).changes.find((c) => c.kind === 'move_subscribers')!.state;
      connect('sandbox');
      await later(0);
      await put(price(plan.id, 25), 'product_owner');
      await put(move(), 'product_owner');
      await answer('allowed');
      if (how === 'key broken') {
        connect('live', 'readonly');
        await put({ action: 'save', plan: { name: 'Other', price: 20 } });
        expect(readBillingConnection(project(), true).live!.state).toBe('broken');
      } else if (how === 'disconnected') disconnectStripe(key(), 'live', 'owner-1');
      else connect('live', 'ok', 'Second');
      await later(2 * 60 * 60_000);
      await later(4 * 60 * 60_000);
      expect(await state()).toBe('allowed');
      // Back again, the real number decides.
      connect('live');
      await later(6 * 60 * 60_000);
      expect(await state()).toBe('allowed');
      standInSubscribers(plan.stripe.live.priceId!, 0);
      await later(8 * 60 * 60_000);
      expect(await state()).toBe('applied');
    },
  );

  it('asks nobody while Stripe does not say how many there are', async () => {
    await put(price(plan.id, 25), 'product_owner');
    answerAs = async () => Promise.reject(new Error('down'));
    expect((await put(move(), 'product_owner')).status).toBe(502);
    expect(approvals()).toEqual([]);
  });
});

describe('when Stripe does not answer', () => {
  beforeEach(() => connect('live'));
  /** Stripe does it, and the answer is lost. */
  const lost =
    (path: string): StripeTransport =>
    async (r) => {
      const res = await stripeStandIn(r);
      if (r.method === 'POST' && r.path === path) throw new Error('timeout');
      return res;
    };

  it.each(['/v1/products', '/v1/prices'])(
    'a lost answer about %s is pending, and never makes a second one',
    async (path) => {
      answerAs = lost(path);
      const res = await put({ action: 'save', plan: TEAM });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ plans: [], changes: [{ state: 'pending' }] });
      // Another change of it has to wait.
      expect((await put({ action: 'save', plan: TEAM })).body.code).toBe('change_pending');
      answerAs = stripeStandIn;
      asked = [];
      // A day later Stripe has forgotten the idempotency key, so the Hub must look.
      if (path === '/v1/prices') {
        answerAs = (r) =>
          r.path === path && r.method === 'POST'
            ? Promise.reject(new Error('written again'))
            : stripeStandIn(r);
      }
      await later(25 * 60 * 60_000);
      expect(await read()).toMatchObject({
        plans: [{ stripe: { live: { state: 'applied' } } }],
        changes: [{ state: 'applied' }],
      });
      expect(standInObjects('/v1/products')).toHaveLength(1);
      expect(prices()).toHaveLength(1);
    },
  );

  it('finds a price that was asked for under the change alone, and makes no second one', async () => {
    answerAs = async (r) => {
      if (r.path !== '/v1/prices' || r.method !== 'POST') return stripeStandIn(r);
      const idempotencyKey = r.idempotencyKey!.replace('live:acct_liveShop:', '');
      expect(idempotencyKey).not.toBe(r.idempotencyKey);
      await stripeStandIn({ ...r, idempotencyKey });
      throw new Error('timeout');
    };
    await put({ action: 'save', plan: TEAM });
    const { id } = await newest();
    expect(getOrgsDb().prepare('UPDATE billing_price_writes SET tag = ?').run(id).changes).toBe(1);
    expect(prices()).toHaveLength(1);
    answerAs = stripeStandIn;
    await later(61_000);
    expect(await only()).toMatchObject({
      stripe: { live: { state: 'applied', priceId: prices()[0]!.id } },
    });
    expect(prices()).toHaveLength(1);

    // In another account nothing is found, so it is made there.
    connect('live', 'ok', 'Second');
    await later(61_000);
    expect((await only()).stripe.live.state).toBe('applied');
    expect(standInObjects('/v1/prices', 'acct_liveSecond')).toHaveLength(1);
  });

  it('repeats a write that did not happen with the same key', async () => {
    answerAs = (r) => (r.path === '/v1/prices' ? Promise.reject(new Error('x')) : stripeStandIn(r));
    await put({ action: 'save', plan: TEAM });
    answerAs = stripeStandIn;
    await later(61_000);
    const keys = made('/v1/prices').map((r) => r.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect((await read()).plans).toHaveLength(1);
  });

  it('looks after a server error, and then writes with another key', async () => {
    answerAs = (r) =>
      r.path === '/v1/prices'
        ? Promise.resolve({ status: 500, body: { error: { message: 'oops' } } })
        : stripeStandIn(r);
    await put({ action: 'save', plan: TEAM });
    expect((await read()).changes[0]!.state).toBe('pending');
    answerAs = stripeStandIn;
    await later(61_000);
    expect(new Set(made('/v1/prices').map((r) => r.idempotencyKey)).size).toBe(2);
    expect(prices()).toHaveLength(1);
  });

  it('puts a name back that a lost answer changed, also within the hour', async () => {
    const plan = await addTeam({ name: 'A' });
    const save = (fields: object) => put({ action: 'save', planId: plan.id, plan: fields });
    const atStripe = () => standInObjects('/v1/products')[0]!;
    await save({ name: 'B', taxCode: 'txcd_10103000' });
    answerAs = lost(`/v1/products/${atStripe().id}`);
    await save({ name: 'C', taxCode: 'txcd_10103001' });
    expect(atStripe()).toMatchObject({ name: 'C' });
    answerAs = stripeStandIn;
    await put({ action: 'withdraw', changeId: (await newest()).id });
    await later(0);
    expect(atStripe()).toMatchObject({ name: 'B', tax_code: 'txcd_10103000' });
    expect(await only()).toMatchObject({
      ...{ values: { name: 'B' }, stripe: { live: { state: 'applied' } } },
    });
  });

  it('goes on after a restart, and a person can withdraw', async () => {
    answerAs = async () => Promise.reject(new Error('down'));
    await put({ action: 'save', plan: TEAM });
    const { id } = await newest();
    const tick = createPlanReconciler({
      findProject,
      now: () => Date.now() + 61_000,
      orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    }).tick;
    await tick();
    expect((await newest()).state).toBe('pending');
    await put({ action: 'withdraw', changeId: id });
    answerAs = stripeStandIn;
    await tick();
    expect(await read()).toMatchObject({ plans: [], changes: [{ state: 'withdrawn' }] });
    expect((await put({ action: 'withdraw', changeId: id })).status).toBe(404);
  });

  it('says what Stripe refused, and changes nothing', async () => {
    answerAs = (r) =>
      r.path === '/v1/prices'
        ? Promise.resolve({ status: 400, body: { error: { message: 'Bad currency.' } } })
        : stripeStandIn(r);
    const res = await put({ action: 'save', plan: TEAM });
    expect([res.status, res.body.code]).toEqual([409, 'plan_not_changed']);
    expect(res.body.error).toContain('Bad currency.');
    expect((await read()).plans).toEqual([]);
  });

  it('keeps the live price when only the sandbox is behind', async () => {
    connect('sandbox');
    const plan = await addTeam();
    answerAs = (r) =>
      r.key.startsWith('rk_test_') ? Promise.reject(new Error('down')) : stripeStandIn(r);
    await put(price(plan.id, 25));
    expect((await only()).stripe).toMatchObject({
      ...{ live: { state: 'applied' }, sandbox: { state: 'pending' } },
    });
    // Test environments show what the price they have charges.
    expect(JSON.parse(appPlans(key(), 'sandbox')).plans[0].amount).toBe(2000);
    answerAs = stripeStandIn;
    await later(2 * 60_000);
    expect(JSON.parse(appPlans(key(), 'sandbox')).plans[0].amount).toBe(2500);
  });
});

describe('an account that changes while Stripe answers', () => {
  /** Holds the first write to `path` until `release`. */
  function hold(path: RegExp) {
    let release = () => {};
    let reached = () => {};
    const waits = new Promise<void>((done) => (reached = done));
    const gate = new Promise<void>((done) => (release = done));
    let held = false;
    answerAs = async (r) => {
      if (!held && r.method === 'POST' && path.test(r.path)) {
        held = true;
        reached();
        await gate;
      }
      return stripeStandIn(r);
    };
    return { waits, release };
  }
  const during = async (path: RegExp, body: object, meanwhile: () => void) => {
    const { waits, release } = hold(path);
    const sent = put(body).then((res) => res);
    await waits;
    meanwhile();
    release();
    return sent;
  };
  const rename = (planId: string) => ({ action: 'save', planId, plan: { name: 'Crew' } });
  const confirmed = () => readBillingConnection(project(), true).live!.unconfirmedWrites;

  it('a rename confirmed by the replaced account is done again in the new one', async () => {
    connect('live');
    const plan = await addTeam();
    const res = await during(/products/, rename(plan.id), () => connect('live', 'ok', 'Second'));
    expect(res.status).toBe(200);
    expect(await only()).toMatchObject({ values: { name: 'Team' } });
    expect(await newest()).toMatchObject({
      ...{ state: 'pending', detail: expect.stringContaining('acct_liveShop, which no longer') },
    });
    // What the first account did says nothing about the keys of the second.
    expect(confirmed().filter((w) => w.key === 'hub')).toHaveLength(2);
    await later(0);
    expect(await only()).toMatchObject({
      ...{ values: { name: 'Crew' }, stripe: { live: { state: 'applied' } } },
    });
    expect(await newest()).toMatchObject({ state: 'applied', previousAccount: false });
    expect(standInObjects('/v1/products', 'acct_liveSecond')).toMatchObject([{ name: 'Crew' }]);
  });

  it('a rename is not applied when the new account cannot write', async () => {
    connect('live');
    const plan = await addTeam();
    await during(/products/, rename(plan.id), () => connect('live', 'readonly', 'Second'));
    await later(0);
    expect(await only()).toMatchObject({ values: { name: 'Team' } });
    expect(await newest()).toMatchObject({
      ...{ state: 'failed', detail: expect.stringContaining('"Products"') },
    });
  });

  it('a price made in the sandbox does not count once a live account is connected', async () => {
    connect('sandbox');
    const plan = await addTeam();
    await during(/prices/, price(plan.id, 25), () => connect('live'));
    expect((await only()).values.amount).toBe(2000);
    expect(await newest()).toMatchObject({ state: 'pending' });
    await later(0);
    expect(await only()).toMatchObject({
      values: { amount: 2500 },
      stripe: { live: { state: 'applied' }, sandbox: { state: 'applied' } },
    });
    // The one that was made before is found again, not made twice.
    const amounts = standInObjects('/v1/prices', 'acct_sandboxShop').map((p) => p.unit_amount);
    expect(amounts).toEqual([2000, 2500]);
  });

  it('a refusal of the replaced account does not end the change', async () => {
    connect('live');
    const { waits, release } = hold(/prices/);
    const held = answerAs;
    answerAs = async (r) => {
      const res = await held(r);
      return r.key.endsWith('_Shop') && r.path === '/v1/prices'
        ? { status: 400, body: { error: { message: 'No.' } } }
        : res;
    };
    const sent = put({ action: 'save', plan: TEAM }).then((res) => res);
    await waits;
    connect('live', 'ok', 'Second');
    release();
    await sent;
    expect(await newest()).toMatchObject({ state: 'pending' });
    await later(0);
    expect(await newest()).toMatchObject({ state: 'applied' });
  });

  it('counts when only the keys of the same account were replaced', async () => {
    connect('live');
    const plan = await addTeam();
    await during(/products/, rename(plan.id), () => connect('live', 'managed'));
    expect(await newest()).toMatchObject({ state: 'applied' });
  });

  it('never uses an idempotency key in two accounts', async () => {
    connect('live');
    connect('sandbox');
    const plan = await addTeam();
    await during(/prices/, price(plan.id, 25), () => connect('live', 'ok', 'Second'));
    await later(0);
    const accountOfKey = new Map<string, string>();
    for (const w of writes()) {
      const account = w.key.replace(/^rk_(\w+?)_hub_[a-z]+_/, '$1:');
      expect(accountOfKey.get(w.idempotencyKey!) ?? account).toBe(account);
      accountOfKey.set(w.idempotencyKey!, account);
    }
    expect(new Set(accountOfKey.values()).size).toBe(3);
  });

  it('tells only pages of its own organization when another became active', async () => {
    connect('live');
    const plan = await addTeam();
    const own = getActiveOrgId();
    const told = vi.fn();
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      Object.assign(req, { authRole: 'Admin', authUserId: 'owner-1' });
      next();
    });
    a.use(createBillingPlansRoutes({ findProject, broadcast: told } as never));
    const change = (name: string) =>
      request(a)
        .put(urlOf())
        .send({ action: 'save', planId: plan.id, plan: { name } })
        .then((res) => res);
    const { waits, release } = hold(/products/);
    const sent = change('Crew');
    await waits;
    getOrgsDb()
      .prepare(
        "INSERT INTO orgs (id, name, mode, position) VALUES ('other-org', 'Other', 'local', 1)",
      )
      .run();
    setActiveOrgId('other-org');
    try {
      release();
      const res = await sent;
      expect(res.status).toBe(200);
      expect(res.body.plans).toMatchObject([{ values: { name: 'Crew' } }]);
      expect(told).not.toHaveBeenCalled();
    } finally {
      setActiveOrgId(own);
    }
    await change('Squad');
    expect(told.mock.calls).toEqual([[{ type: 'projects_updated', projectId: 'shop' }]]);
  });
});

describe('after the account was replaced', () => {
  let plan: PlanWire;
  const OFTEN = { ...LIMITS, everyDays: 0 };
  const move = () =>
    put(
      { action: 'move_subscribers', planId: plan.id, reason: 'Two prices confuse support.' },
      'product_owner',
    );
  const moves = async () =>
    (await read()).changes.filter((c) => c.kind === 'move_subscribers').map((c) => c.state);
  const currentId = async () => (await only()).stripe.live.priceId!;
  const waiting = () => approvals().filter((a) => a.status === 'pending');

  /** 12 pay 20 USD in the first account, and 3 pay 24 USD in the second. */
  async function replaced() {
    await put(price(plan.id, 24));
    connect('live', 'ok', 'Second');
    await later(0);
    standInSubscribers(await currentId(), 3);
    await put(price(plan.id, 28));
  }
  beforeEach(async () => {
    connect('live');
    plan = await addTeam({ limits: OFTEN });
    standInSubscribers(plan.stripe.live.priceId!, 12);
  });

  it('shows and asks about its own subscribers only, and the others once it is back', async () => {
    await replaced();
    expect((await only()).earlier).toMatchObject([{ amount: 2400, subscribers: 3 }]);
    expect((await move()).status).toBe(202);
    expect(approvals()[0]!.details).toContain('another price: 3 at 24 USD per month.');
    expect(approvals()[0]!.details).not.toContain('12 at');
    connect('live');
    expect((await only()).earlier).toMatchObject([{ amount: 2000, subscribers: 12 }]);
    disconnectStripe(key(), 'live', 'owner-1');
    expect((await only()).earlier).toEqual([]);
  });

  it('keeps what came before and says so, and leaves it out of what is sold now', async () => {
    await replaced();
    const { changes, plans } = await read();
    expect(changes.map((c) => [c.kind, c.previousAccount])).toEqual([
      ['price', false],
      ['price', true],
      ['create', true],
    ]);
    expect(plans).toMatchObject([{ values: { amount: 2800, highest: 3000 } }]);
    const old = listPrices(plan.id).find((p) => p.accountId === 'acct_liveShop' && p.current)!;
    expect(planOfPrice(key(), 'live', old.priceId)).toMatchObject({
      ...{ planId: plan.id, amount: 2400, current: false },
      ...{ accountId: 'acct_liveShop', previousAccount: true },
    });
    expect(planOfPrice(key(), 'live', await currentId())).toMatchObject({
      ...{ current: true, accountId: 'acct_liveSecond', previousAccount: false },
    });
    const period = { from: 0, to: Date.now() + DAY, now: Date.now() + DAY };
    const log = readEvidenceLog(project(), getActiveOrgId(), period);
    const [first, , last] = log.entries.filter((e) => e.kind === 'price');
    const note = 'In a Stripe account that is no longer connected.';
    expect(first!.details).toEqual(
      expect.arrayContaining(['Stripe account: acct_liveShop.', note]),
    );
    expect(last!.details).toContain('Stripe account: acct_liveSecond.');
    expect(last!.details).not.toContain(note);
    const report = await buildReport({ project: project(), orgId: getActiveOrgId(), ...period });
    const items = report.content.sections.find((s) => s.key === 'prices')!.lists![0]!.items;
    expect(items.filter((i) => i.detail!.includes(note))).toHaveLength(2);
  });

  it('asks again when the request was about the account of before', async () => {
    await replaced();
    connect('live');
    await later(0);
    expect((await move()).status).toBe(202);
    expect(waiting()[0]!.details).toContain('another price: 12 at 20 USD per month.');
    connect('live', 'ok', 'Second');
    await answer('allowed');
    expect(await moves()).toEqual(['waiting', 'failed']);
    expect((await read()).changes[1]!.detail).toContain('The Stripe account changed');
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]!.details).toContain('another price: 3 at 24 USD per month.');
    await answer('allowed');
    expect(await moves()).toEqual(['allowed', 'failed']);
  });

  it('asks again when other numbers pay the earlier price, and not when nobody does', async () => {
    await put(price(plan.id, 24));
    await move();
    standInSubscribers(plan.stripe.live.priceId!, 13);
    await answer('allowed');
    expect(await moves()).toEqual(['waiting', 'failed']);
    expect(waiting()[0]!.details).toContain('13 at 20 USD per month');
    standInSubscribers(plan.stripe.live.priceId!, 0);
    await answer('allowed');
    expect(await moves()).toEqual(['failed', 'failed']);
    expect(waiting()).toEqual([]);
  });

  it('keeps an answer until Stripe says who it is about', async () => {
    await put(price(plan.id, 24));
    await move();
    answerAs = async () => Promise.reject(new Error('down'));
    await answer('allowed');
    expect(await moves()).toEqual(['pending']);
    answerAs = stripeStandIn;
    await later(2 * 60_000);
    expect(await moves()).toEqual(['allowed']);
  });

  it('asks nobody when the account is replaced while the subscribers are counted', async () => {
    await put(price(plan.id, 24));
    answerAs = (r) => {
      if (r.path === '/v1/subscriptions') connect('live', 'ok', 'Second');
      return stripeStandIn(r);
    };
    expect((await move()).body.code).toBe('stripe_account_changed');
    expect(approvals()).toEqual([]);
  });

  it('archives a plan in the account that had it, whichever is connected first', async () => {
    connect('live', 'ok', 'Empty');
    await put({ action: 'archive', planId: plan.id });
    await later(0);
    connect('live');
    await later(0);
    const inShop = (path: string) => standInObjects(path, 'acct_liveShop').map((o) => o.active);
    expect([inShop('/v1/products'), inShop('/v1/prices')]).toEqual([[false], [false]]);
  });
});

describe('the keys', () => {
  it('a Hub key without Write is named once, and the change is not applied', async () => {
    connect('live', 'readonly');
    for (let i = 0; i < 2; i++) {
      const res = await put({ action: 'save', plan: { name: 'Solo', price: 10 } });
      expect(res.status).toBe(409);
      expect(res.body.error).toContain('"Products"');
    }
    expect(await read()).toMatchObject({
      ...{ plans: [], changes: [{ state: 'failed' }, { state: 'failed' }] },
    });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.body).toContain('"Products"');
    expect(readBillingConnection(project(), true).live).toMatchObject({
      ...{ state: 'broken', problems: [expect.stringContaining('"Products"')] },
    });
  });

  it('tells the owner at once, and only once', async () => {
    connect('live', 'readonly');
    const told: string[] = [];
    const watch = createStripeConnectionWatch({
      ...{ findProject, projectViewers: () => [] },
      orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
      notify: async (event) => {
        told.push(String(event.message));
        return { settled: event.notifyUserIds as string[] };
      },
    });
    onStripeNotice((sourceKey) => void watch.sendNotice(sourceKey));
    for (let i = 0; i < 2; i++) {
      await put({ action: 'save', plan: { name: 'Solo', price: 10 } });
    }
    await vi.waitFor(() => expect(told).toHaveLength(1));
    await watch.tick();
    onStripeNotice(() => {});
    expect(told).toEqual([expect.stringContaining('"Products"')]);
  });

  it('names Prices when only that is missing', async () => {
    connect('live');
    answerAs = (r) =>
      stripeStandIn(
        r.path === '/v1/prices' ? { ...r, key: r.key.replace('_ok_', '_readonly_') } : r,
      );
    const res = await put({ action: 'save', plan: { name: 'Solo', price: 10 } });
    expect(res.body.error).toContain('"Prices"');
    expect((await read()).plans).toEqual([]);
  });

  it('the first write confirms the connection for writing', async () => {
    connect('live');
    const open = () =>
      readBillingConnection(project(), true)
        .live!.unconfirmedWrites.filter((w) => w.key === 'hub')
        .map((w) => w.permission);
    expect(open()).toEqual(['Products', 'Prices']);
    await addTeam({ billing: 'year', price: 20 });
    expect(open()).toEqual([]);
  });

  it('the app key can neither create nor change a price', async () => {
    connect('live');
    const plan = await addTeam();
    const before = structuredClone(prices());
    for (const path of ['/v1/prices', `/v1/prices/${plan.stripe.live.priceId}`, '/v1/products']) {
      const key = standInKey('live', 'app', 'Shop');
      const res = await stripeStandIn({ key, method: 'POST', path, params: { active: false } });
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).toContain('does not have the required permissions');
    }
    expect(prices()).toEqual(before);
  });
});

describe('the app', () => {
  beforeEach(() => connect('live'));

  it('gets one deploy per list, never in place of a newer commit, and none while held', async () => {
    startApp();
    project().autonomy = PAUSED;
    const plan = await addTeam();
    expect(getQueuedDeploy('shop')).toBeNull();
    project().autonomy = autonomy();
    await later(0);
    expect(getQueuedDeploy('shop')).not.toBeNull();
    unqueueDeploy('shop');
    await later(0);
    expect(getQueuedDeploy('shop')).toBeNull();
    await put(price(plan.id, 22));
    expect(getQueuedDeploy('shop')).not.toBeNull();
  });

  const OFTEN = { lowest: 15, highest: 40, step: 20, everyDays: 0 };

  it('has only the last of several prices set before one deploy', async () => {
    const changeOf = async (text: string) =>
      (await read()).changes.find((c) => c.text.includes(text))!;
    startApp();
    const plan = await addTeam({ limits: OFTEN });
    await put(price(plan.id, 25));
    await put(price(plan.id, 30));
    await later(0);
    for (const to of ['to 25 USD', 'to 30 USD']) {
      expect(await changeOf(to)).toMatchObject({ liveAt: null, superseded: false });
    }
    expect(JSON.parse(startApp('run-2', 'next').BILLING_PLANS!).plans[0].amount).toBe(3000);
    await later(0);
    expect(await changeOf('to 25 USD')).toMatchObject({ liveAt: null, superseded: true });
    expect(await changeOf('to 30 USD')).toMatchObject({
      ...{ liveAt: expect.any(String), superseded: false },
    });
    expect(notices().map((n) => n.body)).toEqual([expect.stringContaining('for 30 USD')]);
  });

  it('never had a price whose plan went off sale before the deploy', async () => {
    startApp();
    const plan = await addTeam({ limits: OFTEN });
    await put(price(plan.id, 25));
    await put({ action: 'archive', planId: plan.id });
    startApp('run-2', 'next');
    await later(0);
    expect((await read()).changes.map((c) => [c.kind, !!c.liveAt, c.superseded])).toEqual([
      ['archive', true, false],
      ['price', false, true],
      ['create', false, true],
    ]);
    expect(notices()).toEqual([]);
  });

  it('gets none when it does not read the list', async () => {
    runningApp('shop', 20001, 'run-1');
    savePlan('run-1', servicePlan({ A: '1' }));
    await addTeam();
    expect((await read()).app).toBe('unread');
    expect(getQueuedDeploy('shop')).toBeNull();
  });

  it('offers no checkout once the account is disconnected', async () => {
    await addTeam();
    disconnectStripe(key(), 'live', 'owner-1');
    expect(JSON.parse(appPlans(key(), 'live')).plans).toMatchObject([
      { amount: 2000, priceId: null },
    ]);
  });
});

it('finds the plan of every price, per mode and only in its project', async () => {
  connect('live');
  connect('sandbox');
  const plan = await addTeam();
  await put(price(plan.id, 25));
  const of = (mode: StripeMode) => listPrices(plan.id).filter((p) => p.mode === mode);
  for (const mode of ['live', 'sandbox'] as const) {
    expect(of(mode)).toHaveLength(2);
    const [now, before] = of(mode);
    expect(planOfPrice(key(), mode, now!.priceId)).toMatchObject({ amount: 2500, current: true });
    expect(planOfPrice(key(), mode, before!.priceId)).toMatchObject({
      ...{ planId: plan.id, name: 'Team', amount: 2000, billing: 'month', current: false },
    });
  }
  expect(planOfPrice(key(), 'sandbox', of('live')[0]!.priceId)).toBeNull();
  expect(planOfPrice(key('plain'), 'live', of('live')[0]!.priceId)).toBeNull();
  forgetPlans(key());
  expect(listPlans(key())).toEqual([]);
  expect(listPrices(plan.id)).toEqual([]);
});

it('tells the product owner the limits, and setup whether there is a plan', async () => {
  const setup = async () =>
    (await readSetupStatus({} as never, project(), { fresh: true }))!.find(
      (r) => r.id === 'billing_plans',
    );
  connect('live');
  expect(await setup()).toMatchObject({ state: 'missing' });
  const plan = await addTeam();
  expect(await setup()).toMatchObject({ state: 'ready' });
  const inputs = await gatherProductInputs({
    ...{ project: project(), now: Date.now(), deps: {} as never },
  });
  const text = inputs.find((i) => i.key === 'plans')!.text;
  expect(text).toContain(plan.id);
  expect(text).toContain('highest 30 USD');
  expect(text).toContain('You cannot change the limits.');
});

it('runs in the live Hub only', () => {
  expect(HUB_JOBS['billing-plans'].secondHub).toBe('live-only');
  vi.restoreAllMocks();
});
