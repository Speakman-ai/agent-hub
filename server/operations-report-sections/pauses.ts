/** Each time the project stopped its own automatic work, and what holds it now. */
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { automaticWorkHolds } from '../project-autonomy.js';
import { reachedModelSpendLimit } from '../project-spend-limit.js';
import { listAutomaticWorkStops } from '../project-stop-history.js';
import type { Project } from '../types.js';
import {
  countText,
  durationText,
  viewRoute,
  type ReportItem,
} from '../../shared/utils/operationsReport.js';
import {
  AUTONOMY_OWNER_MISSING,
  AUTONOMY_OWNER_NO_ACCESS,
  DEPLOY_UNHEALTHY,
  MODEL_SPEND_CAP,
  PROJECT_PAUSED,
  TOTAL_SPEND_CAP,
} from '../../shared/utils/projectAutonomy.js';

const REASONS: Record<string, string> = {
  [DEPLOY_UNHEALTHY]: 'Paused after an unhealthy deploy that could not be undone',
  [MODEL_SPEND_CAP]: 'Stopped at the model spend cap',
  [TOTAL_SPEND_CAP]: 'Stopped at the monthly total cap',
  [AUTONOMY_OWNER_MISSING]: 'Stopped because the person it runs as has no account',
  [AUTONOMY_OWNER_NO_ACCESS]: 'Stopped because the person it runs as cannot open the project',
};

const reasonText = (reason: string): string =>
  REASONS[reason] ?? `Stopped: ${reason.replace(/_/g, ' ')}`;

/** What holds automatic work now until a person does something. */
function needsPerson(project: Project, now: number): ReportItem[] {
  const { pausedAt, pausedReason } = project.autonomy!;
  const route = viewRoute(`project-settings:${project.id}:autonomy`);
  return automaticWorkHolds(project).flatMap(({ reason, detail }): ReportItem[] => {
    if (reason === PROJECT_PAUSED) {
      const since = Date.parse(pausedAt ?? '');
      const why =
        pausedReason === DEPLOY_UNHEALTHY ? `${REASONS[DEPLOY_UNHEALTHY]}.` : pausedReason;
      return [
        {
          title: 'Resume the project, or keep it paused',
          detail: [
            Number.isNaN(since)
              ? null
              : `Automatic work has been paused for ${durationText(now - since)}.`,
            why && (why.endsWith('.') ? why : `${why}.`),
          ]
            .filter(Boolean)
            .join(' '),
          route,
        },
      ];
    }
    // A daily cap ends by itself within the day.
    if (reason === MODEL_SPEND_CAP && reachedModelSpendLimit(project)?.window === 'day') return [];
    return [{ title: reasonText(reason), ...(detail && { detail }), route }];
  });
}

registerReportSection({
  key: 'pauses',
  title: 'Times the project stopped itself',
  order: 80,
  read({ project, from, to, now }) {
    const stops = listAutomaticWorkStops(project.id, from, to);
    const began = stops.filter((s) => s.startedAt >= from);
    return {
      facts:
        began.length > 0
          ? [`The project stopped its own automatic work ${countText(began.length, 'time')}.`]
          : [],
      figures: [{ key: 'stops', label: 'Stops', value: began.length, unit: 'count' }],
      lists: reportList(
        'Stops',
        stops.map((stop) => ({
          title: reasonText(stop.reason),
          detail: [
            stop.endedAt !== null
              ? `For ${durationText(stop.endedAt - stop.startedAt)}.`
              : `For ${durationText(now - stop.startedAt)} so far.`,
            stop.startedAt < from && 'It began before this period.',
            stop.detail,
          ]
            .filter(Boolean)
            .join(' '),
          at: new Date(stop.startedAt).toISOString(),
        })),
      ),
      notes: stops.length === 0 ? ['The project did not stop itself in this period.'] : [],
      waiting: needsPerson(project, now),
    };
  },
});
