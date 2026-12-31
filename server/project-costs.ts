/**
 * What a self-running project costs: model runs from the spend ledger, plus the
 * estimated cost of its app's place and database (`production-costs.ts`).
 *
 * Model spend is counted the way the model spend cap counts it, so a run that
 * reported no cost counts on the high side. For other modules:
 *   - {@link projectCostDays}: any range of UTC days
 *   - {@link projectCostTotal}: one sum over a range
 *   - {@link projectCosts}: the current month as the Costs page shows it
 *
 * Nothing here calls AWS.
 */
import { getDb } from './db.js';
import { epicStart } from './epic-plan-approval.js';
import { epicStarter } from './epic-starter.js';
import { getActiveOrgId } from './orgs.js';
import { countedModelSpend, countedModelSpendBy, nextReset } from './project-spend-limit.js';
import {
  DAY_MS,
  currentProductionCost,
  productionCostDays,
  utcDay,
  type CostOwner,
  type ProductionCostDay,
} from './production-costs.js';
import { deleteTotalCapStops, totalCapReached } from './total-cap-stop.js';
import type { Project } from './types.js';
import type {
  CostAmounts,
  CostBasis,
  CostDay,
  CostDeploy,
  CostEpic,
  CostPartInfo,
  ProjectCostsWire,
} from '../shared/utils/projectCosts.js';

/** Days of model spend the forecast averages. */
const FORECAST_DAYS = 7;
const DEPLOYS_SHOWN = 5;

const sqlTime = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

export const monthStart = (at: Date): number => Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1);

function costOwner(projectId: string): CostOwner {
  const reset = getDb()
    .prepare('SELECT at FROM project_cost_resets WHERE project_id = ?')
    .pluck()
    .get(projectId) as number | undefined;
  return { orgId: getActiveOrgId(), projectId, since: reset ?? 0 };
}

/** The project is deleted. A later one with its id does not start with its costs. */
export function forgetProjectCosts(projectId: string, now = Date.now()): void {
  getDb()
    .prepare('INSERT OR REPLACE INTO project_cost_resets (project_id, at) VALUES (?, ?)')
    .run(projectId, now);
  deleteTotalCapStops(projectId);
}

const amounts = (modelUsd: number, hostingUsd: number, databaseUsd: number): CostAmounts => ({
  modelUsd,
  hostingUsd,
  databaseUsd,
  totalUsd: modelUsd + hostingUsd + databaseUsd,
});

/** One entry per UTC day from the day of `from` (epoch ms) until `to` or now, `to` excluded. */
export function projectCostDays(
  projectId: string,
  from: number,
  to: number,
  now = Date.now(),
): CostDay[] {
  const start = Date.parse(utcDay(from));
  const model = countedModelSpendBy(getDb(), projectId, 'day', sqlTime(start), sqlTime(to));
  return productionCostDays(costOwner(projectId), start, to, now).map(
    ({ day, hosting, database }) => ({
      day,
      ...amounts(model.get(day)?.usd ?? 0, hosting.usd, database.usd),
      hostingBasis: hosting.basis,
      databaseBasis: database.basis,
    }),
  );
}

export interface ProjectCostTotal extends CostAmounts {
  /** Hosting, database and the model runs that reported no cost. */
  estimatedUsd: number;
  /** Those runs. */
  estimatedRuns: number;
  /** The days hosting and database are the sum of. */
  productionDays: ProductionCostDay[];
}

/** The sum over the same days as {@link projectCostDays}. */
export function projectCostTotal(
  projectId: string,
  from: number,
  to: number,
  now = Date.now(),
): ProjectCostTotal {
  const start = Date.parse(utcDay(from));
  const model = countedModelSpend(getDb(), projectId, sqlTime(start), sqlTime(to));
  let [hostingUsd, databaseUsd] = [0, 0];
  const productionDays = productionCostDays(costOwner(projectId), start, to, now);
  for (const day of productionDays) {
    hostingUsd += day.hosting.usd;
    databaseUsd += day.database.usd;
  }
  return {
    ...amounts(model.usd, hostingUsd, databaseUsd),
    estimatedUsd: model.estimatedUsd + hostingUsd + databaseUsd,
    estimatedRuns: model.estimatedRuns,
    productionDays,
  };
}

/** What a day of model runs costs lately. A project younger than a week is averaged over its age. */
function recentModelUsdPerDay(projectId: string, now: number): number {
  const first = getDb()
    .prepare('SELECT MIN(recorded_at) FROM model_spend_turns WHERE project_id = ?')
    .pluck()
    .get(projectId) as string | null;
  if (!first) return 0;
  const from = now - FORECAST_DAYS * DAY_MS;
  const age = (now - Date.parse(`${first.replace(' ', 'T')}Z`)) / DAY_MS;
  const days = Math.min(FORECAST_DAYS, Math.max(1, age));
  return countedModelSpend(getDb(), projectId, sqlTime(from)).usd / days;
}

function lastDeploys(projectId: string, now: number): CostDeploy[] {
  const rows = getDb()
    .prepare(
      `SELECT id, environment, ref, datetime(completed_at) AS completed_at FROM deployments
        WHERE project_id = ? AND status = 'success' AND completed_at IS NOT NULL
        ORDER BY datetime(completed_at) DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, DEPLOYS_SHOWN) as Array<{
    id: string;
    environment: string;
    ref: string;
    completed_at: string;
  }>;
  const spent = (from: number, to: number) =>
    countedModelSpend(getDb(), projectId, sqlTime(from), sqlTime(to)).usd;
  return rows.map(({ id, environment, ref, completed_at }) => {
    const at = Date.parse(`${completed_at.replace(' ', 'T')}Z`);
    return {
      ...{ id, environment, ref, completedAt: new Date(at).toISOString() },
      before24hUsd: spent(at - DAY_MS, at),
      after24hUsd: spent(at, at + DAY_MS),
      afterOpen: at + DAY_MS > now,
    };
  });
}

function epicCosts(projectId: string, from: number): { epics: CostEpic[]; outsideUsd: number } {
  const spend = countedModelSpendBy(getDb(), projectId, 'epic', sqlTime(from));
  const nameOf = getDb().prepare('SELECT name FROM kanban_epics WHERE id = ?').pluck();
  const epics: CostEpic[] = [];
  for (const [epicId, { usd }] of spend) {
    if (epicId === null) continue;
    const start = epicStart(epicId);
    epics.push({
      epicId,
      name: (nameOf.get(epicId) as string | undefined) ?? null,
      modelUsd: usd,
      startedBy: start && epicStarter(start),
    });
  }
  return {
    epics: epics.sort((a, b) => b.modelUsd - a.modelUsd),
    outsideUsd: spend.get(null)?.usd ?? 0,
  };
}

/** The current UTC month of a project created with the self-running option. */
export function projectCosts(project: Project, at = new Date()): ProjectCostsWire {
  const now = at.getTime();
  const from = monthStart(at);
  // To the month's end like the cap, which counts the current second too.
  const end = nextReset('month', at).getTime();
  const month = projectCostTotal(project.id, from, end, now);
  const days = projectCostDays(project.id, from, end, now);
  const current = currentProductionCost(costOwner(project.id), now);
  const daysLeft = (end - now) / DAY_MS;
  const capUsd = project.autonomy?.totalSpend?.monthlyUsd ?? null;
  const model = countedModelSpend(getDb(), project.id, sqlTime(from));
  const { epics, outsideUsd } = epicCosts(project.id, from);

  const part = (key: 'hosting' | 'database'): CostPartInfo => {
    const bases = days.map((d) => d[`${key}Basis`]).filter((basis) => basis !== null);
    const count = (basis: CostBasis) => bases.filter((b) => b === basis).length;
    const [billedDays, provisionalDays] = [count('aws_bill'), count('aws_estimate')];
    const { usdPerHour, rateBasis, sharePercent } = current[key];
    return {
      ...{ usdPerHour, rateBasis, sharePercent, billedDays, provisionalDays },
      rateDays: bases.length - billedDays - provisionalDays,
    };
  };

  return {
    projectId: project.id,
    month: utcDay(now).slice(0, 7),
    asOf: at.toISOString(),
    capUsd,
    capReached: totalCapReached(project.id, new Date(from).toISOString(), capUsd, month),
    capActive: project.autonomy?.enabled === true,
    monthToDate: amounts(month.modelUsd, month.hostingUsd, month.databaseUsd),
    forecast: amounts(
      month.modelUsd + recentModelUsdPerDay(project.id, now) * daysLeft,
      month.hostingUsd + current.hosting.usdPerDay * daysLeft,
      month.databaseUsd + current.database.usdPerDay * daysLeft,
    ),
    model: { estimatedUsd: model.estimatedUsd, estimatedRuns: model.estimatedRuns },
    hosting: part('hosting'),
    database: part('database'),
    days,
    epics,
    outsideEpicsUsd: outsideUsd,
    deploys: lastDeploys(project.id, now),
  };
}
