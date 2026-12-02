/**
 * Marker for transcript rows copied in from a local session at handoff. Kept
 * apart from the handoff service so the chat loop can read it without pulling
 * in Finalize.
 */
import type { MessageRow } from './types.js';

export const HANDOFF_IMPORTED_KEY = 'handoffImported';

/**
 * True for a row imported from the local session. Those rows are shown in the
 * timeline but never replayed to the CLI as conversation: the banner carries
 * the summary the agent needs, and replaying a whole local transcript would
 * crowd out the Finalize turn it is there to help.
 */
export function isHandoffImportedMessage(m: Pick<MessageRow, 'metadata'>): boolean {
  const raw = m.metadata;
  if (!raw || !raw.includes(HANDOFF_IMPORTED_KEY)) return false;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    return parsed?.[HANDOFF_IMPORTED_KEY] === true;
  } catch {
    return false;
  }
}

/** The prior messages a fresh CLI session is given as conversation history. */
export function historyForBootstrap<T extends Pick<MessageRow, 'metadata'>>(
  priorMessages: readonly T[],
): T[] {
  return priorMessages.filter((m) => !isHandoffImportedMessage(m));
}
