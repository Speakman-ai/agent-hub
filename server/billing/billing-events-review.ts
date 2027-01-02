/**
 * Looks at the billing events of every self-running project after each round of the revenue
 * sync, as part of its job, which a second Hub does not run. It tells the owner of a dispute
 * and of a rate that went above its level, once each, and keeps the card of that rate. It
 * protects the person, so a pause, a cap or turning the option off does not hold the
 * notices. Cards are automatic work and wait while the option is off.
 *
 * What could not be read decides nothing: no notice, no card, and none is closed.
 */
import { getDb } from '../db.js';
import { runInOrg } from '../org-context.js';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import type { BroadcastFn, Project } from '../types.js';
import {
  BILLING_EVENTS_COPY,
  RATE_LABELS,
  RATE_WINDOW_DAYS,
  disputeIsOpen,
  isInquiry,
  percentText,
  rateCountText,
  utcText,
  type BillingRate,
} from '../../shared/utils/billingEvents.js';
import { moneyText } from '../../shared/utils/projectRevenue.js';
import { billingRates, liveAccount } from './billing-events.js';
import {
  endRateSignal,
  getRateSignal,
  isDisputeNoted,
  noteDispute,
  saveRateSignal,
} from './billing-events-store.js';
import { fileRateCard, settleRateCard } from './billing-rate-card.js';
import { SETTLED, type DisputeRow } from './revenue-objects.js';
import { billingRecords, getRevenueSync, type RevenueKey } from './revenue-store.js';
import { accountStretch } from './stripe-account-history.js';
import {
  addStripeNotice,
  getStripeConnection,
  listStripeProjects,
  othersWithAccount,
  type StripeConnection,
} from './stripe-connection-store.js';

export interface BillingReviewDeps {
  /** In the organization that is active while it is called. */
  findProject: (id: string) => Project | null;
  broadcast: BroadcastFn;
  orgs?: () => OrgDatabase[];
  now?: () => number;
}

const SHARED =
  'Another project uses the same Stripe account, so it can be about a sale of that one.';

/** One that ended before the account was connected is history. So is one that came to nothing. */
const isNews = (d: DisputeRow, since: number): boolean =>
  !(SETTLED.disputes as readonly string[]).includes(d.status) ||
  (['won', 'lost'].includes(d.status) && d.createdAt >= since);

function disputeNotice(project: Project, d: DisputeRow, account: StripeConnection) {
  const inquiry = isInquiry(d.status);
  const byOwner = account.managedState === 'off';
  const deadline = d.dueBy && utcText(new Date(d.dueBy).toISOString());
  return {
    title: `${project.name}: ${inquiry ? 'a bank asks about a payment' : 'a payment is disputed'}, ${moneyText(d.amount, d.currency)}`,
    body: [
      d.reason && `Reason: ${d.reason.replace(/_/g, ' ')}.`,
      d.status === 'lost' && 'It is lost already.',
      disputeIsOpen(d.status) &&
        (byOwner
          ? `Managed Payments is off for this account, so you have to answer it in the Stripe Dashboard${deadline ? ` by ${deadline}` : ''}.`
          : `Stripe answers it for you. You can add evidence in the Stripe Dashboard${deadline ? ` until ${deadline}` : ''}.`),
      'It is listed on the Costs and revenue page.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

function reviewDisputes(project: Project, key: RevenueKey, account: StripeConnection, now: number) {
  const since = accountStretch(key, 'live')?.since ?? account.connectedAt;
  const shared = othersWithAccount(key, 'live', key.accountId).length > 0;
  // Two projects of one owner can share the account. They are told of a dispute once.
  const reader = project.autonomy?.ownerUserId ?? `${key.orgId}:${key.projectId}`;
  for (const d of billingRecords(key).disputes) {
    if (isDisputeNoted(project.id, d.id)) continue;
    if (isNews(d, since)) {
      const { title, body } = disputeNotice(project, d, account);
      const { orgId, projectId } = key;
      addStripeNotice(
        {
          ...{ orgId, projectId, title, body: shared ? `${body} ${SHARED}` : body },
          sourceKey: `billing_dispute:${key.accountId}:${d.id}:${reader}`,
        },
        now,
      );
    }
    noteDispute(project.id, d.id);
  }
}

/** Returns whether the board changed. */
function reviewRate(project: Project, key: RevenueKey, rate: BillingRate, now: number): boolean {
  if (rate.percent === null) return false;
  const { orgId, projectId } = key;
  const shared = othersWithAccount(key, 'live', key.accountId).length > 0;
  const changed = getDb()
    .transaction((): boolean => {
      const stored = getRateSignal(projectId, rate.kind);
      if (!rate.above) {
        // Also that of an earlier account: what it was about is not the app's any more.
        if (!stored) return false;
        endRateSignal(projectId, rate.kind);
        return settleRateCard(projectId, rate);
      }
      // New keys of an account change nothing. Another account crosses the level anew.
      const signal = stored?.accountId === key.accountId ? stored : null;
      if (signal?.cardId) return false;
      const file = project.autonomy!.enabled;
      const cardId = file ? fileRateCard(project, key, rate, { shared, now }) : null;
      saveRateSignal(projectId, rate.kind, {
        ...{ accountId: key.accountId, since: signal?.since ?? now, cardId },
      });
      return file;
    })
    .immediate();
  const signal = getRateSignal(projectId, rate.kind);
  if (signal?.accountId === key.accountId) {
    // Stored once per crossing, whatever became of the round before.
    addStripeNotice(
      {
        ...{ orgId, projectId },
        sourceKey: `billing_rate:${orgId}:${projectId}:${rate.kind}:${key.accountId}:${signal.since}`,
        title: `${project.name}: the ${RATE_LABELS[rate.kind].toLowerCase()} is too high, ${percentText(rate.percent)}`,
        body: [
          `${rateCountText(rate)} in the last ${RATE_WINDOW_DAYS} days. The level is ${percentText(rate.level)}.`,
          rate.kind === 'dispute_rate'
            ? 'A high dispute rate can end the use of Managed Payments.'
            : '',
          project.autonomy!.enabled
            ? 'A card is on the board, and the product owner plans it before new features.'
            : '',
          shared ? BILLING_EVENTS_COPY.shared : '',
        ]
          .filter(Boolean)
          .join(' '),
      },
      now,
    );
  }
  return changed;
}

export function createBillingEventsReview(deps: BillingReviewDeps) {
  const now = deps.now ?? Date.now;

  function review(orgId: string, projectId: string): void {
    const project = deps.findProject(projectId);
    const key = liveAccount({ orgId, projectId });
    if (!project?.autonomy || !key || !getRevenueSync(key)?.readUntil) return;
    reviewDisputes(project, key, getStripeConnection(key, 'live')!, now());
    const changed = billingRates(key, now()).filter((rate) =>
      reviewRate(project, key, rate, now()),
    );
    if (changed.length > 0) deps.broadcast({ type: 'kanban_update', projectId });
  }

  /** Never rejects. */
  return async function reviewBillingEvents(): Promise<void> {
    for (const { orgId, handle } of (deps.orgs ?? openOrgDatabases)()) {
      if (!handle) continue;
      await runInOrg({ orgId, handle }, async () => {
        for (const projectId of listStripeProjects(orgId)) {
          try {
            review(orgId, projectId);
          } catch (err) {
            console.error(`[billing] the events of ${projectId} were not looked at:`, err);
          }
        }
      });
    }
  };
}
