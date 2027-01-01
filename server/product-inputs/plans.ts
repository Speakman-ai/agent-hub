/** What the app charges, and how far the product owner may change it. */
import { readBillingPlans } from '../billing/plan-catalog.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import {
  limitsAreSet,
  limitsText,
  planPriceText,
  type BillingPlansResponse,
} from '../../shared/utils/billingPlans.js';
import { oneLineTitle } from './one-line.js';

registerProductInput<BillingPlansResponse>({
  key: 'plans',
  title: 'Plans and prices',
  order: 88,
  read: ({ project, now }) => readBillingPlans(project, false, undefined, now),
  render: ({ plans, changes }, { project }) => {
    if (plans.length === 0) return '';
    const open = (id: string) =>
      changes.find((c) => c.planId === id && !c.appliedAt && c.state === 'waiting');
    return [
      ...plans.map(({ id, values: v, earlier, nextChangeAt }) =>
        [
          `- "${oneLineTitle(v.name)}" (planId ${id}): ${planPriceText(v)}.`,
          v.billing === 'free' ? '' : `${limitsText(v)}.`,
          v.billing === 'free' || limitsAreSet(v)
            ? ''
            : 'The owner has not set all limits, so a change waits for them.',
          nextChangeAt ? `The price can change again from ${nextChangeAt}.` : '',
          ...earlier.map(
            (e) =>
              `${e.subscribers ?? 'An unknown number of'} people still pay ${planPriceText(e)}.`,
          ),
          open(id) ? 'A change of it waits for the owner.' : '',
        ]
          .filter(Boolean)
          .join(' '),
      ),
      '',
      `A price is not part of an epic. Change one only when what is known here speaks for it, with \`ah-api.sh PUT /api/projects/${project.id}/billing/plans -d '{"action":"save","planId":"...","plan":{"price":25},"reason":"why"}'\`. Inside the limits it applies at once, to new subscribers only. Anything else waits for the owner and does not hold up your plan. You cannot change the limits.`,
    ].join('\n');
  },
});
