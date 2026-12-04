/**
 * Turns a model's raw answer into ghost text: strips code fences, the
 * cursor marker and code the model echoed from before or after the cursor,
 * keeps one line or a capped block, and drops answers that add nothing.
 */
import type { CompletionMode } from './prompt.js';

export interface CleanInput {
  raw: string;
  /** Text before the cursor that was sent. */
  prefix: string;
  /** Text after the cursor that was sent. */
  suffix: string;
  mode: CompletionMode;
  maxLines: number;
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})[^\n]*\n/;
const CURSOR_MARKER = /<\/?CURSOR>/g;

interface Unwrapped {
  body: string;
  /** The fence the model wrapped its answer in, or null when it did not. */
  fence: string | null;
}

/**
 * The answer without the code fence the model may have wrapped it in; null
 * while that fence line is still arriving. A fence later in an unwrapped
 * answer is part of the completion (a Markdown code block, say) and stays.
 */
function unwrap(raw: string): Unwrapped | null {
  const start = /^\s*(`{3,}|~{3,})/.exec(raw);
  if (!start) return { body: raw, fence: null };
  const m = FENCE_OPEN.exec(raw);
  return m ? { body: raw.slice(m[0].length), fence: start[1] } : null;
}

/** Where the wrapper's closing fence starts (a line of just that fence), or -1. */
function closingFenceAt(u: Unwrapped): number {
  if (!u.fence) return -1;
  const marker = u.fence.replace(/[`~]/g, (c) => `\\${c}`);
  const m = new RegExp(`(^|\\n)[ \\t]*${marker}[ \\t]*(\\n|$)`).exec(u.body);
  return m ? m.index + m[1].length : -1;
}

/**
 * Whether enough has streamed to stop: a full line after some text in line
 * mode, more than `maxLines` lines in block mode, or the wrapper's closing fence.
 */
export function streamComplete(raw: string, mode: CompletionMode, maxLines: number): boolean {
  const u = unwrap(raw);
  if (u === null) return false;
  if (closingFenceAt(u) >= 0) return true;
  if (mode === 'line') return /\S[^\n]*\n/.test(u.body);
  return u.body.split('\n').length > maxLines + 1;
}

function stripEchoedPrefix(text: string, prefix: string): string {
  const linePrefix = prefix.slice(prefix.lastIndexOf('\n') + 1);
  if (linePrefix.trim()) {
    if (text.startsWith(linePrefix)) return text.slice(linePrefix.length);
    const trimmed = linePrefix.trimStart();
    if (text.trimStart().startsWith(trimmed)) return text.trimStart().slice(trimmed.length);
  }
  // The model repeated the word the cursor is in: `con` + `console` → `sole`.
  const word = /[A-Za-z_$][\w$]*$/.exec(linePrefix)?.[0] ?? '';
  if (word.length >= 2 && text.startsWith(word) && text.length > word.length) {
    return text.slice(word.length);
  }
  return text;
}

const OPENERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set([')', ']', '}']);
const QUOTES = new Set(['"', "'", '`']);

/**
 * For each character of `code`, what it closes: the index where the bracket
 * or string it ends was opened, or -1 when it closes nothing (an opener, a
 * stray closer, plain code, or text inside a string). Brackets inside string
 * literals do not count, and a backslash escapes the next character.
 */
export function closedFrom(code: string): number[] {
  const out = new Array<number>(code.length).fill(-1);
  const stack: Array<{ close: string; at: number }> = [];
  let quote: { char: string; at: number } | null = null;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote.char) {
        out[i] = quote.at;
        quote = null;
      }
      continue;
    }
    if (QUOTES.has(c)) quote = { char: c, at: i };
    else if (OPENERS[c]) stack.push({ close: OPENERS[c], at: i });
    else if (CLOSERS.has(c) && stack[stack.length - 1]?.close === c) {
      out[i] = stack.pop()!.at;
    }
  }
  return out;
}

/**
 * Line mode: drop the end of the answer when it repeats the start of what
 * follows the cursor on the line. The repeated part is an echo only when
 * nothing in it closes a bracket or string the answer itself opened: `a, b)`
 * in `f(|)` closes the `f(` before the cursor and loses its `)`, while `g()`
 * keeps the `)` that closes its own `(`. A partial repeat must be closing
 * brackets and quotes only; a repeat of the whole rest of the line (`1;`
 * before `;`) may be any code.
 */
function stripEchoedLineSuffix(text: string, linePrefix: string, suffixLine: string): string {
  const rest = suffixLine.trimEnd();
  if (!rest) return text;
  const code = linePrefix + text;
  const closes = closedFrom(code);
  const start = linePrefix.length;
  for (let k = Math.min(rest.length, text.length); k >= 1; k--) {
    if (!text.endsWith(rest.slice(0, k))) continue;
    const tail = code.length - k;
    let echo = true;
    for (let i = tail; i < code.length && echo; i++) {
      // Closes something the kept part of the answer opened: it belongs to the answer.
      if (closes[i] >= start && closes[i] < tail) echo = false;
      else if (k < rest.length && !CLOSERS.has(code[i]) && !QUOTES.has(code[i])) echo = false;
    }
    if (echo) return text.slice(0, text.length - k);
  }
  return text;
}

function stripEchoedSuffix(
  text: string,
  prefix: string,
  suffix: string,
  mode: CompletionMode,
): string {
  const suffixLine = suffix.split('\n', 1)[0];
  if (mode === 'line') {
    return stripEchoedLineSuffix(text, prefix.slice(prefix.lastIndexOf('\n') + 1), suffixLine);
  }
  // Block: cut where the model starts rewriting the code that follows.
  const nextLine = suffix
    .split('\n')
    .slice(suffixLine.trim() ? 0 : 1)
    .find((l) => l.trim());
  if (!nextLine) return text;
  const lines = text.split('\n');
  const at = lines.findIndex((l, i) => i > 0 && l.trimEnd() === nextLine.trimEnd());
  return at > 0 ? lines.slice(0, at).join('\n') : text;
}

/** The ghost text to show, or null when the answer adds nothing. */
export function cleanCompletion(input: CleanInput): string | null {
  const u = unwrap(input.raw);
  if (u === null) return null;
  const close = closingFenceAt(u);
  let text = (close >= 0 ? u.body.slice(0, close) : u.body).replace(CURSOR_MARKER, '');
  text = stripEchoedPrefix(text, input.prefix);

  if (input.mode === 'line') {
    // A line completion never starts a new line.
    if (text.startsWith('\n') || text.startsWith('\r\n')) return null;
    text = text.split(/\r?\n/, 1)[0];
  } else {
    const linePrefix = input.prefix.slice(input.prefix.lastIndexOf('\n') + 1);
    // On a blank line the block starts here, not on the next line.
    if (!linePrefix.trim()) text = text.replace(/^(\s*\n)+/, '');
    const lines = text.split(/\r?\n/);
    // After a line with text, the first line is the rest of it (often empty).
    text = lines.slice(0, linePrefix.trim() ? input.maxLines + 1 : input.maxLines).join('\n');
  }
  text = stripEchoedSuffix(text, input.prefix, input.suffix, input.mode).replace(/\s+$/, '');

  if (!text.trim()) return null;
  // Already there: the code after the cursor starts with it.
  if (input.suffix.replace(/^[ \t]+/, '').startsWith(text.trimStart())) return null;
  return text;
}
