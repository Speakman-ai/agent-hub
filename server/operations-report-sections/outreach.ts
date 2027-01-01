/** What the live site has of the outreach baseline, and what it lacks. */
import { getDb } from '../db.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { outreachStanding, type OutreachStanding } from '../outreach-baseline.js';
import { readSiteCheck } from '../outreach-site-store.js';
import { viewRoute } from '../../shared/utils/operationsReport.js';

registerReportSection({
  key: 'outreach',
  title: 'Landing page, search and sharing',
  order: 110,
  read({ project }) {
    const check = readSiteCheck(getDb(), project.id);
    if (!check) return null;
    const items = outreachStanding(getDb(), project.id);
    const present = items.filter((i) => i.state === 'ready');
    const leftOut = items.filter((i) => i.state === 'not_needed');
    const missing = items.filter((i) => i.state === 'missing' || i.state === 'failing');
    const unknown = items.filter((i) => i.state === 'unknown');
    const route = viewRoute(`project-settings:${project.id}:setup`);
    const listed = (of: OutreachStanding[]) =>
      of.map(({ title, reason }) => ({ title, detail: reason, route }));
    return {
      facts: [
        `Of what helps people find the app and share it, the last check of the live site found ${present.length} of ${items.length - leftOut.length}.`,
        ...(unknown.length > 0
          ? [`For ${unknown.length} of them the last check of the live site could not tell.`]
          : []),
      ],
      figures: [
        { key: 'present', label: 'Present', value: present.length, unit: 'count' },
        { key: 'missing', label: 'Missing or failing', value: missing.length, unit: 'count' },
        { key: 'unknown', label: 'Unknown', value: unknown.length, unit: 'count' },
      ],
      lists: [
        ...reportList('Missing or failing', listed(missing)),
        ...reportList('Unknown: the last check could not tell', listed(unknown)),
        ...reportList(
          'Present',
          present.map(({ title }) => ({ title })),
        ),
        ...reportList('Left out on purpose', listed(leftOut)),
      ],
    };
  },
});
