/**
 * What the app has of the billing baseline, or that it is free. What it lacks is planned
 * with setup that is missing: after problems in production and security findings, before
 * features.
 */
import {
  billingStanding,
  billingWanted,
  type BillingStanding,
} from '../billing/billing-baseline.js';
import { BILLING_CHECK_KINDS, readBillingCheck } from '../billing/billing-check-store.js';
import { orgIdOfHandle } from '../org-databases.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import { openCardId } from './open-card.js';

const STATES = {
  ...{ ready: 'there', missing: 'missing', failing: 'failing' },
  ...{ unknown: 'unknown', not_needed: 'not needed' },
} as const;

registerProductInput<{ items: BillingStanding[]; cardIds: string[] } | null>({
  key: 'billing',
  title: 'How the app charges',
  order: 23,
  read: ({ project, org }) => {
    const key = { orgId: orgIdOfHandle(org), projectId: project.id };
    if (!billingWanted(key)) return null;
    return {
      items: billingStanding(org.db, key),
      cardIds: BILLING_CHECK_KINDS.flatMap(
        (kind) => openCardId(readBillingCheck(org.db, project.id, kind)?.cardId) ?? [],
      ),
    };
  },
  render: (data) => {
    if (!data) {
      return 'No Stripe account is connected, so the app is free. That is no fault. Plan nothing that charges.';
    }
    const { items, cardIds } = data;
    return [
      ...items.map((i) => `- \`${i.id}\` is ${STATES[i.state]}: ${i.title}. ${i.reason}`),
      ...(items.some((i) => i.state === 'unknown')
        ? ['- what is unknown was built and may well work. Plan no ticket to build it.']
        : []),
      ...cardIds.map(
        (id) =>
          `- card \`${id}\` stands for what the last billing check found wrong. Put it into the epic instead of writing a new ticket for that.`,
      ),
    ].join('\n');
  },
});
