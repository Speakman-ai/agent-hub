/**
 * What a session held by the acceptance case gate waits for. Worked out from its
 * `session_case_gates` row, its approval setting and the list, never stored, so it
 * cannot disagree with them.
 *
 * Reads only through the statements it is given and must not import `db.ts`, which
 * opens the database when it loads: the session state modules are used where there
 * is none.
 */
import type { KanbanCardRow, QaPlanRow, SessionRow, Stmts } from './types.js';

/** What the session was last asked: to approve cases, to confirm there are none, or what to do after a failed draft. */
export type CaseQuestion = 'cases' | 'nothing_to_test' | 'failed';

export interface SessionCaseGateRow {
  session_id: string;
  status: 'holding' | 'released' | 'dropped' | 'passed';
  /** The queued message that builds first, whose request the cases are for. */
  held_message_id: string | null;
  /** JSON by message id: what the queue row cannot carry of a held message. */
  held_flags: string | null;
  /** Drafts that failed for this held turn. */
  failures: number;
  asked: CaseQuestion | null;
  /** The request that builds without cases, because they could not be drafted. */
  waived_key: string | null;
}

export function sessionCaseGate(stmts: Stmts, sessionId: string): SessionCaseGateRow | undefined {
  // Embedders and older test databases may lack the statement.
  return stmts.getSessionCaseGate?.get(sessionId);
}

/** Whether the session's first build turn is still to come. */
export function isSessionHeldForCases(stmts: Stmts, sessionId: string): boolean {
  try {
    const status = sessionCaseGate(stmts, sessionId)?.status;
    return status === 'holding' || status === 'released';
  } catch {
    return false;
  }
}

/**
 * What a held session waits for: `person` to decide about the list, or `hub`
 * while the cases are drafted. Null when nothing is held.
 */
export function sessionCaseWait(stmts: Stmts, sessionId: string): 'person' | 'hub' | null {
  try {
    const gate = sessionCaseGate(stmts, sessionId);
    if (gate?.status !== 'holding') return null;
    const queued = stmts.countQueuedMessages.get(sessionId) as { n: number } | undefined;
    if (!queued?.n) return null;
    const card = stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
    const plan = (
      card ? stmts.getCardCasePlan.get(card.id) : stmts.getSessionCasePlan.get(sessionId)
    ) as QaPlanRow | undefined;
    const state = plan?.case_state ?? 'none';
    if (state === 'approved' || state === 'not_needed') return null;
    const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
    const person = session?.acceptance_case_approval !== 'auto' && gate.asked !== null;
    return state !== 'drafting' && person ? 'person' : 'hub';
  } catch {
    return null;
  }
}
