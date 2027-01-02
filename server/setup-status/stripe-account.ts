/**
 * The Stripe account of the app and the sandbox its test environments use. Without one the
 * app launches free, so that is missing and never failing. Failing: the last check that got
 * an answer found a key or Managed Payments not in order. What only the app says is Unknown.
 */
import { stripeStatus } from '../billing/stripe-connection.js';
import { orgIdOfHandle } from '../org-databases.js';
import { registerSetupItem, type SetupCheckResult } from '../setup-status-registry.js';
import { refusalNote, type StripeMode } from '../../shared/utils/billingConnection.js';

const MISSING: Record<StripeMode, string> = {
  live: 'Not connected, so the app launches free. Only a person can connect one, in Project settings, Payments.',
  sandbox:
    'Not connected, so checkouts cannot be tried in pull request and QA environments. Only a person can connect one, in Project settings, Payments.',
};

function standing(projectId: string, orgId: string, mode: StripeMode): SetupCheckResult {
  const s = stripeStatus({ orgId, projectId }, mode);
  // No setup session can help: agents never get a key.
  if (!s.connected) return { state: 'missing', reason: MISSING[mode], setupHelps: false };
  if (s.problems.length) return { state: 'failing', reason: s.problems.join(' ') };
  if (mode === 'live' && s.managedPayments === 'off') {
    return { state: 'failing', reason: 'The newest checkout was made without Managed Payments.' };
  }
  if (s.refusals.length) return { state: 'unknown', reason: s.refusals.map(refusalNote).join(' ') };
  const reason = `${s.accountId} is connected.`;
  return {
    state: 'ready',
    reason: s.unanswered ? `${reason} The last check got no answer from Stripe.` : reason,
  };
}

const row = (id: string, label: string, order: number, mode: StripeMode): void =>
  void registerSetupItem({
    ...{ id, label, order, onlyPerson: true },
    check: ({ project, org }) => standing(project.id, orgIdOfHandle(org), mode),
  });

row('stripe_account', 'Stripe account', 68, 'live');
row('stripe_sandbox', 'Test payments (sandbox)', 69, 'sandbox');
