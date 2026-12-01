/**
 * Detects deferral comments on added lines: a comment explaining why the change
 * skipped the correct fix. The next agent reads such a comment as permission to
 * skip it too, so the check fails the change instead.
 *
 * Only comment tokens are inspected. TS/JS files go through the TypeScript
 * parser, so string literals, template literals, regex literals and JSX text
 * never match. Other file types are not scanned: a line starting with `#` can
 * sit inside a heredoc, a Python triple-quoted string or a YAML block scalar,
 * and telling those apart needs a real parser per language.
 *
 * The phrase list is deliberately narrow. Softer wording ("for now",
 * "temporary") is a judgment call left to the reviewer agent.
 */
import ts from 'typescript';

export interface DeferralPhrase {
  id: string;
  pattern: RegExp;
}

export const DEFERRAL_PHRASES: readonly DeferralPhrase[] = [
  { id: 'real fix would', pattern: /\breal\s+fix\s+would\b/i },
  { id: 'proper fix requires', pattern: /\bproper\s+fix\s+(?:would\s+)?requires?\b/i },
  { id: 'larger change needed', pattern: /\blarger\s+change\s+(?:is\s+)?needed\b/i },
];

export interface CommentSegment {
  /** 1-based line number in the file. */
  line: number;
  /** Comment text on that line with the comment markers removed. */
  text: string;
}

/** One logical comment: a block comment or a run of adjacent line comments. */
export type LogicalComment = CommentSegment[];

const TS_EXTENSIONS: Record<string, ts.ScriptKind> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
};

function extensionOf(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot).toLowerCase();
}

export function isScannable(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return ext in TS_EXTENSIONS;
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function tsCommentRanges(filePath: string, source: string, kind: ts.ScriptKind): ts.CommentRange[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, kind);
  const seen = new Map<number, ts.CommentRange>();
  const collect = (ranges: ts.CommentRange[] | undefined) => {
    for (const r of ranges ?? []) seen.set(r.pos, r);
  };
  // Every comment sits in the trivia in front of some token. Leading ranges
  // cover comments after a line break, trailing ranges the ones on the same
  // line as the previous token. JSX text has no trivia: its bytes are content.
  const visit = (node: ts.Node) => {
    const children = node.getChildren(sf);
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.JsxText) return;
      collect(ts.getLeadingCommentRanges(source, node.pos));
      collect(ts.getTrailingCommentRanges(source, node.pos));
      return;
    }
    for (const child of children) visit(child);
  };
  visit(sf);
  return [...seen.values()].sort((a, b) => a.pos - b.pos);
}

function stripBlockLine(raw: string, first: boolean, last: boolean): string {
  let s = raw;
  if (first) s = s.replace(/^\/\*+!?/, '');
  if (last) s = s.replace(/\*+\/$/, '');
  if (!first) s = s.replace(/^\s*\*+(?!\/)/, '');
  return s.trim();
}

function extractTsComments(
  filePath: string,
  source: string,
  kind: ts.ScriptKind,
): LogicalComment[] {
  const starts = lineStarts(source);
  const out: LogicalComment[] = [];
  let lastLineComment: { endLine: number; comment: LogicalComment } | null = null;
  for (const r of tsCommentRanges(filePath, source, kind)) {
    const raw = source.slice(r.pos, r.end);
    const startLine = lineOf(starts, r.pos);
    if (r.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
      const seg = { line: startLine, text: raw.replace(/^\/\/+!?/, '').trim() };
      const ownLine = source.slice(starts[startLine - 1], r.pos).trim() === '';
      if (ownLine && lastLineComment && lastLineComment.endLine === startLine - 1) {
        lastLineComment.comment.push(seg);
        lastLineComment.endLine = startLine;
      } else {
        const comment = [seg];
        out.push(comment);
        lastLineComment = ownLine ? { endLine: startLine, comment } : null;
      }
      continue;
    }
    lastLineComment = null;
    const lines = raw.split('\n');
    out.push(
      lines.map((l, i) => ({
        line: startLine + i,
        text: stripBlockLine(l.replace(/\r$/, ''), i === 0, i === lines.length - 1),
      })),
    );
  }
  return out;
}

/** Logical comments in a file, or null for an unsupported file type. */
export function extractComments(filePath: string, source: string): LogicalComment[] | null {
  const ext = extensionOf(filePath);
  const kind = TS_EXTENSIONS[ext];
  if (kind !== undefined) return extractTsComments(filePath, source, kind);
  return null;
}

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
};

/**
 * A path as git prints it in a diff header. Git wraps a path in double quotes
 * and C-escapes it (octal bytes for non-ASCII) when it holds unusual
 * characters, so `"b/caf\303\251.ts"` is `b/café.ts`.
 */
export function decodeGitPath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const chunks: Buffer[] = [];
  // A token is an octal byte, a C escape, a stray backslash, or a run of
  // literal text. Literal runs are encoded whole so surrogate pairs (emoji)
  // stay intact; escapes contribute raw bytes that may complete a UTF-8
  // sequence started by the previous escape.
  for (const m of raw.slice(1, -1).matchAll(/\\([0-7]{3}|[\s\S])?|[^\\]+/g)) {
    const tok = m[0];
    if (!tok.startsWith('\\')) {
      chunks.push(Buffer.from(tok, 'utf8'));
      continue;
    }
    const esc = m[1] ?? '';
    if (/^[0-7]{3}$/.test(esc)) chunks.push(Buffer.from([parseInt(esc, 8)]));
    else if (Object.hasOwn(C_ESCAPES, esc)) chunks.push(Buffer.from([C_ESCAPES[esc]]));
    else chunks.push(Buffer.from(tok, 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Post-image path from a `+++ ` header, or null for a deleted file. */
function headerPath(header: string): string | null {
  const field = header.slice(4);
  // An unquoted path never holds a tab (git quotes those), so a tab ends it.
  const raw = field.startsWith('"') ? field.replace(/\t[^"]*$/, '') : field.replace(/\t.*$/, '');
  if (raw === '/dev/null') return null;
  return decodeGitPath(raw).replace(/^b\//, '');
}

export interface AddedRow {
  file: string;
  /** 1-based line number in the post-image. */
  line: number;
  text: string;
}

/**
 * Added rows from `git diff --unified=0` output, produced with the fixed
 * header format of GIT_DIFF_FORMAT_ARGS. Deleted files contribute nothing.
 */
export function parseAddedRows(diff: string): AddedRow[] {
  const out: AddedRow[] = [];
  let file: string | null = null;
  let line = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const row of diff.split('\n')) {
    // Inside a hunk every row is body, so an added line starting with "++" is
    // never mistaken for a "+++ b/path" header.
    if (oldLeft > 0 || newLeft > 0) {
      const c = row[0];
      if (c === '+') {
        if (file) out.push({ file, line, text: row.slice(1) });
        line++;
        newLeft--;
      } else if (c === '-') {
        oldLeft--;
      } else if (c === ' ') {
        line++;
        oldLeft--;
        newLeft--;
      } else if (c !== '\\') {
        oldLeft = 0;
        newLeft = 0;
      }
      continue;
    }
    if (row.startsWith('+++ ')) {
      file = headerPath(row);
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (h) {
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      line = Number(h[2]);
      newLeft = h[3] === undefined ? 1 : Number(h[3]);
    }
  }
  return out;
}

/** Added line numbers per file, from the same parse as parseAddedRows. */
export function parseAddedLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const r of parseAddedRows(diff)) {
    const set = out.get(r.file) ?? new Set<number>();
    set.add(r.line);
    out.set(r.file, set);
  }
  return out;
}

/**
 * `git diff` flags that pin the header format the parser relies on, whatever
 * the user's git config says: no color, no external diff driver or textconv
 * filter (both rewrite the added text), a/ and b/ prefixes (diff.noprefix and
 * diff.mnemonicPrefix change them), repo-root paths (diff.relative), and UTF-8
 * paths left unescaped. Git still quotes a
 * path holding a quote, backslash or control character; decodeGitPath
 * handles those.
 */
export const GIT_DIFF_FORMAT_ARGS: readonly string[] = [
  '-c',
  'core.quotePath=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--unified=0',
  '-M',
];

export interface DeferralFinding {
  file: string;
  line: number;
  phrase: string;
  comment: string;
}

/** Deferral phrases in comments whose matched text touches an added line. */
export function findDeferralsInFile(
  filePath: string,
  source: string,
  addedLines: ReadonlySet<number>,
  phrases: readonly DeferralPhrase[] = DEFERRAL_PHRASES,
): DeferralFinding[] {
  const comments = extractComments(filePath, source);
  if (!comments) return [];
  const findings: DeferralFinding[] = [];
  for (const comment of comments) {
    if (!comment.some((s) => addedLines.has(s.line))) continue;
    // Join the lines so a phrase wrapped across two comment lines still matches.
    let joined = '';
    const offsets: number[] = [];
    for (const seg of comment) {
      if (joined) joined += ' ';
      offsets.push(joined.length);
      joined += seg.text;
    }
    for (const phrase of phrases) {
      const flags = phrase.pattern.flags.includes('g')
        ? phrase.pattern.flags
        : `${phrase.pattern.flags}g`;
      const re = new RegExp(phrase.pattern.source, flags);
      for (const m of joined.matchAll(re)) {
        const start = m.index;
        const end = start + m[0].length;
        const touched = comment.filter((seg, i) => {
          const segStart = offsets[i];
          return segStart < end && segStart + seg.text.length > start;
        });
        const added = touched.find((seg) => addedLines.has(seg.line));
        if (added) {
          findings.push({
            file: filePath,
            line: added.line,
            phrase: phrase.id,
            comment: added.text,
          });
        }
      }
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

/**
 * Findings for every scannable file in a unified diff. `readSource` returns the
 * post-image file content exactly as stored: line numbers come from the diff,
 * so any trimming of the content would shift them.
 */
export function findDeferralsInDiff(
  diff: string,
  readSource: (filePath: string) => string | null,
  phrases: readonly DeferralPhrase[] = DEFERRAL_PHRASES,
): DeferralFinding[] {
  const findings: DeferralFinding[] = [];
  for (const [file, lines] of parseAddedLines(diff)) {
    if (!isScannable(file)) continue;
    const source = readSource(file);
    if (source === null) continue;
    findings.push(...findDeferralsInFile(file, source, lines, phrases));
  }
  return findings;
}

/** FINALIZE_BASE_SHA value when the orchestrator could not resolve a base. */
export const UNRESOLVED_BASE = 'unresolved';

export type DiffBase =
  | { kind: 'base'; sha: string; from: string }
  | { kind: 'error'; error: string }
  | { kind: 'hub-predates-base'; notice: string };

/**
 * The commit this change is diffed against.
 *
 * An explicit ref or the FINALIZE_BASE_SHA Finalize injects is authoritative:
 * when it does not resolve, or Finalize reports it as unresolved, the check
 * fails rather than guessing another base. Otherwise origin/main, then main.
 *
 * One case passes without a diff: a Finalize step (FINALIZE_HEAD_SHA set) that
 * has no FINALIZE_BASE_SHA at all and no local base ref. Only a Hub built
 * before base injection produces that, on a runner that clones a bundle of
 * HEAD. A current Hub always sets the variable, so this cannot recur once the
 * Hub is deployed. Everywhere else, no base is an error.
 */
export function resolveDiffBase(args: {
  explicit?: string;
  envBase?: string;
  inFinalize?: boolean;
  mergeBase: (ref: string) => string | null;
  /** Full sha of `ref` when the commit object is present, else null. */
  commitSha?: (ref: string) => string | null;
}): DiffBase {
  if (!args.explicit && args.envBase === UNRESOLVED_BASE) {
    return {
      kind: 'error',
      error:
        'Finalize could not resolve the merge base of HEAD and the base branch ' +
        `(FINALIZE_BASE_SHA=${UNRESOLVED_BASE}), so there is nothing to diff against.`,
    };
  }
  const pinned = args.explicit
    ? { ref: args.explicit, from: '--base' }
    : args.envBase
      ? { ref: args.envBase, from: 'FINALIZE_BASE_SHA' }
      : null;
  if (pinned) {
    // FINALIZE_BASE_SHA is already the merge base the Hub computed. A runner
    // checkout can hold that commit without its parents, and merge-base then
    // dies walking into them; the diff only needs the commit's own tree.
    const sha =
      args.mergeBase(pinned.ref) ??
      (pinned.from === 'FINALIZE_BASE_SHA' ? (args.commitSha?.(pinned.ref) ?? null) : null);
    return sha
      ? { kind: 'base', sha, from: pinned.from }
      : {
          kind: 'error',
          error:
            `${pinned.from}=${pinned.ref} has no merge base with HEAD in this checkout ` +
            '(the commit is missing or the history is too shallow).',
        };
  }
  for (const ref of ['origin/main', 'main']) {
    const sha = args.mergeBase(ref);
    if (sha) return { kind: 'base', sha, from: ref };
  }
  if (args.inFinalize && args.envBase === undefined) {
    return {
      kind: 'hub-predates-base',
      notice:
        'NOT CHECKED: this Finalize runner has no base ref and the Hub did not set ' +
        'FINALIZE_BASE_SHA, which means the Hub predates base injection. Deploy a ' +
        'current Hub; from then on a missing base fails this step.',
    };
  }
  return {
    kind: 'error',
    error:
      'no base to diff against: FINALIZE_BASE_SHA is unset and neither origin/main ' +
      'nor main shares history with HEAD. Pass --base <ref>.',
  };
}

const MERGED_PR_SUBJECT = /\(#(\d+)\)$/;

/** PR number from a squash-merge subject such as "Add thing (#1606)". */
export function mergedPrNumber(subject: string): number | null {
  const m = MERGED_PR_SUBJECT.exec(subject.trim());
  return m ? Number(m[1]) : null;
}

export function formatDeferralReport(findings: readonly DeferralFinding[]): string {
  const lines = ['Deferral comments added in this change:', ''];
  for (const f of findings) {
    lines.push(`  ${f.file}:${f.line}  [${f.phrase}]  ${f.comment}`);
  }
  lines.push(
    '',
    'A comment that explains why the correct fix was skipped reads as permission to',
    'skip it again. Resolve each one in one of two ways:',
    '  1. Do the real fix in this change, then delete the comment.',
    '  2. Open a kanban card for the remaining work and delete the comment.',
    'Rewording the comment to dodge the phrase list is neither.',
  );
  return lines.join('\n');
}
