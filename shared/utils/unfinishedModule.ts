/**
 * Interactive cards ("modules") reach the chat as fenced JSON the clients
 * replace with a card. While the agent is still writing one, the block has no
 * closer yet, so the card extractors leave it in the text and it would render
 * as raw JSON. This finds that trailing block so a client can show a loading
 * state in its place, or a short note when the reply ended before it did.
 *
 * Run it after the extractors: complete, valid blocks are theirs.
 */

export type ModuleKind = 'ask' | 'forward' | 'credential-request' | 'poller';

export const MODULE_LOADING_LABELS: Record<ModuleKind, string> = {
  ask: 'Preparing a question…',
  forward: 'Preparing a session card…',
  'credential-request': 'Preparing a secure form…',
  poller: 'Preparing a scheduled check…',
};

export const MODULE_UNFINISHED_LABELS: Record<ModuleKind, string> = {
  ask: 'The reply ended before this question was finished.',
  forward: 'The reply ended before this session card was finished.',
  'credential-request': 'The reply ended before this secure form was finished.',
  poller: 'The reply ended before this scheduled check was finished.',
};

export interface UnfinishedModuleSplit {
  /** The text before the unfinished block, or the input when there is none. */
  text: string;
  module: ModuleKind | null;
}

// `(?![\w:-])` keeps `agenthub:ask:answer` and look-alike names out.
const OPENER_RE =
  /(`{3,}|~{3,})[^\n`~]*?agenthub:(ask|forward|credential-request|poller)(?![\w:-])|<agenthub:(ask|forward)>/i;
const FENCE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const PARTIAL_FENCE_RE = /(`{3,}|~{3,})[ \t]*([\w:-]*)$/;
const PARTIAL_TAG_RE = /<(agenthub[\w:-]*)$/i;

const FENCE_TOKENS = [
  'agenthub:ask',
  'agenthub:forward',
  'agenthub:credential-request',
  'agenthub:poller',
];
const TAG_TOKENS = ['agenthub:ask', 'agenthub:forward'];

const startsAToken = (partial: string, tokens: string[]) =>
  tokens.some((token) => token.startsWith(partial.toLowerCase()));

/** Index just past the JSON value at `from`, or -1 while it is still open. */
function jsonEnd(text: string, from: number): number {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Index just past the line that closes a fence opened with `fence`, or -1. */
function fenceCloserEnd(text: string, from: number, fence: string): number {
  const closer = new RegExp(`^[ \\t]{0,3}${fence[0]}{${fence.length},}[ \\t]*\\r?$`, 'gm');
  closer.lastIndex = from;
  return closer.exec(text) ? closer.lastIndex : -1;
}

type BlockState = 'writing' | 'missing-closer' | 'not-a-block' | { end: number };

function blockState(text: string, from: number, fence: string | null, tag: string): BlockState {
  const closeTag = `</agenthub:${tag}>`;
  let start = from;
  while (start < text.length && /\s/.test(text[start])) start++;
  if (start === text.length) return 'writing';
  // Prose that only mentions the block, not a block.
  if (text[start] !== '{' && text[start] !== '[') return 'not-a-block';

  const end = jsonEnd(text, start);
  if (end === -1) {
    // A closer after broken JSON: the block is over, however malformed.
    const tagAt = fence ? -1 : text.toLowerCase().indexOf(closeTag, start);
    const closed = fence
      ? fenceCloserEnd(text, start, fence)
      : tagAt < 0
        ? -1
        : tagAt + closeTag.length;
    return closed === -1 ? 'writing' : { end: closed };
  }
  const rest = text.slice(end).trimStart();
  const closer = fence ?? closeTag;
  if (rest.length < closer.length && closer.startsWith(rest.toLowerCase())) return 'missing-closer';
  return { end };
}

/**
 * Splits off a module block the text ends in the middle of.
 *
 * `live` means more text may still arrive. Then a half-written opening line is
 * held back too, before it says which block it opens.
 */
export function splitUnfinishedModule(
  text: string,
  { live = false }: { live?: boolean } = {},
): UnfinishedModuleSplit {
  const none: UnfinishedModuleSplit = { text, module: null };
  const lastLine = text.slice(text.lastIndexOf('\n') + 1);
  if (!/agenthub/i.test(text) && !(live && PARTIAL_FENCE_RE.test(lastLine))) return none;

  let pos = 0;
  while (pos < text.length) {
    const newline = text.indexOf('\n', pos);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(pos, lineEnd);

    const opener = OPENER_RE.exec(line);
    if (opener) {
      const start = pos + opener.index;
      const module = (opener[2] ?? opener[3]).toLowerCase() as ModuleKind;
      const bodyStart = start + opener[0].length;
      const state = blockState(text, bodyStart, opener[1] ?? null, module);
      if (typeof state === 'object') {
        // Go on after the closing line, so it is not read as a new fence.
        const next = text.indexOf('\n', state.end);
        const closed = opener[1] ? fenceCloserEnd(text, state.end, opener[1]) : -1;
        pos = closed !== -1 ? closed + 1 : next === -1 ? text.length : next + 1;
        continue;
      }
      const mention =
        !text.slice(bodyStart).trim() && line.slice(0, opener.index).trim() !== '' && !live;
      // Complete JSON without its closer counts too: no extractor makes a card of it.
      if (state === 'missing-closer' || (state === 'writing' && !mention)) {
        return { text: text.slice(0, start).trimEnd(), module };
      }
    }

    if (live && lineEnd === text.length) {
      const fence = PARTIAL_FENCE_RE.exec(line);
      const tag = PARTIAL_TAG_RE.exec(line);
      const held =
        fence &&
        (fence[2] || !line.slice(0, fence.index).trim()) &&
        startsAToken(fence[2], FENCE_TOKENS)
          ? fence
          : tag && startsAToken(tag[1], TAG_TOKENS)
            ? tag
            : null;
      if (held) return { text: text.slice(0, pos + held.index).trimEnd(), module: null };
    }

    // An ordinary code block: skip it whole, so an example inside stays text.
    const fence = FENCE_LINE_RE.exec(line);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      const closed = fenceCloserEnd(text, lineEnd + 1, fence[1]);
      if (closed === -1) return none;
      pos = closed + 1;
      continue;
    }
    pos = lineEnd + 1;
  }
  return none;
}
