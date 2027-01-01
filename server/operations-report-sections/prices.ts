/** Plans and prices that changed in the period, who changed them and why. */
import { changeText, isOfPreviousAccount } from '../billing/plan-catalog.js';
import { listAppliedPlanChanges } from '../billing/plan-catalog-store.js';
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { PREVIOUS_ACCOUNT_NOTE } from '../../shared/utils/billingPlans.js';
import { countText, viewRoute } from '../../shared/utils/operationsReport.js';

registerReportSection({
  key: 'prices',
  title: 'Plans and prices',
  order: 46,
  read({ project, orgId, from, to }) {
    const changes = listAppliedPlanChanges({ orgId, projectId: project.id }, from, to);
    if (changes.length === 0) return null;
    const prices = changes.filter((c) => c.kind === 'price');
    const byAgent = prices.filter((c) => c.byKind !== 'person').length;
    return {
      facts: [
        `Plans and prices changed ${countText(changes.length, 'time')} in this period.`,
        ...(byAgent > 0 ? [`Price changes proposed by an agent: ${byAgent}.`] : []),
      ],
      figures: [
        { key: 'price_changes', label: 'Price changes', value: prices.length, unit: 'count' },
      ],
      lists: reportList(
        'Changes',
        changes.map((c) => ({
          title: changeText(c),
          detail: `By ${c.byName}${c.allowedBy ? ', allowed by a person' : ''}.${c.reason ? ` ${c.reason}` : ''}${isOfPreviousAccount(c) ? ` ${PREVIOUS_ACCOUNT_NOTE}` : ''}`,
          at: new Date(c.endedAt!).toISOString(),
          route: viewRoute(`project-settings:${project.id}:billing`),
        })),
      ),
    };
  },
});
