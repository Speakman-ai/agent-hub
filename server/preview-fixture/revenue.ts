/**
 * Projects whose Stripe account sells something. Stripe is the stand-in, and the Hub's own
 * sync reads it. What each account holds is in `shopAccount` (`stripe-stand-in-data.ts`),
 * all of it in the current UTC month, and in the week of the newest report for `reported`:
 *
 *   - `shop`: with goals that are measured by it;
 *   - `private`: only its members can open it, and it cost more than it earned;
 *   - `reported`: with an operations report;
 *   - `euro`: paid in euros, so there is no difference to the cost;
 *   - `unread`: Stripe does not answer;
 *   - `planned`: its product owner plans an epic after the boot (`product-owner.ts`).
 */
import { createRevenueSync } from '../billing/revenue-sync.js';
import { getStripeConnection, saveStripeConnection } from '../billing/stripe-connection-store.js';
import { listReports, saveReportSettings } from '../operations-report-store.js';
import { getActiveOrgId } from '../orgs.js';
import { monthStart } from '../project-costs.js';
import type { BroadcastFn, Project } from '../types.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  lastReportBoundary,
} from '../../shared/utils/operationsReport.js';
import { reporterOf } from './operations-reports.js';
import { run } from './project-costs.js';
import { setStandInAccount, standInAccount, standInKey } from './stripe-stand-in.js';
import { shopAccount } from './stripe-stand-in-data.js';

export const REVENUE_PROJECTS = {
  shop: 'self-running-revenue',
  private: 'self-running-revenue-private',
  reported: 'self-running-revenue-reported',
  euro: 'self-running-revenue-euro',
  unread: 'self-running-revenue-unread',
  planned: 'self-running-next-revenue',
} as const;
export type SeedRevenue = keyof typeof REVENUE_PROJECTS;

/** Model runs in the same period. Nothing else of these projects costs anything. */
export const REVENUE_COSTS: Record<SeedRevenue, number> = {
  ...{ shop: 30.25, private: 180, reported: 42, euro: 30.25, unread: 12, planned: 30.25 },
};

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

const syncAt = (now: () => number) => createRevenueSync({ now, sleep: async () => {} });

/** Adds what is missing. The accounts are only in memory, so they are made on every boot. */
export async function seedRevenue(
  project: Project,
  kind: SeedRevenue,
  broadcast: BroadcastFn,
  now = Date.now(),
): Promise<void> {
  const reportEnd = lastReportBoundary(DEFAULT_REPORT_SCHEDULE, now);
  const [from, to] =
    kind === 'reported' ? [reportEnd - WEEK, reportEnd] : [monthStart(new Date(now)), now];
  const at = (part: number) => from + part * (to - from);
  const account = `revenue${kind}`;
  setStandInAccount(
    standInAccount('live', account),
    shopAccount(at, kind === 'euro' ? 'eur' : 'usd'),
  );

  const key = { orgId: getActiveOrgId(), projectId: project.id };
  if (!getStripeConnection(key, 'live')) {
    saveStripeConnection({
      ...{ ...key, mode: 'live', accountId: standInAccount('live', account) },
      ...{ accountFrom: 'stripe', webhookSecret: null, connectedBy: project.autonomy!.ownerUserId },
      hubKey: standInKey('live', 'hub', account, kind === 'unread' ? 'silent' : 'ok'),
      appKey: standInKey('live', 'app', account),
      ...{ managedExpected: true, managedState: 'active', managedFrom: 'person' },
      ...{ managedAt: now, now, nextCheckAt: now + 24 * HOUR },
    });
    run(project.id, REVENUE_COSTS[kind], at(0.5));
  }
  // Two rounds that overlap: each payment still counts once.
  const rounds = [now - HOUR, now];
  // And one on the last day of the report, which has what was running then.
  if (kind === 'reported') rounds.unshift(reportEnd - HOUR);
  for (const time of rounds) await syncAt(() => time).tick();

  if (kind !== 'reported' || listReports(project.id, 1).length > 0) return;
  saveReportSettings(project.id, {
    schedule: DEFAULT_REPORT_SCHEDULE,
    ...{ coveredTo: reportEnd - WEEK, changedAt: reportEnd - WEEK },
  });
  await reporterOf(project.id, broadcast, { now: () => now }).tick();
  if (listReports(project.id, 1).length !== 1) {
    throw new Error(`Preview fixture: ${project.id} did not get its report`);
  }
}

/** A preview is a second Hub, which never runs the job. Here it reads the stand-in only. */
export function keepReadingRevenue(): void {
  const sync = syncAt(Date.now);
  setInterval(() => void sync.tick(), 60_000).unref();
}
