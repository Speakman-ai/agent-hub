/**
 * What the outreach agent reads before it writes: the goals, what shipped, where visitors
 * came from, and what became of its earlier drafts. Counts and the project's own words only.
 * No record of a user, no log and no address of a person is in it, so that no page it reads
 * can talk it into giving one away.
 */
import { getStmts } from './db.js';
import { epicProgress } from './launch-run-epic.js';
import { listDrafts, listOutreachRuns, shippedEpics, targetOf } from './outreach-drafts-store.js';
import { hostOfUrl } from './outreach-platforms.js';
import type { OutreachDraftRow } from './outreach-schema.js';
import { boundedInputText } from './product-owner-inputs.js';
import { oneLineTitle } from './product-inputs/one-line.js';
import { projectAcquisition } from './project-acquisition.js';
import { readProjectGoals } from './project-goals.js';
import type { KanbanEpicRow, Project } from './types.js';
import {
  DEFAULT_SOURCE_PERIOD,
  sourceName,
  sourcePeriod,
  type ProjectAcquisitionWire,
  type SourceTotals,
} from '../shared/utils/projectAcquisition.js';
import {
  OUTREACH_DECLINE_REASON_MAX,
  OUTREACH_KIND_LABELS,
  OUTREACH_STATE_LABELS,
} from '../shared/utils/outreach.js';

const SHOWN_DRAFTS = 30;
const SHOWN_SOURCES = 12;

/** The same days as the Sources page shows. */
export const outreachSources = (project: Project, now: number): ProjectAcquisitionWire | null =>
  projectAcquisition(project, sourcePeriod(DEFAULT_SOURCE_PERIOD, now));

const add = (rows: readonly SourceTotals[]): SourceTotals => ({
  visits: rows.reduce((n, r) => n + r.visits, 0),
  signUps: rows.reduce<number | null>(
    (n, r) => (r.signUps === null ? n : (n ?? 0) + r.signUps),
    null,
  ),
});

/** What the links of a draft brought: its own campaign is in every one of them. */
export const broughtByLinks = (
  draft: Pick<OutreachDraftRow, 'campaign'>,
  sources: ProjectAcquisitionWire | null,
): SourceTotals =>
  add((sources?.sources ?? []).filter((s) => s.key === `campaign:${draft.campaign}`));

/** What came from the site a community or directory is on, with or without the campaign. */
export function broughtBySite(
  url: string | undefined,
  sources: ProjectAcquisitionWire | null,
): (SourceTotals & { site: string }) | null {
  const host = url && hostOfUrl(url)?.replace(/^www\./, '');
  if (!host) return null;
  const rows = (sources?.sources ?? []).filter(
    (s) => s.kind === 'referrer' && (s.name === host || s.name.endsWith(`.${host}`)),
  );
  return { site: host, ...add(rows) };
}

const figures = ({ visits, signUps }: SourceTotals): string =>
  `${visits} ${visits === 1 ? 'visit' : 'visits'}, ${signUps === null ? 'sign-ups unknown' : `${signUps} ${signUps === 1 ? 'sign-up' : 'sign-ups'}`}`;

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

function draftLine(row: OutreachDraftRow, sources: ProjectAcquisitionWire | null): string {
  const target = targetOf(row);
  // A person is known to the agent as somebody it may not write to again, not by address.
  const head = `- ${day(row.created_at)}, ${OUTREACH_KIND_LABELS[row.kind].toLowerCase()} for "${oneLineTitle(target.name)}"${target.url ? ` (${target.url})` : ''}: ${OUTREACH_STATE_LABELS[row.state].toLowerCase()}`;
  if (row.state === 'declined') {
    return `${head}. ${oneLineTitle(row.detail ?? '', OUTREACH_DECLINE_REASON_MAX + 50)} Do not write it again.`;
  }
  if (row.state !== 'sent_by_hub' && row.state !== 'sent_by_person') return `${head}.`;
  const site = broughtBySite(target.url, sources);
  return [
    `${head} on ${day(row.sent_at!)}.`,
    `Its links brought ${figures(broughtByLinks(row, sources))}.`,
    ...(site ? [`From ${site.site}: ${figures(site)}.`] : []),
    ...(row.replied_at ? ['The person answered.'] : []),
  ].join(' ');
}

const SIGNAL = (text: string): string => boundedInputText(text, 4_000);

export async function outreachInputs(
  project: Project,
  now: number,
): Promise<Array<{ title: string; text: string }>> {
  const stmts = getStmts();
  const goals = (await readProjectGoals(project, { fresh: true }).catch(() => null))?.document
    ?.goals;
  const last = listOutreachRuns(project.id).find((r) => r.state !== 'drafting');
  const shipped = shippedEpics(project.id).filter(
    (e) => e.completed_at >= (last?.created_at ?? 0) || e.run_id === null,
  );
  const epics = shipped.flatMap((e) => {
    const epic = stmts.getKanbanEpic.get(e.epic_id) as KanbanEpicRow | undefined;
    const done = epicProgress(e.epic_id)?.done ?? 0;
    return epic
      ? [
          `- ${day(e.completed_at)}: "${oneLineTitle(epic.name)}", ${done} ${done === 1 ? 'ticket' : 'tickets'}. ${oneLineTitle(epic.description ?? '', 400)}`,
        ]
      : [];
  });
  const sources = outreachSources(project, now);
  const drafts = listDrafts(project.id, SHOWN_DRAFTS);
  const period = sources && `from ${sources.from} to ${sources.to}`;
  return [
    {
      title: 'Goals and audience',
      text: SIGNAL(
        goals
          ? [
              `**Who it is for**: ${goals.audience}`,
              `**What it must do**: ${goals.must}`,
              ...(goals.mustNot ? [`**What it must not become**: ${goals.mustNot}`] : []),
            ].join('\n\n')
          : 'The project has no goals file that can be read. Go by what shipped.',
      ),
    },
    {
      title: last ? 'What shipped since the last run' : 'What shipped so far',
      text: SIGNAL(epics.join('\n') || 'Nothing.'),
    },
    {
      title: 'Where visitors came from',
      text: SIGNAL(
        sources?.countedUntil
          ? [
              `Visits of the live app ${period}. A sign-up is a visit that reached the sign-up page.`,
              '',
              `- all sources: ${figures(sources.totals)}`,
              ...sources.sources
                .slice(0, SHOWN_SOURCES)
                .map((s) => `- ${s.name ? `\`${s.name}\`` : sourceName(s)}: ${figures(s)}`),
            ].join('\n')
          : 'No visit was counted yet.',
      ),
    },
    {
      title: 'Your earlier drafts and what they brought',
      text: SIGNAL(
        drafts.length
          ? [
              ...(period ? [`Visits are counted ${period}.`, ''] : []),
              ...drafts.map((d) => draftLine(d, sources)),
            ].join('\n')
          : 'None yet: this is your first run.',
      ),
    },
  ];
}
