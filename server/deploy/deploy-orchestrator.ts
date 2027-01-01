/**
 * Deployment Module, Phase 3.
 *
 * Executes a project's `.agent-hub/deploy.yaml` environment pipeline inside a
 * RunnerBackend lease (the SAME local-DinD / remote-fleet seam Finalize uses,
 * `server/finalize/runner-backend.ts`) — or, for `runs-on: host`, directly on
 * the Hub host in-process with no container or runner acquire. Responsibilities:
 *
 *   1. Resolve the requested environment from the parsed {@link DeployConfig}.
 *   2. Acquire the per-environment concurrency lock (one deploy per env) — a
 *      trigger to a busy environment is rejected with {@link EnvironmentBusyError}
 *      (the REST layer maps this to 409). Mirrors a GitHub concurrency group
 *      with `cancel-in-progress: false` (epic decision `concurrency`).
 *   3. Create the `deployments` row + per-step `deployment_steps` rows.
 *   4. GATED environments (`approval: true`) park at `awaiting_approval` and do
 *      NOT run steps here — the approval gate + resume live in a later phase
 *      (epic decision `approval-auth`). The env lock stays held while parked so
 *      the environment remains serialized. Automated `schedule` and
 *      `release_gate` triggers are the exceptions: they bypass the gate and
 *      deploy immediately, since the operator opted into unattended deployment
 *      when configuring them (see {@link APPROVAL_BYPASS_TRIGGERS}). A
 *      self-running project that always asks before a production deploy parks
 *      every one no person started, whatever the environment or trigger says,
 *      and asks its owner (`always-ask.ts`, `deploy-person-approval.ts`).
 *      An automatic rollback waits for nobody ({@link requireAutoRollback}).
 *   5. Otherwise run each step in declaration order as a single
 *      `bash -euo pipefail -c <run>` invocation via the lease's `spawnStep`,
 *      fail-fast on the first non-zero exit (remaining steps → `skipped`).
 *   6. On success: record the now-live ref on the environment and release the
 *      lock. On any terminal state: release the lease + lock (idempotent). A
 *      self-running project's environment with a `health` block then starts its
 *      check, which `deploy-health-watch.ts` carries on.
 *
 * Locked epic decisions encoded here:
 *   - Runner profile: deploy jobs run UNCONSTRAINED (full CPU/RAM + egress). The
 *     GitHub-parity caps exist only to keep the correctness GATE honest and must
 *     not throttle real deploys (`runner-profile`). We force `'unconstrained'`
 *     on the lease.
 *   - Secrets: PROJECT-level secrets are injected into the job env via
 *     `mergeProjectSecretsSpawnEnv` (the same store Finalize/previews use),
 *     then the deploy environment's own secrets
 *     (`deployment-env-secrets-store.ts`) are layered on top and win on a key
 *     clash. Environment secrets reach no other spawn, and their `secret`-kind
 *     values are redacted from step output.
 *
 * Live progress: every state transition broadcasts a `deployment_update`
 * WebSocket event carrying the full deployment row + ordered steps so the UI
 * re-renders the progress list without a refetch.
 *
 * TESTS MUST MOCK the RunnerBackend — never spawn a real CLI/container. Inject
 * `deps.runnerBackend` with a fake lease whose `spawnStep` emits scripted
 * stdout/close events (see `deploy-orchestrator.test.ts`).
 */
import { existsSync, rmSync } from 'fs';
import { getDb } from '../db.js';
import type { AppConfig, BroadcastFn, DeploymentRow, Project } from '../types.js';
import { asksPersonFor, requirePersonFor, settleWaitingWork } from '../always-ask.js';
import { PRODUCTION_DEPLOY } from '../always-ask-kinds.js';
import type { JobClaimSpec, RunnerBackend, RunnerLease } from '../finalize/runner-backend.js';
import { resolveRunnerBackend } from '../finalize/runner-backend.js';
import { acquireRunnerWithRetry, resolveDeployAcquireBackoffMs } from './deploy-acquire-retry.js';
import {
  classifyDeployRunnerLoss,
  describeDeployRunnerLoss,
  deployRunnerUndeliveredBackoffMs,
  isUndeliveredDeployRunnerLoss,
  resolveDeployRunnerLossRetries,
  resolveDeployRunnerUndeliveredRetries,
} from './deploy-runner-loss.js';
import type { RunnerJobLossProbe } from '../finalize/runner-queue.js';
import type { SpawnedStep, SpawnStepFn } from '../finalize/step-runner.js';
import { defaultSpawnStep } from '../finalize/step-runner.js';
import {
  isHostRunsOn,
  resolveDeployRunnerClass,
  isMacosRunsOn,
  macosRunnerMismatch,
  resolveRunsOnImage,
} from '../finalize/runner-images.js';
import { keepOrg } from '../org-context.js';
import { getActiveOrgId } from '../orgs.js';
import { mergeProjectSecretsSpawnEnv } from '../project-secrets-spawn.js';
import { loadEnvironmentSecretsForDeploy } from './deployment-env-secrets-store.js';
import { createSecretRedactor } from './secret-redaction.js';
import { secretValuesFromEnv } from '../secret-env.js';
import { projectSecretNames } from '../preview/preview-secrets-store.js';
import { applyGithubSpawnCredentials } from '../spawn-github-credentials.js';
import { hasAtLeastRole, parseRole } from '../roles.js';
import {
  acquireEnvironmentLock,
  addDeploymentStep,
  claimDeploymentApproval,
  createDeployment,
  ensureDeploymentEnvironment,
  getDeployment,
  getDeploymentEnvironment,
  listRecoverableDeployments,
  listDeploymentApprovals,
  listDeploymentSteps,
  mergeDeploymentReleaseVersion,
  recordDeploymentApproval,
  recordDeploymentReleaseItems,
  releaseEnvironmentLock,
  resolveDeploymentReleaseCandidates,
  setDeploymentStepGithubRun,
  setEnvironmentCurrentRef,
  updateDeploymentStatus,
  updateDeploymentStepStatus,
} from './deployment-store.js';
import {
  broadcastDeploymentHealth,
  checksDeployHealth,
  getHealthCheck,
  healthCheckRolledBackBy,
  lastVerifiedDeployment,
  patchHealthCheck,
  startHealthCheck,
  withDeploymentHealth,
} from './deploy-health-store.js';
import { parseHealthSnapshot, type DeployHealthConfig } from './deploy-health.js';
import { AUTO_ROLLBACK_TRIGGER } from '../../shared/utils/deployHealth.js';
import { DeployConfigError } from './deploy-config-error.js';
import { automaticWorkRefusal } from '../project-autonomy.js';
import {
  requireHealthAllowed,
  resolveDeployEnvironment,
  type DeployConfig,
  type DeployEnvironmentConfig,
  type DeployStep,
} from './deploy-config.js';
import {
  compileGithubWorkflowResumeRun,
  parseGithubRunMarker,
  describeGithubRunOutcome,
  type GithubRunResult,
  parseReleaseVersionMarker,
  type GithubWorkflowStepSpec,
} from './github-workflow-step.js';
import { collectReleaseRangeLinks, type ReleaseRangeLinks } from './release-range.js';
import {
  countUnreadSupportTickets,
  markSupportTicketsReleasedToProd,
  ticketsOfReleaseItem,
} from '../support-tickets-store.js';
import { reportDefect } from '../signals/escaped-defect-events.js';
import { serializeSupportTicketForBroadcast } from '../support-ticket-serialization.js';
import {
  addRelease,
  beginRelease,
  deployUnderWay,
  recordStartedApp,
  releaseSteps,
  requireHosted,
  undeclaredHostedEnvironment,
} from '../preview/production-release.js';
import { getRelease } from '../preview/production-release-store.js';
import { enqueueReleaseNotificationsForDeployment } from '../release-notification-outbox.js';
import type { ReleaseDigestRunner } from '../release-digest.js';

/** Max lines of combined step output retained for the failure message / step error. */
const STEP_TAIL_LINES = 50;

/**
 * Byte cap on a single un-terminated output line. A deploy command that streams
 * without ever emitting a newline would otherwise grow the per-step buffer
 * unbounded until the Hub process is pressured/OOM-killed. We keep only the last
 * N bytes of an in-flight line, so total retained output is bounded regardless of
 * what arbitrary `deploy.yaml` commands print.
 */
const STEP_TAIL_LINE_MAX_BYTES = 64 * 1024;

/**
 * Minimal env allowlist a deploy step starts from. Project-scoped secrets
 * (merged via `mergeProjectSecretsSpawnEnv`) are layered ON TOP of this; the
 * runner backend adds its own basics (HOME/USER/…). We deliberately do NOT pass
 * the Hub server's full `process.env` into arbitrary `deploy.yaml` commands —
 * that would expose the Hub's own app/API keys and infra credentials. Only these
 * harmless locale/path basics pass through.
 */
const DEPLOY_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
] as const;

/** Build the minimal allowlisted base env for a deploy job (before secret merge). */
function buildDeployBaseEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  for (const key of DEPLOY_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) base[key] = value;
  }
  return base;
}

/**
 * Rejection for a trigger against an environment that already holds an in-flight
 * (or awaiting-approval) deploy. The REST layer maps this to HTTP 409.
 */
/**
 * Error stamped on a row that lost the environment-lock race right after it was
 * created. Such a row never ran.
 */
export const LOCK_RACE_CANCEL_ERROR =
  'environment busy: another deployment acquired the lock first';

export class EnvironmentBusyError extends Error {
  readonly activeDeploymentId: string | null;
  constructor(activeDeploymentId: string | null) {
    super(
      activeDeploymentId
        ? `environment is busy: deployment ${activeDeploymentId} is in flight`
        : 'environment is busy: another deployment is in flight',
    );
    this.name = 'EnvironmentBusyError';
    this.activeDeploymentId = activeDeploymentId;
  }
}

/**
 * Rejection for an approval attempt that cannot legally resume a deployment.
 * Phase 5's REST layer maps `reason` to 403/404/409/422 as appropriate.
 */
export class DeploymentApprovalError extends Error {
  readonly reason:
    | 'forbidden'
    | 'not_found'
    | 'approval_not_required'
    | 'invalid_status'
    | 'lock_lost'
    | 'missing_plan';

  constructor(reason: DeploymentApprovalError['reason'], message: string) {
    super(message);
    this.name = 'DeploymentApprovalError';
    this.reason = reason;
  }
}

export interface DeployOrchestratorDeps {
  broadcast: BroadcastFn;
  /** RunnerBackend to lease a runner from. Defaults to {@link resolveRunnerBackend}. */
  runnerBackend?: RunnerBackend;
  /**
   * Step spawner for a `runs-on: host` deploy — runs each step in-process on the
   * Hub host with no container (the same seam Finalize uses for its native/host
   * jobs). Defaults to {@link defaultSpawnStep}. Injected in tests so the host
   * path never spawns a real `bash` (which would trip the CLI-spawn guard).
   */
  hostSpawnStep?: SpawnStepFn;
  /** Clock injection for deterministic timeout tests. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Source env that is ALLOWLIST-FILTERED to a minimal set (see
   * {@link DEPLOY_ENV_ALLOWLIST}) before project secrets are merged on top.
   * Defaults to `process.env`. Filtering means the Hub's own environment is
   * never handed wholesale to deploy commands.
   */
  env?: NodeJS.ProcessEnv;
  /** orgId for the multi-tenant queue (local backend ignores it). */
  orgId?: string;
  /**
   * Resolve the GitHub token to inject into deploy step env on behalf of the
   * user who triggered the deploy (the deployment row's `triggered_by`). Lets a
   * deploy step run `gh ...` / `git push` against GitHub HTTPS as the initiating
   * user instead of relying on a global `gh auth login` on the host (which does
   * not exist in the runner container). Returns `null` (or omitted) → no token
   * is injected. Best-effort: a resolver throw is swallowed so the deploy still
   * runs and surfaces a clearer auth error if creds are genuinely missing.
   */
  resolveGithubToken?: (userId: string) => Promise<string | null>;
  /**
   * Resolve the project's configured GitHub repo (`OWNER/REPO`, optionally
   * `HOST/OWNER/REPO`) so deploy steps can target GitHub via `gh` even when the
   * checkout's `origin` remote is NOT a GitHub host. Self-hosted-forge projects
   * have `origin` pointing at the Hub git host (e.g. `/data/git/<proj>.git`), so
   * a bare `gh workflow run ...` fails with "none of the git remotes ... point to
   * a known GitHub host". When this returns a repo it is injected as `GH_REPO`,
   * which overrides gh's local-remote detection for every `gh` command. Returns
   * null/undefined → no `GH_REPO` is injected (gh falls back to remote detection).
   */
  resolveProjectGithubRepo?: (projectId: string) => string | null | undefined;
  /** Finds the project's always-ask list. Without it no deploy is on one. */
  findProject?: (projectId: string) => Project | null | undefined;
  /**
   * Resolve the set of shipped-work linkage (commit SHAs + native PR URLs) that
   * a production deployment made live, by inspecting the git commit range
   * between the environment's previous ref and the deployed ref. Defaults to
   * {@link collectReleaseRangeLinks}. Injected for deterministic tests so they
   * never shell out to a real `git`.
   */
  collectReleaseRangeLinks?: (input: {
    worktreePath: string;
    previousRef: string | null;
    currentRef: string;
    projectId: string;
  }) => Promise<ReleaseRangeLinks>;
  /**
   * Materialize a fresh checkout when a persisted deployment plan points at an
   * ephemeral checkout that no longer exists. Self-deploys restart the Hub
   * while an external GitHub workflow keeps running, so recovery must be able to
   * reattach without relying on the original /tmp checkout surviving.
   */
  prepareRecoveryCheckout?: (input: {
    projectId: string;
    ref: string;
  }) => Promise<{ worktreePath: string; cleanupWorktreeOnTerminal?: boolean }>;
  /** Config and runner used to generate release digest recipient emails. */
  releaseDigestConfig?: AppConfig;
  releaseDigestRunner?: ReleaseDigestRunner;
}

export interface TriggerDeploymentInput {
  projectId: string;
  environment: string;
  ref: string;
  /** Hub-local worktree checked out at `ref` (the lease bind-mounts it). */
  worktreePath: string;
  /** Parsed deploy.yaml for the project. */
  config: DeployConfig;
  /** Trigger source. Known values include manual, push, rollback, schedule, and release_gate. */
  trigger?: string;
  /** User id that triggered the deploy; omit for system/push-driven runs. */
  triggeredBy?: string | null;
  /** A person asked for this deploy themselves (`isPersonStart`), not an agent or a trigger. */
  startedByPerson?: boolean;
  /** The agent behind the call, named for the person who may have to allow it. */
  startedByAgent?: string | null;
  /** For rollback: the historical deployment whose ref this run re-runs. */
  sourceDeploymentId?: string | null;
  /**
   * The deployment whose failed health check this rollback answers. Only
   * `deploy-health-watch.ts` sets it, and {@link requireAutoRollback} checks it.
   */
  autoRollbackOf?: string;
  /** Chat session driving the trigger (secret-decrypt audit attribution). */
  sessionId?: string | null;
  /** Free-form metadata stashed on the deployment row. */
  meta?: unknown;
  /**
   * Return as soon as the deployment row is created and step rows are registered.
   * The runner continues in the background. REST uses this so deploy triggers do
   * not hold the HTTP request open for the full pipeline.
   */
  deferRun?: boolean;
  /**
   * Remove the materialized checkout once the deployment reaches a terminal
   * state. REST-created deployment checkouts set this; direct orchestrator tests
   * and callers that manage their own worktree leave it false.
   */
  cleanupWorktreeOnTerminal?: boolean;
}

export interface ApproveDeploymentInput {
  deploymentId: string;
  /** User id approving the gated deploy. */
  approverUserId: string;
  /** Org role held by the approver at approval time. Must be Admin or Owner. */
  approverRole: string;
  /**
   * Who approved: a person on the Deployments page, or the person a project
   * that always asks was told to ask. Omit when an agent may be behind the call,
   * which such a project refuses.
   */
  approvedBy?: 'person' | 'project-owner';
  /** Optional approver note persisted with the audit row. */
  note?: string | null;
  /** Chat session driving approval/resume (secret-decrypt audit attribution). */
  sessionId?: string | null;
  /**
   * Return after claiming approval and start the runner in the background. REST
   * uses this so approval requests do not block for the full deploy pipeline.
   */
  deferRun?: boolean;
}

export interface CancelDeploymentInput {
  deploymentId: string;
  reason?: string | null;
}

export class DeploymentCancelError extends Error {
  readonly reason: 'not_found' | 'already_terminal';
  constructor(reason: DeploymentCancelError['reason'], message: string) {
    super(message);
    this.name = 'DeploymentCancelError';
    this.reason = reason;
  }
}

const TERMINAL_DEPLOYMENT_STATUSES = new Set<DeploymentRow['status']>([
  'success',
  'error',
  'cancelled',
]);

/** How much step output a failed health check can quote. */
const HEALTH_DEPLOY_LOG_MAX_CHARS = 6_000;

const DEPLOYMENT_PLAN_META_KEY = 'agentHubDeploymentPlan';

interface DeploymentPlanSnapshot {
  version: 1;
  worktreePath: string;
  environment: DeployEnvironmentConfig;
  cleanupWorktreeOnTerminal?: boolean;
  /** The project's always-ask list held it, so only a person may approve it. */
  personRequired?: boolean;
  /** The environment's own gate held it too, so an Admin must approve it. */
  adminRequired?: boolean;
}

interface DeploymentPlanStepSnapshot {
  name: string;
  run: string;
  githubWorkflow?: GithubWorkflowStepSpec;
}

interface ActiveDeploymentRun {
  cancelRequested: boolean;
  child?: SpawnedStep;
  killTimer?: NodeJS.Timeout;
}

const activeDeploymentRuns = new Map<string, ActiveDeploymentRun>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseGithubWorkflowSnapshot(value: unknown): GithubWorkflowStepSpec | undefined {
  if (!isRecord(value)) return undefined;
  const { workflow, ref, inputs, pollIntervalSeconds } = value;
  if (typeof workflow !== 'string' || typeof ref !== 'string') return undefined;

  let parsedInputs: Record<string, string> | undefined;
  if (inputs !== undefined) {
    if (!isRecord(inputs)) return undefined;
    // Null prototype: input names are user-supplied and `__proto__` is valid.
    parsedInputs = Object.create(null) as Record<string, string>;
    for (const [key, inputValue] of Object.entries(inputs)) {
      if (typeof inputValue !== 'string') return undefined;
      parsedInputs[key] = inputValue;
    }
  }

  if (
    pollIntervalSeconds !== undefined &&
    (typeof pollIntervalSeconds !== 'number' || !Number.isInteger(pollIntervalSeconds))
  ) {
    return undefined;
  }

  return {
    workflow,
    ref,
    ...(parsedInputs ? { inputs: parsedInputs } : {}),
    ...(typeof pollIntervalSeconds === 'number' ? { pollIntervalSeconds } : {}),
  };
}

function snapshotDeploymentPlan(
  worktreePath: string,
  envConfig: DeployEnvironmentConfig,
  cleanupWorktreeOnTerminal: boolean,
  gates: { personRequired: boolean; adminRequired: boolean },
): DeploymentPlanSnapshot {
  return {
    version: 1,
    worktreePath,
    cleanupWorktreeOnTerminal,
    ...(gates.personRequired ? gates : {}),
    environment: {
      name: envConfig.name,
      approval: envConfig.approval,
      runsOn: envConfig.runsOn,
      timeoutMinutes: envConfig.timeoutMinutes,
      origin: envConfig.origin,
      readiness: envConfig.readiness,
      ...(envConfig.health && { health: envConfig.health }),
      ...(envConfig.hosting && { hosting: envConfig.hosting }),
      steps: envConfig.steps.map((step): DeploymentPlanStepSnapshot => {
        const snap: DeploymentPlanStepSnapshot = { name: step.name, run: step.run };
        if (step.githubWorkflow) snap.githubWorkflow = step.githubWorkflow;
        return snap;
      }),
    },
  };
}

function mergeDeploymentPlanMeta(meta: unknown, plan: DeploymentPlanSnapshot): unknown {
  if (meta == null) return { [DEPLOYMENT_PLAN_META_KEY]: plan };
  if (isRecord(meta)) return { ...meta, [DEPLOYMENT_PLAN_META_KEY]: plan };
  return { userMeta: meta, [DEPLOYMENT_PLAN_META_KEY]: plan };
}

function parseDeploymentPlan(deployment: DeploymentRow): DeploymentPlanSnapshot | null {
  if (!deployment.meta) return null;
  let meta: unknown;
  try {
    meta = JSON.parse(deployment.meta);
  } catch {
    return null;
  }
  if (!isRecord(meta)) return null;
  const plan = meta[DEPLOYMENT_PLAN_META_KEY];
  if (!isRecord(plan) || plan.version !== 1 || typeof plan.worktreePath !== 'string') {
    return null;
  }

  const environment = plan.environment;
  if (!isRecord(environment)) return null;
  const { name, approval, runsOn, timeoutMinutes, origin, readiness, steps } = environment;
  const health = parseHealthSnapshot(environment.health);
  if (
    typeof name !== 'string' ||
    typeof approval !== 'boolean' ||
    typeof runsOn !== 'string' ||
    typeof timeoutMinutes !== 'number' ||
    !Array.isArray(steps)
  ) {
    return null;
  }

  const parsedSteps: DeployStep[] = [];
  for (const step of steps) {
    if (!isRecord(step) || typeof step.name !== 'string' || typeof step.run !== 'string') {
      return null;
    }
    parsedSteps.push({
      name: step.name,
      run: step.run,
      ...(step.githubWorkflow !== undefined
        ? { githubWorkflow: parseGithubWorkflowSnapshot(step.githubWorkflow) }
        : {}),
    });
  }

  return {
    version: 1,
    worktreePath: plan.worktreePath,
    cleanupWorktreeOnTerminal: plan.cleanupWorktreeOnTerminal === true,
    personRequired: plan.personRequired === true,
    adminRequired: plan.adminRequired === true,
    environment: {
      name,
      approval,
      runsOn,
      timeoutMinutes,
      origin: typeof origin === 'string' ? origin : null,
      readiness: typeof readiness === 'string' ? readiness : null,
      ...(health && { health }),
      ...(environment.hosting === 'hub' && { hosting: 'hub' as const }),
      steps: parsedSteps,
    },
  };
}

/** The environment as it was when the deployment was triggered. */
export const deploymentEnvironmentConfig = (
  deployment: DeploymentRow,
): DeployEnvironmentConfig | null => parseDeploymentPlan(deployment)?.environment ?? null;

function stringListFromMetaValue(value: unknown, keys: string[] = ['id']): string[] {
  if (typeof value === 'string') return [value.trim()].filter(Boolean);
  if (Array.isArray(value)) return value.flatMap((item) => stringListFromMetaValue(item, keys));
  if (!isRecord(value)) return [];
  return keys
    .flatMap((key) => {
      const item = value[key];
      return typeof item === 'string' ? [item] : [];
    })
    .map((id) => id.trim())
    .filter(Boolean);
}

function parseReleaseInclusionMeta(metaText: string | null): {
  cardIds: string[];
  supportTicketIds: string[];
  prUrls: string[];
  sessionIds: string[];
  refs: string[];
  branches: string[];
} {
  const empty = {
    cardIds: [],
    supportTicketIds: [],
    prUrls: [],
    sessionIds: [],
    refs: [],
    branches: [],
  };
  if (!metaText) return empty;
  let meta: unknown;
  try {
    meta = JSON.parse(metaText);
  } catch {
    return empty;
  }
  if (!isRecord(meta)) return empty;
  const cardIds = [
    ...stringListFromMetaValue(meta.cardId),
    ...stringListFromMetaValue(meta.card_id),
    ...stringListFromMetaValue(meta.cardIds, ['id', 'cardId', 'card_id']),
    ...stringListFromMetaValue(meta.card_ids, ['id', 'cardId', 'card_id']),
    ...stringListFromMetaValue(meta.cards, ['id', 'cardId', 'card_id']),
  ];
  const supportTicketIds = [
    ...stringListFromMetaValue(meta.supportTicketId),
    ...stringListFromMetaValue(meta.support_ticket_id),
    ...stringListFromMetaValue(meta.supportTicketIds, [
      'id',
      'supportTicketId',
      'support_ticket_id',
    ]),
    ...stringListFromMetaValue(meta.support_ticket_ids, [
      'id',
      'supportTicketId',
      'support_ticket_id',
    ]),
    ...stringListFromMetaValue(meta.supportTickets, ['id', 'supportTicketId', 'support_ticket_id']),
    ...stringListFromMetaValue(meta.support_tickets, [
      'id',
      'supportTicketId',
      'support_ticket_id',
    ]),
  ];
  const prUrls = [
    ...stringListFromMetaValue(meta.prUrl),
    ...stringListFromMetaValue(meta.pr_url),
    ...stringListFromMetaValue(meta.prUrls, ['url', 'html_url', 'prUrl', 'pr_url']),
    ...stringListFromMetaValue(meta.pr_urls, ['url', 'html_url', 'prUrl', 'pr_url']),
    ...stringListFromMetaValue(meta.pullRequests, ['url', 'html_url', 'prUrl', 'pr_url']),
    ...stringListFromMetaValue(meta.pull_requests, ['url', 'html_url', 'prUrl', 'pr_url']),
  ];
  const sessionIds = [
    ...stringListFromMetaValue(meta.sessionId),
    ...stringListFromMetaValue(meta.session_id),
    ...stringListFromMetaValue(meta.sessionIds, ['id', 'sessionId', 'session_id']),
    ...stringListFromMetaValue(meta.session_ids, ['id', 'sessionId', 'session_id']),
  ];
  const refs = [
    ...stringListFromMetaValue(meta.ref),
    ...stringListFromMetaValue(meta.refs),
    ...stringListFromMetaValue(meta.commit),
    ...stringListFromMetaValue(meta.commits, ['sha', 'id', 'commit', 'commitSha', 'commit_sha']),
    ...stringListFromMetaValue(meta.commitSha),
    ...stringListFromMetaValue(meta.commit_sha),
    ...stringListFromMetaValue(meta.headSha),
    ...stringListFromMetaValue(meta.head_sha),
  ];
  const branches = [
    ...stringListFromMetaValue(meta.branch),
    ...stringListFromMetaValue(meta.branches),
    ...stringListFromMetaValue(meta.headBranch),
    ...stringListFromMetaValue(meta.head_branch),
  ];
  return {
    cardIds: [...new Set(cardIds)],
    supportTicketIds: [...new Set(supportTicketIds)],
    prUrls: [...new Set(prUrls)],
    sessionIds: [...new Set(sessionIds)],
    refs: [...new Set(refs)],
    branches: [...new Set(branches)],
  };
}

function deployUsesGithubWorkflow(envConfig: DeployEnvironmentConfig): boolean {
  return envConfig.steps.some((step) => step.githubWorkflow !== undefined);
}

function isValidGhRepoTarget(value: string | undefined): boolean {
  const repo = value?.trim();
  if (!repo) return false;
  if (/^https?:\/\//i.test(repo) || repo.includes(' ') || repo.includes('\\')) return false;
  const parts = repo.split('/');
  if (parts.length !== 2 && parts.length !== 3) return false;
  return parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part));
}

function isProductionEnvironment(environment: string): boolean {
  const normalized = environment.trim().toLowerCase();
  return normalized === 'prod' || normalized === 'production';
}

function markReleasedSupportTicketsForDeployment(
  deps: DeployOrchestratorDeps,
  deployment: DeploymentRow,
  sessionId?: string | null,
  rangeLinks?: ReleaseRangeLinks | null,
): void {
  if (!isProductionEnvironment(deployment.environment)) return;
  const meta = parseReleaseInclusionMeta(deployment.meta);
  const explicitSupportTicketIds = meta.supportTicketIds;
  // The deployed ref is the post-merge main HEAD SHA, which never equals a
  // finalize run's pre-merge head SHA — so on its own it resolves nothing.
  // `rangeLinks` carries every in-range commit SHA (catches `merge`-method
  // head_sha reachability) and the native PR URLs parsed from squash/merge
  // commit subjects (catches squash merges, where the feature branch is gone),
  // which is what actually ties a "deploy main" back to the cards it shipped.
  const resolution = resolveDeploymentReleaseCandidates({
    projectId: deployment.project_id,
    ...meta,
    prUrls: [...new Set([...meta.prUrls, ...(rangeLinks?.prUrls ?? [])].filter(Boolean))],
    refs: [...new Set([deployment.ref, ...meta.refs, ...(rangeLinks?.refs ?? [])].filter(Boolean))],
    branches: [...new Set([deployment.ref, ...meta.branches].filter(Boolean))],
    sessionIds: [...new Set([sessionId ?? '', ...meta.sessionIds].filter(Boolean))],
  });
  const releaseItems = recordDeploymentReleaseItems({
    deployment,
    candidates: resolution.candidates,
  });
  const includedReleaseItems = releaseItems.filter((item) => item.inclusion_status === 'included');
  const excludedReleaseItems = releaseItems.filter((item) => item.inclusion_status === 'excluded');
  const ticketIdsOf = (items: typeof releaseItems): string[] =>
    items.flatMap((item) => ticketsOfReleaseItem(deployment.project_id, item).map((t) => t.id));
  const excludedSupportTicketIds = new Set(ticketIdsOf(excludedReleaseItems));
  const cardIds = includedReleaseItems
    .map((item) => item.card_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const supportTicketIds = [
    ...new Set([...ticketIdsOf(includedReleaseItems), ...explicitSupportTicketIds]),
  ].filter((id) => id.length > 0 && !excludedSupportTicketIds.has(id));
  console.info(
    `[deploy-release-resolver] deployment=${deployment.id} project=${deployment.project_id} ` +
      `env=${deployment.environment} ref=${deployment.ref} ` +
      `resolvedItems=${releaseItems.length} ` +
      `resolvedCards=${includedReleaseItems.length} ` +
      `resolvedSupportTickets=${supportTicketIds.length} ` +
      `missingExplicitCards=${resolution.diagnostics.missingExplicitCardIds.length} ` +
      `missingExplicitTickets=${resolution.diagnostics.missingExplicitSupportTicketIds.length}`,
  );
  if (!cardIds.length && !supportTicketIds.length) return;
  for (const ticket of markSupportTicketsReleasedToProd({
    projectId: deployment.project_id,
    deploymentId: deployment.id,
    cardIds,
    supportTicketIds,
  })) {
    deps.broadcast({
      type: 'support_ticket_updated',
      projectId: ticket.project_id,
      unreadCount: countUnreadSupportTickets(ticket.project_id),
      ticket: serializeSupportTicketForBroadcast(ticket),
    });
  }
}

function cleanupDeploymentWorktree(worktreePath: string, deploymentId: string): void {
  try {
    rmSync(worktreePath, { recursive: true, force: true });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(
      `[deploy-orchestrator] failed to remove deployment checkout ` +
        `deployment=${deploymentId} path=${worktreePath}: ${detail}`,
    );
  }
}

function clearActiveChild(active: ActiveDeploymentRun, child: SpawnedStep): void {
  if (active.child === child) active.child = undefined;
  if (active.killTimer) {
    clearTimeout(active.killTimer);
    active.killTimer = undefined;
  }
}

function requestActiveDeploymentCancel(deploymentId: string): boolean {
  const active = activeDeploymentRuns.get(deploymentId);
  if (!active) return false;
  active.cancelRequested = true;
  const child = active.child;
  if (child) {
    child.kill('SIGTERM');
    active.killTimer =
      active.killTimer ??
      setTimeout(() => {
        if (activeDeploymentRuns.get(deploymentId) === active && active.child === child) {
          child.kill('SIGKILL');
        }
      }, 5_000);
  }
  return true;
}

/**
 * Broadcast the full deployment snapshot (row + ordered steps) for live UI.
 *
 * BEST-EFFORT by contract: live progress is a notification, never authoritative.
 * Many call sites fire while the environment lock is held and outside the
 * lease/lock cleanup wrapper (e.g. right after the `running` transition), so a
 * transient WebSocket/fanout failure here must NOT reject the deploy path and
 * strand the deployment in `pending`/`running` with the env lock held. We swallow
 * (and log) any broadcast/read failure — the SQLite state transitions and lock
 * cleanup remain the source of truth; the UI reconciles on its next fetch/event.
 */
export function emitDeploymentUpdate(
  deps: Pick<DeployOrchestratorDeps, 'broadcast'>,
  projectId: string,
  deploymentId: string,
): void {
  try {
    const deployment = getDeployment(deploymentId);
    if (!deployment) return;
    const steps = listDeploymentSteps(deploymentId);
    deps.broadcast({
      type: 'deployment_update',
      projectId,
      deployment: withDeploymentHealth(deployment),
      steps,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(
      `[deploy-orchestrator] deployment_update broadcast failed (best-effort) ` +
        `deployment=${deploymentId} project=${projectId}: ${detail}`,
    );
  }
}

/** Lowercase, docker-safe compose project name for the deploy job. */
function deployComposeProjectName(deploymentId: string, environment: string): string {
  return `deploy-${deploymentId}-${environment}`
    .replace(/[^a-z0-9_-]+/gi, '-')
    .toLowerCase()
    .slice(0, 120);
}

function sqliteTimestampToIsoUtc(timestamp: string): string {
  if (timestamp.includes('T')) return timestamp;
  return `${timestamp.replace(' ', 'T')}Z`;
}

function readCompiledGithubWorkflowVar(run: string, name: 'WORKFLOW' | 'REF'): string | null {
  const match = new RegExp(`(?:^|\\n)${name}='([^'\\n]*)'`).exec(run);
  return match?.[1] ?? null;
}

function readCompiledGithubWorkflowPoll(run: string): number | undefined {
  const match = /(?:^|\n)POLL=(\d+)/.exec(run);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isInteger(value) ? value : undefined;
}

function githubWorkflowSpecForStep(step: DeployStep): GithubWorkflowStepSpec | null {
  if (step.githubWorkflow) return step.githubWorkflow;
  const workflow = readCompiledGithubWorkflowVar(step.run, 'WORKFLOW');
  const ref = readCompiledGithubWorkflowVar(step.run, 'REF');
  if (!workflow || !ref || !step.run.includes('gh run watch')) return null;
  return {
    workflow,
    ref,
    ...(readCompiledGithubWorkflowPoll(step.run) !== undefined
      ? { pollIntervalSeconds: readCompiledGithubWorkflowPoll(step.run) }
      : {}),
  };
}

function stepConfigForRecovery(
  stepCfg: DeployStep,
  stepRow: { github_run_id: string | null },
  deployment: DeploymentRow,
): DeployStep {
  const workflow = githubWorkflowSpecForStep(stepCfg);
  if (!workflow) return stepCfg;
  return {
    ...stepCfg,
    run: compileGithubWorkflowResumeRun({
      runId: stepRow.github_run_id,
      workflow: workflow.workflow,
      ref: workflow.ref,
      pollIntervalSeconds: workflow.pollIntervalSeconds,
      createdAfter: sqliteTimestampToIsoUtc(deployment.created_at),
    }),
    githubWorkflow: workflow,
  };
}

interface StepRunOutcome {
  exitCode: number;
  stepDispatched?: boolean;
  /** Bounded trailing tail of combined stdout+stderr, for the failure message. */
  tail: string[];
  /** True if the step was killed because the deployment budget expired. */
  timedOut: boolean;
  /** Set when the child emitted an `error` event (spawn failure). */
  spawnError?: string;
  /**
   * Queue-row evidence about the runner backing this step, sampled at settle
   * time on a failing outcome. Populated only by backends that wire a probe
   * (the remote fleet); the local DinD backend leaves it null and loss is then
   * classified from the failure message alone.
   */
  lossProbe?: RunnerJobLossProbe | null;
}

/**
 * Drive a single step through the lease's spawnStep, collecting a bounded
 * output tail and the exit code. Enforces `budgetMs` as a kill deadline — when
 * it elapses the child is signalled and the outcome is flagged `timedOut`.
 */
function runStep(
  lease: RunnerLease,
  step: DeployStep,
  index: number,
  cwd: string,
  env: NodeJS.ProcessEnv,
  budgetMs: number,
  active?: ActiveDeploymentRun,
  onOutputLine?: (line: string) => void,
  redact: (line: string) => string = (line) => line,
): Promise<StepRunOutcome> {
  return new Promise<StepRunOutcome>((resolve) => {
    let child: SpawnedStep;
    try {
      child = lease.spawnStep({ step: { name: step.name, run: step.run }, index, cwd, env });
    } catch (err) {
      resolve({ exitCode: -1, tail: [], timedOut: false, spawnError: redact(String(err)) });
      return;
    }
    if (active) {
      active.child = child;
      if (active.cancelRequested) child.kill('SIGTERM');
    }

    const tail: string[] = [];
    let buffered = '';
    const pushChunk = (chunk: Buffer | string): void => {
      buffered += chunk.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = redact(rawLine);
        // Cap each retained line so a single giant (but newline-terminated) line
        // can't blow up memory either.
        onOutputLine?.(line);
        tail.push(
          line.length > STEP_TAIL_LINE_MAX_BYTES ? line.slice(-STEP_TAIL_LINE_MAX_BYTES) : line,
        );
        if (tail.length > STEP_TAIL_LINES) tail.shift();
      }
      // Bound the un-terminated remainder: a stream with no newline keeps
      // appending here, so retain only the last STEP_TAIL_LINE_MAX_BYTES.
      if (buffered.length > STEP_TAIL_LINE_MAX_BYTES) {
        buffered = buffered.slice(-STEP_TAIL_LINE_MAX_BYTES);
      }
    };
    child.stdout?.on('data', pushChunk);
    child.stderr?.on('data', pushChunk);

    let settled = false;
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill('SIGKILL');
      },
      Math.max(1, budgetMs),
    );

    const finish = (outcome: StepRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (buffered) {
        const line = redact(buffered);
        onOutputLine?.(line);
        tail.push(line);
        if (tail.length > STEP_TAIL_LINES) tail.shift();
      }
      if (active) clearActiveChild(active, child);
      // Sample the runner's queue row only on a failing outcome — this is a
      // SQLite read and the happy path runs it once per step for nothing. The
      // probe is what lets the caller tell "the runner died under this step"
      // from "this deploy command failed".
      let lossProbe: RunnerJobLossProbe | null = null;
      if (outcome.exitCode !== 0) {
        try {
          lossProbe = child.probeRunnerLoss?.() ?? null;
        } catch {
          // Evidence is best-effort; a probe failure just falls back to
          // message-based classification.
        }
      }
      resolve({ ...outcome, tail, lossProbe, stepDispatched: child.wasDispatched?.() });
    };

    child.on('error', (err) => {
      finish({ exitCode: -1, tail, timedOut, spawnError: redact(String(err)) });
    });
    child.on('close', (code) => {
      finish({ exitCode: code ?? -1, tail, timedOut });
    });
  });
}

/**
 * Tenant for the remote runner queue. Native macOS agents are pinned to one org
 * and only claim that org's jobs, so a deploy enqueued under the `'default'`
 * fallback would never be claimed by one. Mirrors the Finalize orchestrator,
 * which resolves the active org the same way.
 */
function resolveDeployOrgId(deps: DeployOrchestratorDeps): string {
  if (deps.orgId) return deps.orgId;
  try {
    return getActiveOrgId();
  } catch {
    return '';
  }
}

/**
 * A deployment began to run. Not told before: a rollback that was never approved, or
 * never got its environment, took nothing back.
 */
function reportRollback({ id, project_id: projectId, trigger }: DeploymentRow): void {
  if (trigger !== 'rollback' && trigger !== AUTO_ROLLBACK_TRIGGER) return;
  reportDefect({ kind: 'rollback', projectId, deploymentId: id });
}

/**
 * Execute (or resume) a deployment whose row + step rows already exist and whose
 * environment lock is already held by `deploymentId`. Runs steps in order,
 * persists state, broadcasts progress, records the live ref on success, and
 * ALWAYS releases the lease + env lock on a terminal state. Returns the terminal
 * deployment row.
 *
 * Exported so the later approval-resume phase can run a previously gated +
 * approved deployment without re-doing trigger-time setup.
 */
export async function runDeployment(
  deploymentId: string,
  ctx: {
    projectId: string;
    environment: string;
    ref: string;
    worktreePath: string;
    envConfig: DeployEnvironmentConfig;
    sessionId?: string | null;
    cleanupWorktreeOnTerminal?: boolean;
    recovering?: boolean;
  },
  deps: DeployOrchestratorDeps,
): Promise<DeploymentRow> {
  const { projectId, environment, ref, envConfig } = ctx;
  let worktreePath = ctx.worktreePath;
  const now = deps.now ?? Date.now;
  if (envConfig.hosting) {
    // No runner and no steps: `preview/production-deploy.ts` carries it on from here.
    const running = updateDeploymentStatus(deploymentId, 'running') as DeploymentRow;
    emitDeploymentUpdate(deps, projectId, deploymentId);
    beginRelease(deploymentId, now());
    reportRollback(running);
    return running;
  }
  const active: ActiveDeploymentRun = activeDeploymentRuns.get(deploymentId) ?? {
    cancelRequested: false,
  };
  activeDeploymentRuns.set(deploymentId, active);
  let shouldCleanupWorktree = ctx.cleanupWorktreeOnTerminal === true;
  const cleanupIfOwned = (): void => {
    if (shouldCleanupWorktree) cleanupDeploymentWorktree(worktreePath, deploymentId);
  };
  const currentDeploymentIsCancelled = (): boolean =>
    active.cancelRequested || getDeployment(deploymentId)?.status === 'cancelled';

  const fail = (error: string): DeploymentRow => {
    if (currentDeploymentIsCancelled()) {
      releaseEnvironmentLock(projectId, environment, deploymentId);
      activeDeploymentRuns.delete(deploymentId);
      cleanupIfOwned();
      emitDeploymentUpdate(deps, projectId, deploymentId);
      return getDeployment(deploymentId) as DeploymentRow;
    }
    // Terminalize the still-pending step rows so a terminal errored deployment
    // never shows steps stuck "waiting" (this path covers unsupported runs-on,
    // secret/backend resolution failures, and runner acquire failures — none of
    // which started a step). The first unstarted step carries the error; the
    // rest are skipped.
    let erroredOne = false;
    for (const s of listDeploymentSteps(deploymentId)) {
      if (s.status === 'success' || s.status === 'error' || s.status === 'skipped') continue;
      if (!erroredOne) {
        updateDeploymentStepStatus(s.id, 'error', { error });
        erroredOne = true;
      } else {
        updateDeploymentStepStatus(s.id, 'skipped');
      }
    }
    updateDeploymentStatus(deploymentId, 'error', { error });
    releaseEnvironmentLock(projectId, environment, deploymentId);
    activeDeploymentRuns.delete(deploymentId);
    cleanupIfOwned();
    emitDeploymentUpdate(deps, projectId, deploymentId);
    return getDeployment(deploymentId) as DeploymentRow;
  };

  const image = resolveRunsOnImage(envConfig.runsOn);
  // `runs-on: host` runs steps natively on the Hub host (no container, no runner
  // acquire) — the same path Finalize uses for host jobs. It resolves to a null
  // image like a typo'd label does, so we distinguish it explicitly: a genuine
  // `host` label proceeds; any OTHER null-image label is a config error.
  const runsOnHost = isHostRunsOn(envConfig.runsOn);
  // `runs-on: macos-*` has no container image either; it needs a native macOS
  // runner (a macOS fleet agent, or the Hub host itself when the Hub is a Mac).
  // Which one is decided after the backend is resolved below, same as Finalize.
  const runsOnMacos = isMacosRunsOn(envConfig.runsOn);
  if (!image && !runsOnHost && !runsOnMacos) {
    // Still pending here — mark error + release the lock before any `running`
    // transition, so a bad runs-on never strands the env lock.
    return fail(`unsupported runs-on: ${envConfig.runsOn}`);
  }

  if (ctx.recovering === true && !existsSync(worktreePath) && deps.prepareRecoveryCheckout) {
    try {
      const checkout = await deps.prepareRecoveryCheckout({ projectId, ref });
      worktreePath = checkout.worktreePath;
      shouldCleanupWorktree = checkout.cleanupWorktreeOnTerminal ?? true;
    } catch (err) {
      return fail(
        `failed to restore deployment checkout: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const started = updateDeploymentStatus(deploymentId, 'running');
  emitDeploymentUpdate(deps, projectId, deploymentId);
  if (started) reportRollback(started);

  // Everything from the `running` transition through acquiring the lease is
  // wrapped so ANY failure (secret decrypt/audit, backend resolution, or the
  // acquire itself) marks the deployment `error` AND releases the environment
  // lock. Without this, a throw here would reject with the deployment stuck at
  // `running` and `deployment_environments.active_deployment_id` held forever —
  // every future deploy to the env would 409 until manual DB repair.
  // Start from a MINIMAL allowlisted env (NOT the Hub's full process.env) so
  // arbitrary deploy.yaml commands can't read the Hub server's own credentials;
  // project-scoped secrets are layered on top. `minimalEnv: true` on the spec
  // also stops the runner backend folding process.env at step-exec time.
  const baseEnv: NodeJS.ProcessEnv = buildDeployBaseEnv(deps.env ?? process.env);
  // Resolved inside the try below, then reused by the mid-run re-acquire path
  // when a runner dies under a step. Both stay null until the acquire block has
  // decided the backend and built the spec.
  let backend: RunnerBackend | null = null;
  let runnerSpec: JobClaimSpec | null = null;
  let redactOutput: (line: string) => string = (line) => line;
  /**
   * Acquire a runner for this deployment. Bounded auto-retry on TRANSIENT
   * acquire failures (agent lost before attach, no agent claimed in time, Spot
   * reclaim). Also used to stand up a REPLACEMENT runner after a mid-run loss.
   * A deterministic failure (worktree bundle) short-circuits, and a cancelled
   * deployment stops retrying. Mirrors Finalize's infra auto-retry
   * (server/finalize/infra-retry.ts) for the deploy path.
   */
  const acquireLease = async (): Promise<RunnerLease> => {
    if (!backend || !runnerSpec) throw new Error('deploy runner spec was never resolved');
    return acquireRunnerWithRetry(backend, runnerSpec, {
      isCancelled: currentDeploymentIsCancelled,
      onRetry: (retry, attempts, detail) => {
        console.warn(
          `[deploy-orchestrator] runner acquire failed for ${projectId}/${environment} ` +
            `(deployment ${deploymentId}), retrying (${retry}/${attempts - 1}): ${redactOutput(detail)}`,
        );
      },
    });
  };
  let lease: RunnerLease;
  try {
    // Inject the initiating user's GitHub token so deploy steps can run
    // `gh ...` / `git push` over HTTPS as the user who triggered the deploy —
    // the runner container has no global `gh auth login`. Applied BEFORE the
    // project-secret merge so an explicit project `GH_TOKEN`/`GITHUB_TOKEN`
    // secret still wins; best-effort, so a resolver failure never blocks the
    // deploy (the step then surfaces its own auth error).
    const triggeredBy = getDeployment(deploymentId)?.triggered_by ?? null;
    if (triggeredBy && deps.resolveGithubToken) {
      let userGhToken: string | null = null;
      try {
        userGhToken = await deps.resolveGithubToken(triggeredBy);
      } catch (err) {
        console.warn(
          `[deploy-orchestrator] GitHub token resolution failed deployment=${deploymentId} ` +
            `user=${triggeredBy}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      applyGithubSpawnCredentials(baseEnv, userGhToken);
    }

    // Point `gh` at the project's configured GitHub repo regardless of what the
    // checkout's `origin` remote is. Self-hosted-forge projects set `origin` to
    // the Hub git host (e.g. `/data/git/<proj>.git`), so a bare `gh workflow run`
    // in a deploy step fails with "none of the git remotes ... point to a known
    // GitHub host". `GH_REPO` ([HOST/]OWNER/REPO) overrides gh's local-remote
    // detection for every gh command. Applied BEFORE the project-secret merge so
    // an explicit project `GH_REPO` secret still wins.
    if (deps.resolveProjectGithubRepo) {
      const repo = deps.resolveProjectGithubRepo(projectId);
      if (typeof repo === 'string' && repo.trim()) {
        baseEnv.GH_REPO = repo.trim();
      }
    }

    mergeProjectSecretsSpawnEnv(baseEnv, {
      projectId,
      sessionId: ctx.sessionId ?? null,
      overwriteExisting: true,
    });

    // Environment-scoped secrets go on last so they override a project secret of
    // the same name (a prod AWS key beats the project-wide dev one). A corrupt
    // row, decrypt, or audit failure throws into the catch below and fails the
    // deploy before a runner is acquired: falling back to the project-wide
    // credential could deploy against the wrong account.
    const envSecrets = loadEnvironmentSecretsForDeploy(projectId, environment, { deploymentId });
    Object.assign(baseEnv, envSecrets.env);
    redactOutput = createSecretRedactor([
      ...envSecrets.redactValues,
      ...secretValuesFromEnv(baseEnv, projectSecretNames(projectId)),
    ]);

    if (deployUsesGithubWorkflow(envConfig) && !isValidGhRepoTarget(baseEnv.GH_REPO)) {
      return fail(
        'github_workflow deploy steps require GH_REPO in [HOST/]OWNER/REPO form. ' +
          'Set project.githubRepo or a project GH_REPO secret before deploying.',
      );
    }

    // Native macOS deploys follow the Finalize routing rule
    // (server/finalize/job-runner.ts): the selected backend's native-platform
    // capability decides whether macOS is available at all, and a backend that
    // runs native jobs remotely dispatches to a macOS fleet agent. On the local
    // backend the capability check already proved the Hub host is darwin, so the
    // steps run in-process like `runs-on: host`.
    let macosViaBackend = false;
    if (runsOnMacos) {
      backend = deps.runnerBackend ?? resolveRunnerBackend();
      const mismatch = macosRunnerMismatch(
        envConfig.runsOn,
        backend.kind,
        backend.nativeHostPlatforms ?? [process.platform],
      );
      if (mismatch) return fail(mismatch);
      macosViaBackend = backend.runsNativeJobsRemotely === true;
    }

    if (runsOnHost || (runsOnMacos && !macosViaBackend)) {
      // Native-host deploy: run steps in-process on the Hub host, no container
      // and no runner acquire. `release()` is a no-op (nothing to tear down),
      // and `spawnStep` is the in-process bash spawner Finalize uses for host
      // jobs. Local children never surface runner-loss evidence, so the mid-run
      // re-acquire path (`acquireLease`) stays dormant — `backend`/`runnerSpec`
      // remain null and are never read. The steps still run from the SAME
      // minimal allowlisted + project-secret `baseEnv`, so a host deploy is no
      // more exposed to the Hub's own env than a container deploy.
      lease = {
        spawnStep: deps.hostSpawnStep ?? defaultSpawnStep,
        release: async () => {},
      };
    } else if (image !== null || macosViaBackend) {
      backend = backend ?? deps.runnerBackend ?? resolveRunnerBackend();
      runnerSpec = {
        orgId: resolveDeployOrgId(deps),
        projectId,
        runId: deploymentId,
        jobId: environment,
        matrixKey: 'deploy',
        // Empty for a native macOS job; the agent runs the steps on its host.
        image: image ?? '',
        // The remote backend keys the runner class (and native execution) off
        // this, so a macOS deploy only reaches a macOS agent.
        runsOn: envConfig.runsOn,
        // Linux deploys go to the on-demand pool when one exists: a Spot reclaim
        // mid-release is worse than paying on-demand for a few minutes.
        ...(macosViaBackend ? {} : { runnerClass: resolveDeployRunnerClass() }),
        worktreePath,
        composeProjectName: deployComposeProjectName(deploymentId, environment),
        env: baseEnv,
        labels: {
          'agent-hub.deploy.deployment_id': deploymentId,
          'agent-hub.deploy.project_id': projectId,
          'agent-hub.deploy.environment': environment,
        },
        // Deploys are real build/ship work, NOT the GitHub-parity gate — never cap.
        resourceProfile: 'unconstrained',
        // Steps run from the minimal `env` above only — never the Hub's process.env.
        minimalEnv: true,
      };

      // This first acquire runs before any deploy step, so retrying it can never
      // cause a partial / double deploy. On final give-up the throw falls through
      // to the catch → fail(), which releases the env lock (no leak).
      lease = await acquireLease();
    } else {
      // Unreachable: the guard above rejects every null-image, non-host label.
      return fail(`unsupported runs-on: ${envConfig.runsOn}`);
    }
  } catch (err) {
    // `fail()` preserves a cancelled terminal: if the deployment was cancelled
    // (at entry or between acquire attempts) `acquireRunnerWithRetry` throws, but
    // `currentDeploymentIsCancelled()` is true, so fail()'s cancel branch keeps
    // the `cancelled` status/error (set by cancelDeployment) and only releases
    // the env lock — it never overwrites it with this generic `error` message.
    return fail(
      redactOutput(
        `failed to start deploy runner: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  const steps = listDeploymentSteps(deploymentId);
  const deploymentAtRunStart = getDeployment(deploymentId) as DeploymentRow;
  const deadline = now() + envConfig.timeoutMinutes * 60_000;
  let failure: { error: string } | null = null;
  let failedAtOrder = -1;
  // Re-acquire budget for a runner that dies UNDER a step, shared across every
  // step of this deployment so a fleet that keeps dropping agents fails the
  // deploy instead of grinding through the whole timeout budget.
  const runnerLossRetryBudget = resolveDeployRunnerLossRetries(deps.env ?? process.env);
  let runnerLossRetriesUsed = 0;
  // Losses before the command reached a runner (an agent handing the job back
  // on SIGTERM during a scale-in) draw on their own budget: nothing ran, so
  // they must not use up the retries a real mid-step loss needs.
  const undeliveredRetryBudget = resolveDeployRunnerUndeliveredRetries(deps.env ?? process.env);
  let undeliveredRetriesUsed = 0;

  // Snapshot the environment's currently-live ref BEFORE we overwrite it on
  // success. The deploy holds the env lock for the whole run, so no concurrent
  // deploy can change it underneath us. This is the lower bound of the commit
  // range used to resolve which cards this production deploy ships.
  const previousEnvRef = isProductionEnvironment(environment)
    ? (getDeploymentEnvironment(projectId, environment)?.current_ref ?? null)
    : null;
  // Computed below while the deployment worktree still exists (the `finally`
  // removes it before the post-loop success block runs).
  let releaseRangeLinks: ReleaseRangeLinks | null = null;
  const health = checksDeployHealth(deps.findProject?.(projectId)) ? envConfig.health : null;
  const healthFrom = health ? lastVerifiedDeployment(projectId, environment) : null;
  let healthRangeLinks: ReleaseRangeLinks | null = null;
  const stepOutput: string[] = [];

  try {
    for (const stepRow of steps) {
      if (currentDeploymentIsCancelled()) {
        return getDeployment(deploymentId) as DeploymentRow;
      }
      if (stepRow.status === 'success') continue;
      if (
        stepRow.status === 'error' ||
        stepRow.status === 'skipped' ||
        stepRow.status === 'cancelled'
      ) {
        failure = {
          error: stepRow.error ?? `step "${stepRow.name}" is already ${stepRow.status}`,
        };
        failedAtOrder = stepRow.step_order;
        break;
      }
      const stepCfg = envConfig.steps[stepRow.step_order - 1];
      if (!stepCfg) continue; // defensive: row/config drift

      let outcome: StepRunOutcome | null = null;
      let stepLossRetries = 0;
      let lastGithubRun: GithubRunResult | null = null;
      let budgetExpiredBeforeStep = false;
      let reacquireError: string | null = null;
      let resuming = ctx.recovering === true && stepRow.status === 'running';
      let lastRunnerLoss: ReturnType<typeof classifyDeployRunnerLoss> = null;

      // Attempt loop for ONE step. It iterates only when the runner-agent dies
      // under the step (crash / OOM / lost Hub contact / Spot reclaim) — infra,
      // not a deploy failure. A step that reports any exit code, times out, or
      // is cancelled settles on the first pass.
      for (;;) {
        const remaining = deadline - now();
        if (remaining <= 0) {
          budgetExpiredBeforeStep = true;
          break;
        }

        // Re-setting `running` also clears the previous attempt's error/exit
        // code, so a step that recovers on a fresh runner does not carry the
        // dead runner's failure into its success row.
        const runningRow = updateDeploymentStepStatus(stepRow.id, 'running') ?? stepRow;
        emitDeploymentUpdate(deps, projectId, deploymentId);

        // Resume rather than restart when this step was already in flight —
        // after a Hub restart, or after the runner died under it. A
        // `github_workflow` step then re-attaches to the run it already
        // dispatched instead of dispatching a second deploy of the same ref.
        const runnableStep = resuming
          ? stepConfigForRecovery(stepCfg, runningRow, deploymentAtRunStart)
          : stepCfg;

        outcome = await runStep(
          lease,
          runnableStep,
          stepRow.step_order,
          worktreePath,
          baseEnv,
          remaining,
          active,
          // Output of a remote runner arrives in the runner's own request.
          keepOrg((line: string) => {
            const githubRun = parseGithubRunMarker([line]);
            if (githubRun) {
              lastGithubRun = githubRun;
              setDeploymentStepGithubRun(stepRow.id, githubRun);
            }
          }),
          redactOutput,
        );

        if (currentDeploymentIsCancelled()) {
          return getDeployment(deploymentId) as DeploymentRow;
        }

        // A genuine overrun of the deployment budget is not runner loss, and
        // there is no budget left to retry into either way.
        if (outcome.timedOut) break;
        const loss = classifyDeployRunnerLoss(outcome);
        if (!loss) break;
        const undelivered = isUndeliveredDeployRunnerLoss(outcome, loss);
        // Budgets are shared across the whole deployment: a fleet that keeps
        // dropping agents fails the deploy rather than burning the timeout.
        if (undelivered) {
          if (undeliveredRetriesUsed >= undeliveredRetryBudget) break;
        } else if (runnerLossRetriesUsed >= runnerLossRetryBudget) {
          break;
        }
        // Nothing left to resume into — fall through and report the loss.
        if (deadline - now() <= 0) break;

        if (undelivered) undeliveredRetriesUsed += 1;
        else runnerLossRetriesUsed += 1;
        stepLossRetries += 1;
        lastRunnerLoss = loss;
        // A command still queued on the Hub cannot have dispatched a release.
        // Once delivery is possible, every later attempt must stay in recovery.
        resuming ||= !undelivered;
        console.warn(
          `[deploy-orchestrator] runner lost during step "${stepCfg.name}" for ` +
            `${projectId}/${environment} (deployment ${deploymentId}) — ${loss.kind}: ${loss.detail}; ` +
            `${resuming ? 'recovering' : 'retrying undelivered step'} on a fresh runner ` +
            (undelivered
              ? `(undelivered ${undeliveredRetriesUsed}/${undeliveredRetryBudget})`
              : `(${runnerLossRetriesUsed}/${runnerLossRetryBudget})`),
        );
        try {
          await lease.release();
        } catch {
          // The runner is already gone; teardown failing is expected here.
        }
        if (undelivered) {
          // Draining agents keep claiming until the scale-in finishes. Wait a
          // little longer each time so a replacement has a chance to register.
          const waitMs = Math.min(
            deployRunnerUndeliveredBackoffMs(
              undeliveredRetriesUsed,
              resolveDeployAcquireBackoffMs(),
            ),
            Math.max(0, deadline - now()),
          );
          if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
          if (currentDeploymentIsCancelled()) {
            return getDeployment(deploymentId) as DeploymentRow;
          }
          if (deadline - now() <= 0) {
            budgetExpiredBeforeStep = true;
            break;
          }
        }
        try {
          lease = await acquireLease();
        } catch (err) {
          reacquireError = redactOutput(err instanceof Error ? err.message : String(err));
          break;
        }
      }

      if (budgetExpiredBeforeStep) {
        updateDeploymentStepStatus(stepRow.id, 'error', {
          error: `deployment exceeded its ${envConfig.timeoutMinutes}m budget before this step started`,
        });
        emitDeploymentUpdate(deps, projectId, deploymentId);
        failure = { error: `timed out after ${envConfig.timeoutMinutes}m` };
        failedAtOrder = stepRow.step_order;
        break;
      }

      // Defensive: the attempt loop always assigns before breaking.
      if (!outcome) continue;

      if (reacquireError) {
        updateDeploymentStepStatus(stepRow.id, 'error', {
          exitCode: outcome.exitCode,
          error: `runner lost mid-step and no replacement runner could be acquired: ${reacquireError}`,
        });
        emitDeploymentUpdate(deps, projectId, deploymentId);
        failure = { error: `step "${stepCfg.name}" failed: runner lost, no replacement available` };
        failedAtOrder = stepRow.step_order;
        break;
      }

      // A `github_workflow` step prints a run marker (run id / url / conclusion)
      // it polled to completion. Persist it for BOTH outcomes so the Deployments
      // page can link the dispatched GitHub Actions run whether it passed or not.
      const githubRun = parseGithubRunMarker(outcome.tail);
      if (githubRun) {
        lastGithubRun = githubRun;
        setDeploymentStepGithubRun(stepRow.id, githubRun);
      }
      // What GitHub itself reported for the dispatched run, so a failed or
      // timed-out step names the failing job and links it instead of hiding it.
      const githubRunNote = describeGithubRunOutcome(lastGithubRun);
      const withGithubRun = (message: string): string =>
        githubRunNote ? `${message}; ${githubRunNote}` : message;

      // A successful release workflow prints the published tag; record it on the
      // deployment so the UI / emails show `v2.31.18` instead of the commit SHA.
      const releaseVersion = parseReleaseVersionMarker(outcome.tail);
      if (releaseVersion) {
        mergeDeploymentReleaseVersion(deploymentId, releaseVersion);
      }

      if (outcome.timedOut) {
        updateDeploymentStepStatus(stepRow.id, 'error', {
          exitCode: outcome.exitCode,
          error: withGithubRun(`step timed out (deployment ${envConfig.timeoutMinutes}m budget)`),
        });
        emitDeploymentUpdate(deps, projectId, deploymentId);
        failure = {
          error: withGithubRun(
            `timed out after ${envConfig.timeoutMinutes}m on step "${stepCfg.name}"`,
          ),
        };
        failedAtOrder = stepRow.step_order;
        break;
      }

      if (outcome.exitCode === 0) {
        updateDeploymentStepStatus(stepRow.id, 'success', { exitCode: 0 });
        if (health) stepOutput.push(`# ${stepCfg.name}`, ...outcome.tail);
        emitDeploymentUpdate(deps, projectId, deploymentId);
        continue;
      }

      // Loss that survived the retry budget: name it for what it is, so the
      // operator reads "the fleet kept dropping runners" rather than a raw
      // spawn-error string that looks like a broken deploy script.
      const exhaustedLoss = classifyDeployRunnerLoss(outcome);
      if (exhaustedLoss) {
        updateDeploymentStepStatus(stepRow.id, 'error', {
          exitCode: outcome.exitCode,
          error: describeDeployRunnerLoss(exhaustedLoss, stepLossRetries),
        });
        emitDeploymentUpdate(deps, projectId, deploymentId);
        failure = {
          error: `step "${stepCfg.name}" failed: runner lost (${exhaustedLoss.kind})`,
        };
        failedAtOrder = stepRow.step_order;
        break;
      }

      const detail = outcome.spawnError
        ? `failed to spawn: ${outcome.spawnError}`
        : `${withGithubRun(`exited ${outcome.exitCode}`)}${outcome.tail.length ? `\n${outcome.tail.join('\n')}` : ''}`;
      updateDeploymentStepStatus(stepRow.id, 'error', {
        exitCode: outcome.exitCode,
        error: lastRunnerLoss
          ? `${describeDeployRunnerLoss(lastRunnerLoss, stepLossRetries)}\nRecovery attempt failed: ${detail}`
          : detail,
      });
      emitDeploymentUpdate(deps, projectId, deploymentId);
      failure = {
        error: withGithubRun(`step "${stepCfg.name}" failed (exit ${outcome.exitCode})`),
      };
      failedAtOrder = stepRow.step_order;
      break;
    }

    // Mark every step after the failure as skipped (none of them ran).
    if (failedAtOrder > 0) {
      for (const stepRow of steps) {
        if (stepRow.step_order > failedAtOrder) {
          updateDeploymentStepStatus(stepRow.id, 'skipped');
        }
      }
      emitDeploymentUpdate(deps, projectId, deploymentId);
    }

    // On a clean production run, resolve the shipped-work linkage WHILE the
    // deployment worktree still exists — the `finally` below removes it before
    // the success block can read its git history. Best-effort: a git failure
    // inside the collector falls back to the deployed ref alone and never
    // rejects the deploy.
    if (!failure && !currentDeploymentIsCancelled() && isProductionEnvironment(environment)) {
      try {
        const collect = deps.collectReleaseRangeLinks ?? collectReleaseRangeLinks;
        releaseRangeLinks = await collect({
          worktreePath,
          previousRef: previousEnvRef,
          currentRef: ref,
          projectId,
        });
      } catch (err) {
        console.warn(
          `[deploy-orchestrator] release range resolution failed ` +
            `deployment=${deploymentId} project=${projectId}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        releaseRangeLinks = null;
      }
    }
    if (!failure && !currentDeploymentIsCancelled() && health) {
      try {
        healthRangeLinks = await (deps.collectReleaseRangeLinks ?? collectReleaseRangeLinks)({
          worktreePath,
          previousRef: healthFrom?.ref ?? null,
          currentRef: ref,
          projectId,
        });
      } catch (err) {
        console.warn(`[deploy-orchestrator] ${deploymentId}: release range for its health:`, err);
      }
    }
  } finally {
    try {
      await lease.release();
    } catch {
      // Release is best-effort; a teardown failure must not mask the deploy result.
    }
    releaseEnvironmentLock(projectId, environment, deploymentId);
    activeDeploymentRuns.delete(deploymentId);
    cleanupIfOwned();
  }

  if (currentDeploymentIsCancelled()) {
    emitDeploymentUpdate(deps, projectId, deploymentId);
    return getDeployment(deploymentId) as DeploymentRow;
  }

  if (failure) {
    updateDeploymentStatus(deploymentId, 'error', { error: failure.error });
    emitDeploymentUpdate(deps, projectId, deploymentId);
    return getDeployment(deploymentId) as DeploymentRow;
  }

  return completeDeployment(
    {
      deploymentId,
      health,
      healthFrom,
      healthRangeLinks,
      releaseRangeLinks,
      deployLog: stepOutput.join('\n'),
      sessionId: ctx.sessionId ?? null,
    },
    deps,
  );
}

/**
 * The deployment is live: record its ref on the environment, start its health check and
 * tell whoever waits for what it ships.
 */
export async function completeDeployment(
  input: {
    deploymentId: string;
    health: DeployHealthConfig | null | undefined;
    healthFrom: Pick<DeploymentRow, 'id' | 'ref'> | null;
    healthRangeLinks: ReleaseRangeLinks | null;
    releaseRangeLinks: ReleaseRangeLinks | null;
    deployLog: string;
    sessionId: string | null;
    wasHealthy?: boolean;
    /** Done in the same transaction. */
    also?: () => void;
  },
  deps: DeployOrchestratorDeps,
): Promise<DeploymentRow> {
  const { deploymentId, health, healthFrom, healthRangeLinks, releaseRangeLinks } = input;
  const { project_id: projectId, environment, ref } = getDeployment(deploymentId)!;
  // The health check starts with it, so a restart in between cannot lose the check.
  const successDeployment = getDb().transaction(() => {
    setEnvironmentCurrentRef(projectId, environment, ref, deploymentId);
    const deployed = updateDeploymentStatus(deploymentId, 'success');
    if (deployed && health) {
      startHealthCheck({
        deployment: deployed,
        health,
        from: healthFrom,
        rangeLinks: healthRangeLinks,
        deployLog: input.deployLog.slice(-HEALTH_DEPLOY_LOG_MAX_CHARS),
        now: (deps.now ?? Date.now)(),
        ...(input.wasHealthy && { wasHealthy: true }),
      });
    }
    input.also?.();
    return deployed;
  })();
  if (successDeployment?.trigger === AUTO_ROLLBACK_TRIGGER) {
    // It released nothing new, so no customer hears of it.
    const failed = healthCheckRolledBackBy(successDeployment.id);
    if (failed) broadcastDeploymentHealth(deps.broadcast, failed.deployment_id);
  } else if (successDeployment) {
    markReleasedSupportTicketsForDeployment(
      deps,
      successDeployment,
      input.sessionId,
      releaseRangeLinks,
    );
    try {
      await enqueueReleaseNotificationsForDeployment(successDeployment, {
        cfg: deps.releaseDigestConfig,
        releaseDigestRunner: deps.releaseDigestRunner,
        broadcast: deps.broadcast,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(
        `[deploy-orchestrator] release notification enqueue failed ` +
          `deployment=${successDeployment.id} project=${successDeployment.project_id}: ${detail}`,
      );
    }
  }
  emitDeploymentUpdate(deps, projectId, deploymentId);
  return getDeployment(deploymentId) as DeploymentRow;
}

/** End a deployment that did not go live. `stepError` can say more than the row does. */
export function failDeployment(
  deployment: DeploymentRow,
  deps: DeployOrchestratorDeps,
  error: string,
  stepError = error,
): void {
  let erroredOne = false;
  for (const step of listDeploymentSteps(deployment.id)) {
    if (step.status === 'success' || step.status === 'error' || step.status === 'skipped') continue;
    if (!erroredOne) {
      updateDeploymentStepStatus(step.id, 'error', { error: stepError });
      erroredOne = true;
    } else {
      updateDeploymentStepStatus(step.id, 'skipped');
    }
  }
  updateDeploymentStatus(deployment.id, 'error', { error });
  releaseEnvironmentLock(deployment.project_id, deployment.environment, deployment.id);
  activeDeploymentRuns.delete(deployment.id);
  emitDeploymentUpdate(deps, deployment.project_id, deployment.id);
}

/** Carry on a deployment whose process is gone. False when it runs here or cannot go on. */
export function recoverDeployment(
  deployment: DeploymentRow,
  deps: DeployOrchestratorDeps,
): boolean {
  if (activeDeploymentRuns.has(deployment.id)) return false;
  // Its own supervision reads where it was from the database.
  if (getRelease(deployment.id)) return false;
  const plan = parseDeploymentPlan(deployment);
  if (!plan) {
    failDeployment(
      deployment,
      deps,
      'deployment recovery failed: missing trigger-time plan snapshot',
    );
    return false;
  }
  void runDeployment(
    deployment.id,
    {
      projectId: deployment.project_id,
      environment: deployment.environment,
      ref: deployment.ref,
      worktreePath: plan.worktreePath,
      envConfig: plan.environment,
      cleanupWorktreeOnTerminal: plan.cleanupWorktreeOnTerminal === true,
      recovering: true,
    },
    deps,
  ).catch((err) => {
    const detail = err instanceof Error ? err.message : String(err);
    failDeployment(deployment, deps, `deployment recovery failed: ${detail}`);
  });
  return true;
}

export function recoverInFlightDeployments(deps: DeployOrchestratorDeps): DeploymentRow[] {
  const recovered = listRecoverableDeployments().filter((d) => recoverDeployment(d, deps));
  if (recovered.length) {
    console.info(`[deploy-orchestrator] recovered ${recovered.length} interrupted deployment(s)`);
  }
  return recovered;
}

/**
 * Deploy triggers that bypass a gated environment's approval gate. Automated
 * schedules and release gates deploy immediately even when `approval: true`:
 * configuring either is the operator's opt-in to an unattended deploy. Manual,
 * push, and rollback triggers still park at `awaiting_approval` and require an
 * Admin/Owner to resume them.
 */
const APPROVAL_BYPASS_TRIGGERS = new Set(['schedule', 'release_gate']);

/**
 * Whether this really is the rollback of a failed health check, which is all
 * that skips the environment's approval and the project's always-ask list. It
 * is read from what is stored: the check failed, the project has the option on,
 * no rollback was started for it, it was no rollback itself, and the release is
 * the last verified one. Anything else throws, whoever asks.
 */
function requireAutoRollback(input: TriggerDeploymentInput, deps: DeployOrchestratorDeps): void {
  const failed = getHealthCheck(input.autoRollbackOf!);
  const source = failed?.from_deployment_id ? getDeployment(failed.from_deployment_id) : null;
  const allowed =
    failed?.state === 'unhealthy' &&
    failed.is_rollback === 0 &&
    failed.rollback_deployment_id === null &&
    failed.project_id === input.projectId &&
    failed.environment === input.environment &&
    checksDeployHealth(deps.findProject?.(input.projectId)) &&
    source !== null &&
    source.id === input.sourceDeploymentId &&
    source.ref === input.ref &&
    getHealthCheck(source.id)?.state === 'verified';
  if (!allowed) {
    throw new Error(`deployment ${input.autoRollbackOf} cannot be rolled back automatically`);
  }
}

/** `waiting.type` of a deployment parked by the project's always-ask list. */
export const DEPLOYMENT_WAITING_TYPE = 'deployment';

/** The project, when it always asks a person before deploying this environment. */
function projectAskingBeforeDeploy(
  deps: DeployOrchestratorDeps,
  projectId: string,
  environment: string,
): Project | null {
  if (!isProductionEnvironment(environment)) return null;
  const project = deps.findProject?.(projectId);
  return project && asksPersonFor(project, PRODUCTION_DEPLOY) ? project : null;
}

/** What started a deploy no person started, for the person who has to judge it. */
function describeDeploySource(
  trigger: string,
  { meta, startedByAgent }: Pick<TriggerDeploymentInput, 'meta' | 'startedByAgent'>,
): string {
  const caller = startedByAgent || 'an agent or a script';
  const { triggeredByEvent, branch } = isRecord(meta) ? meta : {};
  switch (trigger) {
    case 'push':
      if (triggeredByEvent === 'plans') return "a change of the app's plans or prices";
      return typeof branch === 'string'
        ? `a ${triggeredByEvent === 'merge' ? 'merge' : 'push'} to ${branch}`
        : 'a push';
    case 'schedule':
      return 'a deploy schedule';
    case 'release_gate':
      return 'a release gate whose conditions were met';
    case 'rollback':
      return `${caller}, as a rollback`;
    case 'manual':
      return caller;
    default:
      return trigger.replaceAll('_', ' ');
  }
}

function askPersonToDeploy(
  project: Project,
  deployment: DeploymentRow,
  liveRef: string | null,
  input: TriggerDeploymentInput,
  stepNames: string[],
): void {
  const short = (ref: string) => (/^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 12) : ref);
  const steps = stepNames.join(', ');
  requirePersonFor(project, PRODUCTION_DEPLOY, {
    target: `${short(deployment.ref)} of ${project.name} to ${deployment.environment}`,
    evidence: [
      `Allowing this deploys ${short(deployment.ref)} of ${project.name} to ${deployment.environment}.`,
      liveRef ? `Live now: ${short(liveRef)}.` : 'Nothing was deployed there before.',
      `Steps: ${steps}.`,
    ].join('\n'),
    askedBy: describeDeploySource(deployment.trigger, input),
    waiting: { type: DEPLOYMENT_WAITING_TYPE, ref: deployment.id },
    route: `#/deployments/${encodeURIComponent(project.id)}`,
  });
}

/**
 * Trigger a deploy of `environment` at `ref`. Resolves the environment, acquires
 * the per-environment lock, creates the deployment + step rows, then either
 * parks a gated environment at `awaiting_approval` (lock retained) or runs the
 * pipeline to a terminal state. A gated environment triggered by `schedule` or
 * `release_gate` bypasses the gate and runs immediately
 * ({@link APPROVAL_BYPASS_TRIGGERS}).
 *
 * Throws {@link EnvironmentBusyError} (→ 409) when the environment already has an
 * in-flight or awaiting-approval deployment, and the config parser's
 * `DeployConfigError` (`unknown_environment` → 404) when the environment is not
 * declared in deploy.yaml.
 *
 * Returns the deployment row in its post-trigger state: the terminal row for a
 * non-gated run (this awaits the full pipeline), or the `awaiting_approval` row
 * for a gated environment. The REST layer (Phase 5) may choose to invoke this
 * without awaiting to return a 202 immediately while the run streams progress.
 */
export async function triggerDeployment(
  input: TriggerDeploymentInput,
  deps: DeployOrchestratorDeps,
): Promise<DeploymentRow> {
  const { projectId, environment, ref, worktreePath } = input;
  const autoRollback = input.autoRollbackOf !== undefined;
  if (autoRollback) requireAutoRollback(input, deps);
  const trigger = autoRollback ? AUTO_ROLLBACK_TRIGGER : (input.trigger ?? 'manual');
  if (!autoRollback && trigger === AUTO_ROLLBACK_TRIGGER) {
    throw new Error('only a failed health check starts an automatic rollback');
  }

  // Throws DeployConfigError('unknown_environment') for an undeclared env.
  const envConfig =
    undeclaredHostedEnvironment(input.config, environment, deps.findProject?.(projectId)) ??
    resolveDeployEnvironment(input.config, environment);
  const hosted = envConfig.hosting !== undefined;
  if (hosted) requireHosted(deps.findProject?.(projectId), envConfig);
  if (envConfig.health) {
    requireHealthAllowed(deps.findProject?.(projectId), {
      environments: new Map([[environment, envConfig]]),
    });
  }

  ensureDeploymentEnvironment(projectId, environment);

  // Fast pre-check: reject a visibly-busy environment without minting a row.
  const existing = getDeploymentEnvironment(projectId, environment);
  if (existing?.active_deployment_id) {
    throw new EnvironmentBusyError(existing.active_deployment_id);
  }
  if (hosted && !autoRollback) {
    // The version before is kept until the watch window ends, so there is no place for a third.
    const underWay = deployUnderWay(projectId);
    if (underWay) throw new EnvironmentBusyError(underWay);
    recordStartedApp(deps.findProject!(projectId)!, (deps.now ?? Date.now)());
  }
  const stepNames = hosted
    ? releaseSteps(envConfig, autoRollback)
    : envConfig.steps.map((step) => step.name);

  const askingProject =
    input.startedByPerson || autoRollback
      ? null
      : projectAskingBeforeDeploy(deps, projectId, environment);
  const environmentGate =
    envConfig.approval && !autoRollback && !APPROVAL_BYPASS_TRIGGERS.has(trigger);

  // Asked once, here: a deploy that has begun is finished also when a pause comes. One
  // that a person has to allow is theirs.
  if (hosted && !autoRollback && !input.startedByPerson && !askingProject && !environmentGate) {
    const held = automaticWorkRefusal(deps.findProject!(projectId)!, 'deploy', environment);
    if (held) {
      throw new DeployConfigError(
        'automatic_work_held',
        `Automatic work on this project is held: ${held}. A person can start this deploy.`,
      );
    }
  }

  const newDeployment = {
    projectId,
    environment,
    ref,
    trigger,
    triggeredBy: input.triggeredBy ?? null,
    sourceDeploymentId: input.sourceDeploymentId ?? null,
    status: 'pending',
    meta: mergeDeploymentPlanMeta(
      input.meta,
      snapshotDeploymentPlan(
        hosted ? '' : worktreePath,
        envConfig,
        !hosted && input.cleanupWorktreeOnTerminal === true,
        { personRequired: askingProject !== null, adminRequired: environmentGate },
      ),
    ),
  } satisfies Parameters<typeof createDeployment>[0];

  // Atomic acquire closes the TOCTOU window: only one of two racing triggers
  // wins the lock; the loser cancels its just-created row and is rejected.
  // One transaction, so a restart cannot leave a rollback that nothing resumes.
  const { deployment, locked } = getDb().transaction(() => {
    const deployment = createDeployment(newDeployment);
    const locked = acquireEnvironmentLock(projectId, environment, deployment.id);
    if (!locked) {
      updateDeploymentStatus(deployment.id, 'cancelled', { error: LOCK_RACE_CANCEL_ERROR });
      return { deployment, locked };
    }
    if (autoRollback) {
      patchHealthCheck(input.autoRollbackOf!, { rollback_deployment_id: deployment.id });
    }
    // Register the step rows up front so the UI can render the full pipeline
    // (pending) before the first step runs.
    stepNames.forEach((name, i) => {
      addDeploymentStep({ deploymentId: deployment.id, name, stepOrder: i + 1 });
    });
    if (hosted) {
      addRelease(deployment, {
        env: envConfig,
        undoes: input.autoRollbackOf ?? null,
        restores: input.sourceDeploymentId ?? null,
      });
    }
    return { deployment, locked };
  })();
  if (!locked) {
    if (input.cleanupWorktreeOnTerminal) cleanupDeploymentWorktree(worktreePath, deployment.id);
    const cur = getDeploymentEnvironment(projectId, environment);
    throw new EnvironmentBusyError(cur?.active_deployment_id ?? null);
  }
  // It is built on the runner fleet, from a checkout of its own.
  if (hosted && input.cleanupWorktreeOnTerminal) {
    cleanupDeploymentWorktree(worktreePath, deployment.id);
  }

  emitDeploymentUpdate(deps, projectId, deployment.id);

  // Gated environment: park awaiting approval. The lock stays held so the env
  // remains serialized; the approval gate + resume land in a later phase.
  // Automated schedule/release-gate triggers bypass the gate: configuring one
  // is the operator's up-front approval for the unattended deployment.
  if (askingProject || environmentGate) {
    updateDeploymentStatus(deployment.id, 'awaiting_approval');
    if (askingProject) {
      try {
        askPersonToDeploy(
          askingProject,
          deployment,
          getDeploymentEnvironment(projectId, environment)?.current_ref ?? null,
          input,
          stepNames,
        );
      } catch (err) {
        // Nobody was asked, so nothing would ever release the environment.
        cancelDeployment(
          { deploymentId: deployment.id, reason: 'The approval request could not be raised.' },
          deps,
        );
        throw err;
      }
    }
    emitDeploymentUpdate(deps, projectId, deployment.id);
    return getDeployment(deployment.id) as DeploymentRow;
  }

  const runPromise = runDeployment(
    deployment.id,
    {
      projectId,
      environment,
      ref,
      worktreePath,
      envConfig,
      sessionId: input.sessionId ?? null,
      cleanupWorktreeOnTerminal: input.cleanupWorktreeOnTerminal === true,
    },
    deps,
  );
  if (input.deferRun) {
    void runPromise.catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      updateDeploymentStatus(deployment.id, 'error', { error: detail });
      releaseEnvironmentLock(projectId, environment, deployment.id);
      activeDeploymentRuns.delete(deployment.id);
      if (input.cleanupWorktreeOnTerminal) cleanupDeploymentWorktree(worktreePath, deployment.id);
      emitDeploymentUpdate(deps, projectId, deployment.id);
    });
    return getDeployment(deployment.id) as DeploymentRow;
  }
  return runPromise;
}

/**
 * Close what the always-ask list asked about a deployment that is decided. Left
 * open by a failure here, the request does nothing: its deployment no longer waits.
 */
function closePersonRequest(
  deploymentId: string,
  outcome: Parameters<typeof settleWaitingWork>[1],
): void {
  try {
    settleWaitingWork({ type: DEPLOYMENT_WAITING_TYPE, ref: deploymentId }, outcome);
  } catch (err) {
    console.error(`[deploy-orchestrator] closing the request for ${deploymentId} failed:`, err);
  }
}

export function cancelDeployment(
  input: CancelDeploymentInput,
  deps: DeployOrchestratorDeps,
): DeploymentRow {
  const deployment = getDeployment(input.deploymentId);
  if (!deployment) {
    throw new DeploymentCancelError('not_found', 'Deployment not found.');
  }
  if (TERMINAL_DEPLOYMENT_STATUSES.has(deployment.status)) {
    throw new DeploymentCancelError(
      'already_terminal',
      `Deployment is already terminal (${deployment.status}).`,
    );
  }

  const activeCancelRequested = requestActiveDeploymentCancel(deployment.id);
  const plan = parseDeploymentPlan(deployment);
  // Together, so a failure cannot leave a cancelled deployment holding its environment.
  getDb().transaction(() => {
    for (const step of listDeploymentSteps(deployment.id)) {
      if (step.status === 'pending' || step.status === 'running') {
        updateDeploymentStepStatus(step.id, 'cancelled', {
          error: input.reason ?? 'Deployment cancelled.',
        });
      }
    }
    updateDeploymentStatus(deployment.id, 'cancelled', {
      error: input.reason ?? 'Deployment cancelled.',
    });
    if (!activeCancelRequested) {
      releaseEnvironmentLock(deployment.project_id, deployment.environment, deployment.id);
    }
  })();
  if (!activeCancelRequested && plan?.cleanupWorktreeOnTerminal) {
    cleanupDeploymentWorktree(plan.worktreePath, deployment.id);
  }
  if (plan?.personRequired) closePersonRequest(deployment.id, 'withdrawn');
  emitDeploymentUpdate(deps, deployment.project_id, deployment.id);
  return getDeployment(deployment.id) as DeploymentRow;
}

/**
 * Approve and resume a gated deployment parked by `triggerDeployment`.
 *
 * Authorization is intentionally role-based here, not "different user" based:
 * Admin/Owner may approve, and v1 explicitly allows the triggering user to
 * self-approve. The approver id + role are recorded before steps run so the
 * audit trail survives even if the deployment subsequently fails.
 */
export async function approveDeployment(
  input: ApproveDeploymentInput,
  deps: DeployOrchestratorDeps,
): Promise<DeploymentRow> {
  const role = parseRole(input.approverRole);
  const deployment = getDeployment(input.deploymentId);
  const plan = deployment ? parseDeploymentPlan(deployment) : null;
  const isAdmin = !!role && hasAtLeastRole(role, 'Admin');
  // The list needs the person it asks, who created the project and may hold any role.
  const byOwner = plan?.personRequired === true && input.approvedBy === 'project-owner';
  if (!role || (!isAdmin && !byOwner)) {
    throw new DeploymentApprovalError(
      'forbidden',
      'deployment approval requires the Admin role or higher',
    );
  }

  if (!deployment) {
    throw new DeploymentApprovalError('not_found', 'deployment not found');
  }

  if (!plan) {
    throw new DeploymentApprovalError(
      'missing_plan',
      'deployment is missing its trigger-time plan snapshot',
    );
  }

  if (
    !input.approvedBy &&
    (plan.personRequired ||
      projectAskingBeforeDeploy(deps, deployment.project_id, deployment.environment))
  ) {
    throw new DeploymentApprovalError(
      'forbidden',
      'this project always waits for a person before a production deploy, so an agent cannot approve it',
    );
  }

  if (!plan.environment.approval && !plan.personRequired) {
    throw new DeploymentApprovalError(
      'approval_not_required',
      `environment "${deployment.environment}" does not require approval`,
    );
  }

  if (deployment.status !== 'awaiting_approval') {
    throw new DeploymentApprovalError(
      'invalid_status',
      `deployment is ${deployment.status}, not awaiting approval`,
    );
  }

  const env = getDeploymentEnvironment(deployment.project_id, deployment.environment);
  if (env?.active_deployment_id !== deployment.id) {
    throw new DeploymentApprovalError(
      'lock_lost',
      'deployment no longer holds the environment lock',
    );
  }

  // The owner's yes answers the list. The environment's own gate still needs an
  // Admin, so record the yes and leave the deployment waiting for one.
  if (!isAdmin && plan.adminRequired) {
    const recorded = listDeploymentApprovals(deployment.id).some(
      (a) => a.approver_user_id === input.approverUserId,
    );
    if (!recorded) {
      recordDeploymentApproval({
        deploymentId: deployment.id,
        approverUserId: input.approverUserId,
        approverRole: role,
        note: 'Allowed as the project owner. The environment still needs an Admin.',
      });
      emitDeploymentUpdate(deps, deployment.project_id, deployment.id);
    }
    return deployment;
  }

  const approval = claimDeploymentApproval({
    deploymentId: deployment.id,
    approverUserId: input.approverUserId,
    approverRole: role,
    decision: 'approved',
    note: input.note ?? null,
  });
  if (!approval) {
    const current = getDeployment(deployment.id);
    throw new DeploymentApprovalError(
      'invalid_status',
      `deployment is ${current?.status ?? 'missing'}, not awaiting approval`,
    );
  }
  if (plan.personRequired) {
    closePersonRequest(deployment.id, { allowedBy: input.approverUserId });
  }
  emitDeploymentUpdate(deps, deployment.project_id, deployment.id);

  const runPromise = runDeployment(
    deployment.id,
    {
      projectId: deployment.project_id,
      environment: deployment.environment,
      ref: deployment.ref,
      worktreePath: plan.worktreePath,
      envConfig: plan.environment,
      sessionId: input.sessionId ?? null,
      cleanupWorktreeOnTerminal: plan.cleanupWorktreeOnTerminal === true,
    },
    deps,
  );
  if (input.deferRun) {
    void runPromise.catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      updateDeploymentStatus(deployment.id, 'error', { error: detail });
      releaseEnvironmentLock(deployment.project_id, deployment.environment, deployment.id);
      activeDeploymentRuns.delete(deployment.id);
      if (plan.cleanupWorktreeOnTerminal) {
        cleanupDeploymentWorktree(plan.worktreePath, deployment.id);
      }
      emitDeploymentUpdate(deps, deployment.project_id, deployment.id);
    });
    return getDeployment(deployment.id) as DeploymentRow;
  }
  return runPromise;
}
