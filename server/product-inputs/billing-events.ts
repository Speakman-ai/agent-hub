/** How often buyers want their money back. Counts and Stripe's codes, no single buyer. */
import { billingEvents, billingRates, liveAccount } from '../billing/billing-events.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import { getActiveOrgId } from '../orgs.js';
import {
  RATE_LABELS,
  RATE_WINDOW_DAYS,
  rateHint,
  rateValue,
  type BillingEvent,
  type BillingRate,
} from '../../shared/utils/billingEvents.js';

const DAY_MS = 86_400_000;

interface Read {
  rates: BillingRate[];
  events: BillingEvent[];
}

const reasons = (events: BillingEvent[]): string => {
  const counts = new Map<string, number>();
  for (const { reason } of events) {
    const name = reason?.replace(/_/g, ' ') ?? 'no reason given';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const text = [...counts].map(([name, n]) => `${name} ${n}`).join(', ');
  return text && ` (${text})`;
};

registerProductInput<Read | null>({
  key: 'billing_events',
  title: 'Refunds, disputes and failed payments',
  order: 63,
  read: ({ project, now }) => {
    const key = liveAccount({ orgId: getActiveOrgId(), projectId: project.id });
    if (!key) return null;
    const { events } = billingEvents(key, { from: now - RATE_WINDOW_DAYS * DAY_MS, to: now });
    return { rates: billingRates(key, now), events };
  },
  render: (read) => {
    if (!read) return '';
    const { rates, events } = read;
    const of = (kind: BillingEvent['kind']) => events.filter((e) => e.kind === kind);
    const lines = rates.map(
      (r) => `- ${RATE_LABELS[r.kind].toLowerCase()}: ${rateValue(r)}. ${rateHint(r)}`,
    );
    // Nothing was read, so a count would pass for zero.
    if (rates.every((r) => r.payments === null)) return lines.join('\n');
    const renewals = of('failed_renewal');
    return [
      `Of the last ${RATE_WINDOW_DAYS} days.`,
      '',
      ...lines,
      `- refunds: ${of('refund').length}${reasons(of('refund'))}`,
      `- disputes: ${of('dispute').length}${reasons(of('dispute'))}`,
      `- failed renewals: ${renewals.length}, of which ${renewals.filter((e) => e.status === 'recovered').length} are active again. Most are a card that expired or has no money on it, so they are no problem of the app by themselves.`,
      '',
      'A rate above its level has a card under "Open problems in production", or had one. You cannot refund, answer a dispute or write to a buyer. Stripe and the owner do that.',
    ].join('\n');
  },
});
