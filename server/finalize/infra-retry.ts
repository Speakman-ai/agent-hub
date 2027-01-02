/**
 * Finalize Code Changes, §10 failure classifier + one
 * auto-retry orchestration.
 *
 * Single source of truth for the §10 distinction between **CI-class** and
 * **infra-class** failures. The orchestrator drives every infra-class
 * terminal through this module so the retry policy lives in exactly one
 * place: infra-class failures get **one** automatic retry; CI-class
 * failures never auto-retry (the fix-dispatch loop handles them).
 *
 * Whitelists are EXPLICIT — an unknown `failure_reason` is never treated
 * as infra. If a new infra-class code lands, add it to
 * {@link INFRA_FAILURE_REASONS}; otherwise auto-retry will silently miss
 * it. The classifier deliberately does not fall back to "assume infra"
 * because that would hide novel CI failures behind a spurious retry.
 *
 * Retry semantics (§10 + §13):
 *
 *   - First infra failure: a new `finalize_runs` row is opened with
 *     `retry_of_run_id` set to the original. The retry inherits the
 *     family budget via {@link getRunFamilyActiveSeconds} from
 *     `./budget.ts` — it does NOT get a fresh 60-minute window.
 *   - Second infra failure: the retry row is terminal `infra_error`, and
 *     {@link postInfraTerminalMessage} drops a system message into the
 *     originating session with the machine code, the error string, and
 *     an escalation hint. No GitHub check-run, no PR comment — this is a
 *     pre-PR pipeline.
 *
 * The retry row uses a distinct {@link computeRetryIdempotencyKey} so the
 * original's `idempotency_key` UNIQUE constraint is preserved. A
 * re-trigger of Finalize against the same (project, branch, head_sha)
 * while either row is in-flight still de-duplicates via the orchestrator's
 * `getFinalizeRunByIdempotencyKey` short-circuit on the original row.
 */
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import type { BroadcastFn, FinalizeRunRow, Stmts } from '../types.js';

// Classifier

/**
 * Failure-reason codes that classify as **CI**. These are the codes
 * the orchestrator and phase modules emit for outcomes that reflect the
 * change set itself (a step failed, the reviewer asked for changes, the
 * config was invalid, the budget tripped). The fix-dispatch loop handles
 * the first two; the rest are terminal-class on their own and never
 * auto-retry.
 *
 * The list is the union of every code currently produced by phase
 * modules + the orchestrator's own terminal codes. If a new code lands
 * that is NOT infra, add it here so {@link classifyFailureReason}
 * recognises it explicitly rather than returning `'unknown'`.
 */
export const CI_FAILURE_REASONS = [
  // §10 canonical CI-class codes
  'step_failed',
  'reviewer_changes_requested',
  'rebase_aborted',
  'ci_config_invalid',
  // No CI config resolved from any source (no committed `.agent-hub/ci.yaml` and
  // no server-stored config). Deterministic — auto-retry would fail identically —
  // so it is CI-class, never infra-retried. Distinct from `ci_config_invalid`
  // (a config WAS found but failed to parse) so the UI can show "set up Finalize"
  // rather than "your config is broken".
  'ci_config_missing',
  'timeout',
  'stalled_no_response',
  // Phase-module CI-class codes
  'review_failed',
  // The reviewer turn could not complete for an INFRA reason (per-turn
  // timeout, engine API error, provider quota/auth exhaustion) with no
  // failover engine left. Classified CI-class (NOT infra-auto-retried) for the
  // same reason as `budget_exhausted`: an immediate run-level retry would
  // re-hit the same exhausted/timed-out engines and fail identically, so it is
  // PARKED with a user notice for the human to resume once an engine recovers,
  // rather than livelocked. It is surfaced with status `infra_error` (not
  // `failed`) so the human reads it as "not your change", distinct from a
  // genuine `review_failed`.
  'review_stalled',
  // The review loop was escalated to a human after N consecutive
  // `changes_requested` rounds (non-convergence) rather than grinding the
  // active-time budget. CI-class: deterministic on the current change set, so
  // never auto-retried — the human intervenes.
  'review_not_converging',
  // The reviewer upheld findings the session agent disputed. A human rules on
  // it; never auto-retried.
  'review_disputed',
  // QA upheld what the session agent disputed; a person decides.
  'qa_disputed',
  // Required QA still failed after its last fix round.
  'qa_failed',
  'unsafe_base_branch',
  'no_worktree',
  'no_diff_inputs',
  // Orchestrator-only terminal codes
  'max_fix_iterations',
  'fix_no_progress',
  // The fix turn ended in an engine error that no retry or other engine got
  // past. A retry would review and check the same commit and hit it again.
  'fix_engine_error',
  'combined_gate_invariant_violated',
  'cancelled',
  // A `git bundle` failure while shipping the worktree to a remote runner (e.g.
  // "Refusing to create empty bundle"). DETERMINISTIC — it recurs identically on
  // retry, so it is classified CI-class (non-retryable) rather than the
  // transient `container_unavailable`. Auto-retrying it would livelock the
  // remote fleet, re-running the same broken bundle forever.
  'worktree_bundle_failed',
  // The run consumed its entire CI time budget before a job could even acquire a
  // runner agent (earlier attempts burned the budget on Spot reclaims / lease-
  // loss retries). Like `timeout`, this is a time-class terminal: re-running the
  // job — or opening an infra auto-retry — would only exhaust the (shared family)
  // budget again and instantly fail the same way, so it is classified CI-class so
  // neither the per-instance infra retry nor the orchestrator's auto-retry
  // livelocks on a sub-second acquire window. See job-runner.ts
  // `MIN_ACQUIRE_TIMEOUT_MS`.
  'budget_exhausted',
  // The run already waited for space on the Hub's disk up to its limit
  // (disk-wait.ts). A retry would only wait as long again.
  'disk_full_timeout',
  // A `runs-on: macos-*` job was scheduled onto a non-macOS Finalize host.
  // DETERMINISTIC — the host OS does not change between attempts, so an infra
  // auto-retry would re-schedule onto the same wrong platform and fail
  // identically. Classified CI-class so the human fixes the runner topology
  // (point the job at a macOS-capable backend) rather than livelocking a retry
  // loop. See `macosRunnerMismatch` in runner-images.ts.
  'runner_platform_mismatch',
] as const;

/**
 * Failure-reason codes that classify as **infra**. These are the only
 * codes that trigger the one-auto-retry path. The list is intentionally
 * narrow:
 *
 *   - `worktree_create_failed` — the orchestrator could not spawn a
 *     session / could not stand up a worktree the run could push from.
 *   - `container_unavailable` — a sandbox / container / child-process
 *     environment that the orchestrator depends on was unreachable.
 *     Includes phase modules that threw (rebase, reviewer, step runner,
 *     fix-dispatch) when the throw was an infrastructural rather than a
 *     CI failure.
 *   - `github_push_5xx` — the final push step hit a transient GitHub
 *     5xx, an empty `pr_url`, or persisting the pr_url to the row
 *     failed.
 *
 * Do NOT broaden this list without updating §10 of the architecture
 * doc. Auto-retrying CI-class codes would hide real test failures
 * behind a duplicate run.
 *
 * **Dep idempotency contract.** The retry path inherits whatever the
 * parent attempt resolved (session_id + worktree_path are read from
 * the parent's row and passed to the retry's `driveAttempt`). The
 * orchestrator itself does NOT mutate session state between attempts.
 * This means the correctness of `worktree_create_failed` retry depends
 * on the injected `spawnSession` dep being idempotent across calls:
 *
 *   - If `spawnSession` is purely transient-failure (network blip,
 *     temp disk pressure), retry succeeds and the run continues.
 *   - If `spawnSession` is deterministic-failure (bad git config on
 *     the card), retry fails the same way → terminal infra_error +
 *     session message. No harm.
 *   - If `spawnSession`'s implementation has a side effect that makes
 *     a subsequent call fail differently (e.g. it disables a feature
 *     flag on first failure), THAT dep's wiring is wrong; the retry
 *     can no longer assume "second call sees the same world as
 *     first." Production callers wiring `spawnSession` MUST keep the
 *     dep idempotent or remove `worktree_create_failed` from this
 *     list. Prior art: webhook-worker's
 *     `handleWorktreeFailure` cleared `use_worktree=0` between
 *     attempts — exactly the side effect that would defeat a retry).
 */
export const INFRA_FAILURE_REASONS = [
  'worktree_create_failed',
  'container_unavailable',
  'github_push_5xx',
  // A CI step that was CANCELLED mid-run rather than genuinely failing: it
  // shelled out to a Go binary (docker / compose / buildx) that printed the
  // canonical `context canceled` error when the inner dockerd / runner went
  // away (recycle, Spot reclaim, sibling/run cancel) and exited non-zero. The
  // step-runner tags it here (see `step-cancellation.ts`) so the collateral is
  // re-run on a fresh runner instead of being chased by the fix loop as a real
  // test failure. Infra-class, conservative cap — if the cancellation keeps
  // recurring the run still terminates `infra_error` with a retrigger
  // affordance rather than livelocking.
  'runner_cancelled',
  // The CI workspace mount (`/github/workspace`) was not writable by the job
  // container's `runner` user, so the first `npm ci` / `pip install` / venv
  // create died at the INSTALL step with a permission-denied error rooted at
  // that path (EACCES `mkdir /github/workspace/node_modules`). The cause is a
  // uid mismatch between the agent that materialized the worktree and the job
  // image (`worktree-job-ownership.ts`), typically a rollout-window skew — NOT
  // the change set. The step-runner tags it here (see
  // `step-workspace-permission.ts`) so the §10 auto-retry re-runs on a fresh
  // runner (which clears the skew once the fleet pulls the uid-aligned image)
  // instead of the fix loop chasing an unfixable red into a misleading
  // `fix_no_progress`. Infra-class, conservative cap — a persistent host fault
  // still terminates `infra_error` with a retrigger affordance.
  'runner_workspace_unwritable',
  // A known-transient Spot reclaim: the runner instance was interrupted by
  // EC2 (2-minute notice → instance killed → lease expired → reaper marks
  // the job lost). Distinct from `container_unavailable` (which may be a
  // deterministic environment failure) so reclaims can earn a more generous
  // retry-generation allowance — see {@link resolveRetryGenerationCap}.
  'spot_reclaimed',
  // A Hub-side blip: the Hub process restarted or was briefly unreachable, so
  // EVERY in-flight runner agent's heartbeat failed at once and a whole batch of
  // leases was reaped in one tick (see `runner-fleet-scaler.ts` → the
  // `hub_unavailable` detail marker). Like a Spot reclaim it is a known-transient
  // EXTERNAL event that recovers on its own and has nothing to do with the change
  // set, so it earns the generous retry-generation cap (see
  // {@link GENEROUS_RETRY_FAILURE_REASONS}) rather than the conservative
  // `container_unavailable` cap that would park a run caught by back-to-back
  // restart windows before the Hub stabilises.
  'hub_unavailable',
  // A single runner vanished (lease expired, no IMDS notice, not a mass reap).
  // Crash / OOM / scale-in / Spot kill that missed the 2-minute notice — never
  // the change set. Generous cap so an IMDS-missed Spot storm does not park
  // after one conservative `container_unavailable` generation.
  'runner_lost',
  // Every reviewer attempt failed on a passing provider error (model at
  // capacity, overloaded, rate limited, 5xx) after the in-step backoff
  // retries. Not the change set; a later run usually finds the model back.
  // Conservative cap, so a long outage still parks with a notice.
  'reviewer_model_unavailable',
  // The reviewer could not read the worktree (its sandbox cannot run on the
  // host and Landlock cannot keep a fallback read-only, or the Hub itself cannot read it).
  // A host problem, never the change set. Conservative cap: a persistent
  // fault parks with the timeline message that says what failed.
  'reviewer_worktree_unreadable',
  // A write on the Hub failed because its disk was full. The retry waits for
  // space before it bundles again (disk-wait.ts).
  'disk_full',
  // The Hub refused the key it gave the reviewer, so the review did not start.
  'reviewer_hub_access',
] as const;

/**
 * The subset of infra-class reasons that are KNOWN-transient reclaims (EC2
 * Spot interruption). These are the safest to retry aggressively because the
 * cause is external capacity reclamation, not anything about the change set or
 * a deterministic environment fault. They get the higher generation cap.
 */
export const RECLAIM_FAILURE_REASONS = ['spot_reclaimed'] as const;

/**
 * Infra-class reasons that earn the GENEROUS retry-generation cap. These are the
 * known-transient EXTERNAL events — an EC2 Spot reclaim (`spot_reclaimed`), a
 * Hub restart / brief unreachability (`hub_unavailable`), or a single dead
 * runner whose lease expired (`runner_lost`, including Spot kills that missed
 * IMDS) — that recover on their own and are never about the change set, so a
 * run caught by back-to-back windows survives more generations before parking.
 * Every other infra reason (`container_unavailable`, `worktree_create_failed`,
 * …) keeps the conservative cap, since it may be a deterministic environment
 * fault that would only livelock.
 */
export const GENEROUS_RETRY_FAILURE_REASONS = [
  'spot_reclaimed',
  'hub_unavailable',
  'runner_lost',
] as const;

export type CiFailureReason = (typeof CI_FAILURE_REASONS)[number];
export type InfraFailureReason = (typeof INFRA_FAILURE_REASONS)[number];
export type ReclaimFailureReason = (typeof RECLAIM_FAILURE_REASONS)[number];

/**
 * Is this failure_reason a known-transient Spot reclaim? Used by budget.ts to
 * decide that a reclaim-aborted attempt's active time is non-billable. (Budget
 * forgiveness for other infra reasons is handled generically by
 * {@link classifyFailureReason}, so this predicate stays scoped to reclaims.)
 */
export function isReclaimFailureReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return (RECLAIM_FAILURE_REASONS as readonly string[]).includes(reason);
}

/**
 * Does this failure_reason earn the generous retry-generation cap? True for the
 * known-transient external events in {@link GENEROUS_RETRY_FAILURE_REASONS}.
 */
export function earnsGenerousRetryCap(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return (GENEROUS_RETRY_FAILURE_REASONS as readonly string[]).includes(reason);
}

/**
 * Max retry generations (chained infra retries) by failure class. A
 * "generation" is the depth of the `retry_of_run_id` chain: the original run
 * is generation 0, its first retry generation 1, and so on. The cap is the
 * highest generation we will OPEN.
 *
 *   - Generic infra-class (`container_unavailable`, `worktree_create_failed`,
 *     `github_push_5xx`) → {@link MAX_INFRA_RETRY_GENERATIONS}. Raised from the
 *     historical hard cap of 1 to **2** so a run that loses its driving agent
 *     to back-to-back Spot reclaims (each surfacing as `container_unavailable`)
 *     still recovers instead of terminating green-code as `infra_error`.
 *   - Generous-class (`spot_reclaimed`, `hub_unavailable`) →
 *     {@link MAX_RECLAIM_RETRY_GENERATIONS}. Known-transient external events (an
 *     EC2 Spot reclaim or a Hub restart / brief unreachability), so a more
 *     generous **3** — see {@link GENEROUS_RETRY_FAILURE_REASONS}.
 *
 * Both are env-overridable for ops tuning. The env is read at CALL time (not
 * module load) so a deploy — or a test — can tune the cap without re-importing.
 * Values below 1 are coerced to 1 (always allow at least the historical single
 * retry); a non-finite/empty env falls back to the default.
 */
export const DEFAULT_MAX_INFRA_RETRY_GENERATIONS = 2;
export const DEFAULT_MAX_RECLAIM_RETRY_GENERATIONS = 3;

/** Back-compat aliases for the default caps (dashboards / tests reference these). */
export const MAX_INFRA_RETRY_GENERATIONS = DEFAULT_MAX_INFRA_RETRY_GENERATIONS;
export const MAX_RECLAIM_RETRY_GENERATIONS = DEFAULT_MAX_RECLAIM_RETRY_GENERATIONS;

function readGenerationCap(envName: string, dflt: number): number {
  const raw = process.env[envName]?.trim();
  if (!raw) return dflt;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(1, n);
}

/**
 * The generation cap that applies to a given parent failure reason.
 * Generous-class reasons (Spot reclaim, Hub blip) get the generous cap; every
 * other infra-class reason gets the conservative one. (CI-class reasons never
 * reach this — the orchestrator only calls the retry path for infra-class
 * terminals.) Reads the env live so ops/tests can override without a re-import.
 */
export function resolveRetryGenerationCap(parentFailureReason: string | null | undefined): number {
  return earnsGenerousRetryCap(parentFailureReason)
    ? readGenerationCap(
        'FINALIZE_MAX_RECLAIM_RETRY_GENERATIONS',
        DEFAULT_MAX_RECLAIM_RETRY_GENERATIONS,
      )
    : readGenerationCap(
        'FINALIZE_MAX_INFRA_RETRY_GENERATIONS',
        DEFAULT_MAX_INFRA_RETRY_GENERATIONS,
      );
}

/**
 * Classification result. `'unknown'` is reserved for codes that escaped
 * both whitelists — the orchestrator treats `'unknown'` the same as
 * `'ci'` (no auto-retry), because a novel code is more likely a missed
 * CI failure than a missed infra one and silently retrying it could
 * hide a regression.
 */
export type FailureClass = 'ci' | 'infra' | 'unknown';

/**
 * Classify a `failure_reason` machine code against the explicit §10
 * whitelists.
 *
 * Returns:
 *   - `'infra'`  — code is in {@link INFRA_FAILURE_REASONS}.
 *   - `'ci'`     — code is in {@link CI_FAILURE_REASONS}.
 *   - `'unknown'` — code is in neither list. Callers MUST treat unknown
 *     as non-retryable.
 *
 * Synchronous / no I/O. Safe to call from any thread of the
 * orchestrator state machine.
 */
export function classifyFailureReason(reason: string | null | undefined): FailureClass {
  if (!reason) return 'unknown';
  if ((INFRA_FAILURE_REASONS as readonly string[]).includes(reason)) return 'infra';
  if ((CI_FAILURE_REASONS as readonly string[]).includes(reason)) return 'ci';
  return 'unknown';
}

/**
 * Convenience: should the orchestrator open an auto-retry row for this
 * failure_reason? Equivalent to `classifyFailureReason(reason) === 'infra'`.
 *
 * The retry decision is gated on the failure class alone — whether the
 * run has *already* been retried is checked by the orchestrator against
 * `opts.retryOfRunId` BEFORE calling this helper. See
 * {@link openInfraRetryRun} for the policy.
 */
export function isInfraFailureReason(reason: string | null | undefined): boolean {
  return classifyFailureReason(reason) === 'infra';
}

// Retry-row helpers

/**
 * Compute the idempotency key for an infra-retry row. Distinct from the
 * original run's key (which is `sha256(project|branch|head_sha)`) so the
 * UNIQUE constraint on `finalize_runs.idempotency_key` lets us keep
 * BOTH rows alive: the original (with its terminal `infra_error`) and
 * the retry (in-flight or terminal).
 *
 * The parent run id is included so:
 *   - Each retry of a distinct parent gets a distinct key.
 *   - A second retry of the same parent (forbidden at v0, but defended
 *     against here) would still collide on the same key — the
 *     orchestrator's `getFinalizeRunByIdempotencyKey` short-circuit
 *     would then surface as `'reused'` instead of opening a third row.
 */
export function computeRetryIdempotencyKey(args: {
  projectId: string;
  branch: string;
  headSha: string;
  parentRunId: string;
}): string {
  return createHash('sha256')
    .update(`${args.projectId}|${args.branch}|${args.headSha}|retry:${args.parentRunId}`)
    .digest('hex');
}

/**
 * Hard ceiling on the `retry_of_run_id` chain walk. The generation caps are
 * small (2–3) so a healthy chain is short; this only bounds the walk against a
 * cyclic / corrupt `retry_of_run_id` column so the lookup can never spin.
 */
const MAX_RETRY_CHAIN_WALK = 32;

/**
 * Depth of a run in its `retry_of_run_id` chain: the original run is generation
 * 0, its first retry 1, and so on. Walks parents until it reaches a run with no
 * `retry_of_run_id` (or the safety bound). Defensive against a missing row
 * (treats it as chain end) so a half-written retry row never throws here.
 */
export function getRetryGenerationDepth(
  stmts: Pick<InfraRetryStmts, 'getFinalizeRun'>,
  runId: string,
): number {
  let depth = 0;
  let cursor: string | null = runId;
  const seen = new Set<string>();
  for (let i = 0; i < MAX_RETRY_CHAIN_WALK && cursor; i++) {
    if (seen.has(cursor)) break; // cycle guard
    seen.add(cursor);
    const row = stmts.getFinalizeRun.get(cursor) as FinalizeRunRow | undefined;
    const parentId = row?.retry_of_run_id ?? null;
    if (!parentId) break;
    depth++;
    cursor = parentId;
  }
  return depth;
}

/**
 * Whether one more retry generation may open after `parentRunId` failed with
 * `parentFailureReason`. The single place the generation cap is compared, used
 * by {@link openInfraRetryRun} and {@link infraRetryDecision}.
 */
function retryGenerationAllowed(
  stmts: Pick<InfraRetryStmts, 'getFinalizeRun'>,
  parentRunId: string,
  parentFailureReason: string | null | undefined,
): { allowed: boolean; parentGeneration: number; cap: number } {
  const parentGeneration = getRetryGenerationDepth(stmts, parentRunId);
  const cap = resolveRetryGenerationCap(parentFailureReason);
  return { allowed: parentGeneration + 1 <= cap, parentGeneration, cap };
}

/**
 * Broadcast when an infra failure was eligible for an automatic retry but no
 * retry run opened (the insert failed, or the chain backstop stopped it).
 * Listeners that skipped the `finalize_run_completed` for that run because a
 * retry was expected treat this as the run family's final failure.
 */
export const FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT = 'finalize_infra_retry_not_opened';

export type InfraRetryDecision =
  /** Not an infra-class terminal; nothing retries it. */
  | { kind: 'not_infra' }
  /** The orchestrator opens (or has opened) a retry run for this failure. */
  | { kind: 'will_retry'; retriesUsed: number; cap: number }
  /** Infra-class, but the retry cap is reached: this failure is final. */
  | { kind: 'exhausted'; retriesUsed: number; cap: number };

/**
 * Decide, from a terminal run's status and failure reason, whether the
 * orchestrator's infra-retry loop will run another attempt. Mirrors the loop's
 * gate (status `infra_error`, infra-class reason, parent row present, under
 * the generation cap) so listeners of `finalize_run_completed` can tell a
 * failure that is about to be retried from one that is final.
 */
export function infraRetryDecision(
  stmts: Pick<InfraRetryStmts, 'getFinalizeRun'>,
  args: { runId: string; status: string; failureReason: string | null | undefined },
): InfraRetryDecision {
  if (args.status !== 'infra_error' || !isInfraFailureReason(args.failureReason)) {
    return { kind: 'not_infra' };
  }
  const row = stmts.getFinalizeRun.get(args.runId) as FinalizeRunRow | undefined;
  if (!row) return { kind: 'not_infra' };
  const gate = retryGenerationAllowed(stmts, args.runId, args.failureReason);
  return {
    kind: gate.allowed ? 'will_retry' : 'exhausted',
    retriesUsed: gate.parentGeneration,
    cap: gate.cap,
  };
}

/**
 * Statements the infra-retry module needs. A subset of {@link Stmts} so
 * callers can pass narrow dep bundles in tests.
 */
export type InfraRetryStmts = Pick<
  Stmts,
  | 'getFinalizeRun'
  | 'getFinalizeRunByIdempotencyKey'
  | 'insertFinalizeRun'
  | 'addMessage'
  | 'touchSession'
  | 'getMessageById'
>;

/**
 * Open the one infra-retry row for a failed parent run. Returns the new
 * runId on success, or `null` if the insert raced / collided / failed
 * (in which case the orchestrator surfaces the original failure as
 * terminal `infra_error` rather than crashing on the retry attempt).
 *
 * The retry row mirrors the parent's identifying tuple
 * `(card_id, project_id, branch, head_sha)` so subscribers can group it
 * with the parent in the UI. `session_id` and `worktree_path` are
 * copied from the parent — the session owns the worktree per §6, and
 * spawnSession does NOT re-fire on the retry (the session and worktree
 * already exist).
 *
 * Non-throwing: any DB or broadcast failure is logged via the optional
 * `log` sink and surfaced as `null`. The orchestrator's caller MUST
 * fall back to a terminal `infra_error` when this returns null.
 */
export function openInfraRetryRun(
  deps: {
    stmts: InfraRetryStmts;
    broadcast: BroadcastFn;
    newId?: () => string;
    now?: () => number;
    log?: (msg: string) => void;
  },
  args: {
    parentRunId: string;
    /**
     * Trigger source carried forward from the parent. Mirrored onto the
     * retry row so the UI keeps showing the original trigger surface
     * (ui_button vs agent_block) rather than inventing a synthetic
     * "retry" trigger.
     */
    triggerSource: 'ui_button' | 'agent_block';
    /**
     * The infra-class failure_reason of the parent attempt. Selects the
     * generation cap: reclaim-class (`spot_reclaimed`) earns the generous cap,
     * every other infra-class reason the conservative one. Optional for back-
     * compat; when omitted the conservative cap applies.
     */
    parentFailureReason?: string | null;
  },
): { runId: string } | null {
  const log = deps.log ?? ((m: string) => console.warn(m));
  const newId = deps.newId ?? uuidv4;
  const now = deps.now ?? Date.now;
  let parent: FinalizeRunRow | undefined;
  try {
    parent = deps.stmts.getFinalizeRun.get(args.parentRunId) as FinalizeRunRow | undefined;
  } catch (err) {
    log(
      `[finalize-infra-retry] getFinalizeRun(parent=${args.parentRunId}) threw: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
  if (!parent) {
    log(`[finalize-infra-retry] parent run ${args.parentRunId} not found — refusing retry`);
    return null;
  }
  // Generation cap. The parent sits at generation `g` in the retry chain;
  // the retry we would open is generation `g + 1`. Refuse once that would
  // exceed the cap for the parent's failure class — reclaim-class earns a
  // more generous cap than generic infra. (At the default caps this means
  // generic infra survives one extra reclaim — two retries instead of the
  // historical one — and a known Spot reclaim survives two.)
  const { allowed, parentGeneration, cap } = retryGenerationAllowed(
    deps.stmts,
    args.parentRunId,
    args.parentFailureReason,
  );
  if (!allowed) {
    log(
      `[finalize-infra-retry] parent run ${args.parentRunId} at generation ${parentGeneration} ` +
        `is at the retry cap (${cap}) for reason=${args.parentFailureReason ?? 'unknown'} — refusing further escalation`,
    );
    return null;
  }
  const retryIdempotencyKey = computeRetryIdempotencyKey({
    projectId: parent.project_id,
    branch: parent.branch,
    headSha: parent.head_sha,
    parentRunId: parent.id,
  });
  // Defensive: if a retry row for this parent already exists (e.g. an
  // earlier orchestrator pass already opened it), reuse its id rather
  // than racing on the UNIQUE constraint.
  try {
    const existing = deps.stmts.getFinalizeRunByIdempotencyKey.get(retryIdempotencyKey) as
      | FinalizeRunRow
      | undefined;
    if (existing) {
      log(
        `[finalize-infra-retry] retry row for parent=${args.parentRunId} already exists as ${existing.id}; reusing`,
      );
      return { runId: existing.id };
    }
  } catch {
    /* fall through to insert */
  }
  const runId = newId();
  const startedAt = now();
  try {
    deps.stmts.insertFinalizeRun.run(
      runId,
      parent.card_id,
      parent.session_id,
      parent.project_id,
      parent.branch,
      parent.head_sha,
      retryIdempotencyKey,
      'queued',
      null,
      args.triggerSource,
      parent.worktree_path,
      parent.triggered_by_user_id,
      parent.author_name,
      parent.author_email,
      parent.id,
      startedAt,
      // insertFinalizeRun binds 17 columns, ending in `mode`. Omitting it threw
      // "Too few parameter values were provided", which aborted every reclaim
      // retry. Inherit the parent's mode so the retry reproduces the same run.
      parent.mode,
    );
  } catch (err) {
    log(
      `[finalize-infra-retry] insertFinalizeRun (retry of ${args.parentRunId}) threw: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
  try {
    deps.broadcast({
      type: 'finalize_run_created',
      run_id: runId,
      card_id: parent.card_id,
      session_id: parent.session_id ?? null,
      trigger_source: args.triggerSource,
    });
  } catch (err) {
    log(
      `[finalize-infra-retry] broadcast finalize_run_created (retry=${runId}) threw: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return { runId };
}

// Terminal session message

/**
 * Header on the system message posted into the originating session when
 * a run trips the second consecutive infra failure. Locked to a
 * constant so tests, UI grep, and dashboards can identify the message.
 */
export const INFRA_TERMINAL_HEADER = 'Finalize Code Changes: infra failure on retry — run parked.';

/**
 * Compose the body of the terminal infra-error session message. Pure —
 * exposed for tests and for any future surface that wants to render the
 * same body inline.
 *
 * Carries the machine code, the human-readable detail, and the
 * escalation hint (no GitHub check-run, no PR comment — Finalize is a
 * pre-PR pipeline, so the recovery action is a human re-trigger).
 */
export function composeInfraTerminalMessageBody(args: {
  failureReason: string;
  detail?: string;
  parentRunId: string;
  retryRunId: string;
}): string {
  const lines: string[] = [];
  lines.push(INFRA_TERMINAL_HEADER);
  lines.push('');
  lines.push(`Failure code: \`${args.failureReason}\` (infra-class).`);
  if (args.detail) {
    lines.push('');
    lines.push(`Detail:`);
    lines.push(args.detail);
  }
  lines.push('');
  lines.push(
    `Original run \`${args.parentRunId}\` failed with the same code; automatic retries (last run \`${args.retryRunId}\`) hit the same class of failure.`,
  );
  lines.push('');
  lines.push(
    'Re-trigger Finalize Code Changes when the underlying infrastructure recovers ' +
      '(worktree / sandbox / GitHub push availability). No PR or check-run will be ' +
      'opened on GitHub — Finalize runs entirely pre-PR.',
  );
  return lines.join('\n');
}

/**
 * Post the §10 terminal infra-error message into the originating
 * session. Best-effort — a DB or broadcast failure is logged and
 * swallowed so the orchestrator's terminal path can still complete
 * cleanly. The session keeps its worktree (the session owns the
 * worktree; the orchestrator never touches it on shutdown).
 *
 * The metadata blob includes `kind: 'finalize_infra_terminal'` so the
 * UI can render it as a system event distinct from the §13 timeout
 * message (`kind: 'finalize_timeout_dispatch'`).
 *
 * No-op when `sessionId` is null/empty — the §6 session-resolution path
 * may have produced no session if the very first phase (spawnSession)
 * was the infra failure; in that case there is no surface to post into,
 * and the orchestrator's caller surfaces the failure to the trigger
 * route directly.
 */
export function postInfraTerminalMessage(
  deps: {
    stmts: Pick<InfraRetryStmts, 'addMessage' | 'touchSession' | 'getMessageById'>;
    broadcast: BroadcastFn;
    log?: (msg: string) => void;
    newId?: () => string;
  },
  args: {
    parentRunId: string;
    retryRunId: string;
    sessionId: string | null;
    cardId: string;
    projectId: string;
    failureReason: string;
    detail?: string;
  },
): { messageId: string } | null {
  if (!args.sessionId) return null;
  const log = deps.log ?? ((m: string) => console.warn(m));
  const newId = deps.newId ?? uuidv4;
  const body = composeInfraTerminalMessageBody({
    failureReason: args.failureReason,
    detail: args.detail,
    parentRunId: args.parentRunId,
    retryRunId: args.retryRunId,
  });
  const messageId = newId();
  const metadata = JSON.stringify({
    kind: 'finalize_infra_terminal',
    parentRunId: args.parentRunId,
    retryRunId: args.retryRunId,
    cardId: args.cardId,
    projectId: args.projectId,
    failureReason: args.failureReason,
  });
  try {
    deps.stmts.addMessage.run(
      messageId,
      args.sessionId,
      'system',
      body,
      null,
      null,
      null,
      metadata,
      null,
      null,
      null,
    );
  } catch (err) {
    log(
      `[finalize-infra-retry] terminal message insert failed for retry=${args.retryRunId} session=${args.sessionId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
  try {
    deps.stmts.touchSession.run(args.sessionId);
  } catch {
    /* best-effort */
  }
  try {
    const inserted = deps.stmts.getMessageById.get(messageId) as
      | { id: string; session_id: string }
      | undefined;
    if (inserted) {
      deps.broadcast({ type: 'message', sessionId: args.sessionId, message: inserted });
    }
  } catch (err) {
    log(
      `[finalize-infra-retry] terminal message broadcast failed for retry=${args.retryRunId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return { messageId };
}

/**
 * Marker re-exported for tests and dashboards: the only known infra
 * codes today. Add to {@link INFRA_FAILURE_REASONS} (not here) to
 * extend.
 */
export type KnownInfraFailureReason = InfraFailureReason;

/**
 * Identical convenience: re-export of CI-class codes so trigger routes
 * and the autonomous dispatcher can filter on them without importing
 * the union from every phase module.
 */
export type KnownCiFailureReason = CiFailureReason;

export const __test = {
  CI_FAILURE_REASONS,
  INFRA_FAILURE_REASONS,
  RECLAIM_FAILURE_REASONS,
  GENEROUS_RETRY_FAILURE_REASONS,
  INFRA_TERMINAL_HEADER,
  MAX_INFRA_RETRY_GENERATIONS,
  MAX_RECLAIM_RETRY_GENERATIONS,
};
