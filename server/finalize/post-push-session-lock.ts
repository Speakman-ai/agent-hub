import type { FinalizeRunRow } from '../types.js';
export const POST_FINALIZE_PUSH_LOCK_ERROR = 'session_finalized_pushed';
export const POST_FINALIZE_PUSH_LOCK_MESSAGE =
  'This session already pushed code through Finalize. It is locked in ask mode; start a new session for follow-up changes.';

export type PushedFinalizeRunLookup = {
  getPushedFinalizeRunForSession: { get: (sessionId: string) => unknown };
};

export type PostFinalizePushLockStmts = PushedFinalizeRunLookup & {
  updateSessionAskMode: { run: (...args: unknown[]) => unknown };
  updateSessionFinalizeAutomation: { run: (...args: unknown[]) => unknown };
};

export function hasPushedFinalizeRun(
  stmts: PushedFinalizeRunLookup,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId) return false;
  const pushed = stmts.getPushedFinalizeRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  return pushed?.status === 'pushed';
}

export function sessionIsLockedAfterFinalizePush(
  stmts: PushedFinalizeRunLookup,
  session: { id?: string | null } | null | undefined,
): boolean {
  if (!session?.id) return false;
  return hasPushedFinalizeRun(stmts, session.id);
}

export function lockSessionAfterFinalizePush(
  stmts: Pick<
    PostFinalizePushLockStmts,
    'updateSessionAskMode' | 'updateSessionFinalizeAutomation'
  >,
  sessionId: string | null | undefined,
): void {
  if (!sessionId) return;
  stmts.updateSessionAskMode.run(1, sessionId);
  stmts.updateSessionFinalizeAutomation.run('manual', sessionId);
}
