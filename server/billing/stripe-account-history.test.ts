import { randomUUID } from 'crypto';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import { getOrgsDb } from '../orgs.js';
import { standInAccount, standInKey } from '../preview-fixture/stripe-stand-in.js';
import { getRequest } from '../test/helpers.js';
import type { StripeMode } from '../../shared/utils/billingConnection.js';
import {
  accountStretch,
  listAccountPeriods,
  otherAccountPeriods,
  recordStripeAccount,
} from './stripe-account-history.js';
import { STRIPE_ACCOUNT_HISTORY_BACKFILL } from './stripe-connection-schema.js';
import { disconnectStripe, forgetStripe } from './stripe-connection.js';
import { saveStripeConnection } from './stripe-connection-store.js';

let key: { orgId: string; projectId: string };
beforeAll(async () => void (await getRequest()), 60_000);
beforeEach(() => void (key = { orgId: 'org', projectId: randomUUID() }));

const connect = (name: string, at: number, mode: StripeMode = 'live') =>
  saveStripeConnection({
    ...{ ...key, mode, accountId: standInAccount(mode, name), accountFrom: 'stripe' },
    ...{ hubKey: standInKey(mode, 'hub', name), appKey: standInKey(mode, 'app', name) },
    ...{ webhookSecret: null, connectedBy: null, now: at, nextCheckAt: at },
    ...{ managedExpected: true, managedState: 'active', managedFrom: 'person', managedAt: at },
  });
const periods = (mode: StripeMode = 'live') =>
  listAccountPeriods(key, mode).map((p) => [p.accountId, p.connectedAt, p.disconnectedAt]);
const backfill = () => getOrgsDb().exec(STRIPE_ACCOUNT_HISTORY_BACKFILL);

it('has each account with its times, and nothing for new keys of the same one', () => {
  connect('a', 1);
  connect('a', 2);
  connect('b', 3);
  connect('a', 4);
  disconnectStripe(key, 'live', null, 5);
  expect(periods()).toEqual([
    ['acct_livea', 1, 3],
    ['acct_liveb', 3, 4],
    ['acct_livea', 4, 5],
  ]);
});

it('keeps live and sandbox apart', () => {
  connect('a', 1);
  connect('a', 2, 'sandbox');
  connect('b', 3, 'sandbox');
  expect(periods()).toEqual([['acct_livea', 1, null]]);
  expect(periods('sandbox')).toHaveLength(2);
  expect(accountStretch(key, 'live')).toMatchObject({ accountId: 'acct_livea', since: 1 });
});

it('goes on when one account is removed and connected again, and begins anew after another', () => {
  expect(accountStretch(key, 'live')).toBeNull();
  connect('a', 1);
  const first = accountStretch(key, 'live')!;
  disconnectStripe(key, 'live', null, 2);
  connect('a', 3);
  expect(accountStretch(key, 'live')).toEqual(first);
  // All in one moment: the order decides, not the time.
  connect('b', 4);
  connect('a', 4);
  const second = accountStretch(key, 'live')!;
  expect(second).toMatchObject({ accountId: 'acct_livea', since: 4 });
  expect(second.id).not.toBe(first.id);
  const own = { ...key, accountId: 'acct_livea' };
  expect(otherAccountPeriods({ ...key, accountId: 'acct_liveb' }, 'live', 2, 3)).toEqual([]);
  expect(otherAccountPeriods(own, 'live', 0, 9)).toHaveLength(1);
});

it('is undone with a change that is undone', () => {
  connect('a', 1);
  expect(() =>
    getOrgsDb().transaction(() => {
      connect('b', 2);
      throw new Error('undone');
    })(),
  ).toThrow('undone');
  expect(periods()).toEqual([['acct_livea', 1, null]]);
});

it('begins for a connection from before it was kept when its present keys were entered', () => {
  connect('a', 7);
  getOrgsDb().prepare('DELETE FROM stripe_account_history WHERE project_id = ?').run(key.projectId);
  backfill();
  backfill();
  expect(periods()).toEqual([['acct_livea', 7, null]]);
});

it('catches up with an account that an earlier version of the Hub connected', () => {
  connect('b', 9);
  getOrgsDb().prepare('DELETE FROM stripe_account_history WHERE project_id = ?').run(key.projectId);
  recordStripeAccount(key, 'live', 'acct_livea', 1);
  backfill();
  expect(periods()).toEqual([
    ['acct_livea', 1, 9],
    ['acct_liveb', 9, null],
  ]);
});

it('goes with the project, and its ids are not given to a later one', () => {
  connect('a', 1);
  const { id } = accountStretch(key, 'live')!;
  forgetStripe(key);
  expect(periods()).toEqual([]);
  connect('a', 2);
  expect(accountStretch(key, 'live')!.id).toBeGreaterThan(id);
});
