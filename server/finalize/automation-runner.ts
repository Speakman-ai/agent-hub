/**
 * Fire-and-forget Finalize automation — auto-start on session end and
 * auto-push when a run reaches ready_to_push.
 */
import { settleSessionRetarget } from '../session-retarget.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type {
  FinalizeRunRow,
  KanbanCardRow,
  KanbanEpicRow,
  Project,
  PullRequestRow,
  RouteDeps,
  SessionRow,
  ActiveTaskRow,
} from '../types.js';
import { resolveShouldAutoMerge } from '../auto-merge.js';
import { buildNativePrUrl } from '../native-pr/url.js';
import { bareRepoPath, hostedRepoExists } from '../native-pr/host.js';
import { revParse } from '../native-pr/git-read.js';
import { isRetryableMergeBlock } from '../native-pr/merge-block.js';
import { autoGitChildEnv, resolveOrgOwnerGithubToken } from '../auto-git.js';
import { AUTO_MERGE_ACTOR, autoMergeReadyPr } from './auto-merge-ready-pr.js';
import { tryAutoMergeArmedNativePr } from '../native-pr/auto-merge-armed.js';
import { handleGithubCardOnMerge } from '../github-card-on-merge.js';
import { ensureKanbanCardForSession } from './ensure-kanban-card.js';
import { isFinalizeRunPushInProgress, runFinalizePush } from './push-run.js';
import { acquirePushLock, type PushLockStmts } from './push-lock.js';
import { resolveFinalizeBaseBranchForCard } from './resolve-base-branch.js';
import { startFinalizeRunBackground } from './trigger-run.js';
import {
  sessionAllowsRepeatFinalizePush,
  sessionIsLockedAfterFinalizePush,
} from './post-push-session-lock.js';
import {
  resolveSessionFinalizeAutomation,
  shouldAutoPushAfterReady,
  shouldAutoStartFinalize,
  shouldEnableAutoMergeForAutomation,
} from './automation.js';
import { getSessionCommittableChanges } from './worktree-changes.js';
import {
  headPushRefusal,
  readPrMergeIntent,
  writePrAwaitingMergeTimeline,
  type PrMergeIntent,
  type PrWaitReason,
} from './pr-merge-intent.js';
import { enforceAutopilotExpiry } from '../session-autopilot.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import { resolveFinalizeGateBase } from './resolve-base-branch.js';
import { flakeGateBlocksAutoPush, parseFlakeGate } from './flake-recovery.js';
import { sessionBlocksFinalize } from '../project-mode-guards.js';
import { isAutopilotModeActive } from '../session-mode.js';
import { FINALIZE_TERMINAL_STATUSES as TERMINAL_STATUS_LIST } from './terminal-statuses.js';
import { isSessionChatBusy } from '../session-chat-busy.js';

const execFileAsync = promisify(execFile);

let routeDeps: RouteDeps | null = null;

export function setFinalizeAutomationRouteDeps(deps: RouteDeps): void {
  routeDeps = deps;
}

function prNumberFromUrl(prUrl: string): number | undefined {
  const match = prUrl.match(/\/pulls?\/(\d+)/);
  if (!match) return undefined;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Auto-merge a Finalize-pushed PR for the "Merge Automatically" level.
 * Dispatches by host: native Hub PRs merge in-process via NativePrService;
 * github.com PRs merge (or enable native auto-merge) through `gh`. See
 * auto-merge-ready-pr.ts — `gh pr merge` cannot touch a Hub-hosted repo, so
 * routing every PR through it left native PRs open with all checks green.
 */
type AutoMergeAttempt =
  | { kind: 'merged' }
  | { kind: 'pending' }
  | { kind: 'checks_pending' }
  | { kind: 'blocked'; detail: string }
  | { kind: 'skipped' };

async function autoMergeFinalizedPr(
  prUrl: string,
  project: Project,
  override: boolean | undefined,
  cwd: string,
): Promise<AutoMergeAttempt> {
  if (!routeDeps) return { kind: 'skipped' };
  const deps = routeDeps;
  if (!resolveShouldAutoMerge(override, project.githubWorkflow)) return { kind: 'skipped' };
  try {
    // Resolve the GitHub token lazily — only when the dispatcher actually
    // runs `gh` (the github.com branch). Native Hub PRs merge in-process and
    // need no GitHub credentials; a Hub-hosted project without a GitHub repo
    // configured must not fail token resolution before reaching that path.
    const outcome = await autoMergeReadyPr({
      prUrl,
      project,
      nativePr: deps.nativePr,
      // The turn-error checks before this call and the merge are separated by
      // git awaits: a turn can error, or another session can push a new head.
      // Judge the session that published the exact commit landing, at the
      // last moment.
      landGuard: (land) => headPushRefusal(deps.stmts, project.id, land?.headSha),
      runGh: async (args) => {
        const token = await resolveOrgOwnerGithubToken(deps.config, project.githubRepo ?? null);
        const env = autoGitChildEnv(token);
        return execFileAsync('gh', args, { cwd, env, timeout: 15_000, maxBuffer: 1024 * 1024 });
      },
    });
    console.log(`[finalize-automation] ${outcome.note}`);
    if (outcome.source === 'github' && outcome.merged) {
      handleGithubCardOnMerge(
        { stmts: deps.stmts, broadcast: deps.broadcast },
        {
          projectId: project.id,
          prUrl,
          prNumber: prNumberFromUrl(prUrl),
          mergedBy: AUTO_MERGE_ACTOR,
          mergeMethod: 'squash',
        },
      );
    }
    if (outcome.merged) return { kind: 'merged' };
    // GitHub finishes the merge itself once its checks pass.
    return outcome.autoEnabled ? { kind: 'pending' } : { kind: 'blocked', detail: outcome.note };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // A "checks still running" block is NOT a failure — native PRs have no
    // `gh pr merge --auto`, so we defer and re-attempt from the checks-passed
    // hook (maybeAutoMergeAfterChecks) once the in-flight run goes green.
    // Without this, a one-shot auto-merge that raced an in-flight required
    // check left the PR stranded open forever.
    if (isRetryableMergeBlock(msg)) {
      console.log(
        `[finalize-automation] Auto-merge deferred for ${prUrl}: ${msg} — ` +
          `will retry when checks pass`,
      );
      return { kind: 'checks_pending' };
    }
    console.warn(`[finalize-automation] Auto-merge failed for ${prUrl}: ${msg}`);
    return { kind: 'blocked', detail: mergeBlockDetail(msg) };
  }
}

/** `native merge failed for <url> (status 409): <reason>` → `<reason>`. */
function mergeBlockDetail(msg: string): string {
  const m = /\(status \d+\):\s*(.+)$/s.exec(msg);
  return (m ? m[1] : msg).split('\n')[0].trim().slice(0, 200);
}

/**
 * Re-attempt a deferred native Auto-Merge once a PR head's checks pass.
 *
 * Fired from the CI-completion seam (`push-ci.ts` `setChecksPassedHook`) when a
 * `git_push`/`pr_push` run for a hosted-repo head concludes success. Native
 * PRs have no `gh pr merge --auto`, so a one-shot auto-merge that raced an
 * in-flight required check would otherwise leave the PR open with no recovery.
 *
 * Gated on the PR's ORIGINATING session being at automation level `merge`: the
 * full push run is the one row carrying this PR's url, and its session sets the
 * level. The re-attempt re-evaluates `mergeBlockedReason` against the live
 * head, so it only merges when genuinely mergeable (checks green + review
 * satisfied) — a head that advanced past validation stays gated, never
 * stale-merged. Idempotent: once merged the PR is closed and the head branch
 * gone, so a later checks-passed event finds no open PR and no-ops.
 */
export async function maybeAutoMergeAfterChecks(args: {
  project: Project;
  branch: string;
}): Promise<void> {
  if (!routeDeps) return;
  const deps = routeDeps;
  if (args.project.gitHost !== 'agenthub') return;

  const pr = deps.stmts.getOpenPullRequestByHeadBranch.get(args.project.id, args.branch) as
    | PullRequestRow
    | undefined;
  if (!pr) return;

  const prUrl = buildNativePrUrl(args.project.id, pr.number);

  // PR-level arming (PR-page toggle or `git push -o automerge`) is independent
  // of any originating session's automation level: if the PR itself is armed,
  // merge it now that its checks are green and stop — never fall through to the
  // session/github dispatch for an armed native PR.
  if (pr.auto_merge === 1) {
    if (deps.nativePr) {
      const outcome = await tryAutoMergeArmedNativePr(
        { stmts: deps.stmts, nativePr: deps.nativePr },
        { project: args.project, number: pr.number },
      );
      if (outcome.merged) {
        console.log(`[native-pr] auto-merge completed for ${prUrl} after checks passed`);
      } else if (outcome.reason) {
        console.log(`[native-pr] auto-merge for ${prUrl} still blocked: ${outcome.reason}`);
      }
    }
    return;
  }

  // The pushing session's own level was reset to manual by the post-push
  // lock, so read the level each push recorded instead.
  const intent = readPrMergeIntent(deps.stmts, prUrl);
  if (!intent.merge || !intent.headSessionId) return;

  // The session that produced the current head owns the turn-error gate.
  const session = deps.stmts.getSession.get(intent.headSessionId) as SessionRow | undefined;
  if (!session) return;
  // The push this merge finishes may predate an errored turn; same gate as auto-push.
  if (sessionTurnErrorBlocksAutomation(session, session.id, 'auto-merge')) return;

  console.log(
    `[finalize-automation] checks passed for ${prUrl} — re-attempting deferred auto-merge`,
  );
  await autoMergeFinalizedPr(prUrl, args.project, true, session.worktree_path ?? process.cwd());
}

export type BootMergeRecoveryOutcome =
  | { kind: 'merged' }
  | { kind: 'skipped'; reason: string }
  | { kind: 'waiting'; reason: string };

export interface BootMergeRecoveryResult {
  prUrl: string;
  outcome: BootMergeRecoveryOutcome;
}

const BOOT_MERGE_PAGE = 200;

function listOpenNativePrs(projectId: string): PullRequestRow[] {
  const out: PullRequestRow[] = [];
  for (let offset = 0; ; offset += BOOT_MERGE_PAGE) {
    const page = routeDeps!.stmts.listPullRequestsForProject.all(
      projectId,
      'open',
      'open',
      'open',
      BOOT_MERGE_PAGE,
      offset,
    ) as PullRequestRow[];
    out.push(...page);
    if (page.length < BOOT_MERGE_PAGE) return out;
  }
}

/**
 * The PR's session already posted this exact note (an earlier boot, or the
 * push itself): don't repeat it on every restart.
 */
function lastNoteIs(sessionId: string | null, prUrl: string, reason: string): boolean {
  if (!sessionId) return true;
  const last = routeDeps!.stmts.getLastMessage.get(sessionId) as
    | { role: string; metadata: string | null }
    | undefined;
  if (last?.role !== 'system' || !last.metadata) return false;
  try {
    const meta = JSON.parse(last.metadata) as { kind?: string; reason?: string; prUrl?: string };
    return meta.kind === 'pr_awaiting_merge' && meta.reason === reason && meta.prUrl === prUrl;
  } catch {
    return false;
  }
}

async function recoverOneDroppedMerge(
  project: Project,
  pr: PullRequestRow,
  prUrl: string,
): Promise<BootMergeRecoveryOutcome> {
  const deps = routeDeps!;
  // An armed PR merges through the PR-level path and its scheduled sweep.
  if (pr.auto_merge === 1) return { kind: 'skipped', reason: 'armed on the PR itself' };

  const intent = readPrMergeIntent(deps.stmts, prUrl);
  if (!intent.merge) return { kind: 'skipped', reason: 'no push to it was made at Auto Merge' };
  if (!intent.headSessionId) {
    return { kind: 'skipped', reason: "can't tell which push produced the head" };
  }

  const runs = deps.stmts.listPushedFinalizeRunsByPrUrl.all(prUrl) as FinalizeRunRow[];
  const last = runs[runs.length - 1];
  // A person's push of a validated head waits for a person (the push said so).
  if (last?.pushed_by_automation !== 1) {
    return { kind: 'skipped', reason: 'the last push was not made by automation' };
  }
  const recordedHead = last.pushed_head_sha ?? null;
  if (!recordedHead) return { kind: 'skipped', reason: 'the last push recorded no head commit' };
  const liveHead =
    (await revParse(bareRepoPath(project.id), `refs/heads/${pr.head_branch}`)) ?? pr.head_sha;
  if (liveHead !== recordedHead) {
    return {
      kind: 'skipped',
      reason: `head ${String(liveHead).slice(0, 12)} is not the one Finalize pushed (${recordedHead.slice(0, 12)})`,
    };
  }

  const session = deps.stmts.getSession.get(intent.headSessionId) as SessionRow | undefined;
  if (!session) return { kind: 'skipped', reason: 'the session that pushed the head is gone' };
  if (session.last_turn_error) {
    const sessionIds = [session.id, intent.originSessionId].filter(
      (id) => !lastNoteIs(id, prUrl, 'turn_error'),
    );
    writePrAwaitingMergeTimeline(
      { stmts: deps.stmts, broadcast: deps.broadcast },
      { sessionIds, prUrl, reason: { kind: 'turn_error' } },
    );
    return { kind: 'skipped', reason: "the pushing session's last turn ended in an error" };
  }

  const merge = await autoMergeFinalizedPr(
    prUrl,
    project,
    true,
    session.worktree_path ?? process.cwd(),
  );
  switch (merge.kind) {
    case 'merged':
      return { kind: 'merged' };
    case 'checks_pending':
      return { kind: 'waiting', reason: 'checks on the head are still pending' };
    case 'blocked':
      return { kind: 'waiting', reason: merge.detail };
    default:
      return { kind: 'skipped', reason: 'auto-merge is off for this project' };
  }
}

/**
 * Boot step: finish automated merges a restart dropped. An automated push
 * whose head Finalize already validated runs no push CI, so no checks-passed
 * event would retry a merge the restart cut off, and the PR would wait for a
 * person. Each open native PR with Auto Merge intent, whose live head is the
 * one its last Finalize push recorded, goes through the same
 * `autoMergeFinalizedPr` path as the checks-passed retry, so every gate
 * applies: the pushing session's turn error, branch protection on that head,
 * the per-PR merge lock, the land guard and the durable merge intent. A
 * merged PR is no longer open, so a second boot finds nothing to do.
 *
 * Run after `reconcileMergeIntents`, so a merge that landed before the
 * restart is recorded first.
 */
export async function recoverDroppedMergesOnBoot(
  projects: Project[],
): Promise<BootMergeRecoveryResult[]> {
  if (!routeDeps || !routeDeps.nativePr) return [];
  const results: BootMergeRecoveryResult[] = [];
  for (const project of projects) {
    if (project.gitHost !== 'agenthub' || !hostedRepoExists(project.id)) continue;
    let prs: PullRequestRow[];
    try {
      prs = listOpenNativePrs(project.id);
    } catch (err) {
      console.warn(`[finalize-automation] boot merge recovery: ${project.id}: ${errText(err)}`);
      continue;
    }
    for (const pr of prs) {
      const prUrl = buildNativePrUrl(project.id, pr.number);
      let outcome: BootMergeRecoveryOutcome;
      try {
        outcome = await recoverOneDroppedMerge(project, pr, prUrl);
      } catch (err) {
        outcome = { kind: 'skipped', reason: errText(err) };
      }
      results.push({ prUrl, outcome });
      console.log(
        `[finalize-automation] boot merge recovery ${prUrl}: ` +
          (outcome.kind === 'merged' ? 'merged' : `${outcome.kind}, ${outcome.reason}`),
      );
    }
  }
  return results;
}

/**
 * True (and logs why) when the session's last turn ended in an engine/API
 * error — see `sessions.last_turn_error` (written by chat.ts via
 * `server/turn-error.ts`). Blocks fire-and-forget automation only; manual
 * Finalize routes do not consult this flag.
 */
function sessionTurnErrorBlocksAutomation(
  session: SessionRow,
  sessionId: string,
  action: 'auto-start' | 'auto-push' | 'auto-merge',
): boolean {
  const lastTurnError = session.last_turn_error;
  if (!lastTurnError) return false;
  console.warn(
    `[finalize-automation] Skipping ${action} session=${sessionId}: last turn ended in error ` +
      `(${lastTurnError.slice(0, 200)}). Waiting for a clean turn or a manual Finalize run.`,
  );
  return true;
}

/**
 * True (and logs why) when the user has more chat pending for this session: a
 * queued or interrupt-now message, or a turn already running. Finalize locks
 * the worktree and `drainQueue` refuses to run while it is locked, so starting
 * a run here would park the user's message behind rebase, review and checks.
 * The next clean turn end re-evaluates auto-start.
 */
function sessionPendingChatBlocksAutomation(sessionId: string): boolean {
  if (!routeDeps) return true;
  const queued = routeDeps.stmts.countQueuedMessages.get(sessionId) as { n?: number } | undefined;
  const queuedCount = queued?.n ?? 0;
  const task = routeDeps.stmts.getActiveTask.get(sessionId) as ActiveTaskRow | undefined;
  const busy = isSessionChatBusy(sessionId, routeDeps.activeProcesses ?? new Map(), task);
  if (queuedCount === 0 && !busy) return false;
  console.warn(
    `[finalize-automation] Skipping auto-start session=${sessionId}: chat pending ` +
      `(queued=${queuedCount}, turnRunning=${busy}). Waiting for the next turn end.`,
  );
  return true;
}

function sessionPostFinalizePushBlocksAutomation(
  sessionId: string,
  action: 'auto-start' | 'auto-push',
): boolean {
  if (!routeDeps) return true;
  const session = routeDeps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!sessionIsLockedAfterFinalizePush(routeDeps.stmts, session)) return false;
  console.warn(
    `[finalize-automation] Skipping ${action} session=${sessionId}: session already pushed ` +
      `code through Finalize and is locked in ask mode.`,
  );
  return true;
}

async function loadSessionContext(sessionId: string): Promise<{
  session: SessionRow;
  project: Project;
  card: KanbanCardRow;
} | null> {
  if (!routeDeps) return null;
  const session = routeDeps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!session?.worktree_path) return null;
  const lookup = routeDeps.findAgent(session.agent_id);
  if (!lookup) return null;
  const { card } = ensureKanbanCardForSession(
    {
      stmts: routeDeps.stmts,
      broadcast: routeDeps.broadcast,
      findAgent: routeDeps.findAgent,
    },
    { projectId: lookup.project.id, session, createdBy: null },
  );
  return { session, project: lookup.project, card };
}

/**
 * At end of turn / changes_ready: start Finalize when the session's automation
 * level is review, push, or merge. This is driven by the level alone and fires
 * for interactive (human-driven) sessions as well as autonomous/kanban-assigned
 * ones — selecting "Build and Review" / "Build and Push" / "Auto Merge" is an
 * explicit per-session opt-in that is honored at the end of each turn. Changing
 * the dropdown does NOT itself start a run (see the sessions PATCH handler); the
 * chosen level only takes effect at the next end-of-turn auto-commit.
 */
export async function maybeAutoStartFinalizeForSession(sessionId: string): Promise<void> {
  if (!routeDeps) return;
  if (sessionPostFinalizePushBlocksAutomation(sessionId, 'auto-start')) return;
  if (sessionPendingChatBlocksAutomation(sessionId)) return;
  const ctx = await loadSessionContext(sessionId);
  if (!ctx) return;
  if (sessionBlocksFinalize(ctx.project, ctx.session)) return;

  // Autopilot deadline gate — fires even for a session that never pushed and
  // for a turn that over-ran the clock. When expired, persists the state and
  // posts the stop notice (no model turn); no further Finalize starts.
  if (enforceAutopilotExpiry({ deps: routeDeps, session: ctx.session }).blocked) return;

  // Fail-closed turn-error gate: if the session's last turn ended in an
  // upstream engine/API error (e.g. "API Error: The socket connection was
  // closed unexpectedly"), the worktree may hold a half-finished change set.
  // Never auto-start Finalize on it — wait for a clean turn (the transient
  // auto-retry in chat.ts usually provides one) or an explicit manual run.
  if (sessionTurnErrorBlocksAutomation(ctx.session, sessionId, 'auto-start')) return;

  const level = resolveSessionFinalizeAutomation(ctx.session);
  if (!shouldAutoStartFinalize(level)) return;

  const gateBase = resolveFinalizeGateBase({
    card: ctx.card,
    session: await settleSessionRetarget({
      session: ctx.session,
      clear: () => routeDeps!.stmts.clearSessionPendingRetarget.run(ctx.session.id),
    }),
    worktreePath: ctx.session.worktree_path,
    getEpic: (epicId) => routeDeps!.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
  });
  // Fail closed for auto-start: an unresolved authoritative base or an empty
  // net diff vs the real target must not silently kick off Finalize.
  const committable = await getSessionCommittableChanges(
    await sessionWorktreeIoFor(sessionId, ctx.session.worktree_path!),
    { base: gateBase },
  );
  if (!committable.ok) return;

  // Re-check after the await above. End-of-turn auto-start can overlap the
  // first run's push: the entry hasPushed gate passes, then push marks the
  // session pushed while we are still probing the worktree. Without this
  // second look, agent_block opens a *new* run keyed on the post-review HEAD
  // (idempotency uses kickoff HEAD, not the pushed row's original SHA) and
  // re-enters rebase/review hell on an already-shipped session.
  if (sessionPostFinalizePushBlocksAutomation(sessionId, 'auto-start')) return;

  const latest = routeDeps.stmts.getLatestFinalizeRunForSession.get(sessionId) as
    | FinalizeRunRow
    | undefined;
  if (latest?.status === 'ready_to_push' && shouldAutoPushAfterReady(level)) {
    void maybeAutoPushReadyFinalizeRun({ sessionId, runId: latest.id });
    return;
  }
  // Normal sessions Finalize once. Autopilot must start a new run after each
  // follow-up commit — the post-push lock is already skipped for that mode, and
  // getSessionCommittableChanges above requires unpushed commits. Same-HEAD
  // kickoff still reuses the finished run (agent_block idempotency).
  if (latest?.status === 'pushed' && !sessionAllowsRepeatFinalizePush(ctx.session)) return;

  // The worktree probe above awaits git; a message sent meanwhile must win.
  if (sessionPendingChatBlocksAutomation(sessionId)) return;

  const started = await startFinalizeRunBackground(routeDeps, {
    project: ctx.project,
    card: ctx.card,
    session: ctx.session,
    triggerSource: 'agent_block',
    triggeredByUserId: 'automation',
  });
  if (!started.ok && started.error === 'ready_to_push' && shouldAutoPushAfterReady(level)) {
    void maybeAutoPushReadyFinalizeRun({ sessionId, runId: started.runId! });
  }
}

/**
 * What an auto-push attempt did:
 * - `pushed`: the push went through (and any auto-merge ran).
 * - `push_failed`: the push ran and failed; `stillParked` says whether the
 *   run is back at ready_to_push (e.g. a busy landing slot) or finished.
 * - `deferred`: a transient gate (landing lock, turn error, context, run not
 *   parked right now); nothing was pushed and a later pass may succeed.
 * - `blocked`: a standing gate that only a human can clear (automation
 *   level, expiry, flake gate, post-push lock, non-shipping session).
 */
export type AutoPushReadyOutcome =
  | { kind: 'pushed' }
  | { kind: 'push_failed'; error: string; stillParked: boolean }
  | { kind: 'deferred'; reason: string }
  | { kind: 'blocked'; reason: string };

/**
 * When a run parks at ready_to_push, auto-push (and optionally auto-merge)
 * if the session automation level allows it.
 */
export async function maybeAutoPushReadyFinalizeRun(args: {
  sessionId: string;
  runId: string;
}): Promise<void> {
  await autoPushReadyFinalizeRun(args);
}

function runIsParked(runId: string): boolean {
  const run = routeDeps?.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  return run?.status === 'ready_to_push';
}

/** {@link maybeAutoPushReadyFinalizeRun}, reporting what happened. Never throws. */
export async function autoPushReadyFinalizeRun(args: {
  sessionId: string;
  runId: string;
}): Promise<AutoPushReadyOutcome> {
  if (!routeDeps) return { kind: 'deferred', reason: 'Finalize automation is not ready yet' };
  if (sessionPostFinalizePushBlocksAutomation(args.sessionId, 'auto-push')) {
    return { kind: 'blocked', reason: 'the session already shipped' };
  }
  let ctx: Awaited<ReturnType<typeof loadSessionContext>>;
  try {
    ctx = await loadSessionContext(args.sessionId);
  } catch (err) {
    return { kind: 'deferred', reason: `could not load the session: ${errText(err)}` };
  }
  if (!ctx) return { kind: 'deferred', reason: 'could not load the session context' };
  if (sessionBlocksFinalize(ctx.project, ctx.session)) {
    return { kind: 'blocked', reason: 'this session does not ship through Finalize' };
  }

  // Autopilot deadline gate — a run parked at ready_to_push must not auto-push
  // once the session's time is up (or it already stopped).
  if (enforceAutopilotExpiry({ deps: routeDeps, session: ctx.session }).blocked) {
    return { kind: 'blocked', reason: 'Autopilot has stopped or its time is up' };
  }

  // Same fail-closed gate as auto-start: a ready_to_push run parked before
  // the errored turn must not auto-push/auto-merge over it.
  if (sessionTurnErrorBlocksAutomation(ctx.session, args.sessionId, 'auto-push')) {
    return { kind: 'deferred', reason: 'the last turn ended in an engine error' };
  }

  const level = resolveSessionFinalizeAutomation(ctx.session);
  if (!shouldAutoPushAfterReady(level)) {
    return { kind: 'blocked', reason: 'the parked run waits for a manual push' };
  }

  const run = routeDeps.stmts.getFinalizeRun.get(args.runId) as FinalizeRunRow | undefined;
  if (!run || run.status !== 'ready_to_push') {
    return { kind: 'deferred', reason: `run ${args.runId} is not parked at ready_to_push` };
  }

  // Flake-recovery gate (fail-closed): block auto-push/auto-merge unless the
  // run's flake gate is proven `clean`. A `flake_recovered` run laundered an
  // earlier failure into green; a `blocked` run could not be classified (its
  // per-round history failed to persist or was unreadable). Neither is
  // auto-merge-safe — both require an explicit human push to acknowledge.
  if (flakeGateBlocksAutoPush(run)) {
    const gate = parseFlakeGate(run.flake_recovered_jobs);
    console.warn(
      `[finalize-automation] Skipping auto-push session=${args.sessionId} run=${args.runId}: ` +
        `flake gate status=${gate.status}` +
        (gate.reason ? ` (${gate.reason})` : '') +
        ` requires explicit human acknowledgement (manual push)`,
    );
    return { kind: 'blocked', reason: `flake gate ${gate.status} needs a manual push` };
  }

  // Hold the (project, base) landing lock across push AND merge. Under
  // Merge Automatically the merge is what actually moves the base, so a lock
  // released at push time would let a second run evaluate base drift against
  // a base this run is about to change. `runFinalizePush` takes the same lock
  // by the same run id, which is re-entrant and releases nothing.
  let lock: Awaited<ReturnType<typeof acquirePushLock>>;
  let lockBaseBranch: string;
  try {
    lockBaseBranch = await resolveFinalizeBaseBranchForCard({
      card: ctx.card,
      session: ctx.session,
      worktreePath: ctx.session.worktree_path ?? '',
      getEpic: (epicId) => routeDeps!.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
    });
    lock = await acquirePushLock({
      stmts: routeDeps.stmts as PushLockStmts,
      projectId: ctx.project.id,
      baseBranch: lockBaseBranch,
      holderRunId: run.id,
    });
  } catch (err) {
    return { kind: 'deferred', reason: `could not take the landing lock: ${errText(err)}` };
  }
  if (!lock.ok) {
    // Non-terminal: the run stays ready_to_push, so the next automation pass
    // or a human push picks it up once the current holder lands.
    console.warn(
      `[finalize-automation] Auto-push deferred session=${args.sessionId} run=${args.runId}: ` +
        `landing lock for ${ctx.project.id}/${lockBaseBranch} held by run=${lock.heldBy ?? 'unknown'}`,
    );
    return { kind: 'deferred', reason: `landing lock held by run ${lock.heldBy ?? 'unknown'}` };
  }

  try {
    let outcome: Awaited<ReturnType<typeof runFinalizePush>>;
    try {
      outcome = await runFinalizePush({
        deps: routeDeps,
        project: ctx.project,
        run,
        card: ctx.card,
        session: ctx.session,
        automated: true,
      });
    } catch (err) {
      return { kind: 'push_failed', error: errText(err), stillParked: runIsParked(run.id) };
    }
    if (!outcome.ok) {
      console.warn(
        `[finalize-automation] Auto-push failed session=${args.sessionId} run=${args.runId}: ${outcome.message ?? outcome.error}`,
      );
      return {
        kind: 'push_failed',
        error: outcome.error ?? outcome.message ?? 'push failed',
        stillParked: runIsParked(run.id),
      };
    }
    if (!outcome.prUrl) return { kind: 'pushed' };
    const prUrl = outcome.prUrl;
    // A resolve session pushing to a PR an Auto Merge session opened carries
    // that PR's merge intent, so the PR doesn't wait on a human.
    const intent = safeReadPrMergeIntent(prUrl);
    const notify = (reason: PrWaitReason): void =>
      writePrAwaitingMergeTimeline(
        { stmts: routeDeps!.stmts, broadcast: routeDeps!.broadcast },
        { sessionIds: [args.sessionId, intent?.originSessionId], prUrl, reason },
      );
    if (!shouldEnableAutoMergeForAutomation(level) && !intent?.merge) {
      notify({ kind: 'manual_merge' });
      return { kind: 'pushed' };
    }
    // A turn can error while the push runs; the gate above read the session
    // before it. Re-read so the merge never follows an errored turn. The PR
    // stays open for a person or a later checks-passed retry to merge.
    const fresh = routeDeps.stmts.getSession.get(args.sessionId) as SessionRow | undefined;
    if (fresh && sessionTurnErrorBlocksAutomation(fresh, args.sessionId, 'auto-merge')) {
      notify({ kind: 'turn_error' });
      return { kind: 'pushed' };
    }
    // Awaited, not fire-and-forget: the merge must complete inside the lock
    // hold. `autoMergeFinalizedPr` swallows its own failures.
    const merge = await autoMergeFinalizedPr(prUrl, ctx.project, true, ctx.session.worktree_path!);
    if (merge.kind === 'checks_pending') notify({ kind: 'checks_pending' });
    else if (merge.kind === 'blocked') notify({ kind: 'blocked', detail: merge.detail });
    return { kind: 'pushed' };
  } finally {
    lock.handle.release();
  }
}

function safeReadPrMergeIntent(prUrl: string): PrMergeIntent | null {
  if (!routeDeps) return null;
  try {
    return readPrMergeIntent(routeDeps.stmts, prUrl);
  } catch (err) {
    console.warn(`[finalize-automation] could not read merge intent for ${prUrl}: ${errText(err)}`);
    return null;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A mainline session's landing slot went back to `idle`. If a validated run
 * was refused while the slot was busy, it is still parked at ready_to_push:
 * push it now (subject to the usual auto-push gates).
 */
export function retryParkedPushAfterSlotFreed(sessionId: string): void {
  if (!routeDeps) return;
  const latest = routeDeps.stmts.getLatestFinalizeRunForSession.get(sessionId) as
    | FinalizeRunRow
    | undefined;
  if (latest?.status !== 'ready_to_push') return;
  void maybeAutoPushReadyFinalizeRun({ sessionId, runId: latest.id });
}

export type MainlineAbsentRestartDecision = 'start' | 'push_parked' | 'in_flight' | 'cancelled';

/**
 * What an owed Finalize restart should do, given the session's latest run.
 * A parked `ready_to_push` run already holds the validated commit and only
 * needs pushing; an in-flight run will push on its own; a run a human
 * cancelled stays cancelled. Anything else (the failed uncertain run, an
 * `infra_error` from a restart, an older pushed run, no run) starts fresh.
 */
export function decideMainlineAbsentRestart(
  latest: Pick<FinalizeRunRow, 'status'> | undefined,
): MainlineAbsentRestartDecision {
  if (!latest) return 'start';
  if (latest.status === 'ready_to_push') return 'push_parked';
  if (latest.status === 'cancelled') return 'cancelled';
  if (!FINALIZE_TERMINAL_STATUSES.has(latest.status)) return 'in_flight';
  return 'start';
}

const FINALIZE_TERMINAL_STATUSES: ReadonlySet<string> = new Set<string>(TERMINAL_STATUS_LIST);

/**
 * An owed restart that found a parked run is settled by what the push did,
 * not by having asked for it. Only a push that went through is `accepted`;
 * a run still parked afterwards, or a transient gate, is `retry`; a standing
 * gate or a run that pushed and finished failed is `dropped` (the failed run
 * carries its own outcome, and a push that went uncertain is reconciled
 * again as a new attempt).
 */
export function restartResultFromAutoPush(
  runId: string,
  out: AutoPushReadyOutcome,
): MainlineRestartOutcome {
  switch (out.kind) {
    case 'pushed':
      return { kind: 'accepted', detail: `parked run ${runId} pushed` };
    case 'push_failed':
      return out.stillParked
        ? { kind: 'retry', detail: `push of parked run ${runId} failed: ${out.error}` }
        : { kind: 'dropped', detail: `the push of run ${runId} failed (${out.error})` };
    case 'deferred':
      return { kind: 'retry', detail: `push of parked run ${runId} deferred: ${out.reason}` };
    case 'blocked':
      return { kind: 'dropped', detail: out.reason };
  }
}

/**
 * Move Finalize forward for an idle mainline slot with no restart owed. The
 * reconciler calls this on every sweep, because nothing else would:
 *
 * - A run parked at `ready_to_push` is pushed. A push refused because its
 *   intent write failed parks the run on a slot that never leaves `idle`, so
 *   {@link retryParkedPushAfterSlotFreed} never fires.
 * - A latest run still at `pushing` with no push in progress in this process
 *   ended without recording its result (the `ready_to_push`, `pushed`, or
 *   `failed` write failed). It is parked again and pushed. A commit that
 *   already landed comes back `=` as this session's last landing and finishes
 *   `pushed` without deploying again.
 * - With no run in flight, the normal end-of-turn auto-start runs again, so
 *   committed work whose run was never created (the insert failed) gets one.
 *   That kickoff is idempotent per head (it reuses any run already created
 *   for it) and keeps every auto-start gate, so it starts nothing new for
 *   work that already has a run, or for a session that stopped or errored.
 *   It waits while an agent turn is running; the turn's end starts Finalize.
 */
export async function resumeMainlineFinalize(sessionId: string): Promise<MainlineRestartOutcome> {
  if (!routeDeps) return { kind: 'retry', detail: 'Finalize automation is not ready yet' };
  let latest = routeDeps.stmts.getLatestFinalizeRunForSession.get(sessionId) as
    | FinalizeRunRow
    | undefined;
  if (latest?.status === 'pushing' && !isFinalizeRunPushInProgress(latest.id)) {
    const sha = latest.validated_head_sha ?? latest.head_sha;
    try {
      routeDeps.stmts.markFinalizeRunReadyToPush.run(sha, latest.id);
    } catch (err) {
      return { kind: 'retry', detail: `could not re-park run ${latest.id}: ${errText(err)}` };
    }
    latest = routeDeps.stmts.getFinalizeRun.get(latest.id) as FinalizeRunRow | undefined;
  }
  if (latest?.status === 'ready_to_push') {
    return restartResultFromAutoPush(
      latest.id,
      await autoPushReadyFinalizeRun({ sessionId, runId: latest.id }),
    );
  }
  if (latest && !FINALIZE_TERMINAL_STATUSES.has(latest.status)) {
    return { kind: 'accepted', detail: `run ${latest.id} is in flight` };
  }
  if (routeDeps.activeProcesses.has(sessionId)) {
    return { kind: 'accepted', detail: 'an agent turn is running; its end starts Finalize' };
  }
  await maybeAutoStartFinalizeForSession(sessionId);
  return { kind: 'accepted', detail: 'auto-start checked' };
}

export type MainlineRestartOutcome =
  | { kind: 'accepted'; detail: string }
  | { kind: 'dropped'; detail: string }
  | { kind: 'retry'; detail: string };

/**
 * The reconciler confirmed a mainline push never reached the default branch
 * and freed the slot: validate and push the commit again with a fresh run.
 * The caller keeps the restart owed (and asks again after a backoff) until
 * this returns `accepted` or `dropped`. `ui_button` makes the kickoff open a
 * new attempt instead of de-duping onto the finished run for the same head
 * (same as boot re-trigger).
 */
export async function restartFinalizeAfterMainlineAbsent(
  sessionId: string,
): Promise<MainlineRestartOutcome> {
  if (!routeDeps) return { kind: 'retry', detail: 'Finalize automation is not ready yet' };
  const row = routeDeps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!row) return { kind: 'dropped', detail: 'the session no longer exists' };
  if (!row.worktree_path) return { kind: 'dropped', detail: 'the session has no worktree' };
  if (!isAutopilotModeActive(row)) {
    return { kind: 'dropped', detail: 'the session is no longer in Autopilot mode' };
  }
  const latest = routeDeps.stmts.getLatestFinalizeRunForSession.get(sessionId) as
    | FinalizeRunRow
    | undefined;
  const decision = decideMainlineAbsentRestart(latest);
  if (decision === 'in_flight')
    return { kind: 'accepted', detail: `run ${latest!.id} is in flight` };
  if (decision === 'cancelled') {
    return { kind: 'dropped', detail: 'the latest Finalize run was cancelled' };
  }
  const ctx = await loadSessionContext(sessionId);
  if (!ctx) return { kind: 'retry', detail: 'could not load the session context' };
  if (sessionBlocksFinalize(ctx.project, ctx.session)) {
    return { kind: 'dropped', detail: 'this session does not ship through Finalize' };
  }
  if (enforceAutopilotExpiry({ deps: routeDeps, session: ctx.session }).blocked) {
    return { kind: 'dropped', detail: 'Autopilot has stopped or its time is up' };
  }
  const level = resolveSessionFinalizeAutomation(ctx.session);
  if (!shouldAutoStartFinalize(level)) {
    return { kind: 'dropped', detail: 'Finalize automation is manual for this session' };
  }
  if (decision === 'push_parked') {
    return restartResultFromAutoPush(
      latest!.id,
      await autoPushReadyFinalizeRun({ sessionId, runId: latest!.id }),
    );
  }
  const started = await startFinalizeRunBackground(routeDeps, {
    project: ctx.project,
    card: ctx.card,
    session: ctx.session,
    triggerSource: 'ui_button',
    triggeredByUserId: 'automation',
  });
  if (started.ok) return { kind: 'accepted', detail: `run ${started.runId} started` };
  if (started.error === 'ready_to_push' && started.runId) {
    return restartResultFromAutoPush(
      started.runId,
      await autoPushReadyFinalizeRun({ sessionId, runId: started.runId }),
    );
  }
  return {
    kind: 'retry',
    detail: `Finalize did not start: ${started.error}${started.message ? ` (${started.message})` : ''}`,
  };
}
