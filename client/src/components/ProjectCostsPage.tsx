import { DollarSign } from 'lucide-react';
import { formatUsd } from '@shared/utils/infraSpend';
import {
  COSTS_COPY,
  COST_PARTS,
  costBars,
  costCapPercent,
  costCapText,
  costDayText,
  costDeployName,
  costDeployText,
  costDeployTime,
  costEpicName,
  costEpicStarter,
  costModelEstimateText,
  costMonthName,
  databaseEstimateText,
  hostingEstimateText,
  type CostPartKey,
} from '@shared/utils/projectCosts';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useProjectCosts } from '@shared/hooks/useProjectCosts';
import { useBillingEvents } from '@shared/hooks/useBillingEvents';
import { useProjectRevenue } from '@shared/hooks/useProjectRevenue';
import { REVENUE_COPY } from '@shared/utils/projectRevenue';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import { Row, Section } from './CostSection';
import ProjectBillingEvents from './ProjectBillingEvents';
import { ProjectRevenueSections, RevenueProblem } from './ProjectRevenueSections';

const PART_COLOR: Record<CostPartKey, string> = {
  modelUsd: 'bg-sky-500',
  hostingUsd: 'bg-amber-500',
  databaseUsd: 'bg-emerald-500',
};

/**
 * What a project created with the self-running option costs, and what its app earns once a
 * Stripe account is connected. Nothing for any other.
 */
export default function ProjectCostsPage({
  project,
  revision,
  onOpenCapSettings,
}: {
  project: { id: string; name?: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onOpenCapSettings: () => void;
}) {
  const { costs, failed, reload } = useProjectCosts(api.getProjectCosts, project, revision);
  const income = useProjectRevenue(api.getProjectRevenue, project, revision);
  const billing = useBillingEvents(api, project, revision);
  const reloadAll = async () => {
    await Promise.all([reload(), income.reload(), billing.reload()]);
  };
  useVisibleIntervalRefresh(reloadAll, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;

  const problem = failed && (
    <p className="text-sm text-red-400" role="alert" data-testid="costs-failed">
      {COSTS_COPY.failed}{' '}
      <button type="button" className="underline" onClick={() => void reload()}>
        Try again
      </button>
    </p>
  );
  const header = (
    <div className="flex items-center gap-2">
      <DollarSign className="text-emerald-400" size={20} />
      <h2 className="text-xl font-semibold text-gray-100">
        {project.name} · {income.revenue?.connected ? REVENUE_COPY.title : COSTS_COPY.title}
      </h2>
      {costs && <span className="text-sm text-gray-500">{costMonthName(costs.month)}</span>}
    </div>
  );
  if (!costs) {
    return (
      <div className="mx-auto max-w-5xl space-y-4" data-testid="project-costs-page">
        {header}
        {problem || <p className="text-sm text-gray-500">Loading…</p>}
      </div>
    );
  }

  const { bars, maxUsd, belowZero } = costBars(costs.days);
  const percent = costCapPercent(costs);
  const modelEstimate = costModelEstimateText(costs);
  return (
    <div className="mx-auto max-w-5xl space-y-4" data-testid="project-costs-page">
      {header}
      {problem}
      {income.failed && <RevenueProblem onRetry={() => void income.reload()} />}
      {income.revenue && <ProjectRevenueSections read={income.revenue} />}
      <ProjectBillingEvents billing={billing} />

      <Section title={COSTS_COPY.thisMonth} testId="costs-month">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-gray-500">
              <tr>
                <th className="py-1 font-normal" />
                <th className="py-1 text-right font-normal">So far</th>
                <th className="py-1 text-right font-normal">Forecast</th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-gray-200">
              {COST_PARTS.map(({ key, label }) => (
                <tr key={key}>
                  <th className="py-1 font-normal" scope="row">
                    <span className={`mr-2 inline-block h-2 w-2 rounded-full ${PART_COLOR[key]}`} />
                    {label}
                  </th>
                  <td className="text-right" data-testid={`costs-month-${key}`}>
                    {formatUsd(costs.monthToDate[key])}
                  </td>
                  <td className="text-right" data-testid={`costs-forecast-${key}`}>
                    {formatUsd(costs.forecast[key])}
                  </td>
                </tr>
              ))}
              <tr className="border-t border-gray-800 font-semibold">
                <th className="py-1" scope="row">
                  {COSTS_COPY.total}
                </th>
                <td className="text-right" data-testid="costs-month-totalUsd">
                  {formatUsd(costs.monthToDate.totalUsd)}
                </td>
                <td className="text-right" data-testid="costs-forecast-totalUsd">
                  {formatUsd(costs.forecast.totalUsd)}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-500">
          {COSTS_COPY.forecast}: {COSTS_COPY.forecastHint}
        </p>
        {percent !== null && (
          <div className="h-2 overflow-hidden rounded bg-gray-700/40">
            <div
              className={`h-full ${percent >= 80 ? 'bg-amber-500' : 'bg-sky-500'}`}
              style={{ width: `${percent}%` }}
              data-testid="costs-cap-bar"
            />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <p
            className={`min-w-0 flex-1 text-xs ${costs.capReached ? 'text-amber-300' : 'text-gray-400'}`}
            data-testid="costs-cap"
          >
            {costCapText(costs)}
          </p>
          <button
            type="button"
            onClick={onOpenCapSettings}
            className="rounded-lg bg-gray-700 px-3 py-1.5 text-xs text-white hover:bg-gray-600"
            data-testid="costs-cap-settings"
          >
            {COSTS_COPY.capSettings}
          </button>
        </div>
      </Section>

      <Section title={COSTS_COPY.perDay} testId="costs-days">
        <div className="flex h-36 items-end gap-[2px]" role="img" aria-label="Costs per day">
          {bars.map(({ day, parts, credits }) => (
            <div
              key={day.day}
              className="flex h-full min-w-[2px] flex-1 flex-col rounded-sm bg-gray-700/20"
              title={costDayText(day)}
              data-testid="costs-day"
            >
              <div
                className="flex flex-col-reverse"
                style={{ height: `${(1 - belowZero) * 100}%` }}
              >
                {COST_PARTS.map(({ key }) => (
                  <div
                    key={key}
                    className={PART_COLOR[key]}
                    style={{ height: `${parts[key] * 100}%` }}
                  />
                ))}
              </div>
              {belowZero > 0 && (
                <div
                  className="border-t border-gray-500"
                  style={{ height: `${belowZero * 100}%` }}
                  data-testid="costs-day-credits"
                >
                  {COST_PARTS.map(({ key }) => (
                    <div
                      key={key}
                      className={PART_COLOR[key]}
                      style={{ height: `${credits[key] * 100}%` }}
                    />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
        {belowZero > 0 && <p className="text-xs text-gray-500">{COSTS_COPY.credits}</p>}
        <div className="flex justify-between text-xs text-gray-500">
          <span>{costs.days[0]?.day}</span>
          <span>Highest day {formatUsd(maxUsd)}</span>
          <span>{costs.days.at(-1)?.day}</span>
        </div>
      </Section>

      <Section title={COSTS_COPY.estimatesTitle} testId="costs-estimates">
        <div className="space-y-2 text-xs text-gray-400">
          <p data-testid="costs-hosting-estimate">{hostingEstimateText(costs)}</p>
          <p data-testid="costs-database-estimate">{databaseEstimateText(costs)}</p>
          {modelEstimate && <p data-testid="costs-model-estimate">{modelEstimate}</p>}
          <p>{COSTS_COPY.split}</p>
        </div>
      </Section>

      <Section title={COSTS_COPY.epics} testId="costs-epics">
        {costs.monthToDate.modelUsd === 0 ? (
          <p className="text-xs text-gray-500">{COSTS_COPY.noEpics}</p>
        ) : (
          <ul className="space-y-2">
            {costs.epics.map((epic) => (
              <Row
                key={epic.epicId}
                title={costEpicName(epic)}
                hint={costEpicStarter(epic)}
                value={formatUsd(epic.modelUsd)}
              />
            ))}
            <Row
              title={COSTS_COPY.outsideEpics}
              hint={COSTS_COPY.outsideEpicsHint}
              value={formatUsd(costs.outsideEpicsUsd)}
            />
          </ul>
        )}
      </Section>

      <Section title={COSTS_COPY.deploys} testId="costs-deploys">
        {costs.deploys.length === 0 ? (
          <p className="text-xs text-gray-500">{COSTS_COPY.noDeploys}</p>
        ) : (
          <ul className="space-y-2 text-sm text-gray-200">
            {costs.deploys.map((deploy) => (
              <li key={deploy.id}>
                {costDeployName(deploy)}
                <span className="ml-2 text-xs text-gray-500">{costDeployTime(deploy)}</span>
                <span className="block text-xs text-gray-400">{costDeployText(deploy)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
