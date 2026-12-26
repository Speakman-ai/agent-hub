/**
 * Timeline note for a session whose automation level promises Finalize but
 * which works in the shared checkout, so Finalize has nothing to run on.
 */
import type { BroadcastFn, SessionRow, Stmts } from '../types.js';
import { finalizeAutomationLabel, resolveSessionFinalizeAutomation } from './automation.js';
import { countSystemMessages, writeSystemMessage } from './parked-run.js';

export const NO_WORKTREE_NOTICE_KIND = 'finalize_skipped_no_worktree';

/** Posted once per session: it holds for every later turn too. */
export function noteFinalizeSkippedWithoutWorktree(
  deps: { stmts: Stmts; broadcast: BroadcastFn },
  session: SessionRow,
): void {
  if (countSystemMessages(deps.stmts, session.id, NO_WORKTREE_NOTICE_KIND, null) > 0) return;
  const label = finalizeAutomationLabel(resolveSessionFinalizeAutomation(session));
  writeSystemMessage(
    deps,
    session.id,
    `Finalize did not start: this session is set to ${label}, but it works in the ` +
      `shared project checkout instead of its own worktree. Nothing from it will be reviewed, checked, ` +
      `pushed or merged automatically. Start a new session to ship this work through Finalize.`,
    { kind: NO_WORKTREE_NOTICE_KIND },
  );
}
