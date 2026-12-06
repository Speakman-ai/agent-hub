/**
 * File and symbol references from the Code mode panel composer's `@` picker.
 *
 * A picked reference shows in the composer as a short tag (`@app.ts`,
 * `@render`) tracked by offset, like `#` tags. On send it becomes inline code
 * holding the worktree-relative path, plus the line range for a symbol or a
 * selection: `` `src/app.ts` ``, `` `src/view.ts:120-164` ``. Every agent CLI
 * reads that as a pointer to open, the file contents are not inlined, and the
 * panel already opens inline-code paths in the editor when clicked.
 */
import type { ComposerMention } from '@shared/utils/hubChatRefs';
import { parseFileRef, parseFileTarget, type FileRef } from './fileRef';

export type RefSearchKind = 'all' | 'file' | 'symbol';

/** One search result from the editor. Paths are worktree-relative. */
export interface CodeRefItem {
  kind: 'file' | 'symbol';
  name: string;
  path: string;
  container?: string;
  symbolKind?: string;
  /** For symbols: 1-based, inclusive. */
  startLine?: number;
  endLine?: number;
}

export interface ActiveEditorRef {
  path: string;
  selection: { startLine: number; endLine: number } | null;
}

export type RefSearchReason = 'no-window' | 'editor-not-ready' | 'superseded' | 'timeout';

export interface RefSearchResult {
  items: CodeRefItem[];
  active: ActiveEditorRef | null;
  symbols: boolean;
  reason?: RefSearchReason;
}

/** The Code mode panel's editor search; present only in a desktop app that ships it. */
export interface CodeModeRefSearchApi {
  searchRefs(request: {
    query: string;
    kind?: RefSearchKind;
    limit?: number;
  }): Promise<RefSearchResult | { error: string }>;
  activeEditorRef(): Promise<RefSearchResult | { error: string }>;
}

/** The editor search, or null outside a Code mode panel (plain browser, main window, mobile web). */
export function codeModeRefSearchApi(): CodeModeRefSearchApi | null {
  if (typeof window === 'undefined') return null;
  const api = window.electronAPI?.codeMode as Partial<CodeModeRefSearchApi> | undefined;
  return api && typeof api.searchRefs === 'function' && typeof api.activeEditorRef === 'function'
    ? (api as CodeModeRefSearchApi)
    : null;
}

/**
 * The Code view's editor search bound to one session, or null when this
 * desktop app has no such methods (older apps keep `@` as before).
 */
export function codeViewRefSearchApi(
  api: {
    searchRefs?: (
      payload: { hubUrl: string; projectId: string; sessionId: string } & {
        query: string;
        kind?: RefSearchKind;
        limit?: number;
      },
    ) => Promise<RefSearchResult | { error: string }>;
    activeEditorRef?: (payload: {
      hubUrl: string;
      projectId: string;
      sessionId: string;
    }) => Promise<RefSearchResult | { error: string }>;
  } | null,
  session: { hubUrl: string; projectId: string; sessionId: string } | null,
): CodeModeRefSearchApi | null {
  if (!api || !session) return null;
  const { searchRefs, activeEditorRef } = api;
  if (typeof searchRefs !== 'function' || typeof activeEditorRef !== 'function') return null;
  const ref = {
    hubUrl: session.hubUrl,
    projectId: session.projectId,
    sessionId: session.sessionId,
  };
  return {
    searchRefs: (request) => searchRefs.call(api, { ...request, ...ref }),
    activeEditorRef: () => activeEditorRef.call(api, ref),
  };
}

/** A reference to insert: a file, or a line range in it with the symbol's name when there is one. */
export interface CodeRef {
  path: string;
  startLine?: number;
  endLine?: number;
  name?: string;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || path;
}

function rangeSuffix(ref: { startLine?: number; endLine?: number }): string {
  if (!ref.startLine) return '';
  const end = ref.endLine && ref.endLine > ref.startLine ? ref.endLine : null;
  return end ? `:${ref.startLine}-${end}` : `:${ref.startLine}`;
}

/** `src/view.ts:120-164`, or `src/app.ts` for a whole file. */
export function codeRefLocation(ref: CodeRef): string {
  return `${ref.path}${rangeSuffix(ref)}`;
}

/** What the agent receives: the location as inline code, fenced past any backticks in the path. */
export function formatCodeRefToken(ref: CodeRef): string {
  const text = codeRefLocation(ref);
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** The tag shown in the composer: the symbol name, or the file name (with the range for a selection). */
export function codeRefDisplay(ref: CodeRef): string {
  const label = ref.name ? ref.name : `${baseName(ref.path)}${rangeSuffix(ref)}`;
  // A space would end the tag where the next edit's reconcile looks for it.
  return `@${label.replace(/\s+/g, '_')}`;
}

export function codeRefFromItem(item: CodeRefItem): CodeRef {
  return item.kind === 'symbol'
    ? { path: item.path, startLine: item.startLine, endLine: item.endLine, name: item.name }
    : { path: item.path };
}

/**
 * Swaps each code reference tag in `text` for its token and moves the `#` /
 * mention offsets past the longer text, so the result can go through
 * `encodeComposerMentions`. A tag whose text was edited away is left alone.
 */
export function encodeComposerCodeRefs(
  text: string,
  codeRefs: ComposerMention[],
  mentions: ComposerMention[],
): { text: string; mentions: ComposerMention[] } {
  const live: ComposerMention[] = [];
  let lastEnd = -1;
  for (const r of [...codeRefs].sort((a, b) => a.at - b.at)) {
    if (r.at < lastEnd || text.slice(r.at, r.at + r.display.length) !== r.display) continue;
    // Never splice into a tracked mention.
    const overlaps = mentions.some(
      (m) => r.at < m.at + m.display.length && m.at < r.at + r.display.length,
    );
    if (overlaps) continue;
    live.push(r);
    lastEnd = r.at + r.display.length;
  }
  if (live.length === 0) return { text, mentions };
  let out = '';
  let cursor = 0;
  for (const r of live) {
    out += text.slice(cursor, r.at) + r.token;
    cursor = r.at + r.display.length;
  }
  out += text.slice(cursor);
  const shift = (at: number) =>
    live.filter((r) => r.at < at).reduce((sum, r) => sum + r.token.length - r.display.length, 0);
  return { text: out, mentions: mentions.map((m) => ({ ...m, at: m.at + shift(m.at) })) };
}

/** A piece of plain message text: literal text, or a file reference in inline code. */
export type CodeRefSegment =
  | { kind: 'text'; text: string }
  | { kind: 'ref'; raw: string; location: string; ref: FileRef };

/** Inline code spans in `text`, delimited as CommonMark does: an opening run of backticks closes at the next run of the same length. */
export function inlineCodeSpans(
  text: string,
): Array<{ start: number; end: number; content: string }> {
  const spans: Array<{ start: number; end: number; content: string }> = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    let n = 0;
    while (text[i + n] === '`') n++;
    // Look for a closing run of exactly n backticks.
    let j = i + n;
    let close = -1;
    while (j < text.length) {
      if (text[j] !== '`') {
        j++;
        continue;
      }
      let m = 0;
      while (text[j + m] === '`') m++;
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close < 0) {
      // An unmatched run is literal text.
      i += n;
      continue;
    }
    let content = text.slice(i + n, close).replace(/\n/g, ' ');
    if (content.length > 2 && content.startsWith(' ') && content.endsWith(' ') && content.trim()) {
      content = content.slice(1, -1);
    }
    spans.push({ start: i, end: close + n, content });
    i = close + n;
  }
  return spans;
}

/**
 * Splits plain text (a user bubble) into text and inline-code file
 * references, so references render as chips. Only spans that read as a file
 * path count, the same rule the panel uses to open inline code in the editor;
 * a path holding a backtick (only possible from a picked reference) is taken
 * as an explicit file target.
 */
export function splitCodeRefs(text: string): CodeRefSegment[] {
  const out: CodeRefSegment[] = [];
  let cursor = 0;
  for (const span of inlineCodeSpans(text)) {
    const location = span.content;
    const ref =
      parseFileRef(location) ?? (location.includes('`') ? parseFileTarget(location) : null);
    if (!ref) continue;
    if (span.start > cursor) out.push({ kind: 'text', text: text.slice(cursor, span.start) });
    out.push({ kind: 'ref', raw: text.slice(span.start, span.end), location, ref });
    cursor = span.end;
  }
  if (cursor < text.length) out.push({ kind: 'text', text: text.slice(cursor) });
  return out;
}

export function hasCodeRefs(text: string): boolean {
  return text.includes('`') && splitCodeRefs(text).some((s) => s.kind === 'ref');
}
