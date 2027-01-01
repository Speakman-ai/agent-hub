/** Setups that stopped and are still missing. The report leaves this out otherwise. */
import { registerReportSection } from '../operations-report-registry.js';
import { readStoppedSetupItems } from '../project-setup-status.js';
import { viewRoute } from '../../shared/utils/operationsReport.js';
import { setupRunNote } from '../../shared/utils/setupStatus.js';

registerReportSection({
  key: 'setups',
  title: 'Setups',
  order: 15,
  async read({ project }) {
    const stopped = await readStoppedSetupItems(project);
    if (stopped.length === 0) return null;
    return {
      facts: [`Setups that stopped and are still missing: ${stopped.length}.`],
      figures: [{ key: 'stopped', label: 'Stopped setups', value: stopped.length, unit: 'count' }],
      waiting: stopped.map((item) => ({
        title: `The setup of "${item.label}" stopped`,
        detail: setupRunNote(item.state, item.lastRun)!,
        route: viewRoute(`project-settings:${project.id}:setup`),
      })),
    };
  },
});
