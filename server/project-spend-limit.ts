/**
 * Stops automatic work on a self-running project once its model runs cost as
 * much as `autonomy.modelSpend` allows for the UTC day or month.
 *
 * Only new automatic work is refused: running turns finish, and what a person
 * starts by hand never asks the gate. The windows roll over by themselves.
 *
 * What a run counts for:
 *   - the cost its engine reported;
 *   - else, with no tokens reported either, {@link UNREPORTED_RUN_USD};
 *   - else its tokens at list price, as the ledger estimated them;
 *   - else its tokens at the model's highest rate, or at the highest rate in
 *     the price table when the model has none (`ceilingCostUsd`).
 *
 * Imported at boot. The caps are read from the project on every check, so a cap
 * a person raises counts from the next one.
 */
import type Database from 'better-sqlite3';
import { getDb } from './db.js';
import { ceilingCostUsd } from './model-prices.js';
import { registerAutomaticWorkCheck } from './project-autonomy.js';
import { currentSpendWindow } from './project-spend.js';
import {
  MODEL_SPEND_CAP,
  estimateSubject,
  reachedEarlierText,
} from '../shared/utils/projectAutonomy.js';
import { formatUsd } from '../shared/utils/infraSpend.js';
import type { Project } from './types.js';

type Db = Database.Database;

/** What a run that reported neither cost nor tokens counts for. Deliberately on the high side. */
export const UNREPORTED_RUN_USD = 2;

/** One cap over one window. Another kind of cap is another `limit`. */
export interface ProjectLimitStatus {
  limit: 'model_spend' | 'total_spend' | (string & {});
  window: 'day' | 'month';
  /** Null: this window has no cap. */
  capUsd: number | null;
  spentUsd: number;
  /** The part of `spentUsd` that no engine reported, and for `total_spend` hosting and database too. */
  estimatedUsd: number;
  /** How many model runs reported no cost. */
  estimatedRuns: number;
  reached: boolean;
  /** ISO times. */
  windowStart: string;
  resetsAt: string;
}

export interface CountedSpend {
  usd: number;
  estimatedUsd: number;
  estimatedRuns: number;
}

const GROUP_BY = { day: 'substr(recorded_at, 1, 10)', epic: 'epic_id', none: 'NULL' };

/** {@link countedModelSpend} per UTC day or per epic. The key null is work outside any epic. */
export function countedModelSpendBy(
  db: Db,
  projectId: string,
  by: keyof typeof GROUP_BY,
  from: string,
  to?: string,
): Map<string | null, CountedSpend> {
  const rows = db
    .prepare(
      `SELECT ${GROUP_BY[by]} AS groupKey,
              CASE WHEN cost_usd IS NOT NULL THEN 'reported'
                   WHEN COALESCE(input_tokens, 0) + COALESCE(cached_input_tokens, 0)
                      + COALESCE(cache_write_tokens, 0) + COALESCE(output_tokens, 0) = 0
                     THEN 'nothing'
                   WHEN estimated_usd IS NOT NULL THEN 'list_price'
                   ELSE 'tokens' END AS kind,
              model,
              cached_input_tokens IS NOT NULL AND cache_write_tokens IS NOT NULL AS split,
              COUNT(*) AS runs,
              COALESCE(SUM(COALESCE(cost_usd, estimated_usd)), 0) AS usd,
              COALESCE(SUM(input_tokens), 0) AS input,
              COALESCE(SUM(cached_input_tokens), 0) AS cachedInput,
              COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite,
              COALESCE(SUM(output_tokens), 0) AS output
         FROM model_spend_turns
        WHERE project_id = ? AND recorded_at >= ?${to ? ' AND recorded_at < ?' : ''}
        GROUP BY groupKey, kind, model, split`,
    )
    .all(projectId, from, ...(to ? [to] : [])) as Array<{
    groupKey: string | null;
    kind: 'reported' | 'list_price' | 'nothing' | 'tokens';
    model: string | null;
    split: 0 | 1;
    runs: number;
    usd: number;
    input: number;
    cachedInput: number;
    cacheWrite: number;
    output: number;
  }>;
  const groups = new Map<string | null, CountedSpend>();
  for (const row of rows) {
    const sum = groups.get(row.groupKey) ?? { usd: 0, estimatedUsd: 0, estimatedRuns: 0 };
    groups.set(row.groupKey, sum);
    const usd =
      row.kind === 'nothing'
        ? row.runs * UNREPORTED_RUN_USD
        : row.kind === 'tokens'
          ? ceilingCostUsd(row.model, { ...row, split: row.split === 1 })
          : row.usd;
    sum.usd += usd;
    if (row.kind === 'reported') continue;
    sum.estimatedUsd += usd;
    sum.estimatedRuns += row.runs;
  }
  return groups;
}

/** Everything the project's runs count for since `from` and before `to`, SQLite UTC times. */
export function countedModelSpend(
  db: Db,
  projectId: string,
  from: string,
  to?: string,
): CountedSpend {
  return (
    countedModelSpendBy(db, projectId, 'none', from, to).get(null) ?? {
      usd: 0,
      estimatedUsd: 0,
      estimatedRuns: 0,
    }
  );
}

export function nextReset(window: 'day' | 'month', now: Date): Date {
  const [year, month, day] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  return new Date(window === 'day' ? Date.UTC(year, month, day + 1) : Date.UTC(year, month + 1, 1));
}

/** Sums of cents in floating point can end a hair under the cap they add up to. */
const ROUNDING_USD = 1e-6;

export const capReached = (spentUsd: number, capUsd: number | null): boolean =>
  capUsd !== null && spentUsd >= capUsd - ROUNDING_USD;

function modelSpendStatus(
  project: Project,
  window: 'day' | 'month',
  capUsd: number | null,
  now: Date,
  to?: string,
): ProjectLimitStatus {
  const from = currentSpendWindow(window === 'day' ? 'today' : 'month', now).from!;
  const spent = countedModelSpend(getDb(), project.id, from, to);
  return {
    limit: 'model_spend',
    window,
    capUsd,
    spentUsd: spent.usd,
    estimatedUsd: spent.estimatedUsd,
    estimatedRuns: spent.estimatedRuns,
    reached: capReached(spent.usd, capUsd),
    windowStart: `${from.replace(' ', 'T')}.000Z`,
    resetsAt: nextReset(window, now).toISOString(),
  };
}

/** Both windows, also one without a cap, for a project created with the option. */
export function modelSpendLimits(project: Project, now = new Date()): ProjectLimitStatus[] {
  const caps = project.autonomy?.modelSpend;
  return [
    modelSpendStatus(project, 'day', caps?.dailyUsd ?? null, now),
    modelSpendStatus(project, 'month', caps?.monthlyUsd ?? null, now),
  ];
}

/** The window before `current`, over its whole length, against the cap it had. */
export function endedModelSpendLimit(
  project: Project,
  current: ProjectLimitStatus,
  capUsd: number,
): ProjectLimitStatus {
  const end = current.windowStart;
  const lastMoment = new Date(Date.parse(end) - 1);
  const to = end.slice(0, 19).replace('T', ' ');
  return modelSpendStatus(project, current.window, capUsd, lastMoment, to);
}

/** A kind of cap the owner is told about (`spend-limit-notices.ts`). */
export interface ProjectLimitSource {
  /** Every window, also one without a cap. */
  current: (project: Project, now: Date) => ProjectLimitStatus[];
  /** The window before `current`, over its whole length, against the cap it had. */
  ended: (project: Project, current: ProjectLimitStatus, capUsd: number) => ProjectLimitStatus;
  /**
   * Whether a stop in this window ended because the cost turned out lower, also when
   * the cap was reached again since. Absent: it cannot.
   */
  cleared?: (project: Project, current: ProjectLimitStatus) => boolean;
}

const limitSources = new Map<string, ProjectLimitSource>();

/** `limit` is the one its statuses name. The same name replaces. */
export function registerProjectLimit(limit: string, source: ProjectLimitSource): void {
  limitSources.set(limit, source);
}

export function projectLimits(project: Project, now = new Date()): ProjectLimitStatus[] {
  return [...limitSources.values()].flatMap((source) => source.current(project, now));
}

export function endedProjectLimit(
  project: Project,
  current: ProjectLimitStatus,
  capUsd: number,
): ProjectLimitStatus | null {
  return limitSources.get(current.limit)?.ended(project, current, capUsd) ?? null;
}

/** A stop in this window ended without a person. `current.reached` tells whether another one holds. */
export function projectLimitCleared(project: Project, current: ProjectLimitStatus): boolean {
  if (current.capUsd === null) return false;
  return limitSources.get(current.limit)?.cleared?.(project, current) ?? false;
}

registerProjectLimit('model_spend', { current: modelSpendLimits, ended: endedModelSpendLimit });

/** The reached cap that holds the project longest, or null. Reads only windows that have a cap. */
export function reachedModelSpendLimit(
  project: Project,
  now = new Date(),
): ProjectLimitStatus | null {
  const caps = project.autonomy?.modelSpend;
  for (const [window, cap] of [
    ['month', caps?.monthlyUsd],
    ['day', caps?.dailyUsd],
  ] as const) {
    if (cap == null) continue;
    const status = modelSpendStatus(project, window, cap, now);
    if (status.reached) return status;
  }
  return null;
}

const utcTime = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

export const limitWindowName = (status: ProjectLimitStatus) =>
  status.window === 'day' ? 'daily' : 'monthly';

/** "$5.10 of $5.00 is used", and how much of it nobody measured. */
export function describeLimitUse(status: ProjectLimitStatus, verb: 'is' | 'was' = 'is'): string {
  const used = `${formatUsd(status.spentUsd)} of ${formatUsd(status.capUsd ?? 0)} ${verb} used`;
  const estimatedFor = estimateSubject(status);
  const earlier = reachedEarlierText(status);
  if (!estimatedFor) return `${used}.${earlier}`;
  return `${used}, of which ${formatUsd(status.estimatedUsd)} ${verb} an estimate for ${estimatedFor}.${earlier}`;
}

export function describeLimitStop(status: ProjectLimitStatus): string {
  const [orBill, live] =
    status.limit === 'total_spend'
      ? [' or the final AWS bill turns out lower than estimated', ' The live app keeps running.']
      : ['', ''];
  return `Running turns finish. No automatic work starts before ${utcTime(status.resetsAt)} unless a person raises the cap${orBill}.${live}`;
}

registerAutomaticWorkCheck(
  MODEL_SPEND_CAP,
  (project) => (reachedModelSpendLimit(project) ? MODEL_SPEND_CAP : null),
  (project, reason) => {
    const status = reason === MODEL_SPEND_CAP ? reachedModelSpendLimit(project) : null;
    return (
      status &&
      `The project reached its ${limitWindowName(status)} model spend cap: ${describeLimitUse(status)} ${describeLimitStop(status)}`
    );
  },
);
