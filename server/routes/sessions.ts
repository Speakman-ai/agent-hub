import { OUTREACH_AGENT_CHAT_REFUSAL, isOutreachAgent } from '../outreach-agent.js';
import {
  isProductAgent,
  productAgentModeRefusal,
  PRODUCT_AGENT_NO_TICKETS,
} from '../product-owner-agent.js';
import { pendingStuckReview } from '../finalize/stuck-review.js';
import { existsSync } from 'node:fs';
import { localSessionFolderRefusal } from '../local-session-folder.js';
import {
  postBranchSwitchNote,
  readSessionBranchStatus,
  reserveBranch,
  resolveSessionEffectiveBase,
  sessionHoldingBranch,
} from '../session-branch-follow.js';
import { checkModelCliSupport } from '../engine-cli-version.js';
import { sessionWorkInProgress } from '../session-chat-busy.js';
import { v4 as uuidv4 } from 'uuid';
import { spawn } from 'child_process';
import { Router, Request, Response } from 'express';
import type { z } from 'zod';
import { resolveSessionCliSpawnEnv, EngineAuthRequiredError } from '../per-user-cli-spawn.js';
import {
  ARCHIVED_SESSION_SOFT_DELETE,
  type ArchivedSessionSoftDelete,
} from '../project-link-transfer.js';
import {
  resolveAgentSpawnEngineAndModel,
  resolveEffectiveEngineAndModel,
  resolveEffectiveModel,
} from '../effective-model.js';
import {
  CreateSessionRequestSchema,
  PatchSessionRequestSchema,
  ToggleEnabledRequestSchema,
  PutSessionEngineRequestSchema,
  PutSessionModelRequestSchema,
  PutSessionReasoningEffortRequestSchema,
  PutSessionModeRequestSchema,
  PutSessionLinkedDesignRequestSchema,
  PutSessionWorktreeBranchRequestSchema,
  PutSessionTargetBranchRequestSchema,
  RewindRequestSchema,
  PatchCheckpointRequestSchema,
  SubmitSessionCredentialRequestSchema,
  FollowUpSessionRequestSchema,
  AddSessionAgentRequestSchema,
  PutSessionAgentModelRequestSchema,
  PutSessionAgentEngineRequestSchema,
  SessionFileWriteBody,
  SessionMoveBody,
} from './sessions.openapi.js';
import {
  normalizeSessionMode,
  isSkillBuilderEligibleAgent,
  isQaAgent,
  QA_AGENT_CHAT_REFUSAL,
  validateQaSessionMode,
  defaultSessionModeForProject,
  isShippingCompatibleSessionMode,
  orchestrateSpawnParentId,
  sessionModeChanged,
  type SessionMode,
} from '../session-mode.js';
import {
  buildFollowUpSeedMessage,
  buildFollowUpSessionName,
  findLatestFinalizeSummary,
  MAX_FOLLOW_UP_TRANSCRIPT_MESSAGES,
} from '../session-follow-up.js';
import {
  isWorkflowProject,
  sessionBlocksFinalize,
  sessionCanUseDesignMode,
  validateFinalizeAutomationForProject,
  validateSessionModeForProject,
} from '../project-mode-guards.js';
import { listSessionDesignFiles, listSessionDesignFilesAtRoot } from '../session-design-files.js';
import { resolveDesignLocationForServe } from '../design-artifact-store.js';
import { isTruncatedPayload, rehydrateTruncatedEvent } from '../session-events-store.js';
import { trackChild, killProcessGroup } from '../process-groups.js';
import { appendCodexShellEnvironmentPolicyArgs } from '../codex-exec-sandbox.js';
import { markSessionTermination } from '../process-termination.js';
import { closeSidebars } from '../session-sidebar.js';
import { clearEphemeralBackgroundBash } from '../ephemeral-background-bash.js';
import { getDb } from '../db.js';
import { buildSessionBoardProgress } from '../session-board-progress.js';
import { scheduleAutonomousEpic, scheduleAutonomousPhase } from '../autonomous.js';
import { getEpicManager } from '../epic-manager.js';
import {
  clearExhaustedEngine,
  parseExhaustedEngines,
  serializeExhaustedEngines,
} from '../session-failover-memory.js';
import { promptSender } from '../message-person.js';
import { closeEpicManagedBySession, epicCloseImpact } from '../epic-session-close.js';
import { cancelSessionChatRun } from '../session-chat-cancel.js';
import { holdQueuedMessagesOnStop } from '../held-queued-messages.js';
import { readAll } from '../db-async/read-facade.js';
import {
  buildSessionRunSnapshot,
  buildAggregationSkippedRunSnapshot,
  getSnapshotAggregateLimit,
  type RunSnapshot,
} from '../session-run-snapshot.js';
import {
  applyMessagesLimitQuery,
  buildSessionMessagesHttpBody,
  sendSessionMessagesJson,
} from '../session-messages-response.js';
import {
  isPaginatedMessagesQuery,
  isStrictCursorQuery,
  parseBeforeMessageId,
  parseMessagesPageSize,
  toAscendingPage,
} from '../session-messages-pagination.js';
import { cursorSandboxArgs } from '../cursor-sandbox-args.js';
import type { SupportedEngine } from '../engine-availability.js';
import { extractCodexExecOutput } from '../one-shot-spawn.js';
import { createRunOutput, usageOutputArgs } from '../run-output.js';
import type {
  RouteDeps,
  AppConfig,
  MessageRow,
  SessionRow,
  BackgroundTaskRow,
  ActiveTaskRow,
  SessionEventRow,
  SessionProgressRow,
  CheckpointRow,
  KanbanCardRow,
  KanbanEpicRow,
  KanbanBoardRow,
  SkillInvocationRow,
  Project,
  FinalizeRunRow,
} from '../types.js';
import {
  resolveFinalizeBaseBranchForCard,
  resolveFinalizeGateBase,
  type FinalizeGateBase,
} from '../finalize/resolve-base-branch.js';
import { mergeSkillCredentialSpawnEnv } from '../skill-credentials-spawn.js';
import { mergeProjectSecretsSpawnEnv } from '../project-secrets-spawn.js';
import { mergeProjectAwsSpawnEnv } from '../project-aws-spawn.js';
import { buildExtractSkillKickoffPrompt, buildExtractSkillSessionName } from '../skill-extract.js';
import { buildActiveTasksSnapshot } from '../active-tasks.js';
import { isSessionChatBusy } from '../session-chat-busy.js';
import { reviewSessionCaseHold } from '../session-case-approval.js';
import { inferPrUrlFromSessionTitle } from '../session-title-pr.js';
import {
  buildForwardedSessionTitle,
  deriveHeuristicTitle,
  scheduleTitleUpgrade,
} from '../session-title.js';
import { checkWorktreeChanges } from '../auto-git.js';
import { hasPublishableChanges, makeNetDiffProbe } from '../finalize/net-diff.js';
import { syncLinkedCardToSessionStatus } from '../session-card-status.js';
import { createCliTitleCompleter } from '../title-completer.js';
import { parseCommitSha, resolveWorktreeRelativePath } from '../session-changes.js';
import {
  CODE_FILES_FAILURE,
  folderHasActiveWriter,
  folderHasRunningShell,
  type ActiveWriter,
  runCodeFilesOp,
  sessionWorkFolder,
  type CodeFilesOpRequest,
  type CodeFilesReply,
} from '../session-code-files.js';
import { resolveSessionPrBaseBranch } from '../kanban-pr-base.js';
import { HostWorktreeIo, type SessionWorktreeIo } from '../session-env/worktree-io.js';
import { closeBrowserSession } from '../browser.js';
import { closeSessionBrowsers } from '../session-archive-resources.js';
import { checkDesktopRunnerCreate } from '../desktop-runner/session-create.js';
import {
  desktopRunnerTarget,
  isDesktopRunSession,
  machineLabel,
} from '../desktop-runner/session-runner.js';
import { desktopRunnerRegistry } from '../desktop-runner/registry.js';
import { desktopRunModeChangeRefusal } from '../desktop-runner/turn-access.js';
import {
  normalizeOrchestrationMetaInput,
  parseOrchestrationMetaJson,
  parseOrchestrationPhase,
} from '../orchestration.js';
import {
  defaultSessionUseWorktreeFlag,
  getProjectMode,
  sessionUsesWorktree,
  sessionWorksInPlace,
} from '../project-mode.js';
import {
  resolveOwnerUserId,
  setSessionOwner,
  inheritOwnerFromSession,
  userOwnsSession,
  userCanReadSession,
  callerCanReadAllSessions,
  createOwnerNameResolver,
  getSessionOwner,
} from '../session-ownership.js';
import { requireRole } from '../roles.js';
import {
  startSessionPreview,
  type StartSessionPreviewDeps,
} from '../preview/start-session-preview.js';
import { getDesktopPreviewHub } from '../desktop-runner/hub-preview.js';
import { getLocalPreviewContext } from '../desktop-runner/local-preview.js';
import {
  localRunnerPreviewEvent,
  readLocalPreviewMachine,
} from '../desktop-runner/local-preview-state.js';
import { createPreviewProxyHandler } from '../preview/preview-proxy.js';
import { getSessionPreviewPort } from '../preview/session-preview-port.js';
import {
  normalizePreviewRoute,
  normalizeViewerId,
  reportPreviewViewing,
} from '../preview/preview-viewing.js';
import {
  getSessionPreviewStateEvent,
  type SessionPreviewStateRuntime,
} from '../preview/get-session-preview-state.js';
import { mintPreviewTicket, PREVIEW_TICKET_TTL_MS } from '../preview-auth.js';
import type { DevServerPortLookup } from '../preview/preview-runtime-lookup.js';
import { triggerSessionShip, markSessionFinalizeAutomation } from '../session-ship.js';
import {
  retargetSessionWorktree,
  buildRetargetAgentPrompt,
  planRetarget,
  settleSessionRetarget,
} from '../session-retarget.js';
import { sessionIsLockedAfterFinalizePush } from '../finalize/post-push-session-lock.js';
import { maybeAutoPushReadyFinalizeRun } from '../finalize/automation-runner.js';
import {
  parseFinalizeAutomation,
  resolveSessionFinalizeAutomation,
  shouldAutoPushAfterReady,
} from '../finalize/automation.js';
import {
  assessFinalizeReadiness,
  type FinalizeReadinessFacts,
} from '../finalize/session-readiness.js';
import { resolveDefaultBranchIn } from '../git-default-branch.js';
import { agentActivity } from '../devtools/agent-activity.js';
import { isTurnTailPending } from '../session-turn-tail.js';
import type { SessionRetargetOutcomeSchema } from './sessions.openapi.js';
import { getUserProjectDefaultFinalizeAutomation } from '../user-project-settings.js';
import { takeLevelApproval } from '../session-level-approval.js';
import { isAgentCaller } from './approvals.js';
import {
  enrichSessionForClient,
  engineSupportsCheckpointRewind,
} from '../session-checkpoint-rewind.js';
import { computeSessionState } from '../session-state.js';
import { enrichSessionWithAgents } from '../session-agents.js';
import { getDesign } from '../designs-store.js';
import { getActiveOrgId } from '../orgs.js';
import { desktopCallerUserId, type AuthenticatedRequest } from '../auth.js';
import {
  sessionMoveInFlight,
  startMoveToHub,
  startMoveToMachine,
} from '../desktop-runner/session-move.js';

import { CODEX_AUTO_MODEL } from '../codex-auth.js';
import {
  readCodexModelsCacheForUser,
  resolveSelectableCodexModels,
} from '../codex-model-capability.js';
import {
  IDEMPOTENT_REPLAY_HEADER,
  idempotencyScope,
  lookupIdempotent,
  payloadHash,
  readIdempotencyKey,
  recordIdempotent,
} from '../request-idempotency.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { resolveForwardRecipient } from '../session-forward-recipient.js';
import { getUserById } from '../users-store.js';
import {
  getSessionWorktreeLockOwner,
  isSessionWorktreeLocked,
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
  waitForSessionWorktreeLockRelease,
} from '../session-worktree-lock.js';
import {
  consumeSessionCredentialRequest,
  getSessionCredentialRequestStatus,
  submitSessionCredentialRequest,
  SessionCredentialRequestError,
} from '../session-credential-requests.js';
import {
  normalizePersistTarget,
  persistSessionCredentialToSkill,
} from '../session-credential-persist.js';
import { resolveProjectSkillsDir } from '../project-skill-paths.js';
import { agentAcceptsAutonomousTickets } from '../agent-autonomy.js';
import {
  cancelDesktopWorktreeCleanupForRestore,
  DESKTOP_CLEANUP_IN_FLIGHT_MESSAGE,
  queueDesktopWorktreeCleanup,
} from '../desktop-runner/worktree-cleanup.js';

function safeParse(s: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(s) as Record<string, unknown>;
    // Rows clamped at insert time persist as a truncation envelope with no
    // `type`. Rehydrate a renderable/pairable event so the UI doesn't fall
    // through to its "unhandled event" placeholder on reload.
    if (isTruncatedPayload(parsed)) return rehydrateTruncatedEvent(parsed);
    return parsed;
  } catch {
    return { type: 'unknown', text: s };
  }
}

/**
 * Validate `req.body` against a Zod schema. On failure, writes a 400 with
 * `{error, details}` and returns `undefined`; the handler must `return`
 * immediately. On success, returns the parsed data (typed).
 *
 * Mirrors the helper in `agents.ts` / `board.ts` / `wiki.ts` so the wire
 * shape of validation failures is identical across route groups.
 */
function parseBody<T extends z.ZodTypeAny>(
  schema: T,
  req: Request,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    const first = result.error.issues[0];
    res.status(400).json({
      error: first?.message ?? 'Validation failed',
      details: result.error.issues.map((i) => ({ path: i.path, message: i.message })),
    });
    return undefined;
  }
  return result.data;
}

function closeBrowserBestEffort(sessionId: string): void {
  void closeSessionBrowsers(sessionId, closeBrowserSession);
}

export function buildTranscript(
  messages: Array<{ role: string; content: string; agent_name?: string | null }>,
  { agentName, isRoom }: { agentName?: string; isRoom?: boolean },
): string {
  return messages
    .map((m) => {
      const label =
        m.role === 'user' ? 'User' : isRoom ? m.agent_name || 'Agent' : agentName || 'Assistant';
      return `[${label}]:\n${m.content}`;
    })
    .join('\n\n');
}

/**
 * The system prompt + user prompt used for auto-summarization passes.
 * Exported so tests can assert against the same text without re-deriving it.
 */
export const SUMMARIZE_SYSTEM_PROMPT = [
  'You are a concise summarizer. You will receive a conversation transcript.',
  'Produce a clear, well-structured summary that captures:',
  '- Key decisions made',
  '- Action items and outcomes',
  '- Important context and technical details',
  '- Any unresolved questions',
  'Use markdown formatting. Be thorough but concise — aim for ~20-30% of the original length.',
  'Do NOT add commentary — just the summary.',
].join(' ');

export function buildSummarizeUserPrompt(transcript: string): string {
  return `Summarize this conversation:\n\n${transcript}`;
}

/**
 * Build the bin + argv tuple used by summarizeTranscript() to invoke each
 * supported engine. Extracted as a pure function so tests can assert that
 * non-interactive flags (e.g. cursor-agent's `--force` to bypass the
 * Workspace Trust prompt) are wired correctly without spawning a process.
 *
 * Why `--force` for cursor-agent: cursor-agent gates non-interactive runs
 * behind a Workspace Trust prompt unless one of `--trust`, `--yolo`, or `-f`
 * (alias of `--force`) is passed. Without it the auto-summarize spawn hangs
 * on the prompt and exits 1, which is the failure mode this helper fixes.
 * `--force` matches what `server/chat.ts` already passes for cursor-agent
 * resume so behaviour stays consistent across spawn sites.
 *
 * With `usage` the CLI is asked to report its usage, and its stdout has to be
 * read through `createRunOutput`.
 */
export function buildSummarizeSpawnArgs(
  { engine, model, usage }: { engine: string; model?: string; usage?: boolean },
  config: AppConfig,
): { bin: string; args: string[] } {
  const CLAUDE_BIN = config.claudeBin;
  const CURSOR_BIN = config.cursorBin;
  const GEMINI_BIN = config.geminiBin;
  const DEFAULT_MODEL =
    config.engineDefaultModels?.[engine] || config.engineValidModels?.[engine]?.[0] || '';
  const systemPrompt = SUMMARIZE_SYSTEM_PROMPT;
  // The transcript itself is provided by the caller; here we only need a
  // placeholder positional arg so non-cursor branches keep the same shape.
  // Callers replace this with the real prompt before spawning.
  const userPromptPlaceholder = '';

  if (engine === 'cursor-agent') {
    // cursor-agent's hidden `--system-prompt` takes a file path, not text, so
    // the caller concatenates the system prompt into the placeholder body.
    return {
      bin: CURSOR_BIN,
      args: [
        '--print',
        '--force',
        ...cursorSandboxArgs(config.cursorSandboxBypass),
        ...(usage ? usageOutputArgs(engine) : []),
        '--model',
        model || DEFAULT_MODEL,
        userPromptPlaceholder,
      ],
    };
  }
  if (engine === 'gemini-cli') {
    // Gemini CLI doesn't have a --system-prompt flag — concatenate into
    // the prompt body like we do in slack.ts runAgent().
    const args: string[] = ['-p', userPromptPlaceholder];
    if (model && model !== 'auto') {
      args.push('--model', model);
    }
    return { bin: GEMINI_BIN, args };
  }
  if (engine === 'codex-cli') {
    // Codex exec has no `--system-prompt` flag — concatenate into the body.
    // `--skip-git-repo-check` lets us run outside a git cwd, and
    // `--sandbox read-only` keeps the summary pass from mutating anything.
    const args: string[] = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only'];
    if (model && model !== CODEX_AUTO_MODEL) {
      args.push('--model', model);
    }
    args.push(userPromptPlaceholder);
    return { bin: config.codexBin, args };
  }
  if (engine === 'grok-cli') {
    // Grok Build CLI has no `--system-prompt` flag — the caller concatenates the
    // system prompt into the placeholder body before spawning (the `grok-cli`
    // arm of the `gemini-cli || codex-cli || grok-cli` branch in
    // `summarizeTranscript`, which is about prompt ASSEMBLY, not output parsing).
    //
    // Without `usage` the output format stays at the default (`plain`):
    // nothing then turns streaming-json events back into the summary text.
    const args: string[] = ['-p', userPromptPlaceholder, '--no-auto-update'];
    if (usage) args.push(...usageOutputArgs(engine));
    if (model) {
      args.push('--model', model);
    }
    return { bin: config.grokBin, args };
  }
  return {
    bin: CLAUDE_BIN,
    args: [
      '--print',
      ...(usage ? usageOutputArgs('claude-code') : []),
      '--model',
      model || DEFAULT_MODEL,
      '--system-prompt',
      systemPrompt,
      userPromptPlaceholder,
    ],
  };
}

/** Engines with their own arguments above. Any other one is summarized by Claude Code. */
const SUMMARY_ENGINES: readonly string[] = ['cursor-agent', 'gemini-cli', 'codex-cli', 'grok-cli'];

/**
 * Summarizes a transcript on the given engine. The run is recorded in the spend
 * ledger for the project in `skillCredentialMerge`; without one (a session
 * whose agent has no project) it is not recorded.
 */
export function summarizeTranscript(
  transcript: string,
  { engine, model, cwd }: { engine: string; model?: string; cwd?: string },
  config: AppConfig,
  skillCredentialMerge?: { ownerId: string | null; agentId: string; project: Project },
): Promise<string> {
  const systemPrompt = SUMMARIZE_SYSTEM_PROMPT;
  const userPrompt = buildSummarizeUserPrompt(transcript);

  return new Promise((resolve, reject) => {
    // Engine→bin + args mapping. Each CLI has its own flag conventions, so we
    // branch rather than force a common shape. The placeholder positional
    // arg from buildSummarizeSpawnArgs is replaced with the real prompt
    // (or the system+user concatenation for engines without --system-prompt).
    const built = buildSummarizeSpawnArgs(
      { engine, model, usage: skillCredentialMerge !== undefined },
      config,
    );
    const bin = built.bin;
    let args: string[];
    if (SUMMARY_ENGINES.includes(engine)) {
      // These engines take no inline system prompt; replace the placeholder
      // with the concatenated system + user body.
      const combined = `${systemPrompt}\n\n${userPrompt}`;
      args = built.args.map((a) => (a === '' ? combined : a));
    } else {
      // claude-code: replace the placeholder with userPrompt; the system
      // prompt is already wired via --system-prompt above.
      args = built.args.map((a) => (a === '' ? userPrompt : a));
    }

    const cli = SUMMARY_ENGINES.includes(engine) ? (engine as SupportedEngine) : 'claude-code';
    const modelAt = built.args.indexOf('--model');
    const output = createRunOutput({
      engine: cli,
      model: modelAt === -1 ? null : built.args[modelAt + 1]!,
      spend: skillCredentialMerge && {
        projectId: skillCredentialMerge.project.id,
        agentId: skillCredentialMerge.agentId,
      },
    });
    let timedOut = false;
    const timeout = config.defaultTimeoutMs;

    const summaryOwnerId = skillCredentialMerge?.ownerId ?? null;
    const spawnEnv = {
      ...resolveSessionCliSpawnEnv({
        cfg: config,
        ownerId: summaryOwnerId,
        credsOwnerId: summaryOwnerId,
        sessionId: null,
        engine,
      }),
    };
    if (skillCredentialMerge) {
      mergeSkillCredentialSpawnEnv(spawnEnv, skillCredentialMerge);
      mergeProjectSecretsSpawnEnv(spawnEnv, {
        projectId: skillCredentialMerge.project.id,
        sessionId: null,
      });
      mergeProjectAwsSpawnEnv(spawnEnv, skillCredentialMerge.project, {
        ownerUserId: summaryOwnerId,
      });
    }
    if (engine === 'codex-cli') {
      const promptArg = args.pop();
      appendCodexShellEnvironmentPolicyArgs(args, spawnEnv);
      if (promptArg !== undefined) args.push(promptArg);
    }

    const proc = spawn(bin, args, {
      cwd: cwd || process.env.HOME,
      env: spawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    trackChild(proc);

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(proc, 'SIGTERM');
      reject(new Error(`Summary timed out after ${Math.round(timeout / 60000)} minutes`));
    }, timeout);

    proc.stdout!.on('data', output.onStdout);
    proc.stderr!.on('data', output.onStderr);

    proc.on('close', (code: number | null) => {
      clearTimeout(timer);
      output.end();
      const summary = output.stdout().trim();
      if (code === 0 || summary) {
        resolve(summary);
      } else {
        reject(new Error(output.stderr() || `Process exited with code ${code}`));
      }
      // After the caller has its answer, so recording cannot delay or fail it.
      // Codex prints records also when it failed before the model answered.
      const reply = cli === 'codex-cli' ? extractCodexExecOutput(summary).text : summary;
      output.record(timedOut || code === 0 || reply !== '');
    });

    proc.on('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

type SessionRetargetResult = z.infer<typeof SessionRetargetOutcomeSchema>;

const CREATE_SESSION_ROUTE = 'POST /api/agents/:agentId/sessions';

/**
 * Per-session count of engine/model selections. `PUT .../model` awaits a CLI
 * version probe between validating and writing; any selection that arrives
 * meanwhile bumps this, and the earlier request then refuses to write instead
 * of overwriting the newer choice with something validated for a stale row.
 */
const sessionSelectionGeneration = new Map<string, number>();
function bumpSessionSelection(sessionId: string): number {
  const next = (sessionSelectionGeneration.get(sessionId) ?? 0) + 1;
  sessionSelectionGeneration.set(sessionId, next);
  return next;
}

export default function createSessionRoutes(deps: RouteDeps): Router {
  const {
    stmts,
    findAgent,
    findProject,
    getEnrichedAgent,
    handleChat,
    config,
    activeProcesses,
    broadcast,
  } = deps;

  interface WorkspaceEnsureState {
    generation: number;
    pending: number;
  }
  const workspaceEnsureStates = new Map<string, WorkspaceEnsureState>();

  function beginWorkspaceEnsure(sessionId: string): void {
    const current = workspaceEnsureStates.get(sessionId);
    workspaceEnsureStates.set(sessionId, {
      generation: (current?.generation ?? 0) + 1,
      pending: (current?.pending ?? 0) + 1,
    });
  }

  function finishWorkspaceEnsure(sessionId: string, succeeded: boolean): void {
    const current = workspaceEnsureStates.get(sessionId);
    if (!current) return;
    const pending = Math.max(0, current.pending - 1);
    const generation = current.generation;
    workspaceEnsureStates.set(sessionId, { generation, pending });
    if (pending > 0) return;
    if (!succeeded) {
      workspaceEnsureStates.delete(sessionId);
      return;
    }

    // Defer until lock waiters have had a chance to acquire. The generation
    // makes this callback belong to the final successful setup batch: a new
    // request invalidates it, and that request schedules its own drain only if
    // it succeeds. Exactly one callback can therefore drain a fast sequence of
    // idempotent overlapping ensures.
    setImmediate(() => {
      const latest = workspaceEnsureStates.get(sessionId);
      if (!latest || latest.generation !== generation || latest.pending !== 0) return;
      workspaceEnsureStates.delete(sessionId);
      if (!isSessionWorktreeLocked(sessionId)) {
        deps.drainSessionQueue?.(sessionId);
      }
    });
  }

  /**
   * Archiving an epic's manager session stops the epic: dispatch off, manager
   * unlinked, workers with a turn in flight interrupted. Must run before the
   * soft delete, while the manager link still resolves.
   */
  function closeManagedEpicBestEffort(sessionId: string): void {
    try {
      closeEpicManagedBySession(
        {
          stmts,
          db: getDb(),
          broadcast,
          rescheduleEpic: scheduleAutonomousEpic,
          reschedulePhase: scheduleAutonomousPhase,
          pauseManager: (epicId) => getEpicManager()?.pause(epicId),
          isSessionRunning: (id) => activeProcesses.has(id),
          interruptSession: (id) => cancelSessionChatRun({ sessionId: id, activeProcesses }),
        },
        sessionId,
      );
    } catch (err) {
      console.warn(
        `[sessions] stopping the managed epic failed (${sessionId}):`,
        (err as Error).message,
      );
    }
  }

  /** Keep a linked kanban card aligned with session archive / restore state. */
  function syncSessionCardBestEffort(sessionId: string, status: 'closed' | 'in-progress'): void {
    try {
      syncLinkedCardToSessionStatus({ stmts, broadcast }, sessionId, status);
    } catch (err) {
      console.warn(
        `[sessions] linked-card ${status} sync failed (${sessionId}):`,
        (err as Error).message,
      );
    }
  }

  /**
   * Stop only the session's running **dev preview** (compose / node process).
   *
   * Must not dispose the session env, kill background shells, or clear Bash
   * notices — those belong to the session, not the preview. Disposing the env
   * here is what made "Stop preview" feel like ending the session.
   */
  async function stopPreviewOnlyForSession(sessionId: string): Promise<void> {
    const devServerRuntime = deps.getDevServerRuntime?.();
    if (!devServerRuntime) return;
    try {
      await devServerRuntime.stopBySessionId(sessionId);
    } catch (err: unknown) {
      console.warn(
        `[sessions] dev-server stopBySessionId failed (${sessionId}):`,
        (err as Error).message,
      );
    }
  }

  /** Archive/delete only — see `RouteDeps.getDevServerRuntime`. Best-effort. */
  async function purgeSessionComposeStack(sessionId: string): Promise<void> {
    const devServerRuntime = deps.getDevServerRuntime?.();
    if (!devServerRuntime?.purgeSessionComposeStack) return;
    try {
      await devServerRuntime.purgeSessionComposeStack(sessionId);
    } catch (err: unknown) {
      console.warn(`[sessions] compose stack purge failed (${sessionId}):`, (err as Error).message);
    }
  }

  /**
   * Full session runtime teardown for archive/delete: preview, background
   * shells, ephemeral Bash notices, and the session environment itself.
   * Dispose failures propagate: callers must not archive/delete until
   * resource teardown is proven.
   */
  async function teardownSessionRuntime(sessionId: string): Promise<void> {
    // The session will never take another turn, so nothing will consume its
    // pending native-background-Bash notice. Drop it rather than leak the rows.
    clearEphemeralBackgroundBash(sessionId);
    // Stop the preview, then purge what the daemon still holds for it: the
    // session is gone for good, so its compose volumes (a full restored DB per
    // session on some projects) would otherwise sit on the root disk forever.
    const tasks: Promise<unknown>[] = [
      stopPreviewOnlyForSession(sessionId).then(() => purgeSessionComposeStack(sessionId)),
    ];
    const backgroundShellRuntime = deps.getBackgroundShellRuntime?.();
    if (backgroundShellRuntime) {
      // Drop the watcher's in-memory pending wakes before the kill. The
      // runtime disarms the DB rows itself, which the watcher would notice on
      // its next tick anyway, but this session is going away now — nothing
      // should be able to dispatch a wake turn into it in the meantime.
      try {
        deps.getBackgroundShellWatcher?.()?.forgetSession(sessionId);
      } catch (err) {
        console.warn(
          `[sessions] background-shell watcher forgetSession failed (${sessionId}):`,
          (err as Error).message,
        );
      }
      tasks.push(
        backgroundShellRuntime.stopBySessionId(sessionId).catch((err) => {
          console.warn(
            `[sessions] background-shell stopBySessionId failed (${sessionId}):`,
            (err as Error).message,
          );
        }),
      );
    }
    if (deps.disposeSessionEnv) {
      tasks.push(deps.disposeSessionEnv(sessionId));
    }
    await Promise.all(tasks);
  }

  const router = Router();

  router.get('/api/agents/:agentId/sessions', async (req: Request, res: Response) => {
    const ownerScope = req.query.owner ?? 'own';
    if (ownerScope !== 'own' && ownerScope !== 'all') {
      return res.status(400).json({ error: 'invalid_owner' });
    }
    const authReq = req as AuthenticatedRequest;
    // A caller without org-wide read asking for `all` gets their own list.
    const listAll = ownerScope === 'all' && callerCanReadAllSessions(authReq);
    // Unbounded session-list read: a full `WHERE agent_id = ? ORDER BY
    // updated_at DESC` scan over the agent's entire lifetime session partition,
    // which only grows. Route it through the async reader pool so the SQLite
    // scan + row marshalling happen off the Node event loop. Pure read — the
    // filter/map below derive nothing that is written back, so the
    // async-boundary no-interleaving rule holds.
    let all: SessionRow[];
    try {
      all = await readAll<SessionRow>(listAll ? stmts.getAllSessionsByAgent : stmts.getSessions, [
        req.params.agentId,
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'sessions_read_failed', message: msg });
      return;
    }
    // Default (sidebar) list = the caller's OWN sessions only. We use the strict
    // `userOwnsSession` predicate (not the permissive `userCanReadSession`)
    // so sessions the caller does not own — including shared reviewer
    // threads and other users' sessions — are hidden from the sidebar.
    // Access is unchanged: any of those can still be opened by id (e.g. a
    // dashboard deep-link), which goes through the permissive read gate on
    // `/api/sessions/:sessionId`. Local / single-tenant / apiKey callers
    // still see everything via the bypasses inside `userOwnsSession`.
    // `owner=all` is the org-wide view: every row the by-id read gate would
    // open, including archived, worker and hidden sessions the sidebar omits.
    const sessions = all.filter((s) =>
      listAll ? userCanReadSession(authReq, s.id) : userOwnsSession(authReq, s.id),
    );
    // All rows belong to this one agent → one project; resolve it once so
    // `can_design_mode` reflects workflow (no-code) projects, not just worktrees.
    const listProject = findAgent(String(req.params.agentId))?.project ?? null;
    const rows = sessions.map((s) => enrichSessionForClient(s, stmts, listProject));
    if (!listAll) return res.json(rows);
    const ownerName = createOwnerNameResolver();
    res.json(rows.map((row) => ({ ...row, owner_name: ownerName(row.owner_user_id) })));
  });

  router.post('/api/agents/:agentId/sessions', (req: Request, res: Response) => {
    const parsed = parseBody(CreateSessionRequestSchema, req, res);
    if (!parsed) return;
    // A retry with the same Idempotency-Key gets the session the first attempt
    // created. Lookup and record both happen synchronously below, before any await.
    const idem = readIdempotencyKey(req);
    if ('error' in idem) return res.status(400).json({ error: idem.error });
    const idemScope = idempotencyScope(req);
    const idemHash = payloadHash({ agentId: String(req.params.agentId), body: parsed });
    if (idem.key) {
      const prior = lookupIdempotent(idemScope, CREATE_SESSION_ROUTE, idem.key, idemHash);
      if (prior.kind === 'mismatch') {
        return res
          .status(422)
          .json({ error: 'This Idempotency-Key was already used with a different request' });
      }
      if (prior.kind === 'replay') {
        const priorRow = stmts.getSession.get(prior.sessionId) as SessionRow | undefined;
        if (!priorRow || priorRow.deleted_at) {
          return res
            .status(409)
            .json({ error: 'The session this request created no longer exists' });
        }
        res.set(IDEMPOTENT_REPLAY_HEADER, 'true');
        return res.json(
          enrichSessionForClient(priorRow, stmts, findAgent(priorRow.agent_id)?.project ?? null),
        );
      }
    }
    const id = uuidv4();
    // `autoTitle` hands the name to the automatic title flow: it is cleaned up
    // like a first-message title now, and a later LLM upgrade, substantive user
    // turn, or linked card may replace it.
    const autoTitle = parsed.autoTitle === true && !!parsed.name?.trim();
    const name = autoTitle
      ? deriveHeuristicTitle(parsed.name!)
      : parsed.name || `Session ${new Date().toLocaleString()}`;
    const found = findAgent(req.params.agentId as string);
    // Reviewer agents are spawned exclusively by the GitHub webhook
    // handler (one session per PR, named "Review: PR #N"). Users may
    // not start ad-hoc sessions with a reviewer — the thread is a
    // shared, read-only artifact tied to a specific PR.
    if (found?.agent?.role === 'reviewer') {
      return res.status(403).json({
        error:
          'Reviewer agent sessions are spawned by the GitHub webhook; they cannot be started manually.',
      });
    }
    if (isQaAgent(found?.agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);
    if (!parsed.runner) {
      const folderRefusal = localSessionFolderRefusal(found?.project);
      if (folderRefusal) return res.status(409).json(folderRefusal);
    }
    const ownerUid = resolveOwnerUserId(req as AuthenticatedRequest);
    const agentIdParam = String(req.params.agentId);
    let desktopRunner: { machineId: string; machineName: string } | null = null;
    if (parsed.runner) {
      const runnerCheck = checkDesktopRunnerCreate({
        // Agent keys carry the owner's id but are not the owner at the machine.
        callerUserId: desktopCallerUserId(req),
        machineId: parsed.runner.machineId,
        projectId: found?.project?.id ?? null,
        agentRole: found?.agent?.role ?? null,
        seedMessage: parsed.seedMessage,
        autoStart: parsed.autoStart,
        sessionMode: parsed.session_mode,
        askMode: parsed.ask_mode,
        workflowProject: isWorkflowProject(found?.project),
      });
      if ('error' in runnerCheck) {
        return res.status(runnerCheck.status).json({ error: runnerCheck.error });
      }
      desktopRunner = runnerCheck;
    }
    if (isOutreachAgent(found?.agent)) return res.status(403).json(OUTREACH_AGENT_CHAT_REFUSAL);
    const { engine, model } = resolveEffectiveEngineAndModel(config, {
      agentId: agentIdParam,
      agentEngine: found?.agent?.engine || 'claude-code',
      agentModel: found?.agent?.model ?? null,
      ownerUserId: ownerUid,
      explicitEngine: parsed.engine,
      explicitModel: parsed.model,
      projectMode: getProjectMode(found?.project),
    });
    const requestedMode =
      parsed.session_mode !== undefined
        ? normalizeSessionMode(parsed.session_mode)
        : parsed.ask_mode === true || isProductAgent(found?.agent)
          ? 'consult'
          : undefined;
    if (requestedMode !== undefined) {
      const qaGuard =
        validateQaSessionMode(found?.agent, requestedMode) ??
        productAgentModeRefusal(found?.agent, requestedMode);
      if (qaGuard) return res.status(400).json(qaGuard);
      const modeGuard = validateSessionModeForProject(found?.project, requestedMode);
      if (modeGuard) return res.status(400).json(modeGuard);
      if (requestedMode === 'design') {
        return res.status(400).json({
          error: 'design_mode_requires_worktree',
          message:
            'Design mode requires a session with an isolated worktree. Create the session first, then switch to Design after the worktree is ready.',
        });
      }
      if (requestedMode === 'skill-builder' && !isSkillBuilderEligibleAgent(found?.agent)) {
        return res.status(400).json({
          error: 'skill_builder_requires_dev_agent',
          message:
            "Skill Builder mode is only available on a dev agent — this session's agent " +
            'is a helper (docs / reviewer / skill-builder) and is not eligible.',
        });
      }
    }

    // A desktop-run session works in the machine's linked folder, never a Hub worktree.
    const useWorktree = desktopRunner ? 0 : defaultSessionUseWorktreeFlag(found?.project);
    // Optional opening user message (e.g. an email/todo context block, or chat
    // messages sent to an agent). With `autoStart` it runs as the first turn
    // right away (handleChat stores the message itself, below). Otherwise it is
    // pre-stored and the first-turn history bootstrap feeds it to the CLI when
    // the user sends their follow-up. A retry-safe (Idempotency-Key) create
    // queues it instead, so it is stored in the same commit as the session.
    const seed = parsed.seedMessage?.trim();
    const queueSeed = Boolean(idem.key && seed && parsed.autoStart);
    const autoStartSeed = !queueSeed && Boolean(seed && parsed.autoStart && handleChat);
    // Everything that defines the new session commits together with its
    // Idempotency-Key record: a crash can neither leave a session the key
    // doesn't know about (a retry would create a second one) nor a recorded
    // session missing its prompt or mode.
    getDb().transaction(() => {
      stmts.createSession.run(id, req.params.agentId, name, engine, model, useWorktree, 0, 1);
      setSessionOwner(id, ownerUid);
      if (idem.key) recordIdempotent(idemScope, CREATE_SESSION_ROUTE, idem.key, idemHash, id);
      if (desktopRunner) {
        stmts.setSessionDesktopRunner.run(desktopRunner.machineId, desktopRunner.machineName, id);
      }
      if (autoTitle) stmts.updateSessionNameWithTitleSource.run(name, 'auto', id);
      if (parsed.simpleChat === true) stmts.markSessionSimpleChat.run(id);
      if (queueSeed && seed) {
        // Stored and queued like a message sent while a turn runs; the queue
        // drain (here, at boot, and on the periodic sweep) runs it as the
        // first turn, so a crash after commit still delivers the prompt.
        const seedId = uuidv4();
        stmts.addMessage.run(seedId, id, 'user', seed, null, null, null, null, null, null, null);
        stmts.enqueueMessage.run(seedId, id, agentIdParam, seed, null, 0, 0);
        if (promptSender(req, found?.project)._sentByPerson) {
          stmts.setQueuedSentByPerson.run(1, seedId);
        }
        stmts.touchSession.run(id);
      } else if (seed && !autoStartSeed) {
        stmts.addMessage.run(uuidv4(), id, 'user', seed, null, null, null, null, null, null, null);
        stmts.touchSession.run(id);
      }
      if (isWorkflowProject(found?.project)) {
        stmts.updateSessionMode.run(
          requestedMode ?? defaultSessionModeForProject(found?.project),
          id,
        );
      } else if (requestedMode !== undefined && requestedMode !== 'chat') {
        stmts.updateSessionMode.run(requestedMode, id);
      }
      if (
        !desktopRunner &&
        !isWorkflowProject(found?.project) &&
        found?.project?.id &&
        (requestedMode === undefined || isShippingCompatibleSessionMode(requestedMode))
      ) {
        // Apply this user's per-project default Finalize automation level (if any)
        // to the new ad-hoc session. No stored preference → leave NULL, which the
        // session resolves to the global default ('manual'). Board-assigned and
        // autonomous-dispatch sessions are created elsewhere and keep their own
        // escalation rules (see assignedFinalizeAutomationLevel).
        const userDefault = getUserProjectDefaultFinalizeAutomation(
          stmts,
          ownerUid,
          found.project.id,
        );
        if (userDefault) markSessionFinalizeAutomation(stmts, id, userDefault);
      }
    })();
    const session = stmts.getSession.get(id) as SessionRow;
    const sessionWire = enrichSessionForClient(session, stmts, found?.project ?? null);
    deps.broadcast({ type: 'session_created', agentId: req.params.agentId, session: sessionWire });
    if (autoTitle && seed) {
      void scheduleTitleUpgrade({
        sessionId: id,
        heuristicTitle: name,
        content: seed,
        config: { anthropicApiKey: null, openaiApiKey: deps.config?.openaiApiKey ?? null },
        complete: deps.config
          ? createCliTitleCompleter(deps.config, ownerUid, {
              spend: found?.project && { projectId: found.project.id },
            })
          : null,
        getSessionName: (sid) =>
          (stmts.getSession.get(sid) as SessionRow | undefined)?.name ?? null,
        getSessionTitleSource: (sid) =>
          (stmts.getSession.get(sid) as SessionRow | undefined)?.title_source ?? null,
        updateSessionName: (title, sid, expected) =>
          ((stmts.updateAutoSessionNameIfCurrent.run(title, sid, expected) as { changes?: number })
            .changes ?? 0) > 0,
        onUpgrade: () => {
          const row = stmts.getSession.get(id) as SessionRow | undefined;
          if (row) {
            deps.broadcast({
              type: 'session-updated',
              session: enrichSessionForClient(row, stmts, found?.project ?? null),
            });
          }
        },
      });
    }
    if (queueSeed) deps.drainSessionQueue?.(id);
    if (autoStartSeed && seed) {
      void handleChat(null, {
        type: 'chat',
        agentId: agentIdParam,
        sessionId: id,
        content: seed,
        // The seed is a context block, not the user's own words; titling from
        // it would replace the session name with its boilerplate lead-in.
        _seedTurn: true,
        ...promptSender(req, found?.project),
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[sessions] seed auto-start rejected for session ${id}: ${message}`);
      });
    }
    res.json(sessionWire);
  });

  /**
   * Per-user gate for everything under `/api/sessions/:sessionId`.
   * Returns 404 (not 403) so non-owners can't probe for the existence
   * of another user's sessions.
   *
   * Reads (GET, HEAD) use the permissive `userCanReadSession` predicate
   * so shared session types (reviewer threads) are visible to all
   * users. Mutations (POST/PUT/PATCH/DELETE) stay strict — only the
   * owner may write. Reviewer sessions have no owner, so non-owner
   * write attempts hit the NULL-owner branch in `userOwnsSession` and
   * 404 unless the caller is the org owner. That keeps the frontend
   * thread read-only for everyone except automation.
   */
  // Archiving a session also archives its SideBar so the hidden child does not
  // outlive the conversation it was forked from.
  const closeSidebarsBestEffort = (parentId: string): void => {
    try {
      closeSidebars({ stmts, parentId, activeProcesses });
    } catch (err: unknown) {
      console.warn(
        `[sessions] failed to archive SideBar of ${parentId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  router.use('/api/sessions/:sessionId', (req, res, next) => {
    const sid = (req.params as { sessionId?: string }).sessionId;
    if (!sid) return next();
    // PWA manifest fetches under /preview/proxy/*.webmanifest are allowed
    // unauthenticated by the auth middleware (browsers omit credentials per
    // the App Manifest spec). The auth middleware signals this with
    // `authPreviewManifestBypass`; without honouring it here the request
    // would still 404 on this ownership gate before reaching the proxy
    // handler, leaving browsers parsing this JSON error as a manifest and
    // logging "Manifest: Line 1, column 1, Syntax error".
    if ((req as AuthenticatedRequest).authPreviewManifestBypass) return next();
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const ok = isRead
      ? userCanReadSession(req as AuthenticatedRequest, sid)
      : userOwnsSession(req as AuthenticatedRequest, sid);
    if (!ok) {
      return res.status(404).json({ error: 'Session not found' });
    }
    return next();
  });

  router.get('/api/sessions/:sessionId', (req: Request, res: Response) => {
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const sessionProject = findAgent(session.agent_id)?.project ?? null;
    res.json({
      ...enrichSessionWithAgents(session, stmts, getEnrichedAgent, sessionProject, config),
      orchestrationMeta: parseOrchestrationMetaJson(session.orchestration_meta ?? null),
    });
  });

  router.get('/api/sessions/:sessionId/messages', async (req: Request, res: Response) => {
    const sid = req.params.sessionId;

    // Opt-in keyset pagination: newest page first, older pages via `?before=`
    // (the oldest loaded message's id). Returns a plain oldest-first array so
    // the response shape matches the legacy endpoint; the client infers
    // "more older messages" from page fullness. The DB-side LIMIT is what
    // keeps a huge post-finalize transcript from loading all at once. Paginated
    // reads stay sync: they are bounded by LIMIT and measured fast.
    if (isPaginatedMessagesQuery(req.query)) {
      const pageSize = parseMessagesPageSize(req.query.limit);
      const before = parseBeforeMessageId(req.query.before);
      // An unknown cursor (a message deleted since the client loaded it)
      // otherwise reads as an empty page, the same as the start of history.
      // Callers that page backwards can opt into telling the two apart.
      if (before !== null && isStrictCursorQuery(req.query)) {
        const cursor = stmts.getMessageById.get(before) as MessageRow | undefined;
        if (!cursor || cursor.session_id !== sid) {
          res.status(404).json({ error: 'Cursor message not found', code: 'cursor_not_found' });
          return;
        }
      }
      const rowsDesc = (
        before !== null
          ? stmts.getMessagesPageBeforeId.all(sid, before, sid, pageSize)
          : stmts.getMessagesPageLatest.all(sid, pageSize)
      ) as MessageRow[];
      res.json(toAscendingPage(rowsDesc));
      return;
    }

    // Unbounded full-transcript load — the measured-slow read this endpoint is
    // known for (a long post-finalize session returns thousands of large rows,
    // and no index shrinks the row set). Route it through the async reader pool
    // so the SQLite work + row marshalling happen off the Node event loop.
    let all: MessageRow[];
    try {
      all = await readAll<MessageRow>(stmts.getMessages, [sid]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'messages_read_failed', message: msg });
      return;
    }
    const limited = applyMessagesLimitQuery(all, req.query.limit);
    const body = buildSessionMessagesHttpBody(limited);
    if (!Array.isArray(body) && body.truncated) {
      console.warn(
        `[Sessions] Truncated messages for session ${req.params.sessionId}: ${body.omitted}/${body.total} omitted`,
      );
    }
    sendSessionMessagesJson(res, body);
  });

  router.get(
    '/api/sessions/:sessionId/credential-requests/:requestId',
    (req: Request, res: Response) => {
      const sessionId = String(req.params.sessionId);
      const requestId = String(req.params.requestId);
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      try {
        const status = getSessionCredentialRequestStatus(sessionId, requestId);
        if (!status) return res.status(404).json({ error: 'Credential request not found' });
        res.json(status);
      } catch (err) {
        if (err instanceof SessionCredentialRequestError) {
          return res.status(err.statusCode).json({ error: err.message });
        }
        throw err;
      }
    },
  );

  router.put(
    '/api/sessions/:sessionId/credential-requests/:requestId',
    (req: Request, res: Response) => {
      const sessionId = String(req.params.sessionId);
      const requestId = String(req.params.requestId);
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const parsed = SubmitSessionCredentialRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: 'Invalid credential request body',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path,
            message: issue.message,
          })),
        });
      }
      try {
        const { persist, ...ephemeral } = parsed.data;
        const status = submitSessionCredentialRequest({
          sessionId,
          requestId,
          ...ephemeral,
        });

        // Optional: promote the just-submitted values into the session owner's
        // persistent per-user skill credential store, so future spawns inject
        // them automatically. Failure here never fails the ephemeral submit —
        // the agent still gets the value this session; we surface the persist
        // outcome (or error) on the response for the card to render.
        type PersistInfo = {
          skillId: string;
          stored: string[];
          skipped: Array<{ keyName: string; reason: string }>;
          error?: string;
        };
        const response: typeof status & { persisted?: PersistInfo } = { ...status };
        const target = persist ? normalizePersistTarget(persist) : null;
        if (target) {
          const ownerUserId =
            getSessionOwner(sessionId) ?? resolveOwnerUserId(req as AuthenticatedRequest);
          if (!ownerUserId) {
            response.persisted = {
              skillId: target.skillId,
              stored: [],
              skipped: [],
              error: 'no session owner to store credentials for',
            };
          } else {
            const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
            const project = session ? (findAgent(session.agent_id)?.project ?? null) : null;
            const projectSkillsDirs = project ? [resolveProjectSkillsDir(project)] : [];
            try {
              response.persisted = persistSessionCredentialToSkill({
                ownerUserId,
                actorUserId: ownerUserId,
                target,
                values: ephemeral.values,
                projectSkillsDirs,
              });
            } catch (persistErr) {
              const message =
                persistErr instanceof SessionCredentialRequestError
                  ? persistErr.message
                  : 'failed to persist credentials to skill store';
              response.persisted = {
                skillId: target.skillId,
                stored: [],
                skipped: [],
                error: message,
              };
            }
          }
        }

        res.json(response);
      } catch (err) {
        if (err instanceof SessionCredentialRequestError) {
          return res.status(err.statusCode).json({ error: err.message });
        }
        throw err;
      }
    },
  );

  router.post(
    '/api/sessions/:sessionId/credential-requests/:requestId/consume',
    (req: Request, res: Response) => {
      const sessionId = String(req.params.sessionId);
      const requestId = String(req.params.requestId);
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      try {
        const consumed = consumeSessionCredentialRequest(sessionId, requestId);
        if (!consumed) return res.status(404).json({ error: 'Credential request not available' });
        res.json(consumed);
      } catch (err) {
        if (err instanceof SessionCredentialRequestError) {
          return res.status(err.statusCode).json({ error: err.message });
        }
        throw err;
      }
    },
  );

  router.post('/api/tasks', (req: Request, res: Response) => {
    const { agentId, prompt } = req.body;
    if (!agentId || !prompt) {
      return res.status(400).json({ error: 'agentId and prompt are required' });
    }

    const found = findAgent(agentId);
    if (!found) return res.status(404).json({ error: `Unknown agent: ${agentId}` });
    // Same gate as POST /api/agents/:agentId/sessions — reviewer agents
    // are not user-startable, including via the background-task path.
    if (found.agent?.role === 'reviewer') {
      return res.status(403).json({
        error:
          'Reviewer agent sessions are spawned by the GitHub webhook; they cannot be started manually.',
      });
    }
    if (isQaAgent(found.agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);
    if (isProductAgent(found.agent)) return res.status(403).json(PRODUCT_AGENT_NO_TICKETS);
    if (isOutreachAgent(found.agent)) return res.status(403).json(OUTREACH_AGENT_CHAT_REFUSAL);

    const taskId = uuidv4();
    const sessionId = uuidv4();

    const ownerUid = resolveOwnerUserId(req as AuthenticatedRequest);
    const { engine, model } = resolveEffectiveEngineAndModel(config, {
      agentId,
      agentEngine: found.agent.engine || 'claude-code',
      agentModel: found.agent.model ?? null,
      ownerUserId: ownerUid,
      projectMode: getProjectMode(found.project),
    });
    const sessionName = `[BG] ${prompt.substring(0, 50)}${prompt.length > 50 ? '...' : ''}`;
    // Worktree-only — see note above.
    stmts.createSession.run(sessionId, agentId, sessionName, engine, model, 1, 0, 1);
    setSessionOwner(sessionId, resolveOwnerUserId(req as AuthenticatedRequest));

    stmts.insertBackgroundTask.run(taskId, sessionId, agentId, prompt);

    void handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: prompt,
      ...promptSender(req, found.project),
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[tasks] handleChat rejected for session ${sessionId}: ${message}`);
    });

    const session = stmts.getSession.get(sessionId) as SessionRow;
    const sessionWire = enrichSessionForClient(session, stmts);
    deps.broadcast({ type: 'session_created', agentId, session: sessionWire });
    res.status(201).json({ taskId, sessionId, session: sessionWire });
  });

  router.get('/api/tasks', (req: Request, res: Response) => {
    const limit = parseInt(req.query.limit as string) || 50;
    const tasks = (stmts.getBackgroundTasks.all(limit) as BackgroundTaskRow[]).filter((t) =>
      userOwnsSession(req as AuthenticatedRequest, t.session_id),
    );

    const enriched = tasks.map((t) => {
      const agent = getEnrichedAgent(t.agent_id);
      return {
        ...t,
        agentName: agent?.name || t.agent_id,
        agentColor: agent?.color || '#6b7280',
        projectName: agent?.projectName || '',
      };
    });
    res.json(enriched);
  });

  router.get('/api/tasks/:taskId', async (req: Request, res: Response) => {
    const task = stmts.getBackgroundTask.get(req.params.taskId) as BackgroundTaskRow | undefined;
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!userOwnsSession(req as AuthenticatedRequest, task.session_id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const agent = getEnrichedAgent(task.agent_id);
    // Same unbounded full-transcript read as GET /messages — off-load to the
    // async reader pool so a large background-task session doesn't stall the loop.
    let messages: MessageRow[];
    try {
      messages = await readAll<MessageRow>(stmts.getMessages, [task.session_id]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'messages_read_failed', message: msg });
      return;
    }
    res.json({
      ...task,
      agentName: agent?.name || task.agent_id,
      agentColor: agent?.color || '#6b7280',
      messages,
    });
  });

  router.post('/api/tasks/:taskId/stop', (req: Request, res: Response) => {
    const task = stmts.getBackgroundTask.get(req.params.taskId) as BackgroundTaskRow | undefined;
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!userOwnsSession(req as AuthenticatedRequest, task.session_id)) {
      return res.status(404).json({ error: 'Task not found' });
    }
    if (task.status !== 'running') return res.status(400).json({ error: 'Task is not running' });

    const proc = activeProcesses.get(task.session_id);
    if (proc) {
      markSessionTermination(task.session_id, 'task_stopped');
      console.info(
        `[sessions] task_stopped: sending SIGTERM session=${task.session_id} task=${task.id}`,
      );
      proc.kill('SIGTERM');
      setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }, 2000);
    }

    stmts.updateBackgroundTaskStatus.run('error', task.id);
    res.json({ ...task, status: 'error' });
  });

  // Cursor-style progress checklist for a session. Used by the in-Hub
  // ProgressPanel to rehydrate state on page-load / session-switch so the
  // panel survives reloads. Steps are ordered by `started_at` ASC, falling
  // back to insertion order for ties.
  router.get('/api/sessions/:sessionId/progress', (req: Request, res: Response) => {
    const rows = stmts.getSessionProgress.all(req.params.sessionId) as SessionProgressRow[];
    const steps = rows.map((r) => ({
      id: r.id,
      step: r.step,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at ?? undefined,
      ...(r.detail ? { detail: r.detail } : {}),
    }));
    res.json({ sessionId: req.params.sessionId, steps });
  });

  /**
   * The session's epic progress for the desktop
   * Code mode editor, which polls it while the session's window is open.
   */
  router.get('/api/sessions/:sessionId/board-progress', (req: Request, res: Response) => {
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const projectId = findAgent(session.agent_id)?.project?.id ?? null;
    res.json(buildSessionBoardProgress(stmts, { session, projectId }));
  });

  /**
   * Rich metadata for the session sidebar: linked kanban card, skill invocations,
   * and aggregated run snapshot (tools / files / context reads) from all message events.
   */
  router.get('/api/sessions/:sessionId/summary', async (req: Request, res: Response) => {
    const id = req.params.sessionId;
    const session = stmts.getSession.get(id) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const found = findAgent(session.agent_id);
    const projectId = found?.project?.id ?? null;
    const githubRepo =
      found?.project && typeof found.project.githubRepo === 'string'
        ? found.project.githubRepo
        : null;

    const card = stmts.getKanbanCardBySession.get(id) as KanbanCardRow | undefined;
    let linkedCard: {
      id: string;
      title: string;
      pr_url: string | null;
      review_status: string | null;
      columnName: string | null;
    } | null = null;
    if (card) {
      const col = stmts.getKanbanColumn.get(card.column_id) as { name: string } | undefined;
      linkedCard = {
        id: card.id,
        title: card.title,
        pr_url: card.pr_url,
        review_status: card.review_status,
        columnName: col?.name ?? null,
      };
    }

    const linkedCardPrUrl = linkedCard?.pr_url ?? null;
    const latestFinalizeRun = stmts.getLatestFinalizeRunForSession.get(id) as
      | FinalizeRunRow
      | undefined;
    const finalizePrUrl =
      !linkedCardPrUrl && latestFinalizeRun?.pr_url?.trim()
        ? latestFinalizeRun.pr_url.trim()
        : null;
    const inferredTitlePr = inferPrUrlFromSessionTitle(session.name, githubRepo, {
      gitHost: found?.project?.gitHost ?? null,
      projectId,
    });
    const sessionTitlePrUrl =
      !linkedCardPrUrl && !finalizePrUrl && inferredTitlePr ? inferredTitlePr : null;

    const countRow = stmts.countSessionEventsForSession.get(id) as { c: number } | undefined;
    const eventCount = countRow?.c ?? 0;
    let runSnapshot: RunSnapshot;
    if (eventCount > getSnapshotAggregateLimit()) {
      runSnapshot = buildAggregationSkippedRunSnapshot(eventCount);
    } else {
      // Heavy event-replay read: session_events ⋈ messages for this session,
      // up to MAX_SESSION_EVENTS_FOR_SNAPSHOT_AGGREGATE (25k) rows. Offload the
      // scan + marshal to the async reader pool; the snapshot builder only
      // reads the rows (no write derives from them, so async is safe). The
      // count above is advisory — a concurrent event write between it and this
      // read only shifts a derived display metric, never a persisted value.
      let eventRows: Array<{ event_type: string; payload: string }>;
      try {
        eventRows = await readAll<{ event_type: string; payload: string }>(
          stmts.getSessionEventsForSession,
          [id],
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: 'session_summary_read_failed', message: msg });
        return;
      }
      runSnapshot = buildSessionRunSnapshot(eventRows);
    }

    const skillRows = stmts.listSkillInvocationsForSession.all(id) as SkillInvocationRow[];
    const skills = skillRows.map((s) => ({
      id: s.id,
      skillId: s.skill_id,
      status: s.status,
      source: s.source,
      injectedBytes: s.injected_bytes,
      createdAt: s.created_at,
    }));

    res.json({
      session: {
        id: session.id,
        name: session.name,
        engine: session.engine,
        model: session.model,
        updatedAt: session.updated_at,
      },
      projectId,
      projectGithubRepo: githubRepo,
      linkedCard,
      finalizePrUrl,
      sessionTitlePrUrl,
      runSnapshot,
      skills,
    });
  });

  /**
   * The worktree's checked-out branch, its upstream and ahead/behind counts,
   * and the local branches it could switch to. Drives the session header's
   * branch indicator and picker.
   */
  router.get('/api/sessions/:sessionId/git-branch', async (req: Request, res: Response) => {
    const id = req.params.sessionId as string;
    if (!userOwnsSession(req as AuthenticatedRequest, id)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const session = stmts.getSession.get(id) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const io = await sessionWorktreeIo(session).catch(() => null);
    if (!io) {
      return res.json({
        branch: session.worktree_branch ?? null,
        upstream: null,
        ahead: null,
        behind: null,
        localBranches: [],
      });
    }
    try {
      return res.json(await readSessionBranchStatus(io));
    } catch (err: unknown) {
      return res.status(500).json({
        error: 'Failed to read the worktree branch',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  /**
   * Live git status for Finalize / push affordances — uncommitted or unpushed
   * commits in the session worktree.
   */
  router.get('/api/sessions/:sessionId/worktree-changes', async (req: Request, res: Response) => {
    const id = req.params.sessionId as string;
    if (!userOwnsSession(req as AuthenticatedRequest, id)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const session = stmts.getSession.get(id) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    if (!session.worktree_path) {
      return res.json({
        branch: session.worktree_branch ?? null,
        commitsAhead: null,
        hasUncommitted: false,
        hasUnpushed: false,
        committable: false,
        headSha: null,
      });
    }
    try {
      const io = await sessionWorktreeIo(session);
      if (!io) return res.status(404).json({ error: 'Session has no worktree' });
      const changes = await checkWorktreeChanges(io);
      const { committable } = await assessCommittable(session, io, changes);
      res.json({
        branch: changes.branch,
        commitsAhead: changes.commitsAhead ?? null,
        hasUncommitted: changes.hasUncommitted,
        hasUnpushed: changes.hasUnpushed,
        committable,
        headSha: changes.headSha || null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'worktree_status_failed', message: msg });
    }
  });

  /**
   * `committable` gates the Finalize/Push buttons. Refine bare unpushed
   * reachability with a net-diff probe so a branch that adds nothing to base
   * (already integrated / net-zero commits) doesn't offer Finalize for an
   * empty diff, keeping the button in lockstep with the Changes-pane count.
   * Probe against the session's real PR base (card/epic pr_base_branch), not
   * just the repo default, so an empty-vs-feature-branch session doesn't
   * offer Finalize (the stacked-PR zero-diff merge case). An authoritative
   * base that cannot be resolved/proven fails closed here, in lockstep with
   * the Finalize action gate (getSessionCommittableChanges).
   */
  async function assessCommittable(
    session: SessionRow,
    io: SessionWorktreeIo,
    changes: Awaited<ReturnType<typeof checkWorktreeChanges>>,
  ): Promise<{ committable: boolean; gateBase: FinalizeGateBase }> {
    const gateCard = stmts.getKanbanCardBySession.get(session.id) as KanbanCardRow | undefined;
    const gateBase = resolveFinalizeGateBase({
      card: gateCard,
      session: await settleSessionRetarget({
        session,
        io,
        clear: () => stmts.clearSessionPendingRetarget.run(session.id),
      }),
      worktreePath: session.worktree_path,
      getEpic: (epicId) => stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
    });
    if (gateBase.kind === 'unresolved') return { committable: false, gateBase };
    const explicitBase = gateBase.kind === 'explicit';
    const committable = await hasPublishableChanges(
      io,
      changes,
      makeNetDiffProbe(explicitBase ? gateBase.baseBranch : null),
      { explicitBase },
    );
    return { committable, gateBase };
  }

  /** Commits on `origin/<base>` (or local `<base>`) the session branch lacks; null when unknown. */
  async function commitsBehindBase(io: SessionWorktreeIo, base: string): Promise<number | null> {
    for (const ref of [`origin/${base}`, base]) {
      const out = await io.git(['rev-list', '--count', `HEAD..${ref}`]);
      if (out.exitCode !== 0) continue;
      const n = Number.parseInt(out.stdout.trim(), 10);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  /**
   * Whether Finalize may start for this session now, with every reason it may
   * not. For callers that see no Finalize button: the Server Agent and the
   * `finalize.sh readiness|start` wrappers. Reads only; never fetches.
   */
  router.get('/api/sessions/:sessionId/finalize-readiness', async (req: Request, res: Response) => {
    const id = req.params.sessionId as string;
    if (!userOwnsSession(req as AuthenticatedRequest, id)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const session = stmts.getSession.get(id) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const lookup = findAgent(session.agent_id);
    const project = lookup?.project ?? null;
    const target = desktopRunnerTarget(session);
    const latest = stmts.getLatestFinalizeRunForSession.get(id) as FinalizeRunRow | undefined;
    const facts: FinalizeReadinessFacts = {
      modeBlocksFinalize: sessionBlocksFinalize(project, session),
      pushedLocked: sessionIsLockedAfterFinalizePush(stmts, session),
      desktopRunMachine: target ? machineLabel(target) : null,
      hasWorktree: Boolean(session.worktree_path),
      hasUncommitted: null,
      committable: null,
      baseBranch: null,
      behindBase: null,
      // The CLI is only part of a turn: its exit handler runs the ReAct actions
      // (approval waits included) and may schedule a continuation, and the
      // turn-end tail commits and rebases after that.
      turnRunning: activeProcesses.has(id) || agentActivity.isActive(id) || isTurnTailPending(id),
      latestRun: latest ? { id: latest.id, status: latest.status } : null,
      reviewNeedsPerson: pendingStuckReview(stmts, id) !== null,
    };
    // A desktop-run worktree lives on its machine; the Hub cannot read it.
    if (session.worktree_path && !target) {
      try {
        const io = await sessionWorktreeIo(session);
        if (io) {
          const changes = await checkWorktreeChanges(io);
          const { committable, gateBase } = await assessCommittable(session, io, changes);
          facts.hasUncommitted = changes.hasUncommitted;
          facts.committable = committable;
          if (gateBase.kind === 'unresolved') {
            facts.baseUnresolvedReason = gateBase.reason ?? '';
          } else {
            facts.baseBranch =
              gateBase.kind === 'explicit' ? gateBase.baseBranch : await resolveDefaultBranchIn(io);
            if (!facts.baseBranch) {
              facts.baseUnresolvedReason = "The repository's default branch could not be found.";
            } else {
              facts.behindBase = await commitsBehindBase(io, facts.baseBranch);
              if (facts.behindBase === null) {
                facts.baseUnresolvedReason = `The branch could not be compared with ${facts.baseBranch}.`;
              }
            }
          }
        }
      } catch (err: unknown) {
        return res.status(500).json({
          error: 'worktree_status_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const readiness = assessFinalizeReadiness(facts);
    return res.json({
      sessionId: id,
      projectId: project?.id ?? null,
      ...readiness,
      branch: session.worktree_branch ?? null,
      baseBranch: facts.baseBranch,
      behindBase: facts.behindBase,
      hasUncommitted: facts.hasUncommitted,
      committable: facts.committable,
      turnRunning: facts.turnRunning,
      finalizeAutomation: resolveSessionFinalizeAutomation(session),
      latestRun: facts.latestRun,
    });
  });

  // Session code-diff pane
  // Total session delta (committed + uncommitted + untracked) vs the
  // merge-base with the base branch. Powers the web "Changes" pane.

  /**
   * The session's worktree, wherever it lives. Falls back to the host path for
   * embedders whose wiring predates the seam (tests mount this router with a
   * partial `deps`); that fallback is correct for every `host-shared` backend
   * and is exactly what this code did before.
   */
  async function sessionWorktreeIo(session: SessionRow): Promise<SessionWorktreeIo | null> {
    if (!session.worktree_path) return null;
    if (deps.getSessionWorktreeIo) return await deps.getSessionWorktreeIo(session.id);
    return new HostWorktreeIo(session.worktree_path);
  }

  // Resolve the branch a session should be diffed against. Uses the same
  // session target → card → epic → repo-default chain as Finalize / auto-git
  // so the Changes pane anchors to the session's real PR base, not just the
  // repo default. Returns null when nothing is configured; computeSessionChanges
  // then resolves the repo default itself.
  async function resolveSessionDiffBase(session: SessionRow): Promise<string | null> {
    if (!session.worktree_path) return null;
    const card =
      (stmts.getKanbanCardBySession.get(session.id) as KanbanCardRow | undefined) ?? null;
    if (!card && !session.pr_base_branch?.trim()) return null;
    try {
      return await resolveFinalizeBaseBranchForCard({
        card,
        session,
        worktreePath: session.worktree_path,
        getEpic: (epicId) => stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
      });
    } catch {
      // Base resolution is best-effort — fall back to repo default.
      return null;
    }
  }

  /**
   * Where a session's Changes pane reads from. A worktree session diffs its
   * worktree against the PR base branch. A session that edits a local folder
   * in place has no worktree, so it diffs the project folder against HEAD:
   * only uncommitted work shows, never the user's own earlier commits. A
   * desktop-run session on this desktop server keeps no `worktree_path`, but
   * works in its own runner worktree: that diffs against the PR base too, and
   * never falls back to the project folder.
   */
  type ChangesTarget =
    | { kind: 'worktree'; io: SessionWorktreeIo; baseBranch: string | null }
    | { kind: 'in-place'; io: SessionWorktreeIo }
    | { kind: 'none' };

  async function resolveChangesTarget(session: SessionRow): Promise<ChangesTarget> {
    const runner = deps.resolveDesktopRunnerChanges?.(session.id);
    if (runner) {
      return runner.io
        ? { kind: 'worktree', io: runner.io, baseBranch: runner.baseBranch }
        : { kind: 'none' };
    }
    if (session.worktree_path) {
      const io = await sessionWorktreeIo(session);
      if (!io) return { kind: 'none' };
      return { kind: 'worktree', io, baseBranch: await resolveSessionDiffBase(session) };
    }
    const project = findAgent(session.agent_id)?.project ?? null;
    if (project?.cwd && sessionWorksInPlace(project, session)) {
      return { kind: 'in-place', io: new HostWorktreeIo(project.cwd) };
    }
    return { kind: 'none' };
  }

  /**
   * One browser Code view op for a session: on the machine that runs it when
   * it is desktop-run (never against a Hub path), otherwise on the Hub's
   * worktree or in-place folder.
   */
  async function serveCodeFiles(req: Request, res: Response, request: CodeFilesOpRequest) {
    const id = req.params.sessionId as string;
    if (!userOwnsSession(req as AuthenticatedRequest, id)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const session = stmts.getSession.get(id) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    try {
      const reply = await codeFilesReply(session, request);
      if (reply.status === 200 && request.op === 'write') noteBrowserSave(session.id);
      return res.status(reply.status).json(reply.body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return res.status(500).json({ error: CODE_FILES_FAILURE[request.op], message: msg });
    }
  }

  async function codeFilesReply(
    session: SessionRow,
    request: CodeFilesOpRequest,
  ): Promise<CodeFilesReply> {
    const runner = desktopRunnerTarget(session);
    if (runner) {
      const owner = getSessionOwner(session.id);
      const projectId = findAgent(session.agent_id)?.project?.id ?? null;
      if (!owner || !projectId) {
        return { status: 404, body: { error: 'Session has no worktree' } };
      }
      return await desktopRunnerRegistry.requestCodeFiles(owner, runner.machineId, {
        sessionId: session.id,
        remoteProjectId: projectId,
        baseBranch: resolveSessionPrBaseBranch(stmts, session),
        ...request,
      });
    }
    const target = await resolveChangesTarget(session);
    if (target.kind === 'none') {
      if (request.op === 'changes') {
        return {
          status: 200,
          body: {
            diffBase: 'branch',
            notGitRepo: false,
            baseBranch: null,
            baseSha: null,
            headSha: null,
            branch: session.worktree_branch ?? null,
            dirty: false,
            files: [],
            truncated: false,
            scope: request.committed ? 'committed' : 'all',
          },
        };
      }
      return { status: 404, body: { error: 'Session has no worktree' } };
    }
    // Any running session in the same folder, not only this one: in-place
    // sessions share their project folder.
    const folder = target.io.hostPath;
    const writerActive = (): ActiveWriter | null => {
      // A move checks, pushes and then removes this checkout: a save now
      // would not move with the session.
      if (sessionMoveInFlight(session.id)) return 'session_move';
      // A desktop-run turn's own folder is not what `sessionWorkFolder` names.
      if (activeProcesses.has(session.id)) return 'agent';
      if (
        folderHasActiveWriter(
          folder,
          [...activeProcesses.keys()].map((id) => {
            const running = stmts.getSession.get(id) as SessionRow | undefined;
            return running && !desktopRunnerTarget(running)
              ? sessionWorkFolder(running, findAgent(running.agent_id)?.project)
              : null;
          }),
        )
      ) {
        return 'agent';
      }
      const shells = deps.getBackgroundShellRuntime?.()?.listRunningAgentShells?.() ?? [];
      return folderHasRunningShell(folder, shells) ? 'background_shell' : null;
    };
    return await runCodeFilesOp(
      target.kind === 'worktree'
        ? { io: target.io, mode: 'branch', baseBranch: target.baseBranch, writerActive }
        : { io: target.io, mode: 'working-tree', baseBranch: null, writerActive },
      request,
    );
  }

  /** A browser save is a code change: stamp it and tell open pages to reload Changes. */
  function noteBrowserSave(sessionId: string) {
    const at = new Date().toISOString();
    try {
      stmts.updateSessionCodeChangedAt?.run(at, sessionId);
    } catch {
      // The stamp only feeds badges; the save itself succeeded.
    }
    deps.broadcast({ type: 'code_changed', sessionId, codeChangedAt: at });
  }

  const queryText = (value: unknown): string | null => (typeof value === 'string' ? value : null);

  router.get('/api/sessions/:sessionId/changes', (req: Request, res: Response) => {
    const scope = req.query.scope;
    if (scope !== undefined && scope !== 'all' && scope !== 'committed') {
      return res.status(400).json({ error: 'scope must be all or committed' });
    }
    return serveCodeFiles(
      req,
      res,
      scope === 'committed' ? { op: 'changes', committed: true } : { op: 'changes' },
    );
  });

  router.get('/api/sessions/:sessionId/changes/diff', (req: Request, res: Response) => {
    const file = queryText(req.query.file);
    if (!file) return res.status(400).json({ error: 'file query parameter is required' });
    // Reject absolute / out-of-folder paths up front: `git diff --no-index`
    // would otherwise be a file-read oracle.
    if (!resolveWorktreeRelativePath(file)) {
      return res.status(400).json({ error: 'invalid file path' });
    }
    return serveCodeFiles(req, res, { op: 'diff', path: file });
  });

  router.get('/api/sessions/:sessionId/changes/commits', (req: Request, res: Response) =>
    serveCodeFiles(req, res, { op: 'commits' }),
  );

  router.get('/api/sessions/:sessionId/changes/commits/:sha', (req: Request, res: Response) => {
    const sha = parseCommitSha(req.params.sha);
    if (!sha) return res.status(400).json({ error: 'sha must be a full commit SHA' });
    return serveCodeFiles(req, res, { op: 'commit', sha });
  });

  router.get(
    '/api/sessions/:sessionId/changes/commits/:sha/diff',
    (req: Request, res: Response) => {
      const file = queryText(req.query.file);
      if (!file) return res.status(400).json({ error: 'file query parameter is required' });
      if (!resolveWorktreeRelativePath(file)) {
        return res.status(400).json({ error: 'invalid file path' });
      }
      const sha = parseCommitSha(req.params.sha);
      if (!sha) return res.status(400).json({ error: 'sha must be a full commit SHA' });
      return serveCodeFiles(req, res, { op: 'commit-diff', sha, path: file });
    },
  );

  // The browser Code view's All files tree and single-file editor.
  router.get('/api/sessions/:sessionId/files', (req: Request, res: Response) =>
    serveCodeFiles(req, res, { op: 'list', path: queryText(req.query.path) }),
  );

  router.get('/api/sessions/:sessionId/file', (req: Request, res: Response) => {
    const file = queryText(req.query.path);
    if (!file) return res.status(400).json({ error: 'path query parameter is required' });
    return serveCodeFiles(req, res, { op: 'read', path: file });
  });

  router.put('/api/sessions/:sessionId/file', (req: Request, res: Response) => {
    const parsed = SessionFileWriteBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    }
    return serveCodeFiles(req, res, { op: 'write', ...parsed.data });
  });

  router.get('/api/messages/:messageId/events', (req: Request, res: Response) => {
    // Resolve the parent session and gate by ownership — events leak the
    // full tool-use stream of someone else's chat otherwise.
    const message = stmts.getMessageById.get(req.params.messageId) as MessageRow | undefined;
    if (!message || !userOwnsSession(req as AuthenticatedRequest, message.session_id)) {
      return res.status(404).json({ error: 'Message not found' });
    }
    const rows = stmts.getSessionEvents.all('message', req.params.messageId) as SessionEventRow[];
    const events = rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      timestamp: r.timestamp,
      event_type: r.event_type,
      event: safeParse(r.payload),
    }));
    res.json(events);
  });

  type BulkArchiveScope = 'all' | 'pushed' | 'merged';

  /** The sessions a bulk archive of `scope` would take, in the order it takes them. */
  function selectBulkArchiveSessions(req: Request, scope: BulkArchiveScope): SessionRow[] {
    return (stmts.getAllSessionsByAgent.all(req.params.agentId) as SessionRow[]).filter((s) => {
      if (!userOwnsSession(req as AuthenticatedRequest, s.id) || s.deleted_at) return false;
      if (scope === 'all') return true;
      if (activeProcesses.has(s.id)) return false;
      return computeSessionState(stmts, s.id) === scope;
    });
  }

  // Aggregate of `epic-close-impact` over what a bulk archive would take.
  router.get('/api/agents/:agentId/sessions/epic-close-impact', (req: Request, res: Response) => {
    const raw = String(req.query.scope ?? 'all');
    if (raw !== 'all' && raw !== 'pushed' && raw !== 'merged') {
      return res.status(400).json({ error: 'scope must be one of: all, pushed, merged' });
    }
    const epics: Array<{ id: string; name: string }> = [];
    const runningWorkers: ReturnType<typeof epicCloseImpact>['runningWorkers'] = [];
    for (const session of selectBulkArchiveSessions(req, raw)) {
      const impact = epicCloseImpact(stmts, session.id, (id) => activeProcesses.has(id));
      if (!impact.epic) continue;
      epics.push(impact.epic);
      runningWorkers.push(...impact.runningWorkers);
    }
    res.json({ epics, runningWorkers, runningWorkerCount: runningWorkers.length });
  });

  router.delete('/api/agents/:agentId/sessions', async (req: Request, res: Response) => {
    const sessions = selectBulkArchiveSessions(req, 'all');
    const archivedIds: string[] = [];
    let failed = 0;
    for (const session of sessions) {
      const proc = activeProcesses.get(session.id);
      if (proc) {
        try {
          markSessionTermination(session.id, 'session_deleted');
          console.info(`[sessions] session_deleted: sending SIGTERM session=${session.id}`);
          proc.kill('SIGTERM');
        } catch {
          /* best-effort */
        }
        activeProcesses.delete(session.id);
      }
      closeBrowserBestEffort(session.id);
      // Same fail-closed contract as single-session archive: never hide the
      // row while a session workload may still be running.
      try {
        await teardownSessionRuntime(session.id);
      } catch (err: unknown) {
        failed++;
        console.error(
          `[sessions] refuse bulk archive; runtime teardown failed (${session.id}):`,
          err instanceof Error ? err.message : String(err),
        );
        continue;
      }
      closeManagedEpicBestEffort(session.id);
      syncSessionCardBestEffort(session.id, 'closed');
      stmts.softDeleteSession.run(session.id);
      queueDesktopWorktreeCleanup(session, 'archived');
      closeSidebarsBestEffort(session.id);
      archivedIds.push(session.id);
      try {
        deps.broadcast({ type: 'session_deleted', sessionId: session.id });
      } catch {
        /* best-effort */
      }
    }
    const archived = archivedIds.length;
    // Partial failure is not ok — clients must not optimistically drop sessions
    // that stayed live. `archivedIds` is the authoritative removed set.
    res.status(failed > 0 && archived === 0 ? 500 : 200).json({
      ok: failed === 0,
      archived,
      deleted: archived,
      failed,
      archivedIds,
    });
  });

  // Bulk soft-delete (archive) only the sessions whose resolved lifecycle state
  // is `pushed` — i.e. Finalize pushed the branch but the work has not merged
  // yet. Everything else (working / waiting / in-flight Finalize phases /
  // merged) is left untouched. A session with an active CLI process can never
  // resolve to `pushed` (live activity outranks the settled push state), but we
  // keep the explicit guard as defence-in-depth so a racing process is never
  // archived out from under itself.
  router.delete('/api/agents/:agentId/sessions/pushed', async (req: Request, res: Response) => {
    const sessions = selectBulkArchiveSessions(req, 'pushed');
    const archivedIds: string[] = [];
    let failed = 0;
    for (const session of sessions) {
      // Re-check: a session can start a turn while earlier ones tear down.
      if (activeProcesses.has(session.id)) continue;
      if (computeSessionState(stmts, session.id) !== 'pushed') continue;
      closeBrowserBestEffort(session.id);
      try {
        await teardownSessionRuntime(session.id);
      } catch (err: unknown) {
        failed++;
        console.error(
          `[sessions] refuse bulk archive (pushed); runtime teardown failed (${session.id}):`,
          err instanceof Error ? err.message : String(err),
        );
        continue;
      }
      closeManagedEpicBestEffort(session.id);
      syncSessionCardBestEffort(session.id, 'closed');
      stmts.softDeleteSession.run(session.id);
      queueDesktopWorktreeCleanup(session, 'archived');
      closeSidebarsBestEffort(session.id);
      archivedIds.push(session.id);
      try {
        deps.broadcast({ type: 'session_deleted', sessionId: session.id });
      } catch {
        /* best-effort */
      }
    }
    const archived = archivedIds.length;
    res.status(failed > 0 && archived === 0 ? 500 : 200).json({
      ok: failed === 0,
      archived,
      deleted: archived,
      failed,
      archivedIds,
    });
  });

  // Bulk soft-delete (archive) only the sessions whose resolved lifecycle state
  // is `merged` — i.e. the work has landed on the default branch. With per-session
  // Merge Automatically as the default, sessions blow straight through the
  // transient `pushed` state into `merged`, so "Clear pushed" rarely matches the
  // shipped sessions cluttering the sidebar. This is the companion that reaps
  // them. Everything else (working / waiting / in-flight Finalize phases /
  // pushed-but-not-merged) is left untouched. A session with an active CLI
  // process can never resolve to `merged` (live activity outranks the settled
  // merged marker), but we keep the explicit guard as defence-in-depth so a
  // racing process is never archived out from under itself.
  router.delete('/api/agents/:agentId/sessions/merged', async (req: Request, res: Response) => {
    const sessions = selectBulkArchiveSessions(req, 'merged');
    const archivedIds: string[] = [];
    let failed = 0;
    for (const session of sessions) {
      // Re-check: a session can start a turn while earlier ones tear down.
      if (activeProcesses.has(session.id)) continue;
      if (computeSessionState(stmts, session.id) !== 'merged') continue;
      closeBrowserBestEffort(session.id);
      try {
        await teardownSessionRuntime(session.id);
      } catch (err: unknown) {
        failed++;
        console.error(
          `[sessions] refuse bulk archive (merged); runtime teardown failed (${session.id}):`,
          err instanceof Error ? err.message : String(err),
        );
        continue;
      }
      closeManagedEpicBestEffort(session.id);
      syncSessionCardBestEffort(session.id, 'closed');
      stmts.softDeleteSession.run(session.id);
      queueDesktopWorktreeCleanup(session, 'archived');
      closeSidebarsBestEffort(session.id);
      archivedIds.push(session.id);
      try {
        deps.broadcast({ type: 'session_deleted', sessionId: session.id });
      } catch {
        /* best-effort */
      }
    }
    const archived = archivedIds.length;
    res.status(failed > 0 && archived === 0 ? 500 : 200).json({
      ok: failed === 0,
      archived,
      deleted: archived,
      failed,
      archivedIds,
    });
  });

  // What archiving this session would stop: the epic it manages and the
  // workers on that epic with a turn in flight. Clients confirm with it.
  router.get('/api/sessions/:sessionId/epic-close-impact', (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const impact = epicCloseImpact(stmts, sessionId, (id) => activeProcesses.has(id));
    res.json({ ...impact, runningWorkerCount: impact.runningWorkers.length });
  });

  // Single-session DELETE is a *soft* delete (archive). The row is marked with
  // `deleted_at` so it disappears from the live sidebar but stays recoverable
  // via POST /api/sessions/:sessionId/restore for 24 hours. We deliberately
  // leave the worktree on disk so a restore can reattach the same checkout.
  // Bulk `DELETE /api/agents/:agentId/sessions[/pushed]` uses the same
  // soft-delete semantics. Hard removal (DB row + worktree) happens when the
  // agent or project is deleted, or when the hourly workspace-purge tick in
  // server/session-purge.ts drops rows past the 24-hour recovery window.
  router.delete('/api/sessions/:sessionId', async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });

    // Kill any in-flight CLI process so the archived session isn't still
    // streaming output into a hidden row.
    const proc = activeProcesses.get(sessionId);
    if (proc) {
      try {
        markSessionTermination(sessionId, 'session_deleted');
        console.info(`[sessions] session_deleted: sending SIGTERM session=${sessionId}`);
        proc.kill('SIGTERM');
      } catch {
        /* best-effort */
      }
      activeProcesses.delete(sessionId);
    }

    closeBrowserBestEffort(sessionId);
    try {
      // Soft archive: stop the env but keep the workspace disk for restore.
      await teardownSessionRuntime(sessionId);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[sessions] refuse archive; runtime teardown failed (${sessionId}):`, message);
      return res.status(500).json({
        error: `Failed to tear down session environment: ${message}`,
      });
    }

    closeManagedEpicBestEffort(sessionId);
    syncSessionCardBestEffort(sessionId, 'closed');
    const softDelete = () => stmts.softDeleteSession.run(sessionId);
    const archiveRelease = res.locals[ARCHIVED_SESSION_SOFT_DELETE] as
      | ArchivedSessionSoftDelete
      | undefined;
    if (archiveRelease) archiveRelease(softDelete);
    else softDelete();
    queueDesktopWorktreeCleanup(session, 'archived');
    closeSidebarsBestEffort(sessionId);

    // Broadcast `session_deleted` for cross-tab sync — the client treats
    // archive identically to a hard delete on the live list.
    try {
      deps.broadcast({ type: 'session_deleted', sessionId });
    } catch {
      /* best-effort */
    }

    res.json({ ok: true, archived: true });
  });

  // Archived (soft-deleted) sessions for a given agent within the 24-hour
  // recovery window, newest first. Powers the sidebar "Archived" section.
  router.get('/api/agents/:agentId/archived-sessions', (req: Request, res: Response) => {
    const rows = (stmts.getArchivedSessionsByAgent.all(req.params.agentId) as SessionRow[]).filter(
      (s) => userOwnsSession(req as AuthenticatedRequest, s.id),
    );
    res.json(rows.map((s) => enrichSessionForClient(s, stmts)));
  });

  // Restore a soft-deleted session. 404 when the row either doesn't exist or
  // isn't archived — the client uses the 404 to clear stale entries from the
  // Archived sidebar.
  router.post('/api/sessions/:sessionId/restore', (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const existing = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    if (!existing.deleted_at) {
      return res.status(409).json({ error: 'Session is not archived' });
    }

    // The desktop machine may be removing this session's worktree right now;
    // that cannot be called back, so wait for its answer.
    if (cancelDesktopWorktreeCleanupForRestore(sessionId) === 'in-flight') {
      return res.status(409).json({
        error: 'desktop_cleanup_in_progress',
        message: DESKTOP_CLEANUP_IN_FLIGHT_MESSAGE,
      });
    }
    stmts.restoreArchivedSession.run(sessionId);
    syncSessionCardBestEffort(sessionId, 'in-progress');
    const restored = stmts.getSession.get(sessionId) as SessionRow;
    const restoredWire = enrichSessionForClient(restored, stmts);

    try {
      deps.broadcast({ type: 'session_restored', sessionId, session: restoredWire });
    } catch {
      /* best-effort */
    }

    res.json(restoredWire);
  });

  /** 400 body when a desktop-run session may not take this mode change, else null. */
  const desktopModeRefusal = (
    session: SessionRow,
    project: Project | null | undefined,
    nextMode: string | undefined,
    askMode: boolean | undefined,
  ): { error: string; message: string } | null => {
    const target = desktopRunnerTarget(session);
    if (!target) return null;
    const owner = getSessionOwner(session.id);
    const runner = owner ? desktopRunnerRegistry.getRunner(owner, target.machineId) : null;
    const message = desktopRunModeChangeRefusal({
      existing: session,
      nextMode,
      askMode,
      workflowProject: isWorkflowProject(project),
      runnerSupportsTurnAccess: runner ? !!runner.capabilities?.includes('turn-access') : null,
      runnerSupportsTurnMode: runner ? !!runner.capabilities?.includes('turn-mode') : null,
    });
    return message ? { error: 'desktop_run_session', message } : null;
  };

  /**
   * A turn runs with the prompt, skills and tool rules of the mode it started
   * in. Switching mode mid-run would leave it acting under the old rules, so a
   * real mode change stops the run (and any ReAct chain or queued messages)
   * the same way the Stop button does. The next turn reads the new mode.
   */
  function stopRunOnModeChange(sessionId: string, before: SessionRow, after: SessionRow): void {
    if (!sessionModeChanged(before, after)) return;
    if (deps.handleCancel) {
      deps.handleCancel(sessionId, 'mode_change');
      return;
    }
    cancelSessionChatRun({ sessionId, activeProcesses, reason: 'mode_change' });
    holdQueuedMessagesOnStop({ stmts, broadcast, sessionId });
  }

  router.patch('/api/sessions/:sessionId', async (req: Request, res: Response) => {
    const parsed = parseBody(PatchSessionRequestSchema, req, res);
    if (!parsed) return;
    const sessionId = String(req.params.sessionId);
    const existing = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    const sessionProject = findAgent(existing.agent_id)?.project ?? null;

    if (parsed.acceptance_case_approval !== undefined && isAgentCaller(req)) {
      return res.status(403).json({
        error: 'Only a person can choose who approves acceptance cases.',
        code: 'person_only',
      });
    }

    // Validate the design-mode precondition BEFORE any write so the whole patch
    // is atomic. The session-mode picker can change several axes at once (e.g.
    // entering Design from `merge` resets ask_mode + finalize_automation and
    // switches session_mode); applying them as separate calls risked a partial
    // commit where, say, ship intent was cleared but the mode switch then failed
    // its worktree check — leaving the user in chat with their merge/push intent
    // silently dropped. Rejecting the entire request here, then applying every
    // field in one transaction below, makes it all-or-nothing.
    let nextMode: SessionMode | undefined;
    if (parsed.session_mode !== undefined) {
      nextMode = normalizeSessionMode(parsed.session_mode);
      if (nextMode === 'design' && !sessionCanUseDesignMode(existing, sessionProject)) {
        return res.status(400).json({
          error: 'design_mode_requires_worktree',
          message:
            'Design mode requires a session with an isolated worktree (dev projects) or a ' +
            'workflow (no-code) project. This session has neither, so design artifacts cannot ' +
            'be produced.',
        });
      }
      // Skill Builder is a dev-agent mode: chat.ts prepends a dev coach prompt
      // and force-loads skill-authoring skills, so flipping a docs / reviewer /
      // legacy skill-builder helper session into it would apply the wrong
      // prompt + role. Enforce eligibility on EVERY generic mode update, not
      // just the dedicated entry points.
      const ownAgent = findAgent(existing.agent_id)?.agent;
      const qaGuard =
        validateQaSessionMode(ownAgent, nextMode) ?? productAgentModeRefusal(ownAgent, nextMode);
      if (qaGuard) return res.status(400).json(qaGuard);
      if (
        nextMode === 'skill-builder' &&
        !isSkillBuilderEligibleAgent(findAgent(existing.agent_id)?.agent)
      ) {
        return res.status(400).json({
          error: 'skill_builder_requires_dev_agent',
          message:
            "Skill Builder mode is only available on a dev agent — this session's agent " +
            'is a helper (docs / reviewer / skill-builder) and is not eligible.',
        });
      }
      const modeGuard = validateSessionModeForProject(sessionProject, nextMode);
      if (modeGuard) return res.status(400).json(modeGuard);
    }

    // A desktop-run session takes the modes where the owner still types every
    // turn. The automation level is allowed too: it applies once Finalize
    // hands the session off to the Hub, and never starts that hand-off itself.
    const desktopRefusal = desktopModeRefusal(existing, sessionProject, nextMode, parsed.ask_mode);
    if (desktopRefusal) return res.status(400).json(desktopRefusal);

    if (parsed.finalize_automation !== undefined) {
      const automationGuard = validateFinalizeAutomationForProject(
        sessionProject,
        parsed.finalize_automation,
      );
      if (automationGuard) return res.status(400).json(automationGuard);
    }

    if (parsed.ask_mode === true && nextMode === undefined) {
      nextMode = 'consult';
      const modeGuard = validateSessionModeForProject(sessionProject, nextMode);
      if (modeGuard) return res.status(400).json(modeGuard);
    }

    const finalMode = nextMode ?? normalizeSessionMode(existing.session_mode);
    const finalAskMode = parsed.ask_mode !== undefined ? 0 : Number(existing.ask_mode ?? 0);
    const finalModeBlocksFinalize =
      !isShippingCompatibleSessionMode(finalMode) || finalAskMode !== 0;
    if (
      finalModeBlocksFinalize &&
      parsed.finalize_automation !== undefined &&
      parsed.finalize_automation !== 'manual'
    ) {
      return res.status(400).json({
        error: 'finalize_not_allowed_in_session_mode',
        message:
          'Finalize automation must be manual when a session is in Consult, Scoping, Design, Skill Builder, or legacy Ask mode.',
      });
    }

    const enteringNonShippingMode =
      nextMode !== undefined && !isShippingCompatibleSessionMode(nextMode);
    const shouldClearFinalizeAutomation =
      enteringNonShippingMode && parsed.finalize_automation === undefined;
    const shouldClearAskMode = enteringNonShippingMode;

    // Last check before any write: an agent key taking the level to Push or
    // Auto Merge spends the owner's approval here.
    const approvalRefusal = takeLevelApproval(req, {
      kind: 'set_level',
      level: parsed.finalize_automation,
      sessionId,
    });
    if (approvalRefusal) return res.status(approvalRefusal.status).json(approvalRefusal.body);

    const persistPatch = getDb().transaction(() => {
      if (parsed.name) {
        stmts.updateSessionName.run(parsed.name, sessionId);
      }
      if (parsed.pinned !== undefined) {
        stmts.setSessionPinned.run(parsed.pinned ? 1 : 0, sessionId);
      }
      if (parsed.max_turns !== undefined) {
        stmts.updateSessionMaxTurns.run(parsed.max_turns, sessionId);
      }
      if (parsed.acceptance_case_approval !== undefined) {
        stmts.updateSessionAcceptanceCaseApproval.run(parsed.acceptance_case_approval, sessionId);
      }
      if (parsed.finalize_automation !== undefined) {
        // Persist the chosen level only. Changing the dropdown must NOT start a
        // Finalize run on its own — the level is honored at the next turn end
        // (maybeAutoStartFinalizeForSession, via auto-git.ts on the Hub and
        // chat.ts for a turn on the owner's machine). Who set it decides
        // whether automation may run Finalize on that machine.
        stmts.updateSessionFinalizeAutomation.run(parsed.finalize_automation, sessionId);
        stmts.setSessionFinalizeAutomationSetBy.run(
          (req as AuthenticatedRequest).authUserId ?? null,
          sessionId,
        );
      } else if (shouldClearFinalizeAutomation) {
        stmts.updateSessionFinalizeAutomation.run('manual', sessionId);
      }
      if (parsed.ask_mode !== undefined || shouldClearAskMode) {
        stmts.updateSessionAskMode.run(0, sessionId);
      }
      if (nextMode !== undefined) {
        stmts.updateSessionMode.run(nextMode, sessionId);
        stmts.setSessionModeSetBy.run((req as AuthenticatedRequest).authUserId ?? null, sessionId);
      }
    });
    persistPatch();

    const session = stmts.getSession.get(sessionId) as SessionRow;
    stopRunOnModeChange(sessionId, existing, session);
    pushParkedRunAfterLevelRaise(sessionId, parsed.finalize_automation);
    if (parsed.acceptance_case_approval !== undefined) void reviewSessionCaseHold(sessionId);
    const enriched = enrichSessionWithAgents(
      session,
      stmts,
      getEnrichedAgent,
      sessionProject,
      config,
    );
    deps.broadcast({ type: 'session-updated', session: enriched });
    res.json(enriched);
  });

  /**
   * Picking Push / Auto Merge does not start a run, but a full run already
   * parked at ready_to_push has passed review and checks, so it is pushed now. Otherwise
   * the run, validated under a lower level, would sit until someone pressed
   * Push by hand: auto-push only fires when a run first parks.
   */
  function pushParkedRunAfterLevelRaise(sessionId: string, level: string | undefined): void {
    if (level === undefined || !shouldAutoPushAfterReady(parseFinalizeAutomation(level))) return;
    const latest = stmts.getLatestFinalizeRunForSession.get(sessionId) as
      | FinalizeRunRow
      | undefined;
    // A checks-only or review-only run parks at ready_to_push after one phase;
    // only a full run has passed both gates.
    if (latest?.status !== 'ready_to_push' || latest.mode !== 'full') return;
    void maybeAutoPushReadyFinalizeRun({ sessionId, runId: latest.id }).catch((err: unknown) => {
      console.warn(
        `[sessions] auto-push after level change failed session=${sessionId} run=${latest.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }

  /**
   * Link (or unlink) a Design Studio design to this session. When linked, the
   * web client renders the design's live canvas in a preview pane beside the
   * chat so the user can iterate on the mockup with the agent before
   * implementation. `designId: null` clears the link.
   *
   * The design must exist in the caller's active org (org scoping flows
   * through `getDesign`). The link is stored as a plain id, not a FK — if the
   * design is later deleted the stale id is tolerated and ignored at render.
   */
  router.put('/api/sessions/:sessionId/linked-design', (req: Request, res: Response) => {
    const parsed = parseBody(PutSessionLinkedDesignRequestSchema, req, res);
    if (!parsed) return;
    const sessionId = req.params.sessionId as string;
    const existing = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const designId = parsed.designId ?? null;
    if (designId !== null) {
      const design = getDesign(designId, findProject, getActiveOrgId());
      if (!design) return res.status(404).json({ error: 'Design not found' });
    }

    stmts.updateSessionLinkedDesign.run(designId, sessionId);
    const updated = stmts.getSession.get(sessionId) as SessionRow;
    const enriched = enrichSessionForClient(updated, stmts);
    deps.broadcast({ type: 'session-updated', session: enriched });
    res.json(enriched);
  });

  /**
   * Choose (or clear) the existing remote branch this session's worktree is
   * checked out onto — the general form of the resolve-PR head-branch
   * mechanism, surfaced as the session Branch picker. `branch: null` clears the
   * choice and reverts to the default fresh `agent-hub/<agent>/session-<id>`
   * branch.
   *
   * Before provisioning, this records the branch for the initial clone. After
   * provisioning, a clean and idle session may switch to another existing
   * non-default branch. Once code changes, an active turn, or Finalize exists,
   * the branch is locked because Finalize keys off the recorded branch.
   */
  router.put(
    '/api/sessions/:sessionId/worktree-branch',
    requireRole('User'),
    async (req: Request, res: Response) => {
      const parsed = parseBody(PutSessionWorktreeBranchRequestSchema, req, res);
      if (!parsed) return;
      const sessionId = req.params.sessionId as string;
      const existing = stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (!existing) return res.status(404).json({ error: 'Session not found' });
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      if (!sessionUsesWorktree(existing)) {
        return res.status(400).json({ error: 'Session does not use a worktree' });
      }
      // Its worktree is on its machine; a saved choice would never be applied.
      if (isDesktopRunSession(existing)) {
        return res.status(409).json({
          error:
            'This session runs on its machine. Switch branches there (git switch in its terminal); the session follows the checked-out branch.',
        });
      }
      const branch = parsed.branch ?? null;
      if (!tryAcquireSessionWorktreeLock(sessionId, 'branch-switch')) {
        return res
          .status(409)
          .json({ error: 'The session is already starting or switching a turn' });
      }
      let releaseReservation: (() => void) | null = null;
      try {
        const current = stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (!current) return res.status(404).json({ error: 'Session not found' });
        if (!sessionUsesWorktree(current)) {
          return res.status(400).json({ error: 'Session does not use a worktree' });
        }
        if (!current.worktree_path) {
          // Refused up front when another session owns it; provisioning claims
          // it for real when the worktree is first put on the branch.
          const heldBy = branch ? sessionHoldingBranch(stmts, sessionId, branch) : null;
          if (heldBy) {
            return res.status(409).json({
              error: `Branch '${branch}' belongs to another session (${heldBy.slice(0, 8)})`,
              heldBySessionId: heldBy,
            });
          }
          stmts.setSessionWorktreeCheckoutBranch.run(branch, sessionId);
        } else {
          if (!branch) {
            return res.status(409).json({
              error: 'Worktree already provisioned; choose an existing branch to switch it',
            });
          }
          // The effective PR base can come from the card or epic as well as
          // the session's own target; Finalize never pushes any of them.
          const effectiveBase = await resolveSessionEffectiveBase(stmts, current);
          if (current.pr_base_branch?.trim() === branch || effectiveBase === branch) {
            return res.status(409).json({
              error: `'${branch}' is this session's target branch; Finalize never pushes it`,
            });
          }
          // Checked and reserved in one synchronous step, and held until the
          // branch is recorded below, so a second session cannot take the same
          // branch while this switch awaits git.
          const reservation = reserveBranch(stmts, sessionId, branch);
          if (!reservation.ok) {
            return res.status(409).json({
              error: `Branch '${branch}' belongs to another session (${reservation.heldBy.slice(0, 8)})`,
              heldBySessionId: reservation.heldBy,
            });
          }
          releaseReservation = reservation.release;
          const activeTask = stmts.getActiveTask.get(sessionId) as
            | { status?: string | null }
            | undefined;
          if (
            sessionWorkInProgress(
              sessionId,
              activeProcesses,
              activeTask as ActiveTaskRow | undefined,
            ) ||
            activeTask?.status === 'running'
          ) {
            // A turn's tail (auto-commit, installs, sibling rebase) still works
            // in the checkout after the agent exits.
            return res
              .status(409)
              .json({ error: 'Cannot switch branches while the session is active' });
          }
          const activeFinalizeRuns = stmts.getActiveFinalizeRuns.all() as Array<{
            session_id?: string | null;
          }>;
          const hasFinalizeRun = activeFinalizeRuns.some((run) => run.session_id === sessionId);
          if (hasFinalizeRun) {
            return res
              .status(409)
              .json({ error: 'Cannot switch branches while Finalize is active' });
          }
          if (!deps.switchSessionWorkspaceBranch) {
            return res.status(503).json({ error: 'Workspace branch switching is not available' });
          }

          let changes;
          try {
            const io = await sessionWorktreeIo(current);
            if (!io) throw new Error('Session has no worktree');
            changes = await checkWorktreeChanges(io);
          } catch (err: unknown) {
            return res.status(409).json({
              error: 'Unable to verify that the session worktree is clean',
              message: err instanceof Error ? err.message : String(err),
            });
          }
          if (changes.hasUncommitted) {
            return res.status(409).json({
              error: 'The session worktree has uncommitted changes. Commit or discard them first.',
            });
          }

          const previous = changes.branch && changes.branch !== 'HEAD' ? changes.branch : null;
          const switched = await deps.switchSessionWorkspaceBranch(sessionId, branch);
          stmts.updateSessionWorktreePath.run(switched.worktreePath, switched.branch, sessionId);
          stmts.setSessionWorktreeCheckoutBranch.run(switched.branch, sessionId);
          if (previous && previous !== switched.branch) {
            const left =
              changes.hasUnpushed && changes.commitsAhead
                ? ` ${changes.commitsAhead} unpushed commit${changes.commitsAhead === 1 ? '' : 's'} stay on \`${previous}\`.`
                : '';
            postBranchSwitchNote(
              sessionId,
              `Switched this session to branch \`${switched.branch}\` (was \`${previous}\`). Finalize and push now ship \`${switched.branch}\`.${left}`,
              { stmts, broadcast: deps.broadcast },
            );
          }
        }
      } catch (err: unknown) {
        return res.status(409).json({
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        releaseReservation?.();
        releaseSessionWorktreeLock(sessionId, 'branch-switch');
        setImmediate(() => deps.drainSessionQueue?.(sessionId));
      }
      const updated = stmts.getSession.get(sessionId) as SessionRow;
      const enriched = enrichSessionForClient(updated, stmts);
      deps.broadcast({ type: 'session-updated', session: enriched });
      res.json(enriched);
    },
  );

  /**
   * PUT /api/sessions/:sessionId/target-branch — set (or clear) the session's
   * PR target branch. A provisioned worktree is rebased onto the new target;
   * when that conflicts (or the tree is dirty) the target still sticks and the
   * agent is handed the rebase in a follow-up turn.
   */
  router.put(
    '/api/sessions/:sessionId/target-branch',
    requireRole('User'),
    async (req: Request, res: Response) => {
      const parsed = parseBody(PutSessionTargetBranchRequestSchema, req, res);
      if (!parsed) return;
      const sessionId = req.params.sessionId as string;
      const existing = stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (!existing || !userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      if (!sessionUsesWorktree(existing)) {
        return res.status(400).json({ error: 'Session does not use a worktree' });
      }
      if (sessionIsLockedAfterFinalizePush(stmts, existing)) {
        return res
          .status(409)
          .json({ error: 'This session already pushed; its target branch is locked' });
      }
      const branch = parsed.branch ?? null;
      if (!tryAcquireSessionWorktreeLock(sessionId, 'target-branch')) {
        return res
          .status(409)
          .json({ error: 'The session is already starting or switching a turn' });
      }

      let retarget: SessionRetargetResult = { kind: 'unchanged', fromBranch: null, toBranch: null };
      let agentPrompt: string | null = null;
      try {
        const current = stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (!current) return res.status(404).json({ error: 'Session not found' });
        if (!current.worktree_path) {
          stmts.setSessionPrBaseBranch.run(branch, null, null, null, null, sessionId);
          retarget = { kind: 'stored', fromBranch: null, toBranch: branch };
        } else {
          const activeTask = stmts.getActiveTask.get(sessionId) as
            | { status?: string | null }
            | undefined;
          if (
            sessionWorkInProgress(
              sessionId,
              activeProcesses,
              activeTask as ActiveTaskRow | undefined,
            ) ||
            activeTask?.status === 'running'
          ) {
            return res
              .status(409)
              .json({ error: 'Cannot change the target branch while the session is active' });
          }
          const activeFinalizeRuns = stmts.getActiveFinalizeRuns.all() as Array<{
            session_id?: string | null;
          }>;
          if (activeFinalizeRuns.some((run) => run.session_id === sessionId)) {
            return res
              .status(409)
              .json({ error: 'Cannot change the target branch while Finalize is active' });
          }

          const card =
            (stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined) ?? null;
          const getEpic = (epicId: string) =>
            stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
          const worktreePath = current.worktree_path;
          const [effectiveTarget, toBranch] = await Promise.all([
            resolveFinalizeBaseBranchForCard({ card, session: current, worktreePath, getEpic }),
            resolveFinalizeBaseBranchForCard({
              card,
              session: { pr_base_branch: branch },
              worktreePath,
              getEpic,
            }),
          ]);
          const io = await sessionWorktreeIo(current);
          if (!io) return res.status(409).json({ error: 'Session has no worktree' });
          const { plan, pendingFinished } = await planRetarget(io, {
            effectiveTarget,
            toBranch,
            pending: current.pr_base_pending_from
              ? {
                  fromBranch: current.pr_base_pending_from,
                  targetSha: current.pr_base_pending_to_sha ?? null,
                  forkSha: current.pr_base_pending_fork_sha ?? null,
                  headSha: current.pr_base_pending_head_sha ?? null,
                }
              : null,
          });
          if (plan.kind === 'refuse') {
            return res.status(plan.status).json({ error: plan.error });
          }
          if (pendingFinished) stmts.clearSessionPendingRetarget.run(sessionId);
          const fromBranch = plan.fromBranch;
          if (plan.kind === 'unchanged') {
            stmts.setSessionPrBaseBranch.run(branch, null, null, null, null, sessionId);
            retarget = { kind: 'unchanged', fromBranch, toBranch };
          } else {
            const outcome = await retargetSessionWorktree(io, {
              fromBranch,
              toBranch,
              recorded: plan.recorded,
            });
            if (outcome.kind === 'busy') {
              return res.status(409).json({
                error: `Cannot change the target branch: ${outcome.reason}`,
              });
            }
            if (outcome.kind === 'error') {
              return res.status(502).json({
                error: `Could not rebase onto ${toBranch}`,
                message: outcome.message,
              });
            }
            // Only a verified rewrite clears the old base; every other outcome keeps it.
            const stillPending = outcome.kind !== 'rebased' && outcome.kind !== 'noop';
            stmts.setSessionPrBaseBranch.run(
              branch,
              stillPending ? fromBranch : null,
              stillPending && 'targetSha' in outcome ? outcome.targetSha : null,
              stillPending && 'forkSha' in outcome ? outcome.forkSha : null,
              stillPending && 'headSha' in outcome ? outcome.headSha : null,
              sessionId,
            );
            if (outcome.kind === 'noop') {
              retarget = { kind: 'unchanged', fromBranch, toBranch };
            } else if (outcome.kind === 'rebased') {
              retarget = {
                kind: 'rebased',
                fromBranch,
                toBranch,
                commits: outcome.commits,
                ...(outcome.flattened ? { flattened: outcome.flattened } : {}),
              };
              persistRetargetNotice(
                sessionId,
                outcome.flattened
                  ? `Target branch changed to \`${toBranch}\`. The session history had ${outcome.flattened.mergeCount} merge commit(s), so it was combined into one commit with the same content and rebased from \`${fromBranch}\`. The original history is kept at \`${outcome.flattened.backupRef}\`.`
                  : `Target branch changed to \`${toBranch}\`. Rebased ${outcome.commits} session commit(s) from \`${fromBranch}\`.`,
                retarget,
              );
            } else {
              const canDispatch = Number(current.ask_mode ?? 0) === 0;
              retarget = {
                kind: outcome.kind,
                fromBranch,
                toBranch,
                ...(outcome.kind === 'conflict'
                  ? { commits: outcome.commits, files: outcome.files }
                  : {}),
                ...(outcome.kind === 'unsafe'
                  ? { commits: outcome.commits, reason: outcome.reason }
                  : {}),
                agentDispatched: canDispatch,
              };
              persistRetargetNotice(
                sessionId,
                outcome.kind === 'conflict'
                  ? `Target branch changed to \`${toBranch}\`. Rebasing from \`${fromBranch}\` conflicts in ${outcome.files.length} file(s)${canDispatch ? '; the agent is resolving them' : ''}.`
                  : outcome.kind === 'unsafe'
                    ? `Target branch changed to \`${toBranch}\`. Not rebased automatically: ${outcome.reason}${canDispatch ? '; the agent will move the commits' : ''}.`
                    : `Target branch changed to \`${toBranch}\`. The worktree has uncommitted changes, so it was not rebased${canDispatch ? '; the agent will commit and rebase' : ''}.`,
                retarget,
              );
              if (canDispatch) {
                agentPrompt = buildRetargetAgentPrompt({ fromBranch, toBranch, outcome });
              }
            }
          }
        }
      } catch (err: unknown) {
        return res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        releaseSessionWorktreeLock(sessionId, 'target-branch');
        setImmediate(() => deps.drainSessionQueue?.(sessionId));
      }

      const updated = stmts.getSession.get(sessionId) as SessionRow;
      const enriched = enrichSessionForClient(updated, stmts);
      deps.broadcast({ type: 'session-updated', session: enriched });
      res.json({ session: enriched, retarget });

      if (agentPrompt) {
        // Read off deps at call time so the hand-off is observable in tests.
        void deps
          .handleChat(null, {
            type: 'chat',
            agentId: updated.agent_id,
            sessionId,
            content: agentPrompt,
            _skipUserMessagePersist: true,
          })
          .catch((err: unknown) => {
            console.error(
              `[target-branch] rebase hand-off failed for session ${sessionId}:`,
              err instanceof Error ? err.message : String(err),
            );
          });
      }
    },
  );

  function persistRetargetNotice(
    sessionId: string,
    content: string,
    retarget: SessionRetargetResult,
  ): void {
    const msgId = uuidv4();
    const metadata = JSON.stringify({ kind: 'session_retarget', retarget });
    try {
      stmts.addMessage.run(
        msgId,
        sessionId,
        'system',
        content,
        null,
        null,
        null,
        metadata,
        null,
        null,
        null,
      );
      stmts.touchSession.run(sessionId);
      const inserted = stmts.getMessageById.get(msgId) as MessageRow | undefined;
      if (inserted) deps.broadcast({ type: 'message', message: inserted });
    } catch (err: unknown) {
      console.warn(
        '[target-branch] failed to persist notice:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  router.put('/api/sessions/:sessionId/linked-epic', (req: Request, res: Response) => {
    const epicId =
      req.body && typeof req.body === 'object' && 'epicId' in req.body
        ? ((req.body as { epicId?: string | null }).epicId ?? null)
        : null;
    const sessionId = req.params.sessionId as string;
    const existing = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    if (epicId !== null) {
      const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
      if (!epic) return res.status(404).json({ error: 'Epic not found' });
      // The epic must belong to the session's own project. Scoping-mode
      // prompt assembly later loads the linked epic/spec data straight from
      // `linked_epic_id`, so without this a user could attach a foreign
      // project's epic ID and pull that epic's scoping context into their
      // session. Resolve the project via the session's agent and require the
      // epic's board to match.
      const found = findAgent(existing.agent_id);
      const projectId = found?.project?.id ?? null;
      const board = projectId
        ? (stmts.getKanbanBoard.get(projectId) as KanbanBoardRow | undefined)
        : undefined;
      if (!board || epic.board_id !== board.id) {
        return res.status(404).json({ error: 'Epic not found' });
      }
    }

    stmts.updateSessionLinkedEpic.run(epicId, sessionId);
    const updated = stmts.getSession.get(sessionId) as SessionRow;
    const enriched = enrichSessionForClient(updated, stmts);
    deps.broadcast({ type: 'session-updated', session: enriched });
    res.json(enriched);
  });

  router.post('/api/sessions/:sessionId/agents', (req: Request, res: Response) => {
    const parsed = parseBody(AddSessionAgentRequestSchema, req, res);
    if (!parsed) return;
    const { agentId, model = null, engine: engineOverride = null } = parsed;
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const found = findAgent(agentId);
    if (!found) return res.status(404).json({ error: 'Agent not found' });
    const caller = resolveVisibilityCaller(req);
    if (!canViewProject(found.project, caller)) {
      return res.status(404).json({ error: 'Agent not found' });
    }
    if (found.agent?.role === 'reviewer') {
      return res.status(403).json({ error: 'Reviewer agents cannot join multi-agent sessions' });
    }
    if (isQaAgent(found.agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);
    const ownerUserId = session.owner_user_id ?? (req as AuthenticatedRequest).authUserId ?? null;
    const resolved = resolveEffectiveEngineAndModel(config, {
      agentId,
      agentEngine: found.agent.engine || 'claude-code',
      agentModel: found.agent.model ?? null,
      ownerUserId,
    });
    // An explicit override forces this participant's engine; otherwise validate
    // the model against the agent's resolved engine.
    const engine = engineOverride || resolved.engine;
    if (model) {
      const staticAllowed = config.engineValidModels[engine] || [];
      const allowed =
        engine === 'codex-cli'
          ? resolveSelectableCodexModels(
              staticAllowed,
              readCodexModelsCacheForUser(ownerUserId, config.dataDir),
            )
          : staticAllowed;
      if (!allowed.includes(model)) {
        return res.status(400).json({
          error: `Model "${model}" is not valid for engine "${engine}". Allowed: ${allowed.join(', ')}`,
        });
      }
    }
    stmts.addSessionAgent.run(
      uuidv4(),
      req.params.sessionId,
      agentId,
      model,
      engineOverride,
      req.params.sessionId,
    );
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    deps.broadcast({
      type: 'session-updated',
      session: enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config),
    });
    res.json(enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config));
  });

  router.delete('/api/sessions/:sessionId/agents/:participantId', (req: Request, res: Response) => {
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const result = stmts.removeSessionAgent.run(req.params.sessionId, req.params.participantId);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Session participant not found' });
    }
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    deps.broadcast({
      type: 'session-updated',
      session: enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config),
    });
    res.json(enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config));
  });

  router.put(
    '/api/sessions/:sessionId/agents/:participantId/model',
    (req: Request, res: Response) => {
      const parsed = parseBody(PutSessionAgentModelRequestSchema, req, res);
      if (!parsed) return;
      const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!session) return res.status(404).json({ error: 'Session not found' });
      const participant = (
        stmts.getSessionAgents.all(req.params.sessionId) as Array<{
          id: string;
          agent_id: string;
          engine: string | null;
        }>
      ).find((row) => row.id === req.params.participantId);
      if (!participant) return res.status(404).json({ error: 'Session participant not found' });
      const found = findAgent(participant.agent_id);
      if (!found) return res.status(404).json({ error: 'Agent not found' });
      const ownerUserId = session.owner_user_id ?? (req as AuthenticatedRequest).authUserId ?? null;
      const resolved = resolveEffectiveEngineAndModel(config, {
        agentId: participant.agent_id,
        agentEngine: found.agent.engine || 'claude-code',
        agentModel: found.agent.model ?? null,
        ownerUserId,
      });
      // Validate the model against this participant's effective engine — the
      // stored override wins over the agent's resolved engine.
      const engine = participant.engine?.trim() || resolved.engine;
      if (parsed.model) {
        const staticAllowed = config.engineValidModels[engine] || [];
        const allowed =
          engine === 'codex-cli'
            ? resolveSelectableCodexModels(
                staticAllowed,
                readCodexModelsCacheForUser(ownerUserId, config.dataDir),
              )
            : staticAllowed;
        if (!allowed.includes(parsed.model)) {
          return res.status(400).json({
            error: `Model "${parsed.model}" is not valid for engine "${engine}". Allowed: ${allowed.join(', ')}`,
          });
        }
      }
      stmts.updateSessionAgentModel.run(
        parsed.model,
        req.params.sessionId,
        req.params.participantId,
      );
      const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
      deps.broadcast({
        type: 'session-updated',
        session: enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config),
      });
      res.json(enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config));
    },
  );

  router.put(
    '/api/sessions/:sessionId/agents/:participantId/engine',
    (req: Request, res: Response) => {
      const parsed = parseBody(PutSessionAgentEngineRequestSchema, req, res);
      if (!parsed) return;
      const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!session) return res.status(404).json({ error: 'Session not found' });
      const participant = (
        stmts.getSessionAgents.all(req.params.sessionId) as Array<{ id: string }>
      ).find((row) => row.id === req.params.participantId);
      if (!participant) return res.status(404).json({ error: 'Session participant not found' });
      // Engine change resets the participant model (updateSessionAgentEngine
      // nulls it): a model valid for the prior engine rarely maps across.
      stmts.updateSessionAgentEngine.run(
        parsed.engine,
        req.params.sessionId,
        req.params.participantId,
      );
      const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
      deps.broadcast({
        type: 'session-updated',
        session: enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config),
      });
      res.json(enrichSessionWithAgents(updated, stmts, getEnrichedAgent, undefined, config));
    },
  );

  router.put('/api/sessions/:sessionId/engine', (req: Request, res: Response) => {
    const parsed = parseBody(PutSessionEngineRequestSchema, req, res);
    if (!parsed) return;
    const { engine } = parsed;
    const sessionId = req.params.sessionId as string;
    bumpSessionSelection(sessionId);
    // Load the session BEFORE updating the engine so we can check whether
    // the current model is still valid for the new engine. If not, reset
    // the model to the engine's default. Without this step, the session
    // ends up in a mixed state (e.g. engine=codex-cli, model=claude-opus-4-8)
    // and the next `PUT .../model` call — which the client fires right
    // after — 400s with "Model X is not valid for engine Y".
    const existing = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    const allowedForNewEngine = config.engineValidModels[engine] || [];
    getDb().transaction(() => {
      stmts.updateSessionEngine.run(engine, sessionId);
      stmts.updateSessionEngineSessionId.run(null, sessionId);
      // A person who picks an engine says it works again.
      const exhausted = parseExhaustedEngines(existing.failover_exhausted_engines);
      const cleared = clearExhaustedEngine(exhausted, engine);
      if (cleared !== exhausted) {
        stmts.updateSessionFailoverExhausted.run(serializeExhaustedEngines(cleared), sessionId);
      }
      if (!existing.model || !allowedForNewEngine.includes(existing.model)) {
        const af = existing.agent_id ? findAgent(existing.agent_id) : null;
        const agentModel = (af?.agent as { model?: string } | undefined)?.model ?? null;
        const ownerUid = getSessionOwner(sessionId);
        const fallbackModel = resolveEffectiveModel(config, engine, {
          agentModel,
          ownerUserId: ownerUid,
          agentId: existing.agent_id,
          projectMode: getProjectMode(af?.project),
        });
        stmts.updateSessionModel.run(fallbackModel, sessionId);
      }
    })();
    const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json(enrichSessionForClient(session, stmts));
  });

  router.put('/api/sessions/:sessionId/model', async (req: Request, res: Response) => {
    const parsed = parseBody(PutSessionModelRequestSchema, req, res);
    if (!parsed) return;
    const { model } = parsed;
    // Every selection counts, including one that re-picks the saved model.
    const generation = bumpSessionSelection(req.params.sessionId as string);
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const engine = session.engine || 'claude-code';
    const staticAllowed =
      config.engineValidModels[engine] || config.engineValidModels['claude-code'];
    // For codex-cli, overlay the capability-gated models the installed CLI
    // advertises so a save accepts whatever GET /api/config/models offered in the
    // picker (self-heals across a codex upgrade). Without this, a selectable
    // gpt-5.6-* was rejected here and the row silently stayed on the baseline,
    // making the UI "revert" on the next refresh. Read the capability cache from
    // the SESSION OWNER's codex home (availability is per-user), falling back to
    // the request user.
    let allowed: string[] = staticAllowed;
    if (engine === 'codex-cli') {
      const capUserId = session.owner_user_id ?? (req as AuthenticatedRequest).authUserId ?? null;
      const codexCache = readCodexModelsCacheForUser(capUserId, config.dataDir);
      allowed = resolveSelectableCodexModels(staticAllowed, codexCache);
    }
    if (!allowed.includes(model)) {
      return res.status(400).json({
        error: `Model "${model}" is not valid for engine "${engine}". Allowed: ${allowed.join(', ')}`,
      });
    }
    const modelChanged = session.model !== model;
    if (modelChanged) {
      // A desktop-run session's turns run on the owner's machine, whose CLI
      // version the Hub cannot read here; that machine checks its own CLI
      // before it spawns. Never judge it by the Hub's binary.
      const refusal = isDesktopRunSession(session)
        ? null
        : await checkModelCliSupport({ engine, model });
      if (refusal) {
        return res.status(409).json({
          error: refusal.message,
          code: 'cli_version_unsupported',
          installedVersion: refusal.installedVersion,
          requiredVersion: refusal.requiredVersion,
        });
      }
      // The probe can take seconds. Everything validated above is stale if a
      // newer selection arrived, or the engine changed by another path
      // (failover, the Hub assistant).
      if (sessionSelectionGeneration.get(req.params.sessionId as string) !== generation) {
        return res.status(409).json({
          error: 'A newer model or engine selection for this session replaced this one.',
          code: 'superseded',
        });
      }
      const current = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!current) return res.status(404).json({ error: 'Session not found' });
      if ((current.engine || 'claude-code') !== engine) {
        return res.status(409).json({
          error: `The session's engine changed to "${current.engine}" while this model change was checked. Pick a model for the new engine.`,
          code: 'engine_changed',
        });
      }
    }
    stmts.updateSessionModel.run(model, req.params.sessionId);
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    const enriched = enrichSessionForClient(updated, stmts);
    broadcast({ type: 'session-updated', session: enriched });
    const task = stmts.getActiveTask.get(session.id) as ActiveTaskRow | undefined;
    if (modelChanged && isSessionChatBusy(session.id, activeProcesses, task)) {
      // The interrupt queue preserves pending messages and starts Continue only
      // after the current turn exits, reading the newly persisted model.
      try {
        await handleChat(null, {
          type: 'chat',
          sessionId: session.id,
          agentId: session.agent_id,
          content: 'Continue',
          interrupt: true,
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[sessions] model-change handleChat rejected for ${session.id}: ${message}`);
      }
    }
    res.json(enriched);
  });

  // NOTE: `PUT /api/sessions/:sessionId/worktree` was removed when Agent
  // Hub locked to worktree-only sessions. The `use_worktree` column is
  // kept on the row for legacy data + internal callers but is no longer
  // user-toggleable.

  /**
   * Stop the session's running turn: the REST form of the chat socket's
   * `cancel` frame (the Stop button), for callers with no socket such as the
   * Server Agent's `sessions.sh cancel`. Same handler, same owner gate (the
   * `/api/sessions/:sessionId` prefix gate), same effects: SIGTERM the CLI,
   * cancel the ReAct chain, release parked approvals, clear the queue.
   * Idempotent: an idle session answers `wasRunning: false`.
   */
  router.post('/api/sessions/:sessionId/cancel', (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session || session.deleted_at) return res.status(404).json({ error: 'Session not found' });
    if (!deps.handleCancel) {
      return res.status(503).json({ error: 'cancel_unavailable', message: 'Stop is not wired.' });
    }
    const wasRunning = activeProcesses.has(sessionId);
    deps.handleCancel(sessionId);
    return res.json({ ok: true, sessionId, wasRunning });
  });

  router.put('/api/sessions/:sessionId/ask-mode', (req: Request, res: Response) => {
    const parsed = parseBody(ToggleEnabledRequestSchema, req, res);
    if (!parsed) return;
    const { enabled } = parsed;
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const sessionProject = findAgent(session.agent_id)?.project ?? null;
    const targetMode = enabled ? 'consult' : isWorkflowProject(sessionProject) ? 'scoping' : 'chat';
    const modeGuard = validateSessionModeForProject(sessionProject, targetMode);
    if (modeGuard) return res.status(400).json(modeGuard);
    const desktopRefusal = desktopModeRefusal(session, sessionProject, targetMode, false);
    if (desktopRefusal) return res.status(400).json(desktopRefusal);
    getDb().transaction(() => {
      stmts.updateSessionAskMode.run(0, req.params.sessionId);
      stmts.updateSessionMode.run(targetMode, req.params.sessionId);
      if (enabled) {
        stmts.updateSessionFinalizeAutomation.run('manual', req.params.sessionId);
      }
    })();
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    stopRunOnModeChange(String(req.params.sessionId), session, updated);
    res.json(enrichSessionForClient(updated, stmts, sessionProject));
  });

  // Session mode picker (chat | design). Persists the chosen mode; the spawn
  // path reads it to decide design-skill loading / artifact behavior. Accepted
  // on any session. See server/session-mode.ts.
  router.put('/api/sessions/:sessionId/mode', async (req: Request, res: Response) => {
    const parsed = parseBody(PutSessionModeRequestSchema, req, res);
    if (!parsed) return;
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const sessionProject = findAgent(session.agent_id)?.project ?? null;
    const mode = normalizeSessionMode(parsed.mode);
    // Design mode needs a place to write artifacts: a dev-project session uses
    // its worktree `design/` dir; a workflow (no-code) session uses the
    // Hub-managed data-dir store. A dev-project session with no worktree has
    // neither — the spawn path disables design behavior there rather than
    // polluting the shared checkout — so refuse to persist `design`, keeping
    // API/UI state honest about what the session can actually run.
    if (mode === 'design' && !sessionCanUseDesignMode(session, sessionProject)) {
      return res.status(400).json({
        error: 'design_mode_requires_worktree',
        message:
          'Design mode requires a session with an isolated worktree (dev projects) or a ' +
          'workflow (no-code) project. This session has neither, so design artifacts cannot ' +
          'be produced.',
      });
    }
    const ownAgent = findAgent(session.agent_id)?.agent;
    const qaGuard =
      validateQaSessionMode(ownAgent, mode) ?? productAgentModeRefusal(ownAgent, mode);
    if (qaGuard) return res.status(400).json(qaGuard);
    // Skill Builder mode only runs on a dev agent (see the PATCH guard above and
    // chat.ts's prompt/skill wiring); refuse to persist it on a helper session.
    if (
      mode === 'skill-builder' &&
      !isSkillBuilderEligibleAgent(findAgent(session.agent_id)?.agent)
    ) {
      return res.status(400).json({
        error: 'skill_builder_requires_dev_agent',
        message:
          "Skill Builder mode is only available on a dev agent — this session's agent " +
          'is a helper (docs / reviewer / skill-builder) and is not eligible.',
      });
    }
    const modeGuard = validateSessionModeForProject(sessionProject, mode);
    if (modeGuard) return res.status(400).json(modeGuard);
    const desktopRefusal = desktopModeRefusal(session, sessionProject, mode, undefined);
    if (desktopRefusal) return res.status(400).json(desktopRefusal);
    const enteringNonShippingMode = !isShippingCompatibleSessionMode(mode);
    const persistMode = getDb().transaction(() => {
      stmts.updateSessionMode.run(mode, req.params.sessionId);
      if (enteringNonShippingMode) {
        stmts.updateSessionAskMode.run(0, req.params.sessionId);
        stmts.updateSessionFinalizeAutomation.run('manual', req.params.sessionId);
      }
    });
    persistMode();
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    stopRunOnModeChange(String(req.params.sessionId), session, updated);
    const enriched = enrichSessionForClient(updated, stmts, sessionProject);
    deps.broadcast({ type: 'session-updated', session: enriched });
    res.json(enriched);
  });

  /**
   * List the design artifacts a `session_mode = 'design'` session has produced
   * in its worktree `design/` dir. The web client renders these live in an
   * iframe canvas; mobile/Electron (no in-app iframe) show this flat file list
   * plus an open-in-browser link to `/session-files/:id/design/<path>`. Returns
   * `{ files: [{ path, size, mtime }] }` with forward-slash paths relative to
   * the `design/` dir. A worktree-less session (which can never enter design
   * mode) and a session that wrote no artifacts both yield an empty list.
   */
  router.get('/api/sessions/:sessionId/design-files', (req: Request, res: Response) => {
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    // List from whichever artifact store backs this session — the worktree
    // `design/` dir (dev projects) or the data-dir store (worktree-less workflow
    // sessions). Independent of the CURRENT session_mode: artifacts persist even
    // after flipping out of design mode, and a session that produced none yields
    // an empty list either way.
    const location = resolveDesignLocationForServe({
      session,
      sessionId: String(req.params.sessionId),
      dataDir: config.dataDir,
    });
    const files =
      location.kind === 'worktree'
        ? listSessionDesignFiles(session.worktree_path)
        : listSessionDesignFilesAtRoot(location.root);
    res.json({ files });
  });

  router.put('/api/sessions/:sessionId/react-loop', (req: Request, res: Response) => {
    const parsed = parseBody(ToggleEnabledRequestSchema, req, res);
    if (!parsed) return;
    const { enabled } = parsed;
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    stmts.updateSessionReactLoop.run(enabled ? 1 : 0, req.params.sessionId);
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    res.json(enrichSessionForClient(updated, stmts));
  });

  // Codex reasoning ("thinking") level. `high` (default) → model_reasoning_effort=high,
  // `pro` → xhigh. Stored as the preset string; the spawn path resolves it to the
  // native effort (see server/codex-reasoning.ts). Accepted on any session but only
  // affects Codex (`codex-cli`) spawns.
  router.put('/api/sessions/:sessionId/reasoning-effort', (req: Request, res: Response) => {
    const parsed = parseBody(PutSessionReasoningEffortRequestSchema, req, res);
    if (!parsed) return;
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    stmts.updateSessionReasoningEffort.run(parsed.effort, req.params.sessionId);
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    res.json(enrichSessionForClient(updated, stmts));
  });

  router.put('/api/sessions/:sessionId/orchestration', (req: Request, res: Response) => {
    const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const body = req.body as { phase?: unknown; meta?: unknown };
    const hasPhase = Object.prototype.hasOwnProperty.call(body, 'phase');
    const hasMeta = Object.prototype.hasOwnProperty.call(body, 'meta');
    if (!hasPhase && !hasMeta) {
      return res.status(400).json({
        error: 'Provide at least one of: phase, meta (omit a key to leave that field unchanged)',
      });
    }

    let nextPhase: string | null = session.orchestration_phase ?? null;
    let nextMetaJson: string | null = session.orchestration_meta ?? null;

    if (hasPhase) {
      const pr = parseOrchestrationPhase(body.phase);
      if (pr === 'invalid') {
        return res.status(400).json({
          error: 'phase must be null or one of: planning, acting, verifying, done, escalated',
        });
      }
      nextPhase = pr;
    }

    if (hasMeta) {
      const nm = normalizeOrchestrationMetaInput(body.meta);
      if (!nm.ok) {
        if (nm.error === 'oversize') {
          return res.status(413).json({ error: 'meta JSON exceeds maximum size' });
        }
        return res.status(400).json({ error: 'meta must be a JSON object or null' });
      }
      nextMetaJson = nm.serialized;
    }

    stmts.updateSessionOrchestration.run(nextPhase, nextMetaJson, req.params.sessionId);
    const updated = stmts.getSession.get(req.params.sessionId) as SessionRow;
    const updatedWire = enrichSessionForClient(updated, stmts);
    deps.broadcast({ type: 'session-updated', session: updatedWire });
    res.json({
      ...updatedWire,
      orchestrationMeta: parseOrchestrationMetaJson(updated.orchestration_meta ?? null),
    });
  });

  router.get('/api/delegations/:messageId', (req: Request, res: Response) => {
    try {
      const message = stmts.getMessageById.get(req.params.messageId) as MessageRow | undefined;
      if (!message || !userOwnsSession(req as AuthenticatedRequest, message.session_id)) {
        return res.status(404).json({ error: 'Message not found' });
      }
      const delegations = stmts.getDelegations.all(req.params.messageId);
      res.json(delegations);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/api/sessions/:sessionId/delegations', (req: Request, res: Response) => {
    try {
      const delegations = stmts.getDelegationsBySession.all(req.params.sessionId);
      res.json(delegations);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Return every handoff emitted from this source session (any status).
  // Used by the chat UI to resolve <handoff> blocks in saved messages to a
  // clickable link into the target session. Mirrors the delegations shape
  // so the client can lazy-fetch on session open.
  router.get('/api/sessions/:sessionId/handoffs', (req: Request, res: Response) => {
    try {
      const handoffs = stmts.getHandoffsFromSession.all(req.params.sessionId);
      res.json(handoffs);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/api/sessions/:sessionId/skill-invocations', (req: Request, res: Response) => {
    try {
      const rows = stmts.listSkillInvocationsForSession.all(req.params.sessionId);
      res.json(rows);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/api/sessions/:sessionId/queue', (req: Request, res: Response) => {
    try {
      const queue = stmts.getQueuedMessages.all(req.params.sessionId);
      res.json(queue);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * Per-process detail for the active preview group of `sessionId`.
   *
   * Returns `{ group: null, processes: [] }` when no active group exists
   * (no preview ever started for this session, or it was torn down /
   * reaped). When a group is present, `processes` is ordered by
   * `started_at ASC, name ASC` and each row carries its own status, port,
   * URL, pid, and log path — multi-process callers iterate this; legacy
   * single-process callers can keep reading the group-level surface.
   *
   * Joined directly against the `worktree_preview_groups` /
   * `worktree_preview_processes` tables; no runtime instance
   * required, which keeps the route usable even before the runtime is
   * fully wired into prod.
   */
  router.get('/api/sessions/:sessionId/preview/processes', (req: Request, res: Response) => {
    try {
      const sessionId = req.params.sessionId as string;
      // Two-layer 404: the session row must exist AND the caller must
      // own it. Both produce the same "Session not found" body so an
      // unauth'd probe can't tell "session exists but you don't own it"
      // from "session doesn't exist".
      const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const db = getDb();
      const groupRow = db
        .prepare(
          `SELECT id, session_id, project_id, status, started_at, last_active_at
             FROM worktree_preview_groups
            WHERE session_id = ? AND status IN ('starting','ready','failed')
            ORDER BY started_at DESC
            LIMIT 1`,
        )
        .get(sessionId) as
        | {
            id: string;
            session_id: string;
            project_id: string;
            status: string;
            started_at: string;
            last_active_at: string;
          }
        | undefined;
      if (!groupRow) {
        return res.json({ group: null, processes: [] });
      }
      const processes = db
        .prepare(
          `SELECT id, group_id, name, pid, port, url, log_path, status, started_at
             FROM worktree_preview_processes
            WHERE group_id = ?
            ORDER BY started_at ASC, name ASC`,
        )
        .all(groupRow.id) as Array<{
        id: string;
        group_id: string;
        name: string;
        pid: number | null;
        port: number;
        url: string;
        log_path: string | null;
        status: string;
        started_at: string;
      }>;
      res.json({ group: groupRow, processes });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post(
    '/api/sessions/:sessionId/preview/stop',
    requireRole('User'),
    async (req: Request, res: Response) => {
      try {
        const sessionId = req.params.sessionId as string;
        const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (!session) {
          return res.status(404).json({ error: 'Session not found' });
        }
        if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
          return res.status(404).json({ error: 'Session not found' });
        }
        const desktopPreview = getDesktopPreviewHub();
        if (desktopPreview?.handles(sessionId)) {
          // The app runs on the owner's machine; its dev server stops there.
          const stopped = desktopPreview.stop(
            sessionId,
            (req as AuthenticatedRequest).authUserId ?? null,
          );
          if (!stopped.ok) return res.status(stopped.statusCode).json({ error: stopped.error });
          return res.json({ ok: true, stopped: true });
        }
        await stopPreviewOnlyForSession(sessionId);
        deps.broadcast({
          type: 'agenthub_preview',
          kind: 'preview_stopped',
          sessionId,
        } as Record<string, unknown>);
        return res.json({ ok: true, stopped: true });
      } catch (err) {
        return res.status(500).json({ error: (err as Error).message });
      }
    },
  );

  router.post(
    '/api/sessions/:sessionId/workspace/ensure',
    requireRole('User'),
    async (req: Request, res: Response) => {
      try {
        const sessionId = req.params.sessionId as string;
        const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (!session) {
          return res.status(404).json({ error: 'Session not found' });
        }
        if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
          return res.status(404).json({ error: 'Session not found' });
        }
        const found = findAgent(session.agent_id);
        if (!found) {
          return res.status(404).json({ error: 'Agent not found' });
        }
        const { project } = found;
        if (!sessionUsesWorktree(session) || getProjectMode(project) === 'workflow') {
          return res.json({
            ok: true,
            skipped: true,
            worktreePath: project.cwd,
            session: enrichSessionForClient(session, stmts),
          });
        }
        if (!deps.provisionSessionWorkspace) {
          return res.status(503).json({ error: 'Workspace provisioning is not available' });
        }
        // Finalize holds the lock for its whole run, on a checkout that exists.
        // Chats sent meanwhile are queued, and their turn starts the environment.
        const finalizeOwnsCheckout = () => {
          const current = stmts.getSession.get(sessionId) as SessionRow | undefined;
          return getSessionWorktreeLockOwner(sessionId) === 'finalize' &&
            current?.worktree_path &&
            existsSync(current.worktree_path)
            ? current
            : null;
        };
        // Reserve turn startup before provisioning. A chat submitted while
        // setup owns the lock is persisted as queued by handleChat; if chat
        // wins the first-render race, wait for its own worktree/env startup to
        // finish before running this idempotent ensure. Waiting (rather than
        // proceeding after a failed tryAcquire) also serializes overlapping
        // ensure requests so an early request cannot drain chat while a later
        // request is still provisioning.
        beginWorkspaceEnsure(sessionId);
        while (!tryAcquireSessionWorktreeLock(sessionId, 'workspace-setup')) {
          const finalizing = finalizeOwnsCheckout();
          if (finalizing) {
            finishWorkspaceEnsure(sessionId, true);
            return res.json({
              ok: true,
              skipped: true,
              worktreePath: finalizing.worktree_path,
              session: enrichSessionForClient(finalizing, stmts),
            });
          }
          await waitForSessionWorktreeLockRelease(sessionId);
        }
        let workspaceSetupSucceeded = false;
        try {
          const worktreePath = await deps.provisionSessionWorkspace(sessionId);
          // Start the session env after the clone so the interactive open pays
          // clone + startup up front. Idempotent: reuses a live env, starts one
          // only when the in-memory environment is gone (Hub restart / idle
          // reap) even though the worktree_path row persists.
          if (deps.ensureSessionEnvironment) {
            await deps.ensureSessionEnvironment(sessionId);
          }
          workspaceSetupSucceeded = true;
          const updated = stmts.getSession.get(sessionId) as SessionRow;
          const sessionWire = enrichSessionForClient(updated, stmts);
          deps.broadcast({
            type: 'session_workspace_ready',
            sessionId,
            worktreePath,
            session: sessionWire,
          });
          return res.json({
            ok: true,
            skipped: false,
            worktreePath,
            session: sessionWire,
          });
        } finally {
          releaseSessionWorktreeLock(sessionId, 'workspace-setup');
          finishWorkspaceEnsure(sessionId, workspaceSetupSucceeded);
        }
      } catch (err) {
        return res.status(500).json({ error: (err as Error).message });
      }
    },
  );

  router.post(
    '/api/sessions/:sessionId/preview/start',
    requireRole('User'),
    async (req: Request, res: Response) => {
      try {
        const sessionId = req.params.sessionId as string;
        const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        if (!session) {
          return res.status(404).json({ error: 'Session not found' });
        }
        if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
          return res.status(404).json({ error: 'Session not found' });
        }
        const body = (req.body ?? {}) as {
          route?: string;
          reason?: string;
          mode?: 'rebuild' | 'restart-server';
        };
        const desktopPreview = getDesktopPreviewHub();
        if (desktopPreview?.handles(sessionId)) {
          // Runs the project's dev server in the linked folder on the owner's machine.
          const found = findAgent(session.agent_id);
          if (!found) return res.status(404).json({ error: 'Agent not found' });
          const started = desktopPreview.start(
            sessionId,
            (req as AuthenticatedRequest).authUserId ?? null,
            found.project.id,
            found.project.prEnv?.devServer,
          );
          if (!started.ok) return res.status(started.statusCode).json({ error: started.error });
          return res.json({ ok: true, started: true });
        }
        const result = await startSessionPreview({
          sessionId,
          body,
          broadcast: deps.broadcast,
          findAgent,
          getDevServerRuntime: deps.getDevServerRuntime as
            | StartSessionPreviewDeps['getDevServerRuntime']
            | undefined,
          getSession: (id) => stmts.getSession.get(id) as SessionRow | undefined,
          routing: {
            publicUrl: config.publicUrl,
            subdomainBase: config.previewSubdomainBase,
          },
        });
        if (!result.ok) {
          return res.status(result.statusCode).json({ error: result.error });
        }
        return res.json({ ok: true, started: true });
      } catch (err) {
        return res.status(500).json({ error: (err as Error).message });
      }
    },
  );

  // Preview iframe ticket mint
  // The SPA calls this with its JWT (or per-user API key, or the global
  // x-api-key in dev) before pointing the iframe at the preview proxy.
  // The minted ticket is single-use and bound to (sessionId, caller).
  // See `server/preview-auth.ts` for the full mechanism rationale.
  router.post(
    '/api/sessions/:sessionId/preview/ticket',
    requireRole('User'),
    (req: Request, res: Response) => {
      const sessionId = req.params.sessionId as string;
      const ar = req as AuthenticatedRequest;
      if (!userOwnsSession(ar, sessionId)) {
        // Match the proxy handler's 404 shape so probing for valid
        // session ids returns the same response as a non-owned session.
        return res.status(404).json({ error: 'Session not found' });
      }
      const ctx = {
        userId: ar.authUserId ?? null,
        username: ar.authUser ?? null,
        role: ar.authRole ?? 'User',
        orgId: ar.authOrgId ?? null,
      };
      const ticket = mintPreviewTicket(sessionId, ctx);
      return res.json({
        ticket,
        ttlSeconds: Math.floor(PREVIEW_TICKET_TTL_MS / 1000),
      });
    },
  );

  // The page the human is looking at in the preview pane. Feeds the turn
  // note and the preview tool's follow (server/preview/preview-viewing.ts).
  router.put(
    '/api/sessions/:sessionId/preview/viewing',
    requireRole('User'),
    (req: Request, res: Response) => {
      const sessionId = req.params.sessionId as string;
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const body = (req.body ?? {}) as {
        route?: unknown;
        title?: unknown;
        viewerId?: unknown;
        seq?: unknown;
      };
      const route = body.route === null ? null : normalizePreviewRoute(body.route);
      if (body.route !== null && !route) {
        return res.status(400).json({ error: 'route must be a path starting with /' });
      }
      if (body.viewerId !== undefined && !normalizeViewerId(body.viewerId)) {
        return res.status(400).json({ error: 'viewerId must be 1-64 letters, digits, _ or -' });
      }
      if (
        body.viewerId !== undefined &&
        !(typeof body.seq === 'number' && Number.isSafeInteger(body.seq) && body.seq >= 0)
      ) {
        return res.status(400).json({ error: 'seq must be a non-negative integer with viewerId' });
      }
      const applied = reportPreviewViewing(sessionId, {
        route,
        title: body.title,
        viewerId: body.viewerId,
        seq: body.seq,
      });
      return res.json({ ok: true, route, applied });
    },
  );

  // Preview state hydration
  // `SessionPreviewPane` derives its status purely from live
  // `agenthub_preview` WS events. The WS connect-snapshot covers
  // (re)connects, but a `ready` frame dropped while the socket stays
  // open (transient blip, no reconnect) strands the pane on
  // `preview_starting` even though the backend group is `ready`. This
  // GET lets the client re-request the current truth and reconcile
  // without forcing a WS reconnect. Returns `{ event }` using the SAME
  // wire shape the WS connect-snapshot emits, or `{ event: null }` when
  // no preview is active for the session. Ownership-gated with the same
  // 404 shape as the ticket/proxy handlers so probing session ids leaks
  // nothing.
  router.get(
    '/api/sessions/:sessionId/preview/state',
    requireRole('User'),
    async (req: Request, res: Response) => {
      const sessionId = req.params.sessionId as string;
      if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const desktopPreview = getDesktopPreviewHub();
      if (desktopPreview?.handles(sessionId)) {
        const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
        const found = session ? findAgent(session.agent_id) : null;
        return res.json({
          event: desktopPreview.stateEvent(
            sessionId,
            (req as AuthenticatedRequest).authUserId ?? null,
            found?.project.id ?? null,
          ),
        });
      }
      // A Hub session this machine runs, asked by the app's own window: the
      // local port detector's answer, in the Hub's event shape.
      const localPreview = getLocalPreviewContext();
      const local = await localRunnerPreviewEvent(
        sessionId,
        localPreview
          ? {
              refresh: (id) => localPreview.manager.refresh(id),
              watchForWindow: localPreview.watchForWindow,
            }
          : null,
        readLocalPreviewMachine(config.dataDir),
      );
      if (local !== undefined) return res.json({ event: local });
      const runtime = deps.getDevServerRuntime?.() as SessionPreviewStateRuntime | null | undefined;
      const event = getSessionPreviewStateEvent(runtime, sessionId);
      return res.json({ event });
    },
  );

  const previewProxyHandler = createPreviewProxyHandler({
    getSessionPreviewPort: (sessionId, internalPort) =>
      getSessionPreviewPort(
        sessionId,
        {
          getDevServerRuntime: deps.getDevServerRuntime as
            | (() => DevServerPortLookup | null)
            | undefined,
        },
        internalPort,
      ),
    getSessionPreviewHost: (sessionId) => {
      const runtime = deps.getDevServerRuntime?.() as
        | { getSessionUpstreamHost?: (id: string) => string | null }
        | null
        | undefined;
      return runtime?.getSessionUpstreamHost?.(sessionId) ?? null;
    },
    userOwnsSession,
    // CSP frame-ancestors source for cross-origin iframe loads in
    // subdomain mode. `config.publicUrl` is normally
    // `https://agenthub.example.com`; the proxy uses its origin
    // (scheme + host) and falls back to 'self' when unset.
    parentPublicUrl: config.publicUrl,
    onProxyActivity: (sessionId) => deps.touchSessionEnv?.(sessionId),
  });
  router.all('/api/sessions/:sessionId/preview/proxy', requireRole('User'), previewProxyHandler);
  router.all('/api/sessions/:sessionId/preview/proxy/*', requireRole('User'), previewProxyHandler);

  router.post('/api/sessions/:sessionId/summarize', async (req: Request, res: Response) => {
    try {
      const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!session) return res.status(404).json({ error: 'Session not found' });

      const messages = stmts.getMessages.all(req.params.sessionId) as MessageRow[];
      if (!messages.length) return res.status(400).json({ error: 'No messages to summarize' });

      const found = findAgent(session.agent_id);
      const agent = found?.agent;
      const project = found?.project;
      const transcript = buildTranscript(messages, { agentName: agent?.name });

      const summary = await summarizeTranscript(
        transcript,
        {
          engine: session.engine || agent?.engine || 'claude-code',
          model: session.model,
          cwd: project?.cwd,
        },
        config,
        project && session.agent_id
          ? {
              // No org-owner fallback — the session's own owner only.
              ownerId: getSessionOwner(session.id),
              agentId: session.agent_id,
              project,
            }
          : undefined,
      );

      res.json({ summary });
    } catch (err) {
      console.error('Summarize session error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // POST /api/sessions/:sessionId/extract-skill  (Skill Builder Phase 4)
  //
  // "Turn this session into a skill." Hands the source session's transcript
  // to the project's Skill Builder coach agent, which mines the repeated
  // context/procedures out of the real work and drafts a SKILL.md via the
  // Phase 1 write API ("extract, don't invent"). The coach runs in a fresh
  // (non-worktree) chat session — skill writes go through the skills REST API
  // into the project's `ahw` skills dir, not a git branch. Returns
  // `{ sessionId, agentId, session }`; the new coach session streams its
  // draft into chat for the user to review/edit and save.
  router.post('/api/sessions/:sessionId/extract-skill', (req: Request, res: Response) => {
    try {
      const source = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!source) return res.status(404).json({ error: 'Session not found' });

      // Ownership/visibility guard BEFORE reading the transcript. Without this
      // a caller who guesses another user's session id could exfiltrate that
      // session's full transcript into their own Skill Builder session. We use
      // the read predicate (shared reviewer threads stay readable) and return
      // 404 — not 403 — so a non-owner can't probe for the session's existence.
      // The `/api/sessions/:sessionId` mount middleware also enforces this for
      // POST, but keeping the check explicit here makes the security property
      // local and robust to any future change in route/middleware ordering.
      if (!userCanReadSession(req as AuthenticatedRequest, source.id)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const messages = stmts.getMessages.all(req.params.sessionId) as MessageRow[];
      if (!messages.length) {
        return res.status(400).json({ error: 'Session has no messages to extract a skill from' });
      }

      const sourceFound = findAgent(source.agent_id);
      const project = sourceFound?.project;
      if (!project) {
        return res.status(400).json({ error: 'Source session has no resolvable project' });
      }

      // Skill Builder is a DEV-agent mode. Mirror the client's dev-agent
      // selection: prefer the source session's agent when it is itself a
      // non-helper dev agent, otherwise fall back to any active dev agent in the
      // project. Reject when the project has no eligible dev agent so extraction
      // never launches `session_mode='skill-builder'` on a docs / reviewer /
      // legacy skill-builder helper (the same roles the UI path rejects).
      const isDevAgent = (a: { role?: string; active?: boolean } | undefined): boolean =>
        !!a &&
        a.active !== false &&
        a.role !== 'skill-builder' &&
        a.role !== 'reviewer' &&
        a.role !== 'docs';
      const coachAgent = isDevAgent(sourceFound?.agent)
        ? sourceFound!.agent
        : (project.agents || []).find(isDevAgent);
      if (!coachAgent) {
        return res.status(400).json({
          error:
            'Skill Builder needs a dev agent — the source session’s project has no eligible agent.',
        });
      }
      const coachAgentId = coachAgent.id;

      const transcript = buildTranscript(messages, {
        agentName: sourceFound?.agent?.name,
        isRoom: (stmts.getSessionAgents.all(source.id) as unknown[]).length > 1,
      });

      const ownerUid = resolveOwnerUserId(req as AuthenticatedRequest);
      const newSessionId = uuidv4();
      const { engine, model } = resolveAgentSpawnEngineAndModel(
        config,
        { id: coachAgentId, engine: coachAgent.engine, model: coachAgent.model },
        ownerUid,
        { projectMode: getProjectMode(project) },
      );
      const sessionName = buildExtractSkillSessionName(source.name);
      // No worktree: the coach saves skills via the write API, not git.
      stmts.createSession.run(newSessionId, coachAgentId, sessionName, engine, model, 0, 0, 1);
      stmts.updateSessionMode.run('skill-builder', newSessionId);
      setSessionOwner(newSessionId, ownerUid);

      const prompt = buildExtractSkillKickoffPrompt({
        projectId: project.id,
        sourceSessionId: source.id,
        sourceSessionName: source.name,
        sourceAgentName: sourceFound?.agent?.name,
        transcript,
      });

      // Fire-and-forget: the HTTP response is already returning. The coach's
      // first turn runs the extraction.
      void handleChat(null, {
        type: 'chat',
        agentId: coachAgentId,
        sessionId: newSessionId,
        content: prompt,
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[extract-skill] handleChat failed for session ${newSessionId}: ${message}`);
      });

      const session = stmts.getSession.get(newSessionId) as SessionRow;
      const sessionWire = session ? enrichSessionForClient(session, stmts) : null;
      if (sessionWire) {
        broadcast({ type: 'session_created', agentId: coachAgentId, session: sessionWire });
      }
      res
        .status(201)
        .json({ sessionId: newSessionId, agentId: coachAgentId, session: sessionWire });
    } catch (err) {
      console.error('Extract skill error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/api/active-tasks', (req: Request, res: Response) => {
    try {
      res.json(buildActiveTasksSnapshot(stmts));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/api/sessions/:sessionId/checkpoints', (req: Request, res: Response) => {
    try {
      const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!session) return res.status(404).json({ error: 'Session not found' });
      const checkpoints = stmts.getCheckpoints.all(req.params.sessionId) as CheckpointRow[];
      res.json(checkpoints);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/api/sessions/:sessionId/rewind', (req: Request, res: Response) => {
    const parsed = parseBody(RewindRequestSchema, req, res);
    if (!parsed) return;
    const { uuid } = parsed;

    try {
      const session = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!session) return res.status(404).json({ error: 'Session not found' });
      if (!engineSupportsCheckpointRewind(session.engine)) {
        return res.status(400).json({
          error:
            'Checkpoint file rewind is only supported for Claude Code sessions. Other engines do not expose an equivalent rewind API.',
          code: 'checkpoint_rewind_unsupported_engine',
        });
      }

      const checkpoint = stmts.getCheckpointByUuid.get(uuid) as CheckpointRow | undefined;
      if (!checkpoint) return res.status(404).json({ error: 'Checkpoint not found' });
      if (checkpoint.session_id !== req.params.sessionId) {
        return res.status(400).json({ error: 'Checkpoint does not belong to this session' });
      }

      if (activeProcesses.has(req.params.sessionId)) {
        return res.status(409).json({ error: 'Cannot rewind while session is actively running' });
      }

      const engineSessionId = session.engine_session_id;
      if (!engineSessionId) {
        return res.status(400).json({
          error:
            'Session has no engine_session_id — cannot rewind (session was never fully started)',
          code: 'checkpoint_rewind_no_engine_session',
        });
      }

      const cwd =
        session.worktree_path ||
        (() => {
          const found = findAgent(session.agent_id);
          return found?.project?.cwd || process.cwd();
        })();

      const claudeBin = config.claudeBin || 'claude';
      const args = [
        '--print',
        '--resume',
        engineSessionId,
        '--output-format',
        'stream-json',
        '--rewind-files',
        uuid,
      ];

      let output = '';
      let errorOutput = '';

      const REWIND_TIMEOUT_MS = 30_000;

      // No org-owner fallback — the session's own owner only. The rewind
      // spawn runs the Claude CLI, so it needs that owner's per-account creds;
      // EngineAuthRequiredError surfaces as a 409.
      const rewindOwnerId = getSessionOwner(req.params.sessionId);
      let rewindEnv: NodeJS.ProcessEnv;
      try {
        rewindEnv = {
          ...resolveSessionCliSpawnEnv({
            cfg: config,
            ownerId: rewindOwnerId,
            credsOwnerId: rewindOwnerId,
            sessionId: req.params.sessionId,
            engine: 'claude-code',
          }),
        };
      } catch (err) {
        if (err instanceof EngineAuthRequiredError) {
          return res.status(409).json({ error: err.message, code: 'no_account_credentials' });
        }
        throw err;
      }
      const rewindLookup = findAgent(session.agent_id);
      if (rewindLookup?.project && rewindOwnerId) {
        mergeSkillCredentialSpawnEnv(rewindEnv, {
          ownerId: rewindOwnerId,
          agentId: session.agent_id,
          project: rewindLookup.project,
        });
      }

      const proc = spawn(claudeBin, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: rewindEnv,
      });
      trackChild(proc);

      const killTimer = setTimeout(() => {
        console.error(`[rewind] Process timed out after ${REWIND_TIMEOUT_MS}ms — killing`);
        killProcessGroup(proc);
      }, REWIND_TIMEOUT_MS);

      proc.stdout!.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      proc.stderr!.on('data', (chunk: Buffer) => {
        errorOutput += chunk.toString();
      });

      proc.on('close', (code: number | null) => {
        clearTimeout(killTimer);
        if (code !== 0 && !output.trim()) {
          console.error(`[rewind] claude exited code=${code}, stderr: ${errorOutput.trim()}`);
        }
        deps.broadcast({
          type: 'rewind-complete',
          sessionId: req.params.sessionId,
          uuid,
          success: code === 0,
        });
      });

      proc.on('error', (err: Error) => {
        clearTimeout(killTimer);
        console.error(`[rewind] Failed to spawn claude:`, err.message);
        deps.broadcast({
          type: 'rewind-complete',
          sessionId: req.params.sessionId,
          uuid,
          success: false,
          error: err.message,
        });
      });

      res.json({ status: 'rewind_started', uuid, sessionId: req.params.sessionId });
    } catch (err) {
      console.error('[rewind] Error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.patch('/api/sessions/:sessionId/checkpoints/:uuid', (req: Request, res: Response) => {
    const parsed = parseBody(PatchCheckpointRequestSchema, req, res);
    if (!parsed) return;
    const { label } = parsed;

    try {
      const checkpoint = stmts.getCheckpointByUuid.get(req.params.uuid) as
        | CheckpointRow
        | undefined;
      if (!checkpoint) return res.status(404).json({ error: 'Checkpoint not found' });
      if (checkpoint.session_id !== req.params.sessionId) {
        return res.status(400).json({ error: 'Checkpoint does not belong to this session' });
      }
      stmts.updateCheckpointLabel.run(label, req.params.uuid);
      res.json({ ...checkpoint, label });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Forward to agent

  const MAX_PROMPT_LENGTH = 50_000;
  const MAX_FORWARD_MESSAGES = 200;
  const MAX_FORWARD_CONTENT_BYTES = 512_000; // 500 KB

  interface ForwardBody {
    targetAgentId: string;
    messageIds?: string[];
    prompt?: string;
    autoStart?: boolean;
    model?: string;
    engine?: string;
    targetUserId?: string;
  }

  /**
   * POST /api/sessions/:sessionId/forward
   *
   * Forward conversation context from one session to a different agent.
   * Creates a new session for the target agent with the forwarded messages
   * as the initial user message.
   *
   * Body:
   *   targetAgentId  (required) — agent to forward to
   *   messageIds     (optional) — specific message IDs to include (default: all)
   *   prompt         (optional) — extra instructions prepended to the forwarded context
   *   autoStart      (optional) — if true, immediately send the forwarded message to the
   *                                target agent's CLI (fire-and-forget, like background tasks).
   *                                Note: if the CLI spawn fails after the 201 response, the
   *                                session exists but the agent won't be running. Clients can
   *                                detect this via the normal WebSocket session status events.
   *   engine         (optional) — override the engine the new session runs. Must be a known engine
   *                                with a non-empty model allowlist (400 otherwise). Defaults to the
   *                                target agent's own engine. Lets the fork run on a different engine
   *                                than the target agent's default (e.g. forward a claude-code agent
   *                                onto a Codex model).
   *   model          (optional) — override the model the new session runs. Must be valid for the
   *                                resolved engine (400 otherwise). Defaults to the target agent's
   *                                own effective model.
   *   targetUserId   (optional) — hand the new session to another org member. They own it and
   *                                must be able to view the target agent's project. autoStart is
   *                                refused, since the run would spend the recipient's AI account.
   *
   * Limits: prompt max 50k chars; without messageIds only last 200 messages are forwarded;
   *         with messageIds, 400 if count exceeds 200 or content exceeds 500 KB.
   *
   * Returns: { session, forwardedMessageId }
   */
  router.post('/api/sessions/:sessionId/forward', (req: Request, res: Response) => {
    try {
      const {
        targetAgentId,
        messageIds,
        prompt,
        autoStart,
        model: requestedModel,
        engine: requestedEngine,
        targetUserId,
      } = req.body as ForwardBody;

      if (!targetAgentId) {
        return res.status(400).json({ error: 'targetAgentId is required' });
      }

      if (prompt && prompt.length > MAX_PROMPT_LENGTH) {
        return res
          .status(400)
          .json({ error: `prompt exceeds maximum length of ${MAX_PROMPT_LENGTH} characters` });
      }

      // Validate source session
      const sourceSession = stmts.getSession.get(req.params.sessionId) as SessionRow | undefined;
      if (!sourceSession) {
        return res.status(404).json({ error: 'Source session not found' });
      }

      // Validate target agent. The target may live in a *different* project
      // than the source — cross-project forwarding is supported. The client
      // only ever lists agents the caller can already see, but this route is
      // the real authorization boundary: enforce target-project visibility so
      // a caller cannot forward (and optionally auto-start a CLI) into a
      // private project they cannot view. Mask as the same 404 the client
      // would get for a genuinely missing agent so we don't leak existence.
      const targetFound = findAgent(targetAgentId);
      if (!targetFound) {
        return res.status(404).json({ error: `Target agent not found: ${targetAgentId}` });
      }
      const caller = resolveVisibilityCaller(req as AuthenticatedRequest);
      if (!canViewProject(targetFound.project, caller)) {
        return res.status(404).json({ error: `Target agent not found: ${targetAgentId}` });
      }
      if (isQaAgent(targetFound.agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);
      if (isProductAgent(targetFound.agent)) {
        return res.status(403).json(PRODUCT_AGENT_NO_TICKETS);
      }
      if (isOutreachAgent(targetFound.agent)) {
        return res.status(403).json(OUTREACH_AGENT_CHAT_REFUSAL);
      }
      // An Orchestrate chat starts Dev-agent workers only, the same rule
      // /sessions/dispatch enforces.
      if (
        orchestrateSpawnParentId(sourceSession) &&
        !agentAcceptsAutonomousTickets(targetFound.agent)
      ) {
        return res.status(400).json({
          error: `Agent "${targetAgentId}" is not marked as Dev`,
          code: 'no_session_agent',
        });
      }

      let callerOrgId: string | null = (req as AuthenticatedRequest).authOrgId ?? null;
      if (!callerOrgId && targetUserId) {
        try {
          callerOrgId = getActiveOrgId();
        } catch {
          callerOrgId = null;
        }
      }
      const recipient = resolveForwardRecipient({
        targetUserId,
        sourceOwnerId: getSessionOwner(String(req.params.sessionId)),
        orgId: callerOrgId,
        targetProject: targetFound.project,
      });
      if (recipient.kind === 'error') {
        return res.status(recipient.status).json({ error: recipient.error, code: recipient.code });
      }
      const toOtherUser = recipient.kind === 'user';
      if (toOtherUser && autoStart) {
        return res.status(400).json({
          error: 'Auto-start is not available when forwarding to another user',
          code: 'recipient_auto_start',
        });
      }

      // If autoStart requested, verify handleChat is available
      if (autoStart && !handleChat) {
        return res.status(503).json({
          error: 'Auto-start is not available — chat handler is not initialized',
        });
      }

      // Gather messages from source session
      const allMessages = stmts.getMessages.all(req.params.sessionId) as MessageRow[];
      if (!allMessages.length) {
        return res.status(400).json({ error: 'Source session has no messages to forward' });
      }

      // Cap forwarded messages to avoid huge payloads
      let selected: MessageRow[] = allMessages;
      if (!messageIds && allMessages.length > MAX_FORWARD_MESSAGES) {
        selected = allMessages.slice(-MAX_FORWARD_MESSAGES);
      }

      // Filter to specific messages if IDs provided
      if (messageIds && Array.isArray(messageIds) && messageIds.length > 0) {
        const idSet = new Set(messageIds);
        selected = allMessages.filter((m) => idSet.has(m.id));
        if (!selected.length) {
          return res.status(400).json({ error: 'None of the specified messageIds were found' });
        }
      }

      // Guard: cap the number of forwarded messages
      if (selected.length > MAX_FORWARD_MESSAGES) {
        return res.status(400).json({
          error: `Too many messages to forward (${selected.length}). Maximum is ${MAX_FORWARD_MESSAGES}.`,
        });
      }

      // Guard: cap total content size to avoid oversized payloads
      const totalBytes = selected.reduce((sum, m) => sum + Buffer.byteLength(m.content), 0);
      if (totalBytes > MAX_FORWARD_CONTENT_BYTES) {
        const sizeMB = (totalBytes / 1_000_000).toFixed(1);
        return res.status(400).json({
          error: `Forwarded content is too large (${sizeMB} MB). Maximum is ${MAX_FORWARD_CONTENT_BYTES / 1_000} KB. Use messageIds to select a smaller subset.`,
        });
      }

      // Resolve source agent name for transcript labels
      const sourceFound = findAgent(sourceSession.agent_id);
      const sourceAgentName = sourceFound?.agent?.name || sourceSession.agent_id;
      const targetAgent = targetFound.agent;

      // Build the forwarded context as a transcript
      const transcript = buildTranscript(selected, { agentName: sourceAgentName });

      // Assemble the forwarded message content
      const parts: string[] = [];
      if (prompt) {
        parts.push(prompt.trim());
        parts.push('');
      }
      const senderUid = (req as AuthenticatedRequest).authUserId ?? null;
      const senderName = toOtherUser
        ? (senderUid ? getUserById(senderUid)?.username : null) || 'a teammate'
        : null;
      parts.push(
        senderName
          ? `--- Forwarded by ${senderName} from session with ${sourceAgentName} ---`
          : `--- Forwarded from session with ${sourceAgentName} ---`,
      );
      parts.push('');
      parts.push(transcript);
      parts.push('');
      parts.push('--- End of forwarded context ---');

      const forwardedContent = parts.join('\n');

      // Create a new session for the target agent. Name it after the forked
      // work (the forwarding prompt, else the source topic) with a trailing
      // `(fwd)` marker — never the legacy `[Fwd] <agent>:` prefix.
      const newSessionId = uuidv4();
      const forwardedName = buildForwardedSessionTitle({
        prompt,
        sourceTitle: sourceSession.name,
        fallback: `Forwarded from ${sourceAgentName}`,
      });
      // Optional per-fork engine override. Lets the fork run on a different
      // engine than the target agent's default (e.g. forward a claude-code
      // agent onto a Codex model). Validate against the known engine allowlist
      // so a client cannot seed a session with an arbitrary/unusable engine; an
      // empty/absent value falls through to the target agent's own engine.
      const overrideEngine = typeof requestedEngine === 'string' ? requestedEngine.trim() : '';
      if (overrideEngine && (config.engineValidModels?.[overrideEngine]?.length ?? 0) === 0) {
        return res.status(400).json({ error: `engine "${overrideEngine}" is not a valid engine` });
      }
      const fwdOwnerUid = recipient.ownerUserId;
      const engine =
        overrideEngine ||
        resolveAgentSpawnEngineAndModel(
          config,
          { id: targetAgentId, engine: targetAgent.engine, model: targetAgent.model },
          fwdOwnerUid,
        ).engine;
      // Optional per-fork model override (lets the user pick which model the new
      // copy of the agent runs). Validate against the resolved engine's
      // allowlist so a client cannot seed a session with an arbitrary model id;
      // an empty/absent value falls through to the agent's own effective model.
      const overrideModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';
      if (overrideModel) {
        const allowed = config.engineValidModels?.[engine] || [];
        if (!allowed.includes(overrideModel)) {
          return res
            .status(400)
            .json({ error: `model "${overrideModel}" is not valid for engine ${engine}` });
        }
      }
      const model = resolveEffectiveModel(config, engine, {
        explicitModel: overrideModel || undefined,
        agentModel: engine === targetAgent.engine ? targetAgent.model : null,
        ownerUserId: fwdOwnerUid,
        agentId: targetAgentId,
        projectMode: getProjectMode(targetFound.project),
      });
      const wt = defaultSessionUseWorktreeFlag(targetFound.project);
      stmts.createSession.run(newSessionId, targetAgentId, forwardedName, engine, model, wt, 0, 1);
      // Mark the auto-title flow as owner so it keeps refining the name from the
      // actual forked work (preserving the `(fwd)` marker) on the first turn.
      stmts.updateSessionNameWithTitleSource.run(forwardedName, 'auto', newSessionId);
      // Forwarded session inherits ownership from the source — the caller
      // must own the source (gated by the prefix middleware above), and the
      // forwarded transcript should stay strictly with that same user.
      if (toOtherUser) setSessionOwner(newSessionId, recipient.ownerUserId);
      else inheritOwnerFromSession(newSessionId, String(req.params.sessionId));
      // A session handed to someone else is not a worker of the sender's
      // Orchestrate chat.
      const spawnedFromSessionId = toOtherUser ? null : orchestrateSpawnParentId(sourceSession);
      if (spawnedFromSessionId) {
        stmts.markSessionSpawnedFrom.run(spawnedFromSessionId, newSessionId);
      }

      // When autoStart is true, handleChat will store the user message itself,
      // so we only pre-store it when NOT auto-starting (to avoid duplicates).
      let forwardedMessageId: string | null = null;
      if (!autoStart) {
        forwardedMessageId = uuidv4();
        stmts.addMessage.run(
          forwardedMessageId,
          newSessionId,
          'user',
          forwardedContent,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        );
        stmts.touchSession.run(newSessionId);
      }

      const newSession = stmts.getSession.get(newSessionId) as SessionRow;
      const newSessionWire = enrichSessionForClient(newSession, stmts);

      // Broadcast so all clients know a new forwarded session was created
      deps.broadcast({
        type: 'session_forwarded',
        sourceSessionId: req.params.sessionId,
        targetAgentId,
        session: newSessionWire,
        forwardedMessageId,
        ...(toOtherUser
          ? {
              projectId: targetFound.project.id,
              ownerUserId: recipient.ownerUserId,
              forwardedToUserId: recipient.ownerUserId,
              forwardedToUsername: recipient.username,
              forwardedByName: senderName,
            }
          : {}),
      });

      // Optionally auto-start the target agent (fire-and-forget like background tasks).
      // handleChat stores the user message and spawns the CLI process.
      if (autoStart && handleChat) {
        void handleChat(null, {
          type: 'chat',
          agentId: targetAgentId,
          sessionId: newSessionId,
          content: forwardedContent,
          ...promptSender(req, targetFound.project),
        }).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[forward] handleChat rejected for session ${newSessionId}: ${message}`);
        });
      }

      res.status(201).json({
        session: newSessionWire,
        forwardedMessageId,
        ...(toOtherUser
          ? {
              forwardedTo: { userId: recipient.ownerUserId, username: recipient.username },
            }
          : {}),
      });
    } catch (err) {
      console.error('Forward session error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * POST /api/sessions/:sessionId/follow-up
   *
   * Start a follow-up session from this one. Same agent by default, a fresh
   * worktree branch, and an initial message that quotes the source session's
   * Finalize summary (including the follow-up steps it flagged) instead of the
   * whole transcript.
   *
   * This is the affordance behind `POST_FINALIZE_PUSH_LOCK_MESSAGE`: once a
   * session has pushed, it is locked in ask mode and telling the operator to
   * "start a new session" left them to rebuild the context by hand.
   *
   * ## Authorization on the SOURCE session
   *
   * There is no inline owner check here, and that is deliberate: the
   * `router.use('/api/sessions/:sessionId', …)` prefix gate registered far
   * above runs `userOwnsSession` for every non-GET method and 404s first. Same
   * contract `/forward` relies on.
   *
   * That gate is load-bearing rather than belt-and-braces. This route reads the
   * source session's transcript, its Finalize summary, and its PR url, then
   * inherits its owner — so losing it is an exfiltration primitive, not just an
   * unauthorized write. The `canViewProject` check below does NOT cover for it:
   * that validates the target agent's *project*, which teammates routinely
   * share. Pinned by `test/session-ownership-isolation.test.ts` →
   * "foreign user cannot exfiltrate a session's transcript via POST /follow-up",
   * which is built so it fails if the prefix gate stops enforcing ownership.
   *
   * Body:
   *   targetAgentId  (optional) — defaults to the source session's own agent
   *   prompt         (optional) — what the follow-up should actually do
   *   autoStart      (optional) — dispatch to the CLI immediately
   *
   * Validated against `FollowUpSessionRequestSchema` — the same schema the
   * OpenAPI doc publishes — rather than by hand. `autoStart` in particular
   * must be a real boolean: a JSON string like `"false"` is truthy, and
   * coercing it would spawn a CLI process the caller never asked for.
   *
   * Returns: { session, seededMessageId }
   */
  router.post('/api/sessions/:sessionId/follow-up', (req: Request, res: Response) => {
    try {
      const body = parseBody(FollowUpSessionRequestSchema, req, res);
      if (!body) return;
      const { targetAgentId, prompt, autoStart } = body;

      const sourceSessionId = String(req.params.sessionId);
      const sourceSession = stmts.getSession.get(sourceSessionId) as SessionRow | undefined;
      if (!sourceSession) {
        return res.status(404).json({ error: 'Source session not found' });
      }

      // Default to the source agent — a follow-up is normally "same agent,
      // clean slate". An explicit target still goes through the same
      // visibility boundary the forward route enforces, so a caller cannot
      // seed (and optionally auto-start) a session in a project they cannot
      // see. Mask as 404 rather than 403 so we don't leak existence.
      const resolvedTargetAgentId = targetAgentId || sourceSession.agent_id;
      const targetFound = findAgent(resolvedTargetAgentId);
      if (!targetFound) {
        return res.status(404).json({ error: `Target agent not found: ${resolvedTargetAgentId}` });
      }
      const caller = resolveVisibilityCaller(req as AuthenticatedRequest);
      if (!canViewProject(targetFound.project, caller)) {
        return res.status(404).json({ error: `Target agent not found: ${resolvedTargetAgentId}` });
      }
      if (isQaAgent(targetFound.agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);
      if (isProductAgent(targetFound.agent)) {
        return res.status(403).json(PRODUCT_AGENT_NO_TICKETS);
      }
      if (isOutreachAgent(targetFound.agent)) {
        return res.status(403).json(OUTREACH_AGENT_CHAT_REFUSAL);
      }

      if (autoStart && !handleChat) {
        return res.status(503).json({
          error: 'Auto-start is not available — chat handler is not initialized',
        });
      }

      const sourceFound = findAgent(sourceSession.agent_id);
      const sourceAgentName = sourceFound?.agent?.name || sourceSession.agent_id;

      let sourceMessages: MessageRow[] = [];
      try {
        sourceMessages = stmts.getMessages.all(sourceSessionId) as MessageRow[];
      } catch (err) {
        // A follow-up with no quoted context is still more useful than a 500 —
        // the operator's own prompt survives.
        console.warn(
          `[session-follow-up] getMessages failed (${sourceSessionId}):`,
          err instanceof Error ? err.message : String(err),
        );
      }

      const summary = findLatestFinalizeSummary(sourceMessages);
      const transcript = summary
        ? null
        : buildTranscript(sourceMessages.slice(-MAX_FOLLOW_UP_TRANSCRIPT_MESSAGES), {
            agentName: sourceAgentName,
          });

      let prUrl: string | null = null;
      try {
        const pushedRun = stmts.getPushedFinalizeRunForSession.get(sourceSessionId) as
          | FinalizeRunRow
          | undefined;
        prUrl = pushedRun?.pr_url ?? null;
      } catch {
        prUrl = null;
      }

      const seedContent = buildFollowUpSeedMessage({
        sourceAgentName,
        sourceSessionName: sourceSession.name,
        prompt,
        summary,
        transcript,
        prUrl,
      });

      const targetAgent = targetFound.agent;
      const newSessionId = uuidv4();
      const ownerUid = getSessionOwner(sourceSessionId);
      const { engine, model } = resolveAgentSpawnEngineAndModel(
        config,
        { id: resolvedTargetAgentId, engine: targetAgent.engine, model: targetAgent.model },
        ownerUid,
        { projectMode: getProjectMode(targetFound.project) },
      );
      const wt = defaultSessionUseWorktreeFlag(targetFound.project);
      stmts.createSession.run(
        newSessionId,
        resolvedTargetAgentId,
        buildFollowUpSessionName(sourceSession.name),
        engine,
        model,
        wt,
        0,
        1,
      );
      // Same rule as forward: the caller already owns the source (enforced by
      // the prefix middleware), and the quoted context stays with that user.
      inheritOwnerFromSession(newSessionId, sourceSessionId);

      // handleChat stores the user message itself, so pre-storing on the
      // auto-start path would duplicate it.
      let seededMessageId: string | null = null;
      if (!autoStart) {
        seededMessageId = uuidv4();
        stmts.addMessage.run(
          seededMessageId,
          newSessionId,
          'user',
          seedContent,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        );
        stmts.touchSession.run(newSessionId);
      }

      const newSession = stmts.getSession.get(newSessionId) as SessionRow;
      const newSessionWire = enrichSessionForClient(newSession, stmts);

      // Reuses the forward event so every client's existing sidebar-splice and
      // navigation handling picks the new session up unchanged.
      deps.broadcast({
        type: 'session_forwarded',
        sourceSessionId,
        targetAgentId: resolvedTargetAgentId,
        session: newSessionWire,
        forwardedMessageId: seededMessageId,
        followUp: true,
      });

      if (autoStart && handleChat) {
        void handleChat(null, {
          type: 'chat',
          agentId: resolvedTargetAgentId,
          sessionId: newSessionId,
          content: seedContent,
          ...promptSender(req, findAgent(resolvedTargetAgentId)?.project),
        }).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[follow-up] handleChat rejected for session ${newSessionId}: ${message}`);
        });
      }

      res.status(201).json({ session: newSessionWire, seededMessageId });
    } catch (err) {
      console.error('Follow-up session error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Move a session between the Hub and one of its owner's machines. The
  // work runs in the background and reports in the session stream.
  router.post('/api/sessions/:sessionId/move', (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const parsed = SessionMoveBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'Send { to: "cloud" } or { to: "machine", machineId }.' });
    }
    const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session || session.deleted_at) return res.status(404).json({ error: 'Session not found' });
    const found = findAgent(session.agent_id);
    if (!found) return res.status(404).json({ error: 'Agent not found' });
    const userId = desktopCallerUserId(req);
    const moveOpts = { teardownHubRuntime: teardownSessionRuntime };
    const result =
      parsed.data.to === 'cloud'
        ? startMoveToHub(deps, { project: found.project, session, userId }, moveOpts)
        : startMoveToMachine(
            deps,
            {
              project: found.project,
              session,
              userId,
              machineId: parsed.data.machineId,
              agentRole: (found.agent as { role?: string | null }).role ?? null,
              workflowProject: isWorkflowProject(found.project),
            },
            moveOpts,
          );
    if (!result.ok) {
      return res.status(result.status).json({ error: result.message, code: result.error });
    }
    return res.status(202).json({ ok: true, message: result.message });
  });

  router.post('/api/sessions/:sessionId/ship', async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    try {
      const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (!session) return res.status(404).json({ error: 'Session not found' });

      const agentLookup = findAgent(session.agent_id);
      if (!agentLookup) return res.status(404).json({ error: 'Agent not found' });

      const { project, agent } = agentLookup;
      const result = triggerSessionShip({
        sessionId,
        session,
        project,
        agent,
        stmts,
        broadcast,
        activeProcesses,
        handleChat,
      });
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error, code: result.code });
      }
      return res.json({ ok: true });
    } catch (err) {
      console.error(`[session-ship] Error for session ${sessionId}:`, (err as Error).message);
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  return router;
}
