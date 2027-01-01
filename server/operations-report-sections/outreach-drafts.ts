/** What the outreach agent wrote, what left and with whose word, and what it brought. */
import { outreachCounts } from '../outreach-attention.js';
import { listDrafts, listRefusals, targetOf } from '../outreach-drafts-store.js';
import { broughtByLinks, outreachSources } from '../outreach-inputs.js';
import { BY_SETTING } from '../outreach-send.js';
import type { OutreachDraftRow } from '../outreach-schema.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { OUTREACH_KIND_LABELS, OUTREACH_STATE_LABELS } from '../../shared/utils/outreach.js';
import { attentionTitle, checkTitle } from '../../shared/utils/outreachView.js';
import { countText, viewRoute } from '../../shared/utils/operationsReport.js';

/** People are not named in a report: it is kept, and mailed. */
const title = (row: OutreachDraftRow): string =>
  row.kind === 'message'
    ? 'Message to one person'
    : row.kind === 'announcement'
      ? `Announcement "${row.subject}"`
      : `${OUTREACH_KIND_LABELS[row.kind]} for ${targetOf(row).name}`;

registerReportSection({
  key: 'outreach_drafts',
  title: 'Outreach',
  order: 97,
  read({ project, from, to, now }) {
    const drafts = listDrafts(project.id, 500);
    if (drafts.length === 0) return null;
    const within = (at: number | null) => at !== null && at >= from && at < to;
    const sent = drafts.filter((d) => within(d.sent_at));
    const unasked = sent.filter((d) => d.approved_by === BY_SETTING);
    const written = drafts.filter((d) => within(d.created_at)).length;
    const refusals = listRefusals(project.id, from, to);
    const counts = outreachCounts(project, now);
    const sources = outreachSources(project, now);
    const route = viewRoute(`outreach:${project.id}`);
    return {
      facts: [
        `The outreach agent wrote ${countText(written, 'draft')}, and ${countText(sent.length, 'draft')} went out${unasked.length > 0 ? `, ${unasked.length} of them without asking` : ''}.`,
      ],
      figures: [
        { key: 'written', label: 'Drafts written', value: written, unit: 'count' },
        { key: 'sent', label: 'Sent', value: sent.length, unit: 'count' },
        { key: 'unasked', label: 'Sent without asking', value: unasked.length, unit: 'count' },
        { key: 'refused', label: 'Refused by Agent Hub', value: refusals.length, unit: 'count' },
      ],
      lists: [
        ...reportList(
          'Sent',
          sent.map((d) => {
            const { visits, signUps } = broughtByLinks(d, sources);
            const brought = `${countText(visits, 'visit')}${signUps === null ? '' : `, ${countText(signUps, 'sign-up')}`} in the last 30 days`;
            const how =
              d.approved_by === BY_SETTING ? 'Without asking' : OUTREACH_STATE_LABELS[d.state];
            return {
              ...{ title: title(d), detail: `${how}. Its links brought ${brought}.` },
              ...{ at: new Date(d.sent_at!).toISOString(), route },
            };
          }),
        ),
        ...reportList(
          'Refused',
          refusals.map((r) => ({
            title: r.reason,
            at: new Date(r.at).toISOString(),
          })),
        ),
      ],
      waiting:
        counts.needsAttention > 0
          ? [
              {
                title: attentionTitle(counts),
                detail: [
                  counts.toAnswer > 0 &&
                    'Nothing leaves before you answer. Community posts are sent by you.',
                  counts.toCheck > 0 && `${checkTitle(counts.toCheck)}.`,
                ]
                  .filter(Boolean)
                  .join(' '),
                route,
              },
            ]
          : [],
    };
  },
});
