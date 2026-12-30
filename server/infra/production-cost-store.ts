/**
 * What AWS billed per day for the machines and the database service that public
 * apps share. Written by the Cost Explorer sync from the `AgentHubCost` tag, read
 * without any call to AWS.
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

export interface ProductionCostRow {
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  part: ProductionCostPart;
  amountUsd: number;
}

/**
 * AWS adds to a day for about a day after it ended, sometimes longer. A figure
 * fetched earlier could be too low, and a cap would trust it.
 */
export const SETTLED_AFTER_MS = 48 * 3_600_000;

/** Replaces [startDay, endDay) with what AWS answered `sourceProjectId`'s sync, which can be nothing. */
export function replaceProductionCosts(
  sourceProjectId: string,
  window: { startDay: string; endDay: string },
  rows: readonly ProductionCostRow[],
  fetchedAt: number,
): void {
  const db = getInfraDb();
  const insert = db.prepare(
    `INSERT INTO production_cost_daily (day, part, amount_usd, fetched_at, source_project_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (day, part) DO UPDATE SET
       amount_usd = amount_usd + excluded.amount_usd, fetched_at = excluded.fetched_at`,
  );
  db.transaction(() => {
    db.prepare('DELETE FROM production_cost_daily WHERE day >= ? AND day < ?').run(
      window.startDay,
      window.endDay,
    );
    for (const row of rows) {
      if (row.day < window.startDay || row.day >= window.endDay) continue;
      insert.run(row.day, row.part, row.amountUsd, fetchedAt, sourceProjectId);
    }
  })();
}

/**
 * The figures of days in [startDay, endDay) that no longer change much, read by the
 * project set as the source now (`productionCostProjectId`). None without one.
 */
export function settledProductionCosts(
  sourceProjectId: string | null,
  startDay: string,
  endDay: string,
): ProductionCostRow[] {
  if (!sourceProjectId || !isInfraDbInitialized()) return [];
  const rows = getInfraDb()
    .prepare(
      `SELECT day, part, amount_usd AS amountUsd, fetched_at AS fetchedAt
         FROM production_cost_daily WHERE source_project_id = ? AND day >= ? AND day < ? AND amount_usd > 0 ORDER BY day`,
    )
    .all(sourceProjectId, startDay, endDay) as Array<ProductionCostRow & { fetchedAt: number }>;
  return rows
    .filter((r) => r.fetchedAt >= Date.parse(r.day) + 86_400_000 + SETTLED_AFTER_MS)
    .map(({ day, part, amountUsd }) => ({ day, part, amountUsd }));
}
