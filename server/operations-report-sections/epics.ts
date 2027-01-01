/** The epic that runs or waits to start, who or what started it, and what it is for. */
import { readOpenEpics, type ReportedEpic } from '../board-report.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { epicStartedByLabel } from '../../shared/utils/epicStartedBy.js';
import { countText, viewRoute } from '../../shared/utils/operationsReport.js';

const DESCRIPTION_MAX = 600;

/** The first words of the epic's description, as one paragraph. */
function clipped(description: string | null): string {
  const text = (description ?? '')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > DESCRIPTION_MAX
    ? `${text.slice(0, DESCRIPTION_MAX - 3).trimEnd()}...`
    : text;
}

const STATE: Record<ReportedEpic['state'], string> = {
  running: 'Running.',
  asked: 'An agent asked to start it, which waits for approval.',
  planned: 'Not started yet.',
  stopped: 'Started, but not running now.',
};

const progress = ({ done, total }: ReportedEpic): string =>
  total === 0 ? 'It has no tickets yet.' : `${done} of ${countText(total, 'ticket')} done.`;

registerReportSection({
  key: 'epics',
  title: 'Current epic',
  order: 70,
  read({ project }) {
    const epics = readOpenEpics(project.id);
    const items = (list: ReportedEpic[]) =>
      list.map((epic) => {
        const starter = epicStartedByLabel({ started_by: epic.startedBy });
        return {
          title: epic.name,
          detail: [
            STATE[epic.state],
            starter && `${starter}.`,
            progress(epic),
            clipped(epic.description),
          ]
            .filter(Boolean)
            .join(' '),
          route: viewRoute(`epic:${project.id}:${epic.id}`),
        };
      });
    const running = epics.filter((e) => e.state === 'running');
    const waiting = epics.filter((e) => e.state !== 'running');
    return {
      facts:
        epics.length === 0
          ? ['No epic is running or waiting to start.']
          : running.map((e) => `The epic "${e.name}" is running. ${progress(e)}`),
      lists: [
        ...reportList('Running', items(running)),
        ...reportList('Waiting to start or go on', items(waiting)),
      ],
      notes: epics.length === 0 ? ['No epic is running or waiting to start.'] : [],
    };
  },
});
