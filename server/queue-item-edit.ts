import { systemNoticeEchoRefusal } from './system-notice-echo.js';
import type { Stmts } from './types.js';

type EditStmts = Pick<
  Stmts,
  | 'updateQueueMessage'
  | 'updateMessageContent'
  | 'setQueuedSentByPerson'
  | 'getQueuedMessages'
  | 'getSessionSystemNoticesMinLength'
>;

export interface QueueEditRefusal {
  error: string;
  /** The text still stored, so a client that updated optimistically can revert. */
  currentContent: string | null;
}

export const QUEUED_MESSAGE_NOT_FOUND = 'That queued message is no longer in this session.';

/**
 * Rewrite a queued message (its queue row and its stored user message, which
 * share the id). The message is looked up within `sessionId` first: the caller
 * is authorized for that session only, so an id from any other session, or
 * one no longer queued, is refused without writing or revealing anything.
 * Also refused when the new text only repeats one of the session's system
 * notices: the queue drains without the new-message check, so the notice
 * would otherwise run as a user turn.
 */
export function editQueuedMessage(
  deps: { stmts: EditStmts; broadcast: (msg: Record<string, unknown>) => void },
  sessionId: string,
  messageId: string,
  content: string,
  editedByPerson = false,
): QueueEditRefusal | null {
  const queued = (
    deps.stmts.getQueuedMessages.all(sessionId) as Array<{ id?: unknown; content?: unknown }>
  ).find((row) => row.id === messageId);
  if (!queued) return { error: QUEUED_MESSAGE_NOT_FOUND, currentContent: null };
  const echo = systemNoticeEchoRefusal(deps.stmts, sessionId, content);
  if (echo) {
    return {
      error: echo,
      currentContent: typeof queued.content === 'string' ? queued.content : null,
    };
  }
  deps.stmts.updateQueueMessage.run(content, messageId);
  deps.stmts.updateMessageContent.run(content, messageId);
  // The words are now the editor's, whoever queued the message.
  deps.stmts.setQueuedSentByPerson.run(editedByPerson ? 1 : 0, messageId);
  deps.broadcast({
    type: 'queue_updated',
    sessionId,
    queue: deps.stmts.getQueuedMessages.all(sessionId),
  });
  deps.broadcast({ type: 'queue_item_edited', sessionId, messageId, content });
  return null;
}
