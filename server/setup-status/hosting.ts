/**
 * Rows for what the Hub's own hosting will still provide. Neither can be set up yet,
 * so each says so. The module that adds one registers its own check under the same
 * id, and the placeholder here is deleted with it.
 */
import { registerSetupItem, type SetupCheckResult } from '../setup-status-registry.js';

const notAvailable = (what: string): SetupCheckResult => ({
  state: 'missing',
  reason: `${what} on the Hub's own hosting is not available yet.`,
});

function checkDatabase(): SetupCheckResult {
  return notAvailable('A database');
}

function checkCustomDomain(): SetupCheckResult {
  return notAvailable('A custom domain');
}

registerSetupItem({ id: 'database', label: 'Database', order: 50, check: checkDatabase });
registerSetupItem({
  id: 'custom_domain',
  label: 'Custom domain',
  order: 60,
  check: checkCustomDomain,
});
