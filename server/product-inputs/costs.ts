/** What the project costs this month, against its caps. */
import { registerProductInput } from '../product-owner-input-registry.js';
import { projectCosts } from '../project-costs.js';
import { describeLimitUse, projectLimits } from '../project-spend-limit.js';
import { formatUsd } from '../../shared/utils/infraSpend.js';
import type { ProjectCostsWire } from '../../shared/utils/projectCosts.js';

registerProductInput<{ costs: ProjectCostsWire; caps: string[] }>({
  key: 'costs',
  title: 'Costs and caps',
  order: 90,
  read: ({ project, now }) => {
    const at = new Date(now);
    return {
      costs: projectCosts(project, at),
      caps: projectLimits(project, at)
        .filter((limit) => limit.capUsd !== null)
        .map((limit) => describeLimitUse(limit)),
    };
  },
  render: ({ costs, caps }) => {
    const { monthToDate: m, forecast, epics } = costs;
    return [
      `- this month so far: ${formatUsd(m.totalUsd)} (model ${formatUsd(m.modelUsd)}, hosting ${formatUsd(m.hostingUsd)}, database ${formatUsd(m.databaseUsd)}, the last two are estimates)`,
      `- expected at the end of the month: ${formatUsd(forecast.totalUsd)}`,
      ...epics
        .slice(0, 5)
        .map((e) => `- model runs of the epic "${e.name ?? 'deleted'}": ${formatUsd(e.modelUsd)}`),
      ...(caps.length > 0 ? caps.map((cap) => `- ${cap}`) : ['- no cap is set']),
    ].join('\n');
  },
});
