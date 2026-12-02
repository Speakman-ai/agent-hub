/**
 * Transcript limits and the digest shared by both ends of a local-to-cloud
 * handoff: the desktop app trims and summarises with them before sending, and
 * the Hub enforces them on receipt. No server dependencies, so the local
 * server can import it without pulling in Finalize.
 */
export const HANDOFF_TRANSCRIPT_MAX_MESSAGES = 2000;
export const HANDOFF_TRANSCRIPT_MAX_BYTES = 5 * 1024 * 1024;
export const HANDOFF_SUMMARY_MAX_CHARS = 20_000;

export interface HandoffTranscriptMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  created_at?: string | null;
}

export function transcriptBytes(messages: readonly HandoffTranscriptMessage[]): number {
  let total = 0;
  for (const m of messages) total += Buffer.byteLength(m.content, 'utf8');
  return total;
}

const DIGEST_SNIPPET_CHARS = 600;

function snippet(text: string, max = DIGEST_SNIPPET_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Summary built from the transcript when the client sent none. */
export function buildHandoffDigest(messages: readonly HandoffTranscriptMessage[]): string {
  const userAsks = messages.filter((m) => m.role === 'user' && m.content.trim());
  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.role === 'assistant' && m.content.trim());
  const lines: string[] = [];
  if (userAsks.length > 0) {
    lines.push('What the user asked for:');
    for (const m of userAsks.slice(-5)) lines.push(`- ${snippet(m.content, 300)}`);
  }
  if (lastAssistant) {
    lines.push('', "The agent's last reply:", snippet(lastAssistant.content));
  }
  return lines.join('\n').trim();
}
