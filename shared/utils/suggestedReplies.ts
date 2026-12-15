/**
 * `agenthub:suggest-replies` — short answers the user can tap instead of
 * typing. The assistant ends a message that asks a question with:
 *
 * ```agenthub:suggest-replies
 * ["Yes", "No", "Not now"]
 * ```
 *
 * The block stays in the stored message; clients strip it from the rendered
 * text and show the strings as chips under the latest assistant message.
 * A naked `<agenthub:suggest-replies>[…]</agenthub:suggest-replies>` tag is
 * accepted too. Examples inside other fenced code blocks are left alone.
 */

export const SUGGEST_REPLIES_TOKEN = 'agenthub:suggest-replies';

/** More than this stops being a quick reply and starts being a picker. */
export const MAX_SUGGESTED_REPLIES = 4;
/** The prompt asks for about 40; anything much longer is not a chip. */
export const MAX_SUGGESTED_REPLY_LENGTH = 60;

export interface SuggestedRepliesExtraction {
  strippedText: string;
  /** Replies from the last well-formed block, or empty. */
  replies: string[];
}

const XML_RE = /<agenthub:suggest-replies>([\s\S]*?)<\/agenthub:suggest-replies>/gi;

function normalizeReply(item: unknown): string | null {
  let raw: unknown = item;
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const o = item as { label?: unknown; text?: unknown; value?: unknown };
    raw = o.label ?? o.text ?? o.value;
  }
  if (typeof raw !== 'string') return null;
  const reply = raw.replace(/\s+/g, ' ').trim();
  if (!reply || reply.length > MAX_SUGGESTED_REPLY_LENGTH) return null;
  return reply;
}

/** Parse a block body. Returns null when it is not a usable reply list. */
export function parseSuggestedRepliesPayload(raw: string): string[] | null {
  let parsed: unknown = undefined;
  // The repair (a trailing comma) runs only when the payload as written fails.
  for (const attempt of [raw.trim(), raw.trim().replace(/,\s*([\]}])/g, '$1')]) {
    try {
      parsed = JSON.parse(attempt);
      break;
    } catch {
      /* try the repair */
    }
  }
  if (parsed === undefined) return null;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? ((parsed as { replies?: unknown; options?: unknown }).replies ??
        (parsed as { options?: unknown }).options)
      : null;
  if (!Array.isArray(list)) return null;

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const reply = normalizeReply(item);
    if (!reply) continue;
    const key = reply.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(reply);
    if (out.length >= MAX_SUGGESTED_REPLIES) break;
  }
  return out.length > 0 ? out : null;
}

interface Range {
  start: number;
  end: number;
}

function parseFenceLine(line: string): { fence: string; rest: string } | null {
  const m = line.replace(/\r+$/, '').match(/^[ \t]{0,3}([`~]{3,})(.*)$/);
  return m ? { fence: m[1], rest: m[2] ?? '' } : null;
}

/** The info string names exactly this block (not `agenthub:suggest-replies-x`). */
function isSuggestInfo(info: string): boolean {
  const lower = info.toLowerCase();
  const idx = lower.indexOf(SUGGEST_REPLIES_TOKEN);
  if (idx === -1) return false;
  const before = lower.slice(0, idx);
  const after = lower.slice(idx + SUGGEST_REPLIES_TOKEN.length);
  return (before === '' || /\s$/.test(before)) && (after === '' || /^\s/.test(after));
}

/**
 * One pass over the lines: complete suggest blocks, a trailing unterminated
 * one (still streaming), and the ranges of every other fenced block.
 */
function scan(text: string): { blocks: Array<Range & { body: string }>; otherFences: Range[] } {
  const blocks: Array<Range & { body: string }> = [];
  const otherFences: Range[] = [];
  const lines = text.split('\n');
  let offset = 0;
  let open: { suggest: boolean; ch: string; len: number; start: number; bodyStart: number } | null =
    null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    offset = lineEnd + 1;
    const fi = parseFenceLine(line);
    if (!fi) continue;

    if (open) {
      const closes =
        fi.fence[0] === open.ch && fi.fence.length >= open.len && /^[ \t]*$/.test(fi.rest);
      if (!closes) continue;
      if (open.suggest) {
        blocks.push({
          start: open.start,
          end: lineEnd,
          body: text.slice(open.bodyStart, lineStart),
        });
      } else {
        otherFences.push({ start: open.start, end: lineEnd });
      }
      open = null;
      continue;
    }

    open = {
      suggest: isSuggestInfo(fi.rest),
      ch: fi.fence[0],
      len: fi.fence.length,
      start: lineStart,
      bodyStart: Math.min(lineEnd + 1, text.length),
    };
  }

  if (open) {
    // A suggest block with no closer is mid-stream: hide it rather than flash
    // raw JSON. Its replies are not used until it closes.
    if (open.suggest) blocks.push({ start: open.start, end: text.length, body: '' });
    else otherFences.push({ start: open.start, end: text.length });
  }
  return { blocks, otherFences };
}

const overlaps = (r: Range, ranges: Range[]) =>
  ranges.some((o) => r.start < o.end && r.end > o.start);

export function extractSuggestedReplies(
  text: string | null | undefined,
): SuggestedRepliesExtraction {
  if (typeof text !== 'string' || !text.toLowerCase().includes(SUGGEST_REPLIES_TOKEN)) {
    return { strippedText: text ?? '', replies: [] };
  }

  const { blocks, otherFences } = scan(text);
  const found: Array<Range & { body: string }> = [...blocks];
  XML_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = XML_RE.exec(text)) !== null) {
    const r = { start: m.index, end: m.index + m[0].length, body: m[1] };
    if (!overlaps(r, otherFences) && !overlaps(r, found)) found.push(r);
  }
  if (found.length === 0) return { strippedText: text, replies: [] };

  found.sort((a, b) => a.start - b.start);
  let replies: string[] = [];
  for (const block of found) {
    const parsed = block.body ? parseSuggestedRepliesPayload(block.body) : null;
    if (parsed) replies = parsed;
  }

  let stripped = text;
  for (let i = found.length - 1; i >= 0; i--) {
    stripped = stripped.slice(0, found[i].start) + stripped.slice(found[i].end);
  }
  return { strippedText: stripped.replace(/\n{3,}/g, '\n\n').trim(), replies };
}

/** Display text with any suggest-replies block removed. */
export function stripSuggestedReplies<T extends string | null | undefined>(text: T): T {
  if (typeof text !== 'string') return text;
  return extractSuggestedReplies(text).strippedText as T;
}

interface MessageLike {
  id?: unknown;
  role?: string;
  content?: unknown;
}

export interface LatestSuggestedReplies {
  /**
   * The assistant message the chips came from. A composer marks it consumed
   * the moment it sends, so a second tap before the server echoes the reply
   * cannot send twice.
   */
  key: string | null;
  replies: string[];
}

const NO_REPLIES: LatestSuggestedReplies = { key: null, replies: [] };

/**
 * Chips for the transcript: only when the last message the user can see is
 * the assistant's. Anything the user sent after it clears them. `isHidden`
 * skips rows the transcript does not render.
 */
export function latestSuggestedReplies(
  messages: readonly MessageLike[] | null | undefined,
  isHidden: (message: MessageLike) => boolean = () => false,
): LatestSuggestedReplies {
  if (!messages) return NO_REPLIES;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || isHidden(msg)) continue;
    if (msg.role !== 'assistant' || typeof msg.content !== 'string') return NO_REPLIES;
    const { replies } = extractSuggestedReplies(msg.content);
    if (replies.length === 0) return NO_REPLIES;
    return { key: msg.id != null ? String(msg.id) : `index:${i}`, replies };
  }
  return NO_REPLIES;
}

/** Chips show until the composer has sent anything since this reply set appeared. */
export function chipsVisible(key: string | null, consumedKey: string | null): boolean {
  return key !== null && key !== consumedKey;
}

/** Restore the chips when a send reports it never left the client. */
export function restoreChipsOnFailedSend(result: unknown, restore: () => void): void {
  void Promise.resolve(result).then(
    (sent) => {
      if (sent === false) restore();
    },
    () => restore(),
  );
}
