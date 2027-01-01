/** Problems seen in production that became cards, and those that were dealt with. */
import { readSignalCards, type ReportedCard } from '../board-report.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';

registerReportSection({
  key: 'signals',
  title: 'Production signals',
  order: 50,
  read({ project, from, to }) {
    const { opened, closed, openNow } = readSignalCards(project.id, from, to);
    const items = (cards: ReportedCard[]) =>
      cards.map(({ title, at }) => ({ title, at: new Date(at).toISOString() }));
    return {
      facts: [
        `Production signals in this period: ${opened.length} opened and ${closed.length} closed. Open when this report was made: ${openNow}.`,
      ],
      figures: [
        { key: 'opened', label: 'Opened', value: opened.length, unit: 'count' },
        { key: 'closed', label: 'Closed', value: closed.length, unit: 'count' },
        { key: 'open_now', label: 'Open when this was made', value: openNow, unit: 'count' },
      ],
      lists: [...reportList('Opened', items(opened)), ...reportList('Closed', items(closed))],
    };
  },
});
