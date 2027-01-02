/** What is wrong with the live Stripe account, which only its owner can put right. */
import { stripeStatus } from '../billing/stripe-connection.js';
import { registerReportSection } from '../operations-report-registry.js';
import { refusalNote } from '../../shared/utils/billingConnection.js';
import { viewRoute } from '../../shared/utils/operationsReport.js';

registerReportSection({
  key: 'stripe_account',
  title: 'Stripe account',
  order: 111,
  read({ project, orgId }) {
    const s = stripeStatus({ orgId, projectId: project.id }, 'live');
    if (!s.connected) return null;
    const wrong = [
      ...s.problems,
      ...(s.managedPayments === 'off'
        ? ['The newest checkout was made without Managed Payments.']
        : []),
      ...s.refusals.map(refusalNote),
    ];
    if (!wrong.length) return null;
    return {
      notes: ['The live Stripe account needs a look, or people may not be able to pay.'],
      facts: ['The live Stripe account needs a look, or people may not be able to pay.'],
      waiting: [
        {
          title: 'Look at the live Stripe account',
          detail: wrong.join(' '),
          route: viewRoute(`project-settings:${project.id}:billing`),
        },
      ],
    };
  },
});
