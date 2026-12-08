/**
 * The fields a client WebSocket `chat` frame may carry into `handleChat`.
 *
 * Every underscore-prefixed `ChatMessage` field is server-only: in-process
 * callers (queue drain, autonomous dispatch, multi-agent rounds, pollers,
 * Finalize) set them by calling `handleChat` directly, never through the
 * socket. A client naming one could pass its message off as a dequeued turn,
 * automation, or a message typed on another machine, so all of them are
 * dropped here, along with `extraEnv` (env injected into the spawned CLI).
 *
 * The one client input that maps onto an internal field is the id of a
 * queued message to run now: it only applies with `interrupt: true`, where
 * `handleChat` moves that row to the front of the same session's queue.
 */
export function clientChatFrameForHandleChat(
  msg: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(msg)) {
    if (key.startsWith('_') || key === 'extraEnv' || key === 'interruptQueuedMessageId') continue;
    safe[key] = value;
  }
  if (msg.interrupt === true) {
    // Older app builds send the id under the internal name.
    const queuedId = msg.interruptQueuedMessageId ?? msg._existingMsgId;
    if (typeof queuedId === 'string' && queuedId) safe._existingMsgId = queuedId;
  }
  return safe;
}
