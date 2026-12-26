/**
 * Whether a session is ready for someone other than the person at the
 * Finalize button to start a run: the Server Agent acting on the user's
 * request, or any wrapper that takes an explicit session id.
 *
 * The UI only enables Finalize when the worktree has something to ship. An
 * agent sees no button, so this spells out every reason not to start one:
 * a run that would fail at once (uncommitted work, nothing new), one that
 * would race the session (a turn still running, a run already open), and
 * one that must start elsewhere (a session on the owner's machine).
 */
import { FINALIZE_SETTLED_STATUSES } from './terminal-statuses.js';
import type { FinalizeRunStatus } from '../types.js';

export const FINALIZE_READINESS_BLOCKER_CODES = [
  'session_mode',
  'pushed_locked',
  'desktop_run',
  'no_worktree',
  'worktree_unreadable',
  'base_unresolved',
  'uncommitted_changes',
  'nothing_to_ship',
  'behind_base',
  'turn_running',
  'run_in_progress',
  'run_ready_to_push',
  'review_needs_person',
] as const;

export type FinalizeReadinessBlockerCode = (typeof FINALIZE_READINESS_BLOCKER_CODES)[number];

export interface FinalizeReadinessBlocker {
  code: FinalizeReadinessBlockerCode;
  message: string;
}

export interface FinalizeReadinessFacts {
  /** Consult, Design and other non-shipping modes, or a workflow project. */
  modeBlocksFinalize: boolean;
  /** A Finalize run already pushed this session; it is read-only now. */
  pushedLocked: boolean;
  /** The session runs on its owner's machine; Finalize starts there. */
  desktopRunMachine: string | null;
  hasWorktree: boolean;
  /** Null when the worktree could not be read. */
  hasUncommitted: boolean | null;
  committable: boolean | null;
  baseBranch: string | null;
  /** Commits on the base branch the session branch does not have; null when unknown. */
  behindBase: number | null;
  baseUnresolvedReason?: string | null;
  turnRunning: boolean;
  latestRun: { id: string; status: FinalizeRunStatus | string } | null;
  /** The latest run waits for a person's choice on a review that kept failing. */
  reviewNeedsPerson?: boolean;
}

export interface FinalizeReadiness {
  ready: boolean;
  blockers: FinalizeReadinessBlocker[];
}

const SETTLED: ReadonlySet<string> = new Set(FINALIZE_SETTLED_STATUSES);

export function assessFinalizeReadiness(facts: FinalizeReadinessFacts): FinalizeReadiness {
  const blockers: FinalizeReadinessBlocker[] = [];
  const add = (code: FinalizeReadinessBlockerCode, message: string) =>
    blockers.push({ code, message });

  if (facts.modeBlocksFinalize) {
    add(
      'session_mode',
      'The session is in a mode that does not ship (Consult, Scoping, Design, Skill Builder) or belongs to a workflow project.',
    );
  }
  if (facts.pushedLocked) {
    add(
      'pushed_locked',
      'Finalize already pushed this session. Start a follow-up session for more changes.',
    );
  }
  if (facts.desktopRunMachine) {
    add(
      'desktop_run',
      `The session runs on ${facts.desktopRunMachine}. Its owner starts Finalize from the desktop app there.`,
    );
  }
  if (!facts.hasWorktree) {
    add('no_worktree', 'The session has no worktree, so there is nothing to finalize.');
  } else {
    // A readable worktree whose distance from its base is unknown is not
    // proven current, so it is not ready either.
    const baseUnknown =
      facts.hasUncommitted !== null && !facts.desktopRunMachine && facts.behindBase === null;
    if (
      (facts.baseUnresolvedReason !== undefined && facts.baseUnresolvedReason !== null) ||
      baseUnknown
    ) {
      add(
        'base_unresolved',
        facts.baseUnresolvedReason || "The session's base branch could not be compared.",
      );
    }
    // Unknown is not ready: an agent must not finalize what it cannot see.
    if (facts.hasUncommitted === null && !facts.desktopRunMachine) {
      add('worktree_unreadable', "The session's worktree could not be read.");
    }
    if (facts.hasUncommitted === true) {
      add(
        'uncommitted_changes',
        'The worktree has uncommitted changes. Ask the session to commit them first.',
      );
    }
    if (facts.committable === false && facts.hasUncommitted !== true) {
      add(
        'nothing_to_ship',
        `The branch has no commits to ship against ${facts.baseBranch ?? 'its base'}.`,
      );
    }
    if (facts.behindBase !== null && facts.behindBase > 0) {
      add(
        'behind_base',
        `The branch is ${facts.behindBase} commit(s) behind ${facts.baseBranch ?? 'its base'}. Ask the session to rebase first.`,
      );
    }
  }
  if (facts.turnRunning) {
    add('turn_running', 'The session is still running a turn. Wait for it to finish or cancel it.');
  }
  const run = facts.latestRun;
  if (run && run.status === 'ready_to_push') {
    add(
      'run_ready_to_push',
      `Finalize run ${run.id} already passed and is waiting to be pushed. Push that run instead of starting another.`,
    );
  } else if (run && !SETTLED.has(run.status)) {
    add('run_in_progress', `Finalize run ${run.id} is still ${run.status}.`);
  } else if (facts.reviewNeedsPerson) {
    add(
      'review_needs_person',
      'Finalize stopped because review kept blocking on the same file. A person has to choose in the session: ship with follow-up cards, or keep fixing.',
    );
  }
  return { ready: blockers.length === 0, blockers };
}
