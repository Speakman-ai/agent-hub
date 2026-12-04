/**
 * Pure parts of inline edit: which lines an edit covers, the request sent
 * through the model gateway, reading the model's answer back into lines,
 * the diff shown while it streams, and what each gateway error tells the user.
 *
 * An edit always covers whole lines, so the answer can be re-indented and
 * diffed line by line. Nothing here keeps or logs a prompt or code.
 */
import {
  AI_LIMITS,
  type AiError,
  type AiMessage,
  type AiRequest,
} from '../../code-mode-ai-protocol.js';
import { diffLines, type Hunk } from './hunks.js';

export const INLINE_EDIT_LIMITS = {
  /** Largest selection sent; above it the edit is refused, never truncated. */
  maxSelectionChars: 24_000,
  /** Lines of context on each side of the selection. */
  contextLines: 40,
  /** Characters of context on each side; lines farthest from the selection go first. */
  maxContextChars: 6_000,
  maxInstructionChars: 2_000,
  /** Instructions kept for the input's history, in memory only. */
  maxHistory: 20,
  /** Unchanged lines shown around a change in the preview; longer runs are folded. */
  previewContext: 3,
} as const;

export interface EditSpan {
  startLine: number;
  /** Inclusive. */
  endLine: number;
  /** An empty line with nothing selected: write new code there. */
  generate: boolean;
}

interface Pos {
  line: number;
  character: number;
}

/**
 * The whole lines an edit covers: the selected lines, or the cursor's line
 * when nothing is selected. A selection that ends at the start of a line does
 * not take that line.
 */
export function editSpan(
  selection: { start: Pos; end: Pos; isEmpty: boolean },
  lineText: (line: number) => string,
): EditSpan {
  if (selection.isEmpty) {
    const line = selection.start.line;
    return { startLine: line, endLine: line, generate: lineText(line).trim() === '' };
  }
  const { start, end } = selection;
  const endLine = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
  return { startLine: start.line, endLine, generate: false };
}

const leading = (line: string) => /^[ \t]*/.exec(line)![0];

/** The indentation every non-blank line shares (the shortest one). */
export function commonIndent(lines: string[]): string {
  let out: string | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const ws = leading(line);
    if (out === null) out = ws;
    else {
      let i = 0;
      while (i < out.length && i < ws.length && out[i] === ws[i]) i++;
      out = out.slice(0, i);
    }
  }
  return out ?? '';
}

/**
 * The indentation the answer should sit at: the selection's own. For a new
 * line it is a floor (its whitespace, else the indentation of the code above
 * it): an answer indented deeper, such as a function body, keeps its depth.
 */
export function targetIndent(original: string[], before: string[], generate: boolean): string {
  if (!generate) return commonIndent(original);
  const own = original[0] ?? '';
  if (own.length) return own;
  for (let i = before.length - 1; i >= 0; i--) {
    if (before[i].trim()) return leading(before[i]);
  }
  return '';
}

export interface EditRound {
  instruction: string;
  /** The proposal the model gave for it. */
  proposal: string[];
}

export interface EditRequestInput {
  instruction: string;
  /** The lines being replaced. */
  original: string[];
  /** Up to `contextLines` lines above and below; trimmed again here. */
  before: string[];
  after: string[];
  languageId: string;
  /** Workspace-relative path, or the editor's name for an untitled buffer. */
  relPath: string;
  generate: boolean;
  /** Earlier instructions on this pending edit and their proposals, oldest first. */
  rounds?: EditRound[];
}

export type Built<T> = { ok: true; value: T } | { ok: false; message: string };

function sizeText(chars: number): string {
  return chars < 1024 ? `${chars} characters` : `${Math.ceil(chars / 1024)} KB`;
}

/** The selection's size against the cap; refusing beats sending part of it. */
export function checkSelectionSize(original: string[]): Built<null> {
  const chars = original.join('\n').length;
  if (chars > INLINE_EDIT_LIMITS.maxSelectionChars) {
    return {
      ok: false,
      message: `The selection is ${sizeText(chars)}; inline edit takes up to ${sizeText(INLINE_EDIT_LIMITS.maxSelectionChars)}. Select fewer lines.`,
    };
  }
  return { ok: true, value: null };
}

/** Keep the lines nearest the selection within the character budget. */
export function trimContext(lines: string[], side: 'before' | 'after'): string[] {
  const near = side === 'before' ? [...lines].reverse() : [...lines];
  const out: string[] = [];
  let chars = 0;
  for (const line of near.slice(0, INLINE_EDIT_LIMITS.contextLines)) {
    chars += line.length + 1;
    if (chars > INLINE_EDIT_LIMITS.maxContextChars) break;
    out.push(line);
  }
  return side === 'before' ? out.reverse() : out;
}

export const REPLACEMENT_OPEN = '<replacement>';
export const REPLACEMENT_CLOSE = '</replacement>';

/** The answer's own wrapper, so fences in the code are never mistaken for one. */
const REPLY_FORMAT =
  `Reply with a line ${REPLACEMENT_OPEN}, then the code exactly as it should appear in the file, then a line ${REPLACEMENT_CLOSE}. ` +
  'Nothing outside those lines: no explanation, and no Markdown fence around the code.';

/** A proposal as the model sent it back, for the conversation of a refine. */
export const wrapReplacement = (lines: string[]) =>
  [REPLACEMENT_OPEN, ...lines, REPLACEMENT_CLOSE].join('\n');

const SYSTEM_EDIT =
  'You edit code in place inside a code editor. The user selected whole lines of a file and gives an instruction. ' +
  'Reply with the complete replacement for the selected lines only: every line that should stand where the selection is, ' +
  'and nothing that comes before or after it. Keep the indentation of the selection. ' +
  REPLY_FORMAT;

const SYSTEM_GENERATE =
  'You write code in place inside a code editor. The user marked an empty line of a file and gives an instruction. ' +
  'Reply with only the code to put on that line (it may span several lines), indented to fit the code around it. ' +
  REPLY_FORMAT;

function firstPrompt(input: EditRequestInput, instruction: string): string {
  const before = trimContext(input.before, 'before');
  const after = trimContext(input.after, 'after');
  const parts = [`File: ${input.relPath} (${input.languageId})`, ''];
  parts.push(
    before.length
      ? `Code before the ${input.generate ? 'marked line' : 'selection'}:\n<before>\n${before.join('\n')}\n</before>`
      : 'The selection starts the file.',
    '',
  );
  parts.push(
    input.generate
      ? `The marked line:\n<selection>\n${input.original.join('\n')}\n</selection>`
      : `Selected lines (replace exactly these):\n<selection>\n${input.original.join('\n')}\n</selection>`,
    '',
  );
  parts.push(
    after.length
      ? `Code after the ${input.generate ? 'marked line' : 'selection'}:\n<after>\n${after.join('\n')}\n</after>`
      : 'The selection ends the file.',
    '',
  );
  parts.push(`Instruction: ${instruction}`);
  return parts.join('\n');
}

const refinePrompt = (instruction: string) =>
  `Change your replacement: ${instruction}\nReply with the complete replacement for the selected lines again, between ${REPLACEMENT_OPEN} and ${REPLACEMENT_CLOSE} lines.`;

/** Output budget: room for a rewrite somewhat larger than the selection. */
export function outputBudget(original: string[]): number {
  const chars = original.join('\n').length;
  return Math.min(AI_LIMITS.maxOutputTokens, Math.max(2048, Math.ceil(chars / 2) + 1024));
}

/**
 * The gateway request for an edit. A refine is a conversation: the first
 * instruction with the code, then each proposal and the instruction that
 * followed it, so the latest proposal is the model's starting point.
 */
export function buildEditRequest(input: EditRequestInput): Built<AiRequest> {
  const size = checkSelectionSize(input.original);
  if (!size.ok) return size;
  const instruction = input.instruction.trim();
  if (!instruction) return { ok: false, message: 'Type an instruction.' };
  if (instruction.length > INLINE_EDIT_LIMITS.maxInstructionChars) {
    return {
      ok: false,
      message: `The instruction is longer than ${INLINE_EDIT_LIMITS.maxInstructionChars} characters.`,
    };
  }
  const rounds = input.rounds ?? [];
  const instructions = [...rounds.map((r) => r.instruction), instruction];
  const messages: AiMessage[] = [{ role: 'user', content: firstPrompt(input, instructions[0]) }];
  rounds.forEach((round, i) => {
    messages.push({ role: 'assistant', content: wrapReplacement(round.proposal) });
    messages.push({ role: 'user', content: refinePrompt(instructions[i + 1]) });
  });
  return {
    ok: true,
    value: {
      purpose: 'edit',
      system: input.generate ? SYSTEM_GENERATE : SYSTEM_EDIT,
      messages,
      maxOutputTokens: outputBudget(input.original),
      temperature: 0.2,
    },
  };
}

const FENCE_RE = /^[ \t]*(`{3,}|~{3,})[^\n`]*$/;

/** A fence line's character and length; null when the line is not a fence. */
function fenceOf(line: string | undefined): { char: string; len: number; bare: boolean } | null {
  const m = line === undefined ? null : FENCE_RE.exec(line);
  if (!m) return null;
  return { char: m[1][0], len: m[1].length, bare: line!.trim() === m[1] };
}

const sameShape = (
  a: { char: string; len: number } | null,
  b: { char: string; len: number } | null,
) => !!a && !!b && a.char === b.char && a.len === b.len;

const firstNonBlank = (lines: string[]) => lines.findIndex((l) => l.trim());
function lastNonBlank(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return i;
  return -1;
}

/**
 * The lines between the replacement tags. Text before the opening tag and
 * after the closing one is the model talking, and goes. Null when the answer
 * has no opening tag.
 */
function betweenTags(lines: string[], partial: boolean): string[] | null {
  const open = lines.findIndex((l) => l.trim() === REPLACEMENT_OPEN);
  if (open === -1) return null;
  let close = -1;
  for (let i = lines.length - 1; i > open; i--) {
    if (lines[i].trim() === REPLACEMENT_CLOSE) {
      close = i;
      break;
    }
  }
  if (close === -1 && !partial) return lines.slice(open + 1);
  return lines.slice(open + 1, close === -1 ? undefined : close);
}

/**
 * A Markdown fence the model put around the whole answer, against its
 * instructions: the first line opens a fence and the last line closes it.
 * Fences inside the code stay. A fence of the same shape as the one the
 * selection itself starts with is the selection's own, not a wrapper. While
 * streaming, an opening fence is dropped and the rest runs to the end.
 */
function stripWrapperFence(lines: string[], partial: boolean, original: string[]): string[] {
  const first = firstNonBlank(lines);
  const open = fenceOf(lines[first]);
  if (!open) return lines;
  const own = fenceOf(original[firstNonBlank(original)]);
  if (sameShape(open, own)) return lines;
  const last = lastNonBlank(lines);
  const close = fenceOf(lines[last]);
  const closes = last > first && !!close?.bare && close.char === open.char && close.len >= open.len;
  if (closes) return lines.slice(first + 1, last);
  return partial ? lines.slice(first + 1) : lines;
}

/**
 * The code in a model answer, as lines. Between replacement tags the payload
 * is taken literally: fences, indentation and blank lines are the model's
 * deliberate output. Only an answer that ignored the format gets cleanup: a
 * fence wrapping the whole answer is dropped (fences inside it, or one shaped
 * like the selection's own, stay), blank edges the selection lacks are
 * trimmed, and the lines are moved to `indent`; with `generate`, indentation
 * is only ever added. `partial` reads an answer still streaming: its last,
 * unfinished line is left out.
 */
export function parseEditAnswer(
  raw: string,
  opts: {
    indent: string;
    partial?: boolean;
    keepLeadingBlank?: boolean;
    generate?: boolean;
    /** The selected lines; a fence they start with is never taken for a wrapper. */
    original?: string[];
  },
): string[] {
  let text = raw.replace(/\r\n?/g, '\n');
  if (opts.partial) {
    const cut = text.lastIndexOf('\n');
    text = cut === -1 ? '' : text.slice(0, cut + 1);
  }
  let lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  const partial = !!opts.partial;
  const original = opts.original ?? [];

  // Tagged: the payload is the replacement exactly as the model wrote it.
  const tagged = betweenTags(lines, partial);
  if (tagged) return tagged;

  // Untagged (the model ignored the format): best-effort cleanup.
  lines = stripWrapperFence(lines, partial, original);
  // Blank lines at the edges are kept only where the selection has them too.
  const edgeBlank = (line: string | undefined) =>
    !opts.generate && line !== undefined && !line.trim();
  const keepLeading = opts.keepLeadingBlank || edgeBlank(original[0]);
  const keepTrailing = edgeBlank(original[original.length - 1]);
  if (!keepLeading) while (lines.length && !lines[0].trim()) lines.shift();
  if (!partial && !keepTrailing)
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (opts.generate && commonIndent(lines).length >= opts.indent.length) return lines;
  return reindent(lines, opts.indent);
}

/** Move lines from their shared indentation to `indent`. */
export function reindent(lines: string[], indent: string): string[] {
  const base = commonIndent(lines);
  if (base === indent) return lines;
  return lines.map((l) => (l.trim() ? indent + l.slice(base.length) : l));
}

export interface EditPreview {
  /** A unified diff for a ```diff block. */
  text: string;
  /** Original line indexes the proposal removes or changes. */
  removed: number[];
  added: number;
  deleted: number;
}

/**
 * The diff of a proposal against the original. While it streams, the
 * original lines after the last match are not counted as removed yet: the
 * rest of the answer may still bring them.
 */
export function editPreview(original: string[], proposal: string[], partial: boolean): EditPreview {
  let hunks: Hunk[] = diffLines(original, proposal);
  let pendingTail = 0;
  if (partial && hunks.length) {
    const last = hunks[hunks.length - 1];
    if (last.baseStart + last.baseLines.length === original.length) {
      pendingTail = last.baseLines.length;
      hunks = [...hunks.slice(0, -1), { ...last, baseLines: [] }];
    }
  }

  const removed: number[] = [];
  const rows: string[] = [];
  let unchanged: string[] = [];
  const keep = INLINE_EDIT_LIMITS.previewContext;
  const flush = (atStart: boolean, atEnd: boolean) => {
    const run = unchanged;
    unchanged = [];
    const head = atStart ? 0 : keep;
    const tail = atEnd ? 0 : keep;
    if (run.length <= head + tail + 1) {
      for (const l of run) rows.push(` ${l}`);
      return;
    }
    for (const l of run.slice(0, head)) rows.push(` ${l}`);
    rows.push(`@@ ${run.length - head - tail} unchanged lines @@`);
    for (const l of run.slice(run.length - tail)) rows.push(` ${l}`);
  };

  let i = 0;
  let added = 0;
  let deleted = 0;
  const end = original.length - pendingTail;
  for (const h of hunks) {
    for (; i < h.baseStart; i++) unchanged.push(original[i]);
    flush(rows.length === 0, false);
    h.baseLines.forEach((l, k) => {
      removed.push(h.baseStart + k);
      rows.push(`-${l}`);
    });
    for (const l of h.lines) rows.push(`+${l}`);
    added += h.lines.length;
    deleted += h.baseLines.length;
    i = h.baseStart + h.baseLines.length;
  }
  for (; i < end; i++) unchanged.push(original[i]);
  flush(rows.length === 0, true);
  return { text: rows.join('\n'), removed, added, deleted };
}

export interface EditErrorText {
  message: string;
  /** Offer to open the AI providers settings in the desktop app. */
  openSettings: boolean;
}

/** What a failed request tells the user; null for a cancel, which says nothing. */
export function editErrorText(error: AiError): EditErrorText | null {
  switch (error.kind) {
    case 'cancelled':
      return null;
    case 'no_provider':
      return {
        message:
          'No AI provider is chosen for inline edit. Add a key and pick a model in AI providers.',
        openSettings: true,
      };
    case 'bad_key':
      return {
        message: 'The provider refused the API key. Check it in AI providers.',
        openSettings: true,
      };
    case 'no_access':
      return {
        message: `The key cannot use this model: ${error.message} Pick another model in AI providers.`,
        openSettings: true,
      };
    case 'storage_unavailable':
      return {
        message: 'The desktop app could not read the saved API keys.',
        openSettings: true,
      };
    case 'rate_limited':
      return {
        message: `The provider is rate limiting requests.${error.retryAfterSeconds ? ` Try again in ${error.retryAfterSeconds} s.` : ' Try again shortly.'}`,
        openSettings: false,
      };
    case 'context_too_long':
      return {
        message: 'The selection and its context are too long for the model. Select fewer lines.',
        openSettings: false,
      };
    case 'timeout':
      return { message: 'The provider did not answer in time. Try again.', openSettings: false };
    case 'busy':
      return {
        message: 'Another AI request from this window is still running. Try again in a moment.',
        openSettings: false,
      };
    case 'unavailable':
      return {
        message: `Could not reach the Agent Hub desktop app. ${error.message}`,
        openSettings: false,
      };
    default:
      return { message: error.message, openSettings: false };
  }
}

/** Put `instruction` first in the history, without repeats, within the cap. */
export function rememberInstruction(history: string[], instruction: string): string[] {
  const text = instruction.trim();
  if (!text) return history;
  return [text, ...history.filter((h) => h !== text)].slice(0, INLINE_EDIT_LIMITS.maxHistory);
}
