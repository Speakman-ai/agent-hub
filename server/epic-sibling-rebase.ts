/**
 * When a card in an epic merges, bring the epic's other live sessions onto the
 * new base right away instead of at their next turn or at Finalize.
 *
 * Per sibling session on the same base branch:
 *   - idle, clean worktree: rebase server-side, post a timeline note, no turn.
 *   - turn running (or worktree locked): remember it and retry when that turn's
 *     tail runs, after auto-commit.
 *   - rebase conflict: abort (rebaseOntoBase always does) and wake the agent.
 *   - dirty worktree: leave it alone; wake the agent only when its own changes
 *     touch files the base moved.
 *
 * Desktop-run sessions get the same handling on their machine through the
 * Finalize `rebase` git step, which reports the changed paths when it refuses
 * a dirty worktree.
 *
 * A session Finalize owns is left alone: while a run is unfinished (including
 * parked at ready to push) the reviewed and tested commit is the one that must
 * ship, so the rebase waits for a later turn tail. A session that already
 * pushed is not rebased at all; its PR head is what lands.
 *
 * Nothing here starts Finalize. Base-drift handling at Finalize time is
 * unchanged.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { listEpicWorkers } from './epic-session-close.js';
import { effectiveSessionPrBaseBranch } from './kanban-pr-base.js';
import { rebaseOntoBase, type RebaseOutcome } from './pre-push-rebase.js';
import { isSessionChatBusy } from './session-chat-busy.js';
import { overlapOf } from './changed-path-overlap.js';
import { finalizeStartingForSession } from './on-demand-review/finalize-hook.js';
import { hasPushedFinalizeRun } from './finalize/post-push-session-lock.js';
import {
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
  waitForSessionWorktreeLockRelease,
} from './session-worktree-lock.js';
import type { DesktopRunnerFinalizeGitOutcome } from './desktop-runner/registry.js';
import type {
  ActiveTaskRow,
  BroadcastFn,
  KanbanCardRow,
  KanbanEpicRow,
  SessionRow,
  Stmts,
} from './types.js';

const execFileAsync = promisify(execFile);

export type SiblingRebaseStmts = Pick<
  Stmts,
  | 'getKanbanCard'
  | 'getKanbanEpic'
  | 'getSession'
  | 'getKanbanColumns'
  | 'getKanbanCardsByEpic'
  | 'getActiveTask'
  | 'countQueuedMessages'
  | 'addMessage'
  | 'touchSession'
  | 'getUnfinishedFinalizeRunForSession'
  | 'getPushedFinalizeRunForSession'
>;

export interface SiblingRebaseChatMessage {
  type: 'chat';
  agentId: string;
  sessionId: string;
  content: string;
  _skipUserMessagePersist: true;
}

export type RunGitFn = (cwd: string, args: string[]) => Promise<string>;

export interface EpicSiblingRebaseDeps {
  stmts: SiblingRebaseStmts;
  activeProcesses: ReadonlyMap<string, unknown>;
  broadcast: BroadcastFn;
  /** Starts an agent turn (handleChat). */
  dispatchChat: (msg: SiblingRebaseChatMessage) => Promise<unknown> | unknown;
  /** Drains messages queued while the rebase held the worktree lock. */
  drainQueue: (sessionId: string) => void;
  rebase?: (opts: { cwd: string; baseBranch: string }) => Promise<RebaseOutcome>;
  runGit?: RunGitFn;
  /** Desktop-run sessions: their worktree lives on the owner's machine. */
  desktop?: {
    /**
     * The Finalize `rebase` git step on the machine, asking for the changed
     * path lists when it refuses a dirty worktree.
     */
    rebase: (session: SessionRow, baseBranch: string) => Promise<DesktopRunnerFinalizeGitOutcome>;
    /** The repo default branch, for sessions with no configured base. */
    defaultBranch: (session: SessionRow) => Promise<string | null>;
  };
}

/** What one sibling's worktree looked like, from the Hub or its machine. */
type WorktreeProbe =
  | { kind: 'current' }
  | { kind: 'skipped' }
  /** `overlap` is null when the changed paths could not be read. */
  | { kind: 'dirty'; overlap: string[] | null }
  | { kind: 'rebased' }
  | { kind: 'conflict'; files: string[]; detail: string };

export interface MergedCardContext {
  cardId: string;
  cardTitle: string;
  /** Always a branch name: an unset base is resolved to the repo default. */
  baseBranch: string;
}

export type SiblingRebaseResult =
  | 'deferred'
  | 'current'
  | 'rebased'
  | 'conflict-woken'
  | 'dirty-woken'
  | 'dirty-skipped'
  | 'skipped';

const defaultRunGit: RunGitFn = async (cwd, args) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
};

function lines(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Same rule as on-demand review: no option-like names, no `..`. */
const SAFE_BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/**
 * The one way a base becomes a branch name here: trimmed, and null when unset
 * or unsafe to hand to git.
 */
function toBranch(b: string | null | undefined): string | null {
  const t = typeof b === 'string' ? b.trim() : '';
  return t && SAFE_BRANCH_RE.test(t) ? t : null;
}

export function createEpicSiblingRebaser(deps: EpicSiblingRebaseDeps) {
  const { stmts } = deps;
  const runGit = deps.runGit ?? defaultRunGit;
  const rebase = deps.rebase ?? ((o) => rebaseOntoBase(o));
  /** Session id to the id of the merged card it still has to follow. */
  const pending = new Map<string, string>();
  const lockWaiters = new Set<string>();
  const lockRetries = new Map<string, Promise<SiblingRebaseResult | null>>();

  function epicFor(card: Pick<KanbanCardRow, 'epic_id'> | undefined): KanbanEpicRow | undefined {
    return card?.epic_id
      ? (stmts.getKanbanEpic.get(card.epic_id) as KanbanEpicRow | undefined)
      : undefined;
  }

  function postSystemNote(sessionId: string, content: string): void {
    try {
      const id = uuidv4();
      const metadata = JSON.stringify({ kind: 'epic_sibling_rebase' });
      stmts.addMessage.run(
        id,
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
      deps.broadcast({
        type: 'message',
        sessionId,
        message: { id, session_id: sessionId, role: 'system', content, metadata },
      });
    } catch (err) {
      console.warn(`[epic-rebase] note failed for ${sessionId.slice(0, 8)}:`, err);
    }
  }

  function wake(session: SessionRow, note: string, prompt: string): void {
    postSystemNote(session.id, note);
    try {
      Promise.resolve(
        deps.dispatchChat({
          type: 'chat',
          agentId: session.agent_id,
          sessionId: session.id,
          content: prompt,
          _skipUserMessagePersist: true,
        }),
      ).catch((err: unknown) => {
        console.warn(`[epic-rebase] wake failed for ${session.id.slice(0, 8)}:`, err);
      });
    } catch (err) {
      console.warn(`[epic-rebase] wake threw for ${session.id.slice(0, 8)}:`, err);
    }
  }

  /**
   * Finalize owns the worktree from kickoff until the run settles. The worktree
   * lock covers only the running phases; a run parked at ready to push holds
   * none, yet its push must ship the commit it validated.
   */
  function finalizeOwns(sessionId: string): boolean {
    if (finalizeStartingForSession(sessionId)) return true;
    return !!stmts.getUnfinishedFinalizeRunForSession.get(sessionId);
  }

  function isBusy(sessionId: string): boolean {
    const task = stmts.getActiveTask.get(sessionId) as ActiveTaskRow | undefined;
    if (isSessionChatBusy(sessionId, deps.activeProcesses, task)) return true;
    const q = stmts.countQueuedMessages.get(sessionId) as { n: number } | undefined;
    return (q?.n ?? 0) > 0;
  }

  /**
   * The one place a probe of the sibling's worktree turns into a note, a
   * wake-up turn or nothing. Both the Hub worktree and a desktop machine
   * report through it, so the two paths cannot drift apart.
   */
  function settle(
    session: SessionRow,
    ctx: MergedCardContext,
    base: string,
    probe: WorktreeProbe,
    onMachine: boolean,
  ): SiblingRebaseResult {
    const reason = `"${ctx.cardTitle}" merged into \`${base}\``;
    switch (probe.kind) {
      case 'current':
      case 'skipped':
        return probe.kind;
      case 'dirty': {
        const overlap = probe.overlap;
        if (!overlap || overlap.length === 0) return 'dirty-skipped';
        const files = overlap.map((f) => `\`${f}\``).join(', ');
        wake(
          session,
          `${reason}. This session has uncommitted changes and touches the same files (${files}), so it was not rebased automatically.`,
          `${reason} and changed files you are also editing: ${overlap.join(', ')}. Commit your work, then rebase onto origin/${base} and resolve any conflicts before continuing.`,
        );
        return 'dirty-woken';
      }
      case 'rebased':
        postSystemNote(
          session.id,
          `${reason}. Rebased this session onto \`origin/${base}\`${onMachine ? ' on its machine' : ''} automatically.`,
        );
        return 'rebased';
      case 'conflict': {
        const files = probe.files.length ? ` in ${probe.files.join(', ')}` : '';
        wake(
          session,
          `${reason}. Rebasing this session onto \`origin/${base}\` hit conflicts${files}, so it was aborted.`,
          `${reason} and your branch now conflicts with it${files}. Rebase onto origin/${base}, resolve the conflicts, run the affected tests and commit.${
            probe.detail ? `\n\n${probe.detail}` : ''
          }`,
        );
        return 'conflict-woken';
      }
    }
  }

  async function probeLocal(cwd: string, base: string): Promise<WorktreeProbe> {
    try {
      await runGit(cwd, ['fetch', '--no-tags', 'origin', base]);
    } catch {
      return { kind: 'skipped' };
    }
    let mergeBase: string;
    let tip: string;
    try {
      mergeBase = await runGit(cwd, ['merge-base', 'HEAD', `origin/${base}`]);
      tip = await runGit(cwd, ['rev-parse', `origin/${base}`]);
    } catch {
      return { kind: 'skipped' };
    }
    if (mergeBase === tip) return { kind: 'current' };

    let status: string;
    try {
      status = await runGit(cwd, ['status', '--porcelain']);
    } catch {
      return { kind: 'skipped' };
    }
    if (status !== '') {
      try {
        const upstream = lines(await runGit(cwd, ['diff', '--name-only', mergeBase, tip]));
        // Committed, uncommitted and untracked paths this session touched.
        const own = [
          ...lines(await runGit(cwd, ['diff', '--name-only', mergeBase])),
          ...lines(await runGit(cwd, ['ls-files', '--others', '--exclude-standard'])),
        ];
        return { kind: 'dirty', overlap: overlapOf(upstream, own) };
      } catch {
        return { kind: 'dirty', overlap: null };
      }
    }

    const outcome = await rebase({ cwd, baseBranch: base });
    if (outcome.kind === 'rebased') return { kind: 'rebased' };
    if (outcome.kind === 'noop') return { kind: 'current' };
    if (outcome.kind === 'conflict') return { kind: 'conflict', files: [], detail: outcome.detail };
    return { kind: 'skipped' };
  }

  async function probeMachine(session: SessionRow, base: string): Promise<WorktreeProbe> {
    if (!deps.desktop) return { kind: 'skipped' };
    const out = await deps.desktop.rebase(session, base);
    if (!out.ok) {
      if (out.code === 'dirty') {
        // Older desktop apps do not send the lists; overlap is then unknown.
        return { kind: 'dirty', overlap: out.state?.overlapFiles ?? null };
      }
      console.warn(
        `[epic-rebase] desktop rebase for ${session.id.slice(0, 8)} not run: ${out.code} ${out.message}`,
      );
      return { kind: 'skipped' };
    }
    if (out.state.rebase === 'rebased') return { kind: 'rebased' };
    if (out.state.rebase === 'conflict') {
      return { kind: 'conflict', files: out.state.conflictFiles ?? [], detail: '' };
    }
    return { kind: 'current' };
  }

  /** The repo default branch by name, read through this session's worktree or machine. */
  async function resolveDefaultBranch(session: SessionRow): Promise<string> {
    if (session.runner_kind === 'desktop') {
      try {
        return toBranch(await deps.desktop?.defaultBranch(session)) ?? 'main';
      } catch {
        return 'main';
      }
    }
    try {
      const ref = await runGit(session.worktree_path as string, [
        'rev-parse',
        '--abbrev-ref',
        'origin/HEAD',
      ]);
      return toBranch(ref.replace(/^origin\//, '')) ?? 'main';
    } catch {
      return 'main';
    }
  }

  /**
   * The only place that decides whether `sessionId` should follow the merge
   * of `mergedCardId`, and onto which branch. It reads the current rows every
   * time, so deferred work is re-checked when it finally runs: a session that
   * changed base, started a retarget, left the epic or was archived meanwhile
   * is dropped. An unset base means the repo default, and every base is
   * compared by name, so "unset" and an explicit default branch match. A
   * configured base that is not a safe branch name matches nothing.
   */
  async function targetFor(
    mergedCardId: string,
    sessionId: string,
  ): Promise<{ session: SessionRow; ctx: MergedCardContext } | null> {
    const card = stmts.getKanbanCard.get(mergedCardId) as KanbanCardRow | undefined;
    const epic = epicFor(card);
    if (!card || !epic || card.session_id === sessionId) return null;
    const worker = listEpicWorkers(stmts, epic).find(
      (w) => w.session.id === sessionId && w.card.id !== card.id,
    );
    if (!worker) return null;
    const { session, card: sibling } = worker;
    if (session.pr_base_pending_from) return null;
    if (session.runner_kind === 'desktop') {
      if (!session.runner_machine_id || !deps.desktop) return null;
    } else if (!session.use_worktree || !session.worktree_path) {
      return null;
    }

    let repoDefault: Promise<string> | null = null;
    const baseOf = (s: SessionRow | undefined, c: KanbanCardRow): Promise<string | null> => {
      const raw = effectiveSessionPrBaseBranch(s, c, epic);
      if (raw === null || raw.trim() === '') return (repoDefault ??= resolveDefaultBranch(session));
      return Promise.resolve(toBranch(raw));
    };
    const mergedSession = card.session_id
      ? (stmts.getSession.get(card.session_id) as SessionRow | undefined)
      : undefined;
    const mergedBase = await baseOf(mergedSession, card);
    if (!mergedBase || (await baseOf(session, sibling)) !== mergedBase) return null;
    return { session, ctx: { cardId: card.id, cardTitle: card.title, baseBranch: mergedBase } };
  }

  /** Retries a lock-deferred session once the current lock owner lets go. */
  function retryOnLockRelease(sessionId: string): void {
    if (lockWaiters.has(sessionId)) return;
    lockWaiters.add(sessionId);
    void waitForSessionWorktreeLockRelease(sessionId).then(() => {
      lockWaiters.delete(sessionId);
      const mergedCardId = pending.get(sessionId);
      if (!mergedCardId) return;
      pending.delete(sessionId);
      const run = attempt(mergedCardId, sessionId, false).catch((err: unknown) => {
        console.warn(`[epic-rebase] lock retry for ${sessionId.slice(0, 8)} failed:`, err);
        return 'skipped' as const;
      });
      lockRetries.set(sessionId, run);
    });
  }

  /**
   * Every path that rebases a sibling (right after the merge, at a turn tail,
   * after a lock release) runs through here and through `targetFor`.
   */
  async function attempt(
    mergedCardId: string,
    sessionId: string,
    fromTurnTail: boolean,
  ): Promise<SiblingRebaseResult | null> {
    if (!(await targetFor(mergedCardId, sessionId))) return null;
    const row = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (row?.runner_kind === 'desktop' && finalizeStartingForSession(sessionId)) {
      // A desktop Finalize rebases the machine worktree itself.
      return 'skipped';
    }
    if (hasPushedFinalizeRun(stmts, sessionId)) return 'skipped';
    if (finalizeOwns(sessionId)) {
      pending.set(sessionId, mergedCardId);
      return 'deferred';
    }
    if (row?.runner_kind !== 'desktop' && !existsSync(row?.worktree_path ?? '')) return 'skipped';
    // The turn tail runs after the process left activeProcesses but its task row
    // may still read running; the tail itself proves the turn is over.
    if (!fromTurnTail && isBusy(sessionId)) {
      pending.set(sessionId, mergedCardId);
      return 'deferred';
    }
    if (!tryAcquireSessionWorktreeLock(sessionId, 'sibling-rebase')) {
      pending.set(sessionId, mergedCardId);
      retryOnLockRelease(sessionId);
      return 'deferred';
    }
    let result: SiblingRebaseResult | null;
    try {
      // Re-checked under the lock: a retarget or branch switch holds the same
      // lock, so the target cannot change between here and the rebase.
      const target = await targetFor(mergedCardId, sessionId);
      if (!target) {
        result = null;
      } else if (finalizeOwns(sessionId)) {
        // A Finalize kickoff can win the race for the lock we were waiting on.
        pending.set(sessionId, mergedCardId);
        result = 'deferred';
      } else {
        const { session, ctx } = target;
        const onMachine = session.runner_kind === 'desktop';
        const probe = onMachine
          ? await probeMachine(session, ctx.baseBranch)
          : await probeLocal(session.worktree_path as string, ctx.baseBranch);
        result = settle(session, ctx, ctx.baseBranch, probe, onMachine);
      }
    } catch (err) {
      console.warn(`[epic-rebase] ${sessionId.slice(0, 8)} failed:`, err);
      result = 'skipped';
    } finally {
      releaseSessionWorktreeLock(sessionId, 'sibling-rebase');
    }
    if (!fromTurnTail) deps.drainQueue(sessionId);
    return result;
  }

  /** Signals the merged card's epic siblings. Returns per-session results. */
  async function onCardMerged(cardId: string): Promise<Map<string, SiblingRebaseResult>> {
    const results = new Map<string, SiblingRebaseResult>();
    const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
    const epic = epicFor(card);
    if (!card || !epic) return results;
    for (const { session } of listEpicWorkers(stmts, epic)) {
      const result = await attempt(cardId, session.id, false);
      if (result) results.set(session.id, result);
    }
    return results;
  }

  /** Called on a turn's tail, after auto-commit and before the queue drains. */
  async function onTurnTail(sessionId: string): Promise<SiblingRebaseResult | null> {
    const mergedCardId = pending.get(sessionId);
    if (!mergedCardId) return null;
    pending.delete(sessionId);
    return attempt(mergedCardId, sessionId, true);
  }

  return {
    onCardMerged,
    onTurnTail,
    pendingSessionIds: () => [...pending.keys()],
    /** The latest retry started by a lock release, for tests. */
    lockRetryFor: (sessionId: string) => lockRetries.get(sessionId) ?? null,
  };
}

export type EpicSiblingRebaser = ReturnType<typeof createEpicSiblingRebaser>;

let active: EpicSiblingRebaser | null = null;

export function initEpicSiblingRebase(deps: EpicSiblingRebaseDeps): void {
  active = createEpicSiblingRebaser(deps);
}

/** Broadcast observer: both native and GitHub merges emit `webhook_pr_merged`. */
export function observeBroadcastForEpicSiblingRebase(data: Record<string, unknown>): void {
  if (!active || data.type !== 'webhook_pr_merged') return;
  const cardId = typeof data.cardId === 'string' ? data.cardId : null;
  if (!cardId) return;
  active.onCardMerged(cardId).catch((err: unknown) => {
    console.warn('[epic-rebase] sibling signal failed:', err);
  });
}

export async function runPendingEpicSiblingRebase(sessionId: string): Promise<void> {
  if (!active) return;
  try {
    await active.onTurnTail(sessionId);
  } catch (err) {
    console.warn('[epic-rebase] pending rebase failed:', err);
  }
}
