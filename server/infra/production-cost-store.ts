/**
 * What AWS billed per day for the machines and the database service that public
 * apps share. Written by the Cost Explorer sync from the `AgentHubCost` tag, read
 * without any call to AWS.
 *
 * For a day and part there is, whatever the amount:
 *   - no figure: no row, because AWS named no amount for the tag. That is not a
 *     zero: the tag may not be active, or not be on the hosts yet;
 *   - a figure that is still growing: fetched within {@link SETTLED_AFTER_MS} of the
 *     day's end. Not given to anyone;
 *   - a provisional figure: older than that, but AWS calls it estimated, or did not say;
 *   - a settled figure: older than that, and AWS says that it is not estimated.
 * Zero and less are figures like any other: credits can cover a day, and refunds are
 * negative.
 *
 * Provisional figures are good enough to show and to stop automatic work. Only a
 * settled one may start it again (`total-cap-stop.ts`), since that spends the owner's
 * money. AWS does not document when `Estimated` turns false, nor that a figure is
 * complete then, so both its word and the age are needed.
 */
import { getInfraDb, isInfraDbInitialized } from './infra-db.js';

/** The cost allocation tag Terraform puts on both (`ops/terraform/production-*.tf`). */
export const PRODUCTION_COST_TAG = 'AgentHubCost';
/** Its values. */
export const PRODUCTION_COST_PARTS = {
  hosting: 'production-pool',
  database: 'production-database',
} as const;

export type ProductionCostPart = keyof typeof PRODUCTION_COST_PARTS;

/** What AWS said of a figure. `unknown`: nothing, or it was stored before the Hub kept this. */
export type AwsCostStatus = 'final' | 'estimated' | 'unknown';

export interface ProductionCostRow {
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  part: ProductionCostPart;
  amountUsd: number;
  awsStatus: AwsCostStatus;
}

export interface ProductionCostFigure {
  day: string;
  part: ProductionCostPart;
  amountUsd: number;
  /** False: provisional. */
  settled: boolean;
}

/**
 * AWS adds to a day for about a day after it ended, sometimes longer. A figure
 * fetched earlier could be too low, and a cap would trust it.
 */
export const SETTLED_AFTER_MS = 48 * 3_600_000;

const isOldEnough = (day: string, fetchedAt: number): boolean =>
  fetchedAt >= Date.parse(day) + 86_400_000 + SETTLED_AFTER_MS;

const isSettled = (row: { day: string; awsStatus: AwsCostStatus }, fetchedAt: number): boolean =>
  row.awsStatus === 'final' && isOldEnough(row.day, fetchedAt);

const LEAST_CERTAIN: readonly AwsCostStatus[] = ['estimated', 'unknown', 'final'];

/** One row per day and part. A sum is as certain as its least certain amount. */
function summed(rows: readonly ProductionCostRow[]): ProductionCostRow[] {
  const sums = new Map<string, ProductionCostRow>();
  for (const row of rows) {
    const key = `${row.day} ${row.part}`;
    const sum = sums.get(key);
    sums.set(key, {
      ...row,
      amountUsd: (sum?.amountUsd ?? 0) + row.amountUsd,
      awsStatus: LEAST_CERTAIN.find((s) => s === row.awsStatus || s === sum?.awsStatus)!,
    });
  }
  return [...sums.values()];
}

/**
 * Replaces [startDay, endDay) with what AWS answered `sourceProjectId`'s sync, which can
 * be nothing. A figure of that project that has settled is replaced only by another
 * settled one, higher or lower: an answer that is estimated again, or names no amount,
 * says less than what is stored.
 */
export function replaceProductionCosts(
  sourceProjectId: string,
  window: { startDay: string; endDay: string },
  rows: readonly ProductionCostRow[],
  fetchedAt: number,
): void {
  const db = getInfraDb();
  const insert = db.prepare(
    `INSERT INTO production_cost_daily
       (day, part, amount_usd, fetched_at, source_project_id, aws_status)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const remove = db.prepare('DELETE FROM production_cost_daily WHERE day = ? AND part = ?');
  const inWindow = summed(rows.filter((r) => r.day >= window.startDay && r.day < window.endDay));
  const answered = new Map(inWindow.map((r) => [`${r.day} ${r.part}`, r]));
  db.transaction(() => {
    const stored = db
      .prepare(
        `SELECT day, part, amount_usd AS amountUsd, fetched_at AS fetchedAt,
                source_project_id AS source, aws_status AS awsStatus
           FROM production_cost_daily WHERE day >= ? AND day < ?`,
      )
      .all(window.startDay, window.endDay) as Array<
      ProductionCostRow & { fetchedAt: number; source: string }
    >;
    for (const row of stored) {
      const key = `${row.day} ${row.part}`;
      const answer = answered.get(key);
      const keep =
        row.source === sourceProjectId &&
        isSettled(row, row.fetchedAt) &&
        !(answer && isSettled(answer, fetchedAt));
      if (keep) answered.delete(key);
      else remove.run(row.day, row.part);
    }
    for (const { day, part, amountUsd, awsStatus } of answered.values()) {
      insert.run(day, part, amountUsd, fetchedAt, sourceProjectId, awsStatus);
    }
  })();
}

/**
 * The figures of days in [startDay, endDay) that are no longer growing, zero and negative
 * ones too, read by the project set as the source now (`productionCostProjectId`). None
 * without one.
 */
export function productionCostFigures(
  sourceProjectId: string | null,
  startDay: string,
  endDay: string,
): ProductionCostFigure[] {
  if (!sourceProjectId || !isInfraDbInitialized()) return [];
  const rows = getInfraDb()
    .prepare(
      `SELECT day, part, amount_usd AS amountUsd, fetched_at AS fetchedAt, aws_status AS awsStatus
         FROM production_cost_daily WHERE source_project_id = ? AND day >= ? AND day < ? ORDER BY day`,
    )
    .all(sourceProjectId, startDay, endDay) as Array<ProductionCostRow & { fetchedAt: number }>;
  return rows
    .filter((r) => isOldEnough(r.day, r.fetchedAt))
    .map((r) => ({
      ...{ day: r.day, part: r.part, amountUsd: r.amountUsd },
      settled: isSettled(r, r.fetchedAt),
    }));
}
