/**
 * The single definition of which Finalize run statuses are terminal.
 *
 * Kept dependency-free so `db.ts` can interpolate the SQL fragments into its
 * prepared statements. Every hand-copied list drifts eventually: push-CI's
 * `succeeded` was missing from the boot sweep, so each Hub restart rewrote
 * every green default-branch run to `infra_error` ("interrupted").
 */
import type { FinalizeRunStatus } from '../types.js';

/** Statuses after which a run never changes again. */
export const FINALIZE_TERMINAL_STATUSES: ReadonlyArray<FinalizeRunStatus> = [
  'pushed',
  'succeeded',
  'failed',
  'timed_out',
  'infra_error',
  'cancelled',
  'stalled_no_response',
  'disputed',
];

function sqlList(statuses: ReadonlyArray<string>): string {
  return `(${statuses.map((s) => `'${s}'`).join(', ')})`;
}

/** `NOT IN` operand matching only terminal runs (parked `ready_to_push` counts as open). */
export const FINALIZE_TERMINAL_STATUSES_SQL = sqlList(FINALIZE_TERMINAL_STATUSES);

/**
 * Terminal statuses plus the parked `ready_to_push`, for queries that want runs
 * with a live orchestrator (boot sweep, billing, branch-scoped active run).
 */
export const FINALIZE_SETTLED_STATUSES: ReadonlyArray<FinalizeRunStatus> = [
  ...FINALIZE_TERMINAL_STATUSES,
  'ready_to_push',
];

export const FINALIZE_SETTLED_STATUSES_SQL = sqlList(FINALIZE_SETTLED_STATUSES);

/**
 * `failure_reason` prefix the boot sweep and the stuck-run reaper stamp when
 * they end a run whose orchestrator died or hung. The boot-retrigger crash-loop
 * counter matches on it too.
 */
export const FINALIZE_INTERRUPTED_REASON_PREFIX = 'Finalize run interrupted';

/**
 * True for a row the reaper or boot sweep already ended. The reaped run's own
 * orchestrator can still be awaiting a step; whatever it writes after waking up
 * must leave this row alone, or a reaped run comes back (to `ready_to_push`, so
 * auto-push ships it) or loses the reason that bounds the re-trigger loop.
 */
export const FINALIZE_RUN_INTERRUPTED_SQL = `(status = 'infra_error' AND COALESCE(failure_reason, '') LIKE '${FINALIZE_INTERRUPTED_REASON_PREFIX}%')`;

export function isInterruptedFinalizeRun(
  row: { status?: string | null; failure_reason?: string | null } | null | undefined,
): boolean {
  return (
    row?.status === 'infra_error' &&
    typeof row.failure_reason === 'string' &&
    row.failure_reason.startsWith(FINALIZE_INTERRUPTED_REASON_PREFIX)
  );
}
