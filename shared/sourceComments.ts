/**
 * Comment handling for tools and tests that inspect TS/JS source text.
 *
 * Comments are found with the TypeScript parser, so comment-looking text in
 * string, template and regex literals or JSX text is never treated as one.
 */
import ts from 'typescript';

const SCRIPT_KINDS: Record<string, ts.ScriptKind> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
};

/** The parser mode for a file name or path, or undefined when it is not TS/JS. */
export function scriptKindOf(filePath: string): ts.ScriptKind | undefined {
  const ext = /[^/\\](\.[^./\\]+)$/.exec(filePath)?.[1].toLowerCase();
  return ext !== undefined && Object.hasOwn(SCRIPT_KINDS, ext) ? SCRIPT_KINDS[ext] : undefined;
}

/** Every comment in the source, in order. */
export function commentRanges(
  filePath: string,
  source: string,
  kind: ts.ScriptKind,
): ts.CommentRange[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, kind);
  const seen = new Map<number, ts.CommentRange>();
  const collect = (ranges: ts.CommentRange[] | undefined) => {
    for (const r of ranges ?? []) seen.set(r.pos, r);
  };
  // Every comment sits in the trivia in front of some token. Leading ranges
  // cover comments after a line break, trailing ranges the ones on the same
  // line as the previous token. JSX text has no trivia: its bytes are content.
  const visit = (node: ts.Node) => {
    // A JSDoc block is already in the next token's trivia. Its inner nodes
    // start mid-comment, where a URL's `//` would read as a line comment
    // running past the closing `*/`.
    if (ts.isJSDoc(node)) return;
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

/**
 * The source with every comment blanked out, for guards that must match code
 * and not prose about it. Offsets and line numbers are unchanged. Throws for a
 * file that is not TS/JS rather than returning its comments as code.
 */
export function stripComments(filePath: string, source: string): string {
  const kind = scriptKindOf(filePath);
  if (kind === undefined) throw new Error(`stripComments: not a TS/JS file: ${filePath}`);
  let out = '';
  let end = 0;
  for (const r of commentRanges(filePath, source, kind)) {
    out += source.slice(end, r.pos) + source.slice(r.pos, r.end).replace(/[^\r\n]/g, ' ');
    end = r.end;
  }
  return out + source.slice(end);
}
