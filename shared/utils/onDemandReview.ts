/**
 * On-demand review: a review of a session's current changes, uncommitted work
 * included, that the owner asks for outside Finalize. It runs only on the
 * machine the session's code is on, so web and mobile offer it only where it
 * can work. Shared by web and mobile.
 */
import { isDesktopRunSession, type DesktopRunSessionFields } from './desktopRunSession.js';
import { diffOnlyReviewLabel } from './finalizeTimeline.js';

export {
  isReviewBranchName,
  REVIEW_BRANCH_NAME_MAX,
  reviewBranchNameProblem,
} from './reviewBranchName.js';

export const ON_DEMAND_REVIEW_KIND = 'on_demand_review';
export const ON_DEMAND_REVIEW_EVENT = 'on_demand_review';

export type OnDemandReviewStatus =
  | 'running'
  | 'approved'
  | 'changes_requested'
  | 'no_changes'
  | 'failed'
  | 'cancelled';

export interface OnDemandFinding {
  id: string;
  path: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  severity: number | null;
  body: string;
}

export interface OnDemandReviewSummary {
  id: string;
  sessionId: string;
  status: OnDemandReviewStatus;
  verdict: string | null;
  startedAt: number;
  endedAt: number | null;
  baseBranch: string | null;
  /**
   * Where the base came from: `remote` (a freshly fetched remote copy, see `baseRemote`),
   * `local` (the local branch, no remote copy) or `none` (no such branch, only
   * the changes since the last commit). Absent on older reviews.
   */
  baseSource?: OnDemandBaseSource | null;
  /** The person chose this base for the review, instead of the default. */
  baseChosen?: boolean;
  /** The remote whose copy was the base, when `baseSource` is `remote`. */
  baseRemote?: string | null;
  headSha: string | null;
  message: string | null;
  baseNote: string | null;
  ranOn: string | null;
  changedFileCount: number | null;
  partial: boolean;
  changesInProgress: boolean;
  /** The engine the review ran with; absent or null on older reviews. */
  engine?: string | null;
  /**
   * Set when the review's engine could not start where it runs: the engines
   * that can, offered as Review with another engine. May be empty.
   */
  engineChoices?: string[] | null;
  /** Why the reviewer read only the diff; absent or null when it read the worktree. */
  diffOnly?: 'no_access' | 'reads_failed' | null;
  findings: OnDemandFinding[];
}

export const ON_DEMAND_BASE_SOURCES = ['remote', 'local', 'none'] as const;
export type OnDemandBaseSource = (typeof ON_DEMAND_BASE_SOURCES)[number];

/** One branch the review can compare against, as the branch picker lists it. */
export interface ReviewBranchOption {
  name: string;
  /** There is a local branch of this name. */
  local: boolean;
  /** A remote has a copy of it; the review compares with that, freshly fetched. */
  remote: boolean;
  /** The remotes that have it, `origin` first; empty when unknown (older desktop apps). */
  remotes: string[];
  /** What a review compares against when nobody picks: the PR base or the project default. */
  isDefault: boolean;
  /** The session's remembered choice. */
  remembered: boolean;
  /** Chosen for an earlier review of this session. */
  recent: boolean;
  /** Unix seconds of the newest commit on it; null when unknown. */
  committedAt: number | null;
}

export interface OnDemandReviewBranches {
  /** False when the machine cannot list branches (an older desktop app, which reviews only against the default). */
  supported: boolean;
  /** Why the list is missing, when it is. */
  message: string | null;
  defaultBranch: string | null;
  /** The session's remembered choice; null: the default. */
  baseChoice: string | null;
  branches: ReviewBranchOption[];
}

/** Where a listed branch lives: `origin`, `origin, upstream`, `local only`, or `remote`. */
export function reviewBranchWhere(
  b: Pick<ReviewBranchOption, 'local' | 'remote'> & { remotes?: string[] },
): string {
  if (b.remotes?.length) return b.remotes.join(', ');
  if (b.remote) return 'remote';
  if (b.local) return 'local only';
  return '';
}

/** `against release/2.3 (origin)`, `against wip (local only)`, `against main`. */
export function onDemandBaseLabel(
  review:
    | Pick<OnDemandReviewSummary, 'baseBranch' | 'baseSource' | 'baseRemote'>
    | null
    | undefined,
): string {
  if (!review?.baseBranch) return '';
  const where =
    review.baseSource === 'remote'
      ? ` (${review.baseRemote || 'origin'})`
      : review.baseSource === 'local'
        ? ' (local only)'
        : '';
  return `against ${review.baseBranch}${where}`;
}

/** The Review button's label: `Review`, or `Review against <branch>` for a remembered choice. */
export function onDemandReviewLabel(
  baseChoice: string | null | undefined,
  defaultBranch?: string | null,
): string {
  return baseChoice && baseChoice !== defaultBranch ? `Review against ${baseChoice}` : 'Review';
}

/** Case-insensitive substring match on the branch name; an empty query keeps all. */
export function filterReviewBranches<T extends { name: string }>(
  branches: T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  return q ? branches.filter((b) => b.name.toLowerCase().includes(q)) : branches;
}

export interface OnDemandReviewSession extends DesktopRunSessionFields {
  owner_user_id?: string | null;
  worktree_path?: string | null;
  use_worktree?: number | null;
}

export interface OnDemandReviewContext {
  surface: 'web' | 'mobile';
  /** Signed-in user; null when unknown (the local server has no login). */
  currentUserId: string | null;
  /** This client's desktop machine id; null on a plain browser and on mobile. */
  clientMachineId?: string | null;
  /** This client talks to the desktop app's bundled local server. */
  localServer?: boolean;
}

export interface OnDemandReviewAvailability {
  show: boolean;
  disabledReason: string | null;
}

const HIDDEN: OnDemandReviewAvailability = { show: false, disabledReason: null };

/**
 * Whether to offer Review for a session here. Desktop-run sessions: for the
 * owner, on web only in the desktop app on the session's machine, on mobile
 * only while that machine is online. Local-server sessions: when the session
 * has a folder. Sessions a cloud Hub runs: never.
 */
export function onDemandReviewAvailability(
  session: OnDemandReviewSession | null | undefined,
  ctx: OnDemandReviewContext,
): OnDemandReviewAvailability {
  if (!session) return HIDDEN;
  if (isDesktopRunSession(session)) {
    if (ctx.currentUserId && session.owner_user_id && session.owner_user_id !== ctx.currentUserId) {
      return HIDDEN;
    }
    if (ctx.currentUserId && !session.owner_user_id) return HIDDEN;
    if (ctx.surface === 'mobile') {
      return session.runner_online === true ? { show: true, disabledReason: null } : HIDDEN;
    }
    if (!ctx.clientMachineId || ctx.clientMachineId !== session.runner_machine_id) return HIDDEN;
    if (session.runner_online === false) {
      return { show: true, disabledReason: 'This computer is not connected to the Hub.' };
    }
    return { show: true, disabledReason: null };
  }
  if (session.runner_kind || !ctx.localServer || ctx.surface === 'mobile') return HIDDEN;
  if (session.worktree_path || Number(session.use_worktree ?? 1) === 0) {
    return { show: true, disabledReason: null };
  }
  return HIDDEN;
}

function plural(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`;
}

/** Short result text for buttons and badges. */
export function onDemandResultSummary(
  review: Pick<OnDemandReviewSummary, 'status' | 'message' | 'findings'> | null | undefined,
): string {
  if (!review) return '';
  const n = review.findings?.length ?? 0;
  switch (review.status) {
    case 'running':
      return 'Reviewing';
    case 'approved':
      return n ? `Approved, ${plural(n, 'note')}` : 'Approved';
    case 'changes_requested':
      return plural(n, 'finding');
    case 'no_changes':
      return 'No changes';
    case 'cancelled':
      return 'Cancelled';
    case 'failed':
      // The reason is shown on its own line; repeating it here showed it twice.
      return 'Failed';
    default:
      return '';
  }
}

/** Whether the reviewer actually read the changes (so diff notes apply). */
export function onDemandReviewRan(
  review: Pick<OnDemandReviewSummary, 'status'> | null | undefined,
): boolean {
  return review?.status === 'approved' || review?.status === 'changes_requested';
}

/**
 * The notes under a review's result line: the reason it stopped, then notes
 * about the diff, which only apply when the reviewer read it.
 */
export function onDemandReviewNotes(
  review: Pick<
    OnDemandReviewSummary,
    'status' | 'message' | 'partial' | 'changesInProgress' | 'baseNote' | 'diffOnly'
  >,
): string[] {
  const ran = onDemandReviewRan(review);
  return [
    review.status === 'failed' || review.status === 'cancelled' || review.status === 'no_changes'
      ? review.message
      : null,
    ran ? diffOnlyReviewLabel(review.diffOnly ?? null) : null,
    ran && review.partial
      ? 'Part of the diff was too large to include; the reviewer covered what fit.'
      : null,
    ran && review.changesInProgress
      ? 'The agent was working while this ran, so some changes may have been mid-edit.'
      : null,
    ran ? review.baseNote : null,
  ].filter((n): n is string => !!n);
}

/**
 * Engines to offer as Review with another engine, or null when the review
 * did not fail on its engine. An empty list means none can start there.
 */
export function onDemandEngineChoices(
  review: Pick<OnDemandReviewSummary, 'status' | 'engineChoices'> | null | undefined,
): string[] | null {
  if (!review || review.status !== 'failed' || !Array.isArray(review.engineChoices)) return null;
  return review.engineChoices.filter((e) => typeof e === 'string');
}

/** `0:42`, `12:05`, `1:05:03`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** `path:12` / `path:12-14` / `path` / `General`. */
export function findingLocation(f: OnDemandFinding): string {
  if (!f.path) return 'General';
  if (f.lineStart == null) return f.path;
  if (f.lineEnd != null && f.lineEnd !== f.lineStart)
    return `${f.path}:${f.lineStart}-${f.lineEnd}`;
  return `${f.path}:${f.lineStart}`;
}

function severityText(f: OnDemandFinding): string {
  return f.severity != null ? ` (severity ${f.severity}/10)` : '';
}

function whereText(f: OnDemandFinding): string {
  if (!f.path) return '';
  return f.lineStart != null ? ` in \`${f.path}\` at line ${f.lineStart}` : ` in \`${f.path}\``;
}

function quoteBody(body: string, indent = ''): string {
  return body
    .trim()
    .split('\n')
    .map((l) => (l ? `${indent}> ${l}` : `${indent}>`))
    .join('\n');
}

/** Composer text for Ask agent to fix. */
export function askToFixOnDemandPrompt(f: OnDemandFinding): string {
  return `Fix this on-demand review finding${severityText(f)}${whereText(f)}:\n\n${quoteBody(f.body)}\n`;
}

/**
 * One message for Fix all: every finding, most severe first (unrated last,
 * ties keep the reviewer's order), so the agent fixes them in one turn.
 */
export function askToFixAllOnDemandPrompt(findings: readonly OnDemandFinding[]): string {
  if (findings.length === 1) return askToFixOnDemandPrompt(findings[0]!);
  const ordered = findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => (b.f.severity ?? -1) - (a.f.severity ?? -1) || a.i - b.i)
    .map(({ f }) => f);
  const items = ordered.map(
    (f, n) => `${n + 1}. Finding${severityText(f)}${whereText(f)}:\n\n${quoteBody(f.body, '   ')}`,
  );
  return `Fix these ${findings.length} on-demand review findings:\n\n${items.join('\n\n')}\n`;
}

function isReview(v: unknown): v is OnDemandReviewSummary {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.status === 'string';
}

/** The review a chat system message carries, or null when it is not an on-demand review note. */
export function parseOnDemandReviewMetadata(raw: unknown): OnDemandReviewSummary | null {
  let meta: unknown = raw;
  if (typeof raw === 'string') {
    try {
      meta = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!meta || typeof meta !== 'object') return null;
  const m = meta as Record<string, unknown>;
  if (m.kind !== ON_DEMAND_REVIEW_KIND || !isReview(m.review)) return null;
  const review = m.review;
  return {
    ...review,
    findings: Array.isArray(review.findings)
      ? review.findings.filter(
          (f): f is OnDemandFinding =>
            !!f && typeof f === 'object' && typeof (f as OnDemandFinding).body === 'string',
        )
      : [],
  };
}

/** Whether a WebSocket payload is an on-demand review update. */
export function isOnDemandReviewEvent(data: unknown): data is {
  type: typeof ON_DEMAND_REVIEW_EVENT;
  sessionId: string;
  review: OnDemandReviewSummary;
} {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return d.type === ON_DEMAND_REVIEW_EVENT && typeof d.sessionId === 'string' && isReview(d.review);
}
