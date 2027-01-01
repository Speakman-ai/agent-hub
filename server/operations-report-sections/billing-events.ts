/** Refunds, disputes and failed renewals of the period, one by one. */
import { billingEvents, billingRates, liveAccount } from '../billing/billing-events.js';
import { unreadBecause } from '../billing/revenue-figures.js';
import { billingRecords, getRevenueSync } from '../billing/revenue-store.js';
import { getStripeConnection, othersWithAccount } from '../billing/stripe-connection-store.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import {
  BILLING_EVENTS_COPY,
  RATE_LABELS,
  RATE_WINDOW_DAYS,
  billingEventLines,
  billingEventTitle,
  disputeIsOpen,
  rateHint,
  rateValue,
  utcText,
  type BillingEventKind,
} from '../../shared/utils/billingEvents.js';
import { viewRoute } from '../../shared/utils/operationsReport.js';
import { moneyText } from '../../shared/utils/projectRevenue.js';

registerReportSection({
  key: 'billing_events',
  title: 'Refunds, disputes and failed payments',
  order: 43,
  read({ project, orgId, from, to, now }) {
    const key = liveAccount({ orgId, projectId: project.id });
    if (!key) return null;
    const unread = unreadBecause(getRevenueSync(key), from, to, now);
    if (unread) {
      const text = 'Refunds, disputes and failed payments of this period are not known.';
      return { notes: [`${text} ${unread}`], facts: [text] };
    }
    const { events } = billingEvents(key, { from, to });
    const of = (kind: BillingEventKind) => events.filter((e) => e.kind === kind);
    const [refunds, disputes, renewals] = [of('refund'), of('dispute'), of('failed_renewal')];
    const figure = (name: string, label: string, list: unknown[]) => ({
      ...{ key: name, label, value: list.length, unit: 'count' as const },
    });
    // With Managed Payments Stripe answers them, so nothing waits for the owner.
    const byOwner = getStripeConnection(key, 'live')!.managedState === 'off';
    const waiting = byOwner
      ? billingRecords(key).disputes.filter((d) => disputeIsOpen(d.status))
      : [];
    return {
      facts: [
        `In this period there were ${refunds.length} refunds, ${disputes.length} disputes and ${renewals.length} failed renewals.`,
      ],
      figures: [
        figure('refunds', 'Refunds', refunds),
        figure('disputes', 'Disputes', disputes),
        figure('failed_renewals', 'Failed renewals', renewals),
      ],
      lists: reportList(
        'Billing events',
        events.map((e) => ({
          title: billingEventTitle(e),
          detail: billingEventLines(e).join(' '),
          at: e.at,
          route: viewRoute(`costs:${project.id}`),
        })),
      ),
      notes: [
        ...(events.length === 0 ? ['Stripe had none of them in this period.'] : []),
        ...billingRates(key, now).map(
          (r) =>
            `${RATE_LABELS[r.kind]} in the ${RATE_WINDOW_DAYS} days before this report: ${rateValue(r).toLowerCase()}. ${rateHint(r)}`,
        ),
        BILLING_EVENTS_COPY.escalations,
        ...(othersWithAccount(key, 'live', key.accountId).length > 0
          ? [BILLING_EVENTS_COPY.shared]
          : []),
      ],
      waiting: waiting.map((d) => ({
        title: `Answer a dispute of ${moneyText(d.amount, d.currency)} in the Stripe Dashboard`,
        detail: d.dueBy
          ? `Evidence is due by ${utcText(new Date(d.dueBy).toISOString())}.`
          : undefined,
        route: viewRoute(`costs:${project.id}`),
      })),
    };
  },
});
