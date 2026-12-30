/**
 * Rows for what the Hub's own hosting will provide. None of it can be set up yet,
 * so each says so. The module that adds one registers its own check under the same
 * id, and the placeholder here is deleted with it.
 */
import { registerSetupItem, type SetupCheckResult } from '../setup-status-registry.js';

const notAvailable = (what: string): SetupCheckResult => ({
  state: 'missing',
  reason: `${what} needs the Hub's own app hosting, which is not available yet.`,
});

function checkProductionEnvironment(): SetupCheckResult {
  return notAvailable('A production environment');
}

function checkDatabase(): SetupCheckResult {
  return notAvailable('A database');
}

function checkCustomDomain(): SetupCheckResult {
  return notAvailable('A custom domain');
}

registerSetupItem({
  id: 'production_environment',
  label: 'Production environment',
  order: 40,
  check: checkProductionEnvironment,
});
registerSetupItem({ id: 'database', label: 'Database', order: 50, check: checkDatabase });
registerSetupItem({
  id: 'custom_domain',
  label: 'Custom domain',
  order: 60,
  check: checkCustomDomain,
});
