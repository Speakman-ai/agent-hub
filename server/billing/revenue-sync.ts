/**
 * Reads what the live Stripe account of each self-running project earned
 * (`revenue-sync` in `hub-jobs.ts`, which a second Hub does not run). It only reads and
 * costs nothing, so a pause, a cap or turning the option off does not hold it. A sandbox is
 * never read: what happens there is test data.
 *
 * The money comes from Stripe's balance transactions, oldest first in windows of time. A
 * window is stored whole and then marked as read, so a round that is cut short goes on
 * there. Each round begins two days before the last one ended. Rows have Stripe's ids, so
 * what is read twice is counted once.
 *
 * Refunds and disputes are read after the ledger, which says what became of old ones too.
 * The invariant: every refund and dispute is stored as it was after the last ledger entry
 * about it from before `records_until`. Only a round that stored all of them moves that
 * mark, together with them. What is still to be read is worked out from the stored entries
 * after the mark, never from what this round has seen, so an entry stored by a round that
 * then failed, or by a Hub that was stopped, is not lost.
 *
 * A round that fails changes no figure. It is noted, and tried again later and later;
 * `revenue-figures.ts` then stops showing figures that are too old.
 */
import { setTimeout as sleepFor } from 'timers/promises';
import { getAllOrgs } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import {
  StripeRefusedError,
  StripeUnreachableError,
  type HubStripe,
  type StripeParams,
  type StripeReadable,
} from './stripe-client.js';
import { stripeFor } from './stripe-connection.js';
import {
  getStripeConnection,
  listStripeConnectionOrgs,
  listStripeProjects,
} from './stripe-connection-store.js';
import {
  SETTLED,
  UnexpectedAnswer,
  disputeRow,
  isDisputeId,
  isRefundId,
  ledgerRow,
  refundRow,
  subscriptionRow,
} from './revenue-objects.js';
import {
  forgetRevenueOfOtherOrgs,
  getRevenueSync,
  inRevenueTransaction,
  ledgerSources,
  noteFailedRenewals,
  saveDisputes,
  saveLedger,
  saveRefunds,
  saveRevenueSync,
  saveSnapshot,
  saveSubscriptions,
  saveTrials,
  unsettledRecords,
  type RevenueKey,
  type RevenueSync,
} from './revenue-store.js';
import { endedTrials, subscriptionSnapshot } from './revenue-subscriptions.js';

/** Looks for accounts that are due. */
export const REVENUE_SYNC_CRON = '*/10 * * * *';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/**
 * Stripe allows 10,000 reads a month to an account that sells nothing. A round of a small
 * account is five, so an hour between two leaves room for the daily check of the keys.
 */
const EVERY_MS = 55 * MINUTE;
const LONGEST_RETRY_MS = 6 * 60 * MINUTE;
/** How far back the first round reads. Goals keep their values as long. */
export const REVENUE_HISTORY_DAYS = 400;
const WINDOW_MS = 30 * DAY;
const OVERLAP_MS = 2 * DAY;
const PAGE = 100;
/** Between tries of one request, before chance is added. */
const WAITS_MS = [1_000, 3_000, 9_000];

/** Why a round gave nothing, in words for people. */
class RoundFailed extends Error {}
/** The keys were replaced or removed meanwhile, or the project deleted. Nothing is stored. */
class ConnectionGone extends Error {}

const midnight = (at: number): number => Math.floor(at / DAY) * DAY;

/** Stripe's own words can hold ids and amounts of a buyer, so they are not passed on. */
function reasonOf(err: unknown): string {
  if (err instanceof RoundFailed || err instanceof UnexpectedAnswer) return err.message;
  if (err instanceof StripeUnreachableError) return err.message;
  if (err instanceof StripeRefusedError) {
    if (err.status === 429) return 'Stripe asked Agent Hub to send fewer requests.';
    if (err.status === 401) return 'Stripe does not accept the Hub key.';
    if (err.permissionMissing) return 'The Hub key lacks a permission it needs for this.';
    return `Stripe answered ${err.status}.`;
  }
  console.error('[revenue] a round failed:', err);
  return 'Agent Hub could not work with what Stripe answered.';
}

const passes = (err: unknown): boolean =>
  err instanceof StripeUnreachableError ||
  (err instanceof StripeRefusedError && (err.status === 429 || err.status >= 500));

export interface RevenueSyncDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  /** 0 to 1. */
  chance?: () => number;
  /** Runs after every look, also when no account was due (`billing-events-review.ts`). */
  review?: () => Promise<void>;
}

export function createRevenueSync(deps: RevenueSyncDeps = {}) {
  const { now = Date.now, sleep = sleepFor, chance = Math.random, review } = deps;

  async function ask<T>(
    stripe: HubStripe,
    what: StripeReadable,
    id: string | null,
    params: StripeParams = {},
  ): Promise<T> {
    for (let tries = 0; ; tries++) {
      try {
        return await stripe.read<T>(what, id, params);
      } catch (err) {
        const wait = WAITS_MS[tries];
        if (wait === undefined || !passes(err)) throw err;
        await sleep(wait * (1 + chance()));
      }
    }
  }

  /** Every object of a list. Stripe gives the newest first, in pages. */
  async function listAll<T>(
    stripe: HubStripe,
    what: StripeReadable,
    params: StripeParams,
    rowOf: (o: Record<string, any>) => T & { id: string },
  ): Promise<T[]> {
    const rows: Array<T & { id: string }> = [];
    for (;;) {
      const last = rows.at(-1)?.id;
      const page = await ask<{ data?: unknown; has_more?: unknown }>(stripe, what, null, {
        ...{ ...params, limit: PAGE },
        ...(last && { starting_after: last }),
      });
      // An answer that is cut off must not pass for an empty account.
      if (!Array.isArray(page?.data) || typeof page.has_more !== 'boolean') {
        throw new UnexpectedAnswer(what.replace('_', ' '));
      }
      rows.push(...page.data.map(rowOf));
      if (!page.has_more) return rows;
      if (page.data.length === 0) throw new UnexpectedAnswer(what.replace('_', ' '));
    }
  }

  const since = (from: number, before?: number): StripeParams => ({
    created: { gte: from / 1000, ...(before !== undefined && { lt: before / 1000 }) },
  });

  async function readAll(key: RevenueKey, sync: RevenueSync, stripe: HubStripe): Promise<void> {
    /** To be called after every await and before anything is stored. */
    const stillThere = (): void => {
      const c = getStripeConnection(key, 'live');
      if (c?.id !== sync.connectionId) throw new ConnectionGone();
    };
    const startedAt = Math.floor(now() / 1000) * 1000;

    const balance = await ask<Record<string, any>>(stripe, 'balance', null);
    if (!Array.isArray(balance?.available)) throw new UnexpectedAnswer('the balance');
    const currencies = [...new Set(balance.available.map((b: any) => String(b.currency)))];

    let from = Math.max(sync.readFrom, sync.ledgerUntil - OVERLAP_MS);
    while (from < startedAt) {
      const to = Math.min(from + WINDOW_MS, startedAt);
      const rows = await listAll(stripe, 'balance_transactions', since(from, to), ledgerRow);
      stillThere();
      const ledgerUntil = Math.max(sync.ledgerUntil, to);
      inRevenueTransaction(() => {
        saveLedger(key, rows);
        saveRevenueSync(key, { ...sync, ledgerUntil });
      });
      // Once it is stored: a round that fails writes this down again.
      sync.ledgerUntil = ledgerUntil;
      from = to;
    }

    const openSince = Math.max(sync.readFrom, (sync.recordsUntil ?? sync.readFrom) - OVERLAP_MS);
    /** The new ones, those that can still change, and those the ledger has news of. */
    async function records<T extends { id: string }>(
      what: 'refunds' | 'disputes',
      rowOf: (o: Record<string, any>) => T,
      isOne: (id: string) => boolean,
    ): Promise<T[]> {
      const params = { ...since(openSince), expand: ['data.charge'] };
      const rows = await listAll<T>(stripe, what, params, rowOf);
      const have = new Set(rows.map((r) => r.id));
      const again = [
        ...unsettledRecords(key, what, SETTLED[what]),
        ...ledgerSources(key, openSince).filter(isOne),
      ];
      for (const id of new Set(again)) {
        if (have.has(id)) continue;
        try {
          rows.push(rowOf(await ask(stripe, what, id, { expand: ['charge'] })));
        } catch (err) {
          if (!(err instanceof StripeRefusedError && err.status === 404)) throw err;
        }
      }
      return rows;
    }
    const refunds = await records('refunds', refundRow, isRefundId);
    const disputes = await records('disputes', disputeRow, isDisputeId);
    const every = { status: 'all' };
    const subscriptions = await listAll(stripe, 'subscriptions', every, subscriptionRow);

    stillThere();
    inRevenueTransaction(() => {
      saveRefunds(key, refunds);
      saveDisputes(key, disputes);
      saveSubscriptions(key, subscriptions);
      saveTrials(key, endedTrials(subscriptions, startedAt));
      noteFailedRenewals(key, subscriptions, startedAt);
      saveSnapshot(key, startedAt, subscriptionSnapshot(subscriptions));
      saveRevenueSync(key, {
        ...{
          ...sync,
          currencies,
          readUntil: startedAt,
          recordsUntil: startedAt,
          failures: 0,
          problem: null,
        },
        nextAt: now() + EVERY_MS,
      });
    });
  }

  /** One project, if it is due. Never throws. */
  async function look(project: ProjectKey): Promise<void> {
    const c = getStripeConnection(project, 'live');
    if (!c) return;
    const key: RevenueKey = { ...project, accountId: c.accountId };
    const known = getRevenueSync(key);
    // New keys are tried at once.
    if (known?.connectionId === c.id && known.nextAt > now()) return;
    const readFrom = midnight(now()) - REVENUE_HISTORY_DAYS * DAY;
    const sync: RevenueSync = {
      ...(known ?? {
        ...{ readFrom, ledgerUntil: readFrom, readUntil: null, recordsUntil: null },
        ...{ currencies: [], failures: 0, problem: null, nextAt: 0 },
      }),
      connectionId: c.id,
    };
    try {
      const access = stripeFor(project, 'live');
      if (!access.ok) throw new RoundFailed(access.reason);
      await readAll(key, sync, access.stripe);
    } catch (err) {
      const problem = err instanceof ConnectionGone ? null : reasonOf(err);
      if (problem === null || getStripeConnection(project, 'live')?.id !== c.id) return;
      const failures = sync.failures + 1;
      const wait = Math.min(LONGEST_RETRY_MS, 10 * MINUTE * 2 ** Math.min(failures - 1, 10));
      saveRevenueSync(key, {
        ...{ ...sync, failures, problem },
        nextAt: now() + wait * (1 + chance() / 5),
      });
    }
  }

  let running = false;
  return {
    /** Never throws. */
    async tick(): Promise<void> {
      if (running) return;
      running = true;
      try {
        forgetRevenueOfOtherOrgs(getAllOrgs().map((o) => o.id));
        for (const orgId of listStripeConnectionOrgs()) {
          for (const projectId of listStripeProjects(orgId)) await look({ orgId, projectId });
        }
        await review?.();
      } catch (err) {
        console.error('[revenue] the round failed:', err);
      } finally {
        running = false;
      }
    },
  };
}
