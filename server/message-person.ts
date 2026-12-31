/**
 * Whether the last user message of a session came from a signed-in person.
 * Schedules, wakes and other agents send user messages too, so the role does
 * not tell. Marked only on projects created with the self-running option,
 * where it decides what an agent may do with no person behind it.
 */
import type { Request } from 'express';
import { getDb } from './db.js';
import { isPersonStart } from './epic-plan-approval.js';
import type { ChatMessage, Project } from './types.js';

/** Record that a person sent this message, when its turn starts. */
export function markMessageFromPerson(project: Project, messageId: string): void {
  if (!project.autonomy) return;
  getDb()
    .prepare(
      `UPDATE messages
          SET metadata = json_set(COALESCE(metadata, '{}'), '$.sentByPerson', json('true'))
        WHERE id = ? AND role = 'user'`,
    )
    .run(messageId);
}

/**
 * Chat fields for a session's first prompt that a route sends for its caller,
 * so a prompt a person submitted counts as theirs.
 */
export function promptSender(
  req: Request,
  project: Project | null | undefined,
): Pick<ChatMessage, '_sentByPerson'> {
  return project?.autonomy && isPersonStart(req) ? { _sentByPerson: true } : {};
}

/** Whether the agent of a session has said anything yet. */
export function hasAnswered(sessionId: string): boolean {
  return (
    getDb()
      .prepare(`SELECT 1 FROM messages WHERE session_id = ? AND role = 'assistant' LIMIT 1`)
      .get(sessionId) !== undefined
  );
}

/** Messages still waiting in the queue have not started a turn and do not count. */
export function lastMessageFromPerson(sessionId: string): boolean {
  const row = getDb()
    .prepare(
      `SELECT json_extract(m.metadata, '$.sentByPerson') AS person
         FROM messages m
        WHERE m.session_id = ? AND m.role = 'user'
          AND NOT EXISTS (SELECT 1 FROM message_queue q WHERE q.id = m.id)
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
    )
    .get(sessionId) as { person: number | null } | undefined;
  return row?.person === 1;
}
