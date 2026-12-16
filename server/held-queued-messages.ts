/**
 * User messages that were waiting in the queue when the run was stopped.
 *
 * Stop clears the session queue so nothing runs on its own afterwards. The
 * queued message's transcript row was already written, so before this it sat
 * in the chat looking sent while the agent never saw it. Now Stop flags each
 * one (`metadata.undelivered`), says so in the transcript, and the next turn
 * the user starts carries them ahead of its own content. The flag is cleared
 * once that turn's CLI has started.
 */
import { v4 as uuidv4 } from 'uuid';
import { getDb } from './db.js';
import type { Stmts } from './types.js';

export const UNDELIVERED_RUN_STOPPED = 'run_stopped';
export const HELD_QUEUED_NOTE_KIND = 'queued_message_held';

type Broadcast = (msg: Record<string, unknown>) => void;

export interface HeldQueuedMessage {
  id: string;
  content: string;
  /** The queued row's attachments JSON (an ImageRef array), as stored. */
  attachments: string | null;
}

interface QueueRow {
  id: string;
}

/**
 * Stop's queue handling: flag the session's visible queued messages as not
 * delivered, then clear the queue. Internal turns (Finalize fix dispatch,
 * re-drives) are dropped as before; they have no user row to flag.
 */
export function holdQueuedMessagesOnStop(deps: {
  stmts: Stmts;
  broadcast: Broadcast;
  sessionId: string;
}): number {
  const { stmts, broadcast, sessionId } = deps;
  const queued = stmts.getQueuedMessages.all(sessionId) as QueueRow[];
  const mark = getDb().prepare(
    `UPDATE messages
        SET metadata = json_set(
          CASE WHEN metadata IS NOT NULL AND json_valid(metadata) THEN metadata ELSE '{}' END,
          '$.undelivered', ?)
      WHERE id = ? AND session_id = ? AND role = 'user'`,
  );
  let held = 0;
  getDb().transaction(() => {
    for (const row of queued) held += mark.run(UNDELIVERED_RUN_STOPPED, row.id, sessionId).changes;
    stmts.clearSessionQueue.run(sessionId);
  })();
  broadcast({ type: 'queue_updated', sessionId, queue: [] });
  if (held > 0) noteHeld(stmts, broadcast, sessionId, held);
  return held;
}

function noteHeld(stmts: Stmts, broadcast: Broadcast, sessionId: string, count: number): void {
  const id = uuidv4();
  const content =
    count === 1
      ? 'The run stopped before the agent read your queued message. It will be sent with your next message.'
      : `The run stopped before the agent read your ${count} queued messages. They will be sent with your next message.`;
  const metadata = JSON.stringify({ kind: HELD_QUEUED_NOTE_KIND, count });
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
  broadcast({
    type: 'message',
    message: {
      id,
      session_id: sessionId,
      role: 'system',
      content,
      metadata,
      created_at: new Date().toISOString(),
    },
  });
}

/** Messages Stop held back, oldest first. Read-only: clear after the CLI starts. */
export function peekHeldQueuedMessages(sessionId: string): HeldQueuedMessage[] {
  return getDb()
    .prepare(
      `SELECT id, content, attachments FROM messages
        WHERE session_id = ? AND role = 'user'
          AND metadata IS NOT NULL AND json_valid(metadata)
          AND json_extract(metadata, '$.undelivered') IS NOT NULL
        ORDER BY rowid ASC`,
    )
    .all(sessionId) as HeldQueuedMessage[];
}

export function markHeldQueuedMessagesDelivered(sessionId: string, ids: string[]): void {
  if (ids.length === 0) return;
  const clear = getDb().prepare(
    `UPDATE messages SET metadata = json_remove(metadata, '$.undelivered')
      WHERE id = ? AND session_id = ? AND json_valid(metadata)`,
  );
  getDb().transaction(() => {
    for (const id of ids) clear.run(id, sessionId);
  })();
}

/**
 * The turn's attachments with the held messages' first, so the files a held
 * message refers to are staged for the CLI alongside its text.
 */
export function withHeldAttachments(
  held: HeldQueuedMessage[],
  images: readonly unknown[] | undefined,
): unknown[] {
  const out: unknown[] = [];
  for (const m of held) {
    if (!m.attachments) continue;
    try {
      const parsed: unknown = JSON.parse(m.attachments);
      if (Array.isArray(parsed)) out.push(...(parsed as unknown[]));
    } catch {
      // An unreadable attachments column has nothing to stage.
    }
  }
  return images && images.length > 0 ? [...out, ...images] : out;
}

/** Leads the turn content with the held messages, in the order they were sent. */
export function prependHeldQueuedMessages(cliContent: string, held: HeldQueuedMessage[]): string {
  if (held.length === 0) return cliContent;
  const body = held.map((m) => m.content.trim()).join('\n\n---\n\n');
  const header =
    held.length === 1
      ? 'The user sent this message while your previous run was in progress. The run was stopped before you read it, so read it now along with their new message:'
      : 'The user sent these messages while your previous run was in progress. The run was stopped before you read them, so read them now along with their new message:';
  return `${header}\n\n${body}\n\n---\n\nNew message:\n\n${cliContent}`;
}
