/**
 * Custom domain. Not needed: nobody has asked for one, since every app has its
 * built-in address. Ready: it is live. Missing: its DNS record or certificate is not
 * there yet, a person has to allow it, or the project got no built-in address. Failing: the last check of a live one found
 * something wrong, or the Hub stopped trying.
 */
import { orgIdOfHandle } from '../org-databases.js';
import { latestRequest, listDomains } from '../preview/production-domains-store.js';
import { NO_ADDRESS, addressIsMissing, publicUrlOf } from '../preview/production-domains.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';
import { domainHasEnded } from '../../shared/utils/productionDomain.js';

function checkCustomDomain({ project, org }: SetupCheckContext): SetupCheckResult {
  const orgId = orgIdOfHandle(org);
  const key = { orgId, projectId: project.id };
  const domains = listDomains(key);
  // The one that is to replace a live one is what is being set up.
  const d = domains.find((x) => x.state !== 'live') ?? domains[0];
  if (d) {
    const reason = `${d.hostname}: ${d.detail ?? (d.state === 'live' ? 'live.' : 'waiting for its first DNS check.')}`;
    if (d.state === 'live') return { state: d.detail ? 'failing' : 'ready', reason };
    return { state: domainHasEnded(d.state) ? 'failing' : 'missing', reason };
  }
  const request = latestRequest(key);
  if (request?.state === 'waiting') {
    return {
      state: 'missing',
      reason: `${request.askedBy} asked to use ${request.hostname}. A person has to allow it.`,
    };
  }
  if (addressIsMissing(key)) return { state: 'missing', reason: NO_ADDRESS };
  const url = publicUrlOf(project.id, orgId);
  return {
    state: 'not_needed',
    reason: `No custom domain is set.${url ? ` The app's address is ${url}.` : ''}`,
  };
}

registerSetupItem({
  id: 'custom_domain',
  label: 'Custom domain',
  order: 60,
  check: checkCustomDomain,
});
