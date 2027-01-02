/**
 * From the line an app prints when Stripe refuses it a session to what the owner is told,
 * with a stand-in for Stripe. The lines go in where a production host hands them over.
 */
import './setup.js';
import { afterEach, beforeEach, expect, describe, it, vi } from 'vitest';
import { noteAppKeyGiven } from '../billing/stripe-app-env.js';
import {
  setStripeTransport,
  type StripeRequest,
  type StripeTransport,
} from '../billing/stripe-client.js';
import {
  getStripeConnection,
  saveAppKeyGiven,
  saveStripeConnection,
} from '../billing/stripe-connection-store.js';
import {
  checkStripeConnection,
  forgetStripe,
  initStripeConnections,
  readBillingConnection,
  stripeFor,
} from '../billing/stripe-connection.js';
import { createStripeConnectionWatch } from '../billing/stripe-connection-watch.js';
import { stripeRefusalLine, type StripeRefusal } from '../billing/stripe-refusal-line.js';
import {
  classifyRefusal,
  parseRefusalLine,
  stripeRefusalsSettled,
} from '../billing/stripe-refusals.js';
import { currentDbHandle } from '../db.js';
import { closeLogsDb, getLogsDb, initLogsDb } from '../logs/logs-db.js';
import { reportSections } from '../operations-report-registry.js';
import '../operations-report-sections/stripe-account.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { insertDomain, patchDomain } from '../preview/production-domains-store.js';
import { planProductionApp } from '../preview/production-app-plan.js';
import {
  getInstance,
  patchInstance,
  savePlan,
  saveRedactionValues,
} from '../preview/production-environment-store.js';
import { storeOutput } from '../preview/production-output.js';
import {
  emptyStripeStandIn,
  standInAccount,
  standInCheckout,
  standInKey,
  stripeStandIn,
} from '../preview-fixture/stripe-stand-in.js';
import { onlyPersonCanFix, setupItems } from '../setup-status-registry.js';
import '../setup-status/stripe-account.js';
import type { Project } from '../types.js';
import {
  connectionBadge,
  managedPaymentsNote,
  refusalNote,
} from '../../shared/utils/billingConnection.js';
import { autonomy } from './autonomy.js';
import { runningApp, setUpEdgeHub } from './production-edge.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ACCOUNT = standInAccount('live', 'Shop');
const APP_KEY = standInKey('live', 'app', 'Shop');

const of = (over: Partial<StripeRefusal> = {}): StripeRefusal => ({
  ...{ session: 'checkout', status: 400, type: 'invalid_request_error', code: null },
  ...over,
});
const NO_REASON = stripeRefusalLine(of());
const NO_WRITE = stripeRefusalLine(of({ status: 403, code: 'more_permissions_required' }));
const NO_PORTAL = stripeRefusalLine(
  of({ session: 'portal', status: 403, code: 'more_permissions_required' }),
);

let hub: ReturnType<typeof setUpEdgeHub>;
let logs: string;
let projects: Project[];
let clock: number;
let asked: StripeRequest[];
let answerAs: StripeTransport;
let notices: Array<{ title: string; message: string; notifyUserIds: string[] }>;
const key = (projectId = 'shop') => ({ orgId: getActiveOrgId(), projectId });
const findProject = (id: string) => projects.find((p) => p.id === id) ?? null;

function connect(projectId = 'shop', account = 'Shop', mode: 'live' | 'sandbox' = 'live') {
  saveStripeConnection({
    ...{ ...key(projectId), mode, accountId: standInAccount(mode, account), accountFrom: 'stripe' },
    ...{ hubKey: standInKey(mode, 'hub', account), appKey: standInKey(mode, 'app', account) },
    ...{ webhookSecret: null, connectedBy: 'u1', managedExpected: true, managedState: 'active' },
    ...{ managedFrom: 'person', managedAt: clock, now: clock, nextCheckAt: clock + 300 * DAY },
  });
}
/** An app that visitors get, started with the app key of an account. */
function running(projectId = 'shop', account = 'Shop', id?: string) {
  const made = runningApp(projectId, 20001, id, id ?? 'live');
  patchInstance(made, { liveSince: clock });
  saveAppKeyGiven(key(projectId), made, standInKey('live', 'app', account), clock);
  return made;
}
async function prints(texts: string[], { id = 'run-shop', project = 'shop', at = clock } = {}) {
  const lines = texts.map((text, n) => ({
    at: new Date(at).toISOString().replace('Z', `${String(++printed + n).padStart(6, '0')}Z`),
    ...{ stream: 'stdout' as const, text },
  }));
  const batch = { instanceId: id, service: 'web', lines, cut: false };
  storeOutput({
    ...{ project: findProject(project)!, instance: getInstance(id)!, batch, now: clock },
    mask: (line) => line,
  });
  await stripeRefusalsSettled();
}
let printed = 0;
const live = (projectId = 'shop') => readBillingConnection(findProject(projectId)!, true).live!;
const titles = () => notices.map((n) => n.title);
const later = (ms: number) => {
  clock += ms;
  vi.setSystemTime(clock);
};
const watch = () =>
  createStripeConnectionWatch({
    ...{ findProject, projectViewers: () => [], now: () => clock },
    orgs: () => [{ orgId: getActiveOrgId(), handle: currentDbHandle(), error: null } as never],
    notify: async (event) => {
      notices.push(event as never);
      return { settled: event.notifyUserIds as string[] };
    },
  });
const round = () => watch().tick();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock = Date.UTC(2027, 0, 1, 12);
  vi.setSystemTime(clock);
  hub = setUpEdgeHub();
  logs = mkdtempSync(path.join(tmpdir(), 'refusals-'));
  closeLogsDb();
  initLogsDb(logs);
  emptyStripeStandIn();
  projects = ['shop', 'other'].map(
    (id) => ({ id, name: id, autonomy: autonomy(), agents: [] }) as unknown as Project,
  );
  projects.push({ id: 'plain', name: 'plain', agents: [] } as unknown as Project);
  initStripeConnections({ projectName: ({ projectId }) => projectId });
  asked = [];
  notices = [];
  printed = 0;
  answerAs = stripeStandIn;
  setStripeTransport((r) => {
    asked.push(r);
    return answerAs(r);
  });
  connect();
  running();
  later(MINUTE);
});
afterEach(() => {
  vi.useRealTimers();
  closeLogsDb();
  rmSync(logs, { recursive: true, force: true });
  hub.tearDown();
});

describe('what a line means', () => {
  it.each([
    [of({ status: 403, code: 'more_permissions_required' }), 'checkout_permission'],
    [
      of({ session: 'portal', status: 403, code: 'more_permissions_required' }),
      'portal_permission',
    ],
    [of(), 'checkout'],
    // A 403 can also be a blocked address.
    [of({ status: 403 }), 'unknown'],
    [of({ session: 'portal' }), 'unknown'],
    [of({ code: 'managed_payments_something' }), 'unknown'],
    [of({ status: 402 }), 'unknown'],
    [of({ code: 'resource_missing' }), 'other'],
    [of({ code: 'parameter_unknown' }), 'other'],
    [of({ status: 401 }), 'other'],
    [of({ status: 401, code: 'api_key_expired' }), 'other'],
    [of({ status: 429, code: 'rate_limit' }), 'other'],
    [of({ status: 500, type: 'api_error' }), 'other'],
    [of({ type: 'idempotency_error' }), 'other'],
  ] as const)('%o: %s', (refusal, meaning) => expect(classifyRefusal(refusal)).toBe(meaning));

  it('is taken from exactly the documented line', () => {
    expect(parseRefusalLine(NO_WRITE)).toEqual(
      of({ status: 403, code: 'more_permissions_required' }),
    );
    for (const text of [
      ` ${NO_REASON}`,
      `${NO_REASON} `,
      `${NO_REASON}\n`,
      `${NO_REASON}\n${NO_REASON}`,
      `INFO ${NO_REASON}`,
      `${NO_REASON} customer=a@example.com`,
      NO_REASON.toLowerCase(),
      NO_REASON.replace('status=400', 'status=200'),
      NO_REASON.replace('status=400', 'status=4000'),
      NO_REASON.replace('session=checkout', 'session=refund'),
      NO_REASON.replace('code=none', 'code=<b>x</b>'),
      NO_REASON.replace(' code=none', ''),
      NO_REASON.replace('code=none', `code=${'a'.repeat(65)}`),
      `${NO_REASON}${' '.repeat(100_000)}`,
      '',
    ]) {
      expect(parseRefusalLine(text), text.slice(0, 120)).toBeNull();
    }
  });
});

describe('a live checkout refused without a code', () => {
  it('is told once, without claiming why, however often it is printed', async () => {
    for (let n = 0; n < 5; n++) {
      await prints(Array.from({ length: 200 }, () => NO_REASON));
      await round();
      later(MINUTE);
    }
    expect(titles()).toEqual(['shop: Stripe refuses checkouts']);
    expect(notices[0]!.notifyUserIds).toEqual(['owner-1']);
    expect(notices[0]!.message).toContain('One cause is that Managed Payments is not active');
    expect(notices[0]!.message).toContain('could not confirm it');
    const c = live();
    expect(c.refusals).toMatchObject([{ what: 'checkout', since: clock - 5 * MINUTE }]);
    expect(c.refusals[0]!.lastAt).toBe(clock - MINUTE);
    expect(connectionBadge(c)).toEqual({ label: 'Checkouts refused', tone: 'error' });
    expect(managedPaymentsNote(c.managedPayments, c.refusals)).toMatch(
      /^Not certain\. Stripe has refused live checkouts since 2027-01-01 12:01 UTC/,
    );
    expect(refusalNote(c.refusals[0]!)).toContain('not confirmed by Stripe');
  });

  it('leaves what is known of the keys and of Managed Payments as it was', async () => {
    // A parameter the app got wrong can come without a code as well.
    const before = getStripeConnection(key(), 'live')!;
    await prints([NO_REASON]);
    await round();
    const { refusals, notified, ...after } = getStripeConnection(key(), 'live')!;
    expect(before).toMatchObject(after);
    expect(after).toMatchObject({ managedState: 'active', state: 'working', problems: [] });
    expect([refusals.length, notified]).toEqual([1, ['checkout']]);
    expect(titles().join()).not.toContain('Managed Payments');
  });

  it('asks Stripe once before it counts, with a read, and then once a round', async () => {
    await prints([NO_REASON, NO_REASON]);
    const look = { method: 'GET', path: '/v1/checkout/sessions', key: APP_KEY };
    expect(asked).toMatchObject([look]);
    await prints([NO_REASON]);
    expect(asked).toHaveLength(1);
    await round();
    expect(asked).toHaveLength(2);
    expect(asked[1]).toMatchObject(look);
  });

  it('ends with one notice once Stripe has a newer checkout with Managed Payments', async () => {
    await prints([NO_REASON]);
    await round();
    later(20 * MINUTE);
    standInCheckout(ACCOUNT, clock - MINUTE);
    await round();
    await round();
    await checkStripeConnection(key(), 'live', () => clock);
    await round();
    expect(titles()).toEqual(['shop: Stripe refuses checkouts', 'shop: checkouts work again']);
    expect(notices[1]!.message).toContain('uses Managed Payments, so that is active');
    const c = live();
    expect(c).toMatchObject({
      ...{ refusals: [], managedPayments: { state: 'active', from: 'stripe' } },
    });
    expect(connectionBadge(c).label).toBe('Connected');
  });

  it('is not held open by a line that is printed over and over while checkouts work', async () => {
    await prints([NO_REASON]);
    later(20 * MINUTE);
    standInCheckout(ACCOUNT, clock);
    later(MINUTE);
    await prints([NO_REASON]);
    await round();
    expect(live().refusals).toEqual([]);
  });

  it('keeps the newest time of reports that came while Stripe was asked', async () => {
    let answer = () => {};
    const held = new Promise<void>((r) => (answer = r));
    answerAs = async (r) => {
      await held;
      return stripeStandIn(r);
    };
    const first = clock;
    const works = [prints([NO_REASON])];
    later(30 * MINUTE);
    works.push(prints([NO_REASON]), prints([NO_REASON], { at: clock - 5 * MINUTE }));
    answer();
    await Promise.all(works);
    answerAs = stripeStandIn;
    expect(live().refusals).toEqual([{ what: 'checkout', since: first, lastAt: clock }]);
    // One from between the two ends nothing.
    standInCheckout(ACCOUNT, clock - 15 * MINUTE);
    await round();
    expect(live().refusals).toHaveLength(1);
  });

  it('counts a refusal from more than ten minutes after the checkout that contradicted one', async () => {
    standInCheckout(ACCOUNT, clock);
    later(9 * MINUTE);
    await prints([NO_REASON]);
    expect(live().refusals).toEqual([]);
    later(5 * MINUTE);
    await prints([NO_REASON]);
    expect(live().refusals).toHaveLength(1);
  });

  it('is not ended by a checkout from before it', async () => {
    standInCheckout(ACCOUNT, clock);
    later(15 * MINUTE);
    await prints([NO_REASON]);
    await round();
    expect(live().refusals).toHaveLength(1);
  });

  it('says that Managed Payments is off when the newer checkout was made without it', async () => {
    await prints([NO_REASON]);
    later(20 * MINUTE);
    standInCheckout(ACCOUNT, clock, { managed: false });
    await round();
    expect(titles()).toEqual([
      'shop: Stripe refuses checkouts',
      'shop: Managed Payments is turned off',
      'shop: checkouts work again',
    ]);
    expect(connectionBadge(live()).label).toBe('Managed Payments off');
  });

  it('is contradicted by a checkout just before or after it, and then not asked about again', async () => {
    standInCheckout(ACCOUNT, clock);
    later(5 * MINUTE);
    for (let n = 0; n < 5; n++) await prints([NO_REASON]);
    await round();
    expect(titles()).toEqual([]);
    expect(live().refusals).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it('stands as reported when Stripe gives no answer', async () => {
    answerAs = () => Promise.reject(new Error('down'));
    await prints([NO_REASON]);
    expect(live().refusals).toHaveLength(1);
  });

  it('is told at most once a day when it comes and goes', async () => {
    for (let n = 0; n < 4; n++) {
      await prints([NO_REASON]);
      await round();
      later(20 * MINUTE);
      standInCheckout(ACCOUNT, clock);
      await round();
      later(20 * MINUTE);
    }
    expect(titles()).toHaveLength(2);
    await prints([NO_REASON]);
    await round();
    expect(live().refusals).toHaveLength(1);
    expect(titles()).toHaveLength(2);
    later(DAY);
    await round();
    expect(titles()).toHaveLength(3);
  });
});

describe('what changes nothing', () => {
  const nothing = async () => {
    await round();
    expect(live().refusals).toEqual([]);
    expect(connectionBadge(live()).label).toBe('Connected');
    expect(titles()).toEqual([]);
    expect(asked).toEqual([]);
  };

  it('is a refusal for another or an unrecognized reason', async () => {
    await prints([
      stripeRefusalLine(of({ code: 'resource_missing' })),
      stripeRefusalLine(of({ code: 'never_heard_of' })),
      stripeRefusalLine(of({ status: 401 })),
      stripeRefusalLine(of({ status: 429, code: 'rate_limit' })),
      `${NO_REASON} and more`,
    ]);
    await nothing();
  });

  it('is a line of an instance visitors do not get', async () => {
    running('shop', 'Shop', 'run-next');
    await prints([NO_REASON]);
    await nothing();
  });

  it('is a line of an app that has another app key, or from before the keys', async () => {
    await prints([NO_REASON], { at: clock - 10 * MINUTE });
    saveAppKeyGiven(key(), 'run-shop', standInKey('live', 'app', 'Earlier'), clock - MINUTE);
    await prints([NO_REASON]);
    await nothing();
  });

  it('is a line while only a sandbox is connected', async () => {
    forgetStripe(key());
    connect('shop', 'Shop', 'sandbox');
    await prints([NO_REASON]);
    await round();
    expect(readBillingConnection(findProject('shop')!, true)).toMatchObject({
      ...{ live: null, sandbox: { refusals: [] } },
    });
    expect([titles(), asked]).toEqual([[], []]);
  });

  it('is a line of a project created without the option', async () => {
    connect('plain', 'Plain');
    running('plain', 'Plain');
    const plain = findProject('plain')!;
    await prints([NO_REASON], { id: 'run-plain', project: 'plain' });
    await round();
    expect(readBillingConnection(plain, true).live!.refusals).toEqual([]);
    expect([titles(), asked]).toEqual([[], []]);
  });

  it('is a line about an account that was replaced before it was dealt with', async () => {
    let answer = () => {};
    const held = new Promise<void>((r) => (answer = r));
    answerAs = async (r) => {
      await held;
      return stripeStandIn(r);
    };
    const work = prints([NO_REASON, NO_WRITE]);
    later(MINUTE);
    connect('shop', 'Second');
    answer();
    await work;
    await round();
    expect(live()).toMatchObject({ accountId: 'acct_liveSecond', refusals: [], problems: [] });
    expect(titles()).toEqual([]);
  });

  it('is a failure on the way: the lines are kept', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getOrgsDb().exec('DROP TABLE stripe_app_keys');
    await prints([NO_REASON, 'next']);
    const bodies = getLogsDb().prepare('SELECT body FROM log_records').pluck().all();
    expect(bodies).toEqual([NO_REASON, 'next']);
  });
});

describe('an app key without a permission', () => {
  it('is named in one notice and on the page, and Managed Payments is left alone', async () => {
    await prints([NO_WRITE, NO_WRITE]);
    await prints([NO_WRITE]);
    await round();
    expect(titles()).toEqual(['shop: the App key cannot start checkouts']);
    expect(notices[0]!.message).toContain('"Checkout Sessions"');
    const c = live();
    expect(connectionBadge(c)).toEqual({ label: 'Key problem', tone: 'error' });
    expect(refusalNote(c.refusals[0]!)).toContain('does not have Write on "Checkout Sessions"');
    expect(managedPaymentsNote(c.managedPayments, c.refusals)).toMatch(/^Active/);
    expect(c.managedPayments.state).toBe('active');
    // A claim stops nothing of the Hub's own.
    expect(stripeFor(key(), 'live').ok).toBe(true);
  });

  it('is confirmed for writing by a later checkout, which ends it', async () => {
    const unconfirmed = () => live().unconfirmedWrites.map((w) => w.permission);
    await prints([NO_WRITE]);
    expect(unconfirmed()).toContain('Checkout Sessions');
    later(20 * MINUTE);
    standInCheckout(ACCOUNT, clock - MINUTE);
    await round();
    expect(unconfirmed()).not.toContain('Checkout Sessions');
    expect(unconfirmed()).toContain('Customer Portal');
    expect(connectionBadge(live()).label).toBe('Connected');
    expect(titles()).toEqual([
      'shop: the App key cannot start checkouts',
      'shop: the App key can start checkouts again',
    ]);
  });

  it('is not confirmed by a checkout of an app that has another key', async () => {
    saveAppKeyGiven(key(), 'run-shop', standInKey('live', 'app', 'Earlier'), clock);
    later(MINUTE);
    standInCheckout(ACCOUNT, clock);
    await checkStripeConnection(key(), 'live', () => clock);
    expect(live().unconfirmedWrites.map((w) => w.permission)).toContain('Checkout Sessions');
  });

  it('names the portal apart, which only new keys end', async () => {
    await prints([NO_PORTAL]);
    later(20 * MINUTE);
    standInCheckout(ACCOUNT, clock);
    await round();
    expect(titles()).toEqual(['shop: the App key cannot open the customer portal']);
    expect(live().refusals.map(refusalNote).join()).toContain('"Customer Portal"');
    expect(live().refusals.map(refusalNote).join()).not.toContain('Checkout Sessions');
    connect();
    expect(live().refusals).toEqual([]);
  });

  const withoutRead: StripeTransport = (r) =>
    r.key === APP_KEY && r.path === '/v1/billing_portal/configurations'
      ? stripeStandIn({ ...r, path: '/v1/nothing' })
      : stripeStandIn(r);

  it('becomes what Stripe itself says when it denies the read as well', async () => {
    answerAs = withoutRead;
    await prints([NO_PORTAL, NO_PORTAL]);
    await prints([NO_PORTAL]);
    await round();
    expect(live()).toMatchObject({
      ...{ state: 'broken', refusals: [] },
      problems: ['The App key does not have the permission "Customer Portal", which it needs.'],
    });
    expect(titles()).toEqual(['shop: a Stripe key stopped working']);
  });

  it('is not told twice when the daily check confirms it later', async () => {
    await prints([NO_PORTAL]);
    answerAs = withoutRead;
    await checkStripeConnection(key(), 'live', () => clock);
    await round();
    expect(live()).toMatchObject({ state: 'broken', refusals: [] });
    expect(titles()).toEqual(['shop: the App key cannot open the customer portal']);
    answerAs = stripeStandIn;
    await checkStripeConnection(key(), 'live', () => clock);
    await round();
    expect(titles()[1]).toBe('shop: the Stripe keys work again');
  });
});

describe('an account that something outside Agent Hub uses as well', () => {
  const unconfirmed = () => live().unconfirmedWrites.map((w) => w.permission);
  const elsewhere = [
    ['another app', { returnsTo: 'https://elsewhere.example' }],
    ['a Payment Link that leads to this app', { paymentLink: 'plink_1' }],
  ] as const;

  it.each(elsewhere)('a checkout of %s ends nothing and confirms no key', async (_, whose) => {
    await prints([NO_WRITE]);
    later(20 * MINUTE);
    standInCheckout(ACCOUNT, clock, whose);
    await round();
    await checkStripeConnection(key(), 'live', () => clock);
    await round();
    expect(live().refusals).toMatchObject([{ what: 'checkout_permission' }]);
    expect(unconfirmed()).toContain('Checkout Sessions');
    expect(titles()).toEqual(['shop: the App key cannot start checkouts']);
    // The app's own does both, behind theirs.
    standInCheckout(ACCOUNT, clock - 1000);
    later(1000);
    await round();
    expect(live().refusals).toEqual([]);
    expect(unconfirmed()).not.toContain('Checkout Sessions');
  });

  it.each(elsewhere)('a checkout of %s does not contradict a refusal', async (_, whose) => {
    standInCheckout(ACCOUNT, clock, whose);
    later(MINUTE);
    await prints([NO_REASON]);
    await round();
    expect(live().refusals).toHaveLength(1);
    expect(titles()).toEqual(['shop: Stripe refuses checkouts']);
  });

  it('knows the app by its own domain too', async () => {
    const id = insertDomain(key(), [{ hostname: 'shop.example', redirects: false }], clock);
    patchDomain(id, { state: 'live' });
    for (const returnsTo of ['https://shop.example', 'https://shop.example-apps.com']) {
      await prints([NO_REASON]);
      expect(live().refusals).toHaveLength(1);
      later(20 * MINUTE);
      standInCheckout(ACCOUNT, clock, { returnsTo });
      await round();
      expect(live().refusals).toEqual([]);
      later(20 * MINUTE);
    }
  });
});

describe('an app that runs since before its key was noted', () => {
  const EARLIER = standInKey('live', 'app', 'Earlier');
  /** As the earlier Hub left it: a plan that takes the key, and the secrets it was given. */
  function before(secrets: string[], { takes = true, createdAt = clock } = {}) {
    const db = getOrgsDb();
    db.exec('DELETE FROM stripe_app_keys');
    db.prepare('UPDATE production_instances SET created_at = ?').run(createdAt);
    const plan = planProductionApp(
      {
        services: {
          web: { environment: { STRIPE_SECRET_KEY: takes ? 'agent-hub-stripe-app-key' : '' } },
        },
      },
      { size: 'small', service: 'web', port: 3000, health: '/', healthTimeoutMs: MINUTE },
      { web: { image: 'agent-hub-app/a:0', volumes: [], hasHealthcheck: false } },
    );
    savePlan('run-shop', plan);
    saveRedactionValues('run-shop', secrets);
    later(MINUTE);
  }
  const old = () => clock - DAY;

  it.each([
    ['it only ever had that key', [APP_KEY, 'db-password'], old],
    [
      'it was made after the key was entered, from a version with another',
      [EARLIER, APP_KEY],
      () => clock,
    ],
  ] as const)('is heard without a new start when %s', async (_, secrets, createdAt) => {
    before([...secrets], { createdAt: createdAt() });
    expect(live().appHasKey).toBe(true);
    await prints([NO_WRITE]);
    await round();
    expect(live().refusals).toHaveLength(1);
    later(20 * MINUTE);
    standInCheckout(ACCOUNT, clock);
    await round();
    expect(live().refusals).toEqual([]);
    expect(live().unconfirmedWrites.map((w) => w.permission)).not.toContain('Checkout Sessions');
  });

  it.each([
    ['another key', [EARLIER], {}],
    ['either of two keys', [EARLIER, APP_KEY], {}],
    ['no key, as it was built before one was connected', [APP_KEY], { takes: false }],
  ] as const)(
    'is not heard with %s, and the page says so until a start',
    async (_, secrets, over) => {
      before([...secrets], { createdAt: old(), ...over });
      await prints([NO_REASON]);
      expect(live()).toMatchObject({ refusals: [], appHasKey: false });
      saveAppKeyGiven(key(), 'run-shop', APP_KEY, clock);
      later(MINUTE);
      await prints([NO_REASON]);
      expect(live()).toMatchObject({ refusals: [{ what: 'checkout' }], appHasKey: true });
    },
  );

  it('is said of nothing that does not run, and of no sandbox', () => {
    connect('shop', 'Shop', 'sandbox');
    connect('other', 'Other');
    expect(live('other').appHasKey).toBeNull();
    expect(readBillingConnection(findProject('shop')!, true).sandbox!.appHasKey).toBeNull();
  });
});

it('goes by its own checkouts in an account it shares', async () => {
  connect('other', 'Shop');
  await prints([NO_REASON]);
  later(20 * MINUTE);
  standInCheckout(ACCOUNT, clock, { returnsTo: 'https://other.example-apps.com' });
  await round();
  expect(live().refusals).toHaveLength(1);
  later(MINUTE);
  standInCheckout(ACCOUNT, clock);
  await round();
  expect(live().refusals).toEqual([]);
  expect(live('other').refusals).toEqual([]);
});

describe('an account with many checkouts of another project', () => {
  const others = (count: number, at: number) => {
    for (let n = 0; n < count; n++) {
      standInCheckout(ACCOUNT, at, { returnsTo: 'https://other.example-apps.com' });
    }
  };
  beforeEach(() => connect('other', 'Shop'));

  it('still finds the one that ends a refusal beyond the first page', async () => {
    await prints([NO_REASON]);
    later(MINUTE);
    standInCheckout(ACCOUNT, clock);
    later(MINUTE);
    others(250, clock);
    later(MINUTE);
    await round();
    expect(live().refusals).toEqual([]);
    expect(titles()).toEqual(['shop: Stripe refuses checkouts', 'shop: checkouts work again']);
  });

  it('goes on where it stopped when there are more than it reads at once', async () => {
    await prints([NO_REASON]);
    later(MINUTE);
    standInCheckout(ACCOUNT, clock);
    later(MINUTE);
    others(1200, clock);
    later(MINUTE);
    asked = [];
    await round();
    expect(asked).toHaveLength(5);
    expect(live().refusals).toHaveLength(1);
    // Newer ones do not push it out of reach.
    later(10 * MINUTE);
    others(1200, clock - MINUTE);
    await round();
    expect(live().refusals).toHaveLength(1);
    await round();
    expect(live().refusals).toEqual([]);
    expect(titles()).toHaveLength(2);
  });

  it('goes on after a page Stripe did not answer, and then with what is newer', async () => {
    await prints([NO_REASON]);
    later(MINUTE);
    others(150, clock);
    later(MINUTE);
    answerAs = (r) =>
      r.params.starting_after ? Promise.reject(new Error('down')) : stripeStandIn(r);
    await round();
    answerAs = stripeStandIn;
    await round();
    expect(live().refusals).toHaveLength(1);
    standInCheckout(ACCOUNT, clock);
    later(MINUTE);
    await round();
    expect(live().refusals).toEqual([]);
  });

  it('tells nobody before it has read all that may contradict it', async () => {
    standInCheckout(ACCOUNT, clock);
    others(1100, clock + 1000);
    later(5 * MINUTE);
    await prints([NO_REASON]);
    await round();
    // Two looks of 500 each are not all of them.
    expect(titles()).toEqual([]);
    later(10 * MINUTE);
    await round();
    await round();
    expect(live().refusals).toEqual([]);
    expect(titles()).toEqual([]);
  });

  it('tells it once the search ends without a contradiction', async () => {
    others(1100, clock);
    later(5 * MINUTE);
    await prints([NO_REASON]);
    await round();
    expect(titles()).toEqual([]);
    later(10 * MINUTE);
    await round();
    await round();
    expect(live().refusals).toHaveLength(1);
    expect(titles()).toEqual(['shop: Stripe refuses checkouts']);
  });

  it('sees a contradiction behind them', async () => {
    standInCheckout(ACCOUNT, clock);
    others(150, clock + 1000);
    later(MINUTE);
    await prints([NO_REASON]);
    await round();
    expect(live().refusals).toEqual([]);
    expect(titles()).toEqual([]);
  });
});

it('remembers the key of an instance that takes one, and only then', () => {
  const given = () =>
    getOrgsDb()
      .prepare('SELECT instance_id FROM stripe_app_keys ORDER BY instance_id')
      .pluck()
      .all();
  const plan = (value: string) => ({ services: [{ env: { K: value } }] }) as never;
  noteAppKeyGiven(key(), 'a', plan('nothing'), clock);
  noteAppKeyGiven(key(), 'b', plan('agent-hub-stripe-app-key'), clock);
  expect(given()).toEqual(['b', 'run-shop']);
  expect(JSON.stringify(getOrgsDb().prepare('SELECT * FROM stripe_app_keys').all())).not.toContain(
    APP_KEY,
  );
  forgetStripe(key());
  expect(given()).toEqual([]);
});

it('shows in the setup status and waits for the owner in the report, as nobody else can help', async () => {
  const report = () =>
    reportSections()
      .find((s) => s.key === 'stripe_account')!
      .read({ project: findProject('shop')!, orgId: getActiveOrgId(), from: 0, to: 0, now: clock });
  const setup = () =>
    setupItems()
      .find((i) => i.id === 'stripe_account')!
      .check({ project: findProject('shop')!, org: currentDbHandle() } as never);
  expect(await report()).toBeNull();
  await prints([NO_WRITE]);
  expect(await setup()).toMatchObject({
    ...{ state: 'unknown', reason: expect.stringContaining('"Checkout Sessions"') },
  });
  expect(await report()).toMatchObject({
    waiting: [{ detail: expect.stringContaining('"Checkout Sessions"') }],
  });
  expect(onlyPersonCanFix('stripe_account')).toBe(true);
  expect(getStripeConnection(key(), 'live')!.state).toBe('working');
});
