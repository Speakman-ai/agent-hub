/** What the period cost, and how the caps stand. The figures are those of the Costs page. */
import { registerReportSection, type ReportContext } from '../operations-report-registry.js';
import type { ProductionCostDay } from '../production-costs.js';
import { monthStart, projectCostDays, projectCostTotal } from '../project-costs.js';
import { formatUsd } from '../../shared/utils/infraSpend.js';
import { countText, type ReportFigure } from '../../shared/utils/operationsReport.js';
import { costMonthName, type CostBasis } from '../../shared/utils/projectCosts.js';

/** What the estimate for hosting or the database rests on, by days. */
function basisNote(days: readonly ProductionCostDay[], part: 'hosting' | 'database') {
  const bases = days.map((day) => day[part].basis).filter((b): b is CostBasis => b !== null);
  const count = (...of: CostBasis[]) => bases.filter((b) => of.includes(b)).length;
  const provisional = count('aws_estimate');
  const parts: Array<[number, string]> = [
    [count('aws_bill'), 'from the AWS bill'],
    [provisional, 'from AWS figures that can still change'],
    [count('recent_aws_rate'), 'at the rate of recent AWS bills'],
    [count('configured_rate'), 'at the rate configured in Agent Hub'],
  ];
  const text = parts.filter(([n]) => n > 0).map(([n, how]) => `${countText(n, 'day')} ${how}`);
  return {
    note: text.length > 0 ? `estimate: ${text.join(', ')}` : 'nothing was used',
    open: bases.length - count('aws_bill') > 0,
  };
}

/** The caps, against what was used by the end of the period in the month that day is in. */
function capFigures({ project, to, now }: ReportContext): ReportFigure[] {
  const { modelSpend, totalSpend } = project.autonomy!;
  const from = monthStart(new Date(to - 1));
  const month = costMonthName(new Date(from).toISOString().slice(0, 7));
  const used = projectCostTotal(project.id, from, to, now);
  const cap = (key: string, label: string, value: number | null | undefined, usedUsd: number) =>
    value == null
      ? []
      : [
          {
            ...{ key, label, value, unit: 'usd' as const },
            note: `${formatUsd(usedUsd)} used in ${month} by the end of this period`,
          },
        ];
  const highestDay = Math.max(
    0,
    ...projectCostDays(project.id, from, to, now).map((d) => d.modelUsd),
  );
  return [
    ...(modelSpend?.dailyUsd == null
      ? []
      : [
          {
            ...{ key: 'cap_model_daily', label: 'Daily model spend cap' },
            ...{ value: modelSpend.dailyUsd, unit: 'usd' as const },
            note: `the highest day in ${month} was ${formatUsd(highestDay)}`,
          },
        ]),
    ...cap('cap_model_monthly', 'Monthly model spend cap', modelSpend?.monthlyUsd, used.modelUsd),
    ...cap('cap_total_monthly', 'Monthly total cap', totalSpend?.monthlyUsd, used.totalUsd),
  ];
}

registerReportSection({
  key: 'costs',
  title: 'Costs',
  order: 40,
  read(ctx) {
    const { project, from, to, now } = ctx;
    const total = projectCostTotal(project.id, from, to, now);
    const hosting = basisNote(total.productionDays, 'hosting');
    const database = basisNote(total.productionDays, 'database');
    const modelEstimate = total.estimatedUsd - total.hostingUsd - total.databaseUsd;
    const caps = capFigures(ctx);
    return {
      facts: [
        `This period cost ${formatUsd(total.totalUsd)}: ${formatUsd(total.modelUsd)} for models, and by estimate ${formatUsd(total.hostingUsd)} for hosting and ${formatUsd(total.databaseUsd)} for the database.`,
        ...caps.map((c) => `${c.label}: ${formatUsd(c.value)}, and ${c.note}.`),
      ],
      headline: `${formatUsd(total.totalUsd)} spent`,
      figures: [
        {
          ...{ key: 'model', label: 'Model', value: total.modelUsd, unit: 'usd' },
          ...(total.estimatedRuns > 0 && {
            note: `including an estimated ${formatUsd(modelEstimate)} for ${countText(total.estimatedRuns, 'run')} that reported no cost`,
          }),
        },
        {
          ...{ key: 'hosting', label: 'Hosting', value: total.hostingUsd, unit: 'usd' },
          note: hosting.note,
        },
        {
          ...{ key: 'database', label: 'Database', value: total.databaseUsd, unit: 'usd' },
          note: database.note,
        },
        { key: 'total', label: 'Total', value: total.totalUsd, unit: 'usd' },
        ...caps,
      ],
      notes: [
        ...(hosting.open || database.open
          ? [
              'Hosting and database were not final for every day when this report was made. The Costs page has the settled figures later; this report keeps the ones above.',
            ]
          : []),
        ...(caps.length === 0 ? ['No spend cap is set.'] : []),
      ],
    };
  },
});
