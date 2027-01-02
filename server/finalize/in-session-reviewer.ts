/**
 * Finalize Code Changes, in-session reviewer driver.
 *
 * Replaces the out-of-band reviewer that produced a JSON envelope with a
 * driver that:
 *
 *   1. Attaches the project's `role: 'reviewer'` agent to the originating
 *      session via `session_agents` so the reviewer surfaces in the
 *      sidebar and the chat UI knows who is talking.
 *   2. Spawns the reviewer's CLI engine over a **scoped local-diff
 *      prompt** ({@link buildLocalDiffReviewerPrompt}) — NOT the full
 *      session transcript. Session attachment is for output routing, not
 *      input bloat.
 *   3. Persists the reviewer's assistant message into the session timeline
 *      so a human can read + reply to it (the §10 "session is the canonical
 *      log" contract).
 *   4. Parses the trailing `<agenthub:review-verdict>` structured block off
 *      the reviewer's reply and returns `{ verdict, threads }` to the
 *      orchestrator, which still owns the existing transactional
 *      thread-and-verdict persistence (the side-panel store is unchanged).
 *
 * The reviewer's system prompt forbids file edits + GitHub API calls — the
 * advisor-system-prompt convention used by `runAdvisorTurn` plus an extra
 * Finalize-specific reinforcement that no PR exists yet.
 *
 * Cancellation: the driver honors an upstream `AbortSignal` so a Finalize
 * cancel mid-review kills the reviewer CLI cleanly. The orchestrator's
 * push-gate flow is unchanged.
 */

import { engineStartFailureMessage } from '../../shared/utils/engineStartFailure.js';
import type { ChildProcess } from 'child_process';
import { spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import {
  wrapHostChildProcess,
  claimSessionProcessSlot,
  releaseSessionProcessSlot,
  type ActiveChatProcess,
} from '../active-chat-process.js';
import { trackChild, killProcessGroup } from '../process-groups.js';
import { endChildStdin } from '../child-stdin.js';
import { resolveSessionCliSpawnEnv } from '../per-user-cli-spawn.js';
import { resolveEffectiveModel } from '../effective-model.js';
import { mergeSkillCredentialSpawnEnv } from '../skill-credentials-spawn.js';
import { mergeProjectSecretsSpawnEnv } from '../project-secrets-spawn.js';
import { mergeProjectAwsSpawnEnv, withholdProjectAws } from '../project-aws-spawn.js';
import { stripStderrNoise } from '../process-error-message.js';
import { createStreamParser } from '../stream-parser.js';
import { createSpendRecorder, type SpendRecorder, type SpendRun } from '../spend-ledger.js';
import { getDb } from '../db.js';
import {
  buildSessionMultiSpawnArgs,
  normalizeSessionMultiEngine,
  SESSION_MULTI_ENGINES,
} from '../session-multi-engine.js';
import {
  planEngineFailover,
  buildEngineFailoverNotice,
  formatFailoverLogLine,
  classifyEngineFailure,
  type FailoverTrigger,
} from '../engine-failover.js';
import { ReviewerInfraStallError } from './reviewer-infra-stall.js';
import {
  classifyReviewerProviderError,
  resolveReviewerRetryPolicy,
  reviewerModelAccessMessage,
  reviewerRetryDelayMs,
  ReviewerModelUnavailableError,
  sleepUnlessCancelled,
  type ReviewerProviderErrorClass,
} from './reviewer-provider-error.js';
import {
  describeFinalizePhaseDetail,
  reviewerModelLabel,
  reviewerTransientCausePhrase,
  type FinalizePhaseDetail,
  type ReviewerTransientCause,
} from '../../shared/utils/finalizePhaseDetail.js';
import type { ReportFinalizePhaseDetail } from './machine-wait.js';
import {
  probeAllEngineAvailability,
  type EngineAvailability,
  type SupportedEngine,
} from '../engine-availability.js';
import { TRANSIENT_TURN_ERROR_MAX_RETRIES } from '../turn-error.js';
import {
  buildLocalDiffReviewerPrompt,
  buildReviewerCorpus,
  type ReviewerCancelSignal,
  type ReviewerRunResult,
  type RunReviewerOnLocalDiff,
  type ReviewerLocalDiffInputs,
} from './reviewer-dispatch.js';
import {
  coerceEnvironmentOnlyReviewVerdict,
  detectReviewVerdictBlock,
  stripReviewVerdictBlock,
} from './review-verdict-block.js';
import { listSessionAgents } from '../session-agents.js';
import type {
  AgentLookup,
  AppConfig,
  BroadcastFn,
  EnrichedAgent,
  KanbanCardRow,
  Project,
  SessionRow,
  Stmts,
} from '../types.js';
import { createCursorChatBounded } from '../cursor-create-chat.js';
import { desktopRunnerTarget, machineLabel } from '../desktop-runner/session-runner.js';
import { DEFAULT_SKILLS_DIR } from '../routes/skills.js';
import { finalizeAutomationActingFor } from '../desktop-runner/turn-policy.js';
import { withAutomation } from '../desktop-runner/cloud-turn.js';
import { recordReviewSpend } from '../desktop-runner/review-spend.js';
import {
  collectDesktopReviewDiff,
  DesktopReviewError,
  prepareDesktopReview,
  runDesktopReviewerTurn,
  type DesktopReviewerDeps,
  type PreparedDesktopReview,
} from './desktop-reviewer.js';
import { warmCursorAuthForSpawn } from '../cursor-auth-warm.js';
import { applySessionGitGuards } from './spawn-ship-guards.js';
import {
  addReviewerToolStats,
  checkReviewerReadAccess,
  coerceReviewerSandboxMode,
  diffOnlyReviewNotice,
  emptyReviewerToolStats,
  landlockLaunch,
  recordReviewerToolResult,
  reviewerReadsAllDenied,
  ReviewerWorktreeUnreadableError,
  type DiffOnlyReason,
  type ReadAccessDecision,
  type ReviewerReadMode,
  type ReviewerToolStats,
} from './reviewer-read-access.js';
import { checkReviewerHubAccess, isReviewerHubAccessError } from './reviewer-hub-access.js';
import { issueReviewReadKey } from '../review-read-key.js';
import { resolveAgentHubApiBaseForSpawn } from '../config.js';
import { isolateCheckoutHome } from '../child-env.js';

/** Wall-clock cap on a single reviewer turn (ms). */
export const REVIEWER_TURN_TIMEOUT_MS_DEFAULT = 10 * 60 * 1000;

/**
 * Hard cap on reviewer engine-failover attempts — one pass through the chain,
 * never more. Matches the four selectable coding engines so a run can walk the
 * whole chain once but can never loop.
 */
export const REVIEWER_FAILOVER_MAX_ATTEMPTS = 4;

/**
 * How many times the reviewer turn is run when it COMPLETES successfully but
 * ends WITHOUT a parseable `<agenthub:review-verdict>` block (first attempt +
 * retries). This is a model-compliance miss, NOT an engine error, so the
 * engine-failover loop above never covers it: the turn resolved fine, the
 * model just forgot the required tail block. Treating that as a terminal
 * `review_failed` ends the entire Finalize run with no recovery — the
 * engine-independent "Finalize keeps ending after review" report (reproduced
 * on Claude AND cursor). Each retry re-prompts the SAME engine (carrying any
 * failover switch) with {@link REVIEWER_NO_VERDICT_RETRY_NUDGE} appended, and
 * only after the budget is spent does the run fall through to `review_failed`.
 */
export const REVIEWER_NO_VERDICT_MAX_ATTEMPTS = 3;

/**
 * Corrective instruction prepended to the retry prompt when the previous turn
 * ended without the required verdict block. Each retry is a FRESH one-shot
 * spawn with no memory of the prior turn, so this deliberately does NOT forbid
 * re-inspecting the diff/corpus — the prior draft is carried alongside (see
 * {@link buildNoVerdictRetryUserPrompt}) purely as reference, and a model that
 * needs to re-derive findings to produce the block must be free to do so.
 */
export const REVIEWER_NO_VERDICT_RETRY_NUDGE =
  'Your previous turn ended WITHOUT the required <agenthub:review-verdict> block, so the review could not be recorded and Finalize cannot proceed. Complete your review of the attached diff/corpus — re-inspect it as needed — and end THIS turn with the <agenthub:review-verdict> block (verdict + threads) exactly as specified; the block must be the last thing in your reply, with nothing after it. Your previous draft is included below for reference: fold its findings into the block rather than restating them as prose.';

/**
 * Max chars of the previous (verdict-less) reviewer draft carried into the
 * retry prompt. The draft rides the `-p` argv element (subject to the kernel
 * argv cap), so it is clipped — a reviewer's prose critique is normally well
 * under this, and the retry can re-inspect the corpus for anything clipped.
 */
export const REVIEWER_PREVIOUS_DRAFT_INCLUDE_LIMIT = 4_000;

/**
 * Build the retry user prompt: the nudge + the base prompt + the previous
 * draft as clearly delimited reference data (clipped). Rebuilt from the
 * unmodified `basePrompt` each retry so nudges/drafts never compound across
 * iterations.
 */
export function buildNoVerdictRetryUserPrompt(basePrompt: string, previousDraft: string): string {
  const draft = (previousDraft ?? '').trim();
  const clipped =
    draft.length > REVIEWER_PREVIOUS_DRAFT_INCLUDE_LIMIT
      ? `${draft.slice(0, REVIEWER_PREVIOUS_DRAFT_INCLUDE_LIMIT)}\n[…draft clipped]`
      : draft;
  const reference = clipped
    ? `\n\n----- BEGIN YOUR PREVIOUS DRAFT (no verdict block — reference only) -----\n${clipped}\n----- END YOUR PREVIOUS DRAFT -----`
    : '';
  return `${REVIEWER_NO_VERDICT_RETRY_NUDGE}\n\n${basePrompt}${reference}`;
}

/**
 * When the reviewer turn gives up, decide whether the underlying engine error
 * is an INFRA failure (provider quota/auth exhaustion, or a wedged provider
 * that only surfaces as a timeout). If so, wrap it as a {@link
 * ReviewerInfraStallError} so `runReviewerDispatch` parks the run as
 * `review_stalled` (not `review_failed`); otherwise return the raw error so a
 * genuine reviewer bug still reads as `review_failed`.
 *
 * Used at every give-up site — the availability-probe hiccup, the
 * no-engine-available planner verdict, and the defensive max-attempts exit —
 * so an outage never leaks through one path as a code-side failure. (The
 * no-engine-available branch has an exact `plan.trigger` and builds the stall
 * directly; this classifies from the error text for the paths that don't.)
 */
function reviewerGiveUpError(err: unknown): unknown {
  const text = err instanceof Error ? err.message : String(err);
  const kind = classifyEngineFailure(text);
  if (kind === 'usage-exhausted' || kind === 'engine-auth' || kind === 'transient') {
    const trigger: FailoverTrigger =
      kind === 'usage-exhausted'
        ? 'usage-exhausted'
        : kind === 'engine-auth'
          ? 'engine-auth'
          : 'transient-exhausted';
    return new ReviewerInfraStallError(err, trigger);
  }
  return err;
}

export interface InSessionReviewerDeps {
  stmts: Pick<
    Stmts,
    | 'addSessionAgent'
    | 'removeSessionAgent'
    | 'getSessionAgents'
    | 'addMessage'
    | 'touchSession'
    | 'getSession'
  >;
  broadcast: BroadcastFn;
  /** Same shape RouteDeps exposes; we use it to resolve the reviewer EnrichedAgent. */
  getEnrichedAgent: (agentId: string) => EnrichedAgent | null;
  /** Same shape RouteDeps exposes; used to look up the project root for an agent. */
  findAgent?: (agentId: string) => AgentLookup | null;
  /** Build the system prompt for an enriched agent (workspace + context). */
  buildEnrichedPrompt: (agent: EnrichedAgent) => string | Promise<string>;
  getClaudeBin: () => string;
  getCursorBin: () => string;
  getGeminiBin: () => string;
  getCodexBin: () => string;
  getGrokBin: () => string;
  getConfig: () => AppConfig;
  /** Track active CLIs so handleMultiAgentCancel can SIGTERM them. */
  activeProcesses?: Map<string, ActiveChatProcess>;
  /** Override for tests; production uses the live spawn pipeline. */
  spawn?: typeof spawn;
  /**
   * Probe per-account engine availability so the reviewer turn can fail over
   * to another authenticated CLI when its engine runs out of quota / auth.
   * Defaults to {@link probeAllEngineAvailability}; tests inject a stub.
   */
  probeAvailability?: (
    cfg: AppConfig,
    opts: { userId?: string | null },
  ) => Promise<Record<SupportedEngine, EngineAvailability>>;
  /** Per-call wall-clock cap; defaults to {@link REVIEWER_TURN_TIMEOUT_MS_DEFAULT}. */
  timeoutMs?: number;
  /** Deterministic id minter (defaults to uuid v4). */
  newId?: () => string;
  /** Deterministic clock injection (defaults to Date.now). */
  now?: () => number;
  /** Log sink (defaults to console.warn). */
  log?: (msg: string) => void;
  /**
   * Runs reviews of desktop-run sessions on the session's machine. Absent:
   * such a review is refused; it never falls back to a Hub CLI.
   */
  desktop?: DesktopReviewerDeps;
  /** Show on the Finalize run that the review waits to retry, and why it gave up. */
  reportPhaseDetail?: ReportFinalizePhaseDetail;
  /** Backoff wait; tests inject a fake. Must reject with `cancelled` on abort. */
  sleep?: (ms: number, signal?: ReviewerCancelSignal) => Promise<void>;
  /** Jitter source (defaults to Math.random). */
  random?: () => number;
  /** The pre-review read check; tests inject a fake. */
  readAccess?: Partial<ReviewerReadAccessDeps>;
}

/** See reviewer-read-access.ts. */
export interface ReviewerReadAccessDeps {
  check: typeof checkReviewerReadAccess;
  /** Whether the Hub accepts the turn's key; see reviewer-hub-access.ts. */
  checkHub: typeof checkReviewerHubAccess;
}

export function resolveReviewerReadAccessDeps(
  over: Partial<ReviewerReadAccessDeps> | undefined,
): ReviewerReadAccessDeps {
  return {
    check: over?.check ?? checkReviewerReadAccess,
    checkHub: over?.checkHub ?? checkReviewerHubAccess,
  };
}

/** The host kept the reviewer from reading what it needs; no other engine or retry would. */
function isReviewHostError(err: unknown): err is Error {
  return err instanceof ReviewerWorktreeUnreadableError || isReviewerHubAccessError(err);
}

/**
 * The reviewer agent's fallback engine and model, when it is set, usable and
 * different from what the review starts with. Null otherwise: then a review
 * never switches model on its own.
 */
export function resolveReviewFallback(
  fallback: { engine?: unknown; model?: unknown } | null | undefined,
  engine: string,
  model: string | null,
): { engine: SupportedEngine; model: string } | null {
  if (!fallback || typeof fallback.engine !== 'string' || typeof fallback.model !== 'string') {
    return null;
  }
  const fbModel = fallback.model.trim();
  const fbEngine = fallback.engine.trim();
  if (!fbModel || !fbEngine) return null;
  const normalized = normalizeSessionMultiEngine(fbEngine);
  // Unknown engines normalize to another one; never run a fallback the person did not name.
  if (normalized !== fbEngine) return null;
  if (normalized === engine && fbModel === (model ?? '')) return null;
  return { engine: normalized, model: fbModel };
}

/**
 * Where a session's reviewer turn runs: on the Hub, or on the machine of a
 * desktop-run session.
 */
export function reviewerTransportFor(
  session: Pick<SessionRow, 'runner_kind' | 'runner_machine_id' | 'runner_machine_name'>,
): 'hub' | 'desktop' {
  return desktopRunnerTarget(session) ? 'desktop' : 'hub';
}

/**
 * Build a {@link RunReviewerOnLocalDiff} driver bound to the live
 * Express server's dependency bag. The returned function attaches the
 * project's reviewer agent to the orchestrator's session at first call
 * and drives one turn against the scoped local-diff prompt.
 */
export function createInSessionReviewer(deps: InSessionReviewerDeps): RunReviewerOnLocalDiff {
  return async function runInSessionReviewer(args) {
    return runReviewerTurn(deps, args);
  };
}

/**
 * Drive one reviewer turn end-to-end. Exported for direct testing.
 *
 * `sessionId` is read from the run row by the orchestrator wiring layer
 * and threaded in via `args.sessionId` (added to the
 * `RunReviewerOnLocalDiff` contract). When absent we fall back to the
 * card's `session_id` and surface a clear error if neither exists — the
 * orchestrator has refused much earlier on a missing session, so this
 * defensive branch is for direct callers.
 */
export async function runReviewerTurn(
  deps: InSessionReviewerDeps,
  args: {
    runId: string;
    worktreePath: string;
    card: KanbanCardRow;
    project: Project;
    inputs: ReviewerLocalDiffInputs;
    sessionId?: string | null;
    /** Optional cancel signal; production threads orchestrator's signal through. */
    signal?: ReviewerCancelSignal;
    /** The branch the work merges into; desktop-run reviews diff against it on the machine. */
    baseBranch?: string | null;
    /**
     * Who the review acts for on a desktop-run session: the user who started
     * the run, or who set the Finalize level. Defaults to the level's setter.
     */
    actingForUserId?: string | null;
    /** A Finalize machine review: an engine the person picked, and whether the machine keeps it. */
    reviewerEngine?: { engine: string; remember: boolean } | null;
    /** An on-demand review: see {@link OnDemandReviewerOptions}. */
    onDemand?: OnDemandReviewerOptions;
  },
): Promise<ReviewerRunResult> {
  // What the review spends belongs to the organization it starts in.
  const spendDb = getDb();
  const { runId, worktreePath, card, project, inputs } = args;
  const log = deps.log ?? ((m) => console.warn(m));
  const newId = deps.newId ?? (() => uuidv4());
  const now = deps.now ?? (() => Date.now());
  const timeoutMs = deps.timeoutMs ?? REVIEWER_TURN_TIMEOUT_MS_DEFAULT;
  const spawnFn = deps.spawn ?? spawn;
  const config = deps.getConfig();

  const sessionId = args.sessionId ?? card.session_id ?? null;
  if (!sessionId) {
    throw new Error(
      `[in-session-reviewer] run=${runId}: no sessionId resolved — card.session_id missing and orchestrator did not thread one through`,
    );
  }

  // Resolve the project's reviewer-role agent. The roster (project.agents)
  // is the single source of truth; we do not look up by name.
  const reviewerAgentId = pickReviewerAgentId(project);
  if (!reviewerAgentId) {
    throw new Error(
      `[in-session-reviewer] project=${project.id} has no role:'reviewer' agent — cannot run in-session review`,
    );
  }
  const reviewer = deps.getEnrichedAgent(reviewerAgentId);
  if (!reviewer) {
    throw new Error(
      `[in-session-reviewer] reviewer agent id=${reviewerAgentId} not found in registry`,
    );
  }

  // Look up the session row so we can read worktree paths and owner ids.
  const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!session) {
    throw new Error(`[in-session-reviewer] session=${sessionId} not found`);
  }

  // Capture the narrowed (non-null) values so the closures below — which
  // TypeScript widens back to the original `| null` / `| undefined` types
  // across the function boundary — see the proven-present shapes.
  const reviewerAgent: EnrichedAgent = reviewer;
  const sessionRow: SessionRow = session;

  // Broadcast the current session roster so web/mobile sidebars update
  // live as the reviewer joins and (in the `finally` below) leaves. The
  // payload is a partial session row — the clients merge it field-by-field
  // and read `agents` to refresh the multi-agent roster panel.
  const broadcastRoster = (): void => {
    try {
      const agents = listSessionAgents(deps.stmts, sessionRow, deps.getEnrichedAgent, config);
      deps.broadcast({
        type: 'session-updated',
        session: {
          id: sessionId,
          agents,
          advisor_count: Math.max(0, agents.length - 1),
        },
      });
    } catch (err) {
      log(
        `[in-session-reviewer] broadcastRoster(${sessionId}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  // Attach the reviewer as a participant instance. The instance id lets this
  // finally block remove exactly the temporary reviewer row even when another
  // instance of the same agent is already attached to the session.
  const reviewerParticipantId = uuidv4();
  try {
    deps.stmts.addSessionAgent.run(
      reviewerParticipantId,
      sessionId,
      reviewerAgent.id,
      null,
      null,
      sessionId,
    );
    broadcastRoster();
  } catch (err) {
    log(
      `[in-session-reviewer] addSessionAgent(${sessionId},${reviewerAgent.id}) failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  // The reviewer is "in" the session now. Whatever happens next — a clean
  // verdict, a parse failure, a timeout, or a Finalize cancel that kills
  // the CLI mid-turn — the reviewer must eject itself so it does not
  // linger in the roster. The `finally` removes the attachment row and
  // re-broadcasts the roster. The persisted review message stays in the
  // timeline (only the `session_agents` row is removed).
  try {
    return await runReviewerTurnInner(sessionId, reviewerAgent, sessionRow);
  } finally {
    try {
      deps.stmts.removeSessionAgent.run(sessionId, reviewerParticipantId);
      broadcastRoster();
    } catch (err) {
      log(
        `[in-session-reviewer] removeSessionAgent(${sessionId},${reviewerAgent.id}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // Reviewer turn body
  // Hoisted into a closure so the attach/eject lifecycle above can wrap
  // it in a single try/finally without re-indenting the whole body. The
  // `sessionId` / `reviewer` / `session` params shadow the outer consts
  // with their proven non-null types.
  async function runReviewerTurnInner(
    sessionId: string,
    reviewer: EnrichedAgent,
    session: SessionRow,
  ): Promise<ReviewerRunResult> {
    // A desktop-run session is reviewed on its machine: the policy check,
    // the wait for an offline machine and the diff all happen there before
    // the prompt is built, so the prompt describes the machine's branch.
    const desktopTarget = desktopRunnerTarget(session);
    const onDemand = args.onDemand ?? null;
    let desktopReview: PreparedDesktopReview | null = onDemand?.desktop ?? null;
    let reviewInputs: ReviewerLocalDiffInputs = inputs;
    if (desktopTarget && onDemand && !desktopReview) {
      // The caller computed the diff; it must also have cleared the machine.
      throw new DesktopReviewError(
        'unsupported',
        `This session runs on ${machineLabel(desktopTarget)}; its review must run there.`,
      );
    }
    if (desktopTarget && !onDemand) {
      if (!deps.desktop) {
        throw new DesktopReviewError(
          'unsupported',
          `This session runs on ${machineLabel(desktopTarget)}, and this Hub cannot run reviews there.`,
        );
      }
      desktopReview = await prepareDesktopReview(deps.desktop, {
        sessionId,
        ownerUserId: session.owner_user_id || null,
        target: desktopTarget,
        remoteProjectId: project.id,
        actingForUserId:
          args.actingForUserId !== undefined
            ? args.actingForUserId
            : finalizeAutomationActingFor(session, null),
        runId,
        signal: args.signal,
        engine: args.reviewerEngine?.engine ?? null,
        rememberEngine: args.reviewerEngine?.remember === true,
      });
      const baseBranch = args.baseBranch?.trim() || session.pr_base_branch?.trim() || null;
      if (!baseBranch) {
        throw new DesktopReviewError(
          'diff_failed',
          'The review did not run: the base branch for this session is unknown.',
        );
      }
      const diff = await collectDesktopReviewDiff(deps.desktop, desktopReview, baseBranch);
      // A diff between commits is the same on every computer, so what changed
      // since an approval holds for the machine if it is on that commit. On any
      // other commit the machine's diff of the whole branch is reviewed.
      reviewInputs =
        inputs.approvedSha && diff.headSha === inputs.headSha
          ? inputs
          : { ...inputs, ...diff, approvedSha: undefined };
    }
    const desktopDeps = deps.desktop;

    // Build the SCOPED prompt — ticket + SHAs, not the transcript and not
    // the patch body. The unified diff rides `reviewCorpus` on an unbounded
    // channel. We do not feed prior review messages back in (avoid context
    // snowball across iterations).
    const { corpus: reviewCorpus, fullSpecAttached } = buildReviewerCorpus({
      unifiedDiff: reviewInputs.unifiedDiff,
      cardDescription: reviewInputs.approvedSha ? null : card.description,
    });
    let userPrompt = buildLocalDiffReviewerPrompt({
      inputs: reviewInputs,
      card,
      project,
      embedDiff: false,
      fullSpecAttached,
      ...(onDemand ? { scope: 'working_tree' as const, baseNote: onDemand.baseNote ?? null } : {}),
    });
    // An on-demand review leaves the session's process slot free, so the
    // session agent can keep working; its own cancel signal stops it.
    const reviewerSlot = onDemand ? undefined : deps.activeProcesses;

    const enrichedSystem = await deps.buildEnrichedPrompt(reviewer);
    const systemPrompt = composeReviewerSystemPrompt(enrichedSystem, project, card);

    // No org-owner fallback — only the session's own owner.
    const roomOwnerId = session.owner_user_id || null;
    // The Reviewer page owns this shared engine assignment. Do not apply a
    // per-user agentEngineOverrides entry here: reviewer agents are hidden
    // from the personal Agents settings UI, but users can still carry a stale
    // override from older releases. Letting that hidden value win makes the
    // visible Reviewer setting lie (for example, Codex is displayed while
    // Finalize still spawns Claude). The model remains per-user by design.
    let engine: SupportedEngine = normalizeSessionMultiEngine(reviewer.engine);
    // The reviewer's shared `model` is keyed to this originally-configured
    // engine; it is only valid to pass as `agentModel` while resolving THIS
    // engine's model. A failover to a different engine must resolve that
    // engine's own model instead (see the loop below).
    const reviewerBaseEngine: SupportedEngine = engine;
    let model = resolveEffectiveModel(config, engine, {
      agentModel: reviewer.model as string | undefined,
      ownerUserId: roomOwnerId,
      // Honor the Reviewer page's per-user model dropdown for the session owner.
      agentId: reviewer.id,
    });
    // An engine the person picked for this review, or saved for the machine,
    // replaces the reviewer's, with that engine's default model. A Hub run
    // gets a Finalize pick through `reviewerEngine` (Review with another
    // engine, carried over by the hand-off from the machine).
    const engineChoice =
      desktopReview?.engine ??
      onDemand?.engine ??
      (desktopTarget ? null : (args.reviewerEngine?.engine ?? null));
    if (engineChoice && engineChoice !== engine) {
      engine = normalizeSessionMultiEngine(engineChoice);
      model = resolveEffectiveModel(config, engine, { ownerUserId: roomOwnerId });
    }

    // Use session worktree by default; fall back to the runId-attached
    // worktree path (passed in by the orchestrator) when the session row
    // does not yet carry one.
    const cwd = session.worktree_path || worktreePath || reviewer.cwd || process.env.HOME || '/';

    const reviewerProject = deps.findAgent?.(reviewer.id)?.project ?? project;

    // Spawn env is engine-specific: per-account credentials, HOME, and
    // engine env all differ between CLIs, so a failover to another engine
    // must rebuild the env from scratch or it would spawn the new CLI logged
    // out. Built per attempt via this closure.
    const buildSpawnEnv = (eng: SupportedEngine): NodeJS.ProcessEnv => {
      const spawnEnv: NodeJS.ProcessEnv = {
        ...resolveSessionCliSpawnEnv({
          cfg: config,
          ownerId: roomOwnerId,
          credsOwnerId: roomOwnerId,
          sessionId,
          engine: eng,
        }),
      };
      if (reviewerProject && roomOwnerId) {
        mergeSkillCredentialSpawnEnv(spawnEnv, {
          ownerId: roomOwnerId,
          agentId: reviewer.id,
          project: reviewerProject,
        });
        mergeProjectSecretsSpawnEnv(spawnEnv, {
          projectId: reviewerProject.id,
          sessionId,
        });
        mergeProjectAwsSpawnEnv(spawnEnv, reviewerProject, { ownerUserId: roomOwnerId ?? null });
      } else {
        withholdProjectAws(spawnEnv, reviewerProject);
      }
      // The bundled scripts need both to read the project's wiki and board.
      spawnEnv.AGENT_HUB_URL = resolveAgentHubApiBaseForSpawn(config);
      spawnEnv.PROJECT_ID = project.id;
      // The reviewer never writes: refuse every git write, as on a machine review.
      applySessionGitGuards(spawnEnv, null, { noGuardrails: false, blockGitWrites: true });
      return spawnEnv;
    };

    // Before the reviewer runs, confirm it can read the worktree the way its
    // tool calls will, and pick how it stays read-only. A review that cannot
    // read it fails as infrastructure, unless the project lets a diff-only
    // review through, and then the verdict says so.
    const allowDiffOnly = project.finalizeReview?.allowDiffOnly === true;
    const sandboxSetting = coerceReviewerSandboxMode(config.reviewerSandboxMode);
    const accessByEngine = new Map<string, ReadAccessDecision | null>();
    const readAccess = resolveReviewerReadAccessDeps(deps.readAccess);
    let diffOnly: { reason: DiffOnlyReason; detail: string | null } | null = null;
    const toolStatsTotal = emptyReviewerToolStats();
    // The read counts of the current machine turn; a desktop app too old to
    // send them leaves the review's reads unknown.
    const machineTurn: { stats: ReviewerToolStats | null } = { stats: null };
    let machineReadStatsUnknown = false;
    const ensureReadAccess = async (eng: SupportedEngine): Promise<ReadAccessDecision | null> => {
      if (accessByEngine.has(eng)) return accessByEngine.get(eng) ?? null;
      let decision: ReadAccessDecision | null = null;
      try {
        decision = await readAccess.check({
          engine: eng,
          cwd,
          setting: sandboxSetting,
          codexBin: deps.getCodexBin(),
          env: buildSpawnEnv(eng),
          preferredFiles: reviewInputs.changedFiles ?? [],
          spawnFn,
          log,
        });
      } catch (err) {
        if (!(err instanceof ReviewerWorktreeUnreadableError) || !allowDiffOnly) throw err;
        log(
          `[in-session-reviewer] run=${runId}: ${err.message}; project allows a diff-only review`,
        );
        diffOnly = { reason: 'no_access', detail: err.reason };
      }
      accessByEngine.set(eng, decision);
      return decision;
    };
    if (!desktopReview) await ensureReadAccess(engine);

    // Pre-spawn cancel check — beats the persist-message write so a
    // cancellation race with attach + spawn does not leave a partial chat
    // message in the timeline.
    if (args.signal?.aborted) {
      throw new Error('cancelled');
    }

    const assistantMsgId = newId();
    deps.broadcast({
      type: 'thinking',
      sessionId,
      agentId: reviewer.id,
      agentName: reviewer.name,
      agentColor: reviewer.color,
      messageId: assistantMsgId,
      engine,
      model,
    });

    // Runtime engine failover: the reviewer's configured engine can die
    // mid-turn on usage exhaustion ("Claude AI usage limit reached"), an auth
    // rejection, or a wedged provider that only surfaces as a timeout. When
    // that happens Finalize used to fail the whole run (`review_failed`) and
    // strand the card — nobody is watching an autonomous Finalize to switch the
    // engine picker. Instead we re-run the same scoped prompt on the next
    // authenticated engine in the chain, exactly like the interactive chat and
    // background one-shot paths. The reviewer turn has no in-place retry budget
    // of its own, so a transient failure is switchable immediately.
    const probe = deps.probeAvailability ?? probeAllEngineAvailability;
    const tried: string[] = [];
    const failoverNotices: string[] = [];
    let rawText = '';
    let succeeded = false;
    let lastError: unknown = null;

    // The machine's turn, streamed into the same message the Hub path uses.
    const runOnMachine = (
      prepared: PreparedDesktopReview,
      prompt: string,
      spend: SpendRecorder,
    ): Promise<string> =>
      runDesktopReviewerTurn(desktopDeps!, prepared, {
        reviewer: { id: reviewer.id, role: 'reviewer' },
        engine,
        model,
        systemPrompt,
        userPrompt: prompt,
        reviewCorpus,
        tailReminder: FINALIZE_REVIEWER_TAIL_REMINDER,
        timeoutMs,
        signal: args.signal,
        skillRoots: { defaultSkillsDir: DEFAULT_SKILLS_DIR, repoDir: project.cwd || null },
        activeProcesses: reviewerSlot,
        onReadStats: (stats) => {
          machineTurn.stats = stats;
        },
        onSpend: (figures) => recordReviewSpend(spend, figures),
        onText: (content) => {
          if (content.trim()) attemptOutput = true;
          deps.broadcast({
            type: 'stream',
            sessionId,
            agentId: reviewer.id,
            agentName: reviewer.name,
            agentColor: reviewer.color,
            messageId: assistantMsgId,
            content,
            engine,
            model,
          });
        },
      });

    // Passing provider errors (capacity, overload, rate limit, 5xx, a timeout
    // with no output) are retried in place with backoff, on the same prompt
    // and the same message, before anything else is tried. The budget is
    // shared by every turn this review runs, so it stays bounded.
    const retryPolicy = resolveReviewerRetryPolicy(config, onDemand ? 'on_demand' : 'finalize');
    const fallback = resolveReviewFallback(reviewer.reviewFallback, engine, model);
    const sleep = deps.sleep ?? sleepUnlessCancelled;
    const random = deps.random ?? Math.random;
    const reportDetail = onDemand
      ? null
      : (deps.reportPhaseDetail ?? desktopDeps?.reportPhaseDetail);
    const primaryEngine: string = engine;
    const primaryModel: string = model;
    let transientFailures = 0;
    let usingFallback = false;
    let waitShown = false;
    let partialDiscarded = false;
    let attemptOutput = false;

    const showWait = (detail: FinalizePhaseDetail | null): void => {
      waitShown = detail !== null;
      if (onDemand) {
        onDemand.onRetryWait?.(detail ? describeFinalizePhaseDetail(detail, null) : null);
      } else if (reportDetail) {
        reportDetail(runId, detail);
      }
    };
    const clearWait = (): void => {
      if (waitShown) showWait(null);
    };

    // The broadcast handed to a Hub CLI turn, noting whether it produced text.
    const trackingBroadcast: BroadcastFn = (event) => {
      if (
        event.type === 'stream' &&
        typeof event.content === 'string' &&
        event.content.trim().length > 0
      ) {
        attemptOutput = true;
      }
      deps.broadcast(event);
    };

    const classifyAttemptError = (err: unknown): ReviewerProviderErrorClass => {
      if (err instanceof DesktopReviewError) {
        return err.providerError
          ? classifyReviewerProviderError(err.providerError, { producedOutput: attemptOutput })
          : { kind: 'other' };
      }
      return classifyReviewerProviderError(err, { producedOutput: attemptOutput });
    };

    // A review can take several CLI runs, so each is booked under its own id.
    const spendRun = (): SpendRun => ({
      turnId: uuidv4(),
      projectId: project.id,
      sessionId,
      agentId: reviewer.id,
      engine,
      model: model || null,
    });

    const runOneTurn = async (prompt: string, logSuffix: string): Promise<string> => {
      attemptOutput = false;
      if (desktopReview) {
        machineTurn.stats = null;
        const spend = createSpendRecorder(spendDb, spendRun());
        let reply: string;
        try {
          reply = await runOnMachine(desktopReview, prompt, spend);
        } catch (err) {
          // Without relayed figures or text, a failed run counts only when it
          // used up its time.
          const timedOut =
            err instanceof Error && err.message.startsWith('reviewer turn timed out');
          spend.finish(attemptOutput || timedOut);
          throw err;
        }
        spend.finish(true);
        if (machineTurn.stats) addReviewerToolStats(toolStatsTotal, machineTurn.stats);
        else machineReadStatsUnknown = true;
        return reply;
      }
      const access = await ensureReadAccess(engine);
      const toolStats = emptyReviewerToolStats();
      const spawnEnv = buildSpawnEnv(engine);
      const guarded = access?.mode === 'guarded';
      // A guarded turn starts without the session's key; this one only reads.
      const hubReadKey =
        guarded && roomOwnerId
          ? issueReviewReadKey({
              userId: roomOwnerId,
              projectId: project.id,
              ttlMs: timeoutMs + 60_000,
            })
          : null;
      try {
        // Codex's own sandbox has no network, so there is no key to check there.
        if (access?.mode !== 'sandbox') {
          await readAccess.checkHub({
            hubUrl: spawnEnv.AGENT_HUB_URL!,
            projectId: project.id,
            apiKey: guarded ? hubReadKey?.token : spawnEnv.AGENT_HUB_API_KEY,
            log,
          });
        }
        return await runReviewerCliTurn({
          engine,
          model,
          systemPrompt,
          userPrompt: prompt,
          reviewCorpus,
          bins: {
            claude: deps.getClaudeBin(),
            cursor: deps.getCursorBin(),
            gemini: deps.getGeminiBin(),
            codex: deps.getCodexBin(),
            grok: deps.getGrokBin(),
          },
          cwd,
          spawnEnv,
          ...(hubReadKey ? { hubReadKey: hubReadKey.token } : {}),
          logTag: `finalize ${runId} reviewer ${reviewer.id}${logSuffix}`,
          codexDangerBypass: !!config.codexDangerBypass,
          cursorSandboxBypass: config.cursorSandboxBypass !== false,
          codexProfile: config.codexProfile,
          reviewerReadOnly: true,
          ...(access ? { reviewerSandbox: access.mode } : {}),
          toolStats,
          tailReminder: FINALIZE_REVIEWER_TAIL_REMINDER,
          timeoutMs,
          signal: args.signal,
          sessionId,
          activeProcesses: reviewerSlot,
          spawnFn,
          broadcast: trackingBroadcast,
          reviewerName: reviewer.name,
          reviewerColor: reviewer.color,
          reviewerId: reviewer.id,
          assistantMsgId,
          config,
          ownerUserId: roomOwnerId,
          dataDir: config.dataDir,
          spend: createSpendRecorder(spendDb, spendRun()),
        });
      } finally {
        hubReadKey?.revoke();
        addReviewerToolStats(toolStatsTotal, toolStats);
      }
    };

    const unavailable = (
      cause: ReviewerTransientCause,
      lastErr: unknown,
      note?: string,
    ): ReviewerModelUnavailableError => {
      // Name the model the review was configured with; the fallback, if any,
      // is in the note and the timeline.
      if (reportDetail) {
        reportDetail(runId, {
          kind: 'review_model_unavailable',
          engine: primaryEngine,
          model: primaryModel || null,
          cause,
          attempts: transientFailures,
        });
        waitShown = false;
      } else {
        clearWait();
      }
      return new ReviewerModelUnavailableError({
        engine: primaryEngine,
        model: primaryModel || null,
        cause,
        attempts: transientFailures,
        lastErrorText: lastErr instanceof Error ? lastErr.message : String(lastErr),
        note:
          note ??
          (usingFallback && fallback
            ? `The fallback model ${reviewerModelLabel(fallback.engine, fallback.model)} failed the same way`
            : null),
      });
    };

    /** One reviewer turn, retried in place while the provider error passes. */
    const runTurnWithProviderRetry = async (prompt: string, logSuffix: string): Promise<string> => {
      let lastCause: ReviewerTransientCause = 'overloaded';
      for (;;) {
        try {
          const text = await runOneTurn(prompt, logSuffix);
          clearWait();
          return text;
        } catch (err) {
          if (args.signal?.aborted || (err instanceof Error && err.message === 'cancelled')) {
            clearWait();
            throw err;
          }
          // The fallback engine did not pass the machine's start check.
          if (
            usingFallback &&
            fallback &&
            desktopReview &&
            err instanceof DesktopReviewError &&
            err.code === 'engine_unavailable'
          ) {
            throw unavailable(
              lastCause,
              err,
              `The fallback model ${reviewerModelLabel(fallback.engine, fallback.model)} could not start on ${machineLabel(desktopReview.target)}: ${err.message}`,
            );
          }
          if (isReviewHostError(err)) {
            clearWait();
            throw err;
          }
          const cls = classifyAttemptError(err);
          if (cls.kind !== 'transient') {
            clearWait();
            throw err;
          }
          lastCause = cls.cause;
          transientFailures++;
          const failedLabel = reviewerModelLabel(engine, model);
          const errText = (
            err instanceof DesktopReviewError
              ? (err.providerError ?? err.message)
              : String(err instanceof Error ? err.message : err)
          ).slice(0, 300);
          if (attemptOutput) {
            // A half review must not be left on screen or merged into the next one.
            partialDiscarded = true;
            deps.broadcast({
              type: 'stream',
              sessionId,
              agentId: reviewer.id,
              agentName: reviewer.name,
              agentColor: reviewer.color,
              messageId: assistantMsgId,
              content: '',
              engine,
              model,
            });
          }
          if (transientFailures >= retryPolicy.maxAttempts) {
            log(
              `[in-session-reviewer] run=${runId}: ${failedLabel} ${reviewerTransientCausePhrase(cls.cause)}; ` +
                `giving up after ${transientFailures} attempt(s): ${errText}`,
            );
            throw unavailable(cls.cause, err);
          }
          const switchNow =
            !!fallback && !usingFallback && transientFailures >= retryPolicy.fallbackAfter;
          const delayMs = reviewerRetryDelayMs(
            retryPolicy,
            transientFailures,
            cls.retryAfterMs,
            random,
          );
          log(
            `[in-session-reviewer] run=${runId}: ${failedLabel} ${reviewerTransientCausePhrase(cls.cause)} ` +
              `(attempt ${transientFailures}/${retryPolicy.maxAttempts}); retrying in ${delayMs}ms` +
              `${switchNow && fallback ? ` with fallback ${reviewerModelLabel(fallback.engine, fallback.model)}` : ''}: ${errText}`,
          );
          showWait({
            kind: 'review_retry_wait',
            engine,
            model: model || null,
            cause: cls.cause,
            attempt: transientFailures + 1,
            maxAttempts: retryPolicy.maxAttempts,
            retryAt: new Date(now() + delayMs).toISOString(),
            nextEngine: switchNow && fallback ? fallback.engine : null,
            nextModel: switchNow && fallback ? fallback.model : null,
          });
          try {
            await sleep(delayMs, args.signal);
          } catch (sleepErr) {
            clearWait();
            throw sleepErr;
          }
          // The wait is over: the next attempt is reviewing, not waiting.
          clearWait();
          if (switchNow && fallback) {
            failoverNotices.push(
              `**Reviewed with the fallback model ${reviewerModelLabel(fallback.engine, fallback.model)}**: ` +
                `the reviewer's model ${failedLabel} ${reviewerTransientCausePhrase(cls.cause)}.`,
            );
            engine = fallback.engine;
            model = fallback.model;
            usingFallback = true;
          }
        }
      }
    };

    for (let attempt = 0; attempt < REVIEWER_FAILOVER_MAX_ATTEMPTS && !succeeded; attempt++) {
      if (desktopReview) {
        // No failover: another engine would mean a Hub CLI or a silent switch.
        try {
          rawText = await runTurnWithProviderRetry(userPrompt, '');
        } catch (err) {
          if (err instanceof ReviewerModelUnavailableError) throw err;
          if (isReviewHostError(err)) throw err;
          if (
            err instanceof DesktopReviewError &&
            err.providerError &&
            classifyAttemptError(err).kind === 'model_access'
          ) {
            throw new DesktopReviewError(
              err.code,
              reviewerModelAccessMessage(engine, model || null, err.providerError),
            );
          }
          if (!onDemand && err instanceof DesktopReviewError && err.engineFailure) {
            // Kept on the run, so the timeline, the session strip and the
            // editor can offer the engines that can start there.
            desktopDeps?.reportPhaseDetail?.(runId, {
              kind: 'review_engine_unavailable',
              machine: machineLabel(desktopReview.target),
              engine: err.engineFailure.engine,
              failure: err.engineFailure.kind,
              usableEngines: (err.engineFailure.usableEngines ?? []).filter(
                (e) => e !== err.engineFailure?.engine,
              ),
              ref: err.engineFailure.ref ?? null,
            });
            throw new DesktopReviewError(
              err.code,
              engineStartFailureMessage({
                engine: err.engineFailure.engine,
                kind: err.engineFailure.kind,
                machine: machineLabel(desktopReview.target),
                purpose: 'finalize',
                ref: err.engineFailure.ref,
              }),
              err.engineFailure,
            );
          }
          if (args.signal?.aborted || err instanceof DesktopReviewError) throw err;
          if (err instanceof Error && err.message === 'cancelled') throw err;
          throw reviewerGiveUpError(err);
        }
        succeeded = true;
        break;
      }
      try {
        rawText = await runTurnWithProviderRetry(userPrompt, '');
        succeeded = true;
      } catch (err: unknown) {
        lastError = err;
        // Never fail over a user/Finalize cancel — that is an intentional stop,
        // not an engine problem.
        if (args.signal?.aborted || (err instanceof Error && err.message === 'cancelled')) {
          throw err;
        }
        // Retries already ran out on a passing provider error: infrastructure.
        if (err instanceof ReviewerModelUnavailableError) throw err;
        // Another engine would not read any better from here.
        if (isReviewHostError(err)) throw err;
        const errorText = err instanceof Error ? err.message : String(err);
        // A model this account cannot use fails the same way on every retry.
        if (classifyAttemptError(err).kind === 'model_access') {
          throw new Error(reviewerModelAccessMessage(engine, model || null, errorText));
        }

        // A probe hiccup must never mask the real turn error.
        let availability: Record<SupportedEngine, EngineAvailability>;
        try {
          availability = await probe(config, { userId: roomOwnerId });
        } catch (probeErr) {
          log(
            `[in-session-reviewer] run=${runId}: availability probe failed during failover: ${
              probeErr instanceof Error ? probeErr.message : String(probeErr)
            }`,
          );
          // The probe itself hiccupped (likely part of the same outage), so we
          // cannot know if a fallback exists — give up on this turn. Still
          // classify the ORIGINAL turn error: a quota/timeout/auth failure here
          // is an infra stall, not a code-side review failure. Otherwise the
          // exact give-up path this hardening targets would leak as
          // `review_failed` whenever a probe blip coincides with the outage.
          throw reviewerGiveUpError(err);
        }

        // The reviewer spawn path (buildSessionMultiSpawnArgs) only knows how
        // to launch the session-multi engines; a chain candidate it cannot
        // spawn must be treated as unavailable so the planner skips it rather
        // than falling through to the claude branch with the wrong model.
        const reviewerAvailability = restrictToSpawnableEngines(availability);

        const plan = planEngineFailover({
          errorText,
          currentEngine: engine,
          transientRetries: TRANSIENT_TURN_ERROR_MAX_RETRIES,
          triedEngines: tried,
          availability: reviewerAvailability,
        });

        if (!plan.failover) {
          // A switch WAS warranted (an infra cause: quota/auth/transient-
          // exhausted) but every failover candidate is unavailable or already
          // tried → the turn stalled on infrastructure, not on the code.
          // Surface a typed stall so the orchestrator parks the run as
          // `review_stalled` (status infra_error) with a user notice, instead
          // of the code-implying `review_failed`.
          if (plan.reason === 'no-engine-available' && plan.trigger) {
            throw new ReviewerInfraStallError(err, plan.trigger);
          }
          // `not-failoverable` (a real reviewer bug / permanent error): surface
          // the original error so the orchestrator records `review_failed`.
          throw err;
        }

        const toModel = resolveEffectiveModel(config, plan.toEngine, {
          // Do NOT carry the reviewer's shared `model` across engines: it is
          // keyed to `reviewerBaseEngine` (e.g. a Claude-specific model), and
          // handing it to a different CLI asks that CLI to run a model it does
          // not offer — which is exactly the failure we are recovering from.
          // Only pass it when the fallback happens to be the base engine; the
          // target otherwise resolves its own per-user / default model. Mirrors
          // `resolveEffectiveEngineAndModel`'s engine-divergence guard.
          agentModel:
            plan.toEngine === reviewerBaseEngine ? (reviewer.model as string | undefined) : null,
          // Same owner-preference inputs as the initial resolution above:
          // ownerUserId + agentId are what let resolveEffectiveModel honor the
          // session owner's Reviewer model dropdown (their per-user
          // `agentModelOverrides` pick for the fallback engine). Dropping them
          // here would fall the failover back to the engine's application
          // default instead of the owner's configured model.
          ownerUserId: roomOwnerId,
          agentId: reviewer.id,
        });
        const noticeInput = {
          trigger: plan.trigger,
          fromEngine: engine,
          fromModel: model,
          toEngine: plan.toEngine,
          toModel,
          errorText,
        };
        log(formatFailoverLogLine(`finalize ${runId} reviewer`, noticeInput));
        failoverNotices.push(buildEngineFailoverNotice(noticeInput));
        tried.splice(0, tried.length, ...plan.tried);
        engine = plan.toEngine;
        model = toModel;
      }
    }

    if (!succeeded) {
      // Defensive: planEngineFailover returns `no-engine-available` (and we
      // throw above) once the chain is spent, so the loop normally exits via a
      // throw. This only fires if MAX_ATTEMPTS is somehow reached with every
      // attempt still failover-worthy — i.e. every attempt failed over on an
      // infra cause. Classify the last error so an infra chain still parks as a
      // stall rather than a code failure.
      const lastErr = lastError instanceof Error ? lastError : new Error(String(lastError));
      throw reviewerGiveUpError(lastErr);
    }

    // Parse the tail before persisting so JSON-only reviewer replies do
    // not leak the machine payload into chat. Missing or malformed tails
    // still persist the original text below, then throw after broadcast.
    let parsed = detectReviewVerdictBlock(rawText);

    // No-verdict retry: the turn resolved (the failover loop above already
    // handled engine errors), but the model omitted the required
    // `<agenthub:review-verdict>` tail. That is a recoverable compliance miss —
    // re-prompt the SAME engine with a corrective nudge instead of terminating
    // the whole Finalize run as `review_failed`. Only once the retry budget is
    // spent does control fall through to the deliberate throw below.
    //
    // The retry carries the previous draft as delimited reference data and does
    // NOT forbid re-inspection — each retry is a fresh one-shot spawn with no
    // memory of the prior turn. `baseUserPrompt` is the unmodified prompt so the
    // nudge + draft are rebuilt fresh each iteration (never compounding).
    const baseUserPrompt = userPrompt;
    for (
      let verdictRetry = 1;
      verdictRetry < REVIEWER_NO_VERDICT_MAX_ATTEMPTS && !(parsed.present && parsed.task);
      verdictRetry++
    ) {
      if (args.signal?.aborted) break;
      log(
        `[in-session-reviewer] run=${runId}: reviewer turn ended without a usable verdict ` +
          `(present=${parsed.present}, reason=${parsed.reason ?? 'none'}); retry ${verdictRetry}/${
            REVIEWER_NO_VERDICT_MAX_ATTEMPTS - 1
          } with corrective nudge`,
      );
      userPrompt = buildNoVerdictRetryUserPrompt(baseUserPrompt, rawText);
      try {
        rawText = await runTurnWithProviderRetry(userPrompt, ` (no-verdict retry ${verdictRetry})`);
      } catch (err) {
        // A cancel is intentional — propagate untouched.
        if (args.signal?.aborted || (err instanceof Error && err.message === 'cancelled')) {
          throw err;
        }
        if (
          err instanceof DesktopReviewError ||
          err instanceof ReviewerModelUnavailableError ||
          isReviewHostError(err)
        ) {
          throw err;
        }
        // An engine error on the retry (auth/quota/timeout) can happen even
        // though the first turn succeeded. Do NOT swallow it into a
        // missing-verdict `review_failed`: route it through the SAME
        // classification the give-up sites use, so an infra cause becomes a
        // `ReviewerInfraStallError` (→ `review_stalled`) and only a genuine
        // failure stays raw (→ `review_failed`).
        log(
          `[in-session-reviewer] run=${runId}: no-verdict retry ${verdictRetry} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        throw reviewerGiveUpError(err);
      }
      parsed = detectReviewVerdictBlock(rawText);
    }
    // Second line of defence: the reviewer did try to read files and its
    // sandbox refused every one, so it saw only the diff.
    // Without the project's opt-in that is the same failure as a failed read
    // check, so no verdict from the diff alone.
    // A machine review gets the same rule from the counts its machine sent.
    if (desktopReview && machineReadStatsUnknown) {
      log(
        `[in-session-reviewer] run=${runId}: the desktop app on ${machineLabel(desktopReview.target)} sent no read counts; not checking for a diff-only review`,
      );
    } else if (!diffOnly && reviewerReadsAllDenied(toolStatsTotal)) {
      const refused = `its sandbox refused every file read it tried (${toolStatsTotal.sandboxDenials} of ${toolStatsTotal.readAttempts} reads refused)`;
      const reason = desktopReview
        ? `on ${machineLabel(desktopReview.target)}, ${refused}`
        : refused;
      if (!allowDiffOnly) throw new ReviewerWorktreeUnreadableError(reason);
      diffOnly = { reason: 'reads_failed', detail: null };
      log(`[in-session-reviewer] run=${runId}: ${reason}; project allows a diff-only review`);
    }
    const diffOnlyFinal = diffOnly as { reason: DiffOnlyReason; detail: string | null } | null;
    if (diffOnlyFinal) {
      failoverNotices.unshift(diffOnlyReviewNotice(diffOnlyFinal.reason, diffOnlyFinal.detail));
    }
    // Prepend any engine-switch notices so the human reading the review knows a
    // different model produced it — the user did not ask for the switch, so it
    // has to be visible rather than letting another engine answer silently.
    if (partialDiscarded) {
      failoverNotices.push(
        'A reviewer attempt stopped partway on a provider error; its partial output was discarded and the review ran again.',
      );
    }
    const reviewText = prependFailoverNotices(
      buildVisibleReviewerText(rawText, parsed.task),
      failoverNotices,
    );
    const visibleText = onDemand ? `${onDemand.label}\n\n${reviewText}` : reviewText;

    // Persist the assistant message into the session timeline. Use the
    // SAME id we used for the streaming events so subscribers can join
    // partial-text events to the final row without re-keying.
    try {
      deps.stmts.addMessage.run(
        assistantMsgId,
        sessionId,
        'assistant',
        visibleText,
        engine,
        model,
        null,
        reviewerMessageMetadata(desktopReview, onDemand),
        reviewer.id,
        reviewer.name,
        reviewer.color ?? null,
      );
      deps.stmts.touchSession.run(sessionId);
    } catch (err) {
      log(
        `[in-session-reviewer] persist message failed for run=${runId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    deps.broadcast({
      type: 'message',
      message: {
        id: assistantMsgId,
        session_id: sessionId,
        role: 'assistant',
        agent_id: reviewer.id,
        agent_name: reviewer.name,
        agent_color: reviewer.color,
        content: visibleText,
        engine,
        model,
        created_at: new Date(now()).toISOString(),
      },
    });
    deps.broadcast({
      type: 'done',
      sessionId,
      agentId: reviewer.id,
      agentName: reviewer.name,
    });

    // Missing or malformed tail produces a deliberate throw — the
    // reviewer-dispatch helper turns this into a `review_failed` outcome
    // so the orchestrator does not silently treat a blank reviewer
    // message as "approved".
    if (!parsed.present) {
      throw new Error(
        `reviewer turn ended without a parseable review verdict (run=${runId}) — expected a <agenthub:review-verdict> block or trailing {"verdict":...} JSON`,
      );
    }
    if (!parsed.task) {
      throw new Error(
        `reviewer tail block was malformed (run=${runId}, reason=${parsed.reason ?? 'unknown'})`,
      );
    }

    // A `changes_requested` verdict with zero findings is self-contradictory:
    // the verdict decision tree only reaches `changes_requested` on a finding
    // scored > 3, and the reviewer is told a coverage gap with no line still
    // emits as a file-level thread. When it happens anyway the review round
    // renders "Changes requested / No findings on this pass" and the fix
    // dispatch body comes out empty — the user-visible "reviewer posted
    // changes but no changes were attached" report. Recover the reviewer's
    // prose critique as a single file-level finding so the review round and
    // the fix loop both carry the reviewer's actual reasoning.
    let verdict = parsed.task.verdict;
    let threads = parsed.task.threads;
    if (verdict === 'changes_requested' && threads.length === 0) {
      const prose = stripReviewVerdictBlock(rawText).trim();
      if (!prose) {
        // Block-only reply with no prose and no findings: there is nothing
        // actionable to attach. Fail loudly rather than drive the fix loop on
        // an empty request-for-changes (which would re-review and re-request
        // with nothing to fix until the round cap).
        throw new Error(
          `reviewer requested changes with no findings and no prose to recover (run=${runId})`,
        );
      }
      threads = [
        {
          file_path: REVIEWER_GENERAL_FEEDBACK_ANCHOR,
          line_start: null,
          line_end: null,
          body: prose,
        },
      ];
    }

    // Access-failure-only notes are not implementer work. Leaving them as
    // `changes_requested` loops Finalize forever: the diff never shrinks and
    // sandbox reads keep failing. Coerce to approved so CI can run. Mixed
    // real defects still block.
    verdict = coerceEnvironmentOnlyReviewVerdict(verdict, threads);
    return {
      verdict,
      threads,
      selection: parsed.task.selection,
      reviewedBy: { engine, model, fallback: usingFallback },
      ...(diffOnlyFinal ? { diffOnly: diffOnlyFinal } : {}),
    };
  }
}

/**
 * How an on-demand review (no Finalize run) differs from a Finalize review:
 * the caller has already computed the diff of the current changes, cleared a
 * desktop-run session's machine, and wants the reply labelled in the chat.
 */
export interface OnDemandReviewerOptions {
  reviewId: string;
  /** First line of the reviewer's chat message. */
  label: string;
  /** Note on the base the diff was taken against (could not be refreshed, not found). */
  baseNote?: string | null;
  /** For a desktop-run session: the machine review the caller prepared. */
  desktop?: PreparedDesktopReview | null;
  /** An engine the person picked for this review (a session on this server). */
  engine?: string | null;
  /** The review waits to retry a passing provider error (text), or stopped waiting (null). */
  onRetryWait?: (message: string | null) => void;
}

function reviewerMessageMetadata(
  desktopReview: PreparedDesktopReview | null,
  onDemand: OnDemandReviewerOptions | null,
): string | null {
  const base = desktopReview ? withAutomation(null, desktopReview.automation) : null;
  if (!onDemand) return base;
  let meta: Record<string, unknown> = {};
  try {
    meta = base ? (JSON.parse(base) as Record<string, unknown>) : {};
  } catch {
    meta = {};
  }
  return JSON.stringify({ ...meta, onDemandReviewId: onDemand.reviewId });
}

/**
 * File-path label for the synthesized fallback finding used when a reviewer
 * returns `changes_requested` with no anchored threads. Rendered as the file
 * group header in the review round block and as the anchor in the fix-dispatch
 * body, so it reads as a general (non-line-anchored) note rather than a real
 * path.
 */
export const REVIEWER_GENERAL_FEEDBACK_ANCHOR = 'General review feedback';

/**
 * Pick the project's reviewer-role agent id. Returns the first agent
 * with `role: 'reviewer'`; the autonomy + spawn-cleanup paths already
 * assume single-reviewer-per-project so we match that convention.
 *
 * Exported for tests.
 */
export function pickReviewerAgentId(project: Project): string | null {
  const list = Array.isArray(project.agents) ? project.agents : [];
  for (const a of list) {
    // A linked project's agent taken out of use (removed on its Hub, folded or
    // dropped) is kept only for its sessions.
    const outOfUse = !!(a && (a.hubRemoved || a.foldedInto || a.droppedOnLink));
    if (a && a.role === 'reviewer' && !outOfUse && typeof a.id === 'string' && a.id) {
      return a.id;
    }
  }
  return null;
}

/**
 * Force any failover-chain engine the in-session reviewer cannot actually
 * spawn to `available: false`.
 *
 * `buildSessionMultiSpawnArgs` only launches the {@link SESSION_MULTI_ENGINES}
 * (claude-code / cursor-agent / gemini-cli / codex-cli / grok-cli). Failover
 * chains may grow extra engines that have no spawn branch; marking those
 * unavailable makes {@link planEngineFailover} skip them instead of picking one
 * this path cannot honour.
 *
 * Exported for tests.
 */
export function restrictToSpawnableEngines(
  availability: Record<SupportedEngine, EngineAvailability>,
): Record<SupportedEngine, EngineAvailability> {
  const spawnable = new Set<string>(SESSION_MULTI_ENGINES);
  const out = { ...availability };
  for (const key of Object.keys(out) as SupportedEngine[]) {
    if (!spawnable.has(key) && out[key]?.available) {
      out[key] = {
        ...out[key],
        available: false,
        reason: 'unknown',
        detail: 'not supported by the in-session reviewer spawn path',
      };
    }
  }
  return out;
}

/**
 * Prepend engine-switch notices (if any) above the reviewer's visible text,
 * separated by a rule so the switch banner reads distinctly from the review.
 */
function prependFailoverNotices(visibleText: string, notices: readonly string[]): string {
  if (notices.length === 0) return visibleText;
  return `${notices.join('\n\n')}\n\n---\n\n${visibleText}`;
}

function buildVisibleReviewerText(
  rawText: string,
  parsedTask: ReturnType<typeof detectReviewVerdictBlock>['task'],
): string {
  const stripped = stripReviewVerdictBlock(rawText).trim();
  if (stripped) return stripped;
  if (parsedTask) {
    const findingWord = parsedTask.threads.length === 1 ? 'finding' : 'findings';
    return `Review verdict: ${parsedTask.verdict} (${parsedTask.threads.length} ${findingWord}).`;
  }
  return rawText;
}

/**
 * Prepended ahead of the reviewer's standing prompt so a stale
 * "fetch the PR or stop" seed cannot abort the turn. Recency + primacy:
 * the same contract is repeated after the enriched prompt.
 */
export const FINALIZE_REVIEWER_TURN_OVERRIDE = `## THIS TURN (Finalize Code Changes) — overrides everything below

You are reviewing a **local diff that is already attached to this turn** (review corpus on the session rule / system-prompt file / stdin, plus the user prompt). There is no pull request yet, so there is no PR number, repository, or dispatch PR metadata — that is expected. Do **not** stop, refuse, or ask for a PR URL. Do **not** call \`gh\` or any PR API. Review the attached corpus and emit \`<agenthub:review-verdict>\`. If the prompt flags **Partial input**, the corpus is incomplete: read the omitted files — your Read/Bash tools work. A read that still fails is an **access failure**: report it in the prose, do not score it as an implementation defect, and still end the turn with the verdict block.`;

/**
 * Compact directive pinned at the very END of the reviewer's combined prompt.
 *
 * Grok/Gemini/Cursor pass `systemPrompt + userPrompt` through a single `-p`
 * argument; a large enriched system prompt plus a big diff can exceed the argv
 * cap, and `applyArgvPromptCap` keeps the tail and drops the head — taking the
 * Finalize override ({@link FINALIZE_REVIEWER_TURN_OVERRIDE}) and the diff with
 * it. This reminder rides last so the load-bearing contract (no PR, read the
 * worktree, emit the verdict, do not stop) survives that trim intact.
 */
export const FINALIZE_REVIEWER_TAIL_REMINDER = `---

REMINDER — Finalize local-diff review (read-only). This survives even if the text above was trimmed to fit:
- There is NO GitHub PR yet. Do not call \`gh\`, fetch a PR, or ask for a PR URL. Start from the attached review corpus; if Partial input is flagged, read omitted files when those reads work.
- Do NOT stop after announcing a plan to read files. End THIS turn with the \`<agenthub:review-verdict>\` block. A turn that ends without that block fails the review.
- An access failure (a tool call that errors) is not an implementation defect. Report it in the prose, decide on what you did read, and still emit the verdict block — withholding it fails the review outright.
- Do not edit, commit, or push anything.`;

/**
 * Compose the reviewer's system prompt: a hard Finalize override, then the
 * enriched workspace prompt, then a read-only reinforcement that no GitHub
 * PR exists yet.
 *
 * No I/O, exported for tests.
 */
export function composeReviewerSystemPrompt(
  enrichedPrompt: string,
  project: Project,
  card: KanbanCardRow,
): string {
  const cardLabel = card.title ? `"${card.title}"` : `\`${card.id}\``;
  const projectLabel = project.name ?? project.id ?? 'this project';
  return `${FINALIZE_REVIEWER_TURN_OVERRIDE}

${enrichedPrompt}

## Finalize Code Changes — In-session Reviewer (read-only)

You are reviewing the **local diff** of a feature branch in **${projectLabel}** for card ${cardLabel}.

**Constraints:**
- Do NOT edit files, run mutating shell commands, commit, or push.
- Do NOT call \`gh\`, the GitHub API, or any HTTP endpoint to fetch PR data — **no PR exists yet**. Missing PR number / dispatch metadata is expected. The attached review corpus is your starting input. If it flags **Partial input**, read the omitted files — your Read/Bash tools work. A read that still fails is an access failure: report it, do not score it as an implementation defect, and still emit the verdict block. Do **not** stop or ask for a PR URL.
- Write your review as a normal chat message — prose first, then a SINGLE structured tail block.

**Output contract — end your turn with this block (and nothing after it):**

\`\`\`
<agenthub:review-verdict>
{
  "verdict": "approved" | "changes_requested",
  "threads": [
    {"file_path": "server/foo.ts", "line_start": 42, "line_end": 45, "body": "**[6/10]** ..."}
  ]
}
</agenthub:review-verdict>
\`\`\`

\`threads\` may be empty when there is genuinely nothing worth flagging. Always include the block; the orchestrator parses it off the tail and persists verdict + threads to the side-panel and the push gate.`;
}

export interface OneTurnArgs {
  engine: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  /** Out-of-band unified diff; must not ride the argv user prompt. */
  reviewCorpus?: string | null;
  bins: {
    claude: string;
    cursor: string;
    gemini: string;
    codex: string;
    grok?: string;
  };
  cwd: string;
  spawnEnv: NodeJS.ProcessEnv;
  logTag: string;
  codexDangerBypass: boolean;
  cursorSandboxBypass: boolean;
  codexProfile: string | null | undefined;
  /** Keep the engine's auto-approve flag so a stray tool call cannot stall. */
  reviewerReadOnly: boolean;
  /** From the pre-review read check; `guarded` drops Codex's sandbox and runs it under Landlock. */
  reviewerSandbox?: ReviewerReadMode;
  /** Read-only Hub key for a `guarded` turn, which does not get the one in `spawnEnv`. */
  hubReadKey?: string;
  /** Filled with the turn's tool results, to spot a review whose reads were all refused. */
  toolStats?: ReviewerToolStats;
  /** Directive pinned at the tail of the combined prompt (survives the argv cap). */
  tailReminder: string;
  timeoutMs: number;
  signal?: ReviewerCancelSignal;
  sessionId: string;
  activeProcesses?: Map<string, ActiveChatProcess>;
  spawnFn: typeof spawn;
  broadcast: BroadcastFn;
  reviewerName: string;
  reviewerColor: string | null | undefined;
  reviewerId: string;
  assistantMsgId: string;
  config?: Pick<AppConfig, 'engineValidModels' | 'engineDefaultModels'>;
  /** Reviewer spawn owner + data dir — used to warm Cursor's OAuth token. */
  ownerUserId?: string | null;
  dataDir?: string | null;
  /** Books what the run cost. On a desktop machine it only collects the figures for the Hub. */
  spend?: SpendRecorder;
}

/**
 * Drive one CLI turn end-to-end and return the assembled assistant text.
 * Throws on cancellation, timeout, or stream-level errors. Cursor's
 * `create-chat` pre-spawn is handled lazily — production never exercises
 * it because the reviewer agent is configured to use claude-code in the
 * default project layout; tests can override the spawn factory entirely.
 */
export async function runReviewerCliTurn(args: OneTurnArgs): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const planAndSpawn = async (): Promise<void> => {
      let cursorChatId: string | null = null;
      if (args.engine === 'cursor-agent') {
        // Cursor renews its OAuth token only as a side effect of
        // `cursor-agent status`, never on `create-chat` / `-p`. Warm it so an
        // expired-but-refreshable login self-heals instead of failing the
        // review. Mirrors `chat.ts` and `design-chat.ts`.
        await warmCursorAuthForSpawn({
          cursorBin: args.bins.cursor,
          userId: args.ownerUserId ?? null,
          dataDir: args.dataDir ?? null,
        });
        try {
          cursorChatId = await createCursorChat(args.bins.cursor, args.cwd, args.spawnEnv);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }

      let plan;
      try {
        plan = buildSessionMultiSpawnArgs({
          engine: args.engine,
          model: args.model,
          systemPrompt: args.systemPrompt,
          userPrompt: args.userPrompt,
          reviewCorpus: args.reviewCorpus,
          cursorChatId,
          bins: args.bins,
          logTag: args.logTag,
          codexDangerBypass: args.codexDangerBypass,
          cursorSandboxBypass: args.cursorSandboxBypass,
          codexProfile: args.codexProfile,
          advisory: true,
          reviewerReadOnly: args.reviewerReadOnly,
          ...(args.reviewerSandbox ? { reviewerSandbox: args.reviewerSandbox } : {}),
          tailReminder: args.tailReminder,
          sessionId: args.sessionId,
          cwd: args.cwd,
          codexEnv: args.spawnEnv,
          config: args.config,
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const parser = createStreamParser(args.engine);
      let finalText = '';
      let partialFallback = '';
      let errorOutput = '';
      let streamErrorMessage = '';
      let spawnErrored = false;
      let cancelled = false;

      const stdinSetting: 'ignore' | 'pipe' = plan.stdinPrompt !== null ? 'pipe' : 'ignore';
      const baseEnv: NodeJS.ProcessEnv = { ...args.spawnEnv, ...plan.extraEnv };
      isolateCheckoutHome(baseEnv, args.cwd, args.sessionId);
      // Guarded mode turns the CLI's own sandbox off, so it only ever runs
      // under the Landlock launcher, where the kernel keeps the worktree
      // read-only.
      let launch: Awaited<ReturnType<typeof landlockLaunch>>;
      try {
        launch =
          args.reviewerSandbox === 'guarded'
            ? await landlockLaunch(plan.bin, plan.args, baseEnv, {
                cwd: args.cwd,
                hubReadKey: args.hubReadKey,
              })
            : { bin: plan.bin, args: plan.args, env: baseEnv, cleanup: () => {} };
      } catch (err) {
        plan.systemPromptFileCleanup?.();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const proc = args.spawnFn(launch.bin, launch.args, {
        cwd: args.cwd,
        env: launch.env,
        stdio: [stdinSetting, 'pipe', 'pipe'],
        detached: true,
      }) as ChildProcess;
      const toolCalls = new Map<string, { tool: string; input: unknown }>();

      // Key by sessionId so handleMultiAgentCancel can SIGTERM us, but never
      // over a chat turn that is still running in this session.
      const processHandle = wrapHostChildProcess(proc);
      const releaseProcessSlot = (): void => {
        if (args.activeProcesses) {
          releaseSessionProcessSlot(args.activeProcesses, args.sessionId, processHandle);
        }
      };
      if (args.activeProcesses) {
        claimSessionProcessSlot(args.activeProcesses, args.sessionId, processHandle);
      }
      trackChild(proc);

      if (plan.stdinPrompt !== null) {
        // EPIPE-safe: the reviewer-turn timeout below SIGTERMs the child, and
        // a grok-cli/codex reviewer that never got past its API error still
        // has the whole system+corpus prompt queued in this pipe. Without the
        // guard that broken pipe was an uncaught exception that exited the
        // Hub (prod 2026-09-17). See child-stdin.ts.
        endChildStdin(proc, plan.stdinPrompt, `reviewer ${args.engine} session=${args.sessionId}`);
      }

      const timer = setTimeout(() => {
        killProcessGroup(proc, 'SIGTERM');
        reject(new Error(`reviewer turn timed out after ${args.timeoutMs}ms`));
      }, args.timeoutMs);

      const onAbort = (): void => {
        cancelled = true;
        try {
          killProcessGroup(proc, 'SIGTERM');
        } catch {
          /* ignore */
        }
      };
      let unsubscribeAbort: (() => void) | null = null;
      if (args.signal) {
        if (args.signal.aborted) {
          onAbort();
        } else {
          unsubscribeAbort = args.signal.onAbort(onAbort);
        }
      }

      proc.stdout!.on('data', (chunk: Buffer) => {
        for (const ev of parser.feed(chunk)) {
          args.spend?.onEvent(ev);
          if (ev.type === 'assistant_text') {
            const text = typeof ev.text === 'string' ? ev.text : JSON.stringify(ev.text ?? '');
            if (ev.replacesAssistantBuffer) {
              finalText = text;
              partialFallback = '';
            } else if (ev.partial) {
              partialFallback += text;
            } else {
              finalText += text;
            }
            args.broadcast({
              type: 'stream',
              sessionId: args.sessionId,
              agentId: args.reviewerId,
              agentName: args.reviewerName,
              agentColor: args.reviewerColor,
              messageId: args.assistantMsgId,
              content: finalText || partialFallback,
              engine: args.engine,
              model: args.model,
            });
          }
          if (ev.type === 'result' && ev.isError && ev.text) {
            if (!streamErrorMessage) streamErrorMessage = ev.text;
          }
          if (ev.type === 'tool_use' && args.toolStats) {
            toolCalls.set(ev.id, { tool: ev.tool, input: ev.input });
          }
          if (ev.type === 'tool_result' && args.toolStats) {
            recordReviewerToolResult(args.toolStats, toolCalls.get(ev.toolUseId) ?? null, ev);
          }
        }
      });
      proc.stderr!.on('data', (chunk: Buffer) => {
        errorOutput += chunk.toString();
      });

      proc.on('close', (code: number | null) => {
        clearTimeout(timer);
        launch.cleanup();
        if (plan.systemPromptFileCleanup) {
          plan.systemPromptFileCleanup();
        }
        if (unsubscribeAbort) {
          try {
            unsubscribeAbort();
          } catch {
            /* best-effort */
          }
        }
        releaseProcessSlot();
        const lastEvents = parser.flush();
        for (const ev of lastEvents) args.spend?.onEvent(ev);
        args.spend?.finish();
        if (cancelled) {
          reject(new Error('cancelled'));
          return;
        }
        if (spawnErrored) return;
        for (const ev of lastEvents) {
          if (ev.type === 'assistant_text') {
            const text = typeof ev.text === 'string' ? ev.text : JSON.stringify(ev.text ?? '');
            if (ev.replacesAssistantBuffer) {
              finalText = text;
              partialFallback = '';
            } else if (ev.partial) {
              partialFallback += text;
            } else {
              finalText += text;
            }
          }
        }
        const assembled = (finalText || partialFallback).trim();
        // Claude Code writes an API error as its reply too, so text alone does not
        // make a review. One that reached its verdict stands.
        const failedWithoutVerdict =
          !!streamErrorMessage && !detectReviewVerdictBlock(assembled).present;
        if ((code !== 0 && !assembled) || failedWithoutVerdict) {
          reject(
            new Error(
              streamErrorMessage ||
                stripStderrNoise(errorOutput) ||
                `reviewer exited with code ${code}`,
            ),
          );
        } else {
          resolve(assembled);
        }
      });
      proc.on('error', (err: Error) => {
        spawnErrored = true;
        clearTimeout(timer);
        launch.cleanup();
        if (plan.systemPromptFileCleanup) {
          plan.systemPromptFileCleanup();
        }
        releaseProcessSlot();
        reject(err);
      });
    };

    planAndSpawn().catch((err: unknown) => {
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function createCursorChat(cursorBin: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  // Bounded: an unbounded exec strands the whole Finalize review when the
  // Cursor CLI wedges (an expired login reproduces it) — the run then sits
  // until the 60-minute Finalize timeout instead of erroring. See
  // `cursor-create-chat.ts`.
  return createCursorChatBounded(cursorBin, { cwd, env });
}
