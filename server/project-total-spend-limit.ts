/**
 * Stops automatic work on a self-running project once its model runs, hosting and
 * database cost as much as `autonomy.totalSpend` allows for the UTC month.
 *
 * Beside the model spend cap (`project-spend-limit.ts`) and like it: only new
 * automatic work is refused. The production app is not touched, since what keeps it
 * running never asks the gate. AWS reports a day late or more, so days it has not
 * settled count at an hourly rate and a late report cannot let a project run on.
 * Once reached, the stop stays for the month although the estimate falls, unless
 * it falls because AWS billed less (`total-cap-stop.ts`).
 *
 * Imported at boot. A project without this cap is never held by it.
 */
import { registerAutomaticWorkCheck } from './project-autonomy.js';
import { monthStart, projectCostTotal } from './project-costs.js';
import {
  describeLimitStop,
  describeLimitUse,
  nextReset,
  registerProjectLimit,
  type ProjectLimitStatus,
} from './project-spend-limit.js';
import { totalCapCleared, totalCapReached } from './total-cap-stop.js';
import { TOTAL_SPEND_CAP } from '../shared/utils/projectAutonomy.js';
import type { Project } from './types.js';

function monthStatus(
  project: Project,
  inMonth: Date,
  capUsd: number | null,
  now: Date,
): ProjectLimitStatus {
  const from = monthStart(inMonth);
  const end = nextReset('month', inMonth);
  const windowStart = new Date(from).toISOString();
  const total = projectCostTotal(project.id, from, end.getTime(), now.getTime());
  return {
    limit: 'total_spend',
    window: 'month',
    capUsd,
    spentUsd: total.totalUsd,
    estimatedUsd: total.estimatedUsd,
    estimatedRuns: total.estimatedRuns,
    reached: totalCapReached(project.id, windowStart, capUsd, total),
    windowStart,
    resetsAt: end.toISOString(),
  };
}

export function totalSpendLimit(project: Project, now = new Date()): ProjectLimitStatus {
  return monthStatus(project, now, project.autonomy?.totalSpend?.monthlyUsd ?? null, now);
}

/** The status when the cap is set and reached. Reads no costs without a cap. */
function reachedTotalSpendLimit(project: Project): ProjectLimitStatus | null {
  if (project.autonomy?.totalSpend?.monthlyUsd == null) return null;
  const status = totalSpendLimit(project);
  return status.reached ? status : null;
}

registerProjectLimit('total_spend', {
  current: (project, now) => [totalSpendLimit(project, now)],
  ended: (project, current, capUsd) =>
    monthStatus(project, new Date(Date.parse(current.windowStart) - 1), capUsd, new Date()),
  cleared: (project, current) => totalCapCleared(project.id, current.windowStart),
});

registerAutomaticWorkCheck(
  TOTAL_SPEND_CAP,
  (project) => (reachedTotalSpendLimit(project) ? TOTAL_SPEND_CAP : null),
  (project, reason) => {
    const status = reason === TOTAL_SPEND_CAP ? reachedTotalSpendLimit(project) : null;
    return (
      status &&
      `The project reached its monthly total spend cap: ${describeLimitUse(status)} ${describeLimitStop(status)}`
    );
  },
);
