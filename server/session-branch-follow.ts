/**
 * A session follows the branch its worktree has checked out.
 *
 * The session row stores the branch (`worktree_branch`) because push,
 * Finalize, the changes indicator and reviewer-feedback routing look sessions
 * up by it. Nothing forces the worktree to stay on that branch, though: the
 * agent may `git switch` to a PR branch or create a new one, as in any editor.
 * At the end of each turn this reads HEAD and records it, so every one of
 * those features keeps working on whatever branch the work is on.
 *
 * Three cases are not followed: a detached HEAD (no branch to ship), the base
 * branch (Finalize would push straight to it), and a branch another live
 * session holds (two sessions would push over each other). Those get a note
 * in the timeline, and the next turn leads with it so the agent sees it too.
 */
import { v4 as uuidv4 } from 'uuid';
import { resolveDefaultBranchIn } from './git-default-branch.js';
import { resolveSessionProject } from './session-checkpoint-rewind.js';
import { getSessionOwner } from './session-ownership.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import { acquireSessionWorktreeLock, releaseSessionWorktreeLock } from './session-worktree-lock.js';
import type { SessionWorktreeIo } from './session-env/worktree-io.js';
import { resolveFinalizeBaseBranchForCard } from './finalize/resolve-base-branch.js';
import type {
  BroadcastFn,
  KanbanCardRow,
  KanbanEpicRow,
  MessageRow,
  SessionRow,
  Stmts,
} from './types.js';

export const BRANCH_FOLLOW_NOTE_KIND = 'branch_follow';

export type BranchFollowOutcome =
  | { kind: 'unchanged'; branch: string }
  | { kind: 'detached' }
  | { kind: 'followed'; from: string | null; to: string }
  | { kind: 'refused'; reason: 'base'; branch: string; kept: string | null }
  | { kind: 'refused'; reason: 'held'; branch: string; kept: string | null; heldBy: string };

export interface BranchFollowDeps {
  stmts: Pick<
    Stmts,
    | 'getSession'
    | 'updateSessionWorktreePath'
    | 'setSessionWorktreeCheckoutBranch'
    | 'getSessionIdsByWorktreeBranch'
    | 'addMessage'
    | 'getMessageById'
  > &
    Partial<
      Pick<Stmts, 'getKanbanCardBySession' | 'getKanbanEpic' | 'getPushedFinalizeRunForSession'>
    >;
  broadcast: BroadcastFn;
  /** Broadcast the refreshed session row (`session-updated`). */
  broadcastSession?: (session: SessionRow) => void;
  /** The effective PR base; defaults to {@link resolveSessionEffectiveBase}. */
  resolveEffectiveBase?: (session: SessionRow) => Promise<string | null>;
  /** Repository identity for branch ownership; defaults to {@link sessionRepoKey}. */
  repoKeyOf?: (row: SessionRow) => string | null;
  /** Worktree access; defaults to the session's own worktree IO. */
  ioFor?: (sessionId: string, hostPath: string) => Promise<SessionWorktreeIo>;
}

/** The checked-out branch, or null on a detached or unborn HEAD. */
export async function readCheckedOutBranch(io: SessionWorktreeIo): Promise<string | null> {
  const r = await io.git(['symbolic-ref', '-q', '--short', 'HEAD']);
  if (r.exitCode !== 0) return null;
  const branch = r.stdout.trim();
  return branch || null;
}

/**
 * The PR base Finalize targets for this session, resolved through the same
 * session, card, epic, repository-default chain Finalize uses. Null when it
 * cannot be resolved.
 */
export async function resolveSessionEffectiveBase(
  stmts: Partial<Pick<Stmts, 'getKanbanCardBySession' | 'getKanbanEpic'>>,
  session: SessionRow,
): Promise<string | null> {
  if (!session.worktree_path) return null;
  const card = (stmts.getKanbanCardBySession?.get(session.id) as KanbanCardRow | undefined) ?? null;
  const getEpic = stmts.getKanbanEpic;
  try {
    return await resolveFinalizeBaseBranchForCard({
      card,
      session,
      worktreePath: session.worktree_path,
      getEpic: getEpic ? (id) => getEpic.get(id) as KanbanEpicRow | undefined : undefined,
    });
  } catch {
    return null;
  }
}

/**
 * Branches a session must never ship as its own: the repository default, the
 * session's own target, and the effective PR base (which may come from its
 * card or epic).
 */
export async function protectedBranchesFor(
  session: Pick<SessionRow, 'pr_base_branch'>,
  io: SessionWorktreeIo,
  effectiveBase: string | null = null,
): Promise<Set<string>> {
  const out = new Set<string>();
  const base = session.pr_base_branch?.trim();
  if (base) out.add(base);
  if (effectiveBase) out.add(effectiveBase);
  try {
    const def = await resolveDefaultBranchIn(io);
    if (def) out.add(def);
  } catch {
    /* no default resolvable; the PR bases alone still protect */
  }
  return out;
}

/**
 * Branches a session is in the middle of taking (a picker switch between its
 * ownership check and recording the branch). Held here so a second session
 * cannot pass the same check meanwhile; {@link sessionHoldingBranch} counts
 * them, so turn-end following and push refuse them too. One Hub process owns
 * every session, so an in-memory map is the whole truth.
 */
const reservations = new Map<symbol, { sessionId: string; repo: string | null; branch: string }>();

export type BranchReservation = { ok: true; release: () => void } | { ok: false; heldBy: string };

/**
 * Check that no other session in the repository holds or is taking `branch`,
 * and reserve it for `sessionId` in the same synchronous step. Call `release`
 * once the branch is recorded on the session (or the switch failed).
 */
export function reserveBranch(
  stmts: Pick<Stmts, 'getSession' | 'getSessionIdsByWorktreeBranch'> &
    Partial<Pick<Stmts, 'getPushedFinalizeRunForSession'>>,
  sessionId: string,
  branch: string,
  repoKeyOf: (row: SessionRow) => string | null = sessionRepoKey,
): BranchReservation {
  const heldBy = sessionHoldingBranch(stmts, sessionId, branch, repoKeyOf);
  if (heldBy) return { ok: false, heldBy };
  const self = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const token = Symbol(branch);
  reservations.set(token, { sessionId, repo: self ? repoKeyOf(self) : null, branch });
  return { ok: true, release: () => void reservations.delete(token) };
}

/**
 * Which repository a session's branches live in. Two projects on the same
 * GitHub repository share branch names; two unrelated projects do not.
 */
export function sessionRepoKey(row: SessionRow): string | null {
  const project = resolveSessionProject(row);
  if (!project) return null;
  if (project.gitHost === 'agenthub') return `hub:${project.id}`;
  const repo = project.githubRepo?.trim().toLowerCase();
  return repo ? `github:${repo}` : `project:${project.id}`;
}

/**
 * Another session in the same repository that owns `branch`, if any. An owner
 * is a live session whose stored branch it is, unless Finalize already pushed
 * that session: it is then locked read-only and never ships again, so a new
 * session may pick its PR branch up (the case of continuing someone's PR).
 * A session whose repository cannot be resolved counts as the same one, so an
 * unknown owner still blocks. Branches being taken right now (a reservation)
 * count too.
 */
export function sessionHoldingBranch(
  stmts: Pick<Stmts, 'getSession' | 'getSessionIdsByWorktreeBranch'> &
    Partial<Pick<Stmts, 'getPushedFinalizeRunForSession'>>,
  sessionId: string,
  branch: string,
  repoKeyOf: (row: SessionRow) => string | null = sessionRepoKey,
): string | null {
  const self = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const selfRepo = self ? repoKeyOf(self) : null;
  const rows = stmts.getSessionIdsByWorktreeBranch.all(branch) as Array<{ id: string }>;
  for (const row of rows) {
    if (row.id === sessionId) continue;
    const other = stmts.getSession.get(row.id) as SessionRow | undefined;
    if (!other || other.deleted_at) continue;
    const pushed = stmts.getPushedFinalizeRunForSession?.get(row.id) as
      | { status?: string }
      | undefined;
    if (pushed?.status === 'pushed') continue;
    const otherRepo = repoKeyOf(other);
    if (selfRepo && otherRepo && selfRepo !== otherRepo) continue;
    return row.id;
  }
  for (const r of reservations.values()) {
    if (r.branch !== branch || r.sessionId === sessionId) continue;
    if (selfRepo && r.repo && selfRepo !== r.repo) continue;
    return r.sessionId;
  }
  return null;
}

const lastNoteKey = new Map<string, string>();
const pendingNotice = new Map<string, string>();

export function __resetBranchFollowForTests(): void {
  reservations.clear();
  lastNoteKey.clear();
  pendingNotice.clear();
}

/** Note to lead the next turn with, once, after a branch was refused or followed. */
export function takeBranchFollowNotice(sessionId: string): string | null {
  const notice = pendingNotice.get(sessionId) ?? null;
  pendingNotice.delete(sessionId);
  return notice;
}

export function describeBranchFollow(outcome: BranchFollowOutcome): string | null {
  switch (outcome.kind) {
    case 'followed':
      return outcome.from
        ? `This session now follows branch \`${outcome.to}\` (was \`${outcome.from}\`). Finalize and push ship \`${outcome.to}\`; commits left on \`${outcome.from}\` stay there.`
        : `This session now follows branch \`${outcome.to}\`.`;
    case 'refused': {
      const kept = outcome.kept ? `\`${outcome.kept}\`` : 'its previous branch';
      if (outcome.reason === 'base') {
        return `The worktree is on \`${outcome.branch}\`, the base branch. Finalize never pushes the base branch, so this session still ships ${kept}. Switch back, or create a branch for this work with \`git switch -c <name>\`.`;
      }
      if (outcome.kept === outcome.branch) {
        return `Branch \`${outcome.branch}\` also belongs to another session (${outcome.heldBy.slice(0, 8)}), so Finalize will not push it from this session. Create a branch for this work with \`git switch -c <name>\`.`;
      }
      return `Branch \`${outcome.branch}\` belongs to another session (${outcome.heldBy.slice(0, 8)}), so this session still ships ${kept}. Switch back, or create a branch for this work with \`git switch -c <name>\`.`;
    }
    default:
      return null;
  }
}

/**
 * Record the worktree's checked-out branch as the session branch. Never throws;
 * a git failure leaves the session as it was.
 */
export async function followCheckedOutBranch(
  sessionId: string,
  deps: BranchFollowDeps,
): Promise<BranchFollowOutcome | null> {
  // Taken before the first await, so the next turn's start and a picker
  // switch, which use the same per-session worktree lock, wait for this
  // follow to read HEAD and record it; a stale read can never overwrite a
  // switch that lands meanwhile. When something else holds the lock, this
  // waits, then reads the session and HEAD as they are after it.
  const locked = acquireSessionWorktreeLock(sessionId, 'branch-follow');
  let releaseReservation: (() => void) | undefined;
  try {
    await locked;
    const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session?.worktree_path) return null;
    const io = await (deps.ioFor ?? sessionWorktreeIoFor)(sessionId, session.worktree_path);
    const decided = await decideBranchFollow(sessionId, session, io, deps);
    // A followed branch stays reserved until it is recorded below, so another
    // session's follow or switch cannot claim it in between.
    releaseReservation = decided.release;
    const outcome = decided.outcome;
    if (outcome.kind === 'followed') {
      deps.stmts.updateSessionWorktreePath.run(session.worktree_path, outcome.to, sessionId);
      deps.stmts.setSessionWorktreeCheckoutBranch.run(outcome.to, sessionId);
      const updated = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
      if (updated) deps.broadcastSession?.(updated);
    }
    postNoteOnce(sessionId, outcome, deps);
    return outcome;
  } catch (err) {
    console.warn('[branch-follow] failed:', (err as Error).message);
    return null;
  } finally {
    releaseReservation?.();
    await locked.catch(() => undefined);
    releaseSessionWorktreeLock(sessionId, 'branch-follow');
  }
}

async function decideBranchFollow(
  sessionId: string,
  session: SessionRow,
  io: SessionWorktreeIo,
  deps: BranchFollowDeps,
): Promise<{ outcome: BranchFollowOutcome; release?: () => void }> {
  const current = await readCheckedOutBranch(io);
  if (!current) return { outcome: { kind: 'detached' } };
  const stored = session.worktree_branch ?? null;
  if (current === stored) {
    // Already recorded, but it may have been recorded without a claim (an
    // older row, or a concurrent recording): say so rather than accept it.
    const heldBy = sessionHoldingBranch(deps.stmts, sessionId, current, deps.repoKeyOf);
    if (heldBy) {
      return {
        outcome: { kind: 'refused', reason: 'held', branch: current, kept: stored, heldBy },
      };
    }
    return { outcome: { kind: 'unchanged', branch: current } };
  }
  const effectiveBase = await (
    deps.resolveEffectiveBase ?? ((row: SessionRow) => resolveSessionEffectiveBase(deps.stmts, row))
  )(session);
  if ((await protectedBranchesFor(session, io, effectiveBase)).has(current)) {
    return { outcome: { kind: 'refused', reason: 'base', branch: current, kept: stored } };
  }
  // The ownership check and the reservation happen in one synchronous step;
  // after the last await above, so no other follow can check in between.
  const reservation = reserveBranch(deps.stmts, sessionId, current, deps.repoKeyOf);
  if (!reservation.ok) {
    return {
      outcome: {
        kind: 'refused',
        reason: 'held',
        branch: current,
        kept: stored,
        heldBy: reservation.heldBy,
      },
    };
  }
  return {
    outcome: { kind: 'followed', from: stored, to: current },
    release: reservation.release,
  };
}

function postNoteOnce(sessionId: string, outcome: BranchFollowOutcome, deps: BranchFollowDeps) {
  const text = describeBranchFollow(outcome);
  if (!text) {
    // Back on a followable branch: a later refusal should be reported again.
    lastNoteKey.delete(sessionId);
    return;
  }
  const key = JSON.stringify(outcome);
  if (lastNoteKey.get(sessionId) === key) return;
  lastNoteKey.set(sessionId, key);
  postBranchSwitchNote(sessionId, text, deps, { outcome });
}

/**
 * Post a branch note to the timeline and queue it for the agent's next turn,
 * which cannot see timeline system rows on a resumed CLI session.
 */
export function postBranchSwitchNote(
  sessionId: string,
  text: string,
  deps: Pick<BranchFollowDeps, 'broadcast'> & {
    stmts: Pick<Stmts, 'addMessage' | 'getMessageById'>;
  },
  extra: Record<string, unknown> = {},
): void {
  pendingNotice.set(sessionId, `[Agent Hub] ${text}`);
  const msgId = uuidv4();
  const metadata = JSON.stringify({ kind: BRANCH_FOLLOW_NOTE_KIND, ...extra });
  deps.stmts.addMessage.run(
    msgId,
    sessionId,
    'system',
    text,
    null,
    null,
    null,
    metadata,
    null,
    null,
    null,
  );
  const message = (deps.stmts.getMessageById.get(msgId) as MessageRow | undefined) ?? {
    id: msgId,
    session_id: sessionId,
    role: 'system' as const,
    content: text,
    engine: null,
    model: null,
    attachments: null,
    metadata,
    created_at: new Date().toISOString(),
  };
  deps.broadcast({
    type: 'message_added',
    sessionId,
    ownerUserId: getSessionOwner(sessionId),
    message,
  });
}

export interface SessionBranchStatus {
  /** Checked-out branch; null on a detached HEAD. */
  branch: string | null;
  /** Upstream ref (`origin/x`), or null when the branch has none. */
  upstream: string | null;
  /** Commits on HEAD not on the upstream (or the default branch when there is none). */
  ahead: number | null;
  /** Commits on the upstream not on HEAD; null without an upstream. */
  behind: number | null;
  /** Local branches in the worktree, current first. */
  localBranches: string[];
}

/**
 * What the session header shows: the branch, its upstream, and how far apart
 * they are, as of the last fetch (like an editor's sync indicator).
 */
export async function readSessionBranchStatus(io: SessionWorktreeIo): Promise<SessionBranchStatus> {
  const branch = await readCheckedOutBranch(io);
  const up = await io.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const upstream = up.exitCode === 0 ? up.stdout.trim() || null : null;

  let ahead: number | null = null;
  let behind: number | null = null;
  if (upstream) {
    const counts = await io.git(['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
    if (counts.exitCode === 0) {
      const [b, a] = counts.stdout.trim().split(/\s+/).map(Number);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        ahead = a;
        behind = b;
      }
    }
  } else {
    const def = await resolveDefaultBranchIn(io).catch(() => null);
    if (def) {
      const count = await io.git(['rev-list', '--count', `origin/${def}..HEAD`]);
      if (count.exitCode === 0 && /^\d+$/.test(count.stdout.trim())) {
        ahead = Number(count.stdout.trim());
      }
    }
  }

  const refs = await io.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  const all = refs.exitCode === 0 ? refs.stdout.split('\n').map((l) => l.trim()) : [];
  const localBranches = [
    ...(branch ? [branch] : []),
    ...all.filter((name) => name && name !== branch),
  ];
  return { branch, upstream, ahead, behind, localBranches };
}
