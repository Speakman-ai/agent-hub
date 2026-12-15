/**
 * Keeps Hub system notices from coming back as user turns.
 *
 * A notice such as "Turn ended in an error" is stored with role `system`. When
 * its text is copied off the page into the composer and sent, it used to be
 * stored as a `user` message and run as a turn, so the model treated the
 * Hub's own error notice as something the person wrote. A user message whose
 * text is just one of the session's system notices, from any point in the
 * session, is refused instead.
 */

export const SYSTEM_NOTICE_ECHO_REFUSAL =
  "That text is an Agent Hub system notice from this session, so it wasn't sent to the agent. " +
  'Write what you want the agent to do instead (you can quote the notice inside your own message).';

/**
 * The text with everything markdown rendering or copying can change taken
 * out: link syntax reduced to its label, markdown markers (emphasis, code,
 * quote, heading, strikethrough) and all whitespace removed, lowercased.
 * Removing rather than replacing keeps a raw copy, a rendered copy and the
 * stored notice equal: rendering `(\`model\`)` gives `(model)`, and whitespace
 * placement differs between the two. Applied to both sides, so a literal
 * `_` or `#` in a notice drops out of each equally.
 */
export function normalizeNoticeText(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>#~]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

interface MessageLike {
  role?: string | null;
  content?: string | null;
}

/**
 * The system notice `content` repeats, or null. Matches the notice text alone,
 * however its whitespace or markdown markers were mangled in copying.
 */
export function findEchoedSystemNotice(
  content: unknown,
  systemMessages: readonly MessageLike[],
): string | null {
  if (typeof content !== 'string') return null;
  const sent = normalizeNoticeText(content);
  if (!sent) return null;
  for (const m of systemMessages) {
    if (m.role !== 'system' || typeof m.content !== 'string') continue;
    if (normalizeNoticeText(m.content) === sent) return m.content;
  }
  return null;
}

/**
 * Lower bound on the raw length of a notice that could match `content`:
 * normalization only removes characters, so a match is at least as long.
 */
export function echoCandidateMinLength(content: unknown): number {
  // Code points, as SQLite's length() counts them (an emoji is one, not two).
  return typeof content === 'string' ? Array.from(normalizeNoticeText(content)).length : 0;
}

interface NoticeLookup {
  getSessionSystemNoticesMinLength: { all: (...args: unknown[]) => unknown[] };
}

/**
 * The refusal for user text that only repeats one of the session's system
 * notices, or null when it may be stored. Every path that writes a user
 * message's text calls this before writing: a new message (queued or not)
 * in `handleChat` and a queued message's edit.
 */
export function systemNoticeEchoRefusal(
  stmts: NoticeLookup,
  sessionId: string,
  content: unknown,
): string | null {
  const minLength = echoCandidateMinLength(content);
  if (minLength === 0) return null;
  let notices: MessageLike[] = [];
  try {
    notices = stmts.getSessionSystemNoticesMinLength.all(sessionId, minLength) as MessageLike[];
  } catch {
    return null;
  }
  return findEchoedSystemNotice(content, notices) ? SYSTEM_NOTICE_ECHO_REFUSAL : null;
}
