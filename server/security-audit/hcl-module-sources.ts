/**
 * Neutralizes remote Terraform module sources in HCL native syntax, so Trivy
 * never starts a download from a scanned repo (it cannot be told not to, and
 * the Hub host has no network namespaces). Text matching is not enough: HCL
 * treats comments as whitespace, so `source /* x *\/ = "http://..."` is a
 * valid attribute. This module lexes the file the way HCL does (comments,
 * quoted templates with nested `${...}` expressions, heredocs), rewrites the
 * value of every `source` attribute that is not a plain local `./` or `../`
 * string, then lexes the result again and, if any unsafe source is left,
 * reports a failure so the scan fails instead of running. The lexer is
 * strict (HCL's Unicode identifiers, its operator set, terminated strings,
 * comments and heredocs); anything else is a failure, never a pass. Only `source`
 * attributes directly in a top-level `module` block are touched; Terraform
 * fetches nothing else, and a `source` key elsewhere is ordinary data.
 */

export const DISABLED_MODULE_SOURCE = './.agenthub-remote-module-disabled';

/**
 * `literal` followed by as many newlines as `replaced` held, so a multi-line
 * value rewritten to one string leaves every later line where it was and
 * findings keep the repo's line numbers.
 */
export function lineKeepingReplacement(replaced: string, literal: string): string {
  const newlines = (replaced.match(/\n/g) ?? []).length;
  return literal + '\n'.repeat(newlines);
}

type TokenKind =
  | 'ident'
  | 'number'
  | 'string'
  | 'heredoc'
  | 'comment'
  | 'space'
  | 'newline'
  | 'punct';

interface Token {
  kind: TokenKind;
  start: number;
  end: number;
}

/**
 * Input this lexer cannot classify. Callers fail the scan on it: a lexer gap
 * must never read as "no remote source here".
 */
export class HclLexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HclLexError';
  }
}

// HCL identifiers: (ID_Start | '_') (ID_Continue | '-')*, over Unicode.
const IDENT_START = /[\p{ID_Start}_]/u;
const IDENT_PART = /[\p{ID_Continue}-]/u;
const HEREDOC_HEADER = /^<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)[ \t]*\r?\n/u;
/** Hard cap on tokens per file, so hostile input cannot grow memory without bound. */
export const MAX_TOKENS = 500_000;

/** Every operator and delimiter character HCL native syntax uses outside strings. */
const PUNCT = new Set('{}[]()=,.:?!+-*/%<>&|'.split(''));

function lineOf(text: string, i: number): number {
  let line = 1;
  for (let k = 0; k < i && k < text.length; k += 1) if (text[k] === '\n') line += 1;
  return line;
}

/** Code point at `i` and its length in UTF-16 units. */
function charAt(text: string, i: number): [string, number] {
  const cp = text.codePointAt(i)!;
  const ch = String.fromCodePoint(cp);
  return [ch, ch.length];
}

function blockCommentEnd(text: string, i: number): number {
  const close = text.indexOf('*/', i + 2);
  if (close < 0) throw new HclLexError(`unterminated comment at line ${lineOf(text, i)}`);
  return close + 2;
}

/** End index of the template expression whose body starts at `i` (just after `${`). */
function skipTemplateExpr(text: string, i: number, open: number): number {
  let depth = 1;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      i = skipQuoted(text, i);
      continue;
    }
    if (c === '#' || (c === '/' && text[i + 1] === '/')) {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i = blockCommentEnd(text, i);
      continue;
    }
    if (c === '<' && text[i + 1] === '<') {
      const end = skipHeredoc(text, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  throw new HclLexError(`unterminated template expression at line ${lineOf(text, open)}`);
}

/** End index (exclusive) of the quoted template starting at `i` (on the `"`). */
function skipQuoted(text: string, i: number): number {
  const open = i;
  i += 1;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '"') return i + 1;
    if ((c === '$' || c === '%') && text[i + 1] === c && text[i + 2] === '{') {
      i += 3; // `$${` / `%%{` are literal escapes
      continue;
    }
    if ((c === '$' || c === '%') && text[i + 1] === '{') {
      i = skipTemplateExpr(text, i + 2, i);
      continue;
    }
    if (c === '\n') break;
    i += 1;
  }
  throw new HclLexError(`unterminated string at line ${lineOf(text, open)}`);
}

/**
 * End index of a heredoc starting at `i` (on `<<`), or `i` when it is not one.
 * The body is a template: `${...}` / `%{...}` sequences may span lines and
 * hold their own strings and heredocs, and the closing marker only counts at
 * the start of a line outside them.
 */
function skipHeredoc(text: string, i: number): number {
  const m = HEREDOC_HEADER.exec(text.slice(i, i + 256));
  if (!m) return i;
  const marker = m[1]!;
  let pos = i + m[0].length;
  let lineStart = true;
  while (pos < text.length) {
    if (lineStart) {
      const nl = text.indexOf('\n', pos);
      const lineEnd = nl < 0 ? text.length : nl;
      if (text.slice(pos, lineEnd).trim() === marker) return lineEnd;
      lineStart = false;
    }
    const c = text[pos]!;
    if ((c === '$' || c === '%') && text[pos + 1] === c && text[pos + 2] === '{') {
      pos += 3; // `$${` / `%%{` are literal escapes
      continue;
    }
    if ((c === '$' || c === '%') && text[pos + 1] === '{') {
      pos = skipTemplateExpr(text, pos + 2, pos);
      continue;
    }
    if (c === '\n') lineStart = true;
    pos += 1;
  }
  throw new HclLexError(`unterminated heredoc at line ${lineOf(text, i)}`);
}

/**
 * Tokens of HCL native syntax. Strict: a character HCL does not allow outside
 * strings, or an unterminated string, comment or heredoc, throws.
 */
export function lexHcl(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const start = i;
    const [c, width] = charAt(text, i);
    let kind: TokenKind;
    if (c === '\n') {
      kind = 'newline';
      i += 1;
    } else if (c === ' ' || c === '\t' || c === '\r' || (c === '﻿' && i === 0)) {
      i += 1;
      while (i < text.length && /[ \t\r]/.test(text[i]!)) i += 1;
      kind = 'space';
    } else if (c === '#' || (c === '/' && text[i + 1] === '/')) {
      while (i < text.length && text[i] !== '\n') i += 1;
      kind = 'comment';
    } else if (c === '/' && text[i + 1] === '*') {
      i = blockCommentEnd(text, i);
      kind = 'comment';
    } else if (c === '"') {
      i = skipQuoted(text, i);
      kind = 'string';
    } else if (c === '<' && text[i + 1] === '<' && skipHeredoc(text, i) > i) {
      i = skipHeredoc(text, i);
      kind = 'heredoc';
    } else if (IDENT_START.test(c)) {
      i += width;
      while (i < text.length) {
        const [next, w] = charAt(text, i);
        if (!IDENT_PART.test(next)) break;
        i += w;
      }
      kind = 'ident';
    } else if (/[0-9]/.test(c)) {
      const m = /^[0-9][0-9.]*(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i))!;
      i += m[0].length;
      kind = 'number';
    } else if (PUNCT.has(c)) {
      i += 1;
      kind = 'punct';
    } else {
      const code = c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
      throw new HclLexError(`unexpected character U+${code} at line ${lineOf(text, i)}`);
    }
    tokens.push({ kind, start, end: i });
    if (tokens.length > MAX_TOKENS) {
      throw new HclLexError(`more than ${MAX_TOKENS} tokens; not scanned`);
    }
  }
  return tokens;
}

const isTrivia = (t: Token): boolean => t.kind === 'space' || t.kind === 'comment';

interface SourceAttr {
  /** Text range to replace with the disabled source. */
  start: number;
  end: number;
  safe: boolean;
}

function isLocalLiteral(raw: string): boolean {
  // raw includes the quotes; a local path starts with ./ or ../
  return /^"\.\.?\//.test(raw) && raw.endsWith('"') && raw.length > 3;
}

/**
 * Token indices of `source` attribute names that sit directly in the body of
 * a top-level `module` block: the only sources Terraform (and Trivy) fetch.
 * A `source` key in a nested object, another block or an expression is data.
 */
function moduleSourceNames(text: string, tokens: Token[]): number[] {
  const names: number[] = [];
  const word = (t: Token): string => text.slice(t.start, t.end);
  let depth = 0;
  let inModule = false;
  // True at the start of a statement: after a newline or a block's `{`.
  let statementStart = true;
  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k]!;
    if (isTrivia(tok)) continue;
    if (tok.kind === 'newline') {
      statementStart = true;
      continue;
    }
    const ch = word(tok);
    const wasStart = statementStart;
    statementStart = false;
    if (tok.kind === 'punct' && (ch === '{' || ch === '(' || ch === '[')) {
      depth += 1;
      if (ch === '{') statementStart = true;
      continue;
    }
    if (tok.kind === 'punct' && (ch === '}' || ch === ')' || ch === ']')) {
      depth = Math.max(0, depth - 1);
      if (depth === 0) inModule = false;
      continue;
    }
    if (depth === 0 && wasStart && tok.kind === 'ident' && ch === 'module') {
      // `module <labels> {` opens a module block; `module = ...` does not.
      let j = k + 1;
      while (
        j < tokens.length &&
        (isTrivia(tokens[j]!) || tokens[j]!.kind === 'string' || tokens[j]!.kind === 'ident')
      ) {
        j += 1;
      }
      if (j < tokens.length && word(tokens[j]!) === '{') {
        inModule = true;
        depth = 1;
        statementStart = true;
        k = j;
      } else if (j >= tokens.length || word(tokens[j]!) !== '=') {
        // Neither a block nor an attribute: not something to guess about.
        throw new HclLexError(`unrecognized module header at line ${lineOf(text, tok.start)}`);
      }
      continue;
    }
    if (inModule && depth === 1 && wasStart && tok.kind === 'ident' && ch === 'source') {
      names.push(k);
    }
  }
  return names;
}

/** Every module `source = <value>` attribute in the token stream. */
function findSourceAttrs(text: string, tokens: Token[]): SourceAttr[] {
  const found: SourceAttr[] = [];
  const significant = (from: number, skipNewlines: boolean): number => {
    let j = from;
    while (
      j < tokens.length &&
      (isTrivia(tokens[j]!) || (skipNewlines && tokens[j]!.kind === 'newline'))
    )
      j += 1;
    return j;
  };
  for (const k of moduleSourceNames(text, tokens)) {
    const eq = significant(k + 1, true);
    if (eq >= tokens.length || text.slice(tokens[eq]!.start, tokens[eq]!.end) !== '=') continue;
    const after = tokens[eq + 1];
    // `==` and `=>` are operators, not assignments.
    if (after && after.kind === 'punct' && ['=', '>'].includes(text[after.start]!)) continue;

    // HCL rejects a value on the next line, but take it as the value anyway
    // so a file that only fails to parse still holds no remote source.
    const first = significant(eq + 1, true);
    // The value runs to the end of the line at bracket depth zero, or to the
    // `}` closing the enclosing block.
    let depth = 0;
    let last = first;
    let end = first;
    for (; end < tokens.length; end += 1) {
      const t = tokens[end]!;
      const ch = text.slice(t.start, t.end);
      if (t.kind === 'newline' && depth === 0) break;
      if (t.kind === 'punct' && (ch === '(' || ch === '[' || ch === '{')) depth += 1;
      if (t.kind === 'punct' && (ch === ')' || ch === ']' || ch === '}')) {
        if (depth === 0) break;
        depth -= 1;
      }
      if (!isTrivia(t)) last = end;
    }
    const valueTokens = tokens.slice(first, end).filter((t) => !isTrivia(t));
    const onlyToken = valueTokens.length === 1 ? valueTokens[0]! : null;
    const safe =
      onlyToken !== null &&
      onlyToken.kind === 'string' &&
      isLocalLiteral(text.slice(onlyToken.start, onlyToken.end));
    const startPos = first < tokens.length ? tokens[first]!.start : text.length;
    const endPos = valueTokens.length > 0 ? tokens[last]!.end : startPos;
    found.push({ start: startPos, end: endPos, safe });
  }
  return found;
}

/** True when every module `source` in `text` is a plain local path. Throws {@link HclLexError}. */
export function hasOnlyLocalSources(text: string): boolean {
  return findSourceAttrs(text, lexHcl(text)).every((a) => a.safe);
}

export type NeutralizeResult = { ok: true; text: string } | { ok: false; message: string };

/**
 * Rewrites unsafe module sources. Fails (never drops content) when the
 * result still holds one, which only a lexer gap could cause.
 */
export function neutralizeTerraformSources(text: string): NeutralizeResult {
  try {
    return neutralize(text);
  } catch (err) {
    if (err instanceof HclLexError) return { ok: false, message: err.message };
    throw err;
  }
}

function neutralize(text: string): NeutralizeResult {
  const attrs = findSourceAttrs(text, lexHcl(text)).filter((a) => !a.safe);
  let out = text;
  // Module bodies hold no nested module attributes, so ranges never overlap;
  // apply from the end so earlier offsets stay valid.
  for (const attr of attrs.sort((x, y) => y.start - x.start)) {
    const replacement = lineKeepingReplacement(
      out.slice(attr.start, attr.end),
      `"${DISABLED_MODULE_SOURCE}"`,
    );
    out = `${out.slice(0, attr.start)}${replacement}${out.slice(attr.end)}`;
  }
  if (!hasOnlyLocalSources(out)) {
    return { ok: false, message: 'a Terraform module source could not be neutralized' };
  }
  return { ok: true, text: out };
}
