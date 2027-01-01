/**
 * Fire-and-forget Finalize automation — auto-start on session end and
 * auto-push when a run reaches ready_to_push.
 */
import { disputedRunHoldingAutomation } from './dispute-hold.js';
import { pendingStuckReview } from './stuck-review.js';
import { atBootRetriggerCap, markRunSuperseded, noteRunNotRestarted } from './boot-retrigger.js';
import { deleteRestartResume, getRestartResume, heldRunOf } from '../restart-resumes.js';
import { isLocalLinkedSession } from '../desktop-runner/local-linked-session.js';
import { isLocalBundledServer } from '../local-mode.js';
import { isRunnerSessionRow } from '../project-link-transfer.js';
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
import { currentDbHandle, getDb, type DbHandle } from '../db.js';
import { buildNativePrUrl } from '../native-pr/url.js';
import {
  goalsRefuseAutomatedMerge,
  goalsRefuseGithubHead,
  personMergesGoals,
} from '../project-goals-merge.js';
import type { GhRunner } from '../github-auto-merge.js';
import { bareRepoPath, hostedRepoExists } from '../native-pr/host.js';
import { revParse } from '../native-pr/git-read.js';
import { isRetryableMergeBlock } from '../native-pr/merge-block.js';
import { autoGitChildEnv, resolveOrgOwnerGithubToken } from '../auto-git.js';
import { AUTO_MERGE_ACTOR, autoMergeReadyPr } from './auto-merge-ready-pr.js';
import { tryAutoMergeArmedNativePr } from '../native-pr/auto-merge-armed.js';
import { handleGithubCardOnMerge } from '../github-card-on-merge.js';
import { ensureKanbanCardForSession } from './ensure-kanban-card.js';
import { isFinalizeRunPushInProgress, runFinalizePush } from './push-run.js';
import type { FinalizePushOutcome } from './push-run.js';
import {
  acquirePushLock,
  onPushLockReleased,
  PUSH_LOCK_BUSY_ERROR,
  PUSH_LOCK_BUSY_MESSAGE,
  type PushLockStmts,
} from './push-lock.js';
import { isTransientLocalError } from '../transient-local-error.js';
import {
  RESTART_ON_REFUSALS,
  countParkedRestarts,
  parkedNoticePosted,
  resolveMaxParkedRestarts,
  resolveParkedNoticeMs,
  restartLimitReason,
  writeParkedNoticeTimeline,
  writeParkedRestartTimeline,
} from './parked-run.js';
import { resolveFinalizeBaseBranchForCard } from './resolve-base-branch.js';
import { startFinalizeRunBackground } from './trigger-run.js';
import { CLEAN_MERGE_UNCHECKED_ERROR, cleanMergeUncheckedMessage } from './clean-merge.js';
import { desktopHandoffInFlight, isDesktopRunSession } from '../desktop-runner/session-runner.js';
import { sessionIsLockedAfterFinalizePush } from './post-push-session-lock.js';
import {
  resolveSessionFinalizeAutomation,
  shouldAutoPushAfterReady,
  shouldAutoStartFinalize,
  shouldEnableAutoMergeForAutomation,
  type FinalizeAutomationLevel,
} from './automation.js';
import { noteFinalizeSkippedWithoutWorktree } from './no-worktree-notice.js';
import { getSessionCommittableChanges } from './worktree-changes.js';
import {
  AUTO_MERGE_BLOCKED_EVENT,
  headPushRefusal,
  notePersonPushWaiting,
  readPrMergeIntent,
  writePrAwaitingMergeTimeline,
  type PrMergeIntent,
  type PrWaitReason,
} from './pr-merge-intent.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import { resolveFinalizeGateBase } from './resolve-base-branch.js';
import { flakeGateBlocksAutoPush, parseFlakeGate } from './flake-recovery.js';
import { qaRefusesAutomatedMerge, qaRefusesAutomatedPush, qaRequiredForPr } from './qa-outcome.js';
import { sessionBlocksFinalize } from '../project-mode-guards.js';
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

/** `org` is the one the pull request belongs to: pushes and checks take long before this. */
async function autoMergeFinalizedPr(
  org: DbHandle,
  prUrl: string,
  project: Project,
  override: boolean | undefined,
  cwd: string,
  title?: string | null,
): Promise<AutoMergeAttempt> {
  if (!routeDeps) return { kind: 'skipped' };
  const deps = routeDeps;
  if (!resolveShouldAutoMerge(override, project.githubWorkflow)) return { kind: 'skipped' };
  // Resolve the GitHub token lazily — only when the dispatcher actually
  // runs `gh` (the github.com branch). Native Hub PRs merge in-process and
  // need no GitHub credentials; a Hub-hosted project without a GitHub repo
  // configured must not fail token resolution before reaching that path.
  const runGh: GhRunner = async (args) => {
    const token = await resolveOrgOwnerGithubToken(deps.config, project.githubRepo ?? null);
    const env = autoGitChildEnv(token);
    return execFileAsync('gh', args, { cwd, env, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  };
  // The settings can change during the up to one hour GitHub's checks take.
  const currentProject = (): Project => deps.findProject?.(project.id) ?? project;
  // While another organization is active, a project found by this id is not this one.
  const goalsProject = (): Project => (getDb() === org.db ? currentProject() : project);
  try {
    const outcome = await autoMergeReadyPr({
      prUrl,
      project,
      nativePr: deps.nativePr,
      // The turn-error checks before this call and the merge are separated by
      // git awaits: a turn can error, or another session can push a new head.
      // Judge the session that published the exact commit landing, at the
      // last moment.
      landGuard: (land) =>
        headPushRefusal(deps.stmts, project.id, land?.headSha) ??
        qaRefusesAutomatedMerge(deps.stmts, currentProject(), land.headSha),
      landCheck: (land) => goalsRefuseAutomatedMerge(org.db, deps.stmts, goalsProject(), land),
      guardGithubHead: () => qaRequiredForPr(deps.stmts, currentProject(), prUrl),
      githubHeadCheck: () =>
        personMergesGoals(goalsProject())
          ? (headSha) =>
              goalsRefuseGithubHead(org.db, deps.stmts, goalsProject(), prUrl, headSha, runGh)
          : null,
      title,
      runGh,
    });
    console.log(`[finalize-automation] ${outcome.note}`);
    // A local merge has no PR on any host; the same card side effects apply.
    if ((outcome.source === 'github' || outcome.source === 'local') && outcome.merged) {
      handleGithubCardOnMerge(
        { stmts: deps.stmts, broadcast: deps.broadcast },
        {
          projectId: project.id,
          prUrl,
          prNumber: prNumberFromUrl(prUrl),
          mergedBy: AUTO_MERGE_ACTOR,
          mergeMethod: 'squash',
          ...(outcome.staleWorktrees?.length ? { staleWorktrees: outcome.staleWorktrees } : {}),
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
  if (sessionTurnErrorBlocksAutomation(session, session.id, 'auto-merge')) {
    noteRetryRefusal([session.id, intent.originSessionId], prUrl, { kind: 'turn_error' });
    return;
  }

  console.log(
    `[finalize-automation] checks passed for ${prUrl} — re-attempting deferred auto-merge`,
  );
  const merge = await autoMergeFinalizedPr(
    currentDbHandle(),
    prUrl,
    args.project,
    true,
    session.worktree_path ?? process.cwd(),
  );
  if (merge.kind === 'blocked') {
    const noted = noteRetryRefusal([session.id, intent.originSessionId], prUrl, {
      kind: 'blocked',
      detail: merge.detail,
    });
    if (noted.length) reportAutoMergeBlocked(args.project.id, noted, prUrl, merge.detail);
  }
}

/**
 * An automated merge was refused and the PR waits for a person: tell the
 * session owner (inbox) and, for an epic worker, the epic manager. The
 * timeline note alone left a pushed session sitting with an open PR that
 * nobody was told about. Never throws.
 */
function reportAutoMergeBlocked(
  projectId: string,
  sessionIds: Array<string | null | undefined>,
  prUrl: string,
  detail: string,
): void {
  if (!routeDeps) return;
  const deps = routeDeps;
  for (const sessionId of new Set(sessionIds)) {
    if (!sessionId) continue;
    try {
      const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
      deps.broadcast({
        type: AUTO_MERGE_BLOCKED_EVENT,
        sessionId,
        projectId,
        prUrl,
        detail,
        sessionName: session?.name ?? null,
      });
      const card = deps.stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
      if (card?.epic_id) {
        const epicId = card.epic_id;
        void import('../epic-manager.js')
          .then(({ getEpicManager }) =>
            getEpicManager()?.noteWorkerEvent(epicId, {
              kind: 'merge_blocked',
              cardId: card.id,
              sessionId,
              detail: `${detail}. PR: ${prUrl}`,
            }),
          )
          .catch((err: unknown) => {
            console.warn(`[finalize-automation] could not tell the epic manager: ${errText(err)}`);
          });
      }
    } catch (err) {
      console.warn(
        `[finalize-automation] could not report the refused merge of ${prUrl}: ${errText(err)}`,
      );
    }
  }
}

/**
 * The checks-passed retry did not merge: say why on the timeline, the same
 * note the push itself posts, so the session and the editor show the refusal.
 * A session whose last message is already this note for this PR is skipped,
 * so repeated checks-passed events do not repeat it. Never throws.
 */
function noteRetryRefusal(
  sessionIds: Array<string | null | undefined>,
  prUrl: string,
  reason: Extract<PrWaitReason, { kind: 'blocked' | 'turn_error' }>,
): string[] {
  if (!routeDeps) return [];
  try {
    const fresh = [...new Set(sessionIds)].filter(
      (id): id is string => !!id && !lastNoteIs(id, prUrl, reason.kind),
    );
    if (fresh.length === 0) return [];
    writePrAwaitingMergeTimeline(
      { stmts: routeDeps.stmts, broadcast: routeDeps.broadcast },
      { sessionIds: fresh, prUrl, reason },
    );
    return fresh;
  } catch (err) {
    console.warn(
      `[finalize-automation] could not note the refused merge of ${prUrl}: ${errText(err)}`,
    );
    return [];
  }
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
  const org = currentDbHandle();
  // An armed PR merges through the PR-level path and its scheduled sweep.
  if (pr.auto_merge === 1) return { kind: 'skipped', reason: 'armed on the PR itself' };

  const intent = readPrMergeIntent(deps.stmts, prUrl);
  if (!intent.merge) return { kind: 'skipped', reason: 'no push to it was made at Auto Merge' };
  if (!intent.headSessionId) {
    return { kind: 'skipped', reason: "can't tell which push produced the head" };
  }

  const runs = deps.stmts.listPushedFinalizeRunsByPrUrl.all(prUrl) as FinalizeRunRow[];
  const last = runs[runs.length - 1];
  // Any other push waits for a person (the push said so).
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
    org,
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
  // The turn a restart interrupted runs first; whatever becomes of it starts this again.
  const resuming = getRestartResume(routeDeps.stmts, sessionId)?.state === 'waiting';
  if (queuedCount === 0 && !busy && !resuming) return false;
  console.warn(
    `[finalize-automation] Skipping auto-start session=${sessionId}: chat pending ` +
      `(queued=${queuedCount}, turnRunning=${busy}, resuming=${resuming}). Waiting for the next turn end.`,
  );
  return true;
}

/**
 * True while the session's last run waits for a person to decide on a review
 * that would not converge. Restarting it would run the same loop again.
 */
function stuckReviewBlocksAutomation(sessionId: string): boolean {
  if (!routeDeps) return true;
  const waiting = pendingStuckReview(routeDeps.stmts, sessionId);
  if (!waiting) return false;
  console.log(
    `[finalize-automation] Skipping auto-start session=${sessionId}: run ${waiting.run.id} waits for a person to choose how to go on.`,
  );
  return true;
}

/** The commit the session's branch is on, in its Hub worktree or on its owner's machine. */
async function readSessionHead(session: SessionRow): Promise<string | null> {
  if (!routeDeps) return null;
  if (isDesktopRunSession(session)) {
    const project = routeDeps.findAgent(session.agent_id)?.project;
    if (!project) return null;
    const { readDesktopSessionHead } = await import('../desktop-runner/finalize-handoff.js');
    return readDesktopSessionHead(routeDeps, { project, session });
  }
  if (!session.worktree_path) return null;
  const io = await sessionWorktreeIoFor(session.id, session.worktree_path);
  const head = await io.git(['rev-parse', 'HEAD'], { timeoutMs: 30_000 });
  return head.exitCode === 0 ? head.stdout.trim() || null : null;
}

/** True (and logs why) while the session's last run waits for a decision on a dispute. */
async function disputeBlocksAutomation(sessionId: string): Promise<boolean> {
  if (!routeDeps) return true;
  const { stmts } = routeDeps;
  const waiting = await disputedRunHoldingAutomation(stmts, sessionId, {
    hasRuling: async (runId) => {
      // Lazy: opening the database is a side effect of importing it.
      const [rulings, db] = await Promise.all([import('./dispute-ruling.js'), import('../db.js')]);
      return rulings.getDisputeRulingForRun(db.getDb(), runId) !== null;
    },
    readHead: async () => {
      const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
      return session ? readSessionHead(session) : null;
    },
  });
  if (!waiting) return false;
  console.log(
    `[finalize-automation] Skipping auto-start session=${sessionId}: run ${waiting.id} is disputed, with no ruling and no new commit.`,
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

/** This computer's copy of a Hub session: the Hub, not this server, starts its Finalize. */
function isRunnerCopy(sessionId: string): boolean {
  return isLocalBundledServer() && isRunnerSessionRow(sessionId);
}

function noteSkipWithoutWorktree(session: SessionRow): void {
  if (!routeDeps) return;
  if (!shouldAutoStartFinalize(resolveSessionFinalizeAutomation(session))) return;
  const project = routeDeps.findAgent(session.agent_id)?.project;
  if (!project || sessionBlocksFinalize(project, session)) return;
  if (isLocalLinkedSession(project, session)) return;
  console.warn(
    `[finalize-automation] Skipping auto-start session=${session.id}: use_worktree is 0.`,
  );
  try {
    noteFinalizeSkippedWithoutWorktree(routeDeps, session);
  } catch (err) {
    console.warn(`[finalize-automation] could not note the skipped auto-start: ${errText(err)}`);
  }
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
  // A run already parked at ready_to_push needs a push, not a new run, and a
  // push does not take the worktree lock, so chat in flight must not hold it
  // back. This is the turn-end retry of a push the first attempt deferred.
  if (retryParkedPushAtTurnEnd(sessionId)) return;
  if (stuckReviewBlocksAutomation(sessionId)) return;
  if (await disputeBlocksAutomation(sessionId)) return;
  if (sessionPendingChatBlocksAutomation(sessionId)) return;
  const row = routeDeps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  // A desktop-run session's code is on its owner's machine: Finalize starts
  // there, through the same flow as the owner's press.
  if (row && isDesktopRunSession(row)) {
    await maybeAutoStartDesktopFinalize(row);
    return;
  }
  if (row && Number(row.use_worktree) === 0 && !isRunnerCopy(sessionId)) {
    noteSkipWithoutWorktree(row);
    return;
  }
  const ctx = await loadSessionContext(sessionId);
  if (!ctx) return;
  if (sessionBlocksFinalize(ctx.project, ctx.session)) return;
  // A Local session of a linked project finalizes only by moving to the Hub,
  // which its owner starts; its level travels with it and applies there.
  if (isLocalLinkedSession(ctx.project, ctx.session)) return;

  // Fail-closed turn-error gate: if the session's last turn ended in an
  // upstream engine/API error (e.g. "API Error: The socket connection was
  // closed unexpectedly"), the worktree may hold a half-finished change set.
  // Never auto-start Finalize on it — wait for a clean turn (the transient
  // auto-retry in chat.ts usually provides one) or an explicit manual run.
  if (sessionTurnErrorBlocksAutomation(ctx.session, sessionId, 'auto-start')) return;

  const level = resolveSessionFinalizeAutomation(ctx.session);
  // The run a restart interrupted, held back until the turn working for it ended.
  const { stmts } = routeDeps;
  const held = heldRunOf(stmts, getRestartResume(stmts, sessionId));
  if (!shouldAutoStartFinalize(level)) {
    if (held) {
      deleteRestartResume(stmts, sessionId);
      noteRunNotRestarted(routeDeps, held, 'the session does not start Finalize by itself');
    }
    return;
  }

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
  // A session Finalizes once; follow-up work belongs in a new session.
  if (latest?.status === 'pushed') return;

  // The worktree probe above awaits git; a message sent meanwhile must win.
  if (sessionPendingChatBlocksAutomation(sessionId)) return;

  const started = await startFinalizeRunBackground(routeDeps, {
    project: ctx.project,
    card: ctx.card,
    session: ctx.session,
    triggerSource: 'agent_block',
    triggeredByUserId: 'automation',
    // The turn may have left HEAD where the interrupted run started, and that
    // run must not count as the result for this commit.
    ...(held && !atBootRetriggerCap(stmts, held) ? { supersedeParked: true } : {}),
  });
  if (held && !started.ok && started.error !== 'ready_to_push') {
    deleteRestartResume(stmts, sessionId);
    noteRunNotRestarted(routeDeps, held, started.error);
  }
  if (held && started.ok) {
    deleteRestartResume(stmts, sessionId);
    if (!started.reused) markRunSuperseded(stmts, held.runId);
    else noteRunNotRestarted(routeDeps, held, 'restarts interrupted it too often');
  }
  if (!started.ok && started.error === 'ready_to_push' && shouldAutoPushAfterReady(level)) {
    void maybeAutoPushReadyFinalizeRun({ sessionId, runId: started.runId! });
  }
}

/**
 * Auto-start for a desktop-run session, with the same gates as Hub sessions:
 * the session moves to the Hub, which runs Finalize. Whether there is
 * committed work is asked of the machine by the hand-off itself, since the
 * code is there.
 */
async function maybeAutoStartDesktopFinalize(session: SessionRow): Promise<void> {
  if (!routeDeps) return;
  const deps = routeDeps;
  if (session.deleted_at) return;
  if (sessionTurnErrorBlocksAutomation(session, session.id, 'auto-start')) return;
  if (!shouldAutoStartFinalize(resolveSessionFinalizeAutomation(session))) return;
  if (desktopHandoffInFlight(session.id)) return;
  // Lazy: the hand-off pulls in the database and the worktree code.
  const { startDesktopFinalizeForAutomation } =
    await import('../desktop-runner/finalize-handoff.js');
  const latest = deps.stmts.getLatestFinalizeRunForSession.get(session.id) as
    | FinalizeRunRow
    | undefined;
  if (latest?.status === 'pushed') return;
  const lookup = deps.findAgent(session.agent_id);
  if (!lookup) return;
  const { card } = ensureKanbanCardForSession(
    { stmts: deps.stmts, broadcast: deps.broadcast, findAgent: deps.findAgent },
    { projectId: lookup.project.id, session, createdBy: null },
  );
  if (sessionBlocksFinalize(lookup.project, session)) return;
  const started = startDesktopFinalizeForAutomation(deps, {
    project: lookup.project,
    card,
    session,
  });
  if (!started.ok) {
    console.log(
      `[finalize-automation] Desktop auto-start session=${session.id} not started (${started.reason}): ${started.message}`,
    );
  }
}

/**
 * What an auto-push attempt did:
 * - `pushed`: the push went through (and any auto-merge ran).
 * - `push_failed`: the push ran and failed; `stillParked` says whether the
 *   run is back at ready_to_push (e.g. a busy landing slot) or finished, and
 *   `transient` that this machine failed rather than the push.
 * - `deferred`: a transient gate (landing lock, turn error, context, run not
 *   parked right now); nothing was pushed and a later pass may succeed.
 * - `blocked`: a standing gate that only a human can clear (automation
 *   level, expiry, flake gate, required QA, post-push lock, non-shipping session).
 */
export type AutoPushReadyOutcome =
  | { kind: 'pushed' }
  /** The push was refused as stale; `runId` is the new Finalize run that replaces it. */
  | { kind: 'restarted'; runId: string }
  | { kind: 'push_failed'; error: string; stillParked: boolean; transient?: boolean }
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

/**
 * The latest run of a session parks at ready_to_push under a level that
 * pushes: try the push now. Returns false when there is no such run.
 */
function retryParkedPushAtTurnEnd(sessionId: string): boolean {
  if (!routeDeps) return false;
  const session = routeDeps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!session || isDesktopRunSession(session)) return false;
  const latest = routeDeps.stmts.getLatestFinalizeRunForSession.get(sessionId) as
    | FinalizeRunRow
    | undefined;
  if (latest?.status !== 'ready_to_push') return false;
  if (!shouldAutoPushAfterReady(resolveSessionFinalizeAutomation(session))) return false;
  void maybeAutoPushReadyFinalizeRun({ sessionId, runId: latest.id });
  return true;
}

/**
 * Waits between attempts of a push that failed only because this machine was
 * out of processes, memory or file handles, or a git lock was busy. An outage
 * that outlasts them is left to the parked-run sweep.
 */
export const TRANSIENT_PUSH_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000];

/** Runs with an automatic push attempt in progress, so two triggers don't race. */
const autoPushInFlight = new Set<string>();

/** How the last automatic push of a run ended, while the run is still parked. */
const lastPushOutcome = new Map<string, AutoPushReadyOutcome>();

/** A push that keeps failing for the same kind of reason this long is not merely slow. */
const PUSH_NEEDS_PERSON_MS = 30 * 60_000;
/** A refusal that passes once another push is done. */
const waitsForAnotherPush = (error: string) =>
  error === PUSH_LOCK_BUSY_ERROR || error === 'push_in_flight';

/**
 * Why a run that passed Finalize stays parked until a person pushes it, or null
 * while automation can still push it or is about to.
 */
export function parkedRunNeedsPerson(
  sessionId: string,
  runId: string,
  now: number = Date.now(),
): string | null {
  if (!routeDeps || autoPushInFlight.has(runId) || !runIsParked(runId)) return null;
  const run = routeDeps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow;
  const session = routeDeps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!shouldAutoPushAfterReady(resolveSessionFinalizeAutomation(session))) {
    return 'the parked run waits for a manual push';
  }
  // Neither the ready hook nor the sweep attempts a push of such a run.
  if (flakeGateBlocksAutoPush(run)) {
    return `flake gate ${parseFlakeGate(run.flake_recovered_jobs).status} needs a manual push`;
  }
  const last = lastPushOutcome.get(runId);
  if (last?.kind === 'blocked') return last.reason;
  if (now - (run.ended_at ?? now) < PUSH_NEEDS_PERSON_MS) return null;
  if (session?.last_turn_error) return 'the last turn ended in an engine error';
  return last?.kind === 'push_failed' && !last.transient && !waitsForAnotherPush(last.error)
    ? `the push failed (${last.error})`
    : null;
}

/** Runs whose push waited on another run's landing lock, keyed by run id. */
const lockWaiters = new Map<string, { sessionId: string; projectId: string; baseBranch: string }>();
let lockListenerInstalled = false;

function installLockListener(): void {
  if (lockListenerInstalled) return;
  lockListenerInstalled = true;
  onPushLockReleased(({ projectId, baseBranch }) => {
    for (const [runId, waiter] of lockWaiters) {
      if (waiter.projectId !== projectId || waiter.baseBranch !== baseBranch) continue;
      lockWaiters.delete(runId);
      console.log(
        `[finalize-automation] landing lock for ${projectId}/${baseBranch} released; ` +
          `retrying deferred auto-push run=${runId}`,
      );
      void maybeAutoPushReadyFinalizeRun({ sessionId: waiter.sessionId, runId });
    }
  });
}

/**
 * {@link maybeAutoPushReadyFinalizeRun}, reporting what happened. Never throws.
 *
 * A push refused because the base moved onto this branch's files, or HEAD
 * moved, leaves a result that can never push. Instead of leaving it parked,
 * start a new Finalize run for the session (rebase, review, checks) at the
 * same level, up to {@link resolveMaxParkedRestarts} times per session.
 *
 * A push that failed on a transient local error is tried again after each of
 * {@link TRANSIENT_PUSH_RETRY_DELAYS_MS}. The sweep passes no delays: it has
 * other runs to look at and its own spacing.
 */
export async function autoPushReadyFinalizeRun(
  args: { sessionId: string; runId: string },
  retryDelaysMs: readonly number[] = TRANSIENT_PUSH_RETRY_DELAYS_MS,
): Promise<AutoPushReadyOutcome> {
  if (autoPushInFlight.has(args.runId)) {
    return { kind: 'deferred', reason: 'an automatic push of this run is already running' };
  }
  const outcome = await pushOrRestartParkedRun(args, retryDelaysMs);
  if (runIsParked(args.runId)) lastPushOutcome.set(args.runId, outcome);
  else lastPushOutcome.delete(args.runId);
  return outcome;
}

async function pushOrRestartParkedRun(
  args: { sessionId: string; runId: string },
  retryDelaysMs: readonly number[],
): Promise<AutoPushReadyOutcome> {
  const org = currentDbHandle();
  installLockListener();
  // Held through the restart too: another trigger for the same parked run
  // must not push it again or start a second replacement meanwhile.
  autoPushInFlight.add(args.runId);
  try {
    let outcome = await attemptAutoPush(args, org);
    for (const delayMs of retryDelaysMs) {
      if (outcome.kind !== 'push_failed' || !outcome.transient || !outcome.stillParked) break;
      console.warn(
        `[finalize-automation] Auto-push of run=${args.runId} hit a transient local failure; ` +
          `trying again in ${Math.round(delayMs / 1000)}s`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      // Every gate is read again: a person may have pushed or changed the level.
      outcome = await attemptAutoPush(args, org);
    }
    if (
      outcome.kind === 'push_failed' &&
      outcome.stillParked &&
      RESTART_ON_REFUSALS.has(outcome.error)
    ) {
      return await restartParkedRun(args, outcome.error);
    }
    return outcome;
  } finally {
    autoPushInFlight.delete(args.runId);
  }
}

async function restartParkedRun(
  args: { sessionId: string; runId: string },
  refusal: string,
): Promise<AutoPushReadyOutcome> {
  if (!routeDeps) return { kind: 'deferred', reason: 'Finalize automation is not ready yet' };
  const deps = routeDeps;
  const limit = resolveMaxParkedRestarts();
  let used: number;
  try {
    used = countParkedRestarts(deps.stmts, args.sessionId);
  } catch (err) {
    return { kind: 'deferred', reason: `could not count earlier restarts: ${errText(err)}` };
  }
  if (used >= limit) {
    console.warn(
      `[finalize-automation] Not restarting session=${args.sessionId} run=${args.runId}: ` +
        `push refused (${refusal}) and the restart limit (${limit}) is used up`,
    );
    return { kind: 'blocked', reason: restartLimitReason(refusal, limit) };
  }
  // A new run locks the worktree; a turn in progress finishes first. The
  // turn-end retry and the sweep come back to it.
  if (sessionPendingChatBlocksAutomation(args.sessionId)) {
    return {
      kind: 'deferred',
      reason: `the push was refused (${refusal}); a new run starts once the session is idle`,
    };
  }
  const ctx = await loadSessionContext(args.sessionId).catch(() => null);
  if (!ctx) return { kind: 'deferred', reason: 'could not load the session context' };
  // A run that already replaced this one (a person's click, or an earlier
  // restart) is the session's work now; don't start or count another.
  const latest = deps.stmts.getLatestFinalizeRunForSession.get(args.sessionId) as
    | FinalizeRunRow
    | undefined;
  if (latest && latest.id !== args.runId) {
    return { kind: 'blocked', reason: `run ${latest.id} already replaced this run` };
  }
  const parked = deps.stmts.getFinalizeRun.get(args.runId) as FinalizeRunRow | undefined;
  const started = await startFinalizeRunBackground(deps, {
    project: ctx.project,
    card: ctx.card,
    session: ctx.session,
    triggerSource: 'agent_block',
    // Inherit who started the parked run, as infra retries do: a person's
    // re-run after a dispute stays theirs, so its restart may still push.
    triggeredByUserId: parked?.triggered_by_user_id || 'automation',
    supersedeParked: true,
    ...(refusal === CLEAN_MERGE_UNCHECKED_ERROR ? { continueRunId: args.runId } : {}),
  }).catch((err: unknown) => ({ ok: false as const, error: errText(err) }));
  if (!started.ok || !started.runId || started.runId === args.runId) {
    const why = started.ok ? 'no new run was opened' : started.error;
    console.warn(
      `[finalize-automation] Restart after ${refusal} failed session=${args.sessionId} ` +
        `run=${args.runId}: ${why}`,
    );
    return { kind: 'deferred', reason: `a new Finalize run could not start (${why})` };
  }
  console.log(
    `[finalize-automation] push of run=${args.runId} refused (${refusal}); started run=${started.runId} ` +
      `session=${args.sessionId} (restart ${used + 1} of ${limit})`,
  );
  try {
    writeParkedRestartTimeline(
      { stmts: deps.stmts, broadcast: deps.broadcast },
      {
        sessionId: args.sessionId,
        runId: args.runId,
        newRunId: started.runId,
        refusal,
        restart: used + 1,
        limit,
      },
    );
  } catch (err) {
    console.warn(`[finalize-automation] could not note the restart: ${errText(err)}`);
  }
  return { kind: 'restarted', runId: started.runId };
}

/** Whether the session's HEAD left the commit this run validated. Unknown is no. */
async function committedSinceValidated(session: SessionRow, run: FinalizeRunRow): Promise<boolean> {
  if (!session.worktree_path || !run.validated_head_sha) return false;
  try {
    const io = await sessionWorktreeIoFor(session.id, session.worktree_path);
    const head = await io.git(['rev-parse', 'HEAD'], { timeoutMs: 30_000 });
    const sha = head.exitCode === 0 ? head.stdout.trim() : '';
    return sha !== '' && sha !== run.validated_head_sha;
  } catch {
    return false;
  }
}

async function attemptAutoPush(
  args: { sessionId: string; runId: string },
  org: DbHandle,
): Promise<AutoPushReadyOutcome> {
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

  // Judged here as well as inside the push, so a held run never takes the
  // landing lock and is never restarted as stale.
  const qaRefusal = qaRefusesAutomatedPush(routeDeps.stmts, ctx.project, run);
  if (qaRefusal) {
    // New commits make the held result moot: start over on them, as a push
    // refused for a moved HEAD does, instead of waiting for a person.
    if (await committedSinceValidated(ctx.session, run)) {
      return { kind: 'push_failed', error: 'head_sha_moved', stillParked: true };
    }
    console.warn(
      `[finalize-automation] Skipping auto-push session=${args.sessionId} run=${args.runId}: ${qaRefusal}`,
    );
    return { kind: 'blocked', reason: qaRefusal };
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
    // Non-terminal: the run stays ready_to_push. The lock's release retries
    // it, and the parked-run sweep backs that up.
    lockWaiters.set(run.id, {
      sessionId: args.sessionId,
      projectId: ctx.project.id,
      baseBranch: lockBaseBranch,
    });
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
      return {
        kind: 'push_failed',
        error: errText(err),
        stillParked: runIsParked(run.id),
        transient: isTransientLocalError(err),
      };
    }
    if (!outcome.ok) {
      console.warn(
        `[finalize-automation] Auto-push failed session=${args.sessionId} run=${args.runId}: ${outcome.message ?? outcome.error}`,
      );
      return {
        kind: 'push_failed',
        // The code alone would hide what the machine ran out of.
        error: (outcome.transient && outcome.message) || outcome.error || 'push failed',
        stillParked: runIsParked(run.id),
        transient: outcome.transient === true,
      };
    }
    if (!outcome.prUrl) return { kind: 'pushed' };
    await mergePushedPr({
      org,
      project: ctx.project,
      session: ctx.session,
      level,
      prUrl: outcome.prUrl,
      noMergeReason: { kind: 'manual_merge' },
    });
    return { kind: 'pushed' };
  } finally {
    lock.handle.release();
  }
}

/**
 * The merge step after a push that automation made, or that a person's Push
 * made in its place: merge the PR when the session (or the PR it pushed to) is
 * at Auto Merge, or say on the timeline why the PR stays open. Call it holding
 * the landing lock. `session` is the row from before the push: the post-push
 * lock resets the level.
 */
async function mergePushedPr(args: {
  /** The organization that was active when the push began. */
  org: DbHandle;
  project: Project;
  session: SessionRow;
  level: FinalizeAutomationLevel;
  prUrl: string;
  noMergeReason: PrWaitReason;
}): Promise<void> {
  if (!routeDeps) return;
  const { project, session, level, prUrl } = args;
  // A resolve session pushing to a PR an Auto Merge session opened carries
  // that PR's merge intent, so the PR doesn't wait on a human.
  const intent = safeReadPrMergeIntent(prUrl);
  const notify = (reason: PrWaitReason): void =>
    writePrAwaitingMergeTimeline(
      { stmts: routeDeps!.stmts, broadcast: routeDeps!.broadcast },
      { sessionIds: [session.id, intent?.originSessionId], prUrl, reason },
    );
  if (!shouldEnableAutoMergeForAutomation(level) && !intent?.merge) {
    notify(args.noMergeReason);
    return;
  }
  // A turn can error while the push runs; the gate above read the session
  // before it. Re-read so the merge never follows an errored turn. The PR
  // stays open for a person or a later checks-passed retry to merge.
  const fresh = routeDeps.stmts.getSession.get(session.id) as SessionRow | undefined;
  if (fresh && sessionTurnErrorBlocksAutomation(fresh, session.id, 'auto-merge')) {
    notify({ kind: 'turn_error' });
    return;
  }
  // Awaited, not fire-and-forget: the merge must complete inside the lock
  // hold. `autoMergeFinalizedPr` swallows its own failures.
  const merge = await autoMergeFinalizedPr(
    args.org,
    prUrl,
    project,
    true,
    session.worktree_path!,
    session.name,
  );
  if (merge.kind === 'checks_pending') notify({ kind: 'checks_pending' });
  else if (merge.kind === 'blocked') {
    notify({ kind: 'blocked', detail: merge.detail });
    reportAutoMergeBlocked(project.id, [session.id, intent?.originSessionId], prUrl, merge.detail);
  }
}

/**
 * A person pressed Push on a passed run (gates kept, never "push anyway").
 *
 * When the session's level pushes by itself, the person did what automation
 * would have done, so what follows is the same too: the landing lock is held
 * across push and merge, and the merge passes the same gates (turn error,
 * required QA, branch protection). A run behind the flake gate is the
 * exception: the click accepts the push, not an unattended merge.
 *
 * Returns once the push is done. `merge` settles when the merge step is, which
 * on GitHub can take as long as its checks.
 */
export async function pushReadyRunAsPerson(
  args: PersonPushArgs,
): Promise<{ outcome: FinalizePushOutcome; merge: Promise<void> }> {
  const result = await pushAsPerson(args);
  const { outcome } = result;
  if (outcome.ok || outcome.error !== CLEAN_MERGE_UNCHECKED_ERROR) return result;
  // The landing lock is free again: start the short checks right away.
  const { deps, project, card, session, run } = args;
  const started = await startFinalizeRunBackground(deps, {
    ...{ project, card, session },
    triggerSource: 'ui_button',
    triggeredByUserId: run.triggered_by_user_id,
    continueRunId: run.id,
  }).catch((err: unknown) => ({ ok: false as const, error: errText(err) }));
  if (!started.ok) {
    console.warn(
      `[finalize-automation] clean-merge checks for run=${run.id} did not start: ${started.error}`,
    );
  }
  const message = cleanMergeUncheckedMessage(outcome.cleanMergeJobs ?? [], started.ok);
  return { ...result, outcome: { ...outcome, message } };
}

interface PersonPushArgs {
  deps: RouteDeps;
  project: Project;
  run: FinalizeRunRow;
  card: KanbanCardRow;
  session: SessionRow;
}

async function pushAsPerson(
  args: PersonPushArgs,
): Promise<{ outcome: FinalizePushOutcome; merge: Promise<void> }> {
  const { deps, project, run, card, session } = args;
  const org = currentDbHandle();
  const done = Promise.resolve();
  const level = resolveSessionFinalizeAutomation(session);
  const standsIn =
    routeDeps !== null &&
    !!session.worktree_path &&
    shouldAutoPushAfterReady(level) &&
    !flakeGateBlocksAutoPush(run);
  if (!standsIn) {
    const outcome = await runFinalizePush({ deps, project, run, card, session });
    if (outcome.ok) {
      notePersonPushWaiting(deps, session.id, outcome.prUrl, {
        finalizeRun: true,
        gatesSkipped: false,
      });
    }
    return { outcome, merge: done };
  }

  const lock = await acquirePushLock({
    stmts: deps.stmts as PushLockStmts,
    projectId: project.id,
    baseBranch: await resolveFinalizeBaseBranchForCard({
      card,
      session,
      worktreePath: session.worktree_path!,
      getEpic: (epicId) => deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
    }),
    holderRunId: run.id,
  });
  if (!lock.ok) {
    return {
      outcome: {
        ok: false,
        httpStatus: 409,
        error: PUSH_LOCK_BUSY_ERROR,
        message: PUSH_LOCK_BUSY_MESSAGE,
      },
      merge: done,
    };
  }
  let merging = false;
  try {
    const outcome = await runFinalizePush({
      deps,
      project,
      run,
      card,
      session,
      standsInForAutomation: true,
    });
    if (!outcome.ok || !outcome.prUrl) return { outcome, merge: done };
    merging = true;
    const merge = mergePushedPr({
      org,
      project,
      session,
      level,
      prUrl: outcome.prUrl,
      noMergeReason: { kind: 'person_push' },
    })
      .catch((err: unknown) => {
        console.warn(
          `[finalize-automation] merge after a person's push of run=${run.id} failed: ${errText(err)}`,
        );
      })
      .finally(() => lock.handle.release());
    return { outcome, merge };
  } finally {
    if (!merging) lock.handle.release();
  }
}

/** A run parked this recently may still be waiting on its own ready hook. */
const SWEEP_MIN_PARKED_MS = 2 * 60_000;
const SWEEP_BACKOFF_BASE_MS = 60_000;
const SWEEP_BACKOFF_MAX_MS = 30 * 60_000;
/** A machine that recovered should not leave a push waiting for long. */
const SWEEP_BACKOFF_TRANSIENT_MAX_MS = 4 * 60_000;

export type ParkedSweepOutcome = AutoPushReadyOutcome | { kind: 'skipped'; reason: string };

export interface ParkedSweepResult {
  runId: string;
  sessionId: string;
  outcome: ParkedSweepOutcome;
  /** This pass posted the run's parked notice. */
  noticed: boolean;
}

/** Per-run retry spacing for runs whose automatic push keeps failing. */
const sweepBackoff = new Map<
  string,
  { failures: number; nextAt: number; reason: string; transient: boolean }
>();
let sweepRunning = false;

export function __resetParkedRunStateForTests(): void {
  sweepBackoff.clear();
  lastPushOutcome.clear();
  lockWaiters.clear();
  autoPushInFlight.clear();
  sweepRunning = false;
}

function outcomeReason(outcome: ParkedSweepOutcome): string | null {
  switch (outcome.kind) {
    case 'pushed':
    case 'restarted':
      return null;
    case 'push_failed':
      return `the push failed (${outcome.error})`;
    default:
      return outcome.reason;
  }
}

/**
 * Periodic backstop for runs parked at ready_to_push under a level that
 * pushes. Retries the automatic push of each session's latest parked run (a
 * refused-as-stale push restarts Finalize), and once a run has waited past
 * {@link resolveParkedNoticeMs} posts one timeline message saying why, and
 * wakes the epic manager when the session works a card in a managed epic.
 *
 * Skips runs parked on purpose: Manual and Build and Review levels, a flake
 * gate that wants a person's push, runs a newer run superseded, and runs
 * already being pushed. Idempotent: a pass that finds nothing to do changes
 * nothing, and each run's notice is posted once.
 */
export async function sweepParkedFinalizeRuns(
  now: number = Date.now(),
): Promise<ParkedSweepResult[]> {
  if (!routeDeps || sweepRunning) return [];
  const deps = routeDeps;
  sweepRunning = true;
  try {
    const rows = deps.stmts.listParkedFinalizeRuns.all() as FinalizeRunRow[];
    const live = new Set(rows.map((r) => r.id));
    for (const runId of sweepBackoff.keys()) if (!live.has(runId)) sweepBackoff.delete(runId);
    for (const runId of lastPushOutcome.keys()) {
      if (!live.has(runId)) lastPushOutcome.delete(runId);
    }
    const results: ParkedSweepResult[] = [];
    for (const row of rows) {
      const sessionId = row.session_id;
      if (!sessionId) continue;
      const skip = (reason: string): void => {
        results.push({
          runId: row.id,
          sessionId,
          outcome: { kind: 'skipped', reason },
          noticed: false,
        });
      };
      const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (!session || session.deleted_at) {
        skip('the session is gone');
        continue;
      }
      const latest = deps.stmts.getLatestFinalizeRunForSession.get(sessionId) as
        | FinalizeRunRow
        | undefined;
      if (latest?.id !== row.id) {
        skip('a newer run replaced it');
        continue;
      }
      if (!shouldAutoPushAfterReady(resolveSessionFinalizeAutomation(session))) {
        skip('the automation level waits for a manual push');
        continue;
      }
      if (flakeGateBlocksAutoPush(row)) {
        skip('the flake gate needs a manual push');
        continue;
      }
      const parkedAt = row.ended_at ?? now;
      if (now - parkedAt < SWEEP_MIN_PARKED_MS) {
        skip('parked too recently');
        continue;
      }
      if (autoPushInFlight.has(row.id) || isFinalizeRunPushInProgress(row.id)) {
        skip('a push of this run is in progress');
        continue;
      }

      let outcome: ParkedSweepOutcome;
      const backoff = sweepBackoff.get(row.id);
      let transient = backoff?.transient ?? false;
      if (backoff && now < backoff.nextAt) {
        outcome = { kind: 'deferred', reason: backoff.reason };
      } else {
        outcome = await autoPushReadyFinalizeRun({ sessionId, runId: row.id }, []);
        transient = outcome.kind === 'push_failed' && outcome.transient === true;
        const reason = outcomeReason(outcome);
        if (reason === null) {
          sweepBackoff.delete(row.id);
        } else {
          const failures = (backoff?.failures ?? 0) + 1;
          const wait = Math.min(
            SWEEP_BACKOFF_BASE_MS * 2 ** (failures - 1),
            transient ? SWEEP_BACKOFF_TRANSIENT_MAX_MS : SWEEP_BACKOFF_MAX_MS,
          );
          sweepBackoff.set(row.id, { failures, nextAt: now + wait, reason, transient });
          console.log(
            `[finalize-automation] parked-run sweep: run=${row.id} session=${sessionId} ` +
              `not pushed (${reason}); next try in ${Math.round(wait / 1000)}s`,
          );
        }
      }

      const reason = outcomeReason(outcome);
      let noticed = false;
      if (reason !== null && now - parkedAt >= resolveParkedNoticeMs() && runIsParked(row.id)) {
        noticed = await noteParkedRun(row, sessionId, reason, now - parkedAt, transient);
      }
      results.push({ runId: row.id, sessionId, outcome, noticed });
    }
    return results;
  } catch (err) {
    console.warn(`[finalize-automation] parked-run sweep failed: ${errText(err)}`);
    return [];
  } finally {
    sweepRunning = false;
  }
}

/** Post the run's one parked notice and wake its epic manager. Never throws. */
async function noteParkedRun(
  run: FinalizeRunRow,
  sessionId: string,
  reason: string,
  parkedMs: number,
  retrying: boolean,
): Promise<boolean> {
  if (!routeDeps) return false;
  const deps = routeDeps;
  try {
    if (parkedNoticePosted(deps.stmts, sessionId, run.id)) return false;
    writeParkedNoticeTimeline(
      { stmts: deps.stmts, broadcast: deps.broadcast },
      {
        sessionId,
        runId: run.id,
        reason,
        parkedMinutes: Math.floor(parkedMs / 60_000),
        retrying,
      },
    );
  } catch (err) {
    console.warn(`[finalize-automation] could not post the parked notice: ${errText(err)}`);
    return false;
  }
  try {
    const card = deps.stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
    if (card?.epic_id) {
      const { getEpicManager } = await import('../epic-manager.js');
      getEpicManager()?.noteWorkerEvent(card.epic_id, {
        kind: 'finalize_parked',
        cardId: card.id,
        sessionId,
        detail: reason,
      });
    }
  } catch (err) {
    console.warn(`[finalize-automation] could not tell the epic manager: ${errText(err)}`);
  }
  return true;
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
