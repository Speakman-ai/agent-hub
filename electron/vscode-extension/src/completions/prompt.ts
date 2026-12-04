/**
 * What a Tab completion request carries: code before and after the cursor,
 * the file's language and path, and a little of the other open files, all
 * under one hard size cap.
 *
 * The prompt is shaped for chat models, which have no suffix parameter: the
 * gateway joins `prompt` and `suffix` around a cursor marker and asks for the
 * text in between. `prompt` and `suffix` stay plain code so a later
 * fill-in-the-middle path (a code model with a real suffix or FIM tokens) can
 * send them as they are; the instruction and the other files go in `system`.
 */
import type { AiRequest } from '../../../code-mode-ai-protocol.js';

export interface PromptBudgets {
  prefixChars: number;
  suffixChars: number;
  /** All other-file snippets together. */
  neighborChars: number;
  /** One other-file snippet. */
  neighborFileChars: number;
  /** System + prompt + suffix, never exceeded. */
  totalChars: number;
}

export const DEFAULT_BUDGETS: PromptBudgets = {
  prefixChars: 6_000,
  suffixChars: 2_000,
  neighborChars: 3_000,
  neighborFileChars: 1_500,
  totalChars: 12_000,
};

export interface Neighbor {
  /** Workspace-relative path. */
  path: string;
  text: string;
}

export type CompletionMode = 'line' | 'block';

export interface PromptInput {
  /** All text before the cursor. */
  before: string;
  /** All text after the cursor. */
  after: string;
  languageId: string;
  relativePath: string;
  /** Other open files, most recently viewed first. */
  neighbors: readonly Neighbor[];
  mode: CompletionMode;
  maxLines: number;
}

export interface BuiltPrompt {
  request: AiRequest;
  /** The prefix and suffix actually sent, for post-processing. */
  prefix: string;
  suffix: string;
}

/** The last `max` characters, starting at a line start when that keeps most of it. */
export function tailChars(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < max / 4 ? cut.slice(nl + 1) : cut;
}

/** The first `max` characters, ending at a line end when that keeps most of it. */
export function headChars(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const nl = cut.lastIndexOf('\n');
  return nl >= 0 && nl > (max * 3) / 4 ? cut.slice(0, nl + 1) : cut;
}

const OPENERS = /[{([:]\s*$|=>\s*$|\b(do|then|else)\s*$/;

/**
 * A block completion when the cursor sits at the end of a line that is blank
 * or opens a block; otherwise one line. Text after the cursor on the same
 * line always means one line.
 */
export function completionMode(before: string, after: string): CompletionMode {
  const lineAfter = after.split('\n', 1)[0];
  if (lineAfter.trim()) return 'line';
  const lineBefore = before.slice(before.lastIndexOf('\n') + 1);
  if (!lineBefore.trim()) return 'block';
  return OPENERS.test(lineBefore) ? 'block' : 'line';
}

function systemText(input: PromptInput, neighbors: string): string {
  const shape =
    input.mode === 'line'
      ? 'Complete the current line only: no line breaks.'
      : `Complete the code at the cursor: at most ${input.maxLines} lines, ending at a natural stopping point.`;
  return [
    'You are a code completion engine inside an editor.',
    'Reply with only the text to insert at the cursor: no explanations, no code fences, and do not repeat code that is already before or after the cursor.',
    shape,
    'If nothing useful fits, reply with nothing.',
    `Language: ${input.languageId}. File: ${input.relativePath}.`,
    neighbors ? `Other open files, for reference:\n${neighbors}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function neighborBlock(neighbors: readonly Neighbor[], budgets: PromptBudgets): string {
  const parts: string[] = [];
  let left = budgets.neighborChars;
  for (const n of neighbors) {
    const header = `--- ${n.path}\n`;
    const room = Math.min(budgets.neighborFileChars, left - header.length);
    if (room < 200) break;
    const body = headChars(n.text, room).trimEnd();
    if (!body.trim()) continue;
    const part = `${header}${body}\n`;
    parts.push(part);
    left -= part.length;
  }
  return parts.join('');
}

export function buildCompletionPrompt(
  input: PromptInput,
  budgets: PromptBudgets = DEFAULT_BUDGETS,
): BuiltPrompt {
  let prefix = tailChars(input.before, budgets.prefixChars);
  let suffix = headChars(input.after, budgets.suffixChars);
  let neighbors = neighborBlock(input.neighbors, budgets);
  let system = systemText(input, neighbors);

  // Over the cap: drop other files first, then shorten the suffix, then the prefix.
  const size = () => system.length + prefix.length + suffix.length;
  if (size() > budgets.totalChars && neighbors) {
    neighbors = '';
    system = systemText(input, neighbors);
  }
  if (size() > budgets.totalChars) {
    const room = Math.max(0, budgets.totalChars - system.length - prefix.length);
    suffix = room < suffix.length ? suffix.slice(0, room) : suffix;
  }
  if (size() > budgets.totalChars) {
    const room = Math.max(0, budgets.totalChars - system.length - suffix.length);
    prefix = prefix.slice(prefix.length - room);
  }

  const request: AiRequest = {
    purpose: 'completion',
    system,
    // The gateway refuses an empty prompt; a file's first keystroke still has context.
    prompt: prefix || '\n',
    temperature: 0,
    maxOutputTokens: input.mode === 'line' ? 128 : Math.min(512, 64 * input.maxLines),
  };
  if (suffix) request.suffix = suffix;
  return { request, prefix, suffix };
}
