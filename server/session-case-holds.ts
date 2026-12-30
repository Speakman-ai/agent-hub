/**
 * The stored side of the acceptance case gate (`session-case-approval.ts`): one
 * `session_case_gates` row per session.
 *
 *   holding   a build turn waits in the session's queue for the case list
 *   released  the cases are decided and the queue may drain; the turn is checked
 *             once more when it starts, because the message can still change
 *   dropped   the waiting message was stopped or cancelled; the next turn is held again
 *   passed    a build turn went ahead, so no later one is held
 *
 * What a held session waits for is read by `session-case-wait.ts`.
 */
import { createHash } from 'crypto';
import { currentDbHandle, getDb, withDbHandle, type DbHandle } from './db.js';
import { peekHeldQueuedMessages } from './held-queued-messages.js';
import { sessionCaseGate, type SessionCaseGateRow } from './session-case-wait.js';
import type { KanbanCardRow } from './types.js';

/** Record that a build turn went ahead. */
export function markSessionCaseGatePassed(sessionId: string): void {
  getDb()
    .prepare(
      `INSERT INTO session_case_gates (session_id, status) VALUES (?, 'passed')
       ON CONFLICT(session_id) DO UPDATE SET status = 'passed', updated_at = datetime('now')`,
    )
    .run(sessionId);
}

/** Hold the queued message `messageId`. A session that is already held keeps its first one. */
export function holdSessionForCases(sessionId: string, messageId: string, flags: object): void {
  getDb()
    .prepare(
      `INSERT INTO session_case_gates (session_id, status, held_message_id, held_flags)
       VALUES (?, 'holding', ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         status = 'holding', held_message_id = excluded.held_message_id,
         held_flags = excluded.held_flags, failures = 0, asked = NULL, waived_key = NULL,
         updated_at = datetime('now')
       WHERE status <> 'holding'`,
    )
    .run(sessionId, messageId, JSON.stringify({ [messageId]: flags }));
}

export function updateSessionCaseGate(
  sessionId: string,
  fields: Partial<
    Pick<SessionCaseGateRow, 'status' | 'failures' | 'asked' | 'held_message_id' | 'waived_key'>
  >,
): void {
  const set = Object.keys(fields).map((column) => `${column} = @${column}`);
  getDb()
    .prepare(
      `UPDATE session_case_gates SET ${[...set, "updated_at = datetime('now')"].join(', ')}
        WHERE session_id = @id`,
    )
    .run({ ...fields, id: sessionId });
}

/** Whether `messageId` is the message the session was held with. */
export function wasHeldForCases(sessionId: string, messageId: string | null | undefined): boolean {
  if (!messageId) return false;
  return sessionCaseGate(currentDbHandle().stmts, sessionId)?.held_message_id === messageId;
}

/** What the queue could not carry of the held message, for the turn it becomes. */
export function heldCaseTurnFlags(sessionId: string, messageId: string): Record<string, unknown> {
  try {
    const gate = sessionCaseGate(currentDbHandle().stmts, sessionId);
    if (!gate?.held_flags) return {};
    const byMessage = JSON.parse(gate.held_flags) as Record<string, Record<string, unknown>>;
    return byMessage[messageId] ?? {};
  } catch {
    return {};
  }
}

/**
 * The words the cases of a list are made from, or null when its card has a
 * description, which then says it. This is the one definition of "the request":
 * the drafting prompt and the check that a list still fits both use it.
 *
 * `turn` is the message of a turn that is about to start. Without it, it is the
 * message at the front of a held session's queue, else the session's first one.
 * What Stop kept back comes first, because the turn carries it too.
 */
export function caseRequest(
  org: DbHandle,
  target: { cardId: string } | { cardId: null; sessionId: string },
  turn?: string,
): string | null {
  const { db, stmts } = org;
  let sessionId: string | null;
  if (target.cardId === null) sessionId = target.sessionId;
  else {
    const card = stmts.getKanbanCard.get(target.cardId) as KanbanCardRow | undefined;
    if (!card || card.description?.trim()) return null;
    sessionId = card.session_id;
  }
  if (!sessionId) return null;
  let text = turn;
  if (text === undefined && sessionCaseGate(stmts, sessionId)?.status === 'holding') {
    text = (stmts.getNextQueuedMessage.get(sessionId) as { content: string } | undefined)?.content;
  }
  if (text === undefined) {
    const first = db
      .prepare(
        `SELECT content FROM messages WHERE session_id = ? AND role = 'user'
          ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .pluck()
      .get(sessionId) as string | undefined;
    return first?.trim() || null;
  }
  const id = sessionId;
  const kept = withDbHandle(org, () => peekHeldQueuedMessages(id));
  return [...kept.map((m) => m.content), text].join('\n\n').trim() || null;
}

export function caseRequestKey(request: string | null): string | null {
  return request === null ? null : createHash('sha256').update(request).digest('hex');
}
