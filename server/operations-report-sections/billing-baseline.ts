/** What the app has of what it needs to charge, once a Stripe account is connected. */
import {
  billingCheckStanding,
  billingStanding,
  billingWanted,
  type BillingStanding,
} from '../billing/billing-baseline.js';
import { getDb } from '../db.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { getActiveOrgId } from '../orgs.js';
import { viewRoute } from '../../shared/utils/operationsReport.js';

registerReportSection({
  key: 'billing',
  title: 'Pricing page, checkout and paywall',
  order: 112,
  read({ project }) {
    const key = { orgId: getActiveOrgId(), projectId: project.id };
    if (!billingWanted(key)) return null;
    const items = billingStanding(getDb(), key);
    const route = viewRoute(`project-settings:${project.id}:setup`);
    const listed = (...states: BillingStanding['state'][]) =>
      items
        .filter((i) => states.includes(i.state))
        .map(({ title, reason }) => ({ title, detail: reason, route }));
    const present = listed('ready');
    const missing = listed('missing', 'failing');
    const unknown = listed('unknown');
    return {
      facts: [
        `Of the ${items.length} things the app needs to charge people, the last checks found ${present.length}.`,
        `Check of the live site: ${billingCheckStanding(getDb(), key, 'live').reason}`,
        `Check in a test environment: ${billingCheckStanding(getDb(), key, 'sandbox').reason}`,
      ],
      figures: [
        { key: 'present', label: 'Present', value: present.length, unit: 'count' },
        { key: 'missing', label: 'Missing or failing', value: missing.length, unit: 'count' },
        { key: 'unknown', label: 'Not seen by a check', value: unknown.length, unit: 'count' },
      ],
      lists: [
        ...reportList('Missing or failing', missing),
        ...reportList('Not seen by a check', unknown),
        ...reportList(
          'Present',
          present.map(({ title }) => ({ title })),
        ),
      ],
    };
  },
});
