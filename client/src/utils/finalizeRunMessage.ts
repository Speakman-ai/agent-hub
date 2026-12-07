import { parseFinalizeTimelineMetadata } from '@shared/utils/finalizeTimeline';

/**
 * The last transcript message a Finalize run wrote (its terminal, summary or
 * latest round block), or null when the run left none in these messages.
 */
export function findFinalizeRunMessageId(
  messages: ReadonlyArray<{ id?: unknown; metadata?: unknown }>,
  runId: string,
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const meta = parseFinalizeTimelineMetadata(messages[i]?.metadata);
    const id = meta ? (meta.runId ?? meta.run_id) : null;
    if (id === runId && messages[i].id != null) return String(messages[i].id);
  }
  return null;
}
