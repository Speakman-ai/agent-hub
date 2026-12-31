/**
 * Whether a project's monthly total cap was reached, and whether that still holds.
 *
 * The figure it goes by can fall for two reasons. A larger app that joins the
 * machine takes over part of the day's cost: that must not start automatic work
 * again, or a project could run past its cap in steps. And AWS can bill less than
 * was estimated, down to a credit: then the cap was never really reached, and the
 * stop ends by itself.
 *
 * The two directions carry different risks. Stopping protects the owner's money, so
 * it goes by any figure: the hourly rate, and what AWS still calls estimated. Ending
 * a stop spends the owner's money, so it takes a settled bill (basis `aws_bill`).
 *
 * To tell them apart a stop keeps what the month counts for, and only a settled bill
 * from AWS lowers that ({@link hold}). Otherwise the stop ends with the month, or when a person sets a
 * cap above the one that was reached or removes it.
 */
import { getDb } from './db.js';
import { capReached } from './project-spend-limit.js';
import type { ProductionCostDay, ProductionPartCost } from './production-costs.js';

/** What {@link totalCapReached} needs of a `ProjectCostTotal`. */
export interface CappedTotal {
  modelUsd: number;
  totalUsd: number;
  productionDays: readonly ProductionCostDay[];
}

const PARTS = ['hosting', 'database'] as const;

/** One day of hosting or database, as a stop counts it. */
interface HeldPart {
  /** The largest share the app had, which is what a cost is counted with. */
  mostShare: number;
  /** The smallest one, which is what a credit is counted with. */
  leastShare: number;
  /** What the day cost all apps. */
  poolUsd: number;
}

interface HeldCosts {
  modelUsd: number;
  /** The part of the reached cap that nothing known now accounts for. */
  unexplainedUsd: number;
  /** By day and part, for those the app used. */
  parts: Record<string, HeldPart>;
}

const heldUsd = ({ modelUsd, unexplainedUsd, parts }: HeldCosts): number =>
  Object.values(parts).reduce(
    (sum, p) => sum + p.poolUsd * (p.poolUsd < 0 ? p.leastShare : p.mostShare),
    modelUsd + unexplainedUsd,
  );

/**
 * What the month counts for while the stop holds, and what the next check starts
 * from. Only a settled bill for a day lowers `poolUsd`, and nothing else here can
 * fall: of the splits between apps since the stop the dearest one counts. So without
 * a lower settled bill the sum never falls, whatever happens to shares, machine hours or rates.
 *
 * A day that is not over is held with the share of that moment for the whole day,
 * which can hold a stop longer than needed but never ends one too early.
 */
function hold(before: HeldCosts | null, total: CappedTotal): HeldCosts {
  const parts = { ...before?.parts };
  for (const day of total.productionDays) {
    for (const part of PARTS) {
      const { basis, share, poolUsd } = day[part];
      const key = `${day.day} ${part}`;
      const last = parts[key];
      if (basis === null && !last) continue;
      parts[key] = {
        mostShare: Math.max(last?.mostShare ?? 0, share),
        leastShare: Math.min(last?.leastShare ?? 1, share),
        poolUsd: basis === 'aws_bill' || !last ? poolUsd : Math.max(last.poolUsd, poolUsd),
      };
    }
  }
  return {
    modelUsd: Math.max(before?.modelUsd ?? 0, total.modelUsd),
    unexplainedUsd: before?.unexplainedUsd ?? 0,
    parts,
  };
}

/**
 * The start for a stop that was recorded without its costs. AWS figures of zero or
 * less, settled or not, were charged at the hourly rate then, so they are here too, and count as lower
 * bills from there. What is still missing to the reached cap went to other apps
 * since, and stays counted.
 */
function holdUnrecorded(total: CappedTotal, reachedCapUsd: number): HeldCosts {
  const atRate = (p: ProductionPartCost): ProductionPartCost =>
    (p.basis === 'aws_bill' || p.basis === 'aws_estimate') && p.poolUsd <= 0
      ? { ...p, poolUsd: p.rateUsd }
      : p;
  const costs = hold(null, {
    ...total,
    productionDays: total.productionDays.map((d) => ({
      ...{ day: d.day, hosting: atRate(d.hosting), database: atRate(d.database) },
    })),
  });
  return { ...costs, unexplainedUsd: Math.max(0, reachedCapUsd - heldUsd(costs)) };
}

interface StopRow {
  cap_usd: number;
  held_costs: string | null;
  holds: 0 | 1;
  cleared_at: number | null;
}

const readStop = (projectId: string, monthStart: string) =>
  getDb()
    .prepare(
      `SELECT cap_usd, held_costs, holds, cleared_at FROM total_cap_stops
        WHERE project_id = ? AND month_start = ?`,
    )
    .get(projectId, monthStart) as StopRow | undefined;

/** `monthStart` as an ISO time. Records the stop when the total reaches the cap, and its end. */
export function totalCapReached(
  projectId: string,
  monthStart: string,
  capUsd: number | null,
  total: CappedTotal,
): boolean {
  if (capUsd === null) return false;
  const stop = readStop(projectId, monthStart);
  if (stop?.holds) {
    const before = stop.held_costs
      ? (JSON.parse(stop.held_costs) as HeldCosts)
      : holdUnrecorded(total, stop.cap_usd);
    const held = hold(before, total);
    const capApplies = capUsd <= stop.cap_usd;
    const cleared = capApplies && !capReached(heldUsd(held), capUsd);
    // Kept after every correction, so the next one is judged from there.
    const costs = JSON.stringify(held);
    if (cleared || costs !== stop.held_costs) {
      getDb()
        .prepare(
          `UPDATE total_cap_stops SET held_costs = ?, holds = ?, cleared_at = COALESCE(cleared_at, ?)
            WHERE project_id = ? AND month_start = ?`,
        )
        .run(costs, cleared ? 0 : 1, cleared ? Date.now() : null, projectId, monthStart);
    }
    if (capApplies) return !cleared;
  }
  if (!capReached(total.totalUsd, capUsd)) return false;
  // `cleared_at` stays: the owner may not have been told yet.
  getDb()
    .prepare(
      `INSERT INTO total_cap_stops (project_id, month_start, cap_usd, held_costs)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, month_start) DO UPDATE SET
         cap_usd = excluded.cap_usd, held_costs = excluded.held_costs, holds = 1`,
    )
    .run(projectId, monthStart, capUsd, JSON.stringify(hold(null, total)));
  return true;
}

/** Whether what AWS billed ended a stop in this month, also when the cap was reached again since. */
export function totalCapCleared(projectId: string, monthStart: string): boolean {
  return readStop(projectId, monthStart)?.cleared_at != null;
}

export function deleteTotalCapStops(projectId: string): void {
  getDb().prepare('DELETE FROM total_cap_stops WHERE project_id = ?').run(projectId);
}
