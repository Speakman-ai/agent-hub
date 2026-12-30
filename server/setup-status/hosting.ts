/**
 * A row for what the Hub's own hosting will still provide. It cannot be set up yet and
 * says so. The module that adds it registers its own check under the same id, and the
 * placeholder here is deleted with it.
 */
import { registerSetupItem, type SetupCheckResult } from '../setup-status-registry.js';

const notAvailable = (what: string): SetupCheckResult => ({
  state: 'missing',
  reason: `${what} on the Hub's own hosting is not available yet.`,
});

function checkCustomDomain(): SetupCheckResult {
  return notAvailable('A custom domain');
}

registerSetupItem({
  id: 'custom_domain',
  label: 'Custom domain',
  order: 60,
  check: checkCustomDomain,
});
