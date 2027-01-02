/**
 * The billing baseline of a self-running project over the real stores: what plans contain
 * with and without a Stripe account, what the two checks see, the card each files, and what
 * the setup list, the product owner and the report say. Every site, environment and Stripe is
 * a stand-in, and no agent runs.
 */
import { createHmac, randomUUID } from 'crypto';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_BASELINE,
  BILLING_CHECK_PATH,
  PRICING_PATH,
  billingCheckStanding,
  billingStanding,
  noteNoBilling,
  unwantedBilling,
} from '../billing/billing-baseline.js';
import {
  BILLING_CHECKS,
  BILLING_ITEM_IDS,
  readBillingCheck,
  type BillingItemId,
} from '../billing/billing-check-store.js';
import {
  PRICING_MAX_REQUESTS,
  checkPricingPage,
  checkSandboxBilling,
  plansNotListed,
  signEvent,
  type SandboxAnswer,
} from '../billing/billing-site-check.js';
import {
  BILLING_CARD_SOURCE,
  createBillingSiteChecks,
  postToEnvironment,
  readyTestEnvironments,
  type TestEnvironment,
} from '../billing/billing-site-watch.js';
import { getRef, listPlans, patchRef } from '../billing/plan-catalog-store.js';
import { accountOf, appPlans } from '../billing/plan-catalog.js';
import { reconcilePlans } from '../billing/plan-reconcile.js';
import { changePlans } from '../billing/price-change.js';
import { sandboxWebhookSecret, withTestStripe } from '../billing/stripe-app-env.js';
import { setStripeTransport, type StripeRequest } from '../billing/stripe-client.js';
import {
  deleteStripeConnection,
  saveStripeConnection,
} from '../billing/stripe-connection-store.js';
import {
  STRIPE_REFUSAL_FORMAT,
  STRIPE_REFUSAL_LINE,
  stripeRefusalLine,
} from '../billing/stripe-refusal-line.js';
import { currentDbHandle, getDb, getStmts } from '../db.js';
import {
  createDeployment,
  ensureDeploymentEnvironment,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
} from '../deploy/deployment-store.js';
import { patchHealthCheck, startHealthCheck } from '../deploy/deploy-health-store.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { launchPlanItems, livePlanItems } from '../launch-plan-contract.js';
import { launchItemMark } from '../launch-plan-items.js';
import { buildReport } from '../operations-report-content.js';
import { getActiveOrgId } from '../orgs.js';
import {
  emptyStripeStandIn,
  standInAccount,
  standInKey,
  stripeStandIn,
} from '../preview-fixture/stripe-stand-in.js';
import { gatherProductInputs } from '../product-owner-inputs.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { findProject } from '../project-model.js';
import { readSetupStatus, type SetupStatusDeps } from '../project-setup-status.js';
import {
  LIVE_SITE_MAX_BODY,
  setLiveSiteTransport,
  type SiteAnswer,
} from '../security-audit/live-site/transport.js';
import { epicHasToBring } from '../setup-status-registry.js';
import { SITE_RETRY_MS } from '../site-check-watch.js';
import { faultsSeen, type SiteVerdict } from '../site-check-results.js';
import type { KanbanCardRow, Project } from '../types.js';
import { autonomy } from './autonomy.js';
import { createAgent, createProject, getRequest } from './helpers.js';
import { STRIPE_WEBHOOK_PATH, type StripeMode } from '../../shared/utils/billingConnection.js';

const SITE = 'https://shop.apps.example.com';
const ALL = new Set<BillingItemId>(BILLING_ITEM_IDS);
const html = (body: string, over: Partial<SiteAnswer> = {}): SiteAnswer => ({
  ...{ status: 200, cookies: [], body, headers: { 'content-type': 'text/html' } },
  ...over,
});
const PLANS = [
  { key: 'starter', name: 'Starter' },
  { key: 'pro', name: 'Pro' },
  { key: 'team', name: 'R&D Team' },
];
const PRICING = '<h1>Products</h1><h2>Starter</h2><h2>Pro</h2><h2>R&amp;D <b>Team</b></h2>';
const open = (result: Record<string, SiteVerdict>): string[] =>
  Object.keys(result).filter((code) => result[code]!.is === 'undecided');

describe('the check of the pricing page', () => {
  const look = async (
    answer: SiteAnswer | 'none',
    built: ReadonlySet<BillingItemId> = ALL,
    plans = PLANS,
  ) => {
    const asked: string[] = [];
    const get = async (url: string) => {
      asked.push(url);
      if (answer === 'none') throw new Error('timeout');
      return answer;
    };
    const result = await checkPricingPage(
      { origin: SITE, plans, built },
      { transport: { get }, pauseMs: 0 },
    );
    return { asked, result, faults: faultsSeen(BILLING_CHECKS.live, result) };
  };

  it('passes where every plan is there, with one GET of that page', async () => {
    const { asked, result } = await look(html(PRICING));
    expect(asked).toEqual([`${SITE}${PRICING_PATH}`]);
    for (const verdict of Object.values(result)) expect(verdict).toEqual({ is: 'ok' });
  });

  it.each<[string, SiteAnswer, string, RegExp]>([
    ['no page', html('', { status: 404 }), 'pricing-missing', /answers 404/],
    ['a page behind a sign-in', html('', { status: 401 }), 'pricing-needs-sign-in', /sign-in/],
    [
      'a page on another site',
      html('', { status: 302, headers: { location: 'https://pay.example.org/' } }),
      'pricing-missing',
      /another site/,
    ],
    [
      'a plan that is missing',
      html(PRICING.replace('<h2>Pro</h2>', '')),
      'pricing-without-plans',
      /does not list the plan "Pro"\.$/,
    ],
  ])('names %s, and only that', async (_what, answer, code, text) => {
    const { faults } = await look(answer);
    expect(faults.map((f) => f.code)).toEqual(
      code === 'event-does-not-unlock' ? [code, 'paywall-not-seen-open'] : [code],
    );
    expect(faults[0]!.text).toMatch(text);
    expect(faults[0]!.notClaimed).toBeUndefined();
  });

  it('goes by the marks where a page has them, and by whole words where not', () => {
    const marked = '<section data-plan="starter">Pro and more</section><li data-plan=team>';
    expect(plansNotListed(marked, PLANS).map((p) => p.key)).toEqual(['pro']);
    expect(plansNotListed('<h2>Products</h2><script>"Pro"</script>', [PLANS[1]!])).toHaveLength(1);
    expect(plansNotListed('<h2>PRO</h2>', [PLANS[1]!])).toEqual([]);
  });

  it('files nothing for a page nobody was to build yet', async () => {
    const { faults } = await look(html('', { status: 404 }), new Set());
    expect(faults).toMatchObject([{ code: 'pricing-missing', notClaimed: true }]);
  });

  it.each<[string, SiteAnswer | 'none', number]>([
    ['no answer', 'none', 3],
    ['a 503', html('', { status: 503 }), 3],
    ['a redirect that does not end', html('', { status: 302, headers: { location: '/x' } }), 3],
    ['a page too long to read', html('x '.repeat(LIVE_SITE_MAX_BODY / 2)), 2],
  ])('decides nothing from %s', async (_what, answer, undecided) => {
    const { asked, faults, result } = await look(answer);
    expect(faults).toEqual([]);
    expect(open(result)).toHaveLength(undecided);
    expect(asked.length).toBeLessThanOrEqual(PRICING_MAX_REQUESTS);
  });
});

const TEST_PLAN = {
  key: 'pro',
  name: 'Pro',
  billing: 'month' as const,
  amount: 2000,
  currency: 'usd' as const,
  trialDays: 0,
  priceId: 'price_1',
  productId: 'prod_1',
};

/** An app in a test environment that does all the baseline asks for, or all but one thing. */
function shopApp(secret: string, over: Record<string, unknown> = {}) {
  const paid = new Map<string, boolean>();
  const events: Array<{
    type: string;
    data: { object: { items: { data: Array<{ price: unknown }> } } };
  }> = [];
  const asked: Array<{ path: string; type: string }> = [];
  const json = (value: unknown, status = 200): SandboxAnswer => ({
    status,
    body: JSON.stringify(value),
  });
  const post = async (url: string, body: string, signature: string): Promise<SandboxAnswer> => {
    const path = url.startsWith('http') ? new URL(url).pathname : url;
    const event = JSON.parse(body);
    events.push(event);
    asked.push({ path, type: event.type });
    const broken = over[path];
    if (broken instanceof Error) throw broken;
    if (broken) return broken as SandboxAnswer;
    const [, t, v1] = /^t=(\d+),v1=(.+)$/.exec(signature)!;
    const own = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    const object = event.data.object;
    if (v1 !== own && path === STRIPE_WEBHOOK_PATH && over.ignoresSignature) return json({});
    if (v1 !== own && !(path === STRIPE_WEBHOOK_PATH && over.trusting)) return json({}, 400);
    if (path === STRIPE_WEBHOOK_PATH) {
      if (over.storesProduct && object.items.data[0].price.product !== 'prod_1') {
        return json({ error: 'missing product' }, 400);
      }
      if (!over.forgets) paid.set(object.metadata.account_id, object.status === 'active');
      if (v1 !== own && over.trusting === 'refuses') return json({}, 400);
      return json({ received: true });
    }
    if (object.step === 'status') {
      return json({
        accountId: object.accountId,
        paid: over.readsWrong ? false : paid.get(object.accountId),
      });
    }
    const accountId = `a${paid.size + 1}`;
    paid.set(accountId, over.open === true);
    return json({
      ...{ accountId, paid: over.open === true },
      url: 'https://checkout.stripe.com/c/pay/cs_test_a1#fid',
      ...(over.started as object),
    });
  };
  return { asked, post, paid, events };
}

describe('the check in a test environment', () => {
  const look = async (over: Record<string, unknown> = {}, built = true) => {
    const app = shopApp('whsec_test', over);
    const result = await checkSandboxBilling(
      { secret: 'whsec_test', plan: TEST_PLAN, built },
      { post: app.post, isGone: () => false, pauseMs: 0 },
    );
    return { ...app, result, faults: faultsSeen(BILLING_CHECKS.sandbox, result) };
  };

  it('passes on an app that has everything', async () => {
    const { result, asked } = await look();
    for (const verdict of Object.values(result)) expect(verdict).toEqual({ is: 'ok' });
    expect(new Set(asked.map((a) => a.path))).toEqual(
      new Set([BILLING_CHECK_PATH, STRIPE_WEBHOOK_PATH]),
    );
  });

  it('accepts the fallback when the handler stores the price and product', async () => {
    const { result } = await look({ storesProduct: true });
    expect(Object.values(result)).toEqual(Object.keys(result).map(() => ({ is: 'ok' })));
  });

  const gone = { status: 404, body: 'Not found' };
  const started = (over: object) => ({ started: over });
  it.each<[string, Record<string, unknown>, string, RegExp]>([
    ['no check route', { [BILLING_CHECK_PATH]: gone }, 'checkout-not-started', /has no \/api/],
    [
      'a start page in its place',
      { [BILLING_CHECK_PATH]: { status: 200, body: '<!doctype html>' } },
      'checkout-not-started',
      /has no \/api/,
    ],
    [
      'a refused session',
      started({ url: null, refused: { type: 'invalid_request_error', code: null } }),
      'checkout-not-started',
      /Stripe refused.*invalid_request_error, no error code/,
    ],
    [
      'a checkout of its own',
      started({ url: 'https://shop.example.com/pay' }),
      'checkout-not-hosted',
      /leads to shop\.example\.com/,
    ],
    [
      'a host that only looks like Stripe',
      started({ url: 'https://checkout.stripe.com.evil.example/c/pay/cs_test_1' }),
      'checkout-not-hosted',
      /evil\.example/,
    ],
    ['a free account that is paid', { open: true }, 'paywall-open', /before anybody paid/],
    ['no account', started({ accountId: null }), 'paywall-silent', /does not say/],
    ['no webhook', { [STRIPE_WEBHOOK_PATH]: gone }, 'webhook-missing', /no webhook at/],
    [
      'a webhook that ignores bad signatures',
      { ignoresSignature: true },
      'webhook-unverified',
      /wrong signature/,
    ],
    ['a webhook that trusts anybody', { trusting: true }, 'webhook-unverified', /wrong signature/],
    [
      'a webhook that stores what it then refuses',
      { trusting: 'refuses' },
      'webhook-unverified',
      /wrong signature/,
    ],
    [
      'an event that unlocks nothing',
      { forgets: true },
      'event-does-not-unlock',
      /signed test subscription event did not turn the account to paid/,
    ],
    [
      'a webhook that refuses what is signed',
      { [STRIPE_WEBHOOK_PATH]: { status: 400, body: '' } },
      'event-does-not-unlock',
      /answered 400 to a correctly signed/,
    ],
  ])('names %s, and only that', async (_what, over, code, text) => {
    const { faults } = await look(over);
    expect(faults.map((f) => f.code)).toEqual(
      code === 'event-does-not-unlock' ? [code, 'paywall-not-seen-open'] : [code],
    );
    expect(faults[0]!.text).toMatch(text);
  });

  it('stops at once when a test environment starts a live checkout', async () => {
    const url = 'https://checkout.stripe.com/c/pay/cs_live_a1';
    const { faults, asked } = await look(started({ url }));
    expect(faults[0]!.text).toContain('live Stripe account');
    expect(asked).toHaveLength(1);
  });

  it('files nothing while the app is not finished', async () => {
    const { faults } = await look({ forgets: true }, false);
    expect(faults).toMatchObject([
      { code: 'event-does-not-unlock', notClaimed: true },
      { code: 'paywall-not-seen-open', notClaimed: true },
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['no answer', { [BILLING_CHECK_PATH]: new Error('timeout') }],
    ['a 500', { [BILLING_CHECK_PATH]: { status: 500, body: '' } }],
    ['a signature it does not know', { [BILLING_CHECK_PATH]: { status: 400, body: '' } }],
    ['an app without a plan', started({ url: null })],
    ['a webhook with a 500', { [STRIPE_WEBHOOK_PATH]: { status: 500, body: '' } }],
  ])('decides no fault from %s', async (_what, over) => {
    const { faults, result } = await look(over);
    expect(faults).toEqual([]);
    expect(open(result)).not.toEqual([]);
  });

  it.each([null, { ...TEST_PLAN, productId: null }, { ...TEST_PLAN, priceId: null }])(
    'makes no request and decides no fault without a usable sandbox plan: %j',
    async (plan) => {
      const post = vi.fn();
      const result = await checkSandboxBilling(
        { secret: 'whsec_test', plan, built: true },
        { post, isGone: () => false },
      );
      expect(post).not.toHaveBeenCalled();
      expect(Object.values(result).every((v) => v.is === 'undecided')).toBe(true);
      expect(faultsSeen(BILLING_CHECKS.sandbox, result)).toEqual([]);
    },
  );

  it('signs as Stripe does, and posts to the environment without following redirects', async () => {
    const fetched = vi.fn().mockResolvedValue(new Response('{"paid":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetched);
    const signature = signEvent('whsec_a', '{}', 1_700_000_000_000);
    const own = createHmac('sha256', 'whsec_a').update('1700000000.{}').digest('hex');
    expect(signature).toBe(`t=1700000000,v1=${own}`);
    const answer = await postToEnvironment('http://10.0.0.1:80/x', '{}', signature);
    vi.unstubAllGlobals();
    expect(answer).toEqual({ status: 200, body: '{"paid":true}' });
    expect(fetched.mock.calls[0]![1]).toMatchObject({
      ...{ method: 'POST', redirect: 'manual', body: '{}' },
      headers: { 'stripe-signature': signature },
    });
  });
});

describe('an answer too long to read', () => {
  const LIMIT = 64 * 1024;
  const posted = async (length: number) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('x'.repeat(length))));
    try {
      return await postToEnvironment('http://10.0.0.1:80/x', '{}', 's');
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it('is marked as cut, and one that just fits is not', async () => {
    expect((await posted(LIMIT)).cut).toBeUndefined();
    const long = await posted(LIMIT + 1);
    expect(long.cut).toBe(true);
    expect(long.body).toHaveLength(LIMIT);
  });

  it.each(['checkout', 'status'])('decides no fault at the step %s', async (step) => {
    const shop = shopApp('whsec_test');
    const result = await checkSandboxBilling(
      { secret: 'whsec_test', plan: TEST_PLAN, built: true },
      {
        post: async (path, body, signature) => {
          const answer = await shop.post(path, body, signature);
          return JSON.parse(body).data.object.step === step
            ? { ...answer, body: '{"note":"xxx', cut: true }
            : answer;
        },
        ...{ isGone: () => false, pauseMs: 0 },
      },
    );
    expect(faultsSeen(BILLING_CHECKS.sandbox, result)).toEqual([]);
    const code = step === 'checkout' ? 'checkout-not-started' : 'paywall-silent';
    expect(result[code]).toMatchObject({
      ...{ is: 'undecided', reason: expect.stringContaining('too long to read') },
    });
  });
});

describe('the line an app prints when Stripe refuses', () => {
  it('is matched as a whole and by nothing else', () => {
    const line = stripeRefusalLine({
      ...{ session: 'checkout', status: 403, type: 'invalid_request_error', code: null },
    });
    expect(line).toBe(
      'AGENT_HUB_STRIPE_REFUSED session=checkout status=403 type=invalid_request_error code=none',
    );
    expect(STRIPE_REFUSAL_LINE.exec(line)!.slice(1)).toEqual([
      ...['checkout', '403', 'invalid_request_error', 'none'],
    ]);
    for (const other of [
      `app | ${line}`,
      `${line} customer=cus_1`,
      `${line}\nmore`,
      line.replace('code=none', 'code=ann@example.com'),
      line.replace('checkout', 'refund'),
      line.replace('403', '200'),
      STRIPE_REFUSAL_FORMAT,
    ]) {
      expect(STRIPE_REFUSAL_LINE.test(other), other).toBe(false);
    }
  });

  it('is in the text of the checkout and portal tickets', () => {
    const textOf = (id: BillingItemId) => BILLING_BASELINE.find((i) => i.id === id)!.text;
    for (const id of ['stripe_checkout', 'customer_portal'] as const) {
      expect(textOf(id)).toContain(STRIPE_REFUSAL_FORMAT);
      const example = /`(AGENT_HUB_STRIPE_REFUSED session=\w+ status=\d+ [^`]+)`/.exec(textOf(id));
      expect(STRIPE_REFUSAL_LINE.test(example![1]!)).toBe(true);
      expect(textOf(id)).toContain('no customer data');
    }
    expect(JSON.stringify(BILLING_BASELINE)).not.toMatch(/undefined|\[object/);
  });
});

// A project, its account, its deploys and its environments

let request: supertest.Agent;
let project: Project;
let now: number;
let pricing: string | SiteAnswer;
let asked: string[];
let calls: StripeRequest[];
let environments: TestEnvironment[];
let app: ReturnType<typeof shopApp>;
let during: () => void;
let restore: Array<() => void>;
let job: ReturnType<typeof createBillingSiteChecks>;
const broadcast = vi.fn();
const key = () => ({ orgId: getActiveOrgId(), projectId: project.id });
const deps = () =>
  ({ isSessionBusy: () => false, stmts: getStmts(), broadcast, findProject }) as never;

beforeAll(async () => {
  request = await getRequest();
  expect(request).toBeTruthy();
}, 60_000);
beforeEach(async () => {
  const { id } = await createProject({ name: 'Shop' });
  await createAgent({ projectId: id as string, role: 'dev' } as never);
  project = findProject(id as string)!;
  project.autonomy = autonomy();
  now = Date.now();
  pricing = '<h2>Starter</h2><h2>Pro</h2>';
  [asked, calls, environments] = [[], [], []];
  during = () => {};
  emptyStripeStandIn();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  restore = [
    setStripeTransport(async (r) => {
      calls.push(r);
      return stripeStandIn(r);
    }),
    setLiveSiteTransport({
      get: async (url) => {
        asked.push(url);
        during();
        return typeof pricing === 'string' ? html(pricing) : pricing;
      },
      certificate: async () => ({ validTo: now, problem: null }),
    }),
  ];
  job = createBillingSiteChecks({
    ...{ broadcast, now: () => now, pauseMs: 0 },
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null }],
    projectsIn: () => [project],
    origins: () => [SITE],
    environments: () => environments,
    post: async (url, body, signature) => {
      during();
      return app.post(url, body, signature);
    },
  });
});
afterEach(() => {
  for (const undo of restore) undo();
  vi.restoreAllMocks();
});

async function connect(...modes: StripeMode[]): Promise<void> {
  const at = Date.now() - 60_000;
  for (const mode of modes) {
    const account = `${mode}${randomUUID().replace(/-/g, '')}`;
    saveStripeConnection({
      ...{ ...key(), mode, accountId: standInAccount(mode, account), accountFrom: 'stripe' },
      ...{ hubKey: standInKey(mode, 'hub', account), appKey: standInKey(mode, 'app', account) },
      ...{ webhookSecret: null, connectedBy: null, managedExpected: true },
      ...{ managedState: 'active', managedFrom: 'person', managedAt: at },
      ...{ now: at, nextCheckAt: at + 86_400_000 },
    });
  }
  const limits = { lowest: null, highest: null, step: null, everyDays: 30 };
  for (const plan of [
    { name: 'Starter', billing: 'free' },
    { name: 'Pro', billing: 'month', price: 20, currency: 'usd', taxCode: 'txcd_10103001', limits },
  ]) {
    const result = await changePlans({
      ...{ project, actor: { kind: 'person', name: 'olga', userId: null } },
      command: { action: 'save', plan: plan as never },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  }
  await reconcilePlans(project, key());
  app = shopApp(sandboxWebhookSecret(key()) ?? '');
  calls = [];
}
const add = async (title: string, description: string, column = 'Done'): Promise<string> => {
  const base = `/api/projects/${project.id}/board`;
  const { columns } = (await request.get(base)).body as { columns: { id: string; name: string }[] };
  const columnId = columns.find((c) => c.name === column)!.id;
  const res = await request.post(`${base}/cards`).send({ title, description, columnId });
  expect(res.status).toBeLessThan(300);
  return res.body.id;
};
const build = (...ids: BillingItemId[]) =>
  Promise.all(ids.map((id) => add(id, `- It works (${launchItemMark(id)})`)));

function deploy(): string {
  const made = createDeployment({
    ...{ projectId: project.id, environment: 'production', ref: 'abcdef1234', trigger: 'push' },
  });
  updateDeploymentStatus(made.id, 'success', {});
  startHealthCheck({
    ...{ deployment: made, from: null, rangeLinks: null, deployLog: '', now },
    health: { url: `${SITE}/up`, status: 200, startTimeoutSeconds: 30, windowSeconds: 30 },
  });
  patchHealthCheck(made.id, { state: 'verified', finished: 1 });
  ensureDeploymentEnvironment(project.id, 'production');
  setEnvironmentCurrentRef(project.id, 'production', 'abcdef1234', made.id);
  return made.id;
}
const deployAndLook = async (): Promise<string> => {
  const id = deploy();
  await job.tick();
  return id;
};
let started = 0;
const startEnvironment = async (): Promise<void> => {
  const madeAt = Date.now() + ++started * 1000;
  environments = [
    { id: `pr:${started}`, version: 'pull request 1', madeAt, url: 'http://10.0.0.1:80' },
  ];
  await job.tick();
};
const cards = (): KanbanCardRow[] =>
  getDb()
    .prepare(
      `SELECT c.* FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
        WHERE b.project_id = ? AND c.source_type = ? ORDER BY c.rowid`,
    )
    .all(project.id, BILLING_CARD_SOURCE) as KanbanCardRow[];
const columnOf = (card: KanbanCardRow): string =>
  (getStmts().getKanbanColumn.get(card.column_id) as { name: string }).name;
const standing = (id: BillingItemId) => billingStanding(getDb(), key()).find((s) => s.id === id)!;
const states = () =>
  Object.fromEntries(billingStanding(getDb(), key()).map((s) => [s.id, s.state]));

describe('in a plan', () => {
  const ctx = () => ({ project, description: 'Lists', publicUrl: null });
  const required = () =>
    launchPlanItems(ctx())
      .filter((i) => i.kind === 'requirement')
      .map((i) => i.id);

  it('every item is required once an account is connected, with the rules in its text', async () => {
    await connect('live');
    expect(required()).toEqual(expect.arrayContaining([...BILLING_ITEM_IDS]));
    const text = launchPlanItems(ctx())
      .filter((i) => (BILLING_ITEM_IDS as readonly string[]).includes(i.id))
      .map((i) => i.text(ctx()))
      .join('\n');
    for (const rule of [
      /Managed Payments is turned on for each session.*managed_payments\[enabled\]=true/,
      /Subscriptions start only through Checkout/,
      /checkout page is Stripe's own.*no card form in the app/,
      /webhook is the source of truth for who has paid/,
      /free plan or a trial exists, so that sign-up never requires a card/,
    ]) {
      expect(text).toMatch(rule);
    }
  });

  it('the paywall ticket opens features for a one-time purchase, with a test for it', () => {
    const { text, keep } = BILLING_BASELINE.find((i) => i.id === 'paywall')!;
    expect(text).toMatch(/paid by a stored purchase of a plan billed `once`.*without any subscr/);
    expect(text).toMatch(
      /tests cover that too: an account without a subscription gets the feature/,
    );
    expect(text).not.toContain('and no subscription');
    expect(keep).toContain('one-time purchase');
  });

  it('none is without an account, and the plan is told why', () => {
    expect(required()).not.toEqual(expect.arrayContaining(['pricing_page']));
    expect(
      livePlanItems(ctx())
        .find((i) => i.id === 'no_payments')!
        .text(ctx()),
    ).toContain('No Stripe account is connected');
  });

  it('tickets for billing are refused without an account, and the epic says why there are none', async () => {
    const ticket = (description: string) => [{ title: 'T', description }];
    expect(unwantedBilling(key(), ticket('- works (launch:paywall)'))).toContain('"T"');
    expect(unwantedBilling(key(), ticket('Reads STRIPE_SECRET_KEY'))).toContain('"T"');
    expect(unwantedBilling(key(), ticket('Checkout of library books'))).toBeNull();
    const { body: epic } = await request
      .post(`/api/projects/${project.id}/board/epics`)
      .send({ name: 'First', description: 'Lists' });
    noteNoBilling(key(), epic.id);
    noteNoBilling(key(), epic.id);
    const { description } = getStmts().getKanbanEpic.get(epic.id) as { description: string };
    expect(description).toMatch(/^Lists\n\n/);
    expect(description.match(/No Stripe account is connected/g)).toHaveLength(1);
    await connect('live');
    expect(unwantedBilling(key(), ticket('- works (launch:paywall)'))).toBeNull();
  });

  it('an account that is connected later brings them into the next epic', async () => {
    const toBring = () =>
      BILLING_ITEM_IDS.filter((id) => epicHasToBring(id, project, currentDbHandle()));
    expect(toBring()).toEqual([]);
    await connect('live', 'sandbox');
    expect(toBring()).toEqual([...BILLING_ITEM_IDS]);
    const item = livePlanItems(ctx()).find((i) => i.id === 'paywall')!;
    expect(item.text(ctx())).toContain('The app lacks this.');
    // Once planned they are not asked for twice.
    await add('Paywall', '- setup:paywall', 'To Do');
    await build('pricing_page');
    expect(toBring()).toEqual(['stripe_checkout', 'customer_portal', 'stripe_webhook']);
    expect(standing('pricing_page').state).toBe('unknown');
  });
});

describe('after a production deploy', () => {
  it('looks once at the pricing page alone, and calls no Stripe', async () => {
    await connect('live', 'sandbox');
    await deployAndLook();
    await job.tick();
    expect(asked).toEqual([`${SITE}${PRICING_PATH}`]);
    expect(app.asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(standing('pricing_page').state).toBe('ready');
    expect(billingCheckStanding(getDb(), key(), 'live')).toMatchObject({
      ...{ state: 'ready', reason: expect.stringContaining('commit abcdef1: passed') },
    });
    expect(cards()).toEqual([]);
  });

  it('files one card for a missing plan, however many deploys follow, and closes it', async () => {
    await connect('live');
    pricing = '<h2>Starter</h2>';
    await deployAndLook();
    await deployAndLook();
    await deployAndLook();
    const [card, ...more] = cards();
    expect(more).toEqual([]);
    expect(card!.description).toContain('does not list the plan "Pro"');
    expect(card!.description).toContain('setup:pricing_page');
    expect(card!.description).not.toMatch(/webhook|portal|paywall/i);
    expect(standing('pricing_page')).toMatchObject({ state: 'failing', toBring: true });
    expect(project.autonomy!.paused).toBe(false);
    pricing = '<h2>Starter</h2><h2>Pro</h2>';
    await deployAndLook();
    expect(columnOf(cards()[0]!)).toBe('Done');
  });

  it('a page that was never built is missing and files no card, one that is gone does', async () => {
    await connect('live');
    pricing = html('', { status: 404 });
    await deployAndLook();
    expect(cards()).toEqual([]);
    expect(standing('pricing_page')).toMatchObject({ state: 'missing', toBring: true });
    await build('pricing_page');
    await deployAndLook();
    expect(cards()).toHaveLength(1);
  });

  it('what it cannot decide changes nothing, and is asked again', async () => {
    await connect('live');
    pricing = html('', { status: 503 });
    await deployAndLook();
    expect(cards()).toEqual([]);
    expect(standing('pricing_page').toBring).toBe(true);
    pricing = '<h2>Starter</h2>';
    await job.tick();
    expect(cards()).toEqual([]);
    now += SITE_RETRY_MS;
    await job.tick();
    expect(cards()).toHaveLength(1);
    pricing = html('', { status: 503 });
    await deployAndLook();
    expect(columnOf(cards()[0]!)).toBe('To Do');
    expect(standing('pricing_page').state).toBe('unknown');
    expect(billingCheckStanding(getDb(), key(), 'live').state).toBe('unknown');
  });

  it('throws away what it saw when another version took over meanwhile', async () => {
    await connect('live');
    pricing = '<h2>Starter</h2>';
    deploy();
    during = () => {
      during = () => {};
      deploy();
    };
    await job.tick();
    expect(readBillingCheck(getDb(), project.id, 'live')).toBeNull();
    expect(cards()).toEqual([]);
  });
});

describe('in a test environment', () => {
  const built = () => build(...BILLING_ITEM_IDS);

  it('tries each environment once and finds everything there', async () => {
    await connect('sandbox');
    await built();
    await startEnvironment();
    const first = app.asked.length;
    await job.tick();
    expect(app.asked).toHaveLength(first);
    expect(states()).toEqual({
      ...{ pricing_page: 'unknown', customer_portal: 'unknown' },
      ...{ stripe_checkout: 'ready', stripe_webhook: 'ready', paywall: 'ready' },
    });
    expect(billingCheckStanding(getDb(), key(), 'sandbox').state).toBe('ready');
    expect(cards()).toEqual([]);
    // The Hub itself asked Stripe for nothing.
    expect(calls).toEqual([]);
  });

  it.each([{ forgets: true }, { readsWrong: true }])(
    'names both items when paid access stays locked: %j',
    async (broken) => {
      await connect('live', 'sandbox');
      await built();
      app = shopApp(sandboxWebhookSecret(key())!, broken);
      await startEnvironment();
      await startEnvironment();
      if ('readsWrong' in broken) expect([...app.paid.values()]).toContain(true);
      const [card, ...more] = cards();
      expect(more).toEqual([]);
      expect(card!.description).toContain('did not turn the account to paid');
      expect(card!.description).toContain('setup:stripe_webhook');
      expect(card!.description).toContain('setup:paywall');
      expect(card!.description).not.toMatch(/setup:stripe_checkout|refused to start/);
      expect(standing('stripe_webhook').state).toBe('failing');
      expect(standing('stripe_checkout').state).toBe('ready');
      // It was never seen to open, so nobody can say that it works.
      expect(standing('paywall').state).toBe('failing');
      expect(columnOf(card!)).toBe('To Do');
      app = shopApp(sandboxWebhookSecret(key())!);
      await startEnvironment();
      expect(columnOf(cards()[0]!)).toBe('Done');
    },
  );

  it('files none while the tickets are not all merged', async () => {
    await connect('sandbox');
    await build('stripe_checkout', 'stripe_webhook');
    app = shopApp(sandboxWebhookSecret(key())!, { forgets: true });
    await startEnvironment();
    expect(cards()).toEqual([]);
    expect(standing('stripe_webhook').state).toBe('missing');
  });

  it('leaves an existing repair card open when the catalog cannot construct an event', async () => {
    await connect('sandbox');
    await built();
    app = shopApp(sandboxWebhookSecret(key())!, { forgets: true });
    await startEnvironment();
    const card = cards()[0]!;
    const plan = listPlans(key()).find((p) => p.values.billing === 'month')!;
    const ref = getRef(plan.id, 'sandbox', accountOf(key(), 'sandbox')!);
    patchRef(plan.id, 'sandbox', accountOf(key(), 'sandbox')!, { productId: null });
    app = shopApp(sandboxWebhookSecret(key())!);
    await startEnvironment();
    expect(app.asked).toEqual([]);
    const check = readBillingCheck(getDb(), project.id, 'sandbox')!;
    expect(check.unknown.paywall?.reason).toContain('no complete subscription plan');
    expect(check.faults.map((f) => f.item)).toEqual(['stripe_webhook', 'paywall']);
    expect(cards()).toHaveLength(1);
    expect(columnOf(card)).toBe('To Do');
    expect(cards()[0]!.id).toBe(card.id);
    for (const id of ['stripe_checkout', 'stripe_webhook', 'paywall'] as const) {
      expect(standing(id)).toMatchObject({
        state: 'unknown',
        reason: expect.stringContaining('no complete subscription plan'),
      });
      expect(standing(id).reason).not.toContain('did not turn the account to paid');
    }
    expect(billingCheckStanding(getDb(), key(), 'sandbox')).toMatchObject({
      state: 'unknown',
      reason: expect.stringContaining('no complete subscription plan'),
    });
    expect(billingCheckStanding(getDb(), key(), 'sandbox').reason).not.toContain(
      'did not turn the account to paid',
    );
    const rows = await readSetupStatus(deps() as SetupStatusDeps, project, { fresh: true });
    for (const id of ['stripe_checkout', 'stripe_webhook', 'paywall', 'billing_sandbox_check']) {
      expect(rows!.find((row) => row.id === id)).toMatchObject({
        state: 'unknown',
        reason: expect.stringContaining('no complete subscription plan'),
      });
    }
    // Older stored checks have no distinction between current and retained faults.
    getDb()
      .prepare('UPDATE billing_site_checks SET faults = ? WHERE project_id = ? AND kind = ?')
      .run(
        JSON.stringify(check.faults.map(({ observed: _, ...fault }) => fault)),
        project.id,
        'sandbox',
      );
    expect(standing('paywall').state).toBe('unknown');
    expect(billingCheckStanding(getDb(), key(), 'sandbox').state).toBe('unknown');
    await startEnvironment();
    expect(cards()).toHaveLength(1);
    expect(columnOf(cards()[0]!)).toBe('To Do');
    // A later decided pass, not an unknown result, closes the same repair.
    patchRef(plan.id, 'sandbox', accountOf(key(), 'sandbox')!, ref);
    await startEnvironment();
    expect(billingCheckStanding(getDb(), key(), 'sandbox').state).toBe('ready');
    expect(standing('paywall').state).toBe('ready');
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.id).toBe(card.id);
    expect(columnOf(cards()[0]!)).toBe('Done');
  });

  it('keeps an observed signature fault failing when unlock is undecided in the same run', async () => {
    await connect('sandbox');
    await built();
    app = shopApp(sandboxWebhookSecret(key())!, { forgets: true });
    await startEnvironment();
    app = shopApp(sandboxWebhookSecret(key())!, { trusting: true });
    await startEnvironment();
    expect(standing('stripe_webhook')).toMatchObject({
      state: 'failing',
      reason: expect.stringContaining('wrong signature turned an account to paid'),
    });
    expect(standing('paywall').state).toBe('unknown');
    expect(billingCheckStanding(getDb(), key(), 'sandbox')).toMatchObject({
      state: 'missing',
      reason: expect.stringContaining('wrong signature turned an account to paid'),
    });
    expect(billingCheckStanding(getDb(), key(), 'sandbox').reason).not.toContain(
      'did not turn the account to paid',
    );
    expect(cards()).toHaveLength(1);
    expect(columnOf(cards()[0]!)).toBe('To Do');
  });

  it('uses only the product and price of the current sandbox account', async () => {
    await connect('live', 'sandbox');
    await built();
    const plan = listPlans(key()).find((p) => p.values.billing === 'month')!;
    patchRef(plan.id, 'sandbox', accountOf(key(), 'sandbox')!, {
      productId: 'prod_current_sandbox',
    });
    await startEnvironment();
    const catalog = JSON.parse(appPlans(key(), 'sandbox'));
    const expected = catalog.plans.find((p: { billing: string }) => p.billing === 'month');
    expect(
      app.events.find((e) => e.type === 'customer.subscription.created')?.data.object.items.data[0]
        .price,
    ).toMatchObject({ id: expected.priceId, product: expected.productId });
    const live = JSON.parse(appPlans(key(), 'live')).plans.find(
      (p: { billing: string }) => p.billing === 'month',
    );
    expect(expected.priceId).not.toBe(live.priceId);
    expect(expected.productId).not.toBe(live.productId);
  });

  it('asks none that is older than the keys or the last one tried, or that went away', async () => {
    await connect('sandbox');
    await startEnvironment();
    const tried = app.asked.length;
    expect(tried).toBeGreaterThan(0);
    for (const madeAt of [1, environments[0]!.madeAt - 500]) {
      environments = [{ ...environments[0]!, id: `old-${madeAt}`, madeAt }];
      await job.tick();
    }
    expect(app.asked).toHaveLength(tried);
    const before = readBillingCheck(getDb(), project.id, 'sandbox');
    during = () => void (environments = []);
    await startEnvironment();
    expect(readBillingCheck(getDb(), project.id, 'sandbox')).toEqual(before);
  });

  it('asks none without a sandbox, also with a live account', async () => {
    await connect('live');
    app = shopApp('');
    await startEnvironment();
    expect(app.asked).toEqual([]);
    expect(billingCheckStanding(getDb(), key(), 'sandbox').state).toBe('not_needed');
  });

  it('finds the QA and pull request environments that are up, newest first', () => {
    const qa = createQaEnvironmentStore(getDb());
    const id = randomUUID();
    qa.insert({
      ...{ id, runId: randomUUID(), sessionId: null, projectId: project.id, attempt: 1 },
      ...{ orgId: getActiveOrgId(), headSha: 'c'.repeat(40), source: 'preview' },
      ...{ runnerKind: 'local', runnerRef: id, waitingReason: null },
      ...{ deadlineAt: now + 60_000, createdAt: now },
    });
    expect(readyTestEnvironments(project.id)).toEqual([]);
    qa.markReady(id, { host: '10.0.0.2', port: 8080 }, now);
    getDb()
      .prepare(
        `INSERT INTO pr_environments
           (id, project_id, source, pr_number, head_sha, status, generation, url, created_at, updated_at, renewed_at)
         VALUES (?, ?, 'native', 7, ?, 'ready', 2, 'http://10.0.0.3:80', ?, ?, ?)`,
      )
      .run(`env-${id}`, project.id, 'd'.repeat(40), now, now, now + 5);
    expect(readyTestEnvironments(project.id)).toMatchObject([
      { id: `pr:env-${id}:2`, url: 'http://10.0.0.3:80' },
      { id: `qa:${id}`, url: 'http://10.0.0.2:8080', version: 'QA of commit ccccccc' },
    ]);
    expect(readyTestEnvironments('another')).toEqual([]);
  });

  it('is signed with a secret the environment has too, which the Hub makes when none is stored', async () => {
    await connect('sandbox');
    const secret = sandboxWebhookSecret(key())!;
    expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(withTestStripe(project, {}).STRIPE_WEBHOOK_SECRET).toBe(secret);
  });
});

describe('what people and the product owner see', () => {
  const rows = async () =>
    (await readSetupStatus(deps() as SetupStatusDeps, project, { fresh: true }))!.filter(
      (r) =>
        (BILLING_ITEM_IDS as readonly string[]).includes(r.id) || /^billing_.*_check$/.test(r.id),
    );
  const input = async () =>
    (await gatherProductInputs({ project, now, deps: deps() })).find((i) => i.key === 'billing');

  it('a project without an account is fine as it is', async () => {
    const all = await rows();
    expect(all).toHaveLength(7);
    for (const row of all) expect(row).toMatchObject({ state: 'not_needed', start: null });
    expect((await input())!.text).toContain('the app is free');
    await deployAndLook();
    expect(asked).toEqual([]);
  });

  it('the rows, the input and the report follow the checks', async () => {
    await connect('live');
    pricing = '<h2>Starter</h2>';
    await deployAndLook();
    const byId = Object.fromEntries((await rows()).map((r) => [r.id, r]));
    expect(byId.pricing_page).toMatchObject({ state: 'failing' });
    expect(byId.billing_live_check!.reason).toMatch(/not passed\..*"Pro"/);
    const { text } = (await input())!;
    expect(text).toContain('`pricing_page` is failing');
    expect(text).toContain(cards()[0]!.id);
    const { content } = await buildReport({
      ...{ project, orgId: getActiveOrgId(), from: now - 1000, to: now, now },
    });
    const section = content.sections.find((s) => s.key === 'billing')!;
    expect(section.figures.map((f) => [f.key, f.value])).toEqual([
      ['present', 0],
      ['missing', 5],
      ['unknown', 0],
    ]);
    expect(JSON.stringify(section)).toContain('does not list the plan');
  });

  it('ends with the account and with the project', async () => {
    await connect('live');
    pricing = '<h2>Starter</h2>';
    await deployAndLook();
    deleteStripeConnection(key(), 'live');
    expect(new Set(Object.values(states()))).toEqual(new Set(['not_needed']));
    deploy();
    await job.tick();
    expect(asked).toHaveLength(1);
    deleteProjectScopedRows(getStmts(), project);
    expect(readBillingCheck(getDb(), project.id, 'live')).toBeNull();
  });
});

it('leaves a project created without the option alone', async () => {
  await connect('live', 'sandbox');
  delete project.autonomy;
  pricing = '<h2>Starter</h2>';
  await deployAndLook();
  await startEnvironment();
  expect(asked).toEqual([]);
  expect(app.asked).toEqual([]);
  expect(cards()).toEqual([]);
  expect(await readSetupStatus(deps() as SetupStatusDeps, project, { fresh: true })).toBeNull();
  const env = { A: '1' };
  expect(withTestStripe(project, env)).toBe(env);
  expect(appPlans(key(), 'live')).toContain('Pro');
});
