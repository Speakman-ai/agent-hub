/**
 * What a self-running project costs, as `GET /api/projects/:projectId/costs`
 * gives it and as the Costs page words it on web and mobile. The server owns the
 * numbers. Days and months are UTC.
 */
import type { EpicStartedBy } from './epicStartedBy.js';
import { epicStartedByLabel } from './epicStartedBy.js';
import { formatUsd } from './infraSpend.js';
import { reachedEarlierText } from './projectAutonomy.js';

/** The three parts add up to `totalUsd`. */
export interface CostAmounts {
  modelUsd: number;
  hostingUsd: number;
  databaseUsd: number;
  totalUsd: number;
}

/**
 * Where the cost of the shared machines or database came from:
 *   - `aws_bill`: what AWS billed for that day, settled;
 *   - `aws_estimate`: what AWS reported for that day and has not said is final;
 *   - `recent_aws_rate`: the hourly rate of the latest days AWS reported;
 *   - `configured_rate`: the hourly rate set in the Hub.
 */
export type CostBasis = 'aws_bill' | 'aws_estimate' | 'recent_aws_rate' | 'configured_rate';

export interface CostDay extends CostAmounts {
  /** `YYYY-MM-DD`. */
  day: string;
  /** Null on a day the app had no place on the hosts. */
  hostingBasis: CostBasis | null;
  /** Null on a day it had no database. */
  databaseBasis: CostBasis | null;
}

/** The hosting or the database of the app. */
export interface CostPartInfo {
  /** The rate for days without an AWS figure, per host or for the database service. */
  usdPerHour: number;
  rateBasis: Extract<CostBasis, 'recent_aws_rate' | 'configured_rate'>;
  /**
   * Days of this month that were split from the settled AWS bill, from an AWS figure
   * that is not final, and that used an hourly rate.
   */
  billedDays: number;
  provisionalDays: number;
  rateDays: number;
  /** The app's part of what all apps use now, 0 to 100. Null while it uses nothing. */
  sharePercent: number | null;
}

export interface CostEpic {
  epicId: string;
  /** Null when the epic was deleted. */
  name: string | null;
  modelUsd: number;
  startedBy: EpicStartedBy | null;
}

export interface CostDeploy {
  id: string;
  environment: string;
  ref: string;
  /** ISO time it succeeded. */
  completedAt: string;
  before24hUsd: number;
  after24hUsd: number;
  /** The 24 hours after it are not over. */
  afterOpen: boolean;
}

export interface ProjectCostsWire {
  projectId: string;
  /** `YYYY-MM`. */
  month: string;
  /** ISO time the figures are for. */
  asOf: string;
  /** `autonomy.totalSpend.monthlyUsd`. Null: no cap. */
  capUsd: number | null;
  capReached: boolean;
  /** False while the self-running option is off, when the cap stops nothing. */
  capActive: boolean;
  monthToDate: CostAmounts;
  /** At the end of the month. */
  forecast: CostAmounts;
  /** The part of the model spend no engine reported, and how many runs it is for. */
  model: { estimatedUsd: number; estimatedRuns: number };
  hosting: CostPartInfo;
  database: CostPartInfo;
  /** Every day of the month until now, oldest first. */
  days: CostDay[];
  /** Model spend of the month per epic, largest first. */
  epics: CostEpic[];
  /** Model spend outside any epic. With `epics` it adds up to `monthToDate.modelUsd`. */
  outsideEpicsUsd: number;
  /** The latest successful deploys, newest first. */
  deploys: CostDeploy[];
}

export const COST_PARTS = [
  { key: 'modelUsd', label: 'Model' },
  { key: 'hostingUsd', label: 'Hosting' },
  { key: 'databaseUsd', label: 'Database' },
] as const satisfies ReadonlyArray<{ key: keyof CostAmounts; label: string }>;

export type CostPartKey = (typeof COST_PARTS)[number]['key'];

export const COSTS_COPY = {
  title: 'Costs',
  thisMonth: 'This month',
  total: 'Total',
  forecast: 'Forecast for the month',
  forecastHint:
    'Hosting and database at what they cost now until the month ends, plus model spend at the daily average of the last 7 days.',
  perDay: 'Per day',
  credits: 'Below the line: credits and refunds.',
  estimatesTitle: 'How hosting and database are estimated',
  split:
    'Apps share the machines and one database service. The whole cost of a day is split between the apps that were on them: machines by reserved size and hours, the database service by storage and hours. An app that is alone carries all of it, idle room included. Credits and refunds are split the same way, so a day can cost nothing or less.',
  epics: 'Model spend per epic',
  outsideEpics: 'Outside any epic',
  outsideEpicsHint: 'Chats, turn summaries, Slack replies and other work that belongs to no epic.',
  noEpics: 'No model spend this month.',
  deploys: 'Model spend around the last deploys',
  noDeploys: 'No successful deploys yet.',
  capSettings: 'Open cap settings',
  failed: 'The costs could not be loaded.',
} as const;

export const costMonthName = (month: string): string => {
  const [year, m] = month.split('-').map(Number);
  return new Date(Date.UTC(year!, m! - 1, 1)).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
};

/** "$12.00 of $50.00 used (24%)", or that there is no cap. */
export function costCapText(costs: ProjectCostsWire): string {
  const spent = formatUsd(costs.monthToDate.totalUsd);
  if (costs.capUsd === null) {
    return 'No monthly total cap is set, so this figure never stops automatic work.';
  }
  const percent = Math.max(0, Math.floor((costs.monthToDate.totalUsd / costs.capUsd) * 100 + 1e-6));
  const used = `${spent} of the ${formatUsd(costs.capUsd)} monthly total cap used (${percent}%).`;
  if (!costs.capActive) return `${used} The self-running option is off, so the cap stops nothing.`;
  const earlier = reachedEarlierText({
    reached: costs.capReached,
    spentUsd: costs.monthToDate.totalUsd,
    capUsd: costs.capUsd,
  });
  return costs.capReached
    ? `${used}${earlier} Automatic work is stopped until the month ends, a person raises the cap or the final AWS bill turns out lower than estimated. The live app keeps running.`
    : used;
}

/** How full the cap bar is, 0 to 100. Null without a cap. */
export const costCapPercent = (costs: ProjectCostsWire): number | null =>
  costs.capUsd === null
    ? null
    : Math.max(0, Math.min(100, (costs.monthToDate.totalUsd / costs.capUsd) * 100));

/** Null when every run reported its cost. */
export function costModelEstimateText({ model }: ProjectCostsWire): string | null {
  if (model.estimatedRuns === 0) return null;
  const runs = model.estimatedRuns === 1 ? '1 run' : `${model.estimatedRuns} runs`;
  return `Model spend includes an estimated ${formatUsd(model.estimatedUsd)} for ${runs} that reported no cost, counted on the high side.`;
}

const days = (n: number) => (n === 1 ? '1 day' : `${n} days`);

function partText(info: CostPartInfo, what: string, unit: string, shareOf: string): string {
  const rate =
    info.rateBasis === 'configured_rate'
      ? `the configured rate of ${formatUsd(info.usdPerHour)} per ${unit}`
      : `the rate on recent AWS bills, ${formatUsd(info.usdPerHour)} per ${unit}`;
  const used = [
    info.billedDays > 0 && `from the AWS bill for ${days(info.billedDays)}`,
    info.provisionalDays > 0 && `${BASIS_TEXT.aws_estimate} for ${days(info.provisionalDays)}`,
    info.rateDays > 0 && `from ${rate} for ${days(info.rateDays)}`,
  ].filter((text) => text !== false);
  const last = used.pop();
  const basis = last
    ? `${what} is an estimate: ${used.length ? `${used.join(', ')} and ` : ''}${last}.`
    : `${what} has cost nothing this month.`;
  return info.sharePercent === null
    ? basis
    : `${basis} This app has ${formatPercent(info.sharePercent)} of ${shareOf} now.`;
}

export const formatPercent = (value: number): string =>
  `${value > 0 && value < 1 ? '<1' : Math.round(value)}%`;

export const hostingEstimateText = ({ hosting }: ProjectCostsWire): string =>
  partText(hosting, 'Hosting', 'machine and hour', 'the size reserved on the machines');

export const databaseEstimateText = ({ database }: ProjectCostsWire): string =>
  partText(database, 'Database', 'hour of the database service', 'the storage in use');

const BASIS_TEXT: Record<CostBasis, string> = {
  aws_bill: 'from the AWS bill',
  aws_estimate: 'from AWS figures that can still change',
  recent_aws_rate: 'from the rate on recent AWS bills',
  configured_rate: 'from the configured rate',
};

/** One day of the chart in words. */
export function costDayText(day: CostDay): string {
  const estimated = (basis: CostBasis | null) => (basis ? ` (estimated ${BASIS_TEXT[basis]})` : '');
  return `${day.day}: ${formatUsd(day.totalUsd)}. Model ${formatUsd(day.modelUsd)}, hosting ${formatUsd(day.hostingUsd)}${estimated(day.hostingBasis)}, database ${formatUsd(day.databaseUsd)}${estimated(day.databaseBasis)}`;
}

export interface CostBar {
  day: CostDay;
  /** Heights of the stacked costs, 0 to 1 of the chart's part above zero. */
  parts: Record<CostPartKey, number>;
  /** Heights of the stacked credits, 0 to 1 of the part below zero. */
  credits: Record<CostPartKey, number>;
}

export interface CostChart {
  bars: CostBar[];
  /** The dearest day. */
  maxUsd: number;
  /** How much of the chart's height is below zero, 0 to 1. 0 without credits. */
  belowZero: number;
}

export function costBars(costDays: readonly CostDay[]): CostChart {
  const stack = (day: CostDay, sign: 1 | -1) =>
    COST_PARTS.reduce((sum, { key }) => sum + Math.max(0, sign * day[key]), 0);
  const highest = (sign: 1 | -1) => Math.max(0, ...costDays.map((day) => stack(day, sign)));
  const [above, below] = [highest(1), highest(-1)];
  const heights = (day: CostDay, sign: 1 | -1, max: number) => {
    const height = (usd: number) => (max > 0 ? Math.max(0, sign * usd) / max : 0);
    return {
      modelUsd: height(day.modelUsd),
      hostingUsd: height(day.hostingUsd),
      databaseUsd: height(day.databaseUsd),
    };
  };
  return {
    maxUsd: costDays.length ? Math.max(...costDays.map((d) => d.totalUsd)) : 0,
    belowZero: below > 0 ? below / (above + below) : 0,
    bars: costDays.map((day) => ({
      day,
      parts: heights(day, 1, above),
      credits: heights(day, -1, below),
    })),
  };
}

export const costEpicName = (epic: CostEpic): string => epic.name ?? 'Deleted epic';

export const costEpicStarter = (epic: CostEpic): string =>
  epicStartedByLabel({ started_by: epic.startedBy }) ?? 'No start recorded';

export const costDeployName = (deploy: CostDeploy): string =>
  `${deploy.environment}, ${/^[0-9a-f]{40}$/.test(deploy.ref) ? deploy.ref.slice(0, 7) : deploy.ref}`;

export const costDeployTime = (deploy: CostDeploy): string =>
  `${deploy.completedAt.slice(0, 10)} ${deploy.completedAt.slice(11, 16)} UTC`;

export const costDeployText = (deploy: CostDeploy): string =>
  `${formatUsd(deploy.before24hUsd)} in the 24 hours before, ${formatUsd(deploy.after24hUsd)} in the 24 hours after${deploy.afterOpen ? ' so far' : ''}`;
