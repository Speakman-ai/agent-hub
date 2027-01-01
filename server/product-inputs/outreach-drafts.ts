/** What outreach brought, so that the next epic can serve whoever it reached. */
import { listDrafts, targetOf } from '../outreach-drafts-store.js';
import { broughtByLinks, outreachSources } from '../outreach-inputs.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import { OUTREACH_KIND_LABELS } from '../../shared/utils/outreach.js';
import { oneLineTitle } from './one-line.js';

registerProductInput<string[]>({
  key: 'outreach_drafts',
  title: 'What outreach brought',
  order: 67,
  read: ({ project, now }) => {
    const sources = outreachSources(project, now);
    return listDrafts(project.id)
      .filter((d) => d.sent_at !== null)
      .slice(0, 15)
      .map((d) => {
        const { visits, signUps } = broughtByLinks(d, sources);
        // Nobody who got a message is named.
        const what =
          d.kind === 'message'
            ? 'a message to one person'
            : `${OUTREACH_KIND_LABELS[d.kind].toLowerCase()}, ${oneLineTitle(targetOf(d).name)}`;
        return `- ${new Date(d.sent_at!).toISOString().slice(0, 10)}, ${what}: ${visits} visits and ${signUps ?? 'unknown'} sign-ups in the last 30 days`;
      });
  },
  render: (lines) => lines.join('\n'),
});
