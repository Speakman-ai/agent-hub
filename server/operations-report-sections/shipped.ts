/** Epics and cards finished in the period, from the board. */
import { readShipped } from '../board-report.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { countText, viewRoute } from '../../shared/utils/operationsReport.js';

registerReportSection({
  key: 'shipped',
  title: 'Shipped',
  order: 20,
  read({ project, from, to }) {
    const { cards, epics } = readShipped(project.id, from, to);
    const items = (list: typeof cards) =>
      list.map(({ title, at }) => ({ title, at: new Date(at).toISOString() }));
    const nothing = 'Nothing was shipped in this period: no epic and no card was finished.';
    const none = cards.length + epics.length === 0;
    return {
      facts: [
        none
          ? nothing
          : `Finished in this period: ${countText(cards.length, 'card')} and ${countText(epics.length, 'epic')}.`,
      ],
      headline: `${countText(cards.length, 'card')} shipped`,
      figures: [
        { key: 'epics', label: 'Epics finished', value: epics.length, unit: 'count' },
        { key: 'cards', label: 'Cards finished', value: cards.length, unit: 'count' },
      ],
      lists: [
        ...reportList(
          'Epics',
          items(epics).map((item, i) => ({
            ...item,
            route: viewRoute(`epic:${project.id}:${epics[i]!.id}`),
          })),
        ),
        ...reportList('Cards', items(cards)),
      ],
      notes: none ? [nothing] : [],
    };
  },
});
