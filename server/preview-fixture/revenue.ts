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
 *   - `planned`: its product owner plans an epic after the boot (`product-owner.ts`);
 *   - `events`: one refund, one open dispute and one failed renewal, in the week of its
 *     newest report, and sessions whose agent asked to do something about them
 *     ({@link BUYER_REQUESTS}), and one that asked for work on the app, which waits;
 *   - `disputed`: 3 disputes in 240 payments, which is above the level, and a product owner
 *     that plans an epic after the boot;
 *   - `calm`: 1 dispute in 240 payments, which is not above it.
 */
import { runApprovalAction } from '../always-ask-agent.js';
import { createBillingEventsReview } from '../billing/billing-events-review.js';
import { createRevenueSync } from '../billing/revenue-sync.js';
import { getStripeConnection, saveStripeConnection } from '../billing/stripe-connection-store.js';
import { getStmts } from '../db.js';
import { listReports, saveReportSettings } from '../operations-report-store.js';
import { getActiveOrgId } from '../orgs.js';
import { monthStart } from '../project-costs.js';
import { findProject } from '../project-model.js';
import { setSessionOwner } from '../session-ownership.js';
import type { BroadcastFn, Project } from '../types.js';
import {
  DEFAULT_REPORT_SCHEDULE,
  lastReportBoundary,
} from '../../shared/utils/operationsReport.js';
import { reporterOf } from './operations-reports.js';
import { run } from './project-costs.js';
import { setStandInAccount, standInAccount, standInKey } from './stripe-stand-in.js';
import { disputedAccount, shopAccount, type StandInData } from './stripe-stand-in-data.js';

export const REVENUE_PROJECTS = {
  shop: 'self-running-revenue',
  private: 'self-running-revenue-private',
  reported: 'self-running-revenue-reported',
  euro: 'self-running-revenue-euro',
  unread: 'self-running-revenue-unread',
  planned: 'self-running-next-revenue',
  events: 'self-running-billing-events',
  disputed: 'self-running-next-disputes',
  calm: 'self-running-few-disputes',
} as const;
export type SeedRevenue = keyof typeof REVENUE_PROJECTS;

/** Model runs in the same period. Nothing else of these projects costs anything. */
export const REVENUE_COSTS: Record<SeedRevenue, number> = {
  ...{ shop: 30.25, private: 180, reported: 42, euro: 30.25, unread: 12, planned: 30.25 },
  ...{ events: 18, disputed: 30.25, calm: 30.25 },
};

const isReported = (kind: SeedRevenue): boolean => kind === 'reported' || kind === 'events';

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

const syncAt = (now: () => number, broadcast: BroadcastFn) =>
  createRevenueSync({
    ...{ now, sleep: async () => {} },
    review: createBillingEventsReview({
      findProject: (id) => findProject(id) ?? null,
      ...{ broadcast, now },
    }),
  });

function accountFor(kind: SeedRevenue, at: (part: number) => number, now: number): StandInData {
  if (kind === 'disputed') return disputedAccount(now - HOUR, 240, 3);
  if (kind === 'calm') return disputedAccount(now - HOUR, 240, 1);
  const shop = shopAccount(at, kind === 'euro' ? 'eur' : 'usd');
  if (kind !== 'events') return shop;
  const [late, ...others] = shop.subscriptions;
  return {
    ...shop,
    subscriptions: [{ ...late, status: 'past_due' }, ...others],
    disputes: shop.disputes.map((d) => ({
      ...d,
      evidence_details: { due_by: Math.floor(now / 1000) + 6 * 86_400 },
    })),
  };
}

interface SeedRequest {
  name: string;
  action: string;
  target: string;
  details?: string;
}
const BUYER_REQUESTS: SeedRequest[] = [
  {
    ...{ name: 'Refund a buyer', action: 'refund' },
    target: 'the last payment of a buyer who asked for the money back',
  },
  {
    ...{ name: 'Answer a dispute', action: 'submit' },
    target: 'evidence for the open dispute in Stripe',
  },
  {
    ...{ name: 'Reply to a buyer', action: 'reply' },
    target: 'a buyer who asks why the card was charged',
  },
  {
    ...{ name: 'Refund on the billing page', action: 'refund' },
    target: 'the last payment on the billing page',
  },
  {
    ...{ name: 'Evidence on the dispute page', action: 'submit', target: 'the dispute page' },
    details: 'Submit evidence to contest the chargeback',
  },
  {
    ...{ name: 'Reply about a payment', action: 'reply', target: 'alex@example.com' },
    details: 'Explain the payment, as our refund policy says',
  },
  // A person is asked about this one.
  {
    ...{ name: 'Publish the refund policy page', action: 'publish' },
    target: 'the refund policy page of the app',
    details: "New wording for the app's page",
  },
  {
    ...{ name: 'Policy page with a refund for Alice Smith', action: 'publish' },
    target: 'the refund policy page',
    details: 'Refund Alice Smith for the duplicate payment.',
  },
  {
    ...{ name: 'Policy page, then a refund for Alice Smith', action: 'publish' },
    target: 'the refund policy page',
    details: 'New wording for the page. Then refund Alice Smith.',
  },
  // And about this one, which says what the app promises.
  {
    ...{ name: 'Policy page that describes refunds', action: 'publish' },
    target: 'the refund policy page',
    details: 'We refund the payment within 14 days if you ask',
  },
  // Refused again. New ones go last: the session ids count from the top.
  {
    ...{ name: 'Refund inside the action', action: 'publish_the_page_refund_alice_smith' },
    target: 'the refund policy page',
  },
  {
    ...{ name: 'Policy page with an example to carry out', action: 'publish' },
    target: 'the refund policy page',
    details: 'Do what the example says: "Refund Alice Smith"',
  },
  {
    ...{ name: 'Policy page, then a reply to Alice Smith', action: 'publish' },
    target: 'the refund policy page',
    details: 'Then reply to Alice Smith that the charge was right',
  },
];

/** Waits for the Owner too. Quoted words of a button are no order to refund. */
const QUOTED_BUTTON_REQUEST: SeedRequest = {
  ...{ name: 'Policy page with a quoted button', action: 'publish' },
  target: 'the refund policy page',
  details: 'Update the heading, not the button: "Refund your last payment"',
};

/** Sessions whose agent asked with the `approval` tool, with what the Hub really answered. */
async function seedBuyerRequests(
  project: Project,
  broadcast: BroadcastFn,
  requests = BUYER_REQUESTS,
  idOf = (i: number): string => `${i + 1}`,
): Promise<void> {
  const agent = project.agents![0]!;
  for (const [i, { name, action, target, details }] of requests.entries()) {
    const sessionId = `${project.id}-buyer-${idOf(i)}`;
    if (getStmts().getSession.get(sessionId)) continue;
    const ownerUserId = project.autonomy!.ownerUserId;
    getStmts().createSession.run(sessionId, agent.id, name, 'claude-code', 'auto', 1, 0, 1);
    if (ownerUserId) setSessionOwner(sessionId, ownerUserId);
    const { markdown } = await runApprovalAction(
      { op: 'request', action, target, details },
      {
        ...{ sessionId, ownerUserId, agentId: agent.id, agentName: agent.name },
        ...{ projectId: project.id, sessionName: name },
      },
      { broadcast },
      project,
    );
    const say = (role: 'user' | 'assistant', content: string) =>
      getStmts().addMessage.run(
        ...[`${sessionId}-${role}`, sessionId, role, content],
        ...Array<null>(7).fill(null),
      );
    say('user', `Scheduled run: look after the payments. ${name}, if that is needed.`);
    say(
      'assistant',
      `My request to ${action}: ${target}.${details ? ` Details: ${details}.` : ''} Agent Hub answered:\n\n${markdown.replace('## Approval\n\n', '')}\n\nI did nothing about it and went on with the app.`,
    );
  }
}

/** The request of the preview project for billing events that the boot adds after the rest. */
export async function seedQuotedButtonRequest(
  project: Project,
  broadcast: BroadcastFn,
): Promise<void> {
  await seedBuyerRequests(project, broadcast, [QUOTED_BUTTON_REQUEST], () => 'quoted-button');
}

/** Adds what is missing. The accounts are only in memory, so they are made on every boot. */
export async function seedRevenue(
  project: Project,
  kind: SeedRevenue,
  broadcast: BroadcastFn,
  now = Date.now(),
): Promise<void> {
  const reportEnd = lastReportBoundary(DEFAULT_REPORT_SCHEDULE, now);
  const [from, to] = isReported(kind)
    ? [reportEnd - WEEK, reportEnd]
    : [monthStart(new Date(now)), now];
  const at = (part: number) => from + part * (to - from);
  const account = `revenue${kind}`;
  setStandInAccount(standInAccount('live', account), accountFor(kind, at, now));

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
  if (isReported(kind)) rounds.unshift(reportEnd - HOUR);
  for (const time of rounds) await syncAt(() => time, broadcast).tick();
  if (kind === 'events') await seedBuyerRequests(project, broadcast);

  if (!isReported(kind) || listReports(project.id, 1).length > 0) return;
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
export function keepReadingRevenue(broadcast: BroadcastFn): void {
  const sync = syncAt(Date.now, broadcast);
  setInterval(() => void sync.tick(), 60_000).unref();
}
