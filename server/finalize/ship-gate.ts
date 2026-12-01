/** Direct shipping by session agents is blocked; Finalize owns push and PR creation. */
import type { FinalizeRunRow, SessionRow, Stmts } from '../types.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import { computeIdempotencyKey, DEFAULT_CI_CONFIG_RELATIVE_PATH } from './finalize-keys.js';
import { worktreeHasFinalizeCi } from './worktree-has-ci.js';
import { FINALIZE_TERMINAL_STATUSES as TERMINAL_STATUS_LIST } from './terminal-statuses.js';

const TERMINAL_STATUSES: ReadonlySet<string> = new Set<string>(TERMINAL_STATUS_LIST);

/**
 * Defensive ceiling on the attempt walk that finds the newest full-mode run
 * for a head. Mirrors `MAX_FINALIZE_ATTEMPTS` in trigger-run.ts — attempts are
 * created contiguously so the walk normally stops at the first gap.
 */
const SHIP_GATE_MAX_ATTEMPTS = 200;

const IN_FLIGHT_STATUSES = new Set([
  'queued',
  'rebasing',
  'reviewing',
  'running',
  'dispatching',
  'pushing',
]);

export type FinalizeShipGateCode =
  | 'allowed'
  | 'existing_pr'
  | 'no_finalize_config'
  | 'no_card'
  | 'no_worktree'
  | 'in_flight'
  | 'failed'
  | 'must_use_finalize';

export interface FinalizeShipGateResult {
  allowed: boolean;
  code: FinalizeShipGateCode;
  message: string;
  run_id?: string | null;
  failure_reason?: string | null;
}

/** The spawn-guarded command requesting a shipping decision. */
export type FinalizeShipGateAction = 'git_push' | 'gh_pr_create';

export interface EvaluateFinalizeShipGateArgs {
  session: SessionRow;
  projectId: string;
  headSha: string | null;
  /** What the caller wants to do; both actions are blocked. */
  action?: FinalizeShipGateAction;
  /** Resolved PR URL for this session's branch, if one is already open. */
  existingPrUrl?: string | null;
}

export interface EvaluateFinalizeShipGateDeps {
  stmts: Pick<Stmts, 'getActiveFinalizeRunForSession' | 'getFinalizeRunByIdempotencyKey'>;
  ciConfigExists?: (session: SessionRow) => Promise<boolean>;
}

/**
 * Check both the recorded worktree path and the session's worktree io for CI
 * configuration so the denial can point the operator at setup when needed. An
 * unreachable env is treated as configured; neither outcome permits direct
 * shipping.
 */
async function defaultCiConfigExists(session: SessionRow): Promise<boolean> {
  const hostPath = session.worktree_path;
  if (!hostPath) return false;
  if (worktreeHasFinalizeCi(hostPath)) return true;

  try {
    const io = await sessionWorktreeIoFor(session.id, hostPath);
    return await io.exists(DEFAULT_CI_CONFIG_RELATIVE_PATH);
  } catch (err) {
    console.warn(
      `[ship-gate] session ${session.id}: could not read ${DEFAULT_CI_CONFIG_RELATIVE_PATH} ` +
        `from the session worktree, assuming Finalize is configured: ${String(err)}`,
    );
    return true;
  }
}

/**
 * Find the newest full-mode Finalize run for a head SHA across manual re-run
 * attempts.
 *
 * Each explicit user re-run bumps the kickoff `attempt`, opening its own
 * idempotency-keyed row so the Finalize timeline stays append-only. Attempts
 * are created contiguously from 1, so we walk attempt keys and return the
 * HIGHEST attempt that has a row. The newest attempt is authoritative: an
 * earlier attempt that reached `ready_to_push` does NOT win when a later
 * attempt superseded it (a re-run that failed or is still in flight). The
 * caller evaluates status only after this selection.
 *
 * Stops at the first attempt with no row. The cap and the same-row guard are
 * defensive backstops (the latter against a lookup that ignores the attempt
 * segment and returns the same row for every key).
 */
export function findLatestFinalizeRunForHead(
  lookup: (idempotencyKey: string) => FinalizeRunRow | undefined,
  args: { projectId: string; branch: string; headSha: string },
): FinalizeRunRow | undefined {
  let latest: FinalizeRunRow | undefined;
  for (let attempt = 1; attempt <= SHIP_GATE_MAX_ATTEMPTS; attempt++) {
    const idempotencyKey = computeIdempotencyKey({
      projectId: args.projectId,
      branch: args.branch,
      headSha: args.headSha,
      attempt,
    });
    const row = lookup(idempotencyKey);
    if (!row) break;
    if (latest && row.id === latest.id) break;
    latest = row;
  }
  return latest;
}

/**
 * Decide whether a session may open a PR via `gh pr create` directly.
 */
export async function evaluateFinalizeShipGate(
  deps: EvaluateFinalizeShipGateDeps,
  args: EvaluateFinalizeShipGateArgs,
): Promise<FinalizeShipGateResult> {
  const { session, projectId, headSha } = args;
  const existingPrUrl =
    typeof args.existingPrUrl === 'string' && args.existingPrUrl.trim()
      ? args.existingPrUrl.trim()
      : null;
  const ciExists = deps.ciConfigExists ?? defaultCiConfigExists;

  if (!session.worktree_path || !session.worktree_branch) {
    return {
      allowed: false,
      code: 'no_worktree',
      message:
        'Direct shipping is disabled. Open a worktree-backed session and use Finalize Code Changes to ship.',
    };
  }

  const hasCi = await ciExists(session);
  if (!hasCi) {
    return {
      allowed: false,
      code: 'no_finalize_config',
      message:
        'Commit locally and use Finalize Code Changes to ship. No .agent-hub/ci.yaml was found; configure checks in Finalize settings or commit a CI config.',
    };
  }

  if (existingPrUrl) {
    return {
      allowed: false,
      code: 'existing_pr',
      message: `A pull request is already open for this branch (${existingPrUrl}). Commit locally and use Finalize Code Changes to update it. Do not push directly or create a duplicate PR.`,
    };
  }

  if (!headSha) {
    return {
      allowed: false,
      code: 'must_use_finalize',
      message:
        'This project uses Finalize Code Changes. Click **Finalize Code Changes** on the session (do not run `gh pr create` directly).',
    };
  }

  const active = deps.stmts.getActiveFinalizeRunForSession.get(session.id) as
    | FinalizeRunRow
    | undefined;
  if (active && IN_FLIGHT_STATUSES.has(active.status)) {
    return {
      allowed: false,
      code: 'in_flight',
      message: `A Finalize run is in flight (${active.status}, phase ${active.phase ?? 'n/a'}). Commit locally and let Finalize finish shipping.`,
      run_id: active.id,
      failure_reason: active.failure_reason,
    };
  }

  // Select the NEWEST full-mode run for this head, then evaluate its status.
  // A head can carry multiple runs once a user re-runs Finalize (each kickoff
  // `attempt` bump opens its own idempotency-keyed row). The newest attempt is
  // authoritative — gating on an earlier attempt would misreport the re-run's
  // state, including the case the gate must never get wrong: attempt 1 reached
  // `ready_to_push`, then a re-run (attempt 2) failed or is still in flight, so
  // shipping must be gated on attempt 2, not the stale success.
  const existing = findLatestFinalizeRunForHead(
    (key) => deps.stmts.getFinalizeRunByIdempotencyKey.get(key) as FinalizeRunRow | undefined,
    { projectId, branch: session.worktree_branch, headSha },
  );

  if (!existing) {
    return {
      allowed: false,
      code: 'must_use_finalize',
      message:
        'This project uses Finalize Code Changes. Click **Finalize Code Changes** on the session to rebase, review, run tests, and open the PR.',
    };
  }

  if (existing.status === 'ready_to_push') {
    return {
      allowed: false,
      code: 'must_use_finalize',
      message:
        'Checks passed — click **Push** on the session to open the PR (do not run `gh pr create` directly).',
      run_id: existing.id,
    };
  }

  if (existing.status === 'pushed') {
    return {
      allowed: false,
      code: 'must_use_finalize',
      message:
        'Finalize already shipped this commit. Commit further changes locally and use Finalize Code Changes to update the PR.',
      run_id: existing.id,
    };
  }

  if (!TERMINAL_STATUSES.has(existing.status)) {
    return {
      allowed: false,
      code: 'in_flight',
      message: `Finalize run ${existing.id} is still active (${existing.status}). Wait for it to finish.`,
      run_id: existing.id,
    };
  }

  const reason = existing.failure_reason ?? existing.status;
  return {
    allowed: false,
    code: 'failed',
    message: `Finalize failed (${reason}). Fix the issues, commit if needed, and click **Finalize Code Changes** again — do not run \`gh pr create\` directly.`,
    run_id: existing.id,
    failure_reason: existing.failure_reason,
  };
}
