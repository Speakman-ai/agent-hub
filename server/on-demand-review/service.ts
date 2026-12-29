/**
 * On-demand review: the session owner asks for a review of the session's
 * current changes at any point, outside Finalize.
 *
 * Where it runs: only on the machine the session's code is on.
 *   - A desktop-run session: the owner's desktop app computes the diff
 *     (working tree included) and runs the reviewer turn with its own CLI
 *     login, read-only, as a separate conversation. Never a Hub CLI.
 *   - A session on the desktop app's bundled local server: the server is on
 *     that machine, so the ordinary reviewer path runs there.
 *   - A session a cloud Hub runs is refused (`not_on_this_machine`). The
 *     transport choice is one function, {@link onDemandReviewTransport}, so
 *     allowing Hub-run sessions later is a matter of returning `local` there.
 *
 * What it does not do: commit, push, rebase, create a Finalize run, change
 * the session's Finalize state, move the linked card, or count as a review
 * round. The diff is read through a throwaway index (working-tree-diff.ts).
 *
 * One review per session: a second start while one runs returns the running
 * one. Starting Finalize cancels a running on-demand review and refuses new
 * ones for the whole kickoff (finalize-hook.ts); after that it is refused
 * while the session's Finalize run is working (anything but ended or parked
 * at ready_to_push), so the two reviewers never run together. It
 * runs whether or not the session agent is busy; when the agent was mid-turn
 * the result says the changes may have been in progress.
 *
 * Output: the reviewer's reply in the session chat, labelled, then a result
 * note whose metadata lists the findings (the chat renders them with Ask
 * agent to fix). The findings are stored per review (store.ts) and reach the
 * editor through the ship state, marked on-demand.
 */
import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type {
  AgentLookup,
  BroadcastFn,
  KanbanCardRow,
  KanbanEpicRow,
  Project,
  SessionRow,
  Stmts,
} from '../types.js';
import type { DesktopRunnerRegistry } from '../desktop-runner/registry.js';
import {
  desktopRunnerTarget,
  machineLabel,
  type DesktopRunnerTarget,
} from '../desktop-runner/session-runner.js';
import { FINALIZE_TERMINAL_STATUSES } from '../finalize/terminal-statuses.js';
import {
  DesktopReviewError,
  prepareDesktopReview,
  type PreparedDesktopReview,
} from '../finalize/desktop-reviewer.js';
import {
  pickReviewerAgentId,
  type OnDemandReviewerOptions,
} from '../finalize/in-session-reviewer.js';
import type {
  ReviewerCancelSignal,
  ReviewerLocalDiffInputs,
  ReviewerRunResult,
} from '../finalize/reviewer-dispatch.js';
import { ReviewerInfraStallError } from '../finalize/reviewer-infra-stall.js';
import { isReviewerModelUnavailableError } from '../finalize/reviewer-provider-error.js';
import { isReviewerHubAccessError } from '../finalize/reviewer-hub-access.js';
import { classifyEngineFailure } from '../engine-failover.js';
import {
  classifyEngineStartFailure,
  engineLabel,
  engineStartFailureMessage,
  isMachineReviewEngine,
  MACHINE_REVIEW_ENGINES,
  sanitizeFailureText,
  type EngineStartFailureKind,
  type MachineReviewEngine,
} from '../../shared/utils/engineStartFailure.js';
import type { EnginePreflight } from '../desktop-runner/engine-preflight.js';
import { effectiveSessionPrBaseBranch } from '../kanban-pr-base.js';
import type {
  ReviewBranchRef,
  ReviewDiffPayload,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  onDemandBaseLabel,
  type OnDemandReviewBranches,
} from '../../shared/utils/onDemandReview.js';
import { diffOnlyReviewLabel } from '../../shared/utils/finalizeTimeline.js';
import { reviewBranchNameProblem } from '../../shared/utils/reviewBranchName.js';
import { orderReviewBranches } from './branches.js';
import {
  failInterruptedOnDemandReviews,
  getOnDemandBaseChoice,
  recentOnDemandBaseChoices,
  setOnDemandBaseChoice,
  finishOnDemandReview,
  insertOnDemandReview,
  pruneOnDemandReviews,
  updateOnDemandReview,
} from './store.js';
import {
  readLatestOnDemandReview,
  readOnDemandReview,
  readOnDemandReviewHistory,
  type OnDemandReviewSummary,
} from './read.js';

export {
  readLatestOnDemandReview,
  readOnDemandReview,
  readOnDemandReviewHistory,
  summarizeOnDemandReview,
  type OnDemandFindingSummary,
  type OnDemandReviewSummary,
} from './read.js';
import { WorkingTreeDiffError, type WorkingTreeReviewDiff } from './working-tree-diff.js';
import { finalizeStartingForSession, setOnDemandReviewCanceller } from './finalize-hook.js';

/** Chat label on the reviewer's reply and the result note. */
export const ON_DEMAND_REVIEW_LABEL = 'On-demand review';
/** Metadata `kind` of the result note. */
export const ON_DEMAND_REVIEW_NOTE_KIND = 'on_demand_review';
/** WebSocket event sent on every change to a session's on-demand review. */
export const ON_DEMAND_REVIEW_EVENT = 'on_demand_review';

export type OnDemandTransport = 'desktop' | 'local';

/**
 * Where a session's on-demand review runs, or null when it may not run:
 * desktop-run sessions on their machine, every session of the desktop app's
 * local server on that server. Sessions a cloud Hub runs: null.
 */
export function onDemandReviewTransport(
  session: Pick<SessionRow, 'runner_kind' | 'runner_machine_id' | 'runner_machine_name'>,
  ctx: { localServer: boolean },
): OnDemandTransport | null {
  if (desktopRunnerTarget(session)) return 'desktop';
  if (ctx.localServer) return 'local';
  return null;
}

/** What the reviewer driver is handed; production binds `runReviewerTurn`. */
export interface OnDemandReviewerArgs {
  runId: string;
  worktreePath: string;
  card: KanbanCardRow;
  project: Project;
  inputs: ReviewerLocalDiffInputs;
  sessionId: string;
  signal: ReviewerCancelSignal;
  baseBranch: string;
  actingForUserId: string | null;
  onDemand: OnDemandReviewerOptions;
}

export interface OnDemandReviewDeps {
  db: Database.Database;
  stmts: Pick<
    Stmts,
    | 'getSession'
    | 'getKanbanCardBySession'
    | 'getKanbanEpic'
    | 'getLatestFinalizeRunForSession'
    | 'addMessage'
    | 'touchSession'
    | 'getMessageById'
  >;
  broadcast: BroadcastFn;
  findAgent: (agentId: string) => AgentLookup | null;
  /** True on the desktop app's bundled local server. */
  isLocalServer: () => boolean;
  runReviewer: (args: OnDemandReviewerArgs) => Promise<ReviewerRunResult>;
  /** Desktop-run sessions; absent: their reviews are refused. */
  desktop?: {
    registry: DesktopRunnerRegistry;
    /** The repo's default branch, for a session with no configured base. */
    defaultBranch?: (project: Project, ownerUserId: string) => Promise<string | null>;
  };
  /** Local sessions: the working-tree diff of a folder. */
  collectLocalDiff: (args: {
    folder: string;
    baseBranch: string;
    /** A base the person chose: refused rather than fallen back from. */
    strictBase?: boolean;
  }) => Promise<WorkingTreeReviewDiff>;
  /** Local sessions: the branches of a folder a review can compare against. */
  listLocalBranches?: (args: {
    folder: string;
    query?: string | null;
  }) => Promise<ReviewBranchRef[]>;
  /** Local sessions: the base when the session names none (the repo default). */
  localDefaultBranch?: (folder: string) => Promise<string | null>;
  /** Whether the session agent is running a turn now. */
  sessionBusy?: (sessionId: string) => boolean;
  /**
   * Sessions on this server: checks that an engine CLI starts here, so a
   * broken one is reported before the review runs and others are offered.
   */
  enginePreflight?: EnginePreflight;
  now?: () => number;
  log?: (message: string) => void;
}

export type StartOnDemandReviewResult =
  | { kind: 'started' | 'running'; review: OnDemandReviewSummary }
  | { kind: 'refused'; error: string; message: string };

export type OnDemandReviewBranchesResult =
  | { kind: 'ok'; branches: OnDemandReviewBranches }
  | { kind: 'refused'; error: string; message: string };

export type CancelOnDemandReviewResult =
  | { kind: 'cancelled'; review: OnDemandReviewSummary }
  | { kind: 'not_running' };

const SAFE_BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

class OnDemandReviewError extends Error {
  constructor(
    message: string,
    /** Set when the review's engine could not start: the engines that can. */
    readonly engineChoices: string[] | null = null,
  ) {
    super(message);
  }
}

function cancelSignal(signal: AbortSignal): ReviewerCancelSignal {
  return {
    get aborted() {
      return signal.aborted;
    },
    onAbort(listener) {
      if (signal.aborted) {
        listener();
        return () => {};
      }
      signal.addEventListener('abort', listener, { once: true });
      return () => signal.removeEventListener('abort', listener);
    },
  };
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The result line of a finished review, as the chat note and the clients say it. */
export function onDemandResultText(
  review: Pick<OnDemandReviewSummary, 'status' | 'verdict' | 'message' | 'findings'>,
): string {
  const n = review.findings.length;
  switch (review.status) {
    case 'running':
      return review.message
        ? `Reviewing the current changes. ${review.message}.`
        : 'Reviewing the current changes.';
    case 'no_changes':
      return review.message ?? 'Nothing to review: there are no changes.';
    case 'cancelled':
      return review.message ?? 'Cancelled.';
    case 'failed':
      return `The review did not finish: ${review.message ?? 'unknown error'}`;
    case 'approved':
      return n ? `Approved, with ${plural(n, 'note')}.` : 'Approved. No findings.';
    case 'changes_requested':
      return `Changes requested: ${plural(n, 'finding')}.`;
  }
}

/** What a failed reviewer run reported, and the engine failure it looks like (unconfirmed). */
function readRunFailure(err: unknown): {
  text: string;
  code: string | null;
  looksLike: EngineStartFailureKind | null;
} {
  const original = err instanceof ReviewerInfraStallError ? err.originalError : err;
  const text = original instanceof Error ? original.message : String(original);
  const code = (original as NodeJS.ErrnoException | null)?.code ?? null;
  const looksLike =
    classifyEngineStartFailure({ code, ownSpawn: !!code, text }) ??
    (classifyEngineFailure(text) === 'engine-auth' ? 'not_signed_in' : null);
  return { text, code, looksLike };
}

/**
 * A readable reason for a reviewer that could not run here. `engineKind` is
 * an engine failure already confirmed (see `confirmEngineFailure`); output
 * that only looks like one is never reported as one, so an ordinary error
 * that mentions a missing file keeps its own reason.
 */
function reviewerFailureText(
  err: unknown,
  engine: string | null,
  engineKind: EngineStartFailureKind | null,
): string {
  if (err instanceof DesktopReviewError) return err.message;
  if (isReviewerModelUnavailableError(err)) {
    return `${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}. Try again later.`;
  }
  if (err instanceof OnDemandReviewError || err instanceof WorkingTreeDiffError) {
    return err.message;
  }
  if (engineKind && engine) {
    return engineStartFailureMessage({
      engine,
      kind: engineKind,
      machine: null,
      purpose: 'review',
    });
  }
  const { text } = readRunFailure(err);
  if (classifyEngineFailure(text) === 'usage-exhausted') {
    const name = engine ? engineLabel(engine) : 'its engine';
    return `The reviewer's engine (${name}) is out of usage right now. Try again later.`;
  }
  return sanitizeFailureText(text, 500) || 'the reviewer stopped with an error.';
}

export function createOnDemandReviewService(deps: OnDemandReviewDeps) {
  const { db } = deps;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((m: string) => console.warn(m));
  const running = new Map<
    string,
    { reviewId: string; controller: AbortController; cancelReason: string | null }
  >();

  try {
    const n = failInterruptedOnDemandReviews(db, now());
    if (n) log(`[on-demand-review] marked ${n} interrupted review(s) failed`);
  } catch (err) {
    log(`[on-demand-review] could not clear interrupted reviews: ${(err as Error).message}`);
  }

  /**
   * Whether a reviewer run failed because its engine cannot start or is not
   * signed in, confirmed rather than guessed from the output. With the
   * engine check: a failing re-check confirms it, and a sign-in failure from
   * the real run stands even when the check passes (it cannot see a
   * rejected key). Without it: only a spawn error on the engine itself or a
   * sign-in failure counts. Null: an ordinary failure.
   */
  async function confirmEngineFailure(
    err: unknown,
    engine: string,
  ): Promise<EngineStartFailureKind | null> {
    if (
      err instanceof DesktopReviewError ||
      err instanceof OnDemandReviewError ||
      err instanceof WorkingTreeDiffError ||
      isReviewerModelUnavailableError(err) ||
      isReviewerHubAccessError(err)
    ) {
      return null;
    }
    const { text, code, looksLike } = readRunFailure(err);
    if (!looksLike) return null;
    log(`[on-demand-review] ${engine} failed while reviewing (looks like ${looksLike}): ${text}`);
    const preflight = deps.enginePreflight;
    if (!preflight) {
      return looksLike === 'not_signed_in' || (code && looksLike === 'not_installed')
        ? looksLike
        : null;
    }
    preflight.invalidate(engine);
    const recheck = await preflight.check(engine).catch(() => ({ ok: true as const }));
    if (!recheck.ok) return recheck.kind;
    return looksLike === 'not_signed_in' ? looksLike : null;
  }

  function broadcast(sessionId: string, reviewId: string): void {
    const review = readOnDemandReview(db, reviewId);
    if (review) deps.broadcast({ type: ON_DEMAND_REVIEW_EVENT, sessionId, review });
  }

  function postNote(sessionId: string, body: string, metadata: Record<string, unknown>): void {
    const id = uuidv4();
    deps.stmts.addMessage.run(
      id,
      sessionId,
      'system',
      body,
      null,
      null,
      null,
      JSON.stringify(metadata),
      null,
      null,
      null,
    );
    deps.stmts.touchSession.run(sessionId);
    const row = deps.stmts.getMessageById.get(id);
    if (row) deps.broadcast({ type: 'message', sessionId, message: row });
  }

  /**
   * Finalize is starting, or its latest run is still working (any status but
   * parked at `ready_to_push` or ended): it reviews these changes itself.
   */
  function finalizeActive(session: SessionRow): boolean {
    if (finalizeStartingForSession(session.id)) return true;
    const run = deps.stmts.getLatestFinalizeRunForSession.get(session.id) as
      | { status?: string; ended_at?: number | null }
      | undefined;
    if (!run || run.ended_at || !run.status) return false;
    return (
      run.status !== 'ready_to_push' &&
      !(FINALIZE_TERMINAL_STATUSES as readonly string[]).includes(run.status)
    );
  }

  /** The base when nobody picks one: the configured PR base, else the repo default. */
  async function defaultBaseFor(
    session: SessionRow,
    project: Project,
    transport: OnDemandTransport,
    folder: string | null,
  ): Promise<string> {
    const card =
      (deps.stmts.getKanbanCardBySession.get(session.id) as KanbanCardRow | undefined) ?? null;
    const epic = card?.epic_id
      ? ((deps.stmts.getKanbanEpic.get(card.epic_id) as KanbanEpicRow | undefined) ?? null)
      : null;
    const configured = effectiveSessionPrBaseBranch(session, card, epic);
    if (configured && SAFE_BRANCH_RE.test(configured)) return configured;
    try {
      const detected =
        transport === 'desktop'
          ? await deps.desktop?.defaultBranch?.(project, session.owner_user_id ?? '')
          : folder
            ? await deps.localDefaultBranch?.(folder)
            : null;
      if (detected && SAFE_BRANCH_RE.test(detected)) return detected;
    } catch {
      // Fall back below.
    }
    return 'main';
  }

  function localFolder(session: SessionRow, project: Project): string | null {
    if (session.worktree_path) return session.worktree_path;
    if (Number(session.use_worktree ?? 1) === 0) return project.cwd || null;
    return null;
  }

  function cardFor(session: SessionRow): KanbanCardRow {
    const linked = deps.stmts.getKanbanCardBySession.get(session.id) as KanbanCardRow | undefined;
    if (linked) return linked;
    // No linked card: the prompt names the session and has no ticket to check against.
    return {
      id: session.id,
      title: session.name || 'Session changes',
      description: null,
      session_id: session.id,
      epic_id: null,
      pr_base_branch: null,
    } as unknown as KanbanCardRow;
  }

  async function collectDiff(args: {
    session: SessionRow;
    project: Project;
    transport: OnDemandTransport;
    baseBranch: string;
    strictBase: boolean;
    folder: string | null;
    prepared: PreparedDesktopReview | null;
  }): Promise<WorkingTreeReviewDiff> {
    if (args.transport === 'local') {
      if (!args.folder) {
        throw new OnDemandReviewError(
          'This session has no folder yet, so there are no changes to review.',
        );
      }
      return deps.collectLocalDiff({
        folder: args.folder,
        baseBranch: args.baseBranch,
        ...(args.strictBase ? { strictBase: true } : {}),
      });
    }
    const prepared = args.prepared!;
    // An app without `review-branches` ignores `strictBase`: it would fall
    // back to origin's last copy, the local branch or the last commit
    // without saying so. A chosen branch needs an app that resolves it.
    if (
      args.strictBase &&
      !deps.desktop!.registry.canListReviewBranches(prepared.ownerUserId, prepared.target.machineId)
    ) {
      throw new OnDemandReviewError(
        `The desktop app on ${machineLabel(prepared.target)} is too old to review against a chosen branch. Update it, or use the project default.`,
      );
    }
    const outcome = await deps.desktop!.registry.requestReviewDiff(
      prepared.ownerUserId,
      prepared.target.machineId,
      {
        sessionId: args.session.id,
        remoteProjectId: args.project.id,
        baseBranch: args.baseBranch,
        scope: 'working_tree',
        ...(args.strictBase ? { strictBase: true } : {}),
      },
    );
    if (!outcome.ok) {
      throw new OnDemandReviewError(
        `${machineLabel(prepared.target)} could not read the changes: ${outcome.message}`,
      );
    }
    const diff: ReviewDiffPayload = outcome.diff;
    return {
      ...diff,
      noChanges: !diff.fileListUnavailable && !diff.changedFiles.length && !diff.unifiedDiff.trim(),
    };
  }

  async function run(args: {
    reviewId: string;
    session: SessionRow;
    project: Project;
    transport: OnDemandTransport;
    target: DesktopRunnerTarget | null;
    controller: AbortController;
    reviewerEngine: string | null;
    /** An engine the person picked for this review. */
    engine: MachineReviewEngine | null;
    rememberEngine: boolean;
    /** The base the person chose (or remembered); null: the default. */
    chosenBase: string | null;
  }): Promise<void> {
    const { reviewId, session, project, transport, target, controller } = args;
    const sessionId = session.id;
    const signal = cancelSignal(controller.signal);
    const owner = session.owner_user_id || null;
    const cancelled = () => controller.signal.aborted;
    try {
      let prepared: PreparedDesktopReview | null = null;
      if (transport === 'desktop') {
        if (!deps.desktop) {
          throw new OnDemandReviewError('This Hub cannot run reviews on desktop machines.');
        }
        prepared = await prepareDesktopReview(
          { registry: deps.desktop.registry, postNote: () => {}, holdMs: 0 },
          {
            sessionId,
            ownerUserId: owner,
            target: target!,
            remoteProjectId: project.id,
            actingForUserId: owner,
            runId: reviewId,
            signal,
            engine: args.engine,
            rememberEngine: args.rememberEngine,
          },
        );
      }
      const engine = prepared?.engine ?? args.engine ?? args.reviewerEngine;
      if (engine) updateOnDemandReview(db, reviewId, { engine });
      if (transport === 'local' && engine && deps.enginePreflight) {
        const check = await deps.enginePreflight.check(engine);
        if (!check.ok) {
          log(`[on-demand-review] ${engine} could not start here (${check.kind}): ${check.detail}`);
          const choices = await deps.enginePreflight
            .usable(MACHINE_REVIEW_ENGINES.filter((e) => e !== engine))
            .catch(() => []);
          throw new OnDemandReviewError(
            engineStartFailureMessage({
              engine,
              kind: check.kind,
              machine: null,
              purpose: 'review',
            }),
            choices,
          );
        }
      }
      const folder = transport === 'local' ? localFolder(session, project) : null;
      const defaultBase = await defaultBaseFor(session, project, transport, folder);
      // Choosing the default is the same as not choosing: the default path, unchanged.
      const strictBase = !!args.chosenBase && args.chosenBase !== defaultBase;
      const baseBranch = strictBase ? args.chosenBase! : defaultBase;
      updateOnDemandReview(db, reviewId, {
        base_branch: baseBranch,
        base_chosen: strictBase ? 1 : 0,
      });
      const busyAtStart = deps.sessionBusy?.(sessionId) ?? false;
      const diff = await collectDiff({
        session,
        project,
        transport,
        baseBranch,
        strictBase,
        folder,
        prepared,
      });
      if (cancelled()) throw new OnDemandReviewError('cancelled');
      // Remembered only once the branch proved usable; picking the default forgets it.
      if (args.chosenBase) {
        setOnDemandBaseChoice(db, sessionId, strictBase ? baseBranch : null, now());
      }
      updateOnDemandReview(db, reviewId, {
        base_source: diff.baseSource ?? null,
        base_remote: diff.baseRemote ?? null,
        base_sha: diff.baseSha,
        head_sha: diff.headSha,
        base_note: diff.baseNote ?? null,
        changed_file_count: diff.changedFiles.length,
        partial: diff.diffDegraded || diff.severedPatch || diff.omittedFileCount > 0 ? 1 : 0,
      });
      if (diff.noChanges) {
        finishOnDemandReview(db, reviewId, {
          status: 'no_changes',
          message: `Nothing to review: there are no changes ${onDemandBaseLabel({
            baseBranch,
            baseSource: diff.baseSource ?? null,
            baseRemote: diff.baseRemote ?? null,
          })}.`,
          now: now(),
        });
        const review = readOnDemandReview(db, reviewId)!;
        postNote(sessionId, `${ON_DEMAND_REVIEW_LABEL}: ${onDemandResultText(review)}`, {
          kind: ON_DEMAND_REVIEW_NOTE_KIND,
          review,
        });
        return;
      }
      broadcast(sessionId, reviewId);

      const label =
        `**${ON_DEMAND_REVIEW_LABEL}** of the current changes against \`${baseBranch}\`` +
        `${diff.baseSource === 'remote' ? ` (${diff.baseRemote ?? 'origin'})` : diff.baseSource === 'local' ? ' (local only)' : ''}` +
        `${prepared ? ` on ${machineLabel(prepared.target)}` : ''}. Nothing was committed or pushed.`;
      const result = await deps.runReviewer({
        runId: reviewId,
        worktreePath: folder ?? '',
        card: cardFor(session),
        project,
        inputs: diff,
        sessionId,
        signal,
        baseBranch,
        actingForUserId: owner,
        onDemand: {
          reviewId,
          label,
          baseNote: diff.baseNote ?? null,
          desktop: prepared,
          engine: transport === 'local' ? args.engine : null,
          // The reviewer's model hit a passing provider error: say so on the
          // running review while it waits, and clear it when it runs again.
          onRetryWait: (message) => {
            if (cancelled()) return;
            updateOnDemandReview(db, reviewId, { message });
            broadcast(sessionId, reviewId);
          },
        },
      });
      if (result.reviewedBy?.fallback) {
        updateOnDemandReview(db, reviewId, { engine: result.reviewedBy.engine });
      }
      if (cancelled()) throw new OnDemandReviewError('cancelled');
      const busy = busyAtStart || (deps.sessionBusy?.(sessionId) ?? false);
      updateOnDemandReview(db, reviewId, {
        changes_in_progress: busy ? 1 : 0,
        diff_only: result.diffOnly?.reason ?? null,
      });
      finishOnDemandReview(db, reviewId, {
        status: result.verdict === 'approved' ? 'approved' : 'changes_requested',
        verdict: result.verdict,
        findings: result.threads.map((t) => ({
          file_path: t.file_path,
          line_start: t.line_start,
          line_end: t.line_end,
          body: t.body,
        })),
        now: now(),
      });
      const review = readOnDemandReview(db, reviewId)!;
      const extras = [
        diffOnlyReviewLabel(review.diffOnly),
        review.partial
          ? `Part of the diff was too large to include (${plural(diff.omittedFileCount, 'file')} left out of the attached patch); the reviewer covered what fit and was told to read the rest.`
          : null,
        busy
          ? 'The agent was working while this ran, so some changes may have been mid-edit.'
          : null,
        diff.baseNote ?? null,
      ].filter(Boolean);
      postNote(
        sessionId,
        [`${ON_DEMAND_REVIEW_LABEL}: ${onDemandResultText(review)}`, ...extras].join('\n\n'),
        { kind: ON_DEMAND_REVIEW_NOTE_KIND, review },
      );
    } catch (err) {
      const entry = running.get(sessionId);
      if (cancelled()) {
        const reason = entry?.cancelReason ?? 'Cancelled.';
        finishOnDemandReview(db, reviewId, { status: 'cancelled', message: reason, now: now() });
      } else {
        const effectiveEngine = args.engine ?? args.reviewerEngine;
        const engineKind = effectiveEngine
          ? await confirmEngineFailure(err, effectiveEngine)
          : null;
        const message = reviewerFailureText(err, effectiveEngine, engineKind);
        let choices =
          err instanceof DesktopReviewError && err.engineFailure
            ? (err.engineFailure.usableEngines ?? [])
            : err instanceof OnDemandReviewError
              ? err.engineChoices
              : null;
        // A confirmed engine failure on this server: offer the engines that start here.
        if (!choices && engineKind && effectiveEngine && deps.enginePreflight) {
          choices = await deps.enginePreflight
            .usable(MACHINE_REVIEW_ENGINES.filter((e) => e !== effectiveEngine))
            .catch(() => []);
        }
        log(`[on-demand-review] session=${sessionId} review=${reviewId} failed: ${message}`);
        if (choices)
          updateOnDemandReview(db, reviewId, { engine_choices: JSON.stringify(choices) });
        finishOnDemandReview(db, reviewId, { status: 'failed', message, now: now() });
      }
      const review = readOnDemandReview(db, reviewId);
      if (review) {
        postNote(sessionId, `${ON_DEMAND_REVIEW_LABEL}: ${onDemandResultText(review)}`, {
          kind: ON_DEMAND_REVIEW_NOTE_KIND,
          review,
        });
      }
    } finally {
      if (running.get(sessionId)?.reviewId === reviewId) running.delete(sessionId);
      try {
        pruneOnDemandReviews(db, sessionId);
      } catch (err) {
        log(`[on-demand-review] prune failed for ${sessionId}: ${(err as Error).message}`);
      }
      broadcast(sessionId, reviewId);
    }
  }

  /**
   * Start a review of the session's current changes for its owner. The
   * caller has checked that `userId` owns the session. Resolves once the
   * review is recorded; the review itself runs in the background (`done`
   * on the result, for tests).
   */
  function start(args: {
    sessionId: string;
    userId: string | null;
    /** Run this review with another engine than the reviewer agent's. */
    engine?: string | null;
    /** Also save `engine` as the machine's reviewer engine (desktop-run sessions). */
    rememberEngine?: boolean;
    /**
     * The branch to compare against. A name: this branch, remembered for the
     * session's next reviews once it proves usable. Null: the default, and
     * forget the remembered one. Absent: the remembered one, else the default.
     * Never touches the session's, card's or epic's PR base.
     */
    baseBranch?: string | null;
  }): StartOnDemandReviewResult & { done?: Promise<void> } {
    if (args.engine != null && !isMachineReviewEngine(args.engine)) {
      return {
        kind: 'refused',
        error: 'invalid_engine',
        message: `A review cannot run with ${engineLabel(String(args.engine))}.`,
      };
    }
    if (args.baseBranch !== undefined && args.baseBranch !== null) {
      const problem = reviewBranchNameProblem(args.baseBranch);
      if (problem) return { kind: 'refused', error: 'invalid_base_branch', message: problem };
    }
    const session = deps.stmts.getSession.get(args.sessionId) as SessionRow | undefined;
    if (!session) return { kind: 'refused', error: 'not_found', message: 'Session not found.' };
    const transport = onDemandReviewTransport(session, { localServer: deps.isLocalServer() });
    if (!transport) {
      return {
        kind: 'refused',
        error: 'not_on_this_machine',
        message:
          'On-demand reviews run only for sessions on your own computer: a session that runs in the desktop app, or one on its local server. Use Finalize for this session.',
      };
    }
    const current = running.get(session.id);
    if (current) {
      const review = readOnDemandReview(db, current.reviewId);
      if (review) return { kind: 'running', review };
    }
    if (finalizeActive(session)) {
      return {
        kind: 'refused',
        error: 'finalize_reviewing',
        message:
          'Finalize is running on this session right now, and its review covers the same changes. Try again once it finishes.',
      };
    }
    const project = deps.findAgent(session.agent_id)?.project ?? null;
    if (!project) {
      return { kind: 'refused', error: 'not_found', message: "This session's project is gone." };
    }
    const reviewerId = pickReviewerAgentId(project);
    if (!reviewerId) {
      return {
        kind: 'refused',
        error: 'no_reviewer',
        message: 'This project has no reviewer agent, so there is no one to run the review.',
      };
    }
    const target = transport === 'desktop' ? desktopRunnerTarget(session) : null;
    if (target) {
      const owner = session.owner_user_id || null;
      if (!deps.desktop) {
        return {
          kind: 'refused',
          error: 'unsupported',
          message: `This session runs on ${machineLabel(target)}, and this Hub cannot run reviews there.`,
        };
      }
      if (!owner || !deps.desktop.registry.getRunner(owner, target.machineId)) {
        return {
          kind: 'refused',
          error: 'machine_offline',
          message: `${machineLabel(target)} is not connected. Open the desktop app there, then review again.`,
        };
      }
    }
    const reviewerEngine = (project.agents ?? []).find((a) => a?.id === reviewerId)?.engine ?? null;
    if (args.baseBranch === null) setOnDemandBaseChoice(db, session.id, null);
    const chosenBase =
      typeof args.baseBranch === 'string'
        ? args.baseBranch
        : args.baseBranch === null
          ? null
          : getOnDemandBaseChoice(db, session.id);
    const row = insertOnDemandReview(db, {
      sessionId: session.id,
      projectId: project.id,
      startedBy: args.userId,
      ranOn: target ? machineLabel(target) : null,
      now: now(),
    });
    const controller = new AbortController();
    running.set(session.id, { reviewId: row.id, controller, cancelReason: null });
    const done = run({
      reviewId: row.id,
      session,
      project,
      transport,
      target,
      controller,
      reviewerEngine: typeof reviewerEngine === 'string' ? reviewerEngine : null,
      engine: isMachineReviewEngine(args.engine) ? args.engine : null,
      rememberEngine: transport === 'desktop' && !!args.engine && args.rememberEngine === true,
      chosenBase,
    }).catch((err: unknown) => {
      log(`[on-demand-review] ${session.id}: ${(err as Error)?.message ?? String(err)}`);
    });
    broadcast(session.id, row.id);
    return { kind: 'started', review: readOnDemandReview(db, row.id)!, done };
  }

  /**
   * The branches the session's review can compare against, read on the
   * machine that holds its code, in the picker's order. A desktop app too old
   * to list them answers `supported: false`, and the person types a name.
   */
  async function branches(args: {
    sessionId: string;
    query?: string | null;
    limit?: number;
  }): Promise<OnDemandReviewBranchesResult> {
    const session = deps.stmts.getSession.get(args.sessionId) as SessionRow | undefined;
    if (!session) return { kind: 'refused', error: 'not_found', message: 'Session not found.' };
    const transport = onDemandReviewTransport(session, { localServer: deps.isLocalServer() });
    if (!transport) {
      return {
        kind: 'refused',
        error: 'not_on_this_machine',
        message: 'On-demand reviews run only for sessions on your own computer.',
      };
    }
    const project = deps.findAgent(session.agent_id)?.project ?? null;
    if (!project) {
      return { kind: 'refused', error: 'not_found', message: "This session's project is gone." };
    }
    const folder = transport === 'local' ? localFolder(session, project) : null;
    const remembered = getOnDemandBaseChoice(db, session.id);
    const recent = recentOnDemandBaseChoices(db, session.id);
    let refs: ReviewBranchRef[] = [];
    let supported = true;
    let message: string | null = null;
    if (transport === 'local') {
      if (!folder || !deps.listLocalBranches) {
        supported = false;
        message = folder
          ? 'Branches cannot be listed here. Type the branch name.'
          : 'This session has no folder yet.';
      } else {
        try {
          refs = await deps.listLocalBranches({ folder, query: args.query ?? null });
        } catch (err) {
          supported = false;
          message = `Could not list the branches: ${sanitizeFailureText(
            err instanceof Error ? err.message : String(err),
            300,
          )}`;
        }
      }
    } else {
      const target = desktopRunnerTarget(session);
      const owner = session.owner_user_id || null;
      if (!deps.desktop || !target || !owner) {
        supported = false;
        message = 'This Hub cannot list branches on that machine.';
      } else {
        const outcome = await deps.desktop.registry.requestReviewBranches(owner, target.machineId, {
          sessionId: session.id,
          remoteProjectId: project.id,
          query: args.query ?? null,
        });
        if (outcome.ok) refs = outcome.branches;
        else {
          supported = false;
          message = outcome.message;
        }
      }
    }
    let defaultBranch: string | null = null;
    try {
      defaultBranch = await defaultBaseFor(session, project, transport, folder);
    } catch {
      defaultBranch = null;
    }
    return {
      kind: 'ok',
      branches: {
        supported,
        message,
        defaultBranch,
        baseChoice: remembered,
        branches: orderReviewBranches(refs, {
          defaultBranch,
          remembered,
          recent,
          query: args.query ?? null,
          limit: args.limit,
        }),
      },
    };
  }

  function cancel(sessionId: string, reason?: string): CancelOnDemandReviewResult {
    const entry = running.get(sessionId);
    if (!entry) return { kind: 'not_running' };
    entry.cancelReason = reason ?? 'Cancelled.';
    entry.controller.abort();
    const review = readOnDemandReview(db, entry.reviewId);
    return review ? { kind: 'cancelled', review } : { kind: 'not_running' };
  }

  function isRunning(sessionId: string): boolean {
    return running.has(sessionId);
  }

  const service = {
    start,
    cancel,
    isRunning,
    branches,
    /** The branch the session's next review compares against when nobody picks; null: the default. */
    baseChoice: (sessionId: string) => getOnDemandBaseChoice(db, sessionId),
    latest: (sessionId: string) => readLatestOnDemandReview(db, sessionId),
    history: (sessionId: string) => readOnDemandReviewHistory(db, sessionId),
  };
  setOnDemandReviewCanceller((sessionId) => {
    if (!running.has(sessionId)) return false;
    cancel(sessionId, 'Cancelled because Finalize started; its review covers these changes.');
    return true;
  });
  return service;
}

export type OnDemandReviewService = ReturnType<typeof createOnDemandReviewService>;
