/**
 * One row per item of the billing baseline, and one per check of it. Without a Stripe
 * account none is needed: the app is free. The rows of the checks say whether they ran and
 * passed; what is wrong is failing in the row of its item, so it is planned once.
 */
import {
  BILLING_BASELINE,
  billingCheckStanding,
  billingStanding,
} from '../billing/billing-baseline.js';
import type { DbHandle } from '../db.js';
import { orgIdOfHandle } from '../org-databases.js';
import { registerSetupItem } from '../setup-status-registry.js';
import type { Project } from '../types.js';

const keyOf = (project: Project, org: DbHandle) => ({
  ...{ orgId: orgIdOfHandle(org), projectId: project.id },
});

BILLING_BASELINE.forEach(({ id, title }, i) =>
  registerSetupItem({
    ...{ id, label: title, order: 90 + i },
    check: ({ project, org }) => {
      const { state, reason } = billingStanding(org.db, keyOf(project, org)).find(
        (s) => s.id === id,
      )!;
      return { state, reason, setupHelps: false };
    },
    epicHasToBring: (project, org) =>
      billingStanding(org.db, keyOf(project, org)).some((s) => s.id === id && s.toBring),
  }),
);

registerSetupItem({
  ...{ id: 'billing_live_check', label: 'Billing check of the live site', order: 97 },
  check: ({ project, org }) => ({
    ...billingCheckStanding(org.db, keyOf(project, org), 'live'),
    setupHelps: false,
  }),
});
registerSetupItem({
  ...{ id: 'billing_sandbox_check', label: 'Billing check in a test environment', order: 98 },
  check: ({ project, org }) => ({
    ...billingCheckStanding(org.db, keyOf(project, org), 'sandbox'),
    setupHelps: false,
  }),
});
