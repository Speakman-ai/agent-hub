/**
 * Finalize Code Changes, top-level state machine.
 *
 * Owns the lifecycle of a single finalize run from trigger to push-or-abort.
 * Sequences the four phase modules (`rebase`, `ci-config`, `reviewer-dispatch`,
 * `step-runner`), drives the §3 fix-dispatch loop, enforces the §13
 * active-time budget, and finally fires the §9 push gate. The mapping from
 * design doc to module is:
 *
 *   §3 phase 1  rebase           → `./rebase.ts`
 *   §3 phase 2  parse ci.yaml    → `./ci-config.ts`
 *   §3 phase 3  reviewer         → `./reviewer-dispatch.ts`
 *   §3 phase 4  tasks            → `./step-runner.ts`
 *   §3 phase 5  combined gate    → this file
 *               QA               → `./qa-phase.ts`
 *   §3 phase 6  fix dispatch     → `./fix-dispatch.ts`
 *   §3 phase 7  push gate        → this file (head_sha invariant)
 *   §3 phase 8  push             → injected `pushAndCreatePr` dep
 *
 * Loop invariant (§3): every fix dispatch re-enters from rebase. Prior
 * reviewer verdicts and step results are stale after a new commit; the
 * push gate is the only place those signals are trusted as current.
 *
 * Idempotency (§4 / §12): one in-flight row per
 * `sha256(project_id|branch|head_sha)`. Re-triggering with the same
 * `head_sha` returns the existing row; a new commit opens a new row. The
 * UNIQUE constraint on `idempotency_key` is the authoritative gate — the
 * orchestrator catches the collision and never spawns a second run on top
 * of an in-flight one.
 *
 * Cancellation (§12): a caller-supplied `CancelSignal` (re-used from the
 * fix-dispatch helper) is honored at every awaitable boundary. Cancel is
 * UI-only at v0; the only thing that prevents a runaway loop without a
 * cancel is the 4-hour active-time budget (§13) and the push gate's
 * head-sha invariant (§9).
 *
 * Non-throwing contract: every failure mode resolves with an
 * {@link OrchestratorOutcome}. The state machine never rejects its
 * promise — phase runners that throw are caught here and surfaced as
 * `infra_error` for the trigger to log + present.
 */
import { cleanUsageErrorText } from '../engine-failover.js';
import { execGit } from '../git-exec.js';
import { makeOutcomeCreditor } from '../lesson-credit.js';
import { requestReflectionForFinalizeRun } from '../reflector.js';
import {
  attachDisputesToFindings,
  buildDisputedNotice,
  detectReviewDisputeBlock,
  findUpheldDisputes,
  REVIEW_DISPUTED_REASON,
  REVIEW_DISPUTED_STATUS,
  type ReviewDispute,
  type UpheldDispute,
} from './review-dispute.js';
import type { SettledDispute } from './dispute-ruling.js';
import {
  EMPTY_FINDING_FEEDBACK,
  hasFindingFeedback,
  mergeDisputes,
  settleFindingFeedback,
  type FindingFeedbackOutcome,
  type HumanFindingFeedback,
} from './finding-feedback.js';
import { collectRetryCarryOver, type RetryCarryOverStmts } from './retry-carry-over.js';
import { randomUUID } from 'crypto';
import type {
  AppConfig,
  BroadcastFn,
  FinalizeRunMode,
  FinalizeRunPhase,
  FinalizeReviewFindingRow,
  FinalizeReviewRoundRow,
  FinalizeRunRow,
  ReviewerThreadRow,
  FinalizeRunJobRow,
  FinalizeRunStatus,
  KanbanCardRow,
  Project,
  SessionRow,
  Stmts,
} from '../types.js';
import { mergeProjectSecretsSpawnEnv } from '../project-secrets-spawn.js';
import { getActiveOrgId } from '../orgs.js';
import { mergeFinalizeGitSpawnEnv } from './finalize-git-env.js';
import { FINALIZE_BUDGET_SECONDS, runRebasePhase } from './rebase.js';
import type { RebasePhaseOutcome } from './rebase.js';
import { acquireFinalizeSource } from './session-source.js';
import type { AcquireFinalizeSourceArgs, FinalizeSource } from './session-source.js';
import { loadCiConfigFromFile } from './ci-config.js';
import type { CiConfig, CiConfigParseResult } from './ci-config.js';
import { resolveCiConfig, type CiConfigSource } from './ci-config-source.js';
import { getServerCiConfig } from './ci-config-store.js';
import { runReviewerDispatch } from './reviewer-dispatch.js';
import { listDeferredParts } from './deferred-parts.js';
import type { EpicScopeStmts } from './epic-scope.js';
import { isDeferredFinding } from './late-finding-note.js';
import type {
  ReviewerDispatchOutcome,
  ReviewerLocalDiffInputs,
  ReviewNote,
  RunReviewerOnLocalDiff,
} from './reviewer-dispatch.js';
import { emitFinalizeChecksRoundTimeline, type StepRunResult } from './step-runner.js';
import { runJobPhase, skipQueuedInstances, type JobRunnerOptions } from './job-runner.js';
import { loadFirstJobs, passedAmong, startFirstJobs, type FirstJobsStage } from './first-jobs.js';
import type { JunitFailedTest } from './test-inventory.js';
import type { LogFailureReport } from './log-failures-store.js';
import { resolveCiRunnerClass } from './runner-images.js';
import type { DiskWaitArgs, DiskWaitResult } from './disk-wait.js';
import { isDiskFullError } from '../disk-space.js';
import { releaseFleetPrewarm, syncFleetPrewarm } from './runner-fleet-prewarm.js';
import { reconcileFleetCapacity } from './runner-fleet-scaler.js';
import { reconcileFinalizeRunTerminalSteps } from './reconcile-terminal-steps.js';
import type { FinalizeStepLogStore } from './finalize-log-store.js';
import {
  dispatchFixMessage,
  dispatchFixWithRecovery,
  isRecoverableFixTurnFailure,
  resolveMaxFixRedispatches,
  type SpawnFixTurnFn,
} from './fix-dispatch.js';
import type { ReviewHistoryStmtKey } from './review-history.js';
import {
  computeRootCauseEscalation,
  resolveRootCauseEscalationRounds,
  type ReviewRoundFindings,
} from './review-cluster-tracker.js';
import {
  blockingFindings,
  findStuckReview,
  planReviewSweep,
  REVIEW_NOT_CONVERGING_REASON,
  type ReviewSweepFile,
  type StuckReview,
} from './review-convergence.js';
import { buildStuckReviewNotice, type StuckReviewDecision } from './convergence-choice.js';
import type {
  CancelSignal,
  FixDispatchOptions,
  FixDispatchResult,
  FixDispatchTrigger,
  TurnEndSubscriber,
} from './fix-dispatch.js';
import { evaluatePushGate } from './push-gate.js';
import {
  describeFinalizeQaOutcome,
  describeQaDisputeStop,
  type FinalizeQa,
  type FinalizeQaContext,
  type FinalizeQaRoundResult,
  type FinalizeQaStage,
} from './qa-phase.js';
import { qaOutcomeForRun } from './qa-outcome.js';
import { QA_DISPUTED_REASON } from './qa-dispute.js';
import type { FinalizeQaFollowUp } from '../../shared/utils/finalizeQaProgress.js';
import { asksOnlyForTestData, type QaFixFindings } from './qa-fix-message.js';
import type { QaFixOpenFindingsArgs } from './qa-fix-open-findings.js';
import { NOOP_CARD_LIFECYCLE } from './card-lifecycle.js';
import { isInterruptedFinalizeRun } from './terminal-statuses.js';
import type { CardLifecycle } from './card-lifecycle.js';
import {
  broadcastActiveSeconds,
  FINALIZE_BUDGET_HARD_CEILING_SECONDS,
  FINALIZE_TERMINAL_STATUSES,
  getRunFamilyActiveSeconds,
  isBudgetExhausted as budgetIsExhausted,
  postTimeoutDispatchMessage,
} from './budget.js';
import {
  FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT,
  infraRetryDecision,
  isInfraFailureReason,
  openInfraRetryRun,
  postInfraTerminalMessage,
  resolveRetryGenerationCap,
} from './infra-retry.js';
import {
  recordFixDispatchCount,
  recordReviewerVerdict,
  recordRunActiveSeconds,
  recordRunCompleted,
  recordRunStarted,
  recordRunWallSeconds,
  recordStalledNoResponse,
  recordStepResult,
  recordJobStartup,
} from './metrics.js';
import {
  readFinalizeLoopRound,
  writeFinalizeCiAbsentTimeline,
  writeFinalizeLandingWaitTimeline,
  writeFinalizeFlakeRecoveredTimeline,
  writeFinalizeReadyToPushTimeline,
  writeFinalizeRebaseResultTimeline,
  annotateFinalizeRebaseReusedJobs,
  annotateFinalizeRebaseFullRerun,
  type FinalizeRebaseReloopReason,
  type FinalizeRebaseResultArgs,
  writeFinalizeRunStartedTimeline,
  writeFinalizeRunTerminalTimeline,
  writeFinalizeTimelineMessage,
  writeFinalizeQaRoundTimeline,
  type TimelineMessageDeps,
} from './timeline-message.js';
import { emitFinalizeRunSummary } from './run-summary.js';
import type { FinalizeFollowUpCard } from './run-summary-data.js';
import type { FileLateFindingFollowUpsArgs } from './late-finding-follow-up.js';
import { classifyRunFlakeRecovery, recordJobAttemptsForRound } from './flake-gate.js';
import {
  blockedGateResult,
  retryRecoveryBlocksAutoPush,
  serializeFlakeGate,
  withIntraPhaseFlakeRecovered,
  type FlakeGateResult,
} from './flake-recovery.js';
import type { FlakeRecoveredInstance } from './step-runner.js';
import { loadActiveQuarantine, recordRunTestHistory } from './quarantine-gate.js';
import { applyQuarantineToGate, describeExcused } from './quarantine.js';
import { computeIdempotencyKey, DEFAULT_CI_CONFIG_RELATIVE_PATH } from './finalize-keys.js';
import { branchChangedPaths, inspectBaseDrift, resolveBaseSha } from './base-drift.js';
import {
  additivePathsOf,
  describeReusedJobs,
  loadBaseDriftRules,
  reuseUnderConfig,
  type JobReuse,
} from './base-drift-rules.js';
import { judgeCarryOver, rerunNote, type ValidatedCommit } from './drift-carry-over.js';
import { judgeTestDataCommit } from './test-data-carry-over.js';
import { lastRunHeads, listKeptResults } from './kept-results.js';
import {
  MAX_CLEAN_MERGE_ROUNDS,
  resultsToContinueFrom,
  planCleanMergeJobs,
  splitInstances,
  type CleanMergeStart,
} from './clean-merge.js';
import { findLandedChanges } from './landed-changes.js';
import { landingsCollide } from './landing-collision.js';
import {
  inLandingLine,
  releaseLandingTurn,
  takeLandingTurn,
  updateLandingChange,
} from './landing-turn.js';
import { resolveSessionFinalizeAutomation, shouldAutoPushAfterReady } from './automation.js';
import { reportLandingTurnWait } from './machine-wait.js';
import { inheritFinalizeRunAbort } from './run-abort-registry.js';
import {
  decideBaseDriftAction,
  type BaseDriftPolicy,
  jobInstanceKey,
  resolveBaseDriftPolicy,
} from './base-drift-policy.js';
import { resolveTestSelectionPolicy } from './test-selection-policy.js';
import type {
  collectReviewerSelectionContext,
  ReviewerSelectionContext,
} from './reviewer-selection-context.js';
import {
  describeTestSelection,
  fullSelection,
  notSelectedInstanceKeys,
  selectionInstancesFor,
  type ResolveTestSelectionArgs,
  type ReviewerSelection,
  type TestSelection,
} from './test-selection.js';

export { computeIdempotencyKey, DEFAULT_CI_CONFIG_RELATIVE_PATH };

/** Settles once the push (and merge) it starts is over; the run keeps its landing turn until then. */
type ReadyToPushAutomationHook = (sessionId: string, runId: string) => void | Promise<void>;
let readyToPushAutomationHook: ReadyToPushAutomationHook | null = null;

/** Wired from `index.ts` to avoid orchestrator ↔ automation-runner import cycle. */
export function setReadyToPushAutomationHook(fn: ReadyToPushAutomationHook | null): void {
  readyToPushAutomationHook = fn;
}

function notifyReadyToPushAutomationHook(
  sessionId: string | null | undefined,
  runId: string,
): Promise<void> | null {
  if (!sessionId || !readyToPushAutomationHook) return null;
  try {
    return readyToPushAutomationHook(sessionId, runId) ?? null;
  } catch (err) {
    console.warn(
      `[finalize-orchestrator] ready-to-push automation hook failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

// Public constants

/**
 * Cap on outer fix-dispatch loops. Per §13 the only ceiling is the
 * 4-hour active-time budget; this constant is a runaway-loop backstop
 * so a pathological "session immediately ends its turn without committing"
 * cannot spin forever before the budget catches up. Deliberately generous —
 * a healthy run almost never exceeds 5 loops.
 */
export const MAX_FIX_DISPATCH_LOOPS = 50;

/**
 * How many times the fix-dispatch loop may re-run checks at the SAME post-rebase
 * HEAD before giving up with `fix_no_progress`.
 *
 * Historically an unchanged HEAD after a fix dispatch was terminal — the fixer
 * landed no commit, so re-running checks "would reproduce the identical
 * result." That's true for a DETERMINISTIC red, but a transient / flaky failure
 * (a context-cancel that slipped the infra classifier, a Spot reclaim, an
 * order-dependent test) can pass on a plain re-run with no code change. So we
 * allow a small, bounded number of same-SHA reruns first — enough to shake out
 * a flake, few enough that a genuinely stuck run (fixer committing to the wrong
 * branch, a real red) still terminates quickly instead of livelocking.
 *
 * A same-SHA rerun that goes green is still fail→pass with no intervening
 * commit, so the flake gate classifies it `flake_recovered` and WITHHOLDS
 * auto-push — the recovery is surfaced, not silently laundered.
 *
 * Override with `FINALIZE_MAX_SAME_SHA_RERUNS` (non-negative integer; `0`
 * restores the strict "unchanged HEAD is immediately terminal" behavior).
 */
export const DEFAULT_MAX_SAME_SHA_RERUNS = 1;

export function resolveMaxSameShaReruns(): number {
  const raw = process.env.FINALIZE_MAX_SAME_SHA_RERUNS?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0 && String(n) === raw) return n;
  }
  return DEFAULT_MAX_SAME_SHA_RERUNS;
}

/**
 * How many times a run that hit a CI step time limit is retried instead of
 * parked. Each retry first hands the timeout to the session agent to
 * investigate (hung test, leftover process, slow shard) and, when the agent
 * lands no commit, re-runs the checks once at the same commit. The checks
 * phase gets a fresh pipeline budget on every round, so the retry is not
 * starved by the round that timed out.
 *
 * Override with `FINALIZE_MAX_STEP_TIMEOUT_RETRIES` (non-negative integer;
 * `0` restores "a step timeout parks the run immediately").
 */
export const DEFAULT_MAX_STEP_TIMEOUT_RETRIES = 1;

export function resolveMaxStepTimeoutRetries(): number {
  const raw = process.env.FINALIZE_MAX_STEP_TIMEOUT_RETRIES?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0 && String(n) === raw) return n;
  }
  return DEFAULT_MAX_STEP_TIMEOUT_RETRIES;
}

/**
 * How many CONSECUTIVE reviewer `changes_requested` rounds the fix loop will
 * run before halting early with `review_not_converging` instead of dispatching
 * yet another fix.
 *
 * **Disabled by default (0).** This early-halt used to fire at 3 consecutive
 * rounds on the theory that a review that keeps flagging the same cluster is
 * chasing symptoms of one root cause the per-line fixes only chip at. In
 * practice it gave up too soon: the root-cause escalation (see
 * {@link computeRootCauseEscalation}) fires at round 2 and rewrites the fix
 * body from "patch these lines" to "fix the root cause and re-scan every
 * sibling call site", but the round-3 halt pre-empted it after a SINGLE
 * escalated dispatch — so the fixer never got room to actually land the
 * structural change. We now keep dispatching root-cause-escalated fixes and
 * let the run terminate on its real bounds instead: the active-time budget
 * ({@link budgetExhausted}) and the {@link MAX_FIX_DISPATCH_LOOPS} runaway
 * backstop.
 *
 * Default 0 = disabled (the halt never fires). Set
 * `FINALIZE_MAX_NONCONVERGENCE_ROUNDS` to an integer ≥ 1 to restore the early
 * halt at that many consecutive rounds; `0`/blank/invalid keep it disabled.
 * Read at CALL time so ops/tests can tune it.
 */
export const DEFAULT_MAX_NONCONVERGENCE_ROUNDS = 0;

export function resolveMaxNonConvergenceRounds(): number {
  const raw = process.env.FINALIZE_MAX_NONCONVERGENCE_ROUNDS?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0 && String(n) === raw) return n;
  }
  return DEFAULT_MAX_NONCONVERGENCE_ROUNDS;
}

/**
 * Every this many rounds within one run, the fix dispatch tells the session
 * agent to stop and investigate why the loop is not converging before it makes
 * another change. Long runs were mostly an agent patching finding after
 * finding when it needed to step back; a human had to intervene to say so.
 * The run keeps going after the investigation turn.
 *
 * Override with `FINALIZE_INVESTIGATE_EVERY_ROUNDS` (non-negative integer;
 * `0` disables the checkpoint).
 */
export const DEFAULT_INVESTIGATE_EVERY_ROUNDS = 10;

export function resolveInvestigateEveryRounds(): number {
  const raw = process.env.FINALIZE_INVESTIGATE_EVERY_ROUNDS?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0 && String(n) === raw) return n;
  }
  return DEFAULT_INVESTIGATE_EVERY_ROUNDS;
}

/**
 * How many times the no-progress guard may feed the `fix_no_progress` diagnostic
 * back to the session as a fix turn before giving up.
 *
 * When a fix dispatch ends without advancing HEAD, rather than dead-end the run
 * we give the session one bounded chance to repair the state, choosing the
 * message by what the worktree looks like:
 *   - **Dirty worktree** — the common recoverable case: the session left its
 *     work uncommitted (edited or newly-added files, often while waiting on a
 *     background test run). The diff exists; it just never became a commit for
 *     Finalize to validate. Nudge names the files and asks it to commit.
 *   - **Clean worktree** — no uncommitted work and no new commit on this branch,
 *     so the fix either produced nothing or landed on a DIFFERENT branch. Nudge
 *     asks the session to check for a stray commit and re-create it on the
 *     current session branch (the exact wrong-branch trap named in the terminal
 *     `fix_no_progress` message).
 *
 * Bounded so a session that genuinely cannot (or will not) make progress still
 * terminates instead of livelocking.
 *
 * Override with `FINALIZE_MAX_NO_PROGRESS_NUDGES` (non-negative integer; `0`
 * restores the strict "unchanged HEAD is immediately terminal" behavior).
 */
export const DEFAULT_MAX_NO_PROGRESS_NUDGES = 1;

export function resolveMaxNoProgressNudges(): number {
  const raw = process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0 && String(n) === raw) return n;
  }
  return DEFAULT_MAX_NO_PROGRESS_NUDGES;
}

// Types

/**
 * Push-step seam. The real implementation (`git push --force-with-lease`,
 * PR creation, body-marker injection via `ensurePrBodyMarker`) is injected
 * as a dep so the state machine can be exercised end-to-end against a fake.
 */
export interface PushAndCreatePrArgs {
  runId: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  headSha: string;
  card: KanbanCardRow;
  project: Project;
  /**
   * Session that owns this push. When set, the push/PR step prefers the
   * session owner's personal GitHub token over the org-owner token, so the
   * push and `gh pr create` are attributed to the triggering user rather than
   * an arbitrary org Owner. Falls back to the org owner when the session owner
   * has no usable token (e.g. no connected GitHub identity).
   */
  sessionId?: string | null;
  /**
   * What the PR says about Finalize QA (`qaPrNote`): text, null to drop what an
   * earlier push said, or undefined to leave it alone.
   */
  qaNote?: string | null;
  /** Hub user id stamped on Agent Hub-native PR rows. Set by push-run. */
  authorUserId?: string | null;
  env?: NodeJS.ProcessEnv;
  /**
   * Called as soon as the project's pre-push hook renames the branch, before
   * the push, so the session's stored branch follows even when the push then
   * fails.
   */
  onBranchRenamed?: (branch: string) => void | Promise<void>;
}

export interface PushAndCreatePrResult {
  prUrl: string;
  /** Title the PR was created or refreshed with, when this run set it. */
  title?: string;
  /** Branch actually pushed, when a pre-push hook renamed it. */
  branch?: string;
}

export type PushAndCreatePrFn = (args: PushAndCreatePrArgs) => Promise<PushAndCreatePrResult>;

/**
 * Pre-flight sessionizer for cards whose `session_id` is null at trigger
 * time. Production wires this to the regular session-spawn path
 * (`server/sessions.ts`); tests pass a fake that returns canned ids.
 *
 * Returning `null` is treated as "could not spawn a session" — the
 * orchestrator surfaces this as `failed` with reason `worktree_create_failed`
 * because the dispatch loop has no surface to talk to.
 */
export interface SpawnSessionArgs {
  card: KanbanCardRow;
  project: Project;
  triggeredByUserId: string;
}

export interface SpawnedSession {
  sessionId: string;
  worktreePath: string;
}

export type SpawnSessionFn = (args: SpawnSessionArgs) => Promise<SpawnedSession | null>;

export interface OrchestratorDeps {
  /**
   * `openaiApiKey` gates the end-of-run summary's LLM narrative. It is the only
   * provider key here on purpose: `AppConfig` has no host-wide Anthropic key
   * (Claude credentials are per-account by design — see the "AI provider
   * credentials" note in `server/config.ts`), and `openaiApiKey` is the
   * sanctioned host key for background LLM work like session titles.
   */
  config: Pick<AppConfig, 'personalOAuth'> & Partial<Pick<AppConfig, 'openaiApiKey'>>;
  stmts: Pick<
    Stmts,
    | 'getFinalizeRun'
    | 'getFinalizeRunByIdempotencyKey'
    | 'insertFinalizeRun'
    | 'updateFinalizeRunPhase'
    | 'updateFinalizeRunActiveSeconds'
    | 'updateFinalizeRunSessionId'
    | 'updateFinalizeRunWorktreePath'
    | 'updateFinalizeRunValidatedBaseSha'
    | 'updateFinalizeRunCleanMergeRounds'
    | 'updateFinalizeRunLoopRound'
    | 'updateFinalizeRunReviewerVerdict'
    | 'failFinalizeRun'
    | 'markFinalizeRunReadyToPush'
    | 'getLatestChecksRunForSession'
    | 'getLatestReviewRunForSession'
    | 'markFinalizeRunPushed'
    | 'updateFinalizeRunPrUrl'
    | 'insertReviewerThread'
    | 'deleteReviewerThreadsForRun'
    | 'addMessage'
    | 'touchSession'
    | 'getMessageById'
    // Read back by the end-of-run summary to replay this run's review rounds.
    | 'getMessages'
    | 'upsertFinalizeRunStep'
    | 'beginFinalizeRunStepAttempt'
    | 'finishFinalizeRunStepIfAttempt'
    | 'attachFinalizeRunStepLog'
    | 'listFinalizeRunStepsForRun'
    | 'markFinalizeRunStepSkippedIfPending'
    | 'backfillFinalizeRunFailedStep'
    | 'upsertFinalizeRunJob'
    | 'listFinalizeRunJobsForRun'
    | 'upsertFinalizeRunJobAttempt'
    | 'listFinalizeRunJobAttemptsForRun'
    | 'setFinalizeRunFlakeRecoveredJobs'
    | 'upsertFinalizeTestHistory'
    | 'listFinalizeQuarantineForProject'
    | 'listReviewerThreadsForRun'
    | 'insertFinalizeMetric'
    | 'upsertFinalizeOutcome'
    // Server-stored ci.yaml fallback — read when resolving the config source.
    | 'getFinalizeServerCi'
    // Rewrites a round's rebase timeline row once base-drift job reuse is confirmed.
    | 'updateMessageContentAndMetadata'
  > &
    Partial<
      Pick<
        Stmts,
        | 'setFinalizeRunTestSelection'
        | 'updateFinalizeRunPhaseDetail'
        | 'getSession'
        | 'updateFinalizeRunReviewerDiffOnly'
        | ReviewHistoryStmtKey
        // Lesson crediting at the terminal outcome write (see lesson-credit.ts).
        | 'listFinalizeReviewRoundsForRun'
        | 'listFinalizeReviewFindingsForRun'
        | 'listShippedReviewRoundsForSession'
        | 'setFinalizeReviewRoundStuckFiles'
        | 'listSessionInjectedLessons'
        | 'insertLessonCredit'
        | 'listPendingLessonCredits'
        | 'markLessonCreditApplied'
        | 'isLessonCreditPending'
      >
    > &
    // The epic around a card, for its review (see epic-scope.ts).
    Partial<EpicScopeStmts>;
  broadcast: BroadcastFn;
  /**
   * Store for per-step CI output blobs (S3 or local dir). Forwarded into the
   * step / job phases so output is written here instead of streamed into the
   * session message log. Optional: when omitted, step output is not persisted
   * (the bounded tail / failure excerpt still drive triage + fix dispatch).
   */
  logStore?: FinalizeStepLogStore;
  /**
   * Wrap a synchronous body in a `better-sqlite3` transaction. Production
   * threads `db.transaction(...)` through here; tests pass an identity
   * wrapper. Surfaced separately so the reviewer-dispatch sub-call inside
   * the orchestrator can honor its own transactional contract.
   */
  transactional?: <T>(fn: () => T) => T;
  /** The reviewer driver — see {@link RunReviewerOnLocalDiff}. */
  runReviewer: RunReviewerOnLocalDiff;
  /** Turn-end signal subscriber — see {@link TurnEndSubscriber}. */
  turnEnd: TurnEndSubscriber;
  /**
   * Push step. Injected so tests can supply a fake. Required at
   * production wiring time — there is no sensible default.
   */
  pushAndCreatePr: PushAndCreatePrFn;
  /**
   * Spawn a fresh agent session for a card whose `session_id` is null at
   * trigger time. Production wires to the regular session-create path;
   * tests inject a stub. Optional — runs with a pre-resolved session id
   * never invoke it.
   */
  spawnSession?: SpawnSessionFn;
  /**
   * Resolve the worktree's current HEAD SHA. Used by the push gate (§9)
   * to refuse pushing when the head moved between green-and-approved and
   * push (the session committed an extra fix mid-window).
   */
  resolveHeadSha?: (worktreePath: string, env?: NodeJS.ProcessEnv) => Promise<string>;
  /**
   * Dynamic test selection for one checks round (`testSelection.mode:
   * dynamic`). Production binds the DB; without it a dynamic project runs
   * every instance.
   */
  resolveTestSelection?: (args: Omit<ResolveTestSelectionArgs, 'db'>) => Promise<TestSelection>;
  /**
   * What the reviewer is told about dynamic test selection (session-ran tests,
   * job inventory). Dynamic mode only; without it the reviewer prompt omits
   * the section and selection still runs from the other sources.
   */
  collectReviewerSelectionContext?: (
    args: Omit<Parameters<typeof collectReviewerSelectionContext>[0], 'db'>,
  ) => Promise<ReviewerSelectionContext>;
  /**
   * Findings an epic manager already ruled in the implementer's favour for
   * this session. Each review pass is told not to raise them again.
   */
  loadSettledDisputes?: (sessionId: string) => SettledDispute[];
  /**
   * Replies and disputes people left on findings, recorded at or before
   * `before` and not yet weighed (`finding-feedback.ts`). Without it the
   * reviewer sees only the agent's disputes.
   */
  loadFindingFeedback?: (args: {
    sessionId: string;
    runId: string;
    before: number;
  }) => HumanFindingFeedback;
  /** Store what a review pass made of the replies it was given. */
  recordFindingFeedback?: (args: {
    runId: string;
    round: number;
    outcomes: FindingFeedbackOutcome[];
  }) => void;
  /** Store a failed job instance's failed testcases for the ship state feed. Omitted in tests. */
  recordFailedTests?: (
    runId: string,
    report: { jobId: string; matrixKey: string; tests: JunitFailedTest[] },
  ) => void;
  /** Store a failed job instance's located lint and typecheck failures. Omitted in tests. */
  recordLogFailures?: (runId: string, report: LogFailureReport) => void;
  /**
   * True when a running epic's manager rules on this worker's disputes. The
   * person is then not pushed when the run stops as `disputed`; the manager
   * asks them in its own chat if it needs to.
   */
  epicManagerHandlesDispute?: (sessionId: string) => boolean;
  /**
   * Detect uncommitted work in the worktree. Used by the §6 no-progress guard
   * to pick the nudge wording for a stuck HEAD: a dirty worktree gets the
   * "commit your changes" message, a clean one gets the "check for a
   * wrong-branch commit" message. Defaults to a `git status --porcelain` probe;
   * tests inject a stub. `summary` is a short, capped list of porcelain lines.
   */
  resolveUncommittedChanges?: (
    worktreePath: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ dirty: boolean; summary: string[] }>;
  /**
   * Resolve the host directory this run validates. Defaults to
   * {@link acquireFinalizeSource}; tests inject a stub.
   */
  acquireSource?: (args: AcquireFinalizeSourceArgs) => Promise<FinalizeSource>;
  /**
   * The conflict-resolution dispatcher the rebase phase uses when a
   * non-trivial conflict appears. Production wires the live
   * `dispatchAndWaitForTurnEnd`; tests inject a stub.
   */
  dispatchAndWaitForTurnEnd: (args: {
    sessionId: string;
    cardId: string;
    body: string;
  }) => Promise<{ userMessagePersisted: boolean }>;
  /**
   * Kanban-card surface mirror. The orchestrator calls hook methods at
   * each user-actionable transition (start, rebase outcome, reviewer
   * verdict, step failure, terminal). Optional — defaults to a no-op so
   * the existing test suites stay clean; production wiring should always
   * inject a {@link createCardLifecycle} instance bound to the run's
   * card + project.
   */
  cardLifecycle?: CardLifecycle;
  /** Phase-runner overrides for tests. Defaults import the real helpers. */
  runRebasePhase?: typeof runRebasePhase;
  loadCiConfigFromFile?: typeof loadCiConfigFromFile;
  runReviewerDispatch?: typeof runReviewerDispatch;
  runJobPhase?: typeof runJobPhase;
  dispatchFixMessage?: typeof dispatchFixMessage;
  /**
   * How many times a fix turn that died before finishing is re-dispatched
   * to the session. Defaults to `FINALIZE_MAX_FIX_REDISPATCHES` (2).
   */
  maxFixRedispatches?: number;
  /** Spawn originating agent after §7 fix dispatch (see `spawn-fix-turn.ts`). */
  spawnFixTurn?: SpawnFixTurnFn;
  /**
   * Wait for Hub-owned background shells before each orchestrator round.
   * Production waits so leftover pytest cannot race rebase/CI or wake a
   * new agent process mid-run. Tests omit it (no-op). Returning `aborted`
   * cancels the run the same way a Stop Finalize click does.
   */
  waitForBackgroundShells?: (args: {
    sessionId: string;
    signal?: CancelSignal;
  }) => Promise<'ready' | 'timed_out' | 'aborted'>;
  /**
   * Hold the run while the Hub's disk is too full to bundle the worktree for
   * the checks and QA (`disk-wait.ts`). Tests that omit it do not wait.
   */
  waitForDiskSpace?: (args: DiskWaitArgs) => Promise<DiskWaitResult>;
  /**
   * File a card for review findings the run waived as late and nobody fixed.
   * Production binds the DB; without it no card is filed.
   */
  fileLateFindingFollowUps?: (
    args: FileLateFindingFollowUpsArgs,
  ) => Promise<FinalizeFollowUpCard[]>;
  /** The open review findings a QA fix turn is told about; none without it. */
  listQaFixOpenFindings?: (args: QaFixOpenFindingsArgs) => Promise<ReviewNote[]>;
  /**
   * The QA stage (`qa-phase.ts`), or null when the project has it off. Called
   * once, before the run first awaits. Tests that omit it run without QA.
   */
  beginQa?: (ctx: FinalizeQaContext) => FinalizeQa | null;
  /** End-of-run summary writer. Tests inject a stub to avoid git + LLM calls. */
  emitRunSummary?: typeof emitFinalizeRunSummary;
  /** Override the active-time budget cap (seconds). Defaults to {@link FINALIZE_BUDGET_SECONDS}. */
  budgetSeconds?: number;
  /** Deterministic clock injection (defaults to `Date.now`). */
  now?: () => number;
  /** Deterministic id minter (defaults to `randomUUID`). */
  newId?: () => string;
  /** Log sink (defaults to `console.warn`). */
  log?: (msg: string) => void;
}

export interface OrchestratorOptions {
  card: KanbanCardRow;
  project: Project;
  /** Feature branch the session committed to. */
  branch: string;
  /** Head SHA at trigger time — locked into the idempotency key. */
  headSha: string;
  /** Default branch on origin (e.g. `'main'`). */
  baseBranch: string;
  /**
   * Session's existing worktree path. Optional — when omitted the
   * orchestrator spawns a session (if the card has none) and uses the
   * spawned worktree.
   */
  worktreePath?: string | null;
  /**
   * Existing session id. Optional — when null the orchestrator spawns a
   * session via {@link OrchestratorDeps.spawnSession}.
   */
  sessionId?: string | null;
  /** Trigger surface — see §2. */
  triggerSource: 'ui_button' | 'agent_block';
  /**
   * Which phases the run executes. Defaults to `'full'` (rebase + review
   * + checks). The split manual buttons pass `'checks'` (rebase + CI) or
   * `'review'` (rebase + reviewer). Folded into the idempotency key so
   * a checks-only and a review-only run can co-exist on one head SHA.
   */
  mode?: FinalizeRunMode;
  /**
   * Manual re-run discriminator. When a user explicitly re-triggers a
   * Finalize phase against a head SHA whose previous run already reached a
   * terminal state, the kickoff layer bumps this so the re-run gets its own
   * idempotency key (and thus its own row + timeline bubble) instead of
   * deduping ("Reused") onto the finished run. Defaults to 1, which keeps
   * the historical idempotency key byte-identical for first runs and every
   * automated trigger.
   */
  attempt?: number;
  /** Acting user id (clicker or autonomous owner). */
  triggeredByUserId: string;
  /** Git identity snapshot at start time — locked into the row. */
  authorName: string;
  authorEmail: string;
  /**
   * Absolute path to `.agent-hub/ci.yaml`. Defaults to
   * `<worktreePath>/.agent-hub/ci.yaml`. The parser is path-agnostic so
   * deploys with sibling-directory config can override.
   */
  ciConfigPath?: string;
  /** Env injected into every spawned child (git, step shell). */
  env?: NodeJS.ProcessEnv;
  /** Cancellation signal — honored at every awaitable boundary. */
  signal?: CancelSignal;
  /**
   * Called synchronously right after the run row is inserted, before any
   * further await. The kickoff registers the run's abort handle here so Stop
   * can reach the orchestrator no matter how long pre-insert setup (git token
   * resolution) took.
   */
  onRunCreated?: (runId: string) => void;
  /** Optional retry parent: this run is the one infra-failure retry. */
  retryOfRunId?: string | null;
  /**
   * A passed run whose push was refused only because the base gained changes
   * that merge cleanly. Its results carry over and just the project's
   * `clean_merge_jobs` run; when they cannot carry over, this is a normal run.
   */
  continueRunId?: string;
  /**
   * Review with another engine: an engine the person picked for this run's
   * review, carried over by a desktop hand-off. The Hub reviewer runs it
   * instead of the reviewer agent's engine.
   */
  reviewerEngine?: { engine: string; remember: boolean } | null;
  /**
   * Per-project stall-watchdog overrides; threaded through to fix dispatch.
   */
  stallNotifyAfterMs?: number;
  stallAfterMs?: number;
}

/**
 * Terminal outcome of an orchestrator invocation. `'reused'` carries the
 * existing row id without re-driving the state machine — the caller can
 * subscribe to WebSocket events to follow the live run.
 */
export type OrchestratorOutcome =
  | { kind: 'pushed'; runId: string; prUrl: string }
  | { kind: 'ready_to_push'; runId: string }
  | {
      kind: 'failed';
      runId: string;
      status: FinalizeRunStatus;
      failureReason: string;
      detail?: string;
    }
  | { kind: 'cancelled'; runId: string }
  | { kind: 'stalled'; runId: string }
  | { kind: 'reused'; runId: string; status: FinalizeRunStatus };

// Public API

/**
 * Drive a finalize run end-to-end. The function returns when the run
 * reaches a terminal state — `pushed`, `failed`, `timed_out`,
 * `infra_error`, `cancelled`, `stalled_no_response`, or the `reused`
 * short-circuit when another in-flight row already covers this
 * (project, branch, head_sha) tuple.
 *
 * The state machine is **non-throwing**: every failure path resolves
 * with a tagged {@link OrchestratorOutcome}. Errors are logged via
 * {@link OrchestratorDeps.log} and converted into `infra_error` rather
 * than propagated.
 */
export async function runFinalize(
  deps: OrchestratorDeps,
  opts: OrchestratorOptions,
): Promise<OrchestratorOutcome> {
  const log = deps.log ?? ((msg: string) => console.warn(msg));
  // Tenant identity for the runner queue and the landing line, read before the
  // first await: another org can be active later in the run. Without one the
  // local backend is in use, which ignores it.
  const runOrgId = activeOrgIdOrUndefined();
  const finalizeQa =
    deps.beginQa?.({
      project: opts.project,
      runMode: opts.mode ?? 'full',
      automated: opts.triggerSource === 'agent_block',
      signal: opts.signal,
    }) ?? null;
  // §3 decision trace gate. Default ON — one structured `[finalize-trace]`
  // line per phase transition lands in the same sink as error lines (PM2
  // logs in prod) so an operator debugging a "stuck" / "acting funny" run
  // can reconstruct the exact implementation→test→review→push path without
  // a debugger. Read once per run; FINALIZE_TRACE=off (or 0/false) silences.
  const traceEnabled = finalizeTraceEnabled();
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  // The cap is the lesser of the dep-injected budget (tests) and the
  // §13 hard ceiling. `timeout_minutes` in ci.yaml is the pipeline
  // wall-clock cap (jobs/steps) and must NOT narrow this active-time
  // budget — otherwise a 30-minute hang limit parks the fix-dispatch
  // loop after 30 minutes of agent processing.
  const baseBudgetSeconds = Math.min(
    deps.budgetSeconds ?? FINALIZE_BUDGET_SECONDS,
    FINALIZE_BUDGET_HARD_CEILING_SECONDS,
  );
  // Raised only by a QA fix round, which starts a new window.
  let budgetSeconds = baseBudgetSeconds;
  // The kanban-card mirror. Default no-op keeps the existing test deps
  // shape minimal — production injects a real lifecycle bound to
  // (cardId, projectId). See `card-lifecycle.ts`.
  const lifecycle = deps.cardLifecycle ?? NOOP_CARD_LIFECYCLE;
  const runRebase = deps.runRebasePhase ?? runRebasePhase;
  const loadCi = deps.loadCiConfigFromFile ?? loadCiConfigFromFile;
  const runReview = deps.runReviewerDispatch ?? runReviewerDispatch;
  const runJobs = deps.runJobPhase ?? runJobPhase;
  const rawDispatchFix = deps.dispatchFixMessage ?? dispatchFixMessage;
  // A fix turn that dies before finishing is fed back to the session agent
  // and dispatched again instead of failing the run on the first miss.
  const maxFixRedispatches = deps.maxFixRedispatches ?? resolveMaxFixRedispatches();
  const dispatchFix: typeof dispatchFixMessage = (fixDeps, fixOpts) =>
    dispatchFixWithRecovery(rawDispatchFix, fixDeps, fixOpts, {
      maxRedispatches: maxFixRedispatches,
      log,
    });
  const resolveHead = deps.resolveHeadSha ?? defaultResolveHeadSha;
  const resolveUncommitted = deps.resolveUncommittedChanges ?? defaultResolveUncommittedChanges;
  // `transactional` is technically optional on the type so unit tests can
  // omit it (they pass plain in-memory stmts where atomicity is
  // meaningless). Production callers MUST inject `db.transaction(...)`
  // from `better-sqlite3`, otherwise the reviewer-dispatch helper's
  // threads-plus-verdict write loses atomicity and a mid-commit crash
  // can leave dangling threads or an orphaned verdict. We warn once per
  // run (not throw — refusing to run is worse than running non-atomic)
  // so the gap surfaces in logs the first time it bites. `NODE_ENV`
  // gates the warning so the chatter doesn't bleed into the test suite.
  if (!deps.transactional && process.env.NODE_ENV !== 'test') {
    log(
      '[finalize-orchestrator] transactional dep not injected — reviewer ' +
        'thread + verdict writes will NOT be atomic. Wire `db.transaction(...)` ' +
        'from better-sqlite3 at the production call-site.',
    );
  }

  const spawnEnv: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  mergeProjectSecretsSpawnEnv(spawnEnv, {
    projectId: opts.project.id,
    sessionId: opts.sessionId ?? null,
    overwriteExisting: true,
  });
  await mergeFinalizeGitSpawnEnv(spawnEnv, {
    config: deps.config,
    project: opts.project,
    sessionId: opts.sessionId ?? null,
  });

  // Which phases this run executes. `mode` defaults to 'full' (the one
  // Finalize button = rebase + reviewer + checks). Legacy 'checks' / 'review'
  // rows from before the buttons were collapsed, and any automation still
  // targeting a single phase, keep their historical gating.
  const mode: FinalizeRunMode = opts.mode ?? 'full';
  const reviewRequired = mode !== 'checks';
  // What the MODE asks for. The effective per-round `checksRequired` is
  // narrowed from this: a round that resolves no CI config at all runs
  // checks-free (see Phase 2). Recomputed every round so a fix dispatch that
  // commits a ci.yaml re-enables checks on the next pass.
  const checksRequestedByMode = mode !== 'review';
  let checksRequired = checksRequestedByMode;

  // Idempotency: dedup at the (project, branch, head_sha, mode) level
  const idempotencyKey = computeIdempotencyKey({
    projectId: opts.project.id,
    branch: opts.branch,
    headSha: opts.headSha,
    mode,
    attempt: opts.attempt,
  });
  const existing = deps.stmts.getFinalizeRunByIdempotencyKey.get(idempotencyKey) as
    | FinalizeRunRow
    | undefined;
  if (existing) {
    return { kind: 'reused', runId: existing.id, status: existing.status };
  }

  // Open the row + broadcast `finalize_run_created`
  const runId = newId();
  const startedAt = now();
  try {
    deps.stmts.insertFinalizeRun.run(
      runId,
      opts.card.id,
      opts.sessionId ?? null,
      opts.project.id,
      opts.branch,
      opts.headSha,
      idempotencyKey,
      'queued',
      null,
      opts.triggerSource,
      opts.worktreePath ?? null,
      opts.triggeredByUserId,
      opts.authorName,
      opts.authorEmail,
      opts.retryOfRunId ?? null,
      startedAt,
      mode,
    );
  } catch (err) {
    // UNIQUE collision race: another caller raced us between the lookup
    // and the insert. Re-fetch and surface as reused — same outcome the
    // single-caller idempotency path would have produced.
    const racing = deps.stmts.getFinalizeRunByIdempotencyKey.get(idempotencyKey) as
      | FinalizeRunRow
      | undefined;
    if (racing) {
      return { kind: 'reused', runId: racing.id, status: racing.status };
    }
    const msg = err instanceof Error ? err.message : String(err);
    log(`[finalize-orchestrator] insert failed for key=${idempotencyKey}: ${msg}`);
    return {
      kind: 'failed',
      runId,
      status: 'infra_error',
      failureReason: 'container_unavailable',
      detail: `insert finalize_runs failed: ${msg}`,
    };
  }
  try {
    opts.onRunCreated?.(runId);
  } catch (err) {
    log(
      `[finalize-orchestrator] onRunCreated threw for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  deps.broadcast({
    type: 'finalize_run_created',
    run_id: runId,
    card_id: opts.card.id,
    session_id: opts.sessionId ?? null,
    trigger_source: opts.triggerSource,
  });
  // §14 metric: one row per Finalize run that actually started.
  recordRunStarted(
    { stmts: deps.stmts, now, log },
    { projectId: opts.project.id, runId, triggerSource: opts.triggerSource },
  );
  // Mirror the run's start onto the kanban card: move card → In Progress
  // (idempotent if already there) and post the "Finalize started" comment.
  // Idempotency on re-trigger is handled at the row-insert dedup above —
  // a `'reused'` short-circuit never reaches this point, so we don't
  // double-comment when the user clicks Finalize twice against the same
  // head sha.
  lifecycle.onStarted({ runId, triggerSource: opts.triggerSource });

  // §14 fix-dispatch counter — incremented in the attempt loop, sealed
  // into a `finalize_fix_dispatch_count` histogram at the terminal write.
  // Shared across the original attempt and its one infra retry so the
  // metric reflects the whole family's effort, not just attempt 2's.
  const fixDispatchCounter = { value: 0 };
  const fixDispatchesByRun = new Map<string, number>();
  const countFixDispatch = (attemptRunId: string): void => {
    fixDispatchCounter.value += 1;
    fixDispatchesByRun.set(attemptRunId, (fixDispatchesByRun.get(attemptRunId) ?? 0) + 1);
  };

  /**
   * Emit the §14 terminal metric set for a finalize run.
   *
   * Population definition (kept symmetric with `recordRunStarted`):
   *
   * - `finalize_run_completed`, `_active_seconds`, `_wall_seconds`: one
   *   row per **attempt**. So a family that infra-retries logs two of
   *   each — one for the original (status = `infra_error`), one for the
   *   retry (status = whatever it landed on). `recordRunStarted` mirrors
   *   this: one row per attempt-row started, including the retry row.
   *
   * - `finalize_fix_dispatch_count`: emitted **only on the final terminal
   *   of the family** (`isFamilyTerminal = true`). The counter is
   *   cumulative across attempts; emitting it twice would produce two
   *   correlated samples where the second contains the first, skewing
   *   the histogram and the `count(completed) / count(started)`
   *   reconciliation. The single emission carries the family total.
   *
   * Reads the row back so `active_seconds_consumed`, `started_at`, and
   * the live status reflect whatever the terminal write just persisted.
   * Best-effort — caught and logged inside `recordMetric` so a metric
   * DB hiccup never crashes the orchestrator.
   */
  const writeTerminalMetrics = (
    attemptRunId: string,
    statusOverride: string | undefined,
    isFamilyTerminal: boolean,
  ): void => {
    // `statusOverride === undefined` is the `reused` short-circuit signal:
    // the orchestrator never re-counted a reused row at the start, and
    // double-counting at the terminal would skew dashboards. Bail early.
    if (statusOverride === undefined) return;
    let activeSeconds = 0;
    let wallSeconds = 0;
    const status = statusOverride;
    try {
      const row = deps.stmts.getFinalizeRun.get(attemptRunId) as FinalizeRunRow | undefined;
      if (row) {
        activeSeconds = row.active_seconds_consumed ?? 0;
        const endedAt = row.ended_at ?? now();
        wallSeconds = Math.max(0, Math.round((endedAt - row.started_at) / 1000));
      }
    } catch (err) {
      log(
        `[finalize-orchestrator] terminal metrics row read failed for run=${attemptRunId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const metricDeps = { stmts: deps.stmts, now, log };
    recordRunCompleted(
      { ...metricDeps, creditOutcome: makeOutcomeCreditor(deps.stmts, log) },
      {
        projectId: opts.project.id,
        runId: attemptRunId,
        triggerSource: opts.triggerSource,
        fixRoundCount: fixDispatchesByRun.get(attemptRunId) ?? 0,
        memoryWorkspace: opts.project.ahw ?? null,
      },
    );
    // Fire-and-forget: returns at once and never throws into the run.
    requestReflectionForFinalizeRun({
      runId: attemptRunId,
      fixRoundCount: fixDispatchesByRun.get(attemptRunId) ?? 0,
    });
    recordRunActiveSeconds(metricDeps, {
      projectId: opts.project.id,
      runId: attemptRunId,
      activeSeconds,
      status,
    });
    recordRunWallSeconds(metricDeps, {
      projectId: opts.project.id,
      runId: attemptRunId,
      wallSeconds,
      status,
    });
    if (isFamilyTerminal) {
      recordFixDispatchCount(metricDeps, {
        projectId: opts.project.id,
        runId: attemptRunId,
        count: fixDispatchCounter.value,
        status,
      });
    }
  };

  // Attempt driver
  // The body of a single Finalize attempt — phase loop, session
  // resolution, push gate, terminal writes — lives inside this nested
  // closure so the §10 one-auto-retry path can re-invoke it with a
  // fresh `runId` (the retry row's id) without restating the entire
  // state machine. `runId` is shadowed by the parameter — every helper
  // inside resolves to the per-attempt id, never to the outer-scope
  // original.
  //
  // The closure shares `budgetSeconds` with the outer scope by
  // reference so a ci.yaml narrowing inside attempt 1 carries into
  // attempt 2 (per §13: the cap is family-shared and may only LOWER —
  // both attempts see the same monotonically-narrowing cap). The
  // family-total accounting inside `budgetExhausted` ensures the
  // retry's own bills add to the parent's, not start fresh.
  // Parsed ci config each attempt's checks ran with, keyed by run id. An infra
  // retry carries over its parent's passed jobs only when the config is
  // identical: a step whose command changed keeps its step name, so the job
  // runner's own layout check cannot see that. The retry chain runs inside this
  // one call, so the parent's entry is always here when the retry needs it.
  const attemptCiFingerprints = new Map<string, string>();
  /**
   * The flake verdict on each attempt so far, by run id. An attempt that takes
   * over another's results answers for how those came about, and its own rows
   * only say that they passed.
   */
  const flakeGateOfAttempt = new Map<string, () => Promise<FlakeGateResult>>();
  /** The running attempt's QA stage; `driveAttempt` ends it on every way out. */
  let attemptQa: { end: () => Promise<void> } | null = null;
  /** Jobs of the running attempt that started next to its review. */
  let attemptFirstJobs: FirstJobsStage | null = null;
  const stopFirstJobs = async (runId: string): Promise<void> => {
    const stage = attemptFirstJobs;
    attemptFirstJobs = null;
    if (!stage) return;
    await stage.stop();
    skipQueuedInstances(deps.stmts, runId);
  };
  /** The automatic push a parked attempt started; its landing turn lasts as long. */
  let landing: Promise<void> | null = null;
  /** The short round in progress; an infra retry starts from it again. */
  let cleanMergeStart: CleanMergeStart | null = null;
  const driveAttemptInner = async (
    runId: string,
    retryOfRunId: string | null,
    initialSessionId: string | null,
    initialWorktreePath: string | null,
  ): Promise<OrchestratorOutcome> => {
    // Per-attempt decision tracer. Binds the attempt's `runId` + outer
    // `mode` so call-sites only pass the event name and the fields that
    // distinguish that decision. No-op when `traceEnabled` is false.
    const trace = (event: string, fields: Record<string, unknown> = {}): void => {
      if (!traceEnabled) return;
      log(`[finalize-trace] ${formatTraceFields({ event, run: runId, mode, ...fields })}`);
    };

    // Pre-cancel: caller already aborted before we wired anything up.
    if (opts.signal?.aborted) {
      return cancelTerminal(deps, runId, log);
    }

    // Resolve the session if needed
    // The fix-dispatch loop requires a real session to inject messages
    // into; we resolve up-front so a "session was archived" surface
    // produces a clear failure before we burn rebase time. On the retry
    // attempt we inherit the original's resolved session + worktree
    // path so spawnSession is not re-fired (the session owns the
    // worktree per §6).
    let sessionId: string | null = initialSessionId;
    let worktreePath = initialWorktreePath;
    if (!sessionId && deps.spawnSession) {
      try {
        const spawned = await deps.spawnSession({
          card: opts.card,
          project: opts.project,
          triggeredByUserId: opts.triggeredByUserId,
        });
        if (!spawned) {
          return terminate(
            deps,
            runId,
            'infra_error',
            'worktree_create_failed',
            'spawnSession returned null — no session available for fix dispatch',
            log,
          );
        }
        sessionId = spawned.sessionId;
        worktreePath = spawned.worktreePath;
        deps.stmts.updateFinalizeRunSessionId.run(sessionId, runId);
        deps.stmts.updateFinalizeRunWorktreePath.run(worktreePath, runId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return terminate(
          deps,
          runId,
          'infra_error',
          'worktree_create_failed',
          `spawnSession threw: ${msg}`,
          log,
        );
      }
    }

    if (!sessionId) {
      return terminate(
        deps,
        runId,
        'infra_error',
        'worktree_create_failed',
        'card has no session_id and no spawnSession dep wired',
        log,
      );
    }
    if (!worktreePath) {
      return terminate(
        deps,
        runId,
        'infra_error',
        'worktree_create_failed',
        'no worktree_path available for rebase phase',
        log,
      );
    }

    // Resolving the session's worktree fails when its env cannot be reached.
    // Stop before rebasing against a tree we could not resolve.
    try {
      await (deps.acquireSource ?? acquireFinalizeSource)({
        runId,
        sessionId,
        worktreePath,
        branch: opts.branch,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return terminate(
        deps,
        runId,
        'infra_error',
        'worktree_create_failed',
        `could not materialize the session's code for this run: ${msg}`,
        log,
      );
    }

    const qa = finalizeQa?.stageFor({ runId, sessionId, sourcePath: worktreePath }) ?? null;
    let lastQaFollowUp: FinalizeQaFollowUp['kind'] | null = null;
    /** Leave the round's block in the session's timeline. */
    const reportQaRound = (
      stage: FinalizeQaStage,
      result: FinalizeQaRoundResult,
      followUp: FinalizeQaFollowUp,
    ): void => {
      // A project's setup does not change within a run, so say it once.
      if (result.outcome.status === 'skipped' && lastQaFollowUp) return;
      if (reapedUnderUs(deps, runId, log)) return;
      const progress = stage.describeRound(result, followUp);
      if (!progress) return;
      lastQaFollowUp = followUp.kind;
      writeFinalizeQaRoundTimeline(orchestratorTimelineDeps(deps), { sessionId, progress });
    };
    const cancelQaRound = async (
      why: Extract<FinalizeQaFollowUp, { kind: 'cancelled' }>['why'],
    ): Promise<void> => {
      const result = await qa?.endRound();
      if (qa && result) reportQaRound(qa, result, { kind: 'cancelled', why });
    };
    attemptQa = { end: () => cancelQaRound('stopped') };

    writeFinalizeRunStartedTimeline(orchestratorTimelineDeps(deps), {
      sessionId,
      runId,
      triggerSource: opts.triggerSource,
      headSha: opts.headSha,
    });

    trace('attempt_start', {
      session: sessionId,
      worktree: worktreePath,
      head: opts.headSha,
      trigger: opts.triggerSource,
      retryOf: retryOfRunId,
      budgetSeconds,
      reviewRequired,
      checksRequired,
    });

    const ciConfigPath = opts.ciConfigPath ?? `${worktreePath}/${DEFAULT_CI_CONFIG_RELATIVE_PATH}`;

    // Main loop: rebase → parse → review → tasks → combined gate
    // Every fix dispatch re-enters at the top of this loop (§3 loop
    // invariant). We pin `lastReviewerVerdict` and `lastStepStatus` PER
    // ITERATION so a stale signal from a prior pass can never escape into
    // the push gate.
    let loopCount = 0;
    // Consecutive reviewer `changes_requested` verdicts in this run. Reset to 0
    // on an `approved` verdict; when it reaches `maxNonConvergenceRounds` we
    // escalate to a human instead of dispatching another fix (non-convergence).
    let consecutiveChangesRequested = 0;
    const maxNonConvergenceRounds = resolveMaxNonConvergenceRounds();
    // Per-round reviewer findings, accumulated in-memory for the life of this
    // run's fix loop so the fix dispatch can detect a cluster that recurs
    // across rounds and escalate to a root-cause fix. Cleared on an approved
    // verdict (a fresh streak starts after any convergence).
    const reviewClusterHistory: ReviewRoundFindings[] = [];
    // Findings the session agent disputed in its last fix turn, each paired
    // with the finding it contests. The next review pass sees them; a finding
    // upheld after a dispute stops the run as `disputed` for a human. Cleared
    // once a review pass has consumed them.
    let pendingDisputes: ReviewDispute[] = [];
    const rootCauseEscalationRounds = resolveRootCauseEscalationRounds();
    const investigateEveryRounds = resolveInvestigateEveryRounds();
    // Track the last reviewer + step signals so the combined gate doesn't
    // re-read state from the DB (which would race with the live row).
    let lastReviewerOutcome: ReviewerDispatchOutcome | null = null;
    let lastStepOutcome: StepRunResult | null = null;
    let parsedCi: CiConfig | null = null;
    // §6 no-progress guard: the post-rebase HEAD snapshot the PREVIOUS
    // iteration validated against. A fix dispatch can only change the
    // outcome of review/checks by landing a new commit on the feature
    // branch — which moves this snapshot. If a round re-enters the loop
    // after a fix dispatch with the SAME post-rebase HEAD, the fixer
    // produced no new commit on `opts.branch` (it committed to a
    // different branch, or did not commit at all), so re-running review +
    // checks would reproduce the identical verdict forever. We fail fast
    // here instead of spinning to MAX_FIX_DISPATCH_LOOPS and burning the
    // active-time budget. The push-gate `continue` path never reaches
    // this guard with an unchanged HEAD: it only fires when HEAD MOVED,
    // so the next snapshot necessarily differs.
    let prevValidatedHead: string | null = null;
    // `origin/<base>` as of this round's rebase; baseline for the base-drift
    // check at the push gate. Null when the base could not be resolved.
    let baseValidatedAgainst: string | null = null;
    // Why the NEXT round re-entered rebase, when it was a push-gate re-loop
    // (base drifted, or HEAD moved between snapshot and push) rather than a
    // reviewer/checks fix. Set right before the gate's `continue`, consumed +
    // cleared when the next round writes its rebase timeline message so the
    // user sees why a fresh round appeared with no action on their part.
    let pendingReloopReason: FinalizeRebaseReloopReason | null = null;
    // The round base drift sent back to rebase: what it validated, and the ci
    // config its results came from. The next round decides after its rebase
    // what of it still holds. Consumed by exactly one round: any later round (a
    // fix, another reloop) starts from a full review and job set.
    let pendingCarryOver: {
      validated: ValidatedCommit;
      config: CiConfig | null;
      /** Set when only these jobs should run, on a base that merges cleanly. */
      cleanMerge?: CleanMergeStart;
    } | null = null;
    /**
     * The newest commit that was approved and went through the checks, whatever
     * they came to. A commit after it that only adds test data keeps what passed.
     */
    let lastChecked: { validated: ValidatedCommit; config: CiConfig } | null = null;
    /** What the newest first jobs passed, for a later round on the same commit. */
    let firstPassed: { headSha: string; config: string; keys: Set<string> } | null = null;
    /** The stored flake verdict of a parked run this one goes on from. */
    let inheritedFlakeGate: FlakeGateResult | null = null;
    /** Earlier attempts whose results this one took over. */
    const resultsTakenFrom = new Set<string>();
    /** Short clean-merge rounds in a row, those of the run this one goes on from included. */
    let cleanMergeRounds = 0;
    const baseDriftPolicy = resolveBaseDriftPolicy(opts.project.baseDrift);
    const startCleanMergeRound = (start: CleanMergeStart): void => {
      cleanMergeStart = start;
      inheritedFlakeGate = start.flakeGate ?? inheritedFlakeGate;
      pendingCarryOver = { validated: start.validated, config: start.config, cleanMerge: start };
      pendingReloopReason = 'clean_merge_check';
    };
    // Dynamic test selection. Within a run the selection only grows across
    // fix rounds; a base-drift re-loop recomputes it against the new base.
    const testSelectionPolicy = resolveTestSelectionPolicy(opts.project.testSelection);
    let lastTestSelection: TestSelection | null = null;
    // §6 no-progress reruns: how many same-SHA reruns we've already spent this
    // streak. Reset to 0 whenever HEAD advances (a real commit landed). Bounds
    // the relaxed fix_no_progress path so a stuck run can't livelock.
    const maxSameShaReruns = resolveMaxSameShaReruns();
    let sameShaRerunsUsed = 0;
    // §6 no-progress nudges: how many times we've fed the `fix_no_progress`
    // diagnostic back to the session this streak (dirty → commit your changes;
    // clean → check for a wrong-branch commit). Reset to 0 whenever HEAD
    // advances (the nudge worked, or a real commit landed). Bounds the recovery
    // path so a session that never makes progress still terminates.
    const maxNoProgressNudges = resolveMaxNoProgressNudges();
    let noProgressNudgesUsed = 0;
    // HEAD at which an unparseable committed ci.yaml was handed to the session
    // to fix. If the next round still fails to parse at the same HEAD, the
    // agent made no commit and the run ends as ci_config_invalid.
    let ciConfigFixDispatchedAt: string | null = null;
    // CI step timeouts retried this run (not reset by commits: a step that
    // keeps hanging across fixes should still park eventually). The pending
    // flag lets the timeout's own same-commit rerun skip the flaky-rerun
    // budget, so an earlier flake retry can't turn the timeout retry into a
    // `fix_no_progress` terminal.
    const maxStepTimeoutRetries = resolveMaxStepTimeoutRetries();
    let stepTimeoutRetriesUsed = 0;
    let pendingTimeoutRerun = false;
    // Flake gate (fail-closed): set to false the moment any round's per-round
    // job-attempt history fails to persist. Without complete history, the
    // classifier can't tell a real fix from a laundered flake, so the gate must
    // block automation rather than read clean. Only flips false, never back.
    let attemptHistoryPersisted = true;
    // Whether the jobs (tasks) phase actually ran at least once this run.
    // Drives `expectAttempts`: a run that ran jobs MUST have history, so its
    // absence fails the gate closed; a review-only run never ran jobs and has
    // nothing to classify.
    let ranJobs = false;
    // Intra-phase recovered flakes accumulated across every round: a shard that
    // failed a genuine test then passed on a same-commit `retries:` rerun. These
    // never appear as a failed row in the per-round attempt history (the retry
    // overwrote the job state to `passed`), so we fold them into the flake gate
    // at the push step — a red→green config retry must not launder to auto-push.
    // Keyed by "jobId matrixKey"; the highest observed failure count wins.
    const intraPhaseFlakeRecovered = new Map<string, FlakeRecoveredInstance>();
    const noteRecoveredFlakes = (instances: FlakeRecoveredInstance[]): void => {
      for (const inst of instances) {
        const key = `${inst.jobId} ${inst.matrixKey}`;
        const prev = intraPhaseFlakeRecovered.get(key);
        if (!prev || inst.failureCount > prev.failureCount) {
          intraPhaseFlakeRecovered.set(key, inst);
        }
      }
    };
    /** Verdict on this attempt's history and on that of every result it took over. */
    const classifyFlakes = async (): Promise<FlakeGateResult> => {
      let gate: FlakeGateResult;
      try {
        gate = await classifyRunFlakeRecovery(
          { stmts: deps.stmts, log },
          {
            runId,
            worktreePath,
            env: spawnEnv,
            config: parsedCi,
            expectAttempts: ranJobs,
            attemptsPersisted: attemptHistoryPersisted,
          },
        );
        for (const source of resultsTakenFrom) {
          const theirs = await flakeGateOfAttempt.get(source)?.();
          if (theirs) gate = withInheritedGate(gate, theirs);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[finalize-orchestrator] flake-recovery classification threw run=${runId}: ${msg}`);
        gate = blockedGateResult(`flake classification threw: ${msg}`);
      }
      return withInheritedGate(gate, inheritedFlakeGate);
    };
    flakeGateOfAttempt.set(runId, async () => {
      const gate = await classifyFlakes();
      return retryRecoveryBlocksAutoPush(spawnEnv)
        ? withIntraPhaseFlakeRecovered(gate, [...intraPhaseFlakeRecovered.values()])
        : gate;
    });

    // Map a settled fix-dispatch outcome to a terminal orchestrator result, or
    // `null` when the session ended its turn cleanly and the loop should
    // re-enter. Shared by the Phase 6 dispatch and the §6 no-progress nudge so
    // both handle stall / cancel / spawn-failure identically.
    const settleFixDispatchOutcome = (fix: FixDispatchResult): OrchestratorOutcome | null => {
      if (fix.outcome === 'stalled_no_response') {
        lifecycle.onStalled({ runId });
        recordStalledNoResponse(
          { stmts: deps.stmts, now, log },
          { projectId: opts.project.id, runId },
        );
        return { kind: 'stalled', runId };
      }
      if (fix.outcome === 'cancelled') {
        return cancelTerminal(deps, runId, log);
      }
      if (fix.outcome === 'spawn_failed' && fix.engineError) {
        return terminate(
          deps,
          runId,
          'failed',
          'fix_engine_error',
          cleanUsageErrorText(fix.engineError.text),
          log,
        );
      }
      if (fix.outcome === 'spawn_failed') {
        return terminate(
          deps,
          runId,
          'failed',
          'dispatch_failure',
          fix.terminationReason
            ? `fix turn stopped (${fix.terminationReason}) and was not resumed`
            : 'agent CLI spawn failed during fix dispatch',
          log,
        );
      }
      return null; // turn_ended — re-enter the loop.
    };

    // Rounds that ended in a QA fix turn. They have their own cap, so they do
    // not count toward the limits on review and CI rounds.
    let qaFixRounds = 0;

    // Every fix turn goes through here. Counted before the await, so one that
    // is cancelled or throws still counts.
    const sendFixTurn = async (
      message: Pick<FixDispatchOptions, 'trigger' | 'bodyOverride' | 'parkOnStall'>,
    ): Promise<FixDispatchResult> => {
      // Finished runs go ahead of one that has to be fixed first.
      releaseLandingTurn(runId);
      countFixDispatch(runId);
      const result = await dispatchFix(
        {
          stmts: deps.stmts,
          broadcast: deps.broadcast,
          turnEnd: deps.turnEnd,
          spawnFixTurn: deps.spawnFixTurn,
        },
        {
          runId,
          sessionId,
          projectId: opts.project.id,
          cardId: opts.card.id,
          triggerSource: opts.triggerSource,
          cardTitle: opts.card.title,
          notifyAfterMs: opts.stallNotifyAfterMs,
          stallAfterMs: opts.stallAfterMs,
          signal: opts.signal,
          ...message,
        },
      );
      // The dispatch bills its entry charge and the turn-end hook the turn.
      broadcastActiveSeconds(deps, runId);
      // An engine that died after the fix was committed left work to validate.
      if (
        result.engineError &&
        prevValidatedHead !== null &&
        (await headMovedFrom(prevValidatedHead))
      ) {
        return { ...result, outcome: 'turn_ended' };
      }
      return result;
    };

    /** Never throws: without the findings the request still says what QA needs. */
    const openFindingsForQaFix = async (
      headSha: string,
      testDataOnly: boolean,
    ): Promise<Pick<FixDispatchTrigger, 'openFindings'>> => {
      try {
        const openFindings = await deps.listQaFixOpenFindings?.({
          reviewRunId: reviewRunIdFor(deps, sessionId, mode, runId),
          worktreePath,
          headSha,
          env: spawnEnv,
          testDataOnly,
        });
        return openFindings?.length ? { openFindings } : {};
      } catch (err) {
        log(
          `[finalize-orchestrator] reading open findings failed for run=${runId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return {};
      }
    };

    /**
     * Ask the session for the test data the QA cases lack while the checks of
     * the same commit run. `settle` stops asking and waits for a turn that is
     * under way: the round is judged on the HEAD it leaves behind. Resolves to
     * whether one was sent. Nothing depends on how it ended, since QA finds out
     * itself which cases it can test.
     */
    const askForTestDataDuringChecks = (round: number): { settle: () => Promise<boolean> } => {
      let turn: Promise<void> | null = null;
      let checksDone = false;
      const failed = (err: unknown): void =>
        log(
          `[finalize-orchestrator] asking for QA test data failed for run=${runId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      void qa
        ?.missingData()
        .then((testData) => {
          if (!testData || checksDone || opts.signal?.aborted) return;
          trace('qa_test_data', { round, decision: 'ask', cases: testData.cases.length });
          turn = sendFixTurn({ trigger: { testData }, parkOnStall: false })
            .then((fix) => trace('qa_test_data', { round, decision: 'settled', ...fix }))
            .catch(failed);
        })
        .catch(failed);
      return {
        settle: async () => {
          checksDone = true;
          await turn;
          return turn !== null;
        },
      };
    };

    /**
     * Act on a QA round before the push gate. `retry` re-enters the loop,
     * `proceed` goes on to the gate with the outcome as it is, `end` is a
     * terminal.
     *
     * A fix turn that disputes findings and makes no commit is tested again
     * right here: review and CI passed on this commit already. That is one more
     * test per fix round, so the cap on fix rounds bounds it.
     *
     * In advisory mode only a person can end the run here: whatever becomes of
     * the fix turn, a commit it did not change is still good to push. The same
     * goes for a round where only test data was missing: no fault was found, so
     * in required mode the commit parks with automation held back.
     */
    const handleQaResult = async (
      stage: FinalizeQaStage,
      firstRound: FinalizeQaRoundResult,
      validated: Parameters<typeof roundIsStale>[1],
    ): Promise<
      | { next: 'retry' }
      | { next: 'proceed'; result: FinalizeQaRoundResult }
      | { next: 'end'; outcome: OrchestratorOutcome }
    > => {
      let round = firstRound;
      for (;;) {
        const step = await answerQaRound(stage, round, validated.headSha);
        if (step.next !== 'retest') return step;
        if (await roundIsStale(resolveHead, validated, baseDriftPolicy)) return { next: 'retry' };
        const stopped = await holdForDiskSpace();
        if (stopped) return { next: 'end', outcome: stopped };
        const { headSha, baseSha } = validated;
        stage.startRound({ round: loopCount, headSha, baseSha });
        round = await stage.finishRound(() =>
          setPhase(deps, runId, sessionId, 'qa', 'running', log),
        );
        trace('qa', {
          round: loopCount,
          retest: true,
          status: round.outcome.status,
          reason: round.outcome.reasonCode,
          qaRun: round.outcome.qaRunId,
        });
        if (opts.signal?.aborted) {
          reportQaRound(stage, round, { kind: 'cancelled', why: 'stopped' });
          return { next: 'end', outcome: cancelTerminal(deps, runId, log) };
        }
        // A commit that landed meanwhile has had neither review nor CI.
        if (await headMovedFrom(headSha)) {
          reportQaRound(stage, round, { kind: 'superseded' });
          pendingReloopReason = 'head_sha_moved';
          return { next: 'retry' };
        }
      }
    };

    /** Waits for room to bundle the worktree. A terminal when the run ends here, else null. */
    const holdForDiskSpace = async (): Promise<OrchestratorOutcome | null> => {
      if (!deps.waitForDiskSpace) return null;
      let result: DiskWaitResult;
      try {
        result = await deps.waitForDiskSpace({
          runId,
          sessionId,
          worktreePath,
          signal: opts.signal,
          onWait: () => {
            trace('disk_wait', { round: loopCount });
            // Idle fleet machines cost money; the checks reserve theirs again.
            releaseFleetPrewarm(runId);
          },
        });
      } catch (err) {
        // Not knowing is no reason to hold a run. A write that fails says so itself.
        log(
          `[finalize-orchestrator] disk space check failed for run=${runId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return null;
      }
      if (result.outcome === 'aborted') return cancelTerminal(deps, runId, log);
      if (result.outcome === 'ready') return null;
      return terminate(deps, runId, 'infra_error', 'disk_full_timeout', result.detail, log);
    };

    /** True as well when HEAD cannot be read: the next round finds out why. */
    const headMovedFrom = async (sha: string): Promise<boolean> => {
      try {
        return (await resolveHead(worktreePath, spawnEnv)) !== sha;
      } catch {
        return true;
      }
    };

    /** `handleQaResult` for one test. `retest`: the fix turn only disputed. */
    const answerQaRound = async (
      stage: FinalizeQaStage,
      round: FinalizeQaRoundResult,
      validatedHead: string,
    ): Promise<
      | { next: 'retry' }
      | { next: 'retest' }
      | { next: 'proceed'; result: FinalizeQaRoundResult }
      | { next: 'end'; outcome: OrchestratorOutcome }
    > => {
      const plan = stage.planFix(round);
      reportQaRound(
        stage,
        round,
        plan.kind === 'dispatch'
          ? {
              kind: 'fix',
              fixRound: plan.findings.fixRound,
              maxFixRounds: plan.findings.maxFixRounds,
              ...(plan.findings.testData ? { testData: true } : {}),
            }
          : { kind: plan.kind },
      );
      if (plan.kind === 'none') return { next: 'proceed', result: round };
      const advisory = finalizeQa?.mode === 'advisory';
      if (plan.kind === 'disputed') {
        trace('terminal', { result: QA_DISPUTED_REASON, round: loopCount });
        return { next: 'end', outcome: stopForDisputedQa(deps, runId, sessionId, round, log) };
      }
      if (plan.kind === 'exhausted') {
        trace('qa_fix', { round: loopCount, decision: 'exhausted' });
        if (advisory) return { next: 'proceed', result: round };
        writeQaOutcomeTimeline(deps, sessionId, runId, round, true);
        const detail = round.outcome.reason ?? 'QA failed';
        return { next: 'end', outcome: terminate(deps, runId, 'failed', 'qa_failed', detail, log) };
      }

      const { result } = plan;
      const mayGoOn = advisory || round.outcome.status !== 'failed';
      qaFixRounds += 1;
      trace('qa_fix', { round: loopCount, decision: 'dispatch', fixRound: qaFixRounds });
      let message: Parameters<typeof sendFixTurn>[0] = {
        trigger: {
          ...buildFixTrigger(deps, runId, null, null, log, undefined, plan.findings),
          ...(await openFindingsForQaFix(validatedHead, asksOnlyForTestData(plan.findings))),
        },
      };
      let disputes = 0;
      for (;;) {
        let fix: FixDispatchResult | null = null;
        try {
          fix = await sendFixTurn({ ...message, parkOnStall: !mayGoOn });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`[finalize-orchestrator] QA fix dispatch threw for run=${runId}: ${msg}`);
          if (!mayGoOn) {
            const detail = `QA fix dispatch threw: ${msg}`;
            return {
              next: 'end',
              outcome: terminate(deps, runId, 'infra_error', thrownFailureReason(err), detail, log),
            };
          }
        }
        trace('qa_fix', {
          round: loopCount,
          decision: 'settled',
          outcome: fix?.outcome ?? 'threw',
        });
        if (opts.signal?.aborted) {
          return { next: 'end', outcome: cancelTerminal(deps, runId, log) };
        }
        // Stopping the turn itself is a person's decision too, unlike a turn
        // that died or never started.
        const stoppedByPerson =
          fix?.outcome === 'spawn_failed' && !isRecoverableFixTurnFailure(fix);
        if (fix && (!mayGoOn || stoppedByPerson)) {
          const settled = settleFixDispatchOutcome(fix);
          if (settled) return { next: 'end', outcome: settled };
        }
        // Every earlier phase had passed, so what is left of the budget says
        // nothing about the new commit. The number of QA fix rounds is capped.
        budgetSeconds = getRunFamilyActiveSeconds(deps.stmts, runId) + baseBudgetSeconds;
        if (fix?.outcome === 'turn_ended') {
          disputes += stage.recordDisputes(readFixTurnReply(deps, sessionId, fix.messageId, log));
          if (disputes > 0) trace('qa_dispute', { round: loopCount, raised: disputes });
        }
        // A required failure with neither a commit nor a dispute is up to the
        // no-progress guard.
        if (!mayGoOn && disputes === 0) return { next: 'retry' };
        if (await headMovedFrom(validatedHead)) return { next: 'retry' };
        const uncommitted =
          fix?.outcome === 'turn_ended' && noProgressNudgesUsed < maxNoProgressNudges
            ? await resolveUncommitted(worktreePath, spawnEnv).catch(() => null)
            : null;
        if (!uncommitted?.dirty) {
          return disputes > 0 ? { next: 'retest' } : { next: 'proceed', result };
        }
        noProgressNudgesUsed += 1;
        message = {
          trigger: {},
          bodyOverride: buildNoProgressNudgeBody(opts.branch, true, uncommitted.summary, false),
        };
      }
    };

    // A committed `.agent-hub/ci.yaml` wins if present (even when broken: an
    // explicit committed config must fail, not fall through); otherwise fall
    // back to a server-stored config (personal override first, then the
    // project-scoped shared config). See `ci-config-source.ts`.
    const resolveCi = () =>
      resolveCiConfig(
        {
          loadCommitted: loadCi,
          readServerConfig: (scope) =>
            getServerCiConfig(
              deps.stmts,
              opts.project.id,
              scope === 'personal' ? opts.triggeredByUserId : null,
            )?.yaml_text ?? null,
        },
        { committedPath: ciConfigPath, hasUser: Boolean(opts.triggeredByUserId) },
      );

    if (retryOfRunId) {
      if (cleanMergeStart) startCleanMergeRound(cleanMergeStart);
    } else if (opts.continueRunId) {
      const start = await continueParkedRun(deps, {
        runId: opts.continueRunId,
        headSha: opts.headSha,
        worktreePath,
        baseBranch: opts.baseBranch,
        policy: baseDriftPolicy,
        loadConfig: async () => (await resolveCi()).parseResult,
        env: spawnEnv,
        onWarn: (message) => log(`[finalize-orchestrator] run=${runId}: ${message}`),
      });
      trace('clean_merge', { decision: start ? 'continue' : 'full_run', from: opts.continueRunId });
      if (start) startCleanMergeRound(start);
    }

    while (loopCount < MAX_FIX_DISPATCH_LOOPS + qaFixRounds) {
      loopCount += 1;
      const roundCarryOver = pendingCarryOver as typeof pendingCarryOver;
      pendingCarryOver = null;
      const cleanMerge = roundCarryOver?.cleanMerge ?? null;
      cleanMergeRounds = cleanMerge?.round ?? 0;
      cleanMergeStart = cleanMerge;
      if (pendingReloopReason === 'base_branch_moved') lastTestSelection = null;
      // This round's rebase timeline message, so a confirmed job reuse can be
      // written onto it once the round's ci config is known.
      let roundRebaseMessage: { id: string; args: FinalizeRebaseResultArgs } | null = null;

      try {
        deps.stmts.updateFinalizeRunLoopRound.run(loopCount, runId);
      } catch (err) {
        log(
          `[finalize-orchestrator] loop_round write failed for run=${runId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      trace('loop_enter', { round: loopCount });

      if (opts.signal?.aborted) {
        trace('cancelled', { round: loopCount, at: 'loop_top' });
        return cancelTerminal(deps, runId, log);
      }
      if (sessionId && deps.waitForBackgroundShells) {
        let waitResult: 'ready' | 'timed_out' | 'aborted' = 'ready';
        try {
          waitResult = await deps.waitForBackgroundShells({
            sessionId,
            signal: opts.signal,
          });
        } catch (err) {
          log(
            `[finalize-orchestrator] waitForBackgroundShells threw run=${runId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        if (waitResult === 'aborted' || opts.signal?.aborted) {
          trace('cancelled', { round: loopCount, at: 'bg_shell_wait' });
          return cancelTerminal(deps, runId, log);
        }
      }
      if (budgetExhausted(deps, runId, budgetSeconds, log)) {
        trace('timeout', { round: loopCount, at: 'loop_top', budgetSeconds });
        return timeoutTerminal(deps, runId, opts, sessionId, budgetSeconds, lastStepOutcome, log);
      }

      // Phase 1: rebase
      let rebaseOutcome: RebasePhaseOutcome;
      try {
        rebaseOutcome = await runRebase(
          {
            stmts: deps.stmts,
            broadcast: deps.broadcast,
            dispatchAndWaitForTurnEnd: deps.dispatchAndWaitForTurnEnd,
            budgetSeconds: budgetSeconds,
          },
          {
            runId,
            worktreePath,
            baseBranch: opts.baseBranch,
            featureBranch: opts.branch,
            env: spawnEnv,
            card: opts.card,
            project: opts.project,
          },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return terminate(
          deps,
          runId,
          'infra_error',
          thrownFailureReason(err),
          `rebase phase threw: ${msg}`,
          log,
        );
      }
      // Emit active-seconds tick after rebase (success or fail) so
      // subscribers see the running total. The rebase phase wrote the DB
      // directly; we read back + broadcast.
      broadcastActiveSeconds(deps, runId);
      // Stop pressed during the rebase (including a conflict-fix turn): the run
      // ends cancelled, not as a rebase failure.
      if (opts.signal?.aborted) {
        trace('cancelled', { round: loopCount, at: 'rebase' });
        return cancelTerminal(deps, runId, log);
      }
      if (rebaseOutcome.kind === 'failed') {
        trace('rebase', {
          round: loopCount,
          result: 'failed',
          failureReason: rebaseOutcome.failureReason,
        });
        writeFinalizeRebaseResultTimeline(orchestratorTimelineDeps(deps), {
          sessionId,
          runId,
          round: loopCount,
          ok: false,
          detail: rebaseOutcome.detail,
        });
        // Mirror the rebase failure onto the card BEFORE we propagate the
        // failure — `outcomeFromFailed` writes the terminal broadcasts but
        // does not touch the card surface. Only on first iteration to
        // avoid spamming on a fix-dispatch-loop rebase that later fails.
        if (loopCount === 1) {
          lifecycle.onRebaseAborted({ runId, detail: rebaseOutcome.detail });
        }
        // §13: a rebase that fails on `failure_reason = 'timeout'` should
        // surface with the timeout-class behavior (session message with the
        // last attempt output tail). `outcomeFromFailed` already maps the
        // status to `timed_out`; we additionally post the dispatch message.
        if (rebaseOutcome.failureReason === 'timeout') {
          postBudgetTimeoutMessageIfPossible(
            deps,
            runId,
            opts,
            sessionId,
            budgetSeconds,
            lastStepOutcome,
            log,
          );
        }
        return outcomeFromFailed(
          deps,
          runId,
          rebaseOutcome.failureReason,
          rebaseOutcome.detail,
          log,
        );
      }
      if (rebaseOutcome.rebaseKind === 'skipped') {
        trace('rebase', { round: loopCount, result: 'skipped' });
        // Skipped rebases mean we cannot guarantee we're on top of origin/<base>.
        // The rebase phase already wrote `success` to its return value, but the
        // push gate would refuse anyway, so we surface this as failed early
        // with a clear failure_reason.
        if (loopCount === 1) {
          lifecycle.onRebaseAborted({
            runId,
            detail: 'rebase skipped — base branch unavailable or unsafe',
          });
        }
        writeFinalizeRebaseResultTimeline(orchestratorTimelineDeps(deps), {
          sessionId,
          runId,
          round: loopCount,
          ok: false,
          detail: 'rebase skipped — base branch unavailable or unsafe',
        });
        return terminate(
          deps,
          runId,
          'failed',
          'rebase_aborted',
          'rebase skipped — base branch unavailable or unsafe',
          log,
        );
      }
      // First-iteration rebase succeeded. Mirror "clean" vs "conflict
      // dispatched to session" onto the card. We split on
      // `conflictsDispatchedCount` rather than `requiredFix` so the
      // trivial-auto-resolve case (whitespace / lockfile fixups, no
      // session interaction) stays silent — the user does not need to act
      // on it. Subsequent rebase iterations stay silent to keep the
      // comment timeline readable.
      if (loopCount === 1) {
        const dispatched = rebaseOutcome.conflictsDispatchedCount ?? 0;
        if (dispatched > 0) {
          lifecycle.onRebaseConflictDispatched({ runId });
        } else {
          lifecycle.onRebaseClean({ runId });
        }
      }

      // Snapshot the post-rebase HEAD. Everything from here through the
      // push gate is "validation against this specific sha"; the push gate
      // refuses when HEAD differs from this snapshot at push time (§9).
      //
      // Why AFTER rebase, not before: rebase may rewrite the feature
      // branch's commits onto `origin/<base>` and thereby change every
      // local SHA. Capturing pre-rebase would always refuse on the first
      // pass when the upstream actually moved. The snapshot must reflect
      // the tree the reviewer and step runner saw.
      let headValidatedAgainst: string;
      try {
        headValidatedAgainst = await resolveHead(worktreePath, spawnEnv);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return terminate(
          deps,
          runId,
          'infra_error',
          thrownFailureReason(err),
          `resolveHeadSha (post-rebase snapshot) threw: ${msg}`,
          log,
        );
      }

      trace('rebase', {
        round: loopCount,
        result: 'ok',
        conflictsDispatched: rebaseOutcome.conflictsDispatchedCount ?? 0,
        head: headValidatedAgainst,
      });

      // Baseline for the base-drift check: the base commit this round's
      // review + steps actually sit on, derived as the merge base of the
      // post-rebase HEAD and the base ref (NOT the base tip, which may have
      // advanced since the rebase ran). Best-effort — an unresolvable base
      // leaves the column null and the drift check fails open.
      baseValidatedAgainst = await resolveBaseSha({
        worktreePath,
        baseBranch: opts.baseBranch,
        headSha: headValidatedAgainst,
        env: spawnEnv,
        onWarn: (message) =>
          log(`[finalize-orchestrator] base baseline degraded for run=${runId}: ${message}`),
      });
      try {
        deps.stmts.updateFinalizeRunValidatedBaseSha?.run(baseValidatedAgainst, runId);
        deps.stmts.updateFinalizeRunCleanMergeRounds?.run(cleanMergeRounds, runId);
      } catch (err) {
        log(
          `[finalize-orchestrator] validated_base_sha write failed for run=${runId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      // Runs waiting behind this one are judged against what it lands now.
      if (baseValidatedAgainst && inLandingLine(runId)) {
        const paths = await branchChangedPaths({
          worktreePath,
          baseSha: baseValidatedAgainst,
          headSha: headValidatedAgainst,
          env: spawnEnv,
        });
        if (paths) {
          updateLandingChange(runId, {
            worktreePath,
            baseSha: baseValidatedAgainst,
            headSha: headValidatedAgainst,
            paths,
          });
        }
      }

      const carryOver =
        roundCarryOver && baseValidatedAgainst
          ? await judgeCarryOver({
              worktreePath,
              env: spawnEnv,
              policy: baseDriftPolicy,
              before: roundCarryOver.validated,
              now: { baseSha: baseValidatedAgainst, headSha: headValidatedAgainst },
              ...(cleanMerge ? { cleanMergeJobs: cleanMerge.jobs } : {}),
              onWarn: (message) => log(`[finalize-orchestrator] run=${runId}: ${message}`),
            })
          : null;
      const checkedBefore = lastChecked as typeof lastChecked;
      const testDataRound =
        checkedBefore && baseValidatedAgainst && !cleanMerge && carryOver?.kind !== 'judged'
          ? await judgeTestDataCommit({
              worktreePath,
              env: spawnEnv,
              policy: baseDriftPolicy,
              before: checkedBefore.validated,
              config: checkedBefore.config,
              now: { baseSha: baseValidatedAgainst, headSha: headValidatedAgainst },
              onWarn: (message) => log(`[finalize-orchestrator] run=${runId}: ${message}`),
            })
          : null;
      const carryAction =
        testDataRound?.action ?? (carryOver?.kind === 'judged' ? carryOver.action : null);
      const roundJobReuse =
        carryAction?.kind === 'rerun_fast'
          ? collectJobReuse(
              deps.stmts,
              cleanMerge?.runId ?? runId,
              carryAction.keeps,
              (testDataRound ? checkedBefore : roundCarryOver)?.config ?? null,
              testDataRound !== null,
            )
          : null;
      /**
       * Set when this round only runs the short jobs, on what was validated plus
       * what landed. They run whether or not any other result could be kept.
       */
      const cleanMergeRound =
        cleanMerge && carryAction?.kind === 'rerun_fast'
          ? { runs: (jobId: string) => !carryAction.keeps(jobId) }
          : null;
      // Why the `fast` policy re-runs every job anyway. Without it the timeline
      // reads as if the kept jobs were ignored.
      let fullRerunNote: string | null = null;
      if (testDataRound) fullRerunNote = null;
      else if (carryOver?.kind === 'nothing') fullRerunNote = carryOver.fastFallbackNote;
      else if (carryAction?.kind === 'rerun_full') {
        fullRerunNote = carryAction.fastFallbackNote ?? null;
      } else if (carryAction?.kind === 'rerun_fast' && !roundJobReuse && !cleanMerge) {
        fullRerunNote = rerunNote(
          baseDriftPolicy,
          'none of the kept jobs passed in the previous round',
        );
      }
      // Anything people said on the findings since the approval needs a
      // reviewer again.
      const humanFeedback = readFindingFeedback(deps, runId, sessionId, log);
      const previousReview = (lastReviewerOutcome ??
        cleanMerge?.review ??
        null) as ReviewerDispatchOutcome | null;
      const standingApproval: ReviewerDispatchOutcome | null =
        reviewRequired &&
        !testDataRound &&
        carryAction?.kind === 'rerun_fast' &&
        previousReview?.kind === 'success' &&
        previousReview.verdict === 'approved' &&
        pendingDisputes.length === 0 &&
        !hasFindingFeedback(humanFeedback)
          ? previousReview
          : null;
      if (carryOver || testDataRound) {
        trace('carry_over', {
          round: loopCount,
          ...(testDataRound ? { testData: testDataRound.review.changedFiles } : {}),
          ...(carryAction ? { action: carryAction.kind } : {}),
          ...(carryAction?.kind === 'rerun_full' ? { rerunReason: carryAction.reason } : {}),
          jobs: roundJobReuse ? describeReusedJobs(roundJobReuse.keys, roundJobReuse.config) : [],
          approval: standingApproval !== null,
        });
      }

      const rebaseArgs: FinalizeRebaseResultArgs = {
        sessionId,
        runId,
        round: loopCount,
        ok: true,
        conflict: (rebaseOutcome.conflictsDispatchedCount ?? 0) > 0,
        headSha: headValidatedAgainst,
        reloopReason: testDataRound ? 'test_data_only' : pendingReloopReason,
        fullRerunNote,
        approvalKept: standingApproval !== null,
      };
      const rebaseMessageId = writeFinalizeRebaseResultTimeline(
        orchestratorTimelineDeps(deps),
        rebaseArgs,
      );
      if (rebaseMessageId) roundRebaseMessage = { id: rebaseMessageId, args: rebaseArgs };
      // Consumed by this round's rebase message; clear so a later fix-driven
      // round is not mislabeled as a push-gate re-loop.
      pendingReloopReason = null;

      // No-progress guard (§6)
      // If we re-entered the loop after a fix dispatch but the post-rebase
      // HEAD did not advance, the fixer landed no new commit on the
      // feature branch. Re-running review + checks would reproduce the
      // identical failure every round until the backstop / budget trips.
      // Fail fast with a dedicated, non-retryable reason that names the
      // branch so the operator can see the fixer committed to the wrong
      // branch (or not at all).
      const timeoutRerun = pendingTimeoutRerun;
      pendingTimeoutRerun = false;
      // What people said on the findings since the last pass. Their disputes
      // join the agent's; a pass that does not run leaves them for the next.
      const passDisputes = mergeDisputes(pendingDisputes, humanFeedback.disputes);
      if (
        prevValidatedHead !== null &&
        headValidatedAgainst === prevValidatedHead &&
        passDisputes.length > 0
      ) {
        // A dispute is the agent's answer to the review, not a missing
        // commit: re-review at the same HEAD without spending the no-progress
        // budget. Bounded: the next pass either accepts every dispute or
        // stops the run as `disputed`.
        trace('same_sha_rerun', {
          round: loopCount,
          reason: 'review_dispute',
          disputes: passDisputes.length,
          head: headValidatedAgainst,
        });
        log(
          `[finalize-orchestrator] no code change at ${headValidatedAgainst} but ` +
            `${passDisputes.length} disputed finding(s) — re-reviewing for run=${runId}`,
        );
      } else if (prevValidatedHead !== null && headValidatedAgainst === prevValidatedHead) {
        // HEAD did not advance since the previous round — no code change. Give a
        // transient/flaky failure a bounded number of same-SHA reruns before
        // giving up, then terminate to avoid livelocking on a genuine red.
        if (timeoutRerun) {
          // The previous round timed out and the investigation turn found
          // nothing to commit: re-run the checks as the timeout retry.
          trace('same_sha_rerun', {
            round: loopCount,
            reason: 'step_timeout',
            head: headValidatedAgainst,
          });
          log(
            `[finalize-orchestrator] no code change after step-timeout investigation at ` +
              `${headValidatedAgainst} — re-running checks for run=${runId}`,
          );
        } else if (sameShaRerunsUsed < maxSameShaReruns) {
          sameShaRerunsUsed += 1;
          trace('same_sha_rerun', {
            round: loopCount,
            used: sameShaRerunsUsed,
            max: maxSameShaReruns,
            head: headValidatedAgainst,
          });
          log(
            `[finalize-orchestrator] no code change since last round at ${headValidatedAgainst} — ` +
              `rerun ${sameShaRerunsUsed}/${maxSameShaReruns} (flaky/transient retry) for run=${runId}`,
          );
          // fall through to re-run checks at the same HEAD.
        } else if (noProgressNudgesUsed < maxNoProgressNudges) {
          // Reruns exhausted, but we still have a nudge budget. Rather than
          // dead-end at `fix_no_progress`, feed the diagnostic back to the
          // session as one more fix turn so it can repair the state. The
          // worktree tells us which repair to ask for:
          //   - dirty  → the session left its work uncommitted (edited or added
          //     files but never `git commit`, often while waiting on a
          //     background test run); ask it to commit those files.
          //   - clean  → no uncommitted work and no new commit on this branch,
          //     so the fix produced nothing OR landed on a different branch;
          //     ask it to check for a stray commit and re-create it here.
          // Best-effort probe: a probe error is not a reason to crash the run —
          // treat it as clean and send the (generic) clean-worktree nudge.
          let uncommitted: { dirty: boolean; summary: string[] } = { dirty: false, summary: [] };
          try {
            uncommitted = await resolveUncommitted(worktreePath, spawnEnv);
          } catch (err) {
            log(
              `[finalize-orchestrator] uncommitted-changes probe threw for run=${runId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          noProgressNudgesUsed += 1;
          trace('no_progress_nudge', {
            round: loopCount,
            used: noProgressNudgesUsed,
            max: maxNoProgressNudges,
            head: headValidatedAgainst,
            dirty: uncommitted.dirty,
            files: uncommitted.summary.length,
          });
          log(
            `[finalize-orchestrator] HEAD unchanged at ${headValidatedAgainst} ` +
              `(${uncommitted.dirty ? 'worktree dirty' : 'worktree clean'}) — nudging session ` +
              `${noProgressNudgesUsed}/${maxNoProgressNudges} for run=${runId}`,
          );
          let nudge: FixDispatchResult;
          try {
            nudge = await sendFixTurn({
              trigger: {},
              bodyOverride: buildNoProgressNudgeBody(
                opts.branch,
                uncommitted.dirty,
                uncommitted.summary,
              ),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return terminate(
              deps,
              runId,
              'infra_error',
              thrownFailureReason(err),
              `no-progress nudge dispatch threw: ${msg}`,
              log,
            );
          }
          const settled = settleFixDispatchOutcome(nudge);
          if (settled) return settled;
          // turn_ended — re-enter the loop. If the session repaired the state,
          // the next round's HEAD advances and the guard resets; if it still
          // didn't, the nudge budget is now spent and the guard terminates.
          continue;
        } else {
          // Reruns AND nudges exhausted — give up.
          trace('terminal', {
            result: 'fix_no_progress',
            round: loopCount,
            head: headValidatedAgainst,
          });
          return terminate(
            deps,
            runId,
            'failed',
            'fix_no_progress',
            `fix dispatch ended without advancing HEAD on '${opts.branch}' ` +
              `(still ${headValidatedAgainst}) after ${sameShaRerunsUsed} same-SHA rerun` +
              `${sameShaRerunsUsed === 1 ? '' : 's'}` +
              `${
                noProgressNudgesUsed > 0
                  ? ` and ${noProgressNudgesUsed} no-progress nudge${noProgressNudgesUsed === 1 ? '' : 's'}`
                  : ''
              } — re-running checks keeps reproducing ` +
              `the same result. The fixer may have committed to a different branch ` +
              `or made no commit.`,
            log,
          );
        }
      } else {
        // HEAD advanced (or this is the first round) — a real commit landed, so
        // the flaky-rerun and no-progress-nudge budgets reset for the new tree.
        sameShaRerunsUsed = 0;
        noProgressNudgesUsed = 0;
      }
      prevValidatedHead = headValidatedAgainst;

      if (opts.signal?.aborted) {
        return cancelTerminal(deps, runId, log);
      }

      // Phase 2: parse ci.yaml
      // Always re-parse — the session may have edited ci.yaml during the
      // fix dispatch and the loop invariant demands we re-validate it.
      let parseResult: CiConfigParseResult | null;
      let ciSource: CiConfigSource;
      let ciShadowed = false;
      try {
        const resolved = await resolveCi();
        parseResult = resolved.parseResult;
        ciSource = resolved.source;
        ciShadowed = resolved.shadowed;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return terminate(
          deps,
          runId,
          'failed',
          'ci_config_invalid',
          `ci.yaml load threw: ${msg}`,
          log,
        );
      }
      // Without CI config, Finalize still runs rebase and review before the
      // push gate. Checks-only mode must fail because it has no review phase.
      if (ciSource === 'none' || parseResult === null) {
        checksRequired = false;
        if (!reviewRequired) {
          return terminate(
            deps,
            runId,
            'failed',
            'ci_config_missing',
            'No CI config found: no committed .agent-hub/ci.yaml and no server-stored config for this project. Set up Finalize — commit a ci.yaml or store one on the Agent Hub server.',
            log,
          );
        }
        parsedCi = null;
        // Loud on purpose: an operator who DELETED a working config needs to
        // see why no checks ran, not silently get a green run.
        trace('ci_absent', { round: loopCount, ciSource, checksSkipped: true });
        writeFinalizeCiAbsentTimeline(orchestratorTimelineDeps(deps), {
          sessionId,
          runId,
          round: loopCount,
        });
      } else {
        checksRequired = checksRequestedByMode;
        if (!parseResult.ok) {
          // A committed config lives in the session worktree, so the agent can
          // fix it: send the parse error as a fix turn once per HEAD. A
          // server-stored config is not in the branch and still fails the run.
          if (ciSource !== 'committed' || ciConfigFixDispatchedAt === headValidatedAgainst) {
            return terminate(
              deps,
              runId,
              'failed',
              'ci_config_invalid',
              `${parseResult.error.code}: ${parseResult.error.message}`,
              log,
            );
          }
          ciConfigFixDispatchedAt = headValidatedAgainst;
          trace('fix_dispatch', {
            round: loopCount,
            phase: 'dispatching',
            ciConfigInvalid: parseResult.error.code,
          });
          let ciFix: FixDispatchResult;
          try {
            ciFix = await sendFixTurn({
              trigger: {
                ciConfigInvalid: {
                  file: DEFAULT_CI_CONFIG_RELATIVE_PATH,
                  code: parseResult.error.code,
                  message: parseResult.error.message,
                  ...(parseResult.error.path ? { path: parseResult.error.path } : {}),
                },
              },
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return terminate(
              deps,
              runId,
              'infra_error',
              thrownFailureReason(err),
              `ci.yaml fix dispatch threw: ${msg}`,
              log,
            );
          }
          trace('fix_dispatch', { round: loopCount, phase: 'settled', outcome: ciFix.outcome });
          const settledCiFix = settleFixDispatchOutcome(ciFix);
          if (settledCiFix) return settledCiFix;
          continue;
        }
        parsedCi = parseResult.config;

        trace('ci_parsed', {
          round: loopCount,
          timeoutMinutes: parsedCi.timeoutMinutes ?? null,
          budgetSeconds,
          // Which config source won, and whether a server config was shadowed by
          // a committed file. The run's trace is the audit trail for server
          // configs (which, unlike a committed ci.yaml, are not visible in the PR).
          ciSource,
          ciShadowed,
        });
      }

      if (opts.signal?.aborted) {
        return cancelTerminal(deps, runId, log);
      }

      // What this round's checks need not run again.
      const ci = checksRequired ? parsedCi : null;
      const ciFingerprint = JSON.stringify(ci);
      const kept: KeptResults = ci
        ? resolveKeptResults(deps.stmts, {
            config: ci,
            reuse: roundJobReuse,
            keeps: carryAction?.kind === 'rerun_fast' ? carryAction.keeps : null,
            cleanMerge: cleanMergeRound !== null,
            runId,
            keptFrom: cleanMerge?.runId ?? runId,
            samePassed:
              firstPassed?.headSha === headValidatedAgainst && firstPassed.config === ciFingerprint
                ? firstPassed.keys
                : null,
            // An infra retry testing the same commit as its parent re-runs only
            // what did not pass there (a reclaimed shard, say). First round only:
            // later rounds follow a fix commit.
            retryOf:
              retryOfRunId &&
              loopCount === 1 &&
              attemptCiFingerprints.get(retryOfRunId) === ciFingerprint
                ? { runId: retryOfRunId, headSha: headValidatedAgainst }
                : null,
          })
        : { reusable: 0 };
      if (ci) attemptCiFingerprints.set(runId, ciFingerprint);

      /** Instances that run next to the review (first-jobs.ts). */
      let firstInstances = new Set<string>();
      if (ci && reviewRequired && !standingApproval && !cleanMergeRound) {
        const named = await loadFirstJobs(worktreePath, ci, (message) =>
          log(`[finalize-orchestrator] run=${runId}: ${message}`),
        );
        const done = (key: string): boolean =>
          Boolean(kept.reuseInstances?.has(key) || kept.carryOver?.instances.has(key));
        firstInstances = new Set(
          [...splitInstances(ci, (id) => named.has(id)).picked].filter((key) => !done(key)),
        );
      }

      // Boot fleet agents for this round's shards while the reviewer runs:
      // CI only starts after review, and a cold agent takes minutes to come up.
      if (reviewRequired && ci) {
        const skip = cleanMergeRound
          ? splitInstances(ci, cleanMergeRound.runs).others
          : testDataRound && roundJobReuse
            ? roundJobReuse.keys
            : [];
        const reserved = syncFleetPrewarm(runId, ci, {
          runnerClass: resolveCiRunnerClass(opts.project),
          orgId: runOrgId,
          // The first jobs are in the queue themselves.
          skip: new Set([...skip, ...firstInstances]),
        });
        if (reserved > 0) {
          trace('fleet_prewarm', { round: loopCount, shards: reserved });
          void reconcileFleetCapacity();
        }
      }

      /** What both calls of the job runner are given in this round. */
      const jobPhaseOptions = (config: CiConfig) => {
        const runnerClass = resolveCiRunnerClass(opts.project);
        return {
          ...{ runId, config, worktreePath, sessionId },
          branch: opts.branch,
          headSha: headValidatedAgainst,
          baseSha: baseValidatedAgainst,
          env: spawnEnv,
          orgId: runOrgId ?? '',
          projectId: opts.project.id,
          ...(runnerClass ? { runnerClass } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(deps.recordFailedTests
            ? { onFailedTests: (report) => deps.recordFailedTests!(runId, report) }
            : {}),
          ...(deps.recordLogFailures
            ? { onLogFailures: (report) => deps.recordLogFailures!(runId, report) }
            : {}),
          onJobStartup: ({ jobId, backend, phases }) =>
            recordJobStartup(
              { stmts: deps.stmts, now, log },
              { projectId: opts.project.id, runId, jobName: jobId, backend, phases },
            ),
        } satisfies JobRunnerOptions;
      };
      const jobPhaseDeps = {
        stmts: deps.stmts,
        broadcast: deps.broadcast,
        logStore: deps.logStore,
      };

      if (ci && firstInstances.size > 0) {
        const leftAlone = new Set([
          ...(kept.reuseInstances ?? []),
          ...(kept.carryOver?.instances ?? []),
        ]);
        trace('first_jobs', { round: loopCount, decision: 'start', jobs: firstInstances.size });
        attemptFirstJobs = startFirstJobs({
          run: (hooks) =>
            runJobs(jobPhaseDeps, {
              ...jobPhaseOptions(ci),
              ...hooks,
              first: firstInstances,
              ...(leftAlone.size > 0 ? { reuseInstances: leftAlone } : {}),
            }),
          // The other jobs will not run on this commit, so no machine waits for them.
          onFailed: () => releaseFleetPrewarm(runId),
          ...(opts.signal ? { signal: opts.signal } : {}),
          log: (message) => log(`[finalize-orchestrator] run=${runId}: ${message}`),
        });
      }

      // Phase 3: reviewer
      // Skipped entirely in `checks` mode ("Run Tests" button): we
      // synthesize an `approved` verdict so the combined gate is driven
      // by the checks phase alone. `reviewRequired` is false only for
      // `mode === 'checks'`.
      if (standingApproval) {
        lastReviewerOutcome = standingApproval;
        if (cleanMerge && cleanMerge.runId !== runId) {
          // The push gate reads the verdict off this run's own row.
          deps.stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
          copyReviewNotes(deps, cleanMerge.runId, runId, log);
        }
        trace('reviewer', { round: loopCount, result: 'kept', verdict: 'approved' });
      } else if (reviewRequired) {
        const reviewerTestSelection =
          testSelectionPolicy.mode === 'dynamic' && parsedCi
            ? await reviewerSelectionContextFor(
                deps,
                {
                  projectId: opts.project.id,
                  policy: testSelectionPolicy,
                  config: parsedCi,
                  worktreePath,
                  baseSha: baseValidatedAgainst,
                  headSha: headValidatedAgainst,
                  sessionId,
                  env: spawnEnv,
                },
                log,
              )
            : undefined;
        const sweep = nextReviewSweep(deps, runId, rootCauseEscalationRounds, log);
        if (sweep.length > 0) {
          trace('reviewer', { round: loopCount, sweep: sweep.map((s) => s.file) });
        }
        try {
          lastReviewerOutcome = await runReview(
            {
              stmts: deps.stmts,
              broadcast: deps.broadcast,
              runReviewer: deps.runReviewer,
              transactional: deps.transactional ?? identityTransactional,
            },
            {
              runId,
              worktreePath,
              baseBranch: opts.baseBranch,
              env: spawnEnv,
              card: opts.card,
              project: opts.project,
              // Plumb the originating session id + cancel signal into the
              // reviewer driver. The in-session reviewer driver attaches
              // the reviewer agent to this session and surfaces its turn
              // in the chat timeline (§10 — session is the canonical log).
              // Cancel race: if the user cancels while the reviewer turn
              // is in flight, the signal kills the CLI BEFORE the
              // tail-parse step, so the run terminal beats the verdict
              // persistence.
              sessionId,
              signal: opts.signal,
              disputes: passDisputes.length > 0 ? passDisputes : undefined,
              findingComments:
                humanFeedback.comments.length > 0 ? humanFeedback.comments : undefined,
              settledDisputes: readSettledDisputes(deps, sessionId, log),
              ...(sweep.length > 0 ? { sweep } : {}),
              // What people or the agent said about the approved part needs all of it.
              ...(testDataRound &&
              sweep.length === 0 &&
              passDisputes.length === 0 &&
              !hasFindingFeedback(humanFeedback)
                ? { sinceApproval: testDataRound.review }
                : {}),
              ...(reviewerTestSelection ? { testSelection: reviewerTestSelection } : {}),
              ...(opts.reviewerEngine ? { reviewerEngine: opts.reviewerEngine } : {}),
            },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await stopFirstJobs(runId);
          return terminate(
            deps,
            runId,
            'failed',
            'review_failed',
            `reviewer dispatch threw: ${msg}`,
            log,
          );
        }
        // Emit active-seconds tick after review (success or fail).
        broadcastActiveSeconds(deps, runId);
        if (lastReviewerOutcome.kind === 'failed') {
          await stopFirstJobs(runId);
          trace('reviewer', {
            round: loopCount,
            result: 'failed',
            failureReason: lastReviewerOutcome.failureReason,
          });
          return outcomeFromFailed(
            deps,
            runId,
            lastReviewerOutcome.failureReason,
            lastReviewerOutcome.detail,
            log,
          );
        }
        trace('reviewer', {
          round: loopCount,
          result: 'verdict',
          verdict: lastReviewerOutcome.verdict,
          threads: lastReviewerOutcome.threadCount,
        });
        // Mirror the verdict onto the card. Fires on EVERY loop iteration,
        // not just the first — the user wants to see the back-and-forth when
        // a `changes_requested` verdict triggers a fix dispatch and the next
        // pass produces a new verdict.
        lifecycle.onReviewerVerdict({ runId, verdict: lastReviewerOutcome.verdict });
        // §14 metric: every reviewer verdict, labelled with the 1-indexed
        // attempt the verdict landed on (`loopCount`). A run that bounces
        // between `changes_requested` and `approved` over multiple
        // iterations contributes one row per verdict, not one row total.
        recordReviewerVerdict(
          { stmts: deps.stmts, now, log },
          {
            projectId: opts.project.id,
            runId,
            verdict: lastReviewerOutcome.verdict,
            attemptIndex: loopCount,
          },
        );
      } else {
        // `checks` mode: no reviewer ran. Treat as approved so the
        // combined gate folds to "checks-green only".
        lastReviewerOutcome = {
          kind: 'success',
          verdict: 'approved',
          threadCount: 0,
          activeSecondsBilled: 0,
        };
        trace('reviewer', { round: loopCount, result: 'skipped', verdict: 'approved' });
      }

      if (opts.signal?.aborted) {
        await stopFirstJobs(runId);
        return cancelTerminal(deps, runId, log);
      }

      const reviewerChangesRequested =
        lastReviewerOutcome.kind === 'success' &&
        lastReviewerOutcome.verdict === 'changes_requested';

      // Track consecutive non-converging review rounds. A `changes_requested`
      // verdict bumps the streak; an `approved` verdict resets it (the loop is
      // converging). Only reviewer-verdict rounds move this — a CI-only
      // re-dispatch leaves it untouched.
      if (lastReviewerOutcome.kind === 'success') {
        if (lastReviewerOutcome.verdict === 'changes_requested') {
          consecutiveChangesRequested += 1;
          // Capture this round's findings for cross-round root-cause detection.
          // Read now (before the next review pass wipes the threads).
          try {
            const rows = deps.stmts.listReviewerThreadsForRun.all(runId) as Array<{
              file_path?: string | null;
              line_start?: number | null;
              line_end?: number | null;
              body?: string | null;
            }>;
            reviewClusterHistory.push({
              round: loopCount,
              // Work another card owns is not this session's to fix.
              findings: rows
                .filter((r) => !isDeferredFinding(r.body ?? ''))
                .map((r) => ({
                  file_path: r.file_path ?? '',
                  line_start: r.line_start ?? null,
                  line_end: r.line_end ?? null,
                  body: r.body ?? '',
                })),
            });
          } catch (err) {
            log(
              `[finalize-orchestrator] review-cluster capture failed for run=${runId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        } else {
          consecutiveChangesRequested = 0;
          // Converged this round — start a fresh recurrence streak.
          reviewClusterHistory.length = 0;
        }

        // Settle the disputes this pass was asked to re-check. Any disputed
        // finding the reviewer still raises is a disagreement another fix turn
        // cannot settle: stop and hand it to a human.
        if (passDisputes.length > 0 || hasFindingFeedback(humanFeedback)) {
          const latest =
            lastReviewerOutcome.verdict === 'changes_requested'
              ? (reviewClusterHistory[reviewClusterHistory.length - 1]?.findings ?? [])
              : [];
          const upheld = findUpheldDisputes(passDisputes, latest);
          trace('review_dispute', {
            round: loopCount,
            disputed: passDisputes.length,
            byPeople: humanFeedback.disputes.length,
            comments: humanFeedback.comments.length,
            upheld: upheld.length,
          });
          pendingDisputes = [];
          recordFindingFeedbackOutcomes(
            deps,
            runId,
            loopCount,
            humanFeedback,
            passDisputes,
            upheld,
            log,
          );
          if (upheld.length > 0) {
            trace('terminal', { result: REVIEW_DISPUTED_REASON, round: loopCount });
            await stopFirstJobs(runId);
            return stopForDisputedReview(deps, runId, sessionId, upheld, log);
          }
        }
      }

      // A file that a sweep round could not settle goes to a person, at every
      // automation level: the run ends here and nothing restarts it until
      // they choose (see `convergence-choice.ts`).
      if (reviewerChangesRequested) {
        const stuck = readStuckReview(deps, runId, log);
        if (stuck) {
          trace('terminal', {
            result: REVIEW_NOT_CONVERGING_REASON,
            round: loopCount,
            stuckFiles: stuck.review.files,
          });
          await stopFirstJobs(runId);
          return stopForStuckReview(deps, runId, sessionId, stuck, log);
        }
      }

      // Non-convergence early-halt: OPT-IN, disabled by default
      // (`maxNonConvergenceRounds === 0`). When enabled, if the reviewer has
      // requested changes for `maxNonConvergenceRounds` rounds running, stop
      // dispatching fixes and hand back with a notice naming the recurring
      // cluster. Disabled by default so the loop instead keeps dispatching
      // root-cause-escalated fixes (see `computeRootCauseEscalation` below) and
      // terminates on its real bounds — the active-time budget and
      // `MAX_FIX_DISPATCH_LOOPS`. Fires only on a review-driven round (CI has
      // not run yet when the reviewer is still requesting changes).
      if (
        maxNonConvergenceRounds > 0 &&
        reviewerChangesRequested &&
        consecutiveChangesRequested >= maxNonConvergenceRounds
      ) {
        trace('terminal', {
          result: 'review_not_converging',
          round: loopCount,
          consecutiveChangesRequested,
        });
        await stopFirstJobs(runId);
        return escalateNonConvergentReview(
          deps,
          runId,
          sessionId,
          consecutiveChangesRequested,
          log,
        );
      }

      /** Counts a round's results toward the flake gate and the metrics. */
      const recordChecks = (
        outcome: StepRunResult,
        from: { excludeInstances?: ReadonlySet<string>; copiedFrom?: Map<string, string> },
      ): void => {
        // §14 metric: one row per CI step the runner actually executed.
        // Labels include exit_code so a flaky step's exit-code distribution
        // surfaces directly without re-derivation. `failedStep` carries the
        // first failure; every result before it is a `passed` row.
        {
          const metricDeps = { stmts: deps.stmts, now, log };
          for (const result of outcome.stepResults) {
            const failed = outcome.failedStep != null && outcome.failedStep.index === result.index;
            recordStepResult(metricDeps, {
              projectId: opts.project.id,
              runId,
              stepName: result.name,
              status: failed ? 'failed' : 'passed',
              exitCode: result.exitCode,
            });
          }
        }
        // Capture any shard that recovered a genuine test failure via a
        // same-commit config `retries:` rerun this round. These are invisible
        // to the per-round attempt history below (their final state is
        // `passed`), so accumulate them for the flake gate at the push step.
        noteRecoveredFlakes(outcome.flakeRecoveredInstances ?? []);
        // Snapshot this round's per-job state into the retry-history table so
        // the flake-recovery classifier can later see "failed round N, passed
        // round M". finalize_run_jobs only keeps the latest state per instance;
        // this append is what makes per-round history durable.
        const persisted = recordJobAttemptsForRound(
          { stmts: deps.stmts, now, log },
          {
            runId,
            round: loopCount,
            headSha: headValidatedAgainst,
            ...from,
          },
        );
        if (!persisted) attemptHistoryPersisted = false;
        // Refresh this run's cross-run flake-history rows from the snapshot
        // just recorded. Idempotent upsert per instance — the final round's
        // call reflects the run's ultimate per-instance outcome regardless of
        // terminal path. Best-effort: a miss only degrades future flake-rate
        // accuracy, never the gate's fail-closed correctness.
        recordRunTestHistory(
          { stmts: deps.stmts, now, log },
          {
            runId,
            projectId: opts.project.id,
            branch: opts.branch,
            headSha: headValidatedAgainst,
          },
        );
      };
      /** A terminal when the run has used up its retries of timed-out steps, else null. */
      const settleStepTimeout = (
        outcome: StepRunResult,
        config: CiConfig,
      ): OrchestratorOutcome | null => {
        // Step terminal classes: the runner already wrote `failed` /
        // `timed_out` to the row for those classes, but NOT for `infra_error`
        // (§10 leaves that to the orchestrator).
        if (
          outcome.status === 'timeout' &&
          stepTimeoutRetriesUsed < maxStepTimeoutRetries &&
          !runRowIsTerminal(deps, runId)
        ) {
          // Retry instead of parking: fall through to fix dispatch, which hands
          // the timeout to the session agent to investigate; the next round
          // re-runs the checks with a fresh pipeline budget.
          stepTimeoutRetriesUsed += 1;
          pendingTimeoutRerun = true;
          trace('step_timeout_retry', {
            round: loopCount,
            used: stepTimeoutRetriesUsed,
            max: maxStepTimeoutRetries,
            step: outcome.failedStep?.name ?? null,
          });
          log(
            `[finalize-orchestrator] step "${outcome.failedStep?.name ?? '?'}" timed out — ` +
              `retry ${stepTimeoutRetriesUsed}/${maxStepTimeoutRetries} after investigation for run=${runId}`,
          );
        } else if (outcome.status === 'timeout') {
          // A step/job ran past the per-run `timeout_minutes` WALL-CLOCK cap
          // (step execution bills only a flat tick to active time, so the §13
          // active-time budget is typically nowhere near exhausted here).
          // Surface it as a pipeline-step timeout — NOT the active-time budget
          // message, which would misleadingly read "Budget: 3600s. Consumed:
          // 96s." for a run that stopped because one step hung.
          postBudgetTimeoutMessageIfPossible(
            deps,
            runId,
            opts,
            sessionId,
            budgetSeconds,
            outcome,
            log,
            { class: 'pipeline_step', timeoutMinutes: config.timeoutMinutes },
          );
          return outcomeFromFailed(deps, runId, 'timeout', `step phase timed out`, log);
        }
        return null;
      };

      // The first jobs are awaited at either verdict: a failure goes into the same
      // fix turn as the findings, and the other jobs wait for a pass.
      let firstFailure: StepRunResult | null = null;
      let firstPass: StepRunResult | null = null;
      if (attemptFirstJobs && ci) {
        if (!reviewerChangesRequested) setPhase(deps, runId, sessionId, 'tasks', 'running', log);
        const { result: outcome, recovered } = await attemptFirstJobs.settle();
        attemptFirstJobs = null;
        // Also without a result: the pass is kept, and its row does not say how
        // it came about.
        noteRecoveredFlakes(recovered);
        const passed =
          outcome?.status === 'success'
            ? firstInstances
            : passedAmong(deps.stmts, runId, firstInstances);
        if (outcome?.status === 'success') firstPass = outcome;
        else firstFailure = outcome;
        trace('first_jobs', {
          round: loopCount,
          decision: 'settled',
          status: outcome?.status ?? 'no_result',
          passed: passed.size,
          failedStep: outcome?.failedStep?.name ?? null,
        });
        firstPassed = {
          headSha: headValidatedAgainst,
          config: ciFingerprint,
          keys: new Set([...(kept.samePassed ?? []), ...passed]),
        };
        if (firstFailure || reviewerChangesRequested || opts.signal?.aborted) {
          skipQueuedInstances(deps.stmts, runId);
          // Without a result, only a pass says something about the commit.
          const counted = outcome ? firstInstances : passed;
          if (counted.size > 0) {
            ranJobs = true;
            const nothing = { status: 'success' as const, stepResults: [], activeSecondsBilled: 0 };
            recordChecks(outcome ?? nothing, {
              excludeInstances: new Set(
                [...splitInstances(ci, () => true).picked].filter((key) => !counted.has(key)),
              ),
            });
          }
          // The rows are no longer those of the commit that was checked before.
          if (reviewerChangesRequested && !testDataRound) lastChecked = null;
        }
        if (opts.signal?.aborted) return cancelTerminal(deps, runId, log);
        if (firstFailure) {
          releaseFleetPrewarm(runId);
          emitFinalizeChecksRoundTimeline(jobPhaseDeps, { runId, sessionId });
        }
        broadcastActiveSeconds(deps, runId);
      }

      if (!reviewerChangesRequested && !firstFailure && (qa || ci)) {
        const stopped = await holdForDiskSpace();
        if (stopped) return stopped;
      }

      // QA's environment takes minutes to boot, so it starts next to the checks.
      if (!reviewerChangesRequested && !firstFailure) {
        qa?.startRound({
          round: loopCount,
          headSha: headValidatedAgainst,
          baseSha: baseValidatedAgainst,
          ...(cleanMergeRound && standingApproval ? { carriesOver: true } : {}),
        });
      }

      // When the reviewer requests changes, dispatch fixes first — do not
      // burn CI budget on code that is already known not mergeable. CI runs
      // only after a subsequent review pass returns `approved`.
      //
      // `review` mode ("Reviewer" button) never runs the tasks phase:
      // `checksRequired` is false, so an approved review synthesizes a
      // green step outcome (below) and the combined gate folds to
      // "review-only".
      // `parsedCi` is non-null whenever `checksRequired` is true — Phase 2
      // clears both together. Testing it here is what proves that to the
      // type checker, not a second condition.
      if (firstFailure && !reviewerChangesRequested && ci) {
        lastStepOutcome = firstFailure;
        if (baseValidatedAgainst) {
          lastChecked = {
            validated: { baseSha: baseValidatedAgainst, headSha: headValidatedAgainst },
            config: ci,
          };
        }
        const timedOut = settleStepTimeout(firstFailure, ci);
        if (timedOut) return timedOut;
      } else if (!reviewerChangesRequested && checksRequired && parsedCi) {
        // Flip to tasks/running before the (potentially long) step phase so
        // the client shows "running checks" immediately after review completes.
        setPhase(deps, runId, sessionId, 'tasks', 'running', log);

        // Phase 4: tasks
        // What the first jobs passed just now is kept like an earlier result.
        const keptNow = new Set([
          ...(kept.reuseInstances ?? []),
          ...(firstInstances.size > 0 ? (firstPassed?.keys ?? []) : []),
        ]);
        const reuseInstances = keptNow.size > 0 ? keptNow : undefined;
        // Selection left every instance out: nothing ran, so no attempt
        // history is expected from this round.
        let roundRanNoInstance = false;
        const testDataRequest = askForTestDataDuringChecks(loopCount);
        let askedForTestData = false;
        /** Commits that results copied from another run passed on. */
        const copiedFrom = new Map<string, string>();
        try {
          if (roundJobReuse) {
            const timelineDeps = { ...orchestratorTimelineDeps(deps), stmts: deps.stmts, log };
            if (kept.reusable < roundJobReuse.keys.size) {
              log(
                `[finalize-orchestrator] ci config changed since round ${loopCount - 1} for ` +
                  `run=${runId}; ${kept.reusable} of ${roundJobReuse.keys.size} job result(s) still hold`,
              );
            }
            if (roundRebaseMessage && kept.earlier) {
              annotateFinalizeRebaseReusedJobs(timelineDeps, {
                messageId: roundRebaseMessage.id,
                rebase: roundRebaseMessage.args,
                reusedJobs: describeReusedJobs(kept.earlier, parsedCi),
              });
            } else if (roundRebaseMessage && !cleanMergeRound) {
              annotateFinalizeRebaseFullRerun(timelineDeps, {
                messageId: roundRebaseMessage.id,
                rebase: roundRebaseMessage.args,
                fullRerunNote: rerunNote(
                  testDataRound ? { ...baseDriftPolicy, mode: 'full' } : baseDriftPolicy,
                  kept.reusable > 0
                    ? 'the checks that run again need every other job'
                    : 'the CI config changed since the previous round',
                ),
              });
            }
          }
          const { carryOver } = kept;
          // A short round stands on the earlier results even where no row is copied.
          const source =
            carryOver?.fromRunId ?? (cleanMergeRound ? (cleanMerge?.runId ?? runId) : runId);
          if (source !== runId) resultsTakenFrom.add(source);
          const jobOptions = jobPhaseOptions(parsedCi);
          let notSelectedInstances: Set<string> | undefined;
          if (cleanMergeRound) {
            // The job runner leaves instances with a kept result out of this.
            notSelectedInstances = splitInstances(parsedCi, cleanMergeRound.runs).others;
          } else if (testSelectionPolicy.mode === 'dynamic') {
            const selection = await selectRoundTests(deps, {
              projectId: opts.project.id,
              policy: testSelectionPolicy,
              config: parsedCi,
              worktreePath,
              baseSha: baseValidatedAgainst,
              headSha: headValidatedAgainst,
              sessionId,
              reviewer: reviewerSelectionFrom(lastReviewerOutcome),
              previous: lastTestSelection,
              env: spawnEnv,
            });
            lastTestSelection = selection;
            writeTestSelection(deps, runId, selection, log);
            const skip = notSelectedInstanceKeys(selection);
            if (roundCarryOver || testDataRound) {
              // The selection looks at neither a moved base nor the last commit alone.
              const rules = roundCarryOver ? await loadBaseDriftRules(worktreePath) : null;
              const due = new Set([
                ...(cleanMerge?.jobs ?? []),
                ...(rules?.cleanMergeJobs ?? []),
                ...(testDataRound?.jobs ?? []),
              ]);
              for (const key of splitInstances(parsedCi, (id) => due.has(id)).picked)
                skip.delete(key);
            }
            if (skip.size > 0) notSelectedInstances = skip;
            log(
              `[finalize-orchestrator] run=${runId} round=${loopCount} test selection: ` +
                describeTestSelection(selection),
            );
            trace('test_selection', {
              round: loopCount,
              forcedFullReason: selection.forcedFullReason,
              inventorySha: selection.inventorySha,
              selected: selection.instances.filter((i) => i.selected).length,
              total: selection.instances.length,
            });
          }
          // Shrink the prewarm to the shards that will actually run.
          syncFleetPrewarm(runId, parsedCi, {
            runnerClass: jobOptions.runnerClass,
            orgId: jobOptions.orgId,
            skip: new Set([
              ...(notSelectedInstances ?? []),
              ...(reuseInstances ?? []),
              ...(carryOver?.instances ?? []),
            ]),
          });
          lastStepOutcome = await runJobs(jobPhaseDeps, {
            ...jobOptions,
            ...(reuseInstances ? { reuseInstances } : {}),
            ...(carryOver ? { carryOver } : {}),
            ...(notSelectedInstances ? { notSelectedInstances } : {}),
          });
          if (firstPass) lastStepOutcome = withFirstPass(lastStepOutcome, firstPass);
          roundRanNoInstance =
            firstInstances.size === 0 &&
            notSelectedInstances !== undefined &&
            notSelectedInstances.size === splitInstances(parsedCi, () => true).picked.size;
          const carried = lastStepOutcome.carriedOverInstances ?? [];
          if (carried.length > 0 && carryOver) {
            const heads = lastRunHeads(deps.stmts, carryOver.fromRunId);
            for (const key of carried) {
              const head = heads.get(key) ?? cleanMerge?.validated.headSha;
              if (head) copiedFrom.set(key, head);
            }
            const labels = carried.map((k) => k.replace('\u0000', '/').replace(/\/$/, ''));
            log(
              `[finalize-orchestrator] run=${runId} reused ${carried.length} passed job(s) from ` +
                `run=${carryOver.fromRunId}: ${labels.join(', ')}`,
            );
            trace('retry_carry_over', {
              round: loopCount,
              from: carryOver.fromRunId,
              jobs: labels,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return terminate(
            deps,
            runId,
            'infra_error',
            thrownFailureReason(err),
            `step phase threw: ${msg}`,
            log,
          );
        } finally {
          // Every shard is enqueued or done now; a fix turn may follow, and
          // the fleet should not idle through it.
          releaseFleetPrewarm(runId);
          askedForTestData = await testDataRequest.settle();
        }
        // Like a QA fix round: the commit gets a budget and a round of its own.
        if (askedForTestData && (await headMovedFrom(headValidatedAgainst))) {
          qaFixRounds += 1;
          budgetSeconds = getRunFamilyActiveSeconds(deps.stmts, runId) + baseBudgetSeconds;
        }

        // A Stop pressed during the checks phase now kills the in-flight step
        // children and returns here promptly (the job runner honors opts.signal).
        // Turn that into the `cancelled` terminal BEFORE the outcome is
        // classified, so a killed step's fast non-zero exit can never be read as
        // a timeout/infra_error (both of which return early below) and clobber
        // the user's cancel.
        if (opts.signal?.aborted) {
          return cancelTerminal(deps, runId, log);
        }

        if (baseValidatedAgainst) {
          lastChecked = {
            validated: { baseSha: baseValidatedAgainst, headSha: headValidatedAgainst },
            config: parsedCi,
          };
        }

        // Emit active-seconds tick after the tasks phase (success or fail).
        broadcastActiveSeconds(deps, runId);
        trace('checks', {
          round: loopCount,
          status: lastStepOutcome.status,
          steps: lastStepOutcome.stepResults.length,
          failedStep: lastStepOutcome.failedStep?.name ?? null,
          exitCode: lastStepOutcome.failedStep?.exitCode ?? null,
        });
        if (!roundRanNoInstance) ranJobs = true;
        recordChecks(lastStepOutcome, {
          ...(kept.reuseInstances ? { excludeInstances: kept.reuseInstances } : {}),
          copiedFrom,
        });
        const timedOut = settleStepTimeout(lastStepOutcome, parsedCi);
        if (timedOut) return timedOut;
        if (lastStepOutcome.status === 'infra_error') {
          // Honor the step result's machine reason so a runner lost to an EC2
          // Spot reclaim surfaces as `spot_reclaimed` (generous retry cap), not
          // the conservative `container_unavailable`. Falls back when absent.
          return terminate(
            deps,
            runId,
            'infra_error',
            lastStepOutcome.failureReason ?? 'container_unavailable',
            lastStepOutcome.infraErrorDetail ?? 'step phase reported infra_error',
            log,
          );
        }
      } else if (!reviewerChangesRequested && !checksRequired) {
        // Reviewer approved and no checks phase ran — either `review` mode,
        // or a project with no CI config at all. Synthesize a green step
        // outcome so the combined gate is driven by the reviewer verdict
        // alone.
        lastStepOutcome = {
          status: 'success',
          stepResults: [],
          activeSecondsBilled: 0,
        };
        trace('checks', { round: loopCount, status: 'skipped' });
      } else {
        // Reviewer requested changes — skip CI; fix dispatch comes next.
        releaseFleetPrewarm(runId);
        lastStepOutcome = firstFailure;
        trace('checks', { round: loopCount, status: 'skipped_changes_requested' });
      }

      // A Stop pressed while the CI/runner phase was in flight lands here: the
      // runner does not yet honor the signal, so it runs to completion before
      // returning. Bail before the push gate so a cancelled run can never be
      // clobbered back to ready_to_push and auto-push never fires.
      if (opts.signal?.aborted) {
        return cancelTerminal(deps, runId, log);
      }

      // Phase 5 + 7: combined gate (§3) + push gate (§9)
      // The combined gate and the push gate fold together: we only
      // re-resolve HEAD when steps + reviewer agree, because the head-sha
      // check is the most expensive of the three (one extra git call) and
      // is meaningless when the first two conditions already refused.
      // When either of the first two fails we drop straight into fix
      // dispatch with the iteration's stale signals — that's the §6
      // behavior the loop invariant guarantees is safe.
      const stepsGreen = lastStepOutcome?.status === 'success';
      const reviewerApproved = lastReviewerOutcome.verdict === 'approved';
      trace('combined_gate', {
        round: loopCount,
        stepsGreen,
        reviewerApproved,
        decision: stepsGreen && reviewerApproved ? 'push_gate' : 'fix_dispatch',
      });
      if (stepsGreen && reviewerApproved) {
        const stepOutcome = lastStepOutcome!;
        // QA goes before the gate below, which then judges HEAD and the base
        // as they are after it. A round that is stale already is not tested:
        // the gate sends it back to rebase.
        let qaResult: FinalizeQaRoundResult | null = null;
        const validated = {
          worktreePath,
          headSha: headValidatedAgainst,
          baseSha: baseValidatedAgainst,
          baseBranch: opts.baseBranch,
          env: spawnEnv,
        };
        if (qa) {
          if (await roundIsStale(resolveHead, validated, baseDriftPolicy)) {
            await cancelQaRound('superseded');
          } else {
            qaResult = await qa.finishRound(() =>
              setPhase(deps, runId, sessionId, 'qa', 'running', log),
            );
          }
          trace('qa', {
            round: loopCount,
            status: qaResult?.outcome.status ?? 'round_stale',
            reason: qaResult?.outcome.reasonCode,
            qaRun: qaResult?.outcome.qaRunId,
            withholds: qaResult?.withholdsAutomation,
          });
          if (opts.signal?.aborted) {
            if (qaResult) reportQaRound(qa, qaResult, { kind: 'cancelled', why: 'stopped' });
            return cancelTerminal(deps, runId, log);
          }
        }
        // Phase 7: push gate (§9)
        // Refusal here is a TOCTOU outcome: HEAD moved BETWEEN the
        // post-rebase snapshot (`headValidatedAgainst`) and right now —
        // i.e. a commit landed on the feature branch while the reviewer +
        // step phases were running. Comparing against the trigger-time
        // `opts.headSha` would refuse forever after any fix dispatch
        // landed new commits; the snapshot is what review and steps
        // actually validated, so it is the authoritative baseline.
        let currentHead: string;
        try {
          currentHead = await resolveHead(worktreePath, spawnEnv);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return terminate(
            deps,
            runId,
            'infra_error',
            thrownFailureReason(err),
            `resolveHeadSha (push gate) threw: ${msg}`,
            log,
          );
        }
        const gateOutcome = evaluatePushGate({
          stepStatus: stepOutcome.status,
          reviewerVerdict: lastReviewerOutcome.verdict,
          headBeforePhases: headValidatedAgainst,
          headAtPushGate: currentHead,
        });
        if (gateOutcome.kind === 'refuse') {
          trace('push_gate', {
            round: loopCount,
            decision: 'refuse',
            refusalCode: gateOutcome.refusalCode,
            headBeforePhases: headValidatedAgainst,
            headAtPushGate: currentHead,
          });
          // The only refusal reachable in this branch is `head_sha_moved`
          // (the other two refusal codes are unreachable because we
          // already checked `stepsGreen && reviewerApproved`). Re-enter
          // the loop instead of dispatching — there is no failure to
          // dispatch; we just need to re-validate against the new head.
          // The next loop iteration's rebase pass will refresh the
          // snapshot and re-run review + steps.
          log(
            `[finalize-orchestrator] push gate refused for run=${runId}: ` +
              `${gateOutcome.detail}; re-entering rebase`,
          );
          // Annotate the next round's rebase message so the user sees why a
          // fresh review/checks round appeared: a commit landed under us.
          pendingReloopReason = 'head_sha_moved';
          if (qa && qaResult) reportQaRound(qa, qaResult, { kind: 'superseded' });
          // We do not bill active-seconds here — the gate is a pure check.
          // The next loop iteration will burn the rebase + review + tasks
          // budget for the new head.
          continue;
        }

        trace('push_gate', {
          round: loopCount,
          decision: 'pass',
          validatedHead: gateOutcome.validatedHeadSha,
        });

        // Before the base-drift gate: the fix re-enters at rebase anyway.
        // A result that was carried over has been answered already.
        if (qa && qaResult && !qaResult.carriedOver) {
          const step = await handleQaResult(qa, qaResult, validated);
          if (step.next === 'end') return step.outcome;
          if (step.next === 'retry') continue;
          qaResult = step.result;
        }

        // Landing turn: wait for colliding runs that are ahead before judging
        // the base, so this round re-validates once for all of them. Only runs
        // that push by themselves take part; a run parked for a person would
        // hold the line for as long as they take.
        if (mode === 'full' && baseDriftPolicy.mode !== 'off' && baseValidatedAgainst) {
          const session = deps.stmts.getSession?.get(sessionId) as SessionRow | undefined;
          const paths = shouldAutoPushAfterReady(resolveSessionFinalizeAutomation(session))
            ? await branchChangedPaths({
                worktreePath,
                baseSha: baseValidatedAgainst,
                headSha: gateOutcome.validatedHeadSha,
                env: spawnEnv,
              })
            : null;
          if (paths) {
            const additivePaths = additivePathsOf(await loadBaseDriftRules(worktreePath));
            let waitAnnounced = false;
            const turn = await takeLandingTurn({
              scope: `${runOrgId ?? ''}/${opts.project.id}/${opts.baseBranch}`,
              runId,
              change: {
                worktreePath,
                baseSha: baseValidatedAgainst,
                headSha: gateOutcome.validatedHeadSha,
                paths,
              },
              collides: (ahead, behind) =>
                landingsCollide(ahead, behind, {
                  hazardPaths: baseDriftPolicy.hazardPaths,
                  additivePaths,
                  env: spawnEnv,
                  onWarn: (message) => log(`[finalize-orchestrator] run=${runId}: ${message}`),
                }),
              signal: opts.signal,
              onWait: (runsAhead, aheadRunIds) => {
                trace('landing_turn', { round: loopCount, decision: 'wait', runsAhead });
                reportLandingTurnWait(deps, runId, runsAhead);
                if (waitAnnounced) return;
                waitAnnounced = true;
                writeFinalizeLandingWaitTimeline(orchestratorTimelineDeps(deps), {
                  ...{ sessionId, runId, round: loopCount, aheadRunIds },
                });
              },
            });
            if (turn.kind === 'aborted') return cancelTerminal(deps, runId, log);
            if (turn.waited) {
              reportLandingTurnWait(deps, runId, 0);
              trace('landing_turn', { round: loopCount, decision: 'go' });
              if (await headMovedFrom(gateOutcome.validatedHeadSha)) {
                pendingReloopReason = 'head_sha_moved';
                continue;
              }
            }
          }
        }

        // Base-drift gate
        // HEAD held still, but the base may have moved while review +
        // steps ran. That is normal and passes while the two still merge
        // cleanly; only a collision (base-drift.ts) invalidates the signals
        // we just collected. Re-enter the loop so the next
        // rebase picks up the new base and re-runs everything against it.
        const baseDrift = await inspectBaseDrift({
          worktreePath,
          baseBranch: opts.baseBranch,
          validatedBaseSha: baseValidatedAgainst,
          headSha: gateOutcome.validatedHeadSha,
          hazardPaths: baseDriftPolicy.hazardPaths,
          env: spawnEnv,
          onWarn: (message) =>
            log(`[finalize-orchestrator] base drift check degraded for run=${runId}: ${message}`),
        });
        if (baseDrift.kind === 'stale' && baseDriftPolicy.mode === 'off') {
          trace('push_gate', {
            round: loopCount,
            decision: 'base_drift_accepted',
            overlap: baseDrift.overlap.slice(0, 10),
          });
          log(
            `[finalize-orchestrator] run=${runId}: base drift policy is off; pushing without ` +
              `re-validation (${baseDrift.detail})`,
          );
        } else if (baseDrift.kind === 'stale') {
          if (baseValidatedAgainst) {
            pendingCarryOver = {
              validated: { baseSha: baseValidatedAgainst, headSha: gateOutcome.validatedHeadSha },
              config: parsedCi,
            };
          }
          trace('push_gate', {
            round: loopCount,
            decision: 'refuse',
            refusalCode: 'base_branch_moved',
            overlap: baseDrift.overlap.slice(0, 10),
            driftPolicy: baseDriftPolicy.mode,
          });
          log(
            `[finalize-orchestrator] base drift refused push for run=${runId}: ` +
              `${baseDrift.detail}; re-entering rebase`,
          );
          // Annotate the next round's rebase message so the user sees why a
          // fresh review/checks round appeared: the base branch advanced.
          pendingReloopReason = 'base_branch_moved';
          continue;
        }

        // The base gained changes that merge cleanly. They can still break this
        // branch, so the project's short jobs run on the combined code first.
        if (
          mode === 'full' &&
          baseDriftPolicy.mode !== 'off' &&
          baseValidatedAgainst &&
          checksRequired &&
          parsedCi
        ) {
          const jobs = await planCleanMergeJobs({
            worktreePath,
            drift: baseDrift,
            config: parsedCi,
            onWarn: (message) => log(`[finalize-orchestrator] run=${runId}: ${message}`),
          });
          if (jobs && cleanMergeRounds >= MAX_CLEAN_MERGE_ROUNDS) {
            trace('clean_merge', { round: loopCount, decision: 'push', rounds: cleanMergeRounds });
            log(
              `[finalize-orchestrator] run=${runId}: the base moved again after ` +
                `${cleanMergeRounds} clean-merge rounds; pushing without another`,
            );
          } else if (jobs) {
            trace('clean_merge', { round: loopCount, decision: 'check', jobs });
            startCleanMergeRound({
              runId,
              validated: { baseSha: baseValidatedAgainst, headSha: gateOutcome.validatedHeadSha },
              config: parsedCi,
              jobs,
              review: lastReviewerOutcome,
              round: cleanMergeRounds + 1,
              flakeGate: null,
            });
            continue;
          }
        }

        // Flake-recovery gate (§ retry-until-green)
        // Classify the run's per-job retry history: a job that failed an
        // earlier round and passed a later one with no fixer commit touching
        // its code paths laundered a flake into green. Reruns should DETECT
        // flakes, not erase them.
        //
        // FAIL CLOSED: the gate's whole purpose is to stop a flake from being
        // auto-merged, so anything short of a proven-clean classification —
        // missing/failed per-round history, a failed history query, or a failed
        // persist of the verdict — must withhold automation. A blocked or
        // flake-recovered run still parks at ready_to_push so a human can push
        // manually (the explicit acknowledgement); only the AUTOMATED
        // push/merge is withheld.
        //
        // ORDERING IS LOAD-BEARING: the durable `finalize_runs.flake_recovered_jobs`
        // column is what the in-process hook AND the separate automation-runner
        // (which re-reads the row on session-end) both key off. We therefore
        // classify and persist the verdict BEFORE marking the run
        // `ready_to_push`. A run that is never `ready_to_push` is never
        // auto-pushed, so if we cannot durably record a NON-clean gate we fail
        // closed by terminating instead of parking an auto-pushable row whose
        // column reads NULL-and-clean.
        let gate = await classifyFlakes();
        // Intra-phase recovered flakes: a shard that failed a genuine test then
        // passed on a same-commit `retries:` rerun. The cross-round classifier
        // can't see these — the retry left only a `passed` row.
        //
        // By default a configured-retry recovery is an ACCEPTED green signal
        // (the operator opted into `retries:` precisely to ride out flakes), so
        // we record it for observability but do NOT withhold auto-push — "just
        // because it had to retry doesn't mean it shouldn't push". Set
        // FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH=1 to restore the stricter behaviour
        // where a same-commit retry recovery blocks automation (folded BEFORE
        // quarantine so a known-flaky shard can still be excused, exactly like a
        // cross-round flake). A CROSS-ROUND laundered flake still blocks either
        // way via classifyRunFlakeRecovery above.
        if (intraPhaseFlakeRecovered.size > 0) {
          const instances = [...intraPhaseFlakeRecovered.values()];
          const instanceTrace = instances.map((v) => ({
            jobId: v.jobId,
            matrixKey: v.matrixKey,
            failureCount: v.failureCount,
          }));
          if (retryRecoveryBlocksAutoPush(spawnEnv)) {
            const before = gate.status;
            gate = withIntraPhaseFlakeRecovered(gate, instances);
            if (gate.status !== before) {
              trace('intra_phase_flake_recovered', {
                round: loopCount,
                status: gate.status,
                blockedAutoPush: true,
                instances: instanceTrace,
              });
              log(
                `[finalize-orchestrator] run=${runId} withholding auto-push: ` +
                  `${intraPhaseFlakeRecovered.size} shard(s) passed only on a same-commit ` +
                  `config-retry (recovered flake); FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH set`,
              );
            }
          } else {
            trace('intra_phase_flake_recovered', {
              round: loopCount,
              status: gate.status,
              blockedAutoPush: false,
              instances: instanceTrace,
            });
            log(
              `[finalize-orchestrator] run=${runId} ${intraPhaseFlakeRecovered.size} shard(s) ` +
                `passed on a same-commit config-retry; auto-push NOT withheld ` +
                `(set FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH=1 to block)`,
            );
          }
        }
        // Quarantine lane (§ replace silent retry)
        // Excuse flake_recovered instances that are under an active quarantine:
        // they still ran (their result was recorded for monitoring above), but a
        // quarantined flake no longer blocks the gate. If every flagged instance
        // is quarantined, the gate downgrades to clean and automation proceeds —
        // this is what replaces the old "a laundered flake always withholds
        // automation" behaviour. A `blocked` gate is never downgraded (it has no
        // per-instance verdict to excuse), so the fail-closed contract holds.
        const quarantineEntries = loadActiveQuarantine({ stmts: deps.stmts, log }, opts.project.id);
        const quarantined = applyQuarantineToGate(gate, quarantineEntries, now());
        if (quarantined.excused.length > 0) {
          gate = quarantined.gate;
          trace('quarantine_excused', {
            round: loopCount,
            status: gate.status,
            excused: quarantined.excused.map((v) => ({ jobId: v.jobId, matrixKey: v.matrixKey })),
          });
          log(
            `[finalize-orchestrator] run=${runId} quarantine excused flake-recovered job(s): ` +
              `${describeExcused(quarantined.excused)}; gate now status=${gate.status}`,
          );
        }
        let gatePersisted = false;
        try {
          deps.stmts.setFinalizeRunFlakeRecoveredJobs.run(serializeFlakeGate(gate), runId);
          gatePersisted = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`[finalize-orchestrator] failed to persist flake gate state run=${runId}: ${msg}`);
        }
        // A non-clean gate that we could NOT durably record must not become an
        // auto-pushable row: a later automation pass reading the NULL column
        // would treat it as clean and auto-push the very flake we detected.
        // Fail closed by terminating before ready_to_push. (A clean gate
        // serializes to NULL — identical to the column's pre-write value — so a
        // failed write there is a harmless no-op and we proceed.)
        if (!gatePersisted && gate.status !== 'clean') {
          return terminate(
            deps,
            runId,
            'infra_error',
            'container_unavailable',
            `could not persist non-clean flake gate (status=${gate.status}); failing closed to ` +
              `prevent auto-push of an unverified run`,
            log,
          );
        }
        // Same rule for a required QA result the row does not hold.
        if (finalizeQa?.mode === 'required' && qaResult?.persisted === false) {
          return terminate(
            deps,
            runId,
            'infra_error',
            'container_unavailable',
            'could not store the result of a required QA stage; failing closed to prevent an ' +
              'automatic push',
            log,
          );
        }
        const flakeRecovered = gate.jobs;
        const gateBlocksAutomation = gate.status !== 'clean';
        if (gateBlocksAutomation) {
          trace('flake_gate', {
            round: loopCount,
            status: gate.status,
            reason: gate.reason ?? null,
            jobs: flakeRecovered.map((v) => ({
              jobId: v.jobId,
              matrixKey: v.matrixKey,
              failureCount: v.failureCount,
            })),
          });
        }

        // Phase 8: park for human push
        // Review + checks passed. Stop before git push / gh pr create —
        // the operator confirms via POST .../finalize/:runId/push. The flake
        // gate verdict is already durably persisted above, so the moment this
        // row becomes `ready_to_push` its automation-gate column is consistent.
        // Final cancel checkpoint before the row goes terminal-success. A Stop
        // landing in the gate-evaluation window above is honored here.
        if (opts.signal?.aborted) {
          return cancelTerminal(deps, runId, log);
        }
        try {
          const info = deps.stmts.markFinalizeRunReadyToPush.run(
            gateOutcome.validatedHeadSha,
            runId,
          );
          // The guarded UPDATE (`status != 'cancelled'`) refuses to resurrect a
          // row the cancel endpoint flipped in the race window after the check
          // above. `changes === 0` means the row is gone or already cancelled —
          // do not announce ready_to_push or fire the auto-push hook.
          if (info && typeof info.changes === 'number' && info.changes === 0) {
            return cancelTerminal(deps, runId, log);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return terminate(
            deps,
            runId,
            'infra_error',
            thrownFailureReason(err),
            `markFinalizeRunReadyToPush failed: ${msg}`,
            log,
          );
        }

        // A run only announces "ready to push to GitHub" once the branch is
        // FULLY validated — both the reviewer AND the CI checks passed on the
        // same commit. A `full` run does that in one pass. A manual
        // checks-only ("Run Tests") or review-only ("Reviewer") run validates
        // a single phase; it must NOT claim ready-to-push until its sibling
        // phase has also passed for the same head (e.g. the operator then
        // runs the other button). The split-button UI surfaces the per-phase
        // done-state ("Tested" / "Reviewed") in the meantime. `validated` is
        // threaded onto the broadcast so live consumers (the sidebar
        // "ready to push" indicator) can distinguish a real full validation
        // from a single-phase park.
        const fullyValidated = isBranchFullyValidated(
          deps,
          sessionId,
          mode,
          gateOutcome.validatedHeadSha,
          runId,
        );
        trace('ready_to_push', {
          round: loopCount,
          fullyValidated,
          head: gateOutcome.validatedHeadSha,
        });
        deps.broadcast({
          type: 'finalize_run_phase_changed',
          run_id: runId,
          session_id: sessionId,
          phase: null,
          status: 'ready_to_push',
          validated: fullyValidated,
        });
        deps.broadcast({
          type: 'finalize_run_completed',
          run_id: runId,
          session_id: sessionId,
          status: 'ready_to_push',
          validated: fullyValidated,
        });
        if (flakeRecovered.length > 0) {
          writeFinalizeFlakeRecoveredTimeline(orchestratorTimelineDeps(deps), {
            sessionId,
            runId,
            round: loopCount,
            jobs: flakeRecovered.map((v) => ({
              jobId: v.jobId,
              matrixKey: v.matrixKey,
              failureCount: v.failureCount,
              failedRounds: v.failedRounds,
              passedRound: v.passedRound,
            })),
          });
        }
        if (qaResult) {
          // After a fix turn that changed nothing, the round's block still says
          // it was sent to the agent.
          const covered = lastQaFollowUp !== null && lastQaFollowUp !== 'fix';
          writeQaOutcomeTimeline(deps, sessionId, runId, qaResult, covered);
        }
        if (fullyValidated) {
          lifecycle.onReadyToPush({ runId });
          writeFinalizeReadyToPushTimeline(orchestratorTimelineDeps(deps), {
            sessionId,
            runId,
            validatedHeadSha: gateOutcome.validatedHeadSha,
            round: loopCount,
            host: opts.project.gitHost === 'agenthub' ? 'agenthub' : 'github',
          });
          const followUpCards = await fileLateFindingFollowUps(
            deps,
            {
              reviewRunId: reviewRunIdFor(deps, sessionId, mode, runId),
              sessionId,
              cardId: opts.card.id,
              projectId: opts.project.id,
              worktreePath,
              headSha: gateOutcome.validatedHeadSha,
              env: spawnEnv,
            },
            log,
          );
          // Awaited so the briefing lands ahead of the push/merge automation's
          // own terminal block. The run is already parked and off the budget
          // clock here, so the bounded LLM wait costs nothing but push latency.
          // The summary is a convenience — a failure must never unwind a run
          // that already passed every gate.
          try {
            const row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
            const summaryQa = row
              ? qaOutcomeForRun(deps.stmts, row, gateOutcome.validatedHeadSha)
              : null;
            await (deps.emitRunSummary ?? emitFinalizeRunSummary)(
              {
                stmts: deps.stmts,
                broadcast: deps.broadcast,
                log,
                newId: deps.newId,
              },
              {
                sessionId,
                runId,
                round: loopCount,
                worktreePath,
                baseBranch: opts.baseBranch,
                headSha: gateOutcome.validatedHeadSha,
                card: opts.card,
                followUpCards,
                deferredParts: listDeferredParts(deps.stmts, {
                  reviewRunId: reviewRunIdFor(deps, sessionId, mode, runId),
                  projectId: opts.project.id,
                }),
                qaOutcome: summaryQa,
                keptResults: listKeptResults(deps.stmts, runId, gateOutcome.validatedHeadSha),
                config: { openaiApiKey: deps.config.openaiApiKey ?? null },
              },
            );
          } catch (err) {
            log(
              `[finalize-orchestrator] run=${runId} end-of-run summary failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          // Push/merge automation only fires on full validation — auto-pushing
          // a single-phase run would ship code that skipped the other gate. The
          // flake gate withholds automation for BOTH a flake-recovered run (a
          // rerun laundered an earlier failure into green) and a `blocked` run
          // (the gate could not prove the run is clean). Either way a human must
          // push manually to acknowledge.
          if (gateBlocksAutomation) {
            log(
              `[finalize-orchestrator] run=${runId} reached ready_to_push but flake gate ` +
                `status=${gate.status}` +
                (gate.reason ? ` (${gate.reason})` : '') +
                (flakeRecovered.length > 0 ? ` [${flakeRecovered.length} job(s)]` : '') +
                `; withholding push automation — human acknowledgement (manual push) required`,
            );
          } else if (qa && (qaResult?.withholdsAutomation ?? finalizeQa?.mode === 'required')) {
            log(
              `[finalize-orchestrator] run=${runId} reached ready_to_push but required QA is ` +
                `${qaResult?.outcome.status ?? 'missing'}; withholding push automation`,
            );
          } else {
            landing = notifyReadyToPushAutomationHook(sessionId, runId);
          }
        } else {
          log(
            `[finalize-orchestrator] run=${runId} mode=${mode} passed its phase ` +
              `(head=${gateOutcome.validatedHeadSha}); awaiting sibling phase before ready-to-push`,
          );
        }
        return { kind: 'ready_to_push', runId };
      }

      // A failed round is not tested, and nothing it booted waits for the fix.
      await cancelQaRound(stepsGreen ? 'superseded' : 'checks_failed');

      // Phase 6: fix dispatch
      // Either steps failed, reviewer requested changes, or both. Build
      // the §7 trigger and inject the message; await turn-end and re-enter
      // the loop. The watchdog is armed inside `dispatchFixMessage` for
      // `ui_button` triggers only.
      const trigger = buildFixTrigger(deps, runId, lastStepOutcome, lastReviewerOutcome, log, {
        reviewRequired,
        checksRequired,
      });
      if (cleanMergeRound && roundCarryOver && baseValidatedAgainst && lastStepOutcome) {
        const failed = lastStepOutcome.failedSteps ?? [];
        const output = (failed.length > 0 ? failed : [lastStepOutcome.failedStep]).flatMap((f) => [
          ...(f?.failureExcerpt ?? []),
          ...(f?.outputTail ?? []),
        ]);
        trigger.cleanMergeClash = await findLandedChanges({
          worktreePath,
          baseBranch: opts.baseBranch,
          fromSha: roundCarryOver.validated.baseSha,
          toSha: baseValidatedAgainst,
          failureOutput: output.join('\n'),
          env: spawnEnv,
        });
        trace('clean_merge', {
          round: loopCount,
          decision: 'clash',
          landed: trigger.cleanMergeClash?.changes.map((c) => c.sha.slice(0, 9)),
        });
      }
      // Pattern-aware escalation: if the reviewer has flagged the same
      // file/area cluster for N consecutive rounds, tell the fixer to stop
      // patching per-line and fix the root cause, and carry the prior rounds'
      // findings for that cluster. Null (no attachment) on a converged history
      // or a CI-only dispatch (history is cleared on approval).
      const escalation = computeRootCauseEscalation(
        reviewClusterHistory,
        rootCauseEscalationRounds,
      );
      if (escalation) {
        trigger.rootCauseEscalation = escalation;
        trace('fix_dispatch', {
          round: loopCount,
          rootCauseEscalation: escalation.clusters,
          recurredRounds: escalation.rounds,
        });
      }
      const convergenceRounds = loopCount - qaFixRounds;
      if (investigateEveryRounds > 0 && convergenceRounds % investigateEveryRounds === 0) {
        trigger.longRunInvestigation = { rounds: convergenceRounds };
        trace('fix_dispatch', { round: loopCount, longRunInvestigation: true });
        log(
          `[finalize-orchestrator] run=${runId} reached round ${loopCount}; ` +
            `asking the session to investigate why the loop is not converging`,
        );
      }
      // Mirror a step failure onto the card — exactly when there IS a
      // failed step AND the fix-dispatch loop is about to run. Reviewer-
      // only `changes_requested` cases (no failed step) are already
      // covered by `onReviewerVerdict` above; we deliberately don't
      // double-comment.
      if (lastStepOutcome?.failedStep) {
        lifecycle.onStepFailed({
          runId,
          stepName: lastStepOutcome.failedStep.name,
          exitCode: lastStepOutcome.failedStep.exitCode,
        });
      }
      if (isTriggerEmpty(trigger)) {
        // Defensive: combined gate said "not green AND approved" but the
        // composer found nothing useful (both step success and reviewer
        // approved with empty threads). The only way this can happen is a
        // bug in upstream logic; surface as failed with a dedicated code so
        // it can't be confused with `review_failed` (real reviewer crash)
        // or `max_fix_iterations` (runaway-loop backstop).
        return terminate(
          deps,
          runId,
          'failed',
          'combined_gate_invariant_violated',
          'combined gate refused but no failure signal to dispatch',
          log,
        );
      }

      trace('fix_dispatch', {
        round: loopCount,
        phase: 'dispatching',
        failedStep: trigger.failedStep?.name ?? null,
        reviewerVerdict: trigger.reviewerVerdict ?? null,
        reviewerThreads: trigger.reviewerThreads?.length ?? 0,
      });

      let fix: FixDispatchResult;
      try {
        fix = await sendFixTurn({ trigger });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return terminate(
          deps,
          runId,
          'infra_error',
          thrownFailureReason(err),
          `fix dispatch threw: ${msg}`,
          log,
        );
      }
      trace('fix_dispatch', { round: loopCount, phase: 'settled', outcome: fix.outcome });
      // stalled → mirror the stall onto the card (the "human walked away" branch)
      // and record the §14 24-hour terminal counter; cancel →
      // cancelTerminal; spawn_failed → dispatch_failure. All handled uniformly.
      const settledOutcome = settleFixDispatchOutcome(fix);
      if (settledOutcome) return settledOutcome;
      // A reviewer-driven fix turn may dispute findings instead of (or as well
      // as) committing. Pair each dispute with the finding it contests so the
      // next pass can re-check it.
      if (trigger.reviewerVerdict === 'changes_requested') {
        pendingDisputes = attachDisputesToFindings(
          detectReviewDisputeBlock(readFixTurnReply(deps, sessionId, fix.messageId, log)),
          reviewClusterHistory[reviewClusterHistory.length - 1]?.findings ?? [],
        );
        if (pendingDisputes.length > 0) {
          trace('review_dispute', { round: loopCount, raised: pendingDisputes.length });
        }
      }
      // `turn_ended` — the session committed (or at least ended its turn).
      // We re-enter at the top of the loop. The next iteration's rebase
      // pass will refresh the worktree state and the reviewer + step
      // verdicts will be reproduced against the new HEAD.
    }

    trace('terminal', { result: 'max_fix_iterations', loops: MAX_FIX_DISPATCH_LOOPS });
    return terminate(
      deps,
      runId,
      'failed',
      // Distinct code from `review_failed` (the reviewer step itself
      // crashing) so dashboards / log queries can tell apart "the LLM
      // reviewer broke" from "the runaway-loop backstop tripped". The
      // backstop should almost never fire — when it does, that's the
      // signal that either the active-time budget is misconfigured or
      // the fix dispatch produced no actual commits across N iterations.
      'max_fix_iterations',
      `fix-dispatch loop hit MAX_FIX_DISPATCH_LOOPS=${MAX_FIX_DISPATCH_LOOPS}`,
      log,
    );
  }; // end driveAttempt

  // Every exit path (terminal, cancel, throw) drops the attempt's fleet prewarm
  // and whatever its QA stage still holds.
  const driveAttempt = async (
    runId: string,
    retryOfRunId: string | null,
    initialSessionId: string | null,
    initialWorktreePath: string | null,
  ): Promise<OrchestratorOutcome> => {
    try {
      return await driveAttemptInner(runId, retryOfRunId, initialSessionId, initialWorktreePath);
    } finally {
      await stopFirstJobs(runId);
      releaseFleetPrewarm(runId);
      const done = (): void => releaseLandingTurn(runId);
      if (landing) void landing.then(done, done);
      else done();
      landing = null;
      await attemptQa?.end();
      attemptQa = null;
    }
  };

  // §10: drive original attempt + generation-aware infra-retry chain
  // The first attempt receives the trigger-time session/worktree (which
  // may be null when the card has no live session — in that case the
  // attempt's session-resolution block spawns one and persists the
  // resolved values onto the row). Each retry attempt inherits whatever
  // the previous one resolved, so spawnSession is NOT re-fired on the
  // retry path.
  //
  // Generation-aware infra-retry chain. Each infra-class terminal may open
  // ONE more retry generation, up to the per-class cap enforced inside
  // `openInfraRetryRun` (generic infra survives one extra reclaim; a known
  // `spot_reclaimed` survives more). This replaces the historical hardcoded
  // single retry so a run that loses its driving agent to BACK-TO-BACK Spot
  // reclaims still recovers instead of terminating green code as infra_error.
  //
  // The metrics `isFamilyTerminal` flag is true only for the attempt that does
  // NOT spawn a further retry — that attempt carries the single
  // `finalize_fix_dispatch_count` sample (§14).
  let currentRunId = runId;
  let currentRetryOf: string | null = opts.retryOfRunId ?? null;
  let attemptSessionId: string | null = opts.sessionId ?? opts.card.session_id ?? null;
  let attemptWorktreePath: string | null = opts.worktreePath ?? null;
  let attempt = await driveAttempt(
    currentRunId,
    currentRetryOf,
    attemptSessionId,
    attemptWorktreePath,
  );

  // Hard backstop on the chain length. `openInfraRetryRun` already enforces a
  // finite per-class generation cap, so under normal operation the natural
  // `!retry` exit below fires first. This bound is pure defense against a
  // cyclic `retry_of_run_id` chain or a cap-logic bug — and it is DERIVED from
  // the live caps (+1) rather than a fixed constant, so an intentionally-raised
  // env cap is never silently truncated below what the operator configured.
  //
  // Crucially, when the backstop is reached we DO NOT just break: we stop
  // opening retries so the current attempt falls through the terminal path
  // below. That guarantees the last-driven attempt always gets its terminal
  // metrics + infra message — the previous fixed-bound loop could open and
  // drive a final retry, then exit the loop without finalizing it.
  const chainBackstop =
    Math.max(
      resolveRetryGenerationCap('container_unavailable'),
      resolveRetryGenerationCap('spot_reclaimed'),
    ) + 1;
  for (let i = 0; ; i++) {
    const isInfraTerminal =
      attempt.kind === 'failed' &&
      attempt.status === 'infra_error' &&
      isInfraFailureReason(attempt.failureReason);

    // Only an infra-class terminal under the hard backstop is eligible for
    // another generation. `openInfraRetryRun` enforces the per-class generation
    // cap (and refuses on a missing parent / raced insert), returning null when
    // no retry should run — in which case this attempt is the family terminal.
    const retry =
      i < chainBackstop && isInfraTerminal && attempt.kind === 'failed'
        ? openInfraRetryRun(
            { stmts: deps.stmts, broadcast: deps.broadcast, newId, now, log },
            {
              parentRunId: currentRunId,
              triggerSource: opts.triggerSource,
              parentFailureReason: attempt.failureReason,
            },
          )
        : null;

    // §14 metric: terminal counters + histograms. Family-terminal iff no
    // further retry will run.
    writeTerminalMetrics(currentRunId, statusFromOutcome(attempt), /* isFamilyTerminal */ !retry);

    if (!retry) {
      // The retry was expected (listeners of finalize_run_completed skipped
      // this failure on that basis) but did not open: say so.
      if (isInfraTerminal && attempt.kind === 'failed') {
        let expected = false;
        try {
          expected =
            infraRetryDecision(deps.stmts, {
              runId: currentRunId,
              status: attempt.status,
              failureReason: attempt.failureReason,
            }).kind === 'will_retry';
        } catch {
          /* best-effort */
        }
        if (expected) {
          let sessionId: string | null = attemptSessionId;
          try {
            const row = deps.stmts.getFinalizeRun.get(currentRunId) as FinalizeRunRow | undefined;
            sessionId = row?.session_id ?? sessionId;
          } catch {
            /* fall back to attemptSessionId */
          }
          deps.broadcast({
            type: FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT,
            run_id: currentRunId,
            ...(sessionId ? { session_id: sessionId } : {}),
            status: attempt.status,
            failure_reason: attempt.failureReason,
          });
        }
      }
      // §10 terminal: an infra failure that exhausted the retry budget
      // surfaces as `infra_error` AND posts a system message into the
      // originating session naming the machine code + escalation hint. No
      // GitHub surfaces touched — Finalize runs entirely pre-PR.
      if (isInfraTerminal && attempt.kind === 'failed') {
        let terminalSessionId: string | null = attemptSessionId;
        try {
          const finalRow = deps.stmts.getFinalizeRun.get(currentRunId) as
            | FinalizeRunRow
            | undefined;
          terminalSessionId = finalRow?.session_id ?? terminalSessionId;
        } catch {
          /* fall back to attemptSessionId */
        }
        postInfraTerminalMessage(
          { stmts: deps.stmts, broadcast: deps.broadcast, log, newId },
          {
            parentRunId: currentRetryOf ?? currentRunId,
            retryRunId: currentRunId,
            sessionId: terminalSessionId,
            cardId: opts.card.id,
            projectId: opts.project.id,
            failureReason: attempt.failureReason,
            detail: attempt.detail,
          },
        );
      }
      return attempt;
    }

    // A retry opened. Inherit whatever the parent resolved mid-attempt
    // (session_id / worktree_path) so spawnSession does NOT re-fire — the
    // session owns the worktree per §6.
    let inheritSessionId: string | null = attemptSessionId;
    let inheritWorktreePath: string | null = attemptWorktreePath;
    try {
      const parentRow = deps.stmts.getFinalizeRun.get(currentRunId) as FinalizeRunRow | undefined;
      inheritSessionId = parentRow?.session_id ?? inheritSessionId;
      inheritWorktreePath = parentRow?.worktree_path ?? inheritWorktreePath;
    } catch (err) {
      log(
        `[finalize-orchestrator] reading parent row=${currentRunId} for retry inheritance threw: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // §14 metric: the retry is a NEW finalize_runs row — record its start so
    // `count(finalize_run_started)` matches `count(finalize_run_completed)`.
    recordRunStarted(
      { stmts: deps.stmts, now, log },
      { projectId: opts.project.id, runId: retry.runId, triggerSource: opts.triggerSource },
    );

    inheritFinalizeRunAbort(currentRunId, retry.runId);
    currentRetryOf = currentRunId;
    currentRunId = retry.runId;
    attemptSessionId = inheritSessionId;
    attemptWorktreePath = inheritWorktreePath;
    attempt = await driveAttempt(
      currentRunId,
      currentRetryOf,
      attemptSessionId,
      attemptWorktreePath,
    );
  }
  // Unreachable: the `for (;;)` loop only exits via the `return attempt` in the
  // terminal (`!retry`) branch, which the backstop guarantees is always taken.
}

/**
 * §3 decision-trace gate. Defaults ON so the implementation→test→review→push
 * path is reconstructable from logs out of the box; the run is infrequent
 * (human- or kanban-triggered) so the ~12-line-per-run volume is cheap.
 * `FINALIZE_TRACE=off` (also `0` / `false`) silences it for a deploy that
 * wants quieter logs.
 */
/** Active org for the runner queue lookup, or undefined before one is selected. */
function activeOrgIdOrUndefined(): string | undefined {
  try {
    return getActiveOrgId() || undefined;
  } catch {
    return undefined;
  }
}

function finalizeTraceEnabled(): boolean {
  const raw = process.env.FINALIZE_TRACE?.trim().toLowerCase();
  return raw !== 'off' && raw !== '0' && raw !== 'false';
}

/**
 * Render a decision record as a single space-delimited `key=value` line.
 * `undefined` / `null` fields are dropped so optional signals don't render
 * as noise.
 *
 * Value encoding keeps the line unambiguously parseable from PM2 logs while
 * staying greppable for the common case:
 *   - A "simple" string (no whitespace, quote, `=`, or backslash — e.g. a
 *     sha, verdict, or single-token name) passes through verbatim.
 *   - Any other string is JSON-encoded, so a value with spaces or newlines
 *     (`failedStep`, `failureReason`, a job/filter name) becomes a quoted,
 *     escaped token rather than spilling into the next field. Without this a
 *     line like `failedStep=npm run test decision=fix_dispatch` would parse
 *     as three bogus fields.
 *   - Non-strings (booleans / numbers / arrays) are JSON-encoded so they're
 *     type-unambiguous.
 */
function formatTraceFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${encodeTraceValue(v)}`)
    .join(' ');
}

/** A string token safe to emit bare in a `key=value` trace line. */
const SAFE_TRACE_TOKEN = /^[^\s"=\\]+$/;

function encodeTraceValue(value: unknown): string {
  if (typeof value === 'string') {
    return SAFE_TRACE_TOKEN.test(value) ? value : JSON.stringify(value);
  }
  return JSON.stringify(value);
}

function orchestratorTimelineDeps(deps: OrchestratorDeps): TimelineMessageDeps {
  return { stmts: deps.stmts, broadcast: deps.broadcast, log: undefined };
}

/**
 * Whether the push gate would send this round back to rebase as things stand:
 * HEAD moved, or the base now collides with the branch. Unknown is no;
 * the gate itself decides.
 */
async function roundIsStale(
  resolveHead: NonNullable<OrchestratorDeps['resolveHeadSha']>,
  round: {
    worktreePath: string;
    headSha: string;
    baseSha: string | null;
    baseBranch: string;
    env: NodeJS.ProcessEnv;
  },
  policy: ReturnType<typeof resolveBaseDriftPolicy>,
): Promise<boolean> {
  try {
    if ((await resolveHead(round.worktreePath, round.env)) !== round.headSha) return true;
    const drift = await inspectBaseDrift({
      worktreePath: round.worktreePath,
      baseBranch: round.baseBranch,
      validatedBaseSha: round.baseSha,
      headSha: round.headSha,
      hazardPaths: policy.hazardPaths,
      env: round.env,
    });
    return drift.kind === 'stale' && decideBaseDriftAction(drift, policy).kind !== 'proceed';
  } catch {
    return false;
  }
}

function setPhase(
  deps: OrchestratorDeps,
  runId: string,
  sessionId: string | null,
  phase: FinalizeRunPhase,
  status: FinalizeRunStatus,
  log: (msg: string) => void,
): void {
  try {
    deps.stmts.updateFinalizeRunPhase.run(phase, status, runId);
  } catch (err) {
    log(
      `[finalize-orchestrator] phase write failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (reapedUnderUs(deps, runId, log)) return;
  deps.broadcast({
    type: 'finalize_run_phase_changed',
    run_id: runId,
    ...(sessionId ? { session_id: sessionId } : {}),
    phase,
    status,
  });
}

/**
 * True when the stuck-run reaper (or the boot sweep) ended this run while the
 * orchestrator was still awaiting a step. The reap is the run's terminal: it
 * already broadcast `infra_error` and kicked a fresh run, and the guarded
 * status writes refused whatever this orchestrator tried to write after it.
 * Callers stop here without a broadcast, timeline message, card comment, or
 * infra retry of their own, any of which would contradict the reap or run the
 * same head twice.
 */
function reapedUnderUs(deps: OrchestratorDeps, runId: string, log: (msg: string) => void): boolean {
  let row: FinalizeRunRow | undefined;
  try {
    row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  } catch {
    return false;
  }
  if (!isInterruptedFinalizeRun(row)) return false;
  log(
    `[finalize-orchestrator] run=${runId} was reaped while in flight; leaving its terminal as is`,
  );
  return true;
}

/** The reason for something that threw on the Hub: its disk was full, or anything else. */
function thrownFailureReason(err: unknown): 'disk_full' | 'container_unavailable' {
  return isDiskFullError(err) ? 'disk_full' : 'container_unavailable';
}

function terminate(
  deps: OrchestratorDeps,
  runId: string,
  status: FinalizeRunStatus,
  failureReason: string,
  detail: string,
  log: (msg: string) => void,
  completedExtra?: Record<string, unknown>,
): OrchestratorOutcome {
  if (reapedUnderUs(deps, runId, log)) return { kind: 'cancelled', runId };
  try {
    deps.stmts.failFinalizeRun.run(status, failureReason, runId);
  } catch (err) {
    log(
      `[finalize-orchestrator] failFinalizeRun failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  mirrorTerminalFailureOnCard(deps, runId, status, failureReason, detail);
  const row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  // Reconcile step rows to the run's terminal truth: backfill the failed-step
  // summary and sweep any sibling shards left non-terminal (v2 matrix runs go
  // terminal on the first shard failure while siblings are still in flight).
  reconcileFinalizeRunTerminalSteps(deps, runId, row?.session_id ?? null);
  deps.broadcast({
    type: 'finalize_run_phase_changed',
    run_id: runId,
    ...(row?.session_id ? { session_id: row.session_id } : {}),
    phase: null,
    status,
    failure_reason: failureReason,
  });
  deps.broadcast({
    type: 'finalize_run_completed',
    run_id: runId,
    ...(row?.session_id ? { session_id: row.session_id } : {}),
    status,
    failure_reason: failureReason,
    ...completedExtra,
  });
  try {
    writeFinalizeRunTerminalTimeline(orchestratorTimelineDeps(deps), {
      sessionId: row?.session_id,
      runId,
      status,
      failureReason,
      failureDetail: failureReason === 'fix_engine_error' ? detail : null,
      round: readFinalizeLoopRound(row),
    });
  } catch {
    /* best-effort */
  }
  return { kind: 'failed', runId, status, failureReason, detail };
}

function cancelTerminal(
  deps: OrchestratorDeps,
  runId: string,
  log: (msg: string) => void,
): OrchestratorOutcome {
  if (reapedUnderUs(deps, runId, log)) return { kind: 'cancelled', runId };
  try {
    deps.stmts.failFinalizeRun.run('cancelled', 'cancelled', runId);
  } catch (err) {
    log(
      `[finalize-orchestrator] failFinalizeRun (cancelled) failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  // A cancel can land while CI shards are mid-flight; sweep the stranded step
  // rows to terminal so the checks panel doesn't show them running forever.
  reconcileFinalizeRunTerminalSteps(deps, runId, row?.session_id ?? null);
  deps.broadcast({
    type: 'finalize_run_phase_changed',
    run_id: runId,
    ...(row?.session_id ? { session_id: row.session_id } : {}),
    phase: null,
    status: 'cancelled',
    failure_reason: 'cancelled',
  });
  deps.broadcast({
    type: 'finalize_run_completed',
    run_id: runId,
    ...(row?.session_id ? { session_id: row.session_id } : {}),
    status: 'cancelled',
  });
  try {
    writeFinalizeRunTerminalTimeline(orchestratorTimelineDeps(deps), {
      sessionId: row?.session_id,
      runId,
      status: 'cancelled',
      failureReason: 'cancelled',
      round: readFinalizeLoopRound(row),
    });
  } catch {
    /* best-effort */
  }
  return { kind: 'cancelled', runId };
}

/**
 * Read the current `active_seconds_consumed` and return true if it has
 * crossed the budget. The orchestrator does NOT bill active time itself
 * — every phase module bills its own units; this helper only reads back
 * the running total against the cap.
 *
 * §13: the cap is shared across the original run and its one infra
 * retry. We defer to {@link budgetIsExhausted} (from `budget.ts`),
 * which walks `retry_of_run_id` and sums the family total — the retry
 * does NOT get a fresh 60-min budget.
 */
function budgetExhausted(
  deps: OrchestratorDeps,
  runId: string,
  budgetSeconds: number,
  log: (msg: string) => void,
): boolean {
  return budgetIsExhausted(deps.stmts, runId, budgetSeconds, log);
}

/**
 * Terminal-state writer specialized for the §13 budget timeout. Posts
 * a system message into the originating session with the last attempt's
 * output tail (so the human / autonomous agent can see what was
 * happening when the budget ran out) and then drops into the
 * standard {@link terminate} path with `status = 'timed_out'`.
 *
 * Session message is best-effort: a missing `sessionId` (defensive —
 * shouldn't happen at this point in the state machine) or a DB hiccup
 * just skips the message and proceeds with the terminal write.
 */
function timeoutTerminal(
  deps: OrchestratorDeps,
  runId: string,
  opts: OrchestratorOptions,
  sessionId: string | null,
  budgetSeconds: number,
  lastStepOutcome: StepRunResult | null,
  log: (msg: string) => void,
): OrchestratorOutcome {
  postBudgetTimeoutMessageIfPossible(
    deps,
    runId,
    opts,
    sessionId,
    budgetSeconds,
    lastStepOutcome,
    log,
  );
  return terminate(
    deps,
    runId,
    'timed_out',
    'timeout',
    `active-time budget of ${budgetSeconds}s exhausted`,
    log,
  );
}

/**
 * Best-effort: drop a §13 timeout message into the originating
 * session, carrying the last attempt's output tail. The orchestrator
 * calls this from every code path that surfaces a budget timeout
 * (top-of-loop guard, rebase timeout, step-phase timeout) so the
 * dispatched message is consistent regardless of WHERE the budget
 * tripped.
 *
 * The session keeps its worktree on terminal — the session owns the
 * worktree and the orchestrator never touches it on shutdown (§13:
 * "container torn down, worktree state preserved").
 */
function postBudgetTimeoutMessageIfPossible(
  deps: OrchestratorDeps,
  runId: string,
  opts: OrchestratorOptions,
  sessionId: string | null,
  budgetSeconds: number,
  lastStepOutcome: StepRunResult | null,
  log: (msg: string) => void,
  // Which clock tripped. Defaults to the §13 active-time budget. The
  // step/job phase passes `pipeline_step` so a single CI step running past
  // the per-run `timeout_minutes` wall-clock cap is NOT mislabeled as the
  // active-time budget being exhausted (which it was not).
  timeout?: { class: 'pipeline_step'; timeoutMinutes: number },
): void {
  if (!sessionId) return;
  let activeSecondsConsumed = budgetSeconds;
  try {
    activeSecondsConsumed = getRunFamilyActiveSeconds(deps.stmts, runId);
  } catch {
    /* best-effort */
  }
  try {
    postTimeoutDispatchMessage(
      { stmts: deps.stmts, broadcast: deps.broadcast, log },
      {
        runId,
        sessionId,
        cardId: opts.card.id,
        projectId: opts.project.id,
        timeoutClass: timeout?.class ?? 'active_budget',
        budgetSeconds,
        activeSecondsConsumed,
        ...(timeout ? { timeoutMinutes: timeout.timeoutMinutes } : {}),
        lastOutputTail: lastStepOutcome?.failedStep?.outputTail,
        lastStepName: lastStepOutcome?.failedStep?.name,
        lastStepExitCode: lastStepOutcome?.failedStep?.exitCode,
        lastStepTimeout: lastStepOutcome?.failedStep?.timeout,
      },
    );
  } catch (err) {
    log(
      `[finalize-orchestrator] timeout message post failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Map a phase module's failure_reason to a top-level orchestrator
 * outcome AND emit the run-terminal broadcast pair (`finalize_run_phase_changed`
 * + `finalize_run_completed`). Sub-phase modules already wrote the row's
 * terminal status via their own `failFinalizeRun` call — this helper
 * does NOT re-write the DB (avoiding double `ended_at` updates), but it
 * DOES guarantee subscribers see the `finalize_run_completed` event
 * regardless of which phase produced the failure. Without this, clients
 * subscribing only to `finalize_run_completed` (the canonical "this run
 * is over" signal) would silently never hear about rebase / review /
 * step-timeout failures.
 *
 * The status column on `finalize_runs` already reflects whatever the
 * sub-phase set; we mirror it here for the broadcast payload so the UI
 * doesn't need a row re-read to render the terminal state.
 */
/**
 * Best-effort: drop a §review-stall message into the originating session so
 * the human knows the reviewer step could not complete for an INFRA reason
 * (engine timeout / quota / auth exhaustion) — NOT because their change was
 * rejected — and how to resume.
 *
 * This writes the session-timeline notice; the mobile push is dispatched
 * separately by the broadcast→push bridge (server/push.ts mapBroadcastToPush,
 * keyed on the `finalize_run_completed` broadcast's `failure_reason`), so both
 * the in-app timeline and a notification fire. Whether these warrant their own
 * dedicated PushEventType (vs. reusing `awaiting_feedback`) is tracked in
 * AH-1881.
 */
function postReviewStalledNotice(
  deps: OrchestratorDeps,
  runId: string,
  detail: string | undefined,
  log: (msg: string) => void,
): void {
  try {
    const row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
    const sessionId = row?.session_id ?? null;
    if (!sessionId) return;
    const cause =
      detail && detail.trim().length > 0
        ? detail.trim()
        : 'the reviewer turn could not complete on any available engine';
    writeFinalizeTimelineMessage(
      { stmts: deps.stmts, broadcast: deps.broadcast, log },
      {
        sessionId,
        kind: 'finalize_review_stalled',
        content:
          'Finalize paused — the reviewer step could not complete for an infrastructure reason, ' +
          'not a problem with your code. Your changes were NOT rejected. ' +
          `Cause: ${cause}. Re-run Finalize once a review engine has quota/availability again.`,
        payload: { runId, reason: 'review_stalled', cause },
      },
    );
  } catch (err) {
    log(
      `[finalize-orchestrator] review-stalled notice post failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Summarise the recurring cluster from a run's current reviewer threads: the
 * distinct files the latest round flagged, most-flagged first. Best-effort —
 * returns an empty string if there are no threads or the read fails.
 */
function summariseRecurringCluster(deps: OrchestratorDeps, runId: string): string {
  try {
    const rows = deps.stmts.listReviewerThreadsForRun.all(runId) as Array<{
      file_path?: string | null;
    }>;
    const counts = new Map<string, number>();
    for (const r of rows) {
      const f = (r.file_path ?? '').trim();
      if (!f) continue;
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
    const files = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
    if (files.length === 0) return '';
    const shown = files.slice(0, 3).join(', ');
    return files.length > 3 ? `${shown} (+${files.length - 3} more)` : shown;
  } catch {
    return '';
  }
}

/**
 * Non-convergence escalation. The reviewer has requested changes for
 * `rounds` consecutive rounds; stop the auto-loop and hand back to a human
 * with a timeline notice naming the recurring cluster, terminating the run as
 * `review_not_converging` (distinct from `review_failed` and `review_stalled`).
 */
function escalateNonConvergentReview(
  deps: OrchestratorDeps,
  runId: string,
  sessionId: string | null,
  rounds: number,
  log: (msg: string) => void,
): OrchestratorOutcome {
  const cluster = summariseRecurringCluster(deps, runId);
  try {
    if (sessionId) {
      const clusterLine = cluster
        ? ` The reviewer keeps flagging the same area: ${cluster} — likely one root cause the per-line fixes are only chipping at.`
        : '';
      writeFinalizeTimelineMessage(
        { stmts: deps.stmts, broadcast: deps.broadcast, log },
        {
          sessionId,
          kind: 'finalize_review_not_converging',
          content:
            `Finalize paused — review is not converging: the reviewer has requested changes ${rounds} rounds running.` +
            clusterLine +
            ' Rather than burn the whole time budget, this is handed back for a human to look at the root cause before re-running Finalize.',
          payload: { runId, reason: 'review_not_converging', rounds, cluster: cluster || null },
        },
      );
    }
  } catch (err) {
    log(
      `[finalize-orchestrator] non-convergence notice post failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return terminate(
    deps,
    runId,
    'failed',
    'review_not_converging',
    `reviewer requested changes ${rounds} consecutive rounds${cluster ? ` (recurring cluster: ${cluster})` : ''}`,
    log,
  );
}

function readReviewHistory(
  deps: OrchestratorDeps,
  runId: string,
  log: (msg: string) => void,
): { rounds: FinalizeReviewRoundRow[]; findings: FinalizeReviewFindingRow[] } | null {
  const { listFinalizeReviewRoundsForRun, listFinalizeReviewFindingsForRun } = deps.stmts;
  if (!listFinalizeReviewRoundsForRun || !listFinalizeReviewFindingsForRun) return null;
  try {
    return {
      rounds: listFinalizeReviewRoundsForRun.all(runId) as FinalizeReviewRoundRow[],
      findings: listFinalizeReviewFindingsForRun.all(runId) as FinalizeReviewFindingRow[],
    };
  } catch (err) {
    log(
      `[finalize-orchestrator] review history read failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return null;
  }
}

/** Files the round about to be reviewed must sweep. */
function nextReviewSweep(
  deps: OrchestratorDeps,
  runId: string,
  escalationRounds: number,
  log: (msg: string) => void,
): ReviewSweepFile[] {
  const history = readReviewHistory(deps, runId, log);
  return history ? planReviewSweep(history.rounds, history.findings, escalationRounds) : [];
}

interface StuckRound {
  review: StuckReview;
  round: FinalizeReviewRoundRow;
  findings: FinalizeReviewFindingRow[];
}

/** Set when the round just reviewed still blocks on a file an earlier round swept. */
function readStuckReview(
  deps: OrchestratorDeps,
  runId: string,
  log: (msg: string) => void,
): StuckRound | null {
  const history = readReviewHistory(deps, runId, log);
  const round = history?.rounds[history.rounds.length - 1];
  if (!history || !round) return null;
  const review = findStuckReview(history.rounds, history.findings);
  if (!review) return null;
  return { review, round, findings: blockingFindings(history.findings, round.round) };
}

/**
 * End the run and ask a person. The stop is recorded on the round before the
 * terminal broadcast, because needs-input and the automation gate read it.
 */
function stopForStuckReview(
  deps: OrchestratorDeps,
  runId: string,
  sessionId: string | null,
  { review, round, findings }: StuckRound,
  log: (msg: string) => void,
): OrchestratorOutcome {
  let decision: StuckReviewDecision | null = null;
  try {
    if (sessionId && deps.stmts.setFinalizeReviewRoundStuckFiles) {
      deps.stmts.setFinalizeReviewRoundStuckFiles.run(JSON.stringify(review.files), round.id);
      decision = { sessionId, files: review.files, findingCount: findings.length };
    }
  } catch (err) {
    log(
      `[finalize-orchestrator] stuck review write failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  writeFinalizeTimelineMessage(orchestratorTimelineDeps(deps), {
    sessionId,
    kind: 'finalize_review_not_converging',
    content: buildStuckReviewNotice(review, findings),
    payload: {
      runId,
      reason: REVIEW_NOT_CONVERGING_REASON,
      rounds: review.rounds,
      cluster: review.files.join(', '),
      ...(decision ? { decision } : {}),
    },
  });
  return terminate(
    deps,
    runId,
    'failed',
    REVIEW_NOT_CONVERGING_REASON,
    `review still blocks on ${review.files.join(', ')} after a sweep round`,
    log,
  );
}

/** Tell the session about a QA outcome a person should know of. */
function writeQaOutcomeTimeline(
  deps: OrchestratorDeps,
  sessionId: string,
  runId: string,
  result: FinalizeQaRoundResult,
  /** The round's block already says this. */
  coveredByRound: boolean,
): void {
  const content = describeFinalizeQaOutcome(result);
  if (!content) return;
  writeFinalizeTimelineMessage(orchestratorTimelineDeps(deps), {
    sessionId,
    kind: 'finalize_qa_outcome',
    content,
    payload: { runId, outcome: result.outcome, coveredByRound },
  });
}

/**
 * The session agent's reply to a fix dispatch: every assistant message after
 * the dispatch row. Best-effort; a read failure is an empty reply, so it holds
 * no dispute.
 */
function readFixTurnReply(
  deps: OrchestratorDeps,
  sessionId: string | null,
  dispatchMessageId: string,
  log: (msg: string) => void,
): string {
  if (!sessionId || !dispatchMessageId) return '';
  try {
    const rows = deps.stmts.getMessages.all(sessionId) as Array<{
      id: string;
      role: string;
      content: string | null;
    }>;
    const start = rows.findIndex((r) => r.id === dispatchMessageId);
    if (start < 0) return '';
    return rows
      .slice(start + 1)
      .filter((r) => r.role === 'assistant' && typeof r.content === 'string')
      .map((r) => r.content as string)
      .join('\n\n');
  } catch (err) {
    log(
      `[finalize-orchestrator] dispute read failed for session=${sessionId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return '';
  }
}

/**
 * Stop a run with required QA as `disputed`: QA upheld a finding the agent
 * disputed. Unlike a disputed review this always goes to a person, also in an
 * epic: a manager's ruling settles review findings, and QA reads none.
 */
function stopForDisputedQa(
  deps: OrchestratorDeps,
  runId: string,
  sessionId: string,
  { outcome }: FinalizeQaRoundResult,
  log: (msg: string) => void,
): OrchestratorOutcome {
  writeFinalizeTimelineMessage(orchestratorTimelineDeps(deps), {
    sessionId,
    kind: 'finalize_qa_outcome',
    content: describeQaDisputeStop(outcome),
    payload: { runId, outcome, coveredByRound: true },
  });
  const detail = outcome.reason ?? 'QA upheld a disputed finding';
  return terminate(deps, runId, REVIEW_DISPUTED_STATUS, QA_DISPUTED_REASON, detail, log);
}

/**
 * Stop the run as `disputed`: the reviewer upheld findings the agent disputed.
 * Posts the disagreement to the session so the human can rule on it; the
 * terminal broadcast drives the session's "Disputed" state and notification.
 */
function stopForDisputedReview(
  deps: OrchestratorDeps,
  runId: string,
  sessionId: string | null,
  upheld: readonly UpheldDispute[],
  log: (msg: string) => void,
): OrchestratorOutcome {
  try {
    if (sessionId) {
      writeFinalizeTimelineMessage(
        { stmts: deps.stmts, broadcast: deps.broadcast, log },
        {
          sessionId,
          kind: 'finalize_review_disputed',
          content: buildDisputedNotice(upheld),
          payload: {
            runId,
            reason: REVIEW_DISPUTED_REASON,
            decision: { sessionId },
            disputes: upheld.map((u) => ({
              file_path: u.dispute.file_path,
              line_start: u.dispute.line_start,
              line_end: u.dispute.line_end,
              reason: u.dispute.reason,
              finding: u.upheld,
              raised_by: u.dispute.raised_by ?? null,
            })),
          },
        },
      );
    }
  } catch (err) {
    log(
      `[finalize-orchestrator] dispute notice post failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  let managed = false;
  try {
    managed = !!sessionId && deps.epicManagerHandlesDispute?.(sessionId) === true;
  } catch {
    managed = false;
  }
  return terminate(
    deps,
    runId,
    REVIEW_DISPUTED_STATUS,
    REVIEW_DISPUTED_REASON,
    `reviewer upheld ${upheld.length} disputed finding${upheld.length === 1 ? '' : 's'}: ${upheld
      .map((u) => u.dispute.file_path)
      .join(', ')}`,
    log,
    // The epic manager is woken by this broadcast either way; only the
    // person's push is held back.
    managed ? { suppressPush: true, epic_manager_handles: true } : undefined,
  );
}

function readFindingFeedback(
  deps: OrchestratorDeps,
  runId: string,
  sessionId: string | null,
  log: (msg: string) => void,
): HumanFindingFeedback {
  if (!sessionId || !deps.loadFindingFeedback) return EMPTY_FINDING_FEEDBACK;
  try {
    return deps.loadFindingFeedback({ sessionId, runId, before: Date.now() });
  } catch (err) {
    log(
      `[finalize-orchestrator] finding feedback read failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return EMPTY_FINDING_FEEDBACK;
  }
}

/** Mark the replies this pass was given as weighed, with what came of each. Best-effort. */
function recordFindingFeedbackOutcomes(
  deps: OrchestratorDeps,
  runId: string,
  round: number,
  feedback: HumanFindingFeedback,
  disputes: readonly ReviewDispute[],
  upheld: readonly UpheldDispute[],
  log: (msg: string) => void,
): void {
  if (!deps.recordFindingFeedback || !hasFindingFeedback(feedback)) return;
  try {
    const passFindings = deps.stmts.listReviewerThreadsForRun.all(runId) as Array<{
      id: string;
      file_path: string | null;
      line_start: number | null;
      line_end: number | null;
      body: string | null;
    }>;
    deps.recordFindingFeedback({
      runId,
      round,
      outcomes: settleFindingFeedback(feedback, disputes, upheld, passFindings),
    });
  } catch (err) {
    log(
      `[finalize-orchestrator] finding feedback record failed for run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function readSettledDisputes(
  deps: OrchestratorDeps,
  sessionId: string | null,
  log: (msg: string) => void,
): SettledDispute[] | undefined {
  if (!sessionId || !deps.loadSettledDisputes) return undefined;
  try {
    const settled = deps.loadSettledDisputes(sessionId);
    return settled.length > 0 ? settled : undefined;
  } catch (err) {
    log(
      `[finalize-orchestrator] settled dispute read failed for session=${sessionId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return undefined;
  }
}

function outcomeFromFailed(
  deps: OrchestratorDeps,
  runId: string,
  failureReason: string,
  detail?: string,
  log: (msg: string) => void = () => {},
): OrchestratorOutcome {
  if (reapedUnderUs(deps, runId, log)) return { kind: 'cancelled', runId };
  const status: FinalizeRunStatus =
    failureReason === 'timeout'
      ? 'timed_out'
      : failureReason === 'container_unavailable' ||
          failureReason === 'worktree_create_failed' ||
          failureReason === 'github_push_5xx' ||
          // A reviewer turn that stalled on infrastructure (timeout / quota /
          // auth with no failover) is not a code failure — mirror the
          // `infra_error` status the reviewer-dispatch terminate wrote so the
          // broadcast payload matches the durable row.
          failureReason === 'review_stalled' ||
          failureReason === 'reviewer_model_unavailable' ||
          failureReason === 'reviewer_worktree_unreadable' ||
          failureReason === 'reviewer_hub_access'
        ? 'infra_error'
        : 'failed';
  // Tell the user, in the session timeline, that the reviewer step could not
  // complete for an INFRA reason (not their code) and how to resume. Matches
  // the finalize-stall precedent (timeline-only; the finalize push taxonomy
  // was retired). Best-effort — a failed notice must never block the terminal.
  if (failureReason === 'review_stalled') {
    postReviewStalledNotice(deps, runId, detail, log);
  }
  mirrorTerminalFailureOnCard(deps, runId, status, failureReason, detail);
  let row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  // Defensive terminal write. The v1 sub-phases write the row's terminal
  // status themselves (their `terminate()` calls `failFinalizeRun`), but the
  // v2 job path defers the run-level write to the orchestrator
  // (job-runner passes `deferRunTerminal: true` — see
  // RunStepsSequenceOptions.deferRunTerminal). Before this guard, a v2
  // `timeout` outcome reached here with NOBODY having written the row:
  // broadcasts fired once, but the durable row stayed `status='running'`
  // forever, parking the run (and its session) permanently (run 0e803638,
  // 2026-07-08). If the row is still non-terminal, this call is the single
  // owner of the terminal write; if the sub-phase already wrote it, we skip
  // — preserving the no-double-`ended_at` contract documented below.
  if (row && !FINALIZE_TERMINAL_STATUSES.includes(row.status)) {
    try {
      deps.stmts.failFinalizeRun.run(status, failureReason, runId);
      row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
      log(
        `[finalize-orchestrator] outcomeFromFailed wrote terminal status=${status} ` +
          `reason=${failureReason} for run=${runId} (sub-phase deferred the run-level write)`,
      );
    } catch (err) {
      log(
        `[finalize-orchestrator] outcomeFromFailed terminal write failed for run=${runId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  // Reconcile step rows even though the sub-phase wrote the terminal status:
  // backfill the failed-step summary and sweep any step rows the sub-phase left
  // non-terminal (a v2 matrix shard fails the run while siblings still run).
  reconcileFinalizeRunTerminalSteps(deps, runId, row?.session_id ?? null);
  // Mirror what `terminate()` emits so subscribers see the same shape on
  // every terminal path, regardless of which phase produced the failure.
  // The sub-phase normally wrote the row's terminal status (status,
  // failure_reason, ended_at); the guard above covers the deferred v2 path.
  deps.broadcast({
    type: 'finalize_run_phase_changed',
    run_id: runId,
    ...(row?.session_id ? { session_id: row.session_id } : {}),
    phase: null,
    status,
    failure_reason: failureReason,
  });
  deps.broadcast({
    type: 'finalize_run_completed',
    run_id: runId,
    ...(row?.session_id ? { session_id: row.session_id } : {}),
    status,
    failure_reason: failureReason,
  });
  return { kind: 'failed', runId, status, failureReason, detail };
}

/**
 * Post a compact failure comment on the kanban card. Skips statuses that
 * have their own dedicated lifecycle hooks (`onStalled`, `onPushed`) or
 * that are user-initiated (`cancelled`).
 */
function mirrorTerminalFailureOnCard(
  deps: OrchestratorDeps,
  runId: string,
  status: FinalizeRunStatus,
  failureReason: string,
  detail?: string,
): void {
  if (status === 'cancelled' || status === 'stalled_no_response' || status === 'pushed') {
    return;
  }
  const lifecycle = deps.cardLifecycle ?? NOOP_CARD_LIFECYCLE;
  try {
    lifecycle.onTerminalFailed({ runId, status, failureReason, detail });
  } catch {
    // Card comments are cosmetic — never fail the run.
  }
}

/**
 * Whether the branch is FULLY validated (reviewer approved AND CI checks
 * passed against the same commit) as of this run reaching its push gate.
 *
 *   - `full` runs validate both phases in one pass → always true.
 *   - `checks` / `review` runs validate a single phase. They are only fully
 *     validated when the SIBLING phase already passed for the same
 *     `validated_head_sha` (e.g. the operator ran the other split button
 *     with no commits in between). Otherwise the branch has passed one gate
 *     but not the other, so we hold back the "ready to push" announcement.
 *
 * The sibling lookup reuses the per-phase pickers
 * (`getLatestChecksRunForSession` / `getLatestReviewRunForSession`), which
 * each include `full` runs, so a prior full pass also counts as the sibling.
 */
function isBranchFullyValidated(
  deps: OrchestratorDeps,
  sessionId: string | null,
  mode: FinalizeRunMode,
  validatedHeadSha: string,
  currentRunId: string,
): boolean {
  if (mode === 'full') return true;
  if (!sessionId) return false;
  const siblingStmt =
    mode === 'checks'
      ? deps.stmts.getLatestReviewRunForSession
      : deps.stmts.getLatestChecksRunForSession;
  const sibling = siblingStmt.get(sessionId) as FinalizeRunRow | undefined;
  if (!sibling || sibling.id === currentRunId) return false;
  const siblingPassed = sibling.status === 'ready_to_push' || sibling.status === 'pushed';
  return siblingPassed && sibling.validated_head_sha === validatedHeadSha;
}

/** The run whose review vouches for this branch: the sibling for a checks-only run. */
function reviewRunIdFor(
  deps: OrchestratorDeps,
  sessionId: string | null,
  mode: FinalizeRunMode,
  runId: string,
): string {
  if (mode !== 'checks' || !sessionId) return runId;
  const sibling = deps.stmts.getLatestReviewRunForSession.get(sessionId) as
    | FinalizeRunRow
    | undefined;
  return sibling?.id ?? runId;
}

/** Never throws: a card that could not be filed must not unwind a passed run. */
async function fileLateFindingFollowUps(
  deps: OrchestratorDeps,
  args: FileLateFindingFollowUpsArgs,
  log: (msg: string) => void,
): Promise<FinalizeFollowUpCard[]> {
  if (!deps.fileLateFindingFollowUps) return [];
  try {
    return await deps.fileLateFindingFollowUps(args);
  } catch (err) {
    log(
      `[finalize-orchestrator] run=${args.reviewRunId} late finding follow-up failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return [];
  }
}

/**
 * Build the §7 fix-dispatch trigger from the last step + reviewer
 * outcomes. Pulls reviewer threads from the DB so the composer renders
 * the canonical row shape (not the input shape from `runReviewer`).
 */
/**
 * True when the run row already carries a terminal status (a sub-phase stamped
 * it). Such a run cannot loop again; a lookup failure reads as not terminal.
 */
/**
 * Persist the round's selection manifest on the run row. Best effort: a
 * failed write only loses the record, never changes what runs.
 */
function writeTestSelection(
  deps: OrchestratorDeps,
  runId: string,
  selection: TestSelection,
  log: (msg: string) => void,
): void {
  const stmt = deps.stmts.setFinalizeRunTestSelection;
  if (!stmt) return;
  try {
    stmt.run(JSON.stringify(selection), runId);
  } catch (err) {
    log(
      `[finalize-orchestrator] test_selection write failed run=${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function runRowIsTerminal(deps: OrchestratorDeps, runId: string): boolean {
  try {
    const row = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
    return !!row && FINALIZE_TERMINAL_STATUSES.includes(row.status);
  } catch {
    return false;
  }
}

function buildFixTrigger(
  deps: OrchestratorDeps,
  runId: string,
  stepOutcome: StepRunResult | null,
  reviewerOutcome: ReviewerDispatchOutcome | null,
  log: (msg: string) => void,
  phases: { reviewRequired: boolean; checksRequired: boolean } = {
    reviewRequired: true,
    checksRequired: true,
  },
  qa: QaFixFindings | null = null,
): FixDispatchTrigger {
  // QA only runs once review and CI passed, so their signals say nothing here.
  if (qa) return { qa };
  const trigger: FixDispatchTrigger = {};
  // Only surface signals from phases this run actually executed. A
  // `checks`-mode run synthesizes an approved verdict (never ran the
  // reviewer); a `review`-mode run synthesizes a green step outcome
  // (never ran CI). Including a synthesized signal would render a
  // misleading "reviewer approved" / "all checks passed" line in the
  // fix-dispatch message.
  if (phases.checksRequired && stepOutcome?.failedStep) {
    if (stepOutcome.status === 'timeout') {
      trigger.stepTimedOut = stepOutcome.failedStep.timeout ?? { limitMs: 0, elapsedMs: 0 };
    }
    trigger.failedStep = {
      phase: 'tasks',
      name: stepOutcome.failedStep.name,
      exitCode: stepOutcome.failedStep.exitCode,
      outputTail: stepOutcome.failedStep.outputTail,
      ...(stepOutcome.failedStep.failureExcerpt?.length
        ? { failureExcerpt: stepOutcome.failedStep.failureExcerpt }
        : {}),
      ...(stepOutcome.failedStep.jobId ? { jobId: stepOutcome.failedStep.jobId } : {}),
      ...(stepOutcome.failedStep.matrixKey ? { matrixKey: stepOutcome.failedStep.matrixKey } : {}),
    };
    // When several parallel jobs failed in the same round, the scheduler
    // already waited for all of them before we got here — surface every red in
    // one dispatch so the agent fixes them together instead of one-per-round.
    if (stepOutcome.failedSteps && stepOutcome.failedSteps.length >= 2) {
      trigger.failedSteps = stepOutcome.failedSteps.map((fs) => ({
        phase: 'tasks' as const,
        name: fs.name,
        exitCode: fs.exitCode,
        outputTail: fs.outputTail,
        ...(fs.failureExcerpt?.length ? { failureExcerpt: fs.failureExcerpt } : {}),
        ...(fs.jobId ? { jobId: fs.jobId } : {}),
        ...(fs.matrixKey ? { matrixKey: fs.matrixKey } : {}),
      }));
    }
  }
  if (phases.reviewRequired && reviewerOutcome?.kind === 'success') {
    trigger.reviewerVerdict = reviewerOutcome.verdict;
    try {
      trigger.reviewerThreads = deps.stmts.listReviewerThreadsForRun.all(runId) as never;
    } catch (err) {
      log(
        `[finalize-orchestrator] listReviewerThreadsForRun failed for run=${runId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      trigger.reviewerThreads = [];
    }
  }
  return trigger;
}

function isTriggerEmpty(trigger: FixDispatchTrigger): boolean {
  if (trigger.failedStep || trigger.qa || trigger.testData) return false;
  if (trigger.reviewerVerdict === 'changes_requested') return false;
  if (trigger.reviewerThreads && trigger.reviewerThreads.length > 0) return false;
  return true;
}

/**
 * Map an {@link OrchestratorOutcome} to the string the §14 metrics
 * pipeline records for the run's terminal state. `reused` is omitted
 * from metrics — the original row's terminal write already produced the
 * count, and double-counting a reused row would skew the funnel.
 */
function statusFromOutcome(outcome: OrchestratorOutcome): string | undefined {
  switch (outcome.kind) {
    case 'ready_to_push':
      return 'ready_to_push';
    case 'pushed':
      return 'pushed';
    case 'cancelled':
      return 'cancelled';
    case 'stalled':
      return 'stalled_no_response';
    case 'failed':
      return outcome.status;
    case 'reused':
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Default head-resolver — `git rev-parse HEAD` on the worktree. Tests
 * inject a deterministic stub.
 */
async function defaultResolveHeadSha(
  worktreePath: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await execGit(['rev-parse', 'HEAD'], {
    cwd: worktreePath,
    env,
    timeout: 30_000,
    maxBuffer: 1 * 1024 * 1024,
  });
  return stdout.trim();
}

/** Cap on porcelain lines woven into the no-progress nudge body. */
const UNCOMMITTED_SUMMARY_MAX_LINES = 20;

/**
 * Default uncommitted-work probe — `git status --porcelain` on the worktree.
 * Counts staged, unstaged, and untracked changes (untracked new test files are
 * the common "forgot to commit" case). Best-effort: a probe error reports clean
 * so the guard falls back to its historical terminate-immediately behavior
 * rather than nudging on bad signal. Tests inject a deterministic stub.
 */
async function defaultResolveUncommittedChanges(
  worktreePath: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ dirty: boolean; summary: string[] }> {
  try {
    const { stdout } = await execGit(['status', '--porcelain'], {
      cwd: worktreePath,
      env,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const lines = stdout
      .split('\n')
      .map((l) => l.replace(/\s+$/, ''))
      .filter((l) => l.length > 0);
    return { dirty: lines.length > 0, summary: lines.slice(0, UNCOMMITTED_SUMMARY_MAX_LINES) };
  } catch {
    return { dirty: false, summary: [] };
  }
}

/**
 * Fix-turn body for the §6 no-progress nudge. Feeds the `fix_no_progress`
 * diagnostic back to the session so it can repair the state instead of the run
 * dead-ending. Wording depends on the worktree:
 *   - dirty → name the uncommitted files and ask it to commit them (Finalize
 *     reviews and pushes commits, never the working tree).
 *   - clean → the fix produced no commit on this branch (or committed to a
 *     different one); ask it to check and re-create the commit here.
 */
function buildNoProgressNudgeBody(
  branch: string,
  dirty: boolean,
  summary: string[],
  /** Whether the run fails without a commit; it does not after some QA rounds. */
  runFails = true,
): string {
  if (dirty) {
    const lines = [
      `Finalize Code Changes: HEAD did not advance on '${branch}' after your last turn, ` +
        `but the worktree has uncommitted changes. Finalize reviews and pushes commits, ` +
        `not the working tree, so this work will not ship` +
        `${runFails ? ' (and the run will fail with fix_no_progress)' : ''} until you commit it ` +
        `on the current branch.`,
    ];
    if (summary.length > 0) {
      lines.push('');
      lines.push('Uncommitted changes (git status --porcelain):');
      lines.push('```');
      lines.push(...summary);
      lines.push('```');
    }
    lines.push('');
    lines.push(
      'Commit these changes on the current session branch (do not switch branches), then end ' +
        'your turn so Finalize can re-run the checks against the new commit.',
    );
    return lines.join('\n');
  }
  return [
    `Finalize Code Changes: HEAD did not advance on '${branch}' after your last turn, and the ` +
      `worktree is clean — there are no uncommitted changes and no new commit landed on this ` +
      `branch, so the run is about to fail with fix_no_progress.`,
    '',
    `If you committed a fix, it likely went to a DIFFERENT branch: Finalize only ships commits ` +
      `on '${branch}'. Run \`git log --oneline -5\` and \`git status\` to check. If a stray ` +
      `commit exists on another branch, cherry-pick or re-create it on '${branch}' (the current ` +
      `session branch — do not switch branches). If no fix was made yet, make the change and ` +
      `commit it here. Then end your turn so Finalize can re-run the checks.`,
  ].join('\n');
}

/**
 * Identity transactional wrapper for tests that don't need atomicity.
 * Production callers MUST inject `db.transaction(...)` from
 * `better-sqlite3` — see `reviewer-dispatch.ts` for the contract.
 */
function identityTransactional<T>(fn: () => T): T {
  return fn();
}

export const __test = {
  computeIdempotencyKey,
  reviewerSelectionFrom,
  finalizeTraceEnabled,
  formatTraceFields,
  buildFixTrigger,
  isTriggerEmpty,
  outcomeFromFailed,
  budgetExhausted,
  timeoutTerminal,
  postBudgetTimeoutMessageIfPossible,
  statusFromOutcome,
  MAX_FIX_DISPATCH_LOOPS,
  DEFAULT_CI_CONFIG_RELATIVE_PATH,
  buildNoProgressNudgeBody,
  defaultResolveUncommittedChanges,
};

// Suppress the unused-import warning for ReviewerLocalDiffInputs — it is
// re-exported here so callers of the orchestrator can construct
// reviewer-driver inputs without importing the sub-module directly.
export type { ReviewerLocalDiffInputs };

/**
 * Job instances whose result carries into the next round under the base-drift
 * `fast` policy: allowed by `keeps` and `passed` on the round that just went
 * green. Null when nothing qualifies, which the caller treats as a full re-run.
 */
function collectJobReuse(
  stmts: Pick<Stmts, 'listFinalizeRunJobsForRun'>,
  runId: string,
  keeps: (jobId: string) => boolean,
  parsedCi: CiConfig | null,
  /**
   * Keep a job only if none of its instances has to run again. Shards divide the
   * test files between them, and a commit that adds one can move a failing test
   * into a shard that passed without it.
   */
  wholeJobs = false,
): JobReuse | null {
  if (!parsedCi) return null;
  let rows: FinalizeRunJobRow[];
  try {
    rows = stmts.listFinalizeRunJobsForRun.all(runId) as FinalizeRunJobRow[];
  } catch {
    return null;
  }
  const open = new Set(
    rows.filter((r) => r.state !== 'passed' && r.state !== 'not_selected').map((r) => r.job_id),
  );
  const keys = new Set<string>();
  for (const row of rows) {
    if (wholeJobs && open.has(row.job_id)) continue;
    if (row.state === 'passed' && keeps(row.job_id)) {
      keys.add(jobInstanceKey(row.job_id, row.matrix_key));
    }
  }
  return keys.size > 0 ? { keys, config: parsedCi } : null;
}

interface KeptResults {
  /** Results of `reuse` that hold under the round's CI config. */
  reusable: number;
  /** Those of them that are kept. */
  earlier?: ReadonlySet<string>;
  /** What this run passed on this very commit. */
  samePassed?: ReadonlySet<string>;
  /** Kept on rows this run has. */
  reuseInstances?: ReadonlySet<string>;
  /** Kept on rows of another run, which are copied. */
  carryOver?: { fromRunId: string; instances: ReadonlySet<string> };
}

/** The job results a round starts with, which its checks do not run again. */
function resolveKeptResults(
  stmts: RetryCarryOverStmts,
  args: {
    config: CiConfig;
    /** Results of an earlier round. */
    reuse: JobReuse | null;
    /** Which jobs may keep one; null when any may. */
    keeps: ((jobId: string) => boolean) | null;
    cleanMerge: boolean;
    runId: string;
    /** The run that has the rows of `reuse`. */
    keptFrom: string;
    samePassed: ReadonlySet<string> | null;
    retryOf: { runId: string; headSha: string } | null;
  },
): KeptResults {
  const { config, reuse, runId, samePassed } = args;
  let reusable = 0;
  let earlier: Set<string> | undefined;
  if (reuse) {
    // A rebase can pull in a ci.yaml change; results of jobs it touched no
    // longer hold.
    const held = reuseUnderConfig(reuse, config);
    reusable = held.size;
    // What a job that runs again needs is prepared again too, on this commit.
    const dropped = new Set(
      [...reuse.keys].filter((key) => !held.has(key)).map((key) => key.split('\u0000')[0]),
    );
    const reruns = (jobId: string): boolean =>
      args.keeps && !args.keeps(jobId) ? true : !args.cleanMerge && dropped.has(jobId);
    for (const key of splitInstances(config, reruns).picked) held.delete(key);
    if (held.size > 0) earlier = held;
  }
  const onOwnRows = new Set([
    ...(args.keptFrom === runId ? (earlier ?? []) : []),
    ...(samePassed ?? []),
  ]);
  const fromParent =
    args.retryOf && !earlier
      ? collectRetryCarryOver(stmts, args.retryOf.runId, args.retryOf.headSha)
      : null;
  const carryOver =
    args.retryOf && fromParent && fromParent.size > 0
      ? { fromRunId: args.retryOf.runId, instances: fromParent }
      : earlier && args.keptFrom !== runId
        ? { fromRunId: args.keptFrom, instances: earlier }
        : null;
  return {
    reusable,
    ...(earlier ? { earlier } : {}),
    ...(samePassed ? { samePassed } : {}),
    ...(onOwnRows.size > 0 ? { reuseInstances: onOwnRows } : {}),
    ...(carryOver ? { carryOver } : {}),
  };
}

/** One checks round, whose first jobs passed next to the review. */
function withFirstPass(rest: StepRunResult, first: StepRunResult): StepRunResult {
  const flakes = [
    ...(first.flakeRecoveredInstances ?? []),
    ...(rest.flakeRecoveredInstances ?? []),
  ];
  return {
    ...rest,
    stepResults: [...first.stepResults, ...rest.stepResults].sort((a, b) => a.index - b.index),
    activeSecondsBilled: first.activeSecondsBilled + rest.activeSecondsBilled,
    ...(flakes.length > 0 ? { flakeRecoveredInstances: flakes } : {}),
  };
}

/**
 * Give a run that keeps another run's approval what that review left besides
 * the verdict: its open notes, and whether it saw only the diff. The pull
 * request and the session's findings read them off the run that was pushed.
 */
function copyReviewNotes(
  deps: Pick<OrchestratorDeps, 'stmts' | 'newId'>,
  fromRunId: string,
  runId: string,
  log: (msg: string) => void,
): void {
  try {
    const { stmts } = deps;
    const from = stmts.getFinalizeRun.get(fromRunId) as FinalizeRunRow | undefined;
    stmts.updateFinalizeRunReviewerDiffOnly?.run(from?.reviewer_diff_only ?? null, runId);
    for (const t of stmts.listReviewerThreadsForRun.all(fromRunId) as ReviewerThreadRow[]) {
      stmts.insertReviewerThread.run(
        (deps.newId ?? randomUUID)(),
        ...[runId, t.file_path, t.line_start, t.line_end, t.body, t.author, t.created_at],
      );
    }
  } catch (err) {
    log(
      `[finalize-orchestrator] run=${runId} could not take over the review notes of ` +
        `run=${fromRunId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** `gate`, no cleaner than the verdict of the run whose results were taken over. */
function withInheritedGate(
  gate: FlakeGateResult,
  inherited: FlakeGateResult | null,
): FlakeGateResult {
  if (!inherited || inherited.status === 'clean' || gate.status === 'blocked') return gate;
  if (inherited.status === 'blocked') return inherited;
  const known = new Set(gate.jobs.map((v) => jobInstanceKey(v.jobId, v.matrixKey)));
  const more = inherited.jobs.filter((v) => !known.has(jobInstanceKey(v.jobId, v.matrixKey)));
  return { ...inherited, jobs: [...gate.jobs, ...more] };
}

/**
 * Where a run that continues a parked one starts; null when that run's results
 * cannot carry over and a normal run is due.
 */
async function continueParkedRun(
  deps: Pick<OrchestratorDeps, 'stmts'>,
  args: {
    runId: string;
    headSha: string;
    worktreePath: string;
    baseBranch: string;
    policy: BaseDriftPolicy;
    loadConfig: () => Promise<CiConfigParseResult | null>;
    env: NodeJS.ProcessEnv;
    onWarn: (message: string) => void;
  },
): Promise<CleanMergeStart | null> {
  const { worktreePath, headSha, env, onWarn } = args;
  try {
    const row = deps.stmts.getFinalizeRun.get(args.runId) as FinalizeRunRow | undefined;
    const parked = resultsToContinueFrom(row, headSha);
    if (!parked) return null;
    const parsed = await args.loadConfig();
    if (!parsed?.ok) return null;
    const { config } = parsed;
    const drift = await inspectBaseDrift({
      worktreePath,
      baseBranch: args.baseBranch,
      validatedBaseSha: parked.validated.baseSha,
      headSha,
      hazardPaths: args.policy.hazardPaths,
      env,
      onWarn,
    });
    const jobs = await planCleanMergeJobs({ worktreePath, drift, config, onWarn });
    return jobs ? { ...parked, config, jobs } : null;
  } catch (err) {
    onWarn(`could not continue run=${args.runId}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/**
 * The reviewer's contribution to test selection. A reviewer that ran but
 * produced no selection fields adds nothing.
 */
function reviewerSelectionFrom(outcome: ReviewerDispatchOutcome | null): ReviewerSelection {
  if (!outcome) return { kind: 'none' };
  // A failed review (timeout, stall, no parseable verdict) ends the run before
  // the checks phase today. Should that ever change, it must widen the gate.
  if (outcome.kind === 'failed') {
    return {
      kind: 'full',
      reason: `reviewer did not return a usable verdict (${outcome.failureReason}): ${outcome.detail}`,
    };
  }
  return outcome.selection ?? { kind: 'none' };
}

/**
 * The reviewer's view of dynamic selection. A failure only drops the prompt
 * section: the selection itself is still computed (and forced full on doubt)
 * before checks.
 */
async function reviewerSelectionContextFor(
  deps: OrchestratorDeps,
  args: Omit<Parameters<typeof collectReviewerSelectionContext>[0], 'db'>,
  log: (msg: string) => void,
): Promise<ReviewerSelectionContext | undefined> {
  if (!deps.collectReviewerSelectionContext) return undefined;
  try {
    return await deps.collectReviewerSelectionContext(args);
  } catch (err) {
    log(
      `[finalize-orchestrator] reviewer selection context unavailable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return undefined;
  }
}

/**
 * Compute one round's selection. Anything that goes wrong is a forced full
 * run: a selection failure never shrinks the gate.
 */
async function selectRoundTests(
  deps: OrchestratorDeps,
  args: Omit<ResolveTestSelectionArgs, 'db'>,
): Promise<TestSelection> {
  const full = (reason: string): TestSelection =>
    fullSelection(selectionInstancesFor(args.config), args.previous?.forcedFullReason ?? reason);
  if (!deps.resolveTestSelection) return full('test selection is not available on this host');
  try {
    return await deps.resolveTestSelection(args);
  } catch (err) {
    return full(`selection error: ${err instanceof Error ? err.message : String(err)}`);
  }
}
