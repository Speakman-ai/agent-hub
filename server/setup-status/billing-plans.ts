/** Whether the app has something to sell. Without a Stripe account it is free, and needs no plan. */
import { leadingMode, readBillingPlans } from '../billing/plan-catalog.js';
import { orgIdOfHandle } from '../org-databases.js';
import { registerSetupItem } from '../setup-status-registry.js';

registerSetupItem({
  id: 'billing_plans',
  label: 'Plans and prices',
  order: 72,
  check: ({ project, org }) => {
    const orgId = orgIdOfHandle(org);
    const { plans } = readBillingPlans(project, false, orgId);
    const where = 'in Project settings, Payments.';
    if (plans.length === 0) {
      const free = leadingMode({ orgId, projectId: project.id }) === null;
      return {
        state: 'missing',
        reason: `${free ? 'The app is free: it has no Stripe account and no plan.' : 'There is no plan yet, so the app has nothing to sell.'} A person adds plans ${where}`,
        setupHelps: false,
      };
    }
    const wrong = plans.flatMap((p) => p.stripe.live.detail ?? []);
    if (wrong.length > 0) return { state: 'failing', reason: wrong[0]! };
    return {
      state: 'ready',
      reason: `${plans.length === 1 ? '1 plan' : `${plans.length} plans`} ${where}`,
    };
  },
});
