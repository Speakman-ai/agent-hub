/**
 * File references in chat (`src/app.ts`, `src/app.ts:42`, `src/app.ts:42:7`)
 * and the Code mode panel bridge that opens them in the desktop editor.
 *
 * Parsing here only decides what looks like a file. The desktop app resolves
 * the path inside the session worktree and refuses anything outside it.
 */

import type { CodeModeRefSearchApi } from './codeRefs';

export interface FileRef {
  path: string;
  line?: number;
  column?: number;
}

export interface EditorSelectionForComposer {
  path: string;
  startLine: number;
  endLine: number;
  languageId: string;
  text: string;
}

/** A message for the session agent from the editor, with the code it is about when there is some. */
export interface AgentPromptForComposer {
  prompt: string;
  selection?: EditorSelectionForComposer;
  /** Send it to the session agent instead of leaving it in the composer. */
  send?: boolean;
}

/** The editor asked for this prompt to be sent to the agent, not just inserted. */
export function isSendToAgent(value: unknown): boolean {
  return !!value && typeof value === 'object' && (value as { send?: unknown }).send === true;
}

export type ComposerInsertFromEditor = EditorSelectionForComposer | AgentPromptForComposer;

/** What the desktop app exposes to a Code mode panel page; absent everywhere else. */
export interface CodeModePanelApi extends Partial<CodeModeRefSearchApi> {
  openFile(ref: FileRef): Promise<{ ok: true } | { ok: false; error: string }>;
  onInsertIntoComposer(callback: (insert: ComposerInsertFromEditor) => void): () => void;
}

export function codeModePanelApi(): CodeModePanelApi | null {
  if (typeof window === 'undefined') return null;
  const api = window.electronAPI?.codeMode as Partial<CodeModePanelApi> | undefined;
  return api && typeof api.openFile === 'function' && typeof api.onInsertIntoComposer === 'function'
    ? (api as CodeModePanelApi)
    : null;
}

// Names that are files without an extension.
const BARE_FILES = new Set([
  'Dockerfile',
  'Makefile',
  'Procfile',
  'Gemfile',
  'Rakefile',
  'Justfile',
  'Vagrantfile',
  'Brewfile',
  'Caddyfile',
  'LICENSE',
  'CODEOWNERS',
]);

// Extensions common enough that a bare `name.ext` is worth treating as a file.
const KNOWN_EXTENSIONS = new Set(
  (
    'ts tsx js jsx mjs cjs mts cts json jsonc md mdx yaml yml toml ini cfg conf env lock ' +
    'py rb go rs java kt kts swift c h cc cpp hpp cs m mm php pl sh bash zsh fish ps1 ' +
    'css scss sass less html htm vue svelte astro sql graphql gql proto prisma tf hcl ' +
    'xml svg txt csv tsv lua dart ex exs erl hs ml scala clj r jl zig nim vim dockerfile ' +
    'gradle properties plist ipynb tla cfg'
  ).split(' '),
);

const PATH_CHARS = /^[\w@.+\-/\\~[\]()$]+$/;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

function isFileName(name: string, hasDir: boolean): boolean {
  if (BARE_FILES.has(name)) return true;
  const dot = name.lastIndexOf('.');
  if (dot < 0 || dot === name.length - 1) return false;
  const ext = name.slice(dot + 1);
  if (!/^[A-Za-z0-9]{1,12}$/.test(ext)) return false;
  // A dotfile like `.env` or `.eslintrc` counts; so does any extension once there is a folder.
  if (dot === 0) return name.length > 1;
  return hasDir || KNOWN_EXTENSIONS.has(ext.toLowerCase());
}

function toPositive(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/** Splits a trailing `:line`, `:line:col`, `:line-end`, `#L12` or `#L12-L20` off a path. */
function splitLocation(text: string): FileRef {
  const hash = /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/.exec(text);
  const suffix = hash ? null : /:(\d+)(?::(\d+)|-(\d+))?$/.exec(text);
  const match = hash ?? suffix;
  if (!match) return { path: text };
  const line = toPositive(match[1]);
  const column = toPositive(match[2]);
  return {
    path: text.slice(0, match.index),
    ...(line ? { line } : {}),
    ...(column ? { column } : {}),
  };
}

/** A URL rather than a path: `https:`, `mailto:` and so on, but not a Windows drive. */
function isUrl(path: string): boolean {
  return (SCHEME.test(path) && !WINDOWS_ABSOLUTE.test(path)) || path.startsWith('www.');
}

/**
 * Parse `path`, `path:line`, `path:line:col`, `path:line-end`, `path#L12` and
 * `path#L12-L20` out of prose (inline code). Null for URLs, sentences,
 * identifiers like `obj.method` and anything that does not end in a
 * plausible file name, since any inline code is a candidate here.
 */
export function parseFileRef(raw: string | null | undefined): FileRef | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 1024 || /\s/.test(text)) return null;
  // The location goes first, so `package.json:42` is not read as a scheme.
  const ref = splitLocation(text);
  if (!ref.path || isUrl(ref.path) || ref.path.startsWith('~')) return null;
  const drive = WINDOWS_ABSOLUTE.test(ref.path) ? 2 : 0;
  if (!PATH_CHARS.test(ref.path.slice(drive))) return null;
  const normalized = ref.path.replace(/\\/g, '/');
  if (normalized.includes('//')) return null;
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  return isFileName(name, normalized.includes('/')) ? ref : null;
}

/** Link-like targets that are never files, even in an explicit path. */
function isExplicitUrl(path: string): boolean {
  return (
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(path) ||
    /^(mailto|javascript|vbscript|data|tel|blob|about):/i.test(path) ||
    path.startsWith('www.')
  );
}

/**
 * An explicit file target: a diff header's path or a link to a file. These
 * are already known to name a file, so no file-name guessing: spaces and
 * extensionless names (`scripts/deploy`) pass. Only URLs, home-relative and
 * folder paths are dropped; the desktop app checks containment and existence.
 */
export function parseFileTarget(
  raw: string | null | undefined,
  opts: { location?: boolean } = {},
): FileRef | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 4096 || text.includes('\0')) return null;
  if (isExplicitUrl(text)) return null;
  const ref = opts.location === false ? { path: text } : splitLocation(text);
  if (!ref.path || isExplicitUrl(ref.path) || ref.path.startsWith('~')) return null;
  if (/[\\/]$/.test(ref.path)) return null;
  return ref;
}

/**
 * A file reference from a link target: a relative path (`src/a.ts#L3`,
 * `scripts/deploy`, `src/my%20component.tsx`) or a `file://` URL. Absolute
 * paths starting with `/` are left to the normal link handling, since those
 * are usually routes on the Hub itself.
 */
export function fileRefFromHref(href: string | null | undefined): FileRef | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      return parseFileTarget(`${decodeURIComponent(url.pathname)}${url.hash}`);
    } catch {
      return null;
    }
  }
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('#') || trimmed.startsWith('?')) {
    return null;
  }
  try {
    return parseFileTarget(decodeURI(trimmed));
  } catch {
    return null;
  }
}

/**
 * The file a click in the panel landed on, if any: a link to a file, an
 * element marked with `data-file-path` (tool rows, diff headers), or inline
 * code that reads as a path. Text inside a link follows the link, and code
 * blocks never count.
 */
export function fileRefFromElement(target: Element | null): FileRef | null {
  if (!target?.closest) return null;
  const anchor = target.closest('a[href]');
  if (anchor) return fileRefFromHref(anchor.getAttribute('href'));
  const marked = target.closest('[data-file-path]');
  if (marked) {
    // The attribute holds the path as is; the line comes from its own attribute.
    const ref = parseFileTarget(marked.getAttribute('data-file-path'), { location: false });
    const line = toPositive(marked.getAttribute('data-file-line') ?? undefined);
    return ref ? { ...ref, ...(line ? { line } : {}) } : null;
  }
  const code = target.closest('code');
  if (code && !code.closest('pre')) return parseFileRef(code.textContent);
  return null;
}

const FENCE_LANGUAGES: Record<string, string> = {
  typescriptreact: 'tsx',
  javascriptreact: 'jsx',
  shellscript: 'bash',
  plaintext: '',
};

/**
 * The composer text for an editor selection: the path and line range, then a
 * fenced block long enough to hold any backticks inside the selection.
 */
export function formatSelectionForComposer(selection: EditorSelectionForComposer): string {
  const lines =
    selection.startLine === selection.endLine
      ? `line ${selection.startLine}`
      : `lines ${selection.startLine}-${selection.endLine}`;
  const lang = FENCE_LANGUAGES[selection.languageId] ?? selection.languageId;
  const longestRun = Math.max(0, ...(selection.text.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const body = selection.text.replace(/\n$/, '');
  return `\`${selection.path}\` ${lines}:\n${fence}${lang}\n${body}\n${fence}\n`;
}

function asSelection(value: unknown): EditorSelectionForComposer | null {
  const v = value as Partial<EditorSelectionForComposer> | null;
  if (
    !v ||
    typeof v.path !== 'string' ||
    typeof v.text !== 'string' ||
    typeof v.startLine !== 'number' ||
    typeof v.endLine !== 'number'
  ) {
    return null;
  }
  return {
    path: v.path,
    startLine: v.startLine,
    endLine: v.endLine,
    languageId: typeof v.languageId === 'string' ? v.languageId : '',
    text: v.text,
  };
}

/**
 * Composer text for what the editor sent: a selection as a fenced block, or a
 * prompt followed by the code it is about. Null for anything else.
 */
export function formatComposerInsert(value: unknown): string | null {
  if (value && typeof value === 'object' && 'prompt' in value) {
    const { prompt, selection } = value as { prompt: unknown; selection?: unknown };
    if (typeof prompt !== 'string' || !prompt.trim()) return null;
    const code = selection === undefined ? null : asSelection(selection);
    const lead = prompt.replace(/\n+$/, '');
    return code ? `${lead}\n\n${formatSelectionForComposer(code)}` : `${lead}\n`;
  }
  const selection = asSelection(value);
  return selection ? formatSelectionForComposer(selection) : null;
}

/**
 * Splice `insertion` into `value` at `caret` as its own block: on a fresh
 * line, with a blank line before it when it follows text. Returns the new
 * value and the caret position just after the insertion.
 */
export function spliceBlockAtCaret(
  value: string,
  caret: number,
  insertion: string,
): { value: string; caret: number } {
  const at = Math.min(Math.max(0, caret), value.length);
  const before = value.slice(0, at);
  const after = value.slice(at);
  const lead =
    before === '' ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const block = insertion.endsWith('\n') ? insertion : `${insertion}\n`;
  const trail = after === '' || after.startsWith('\n') ? '' : '\n';
  const next = before + lead + block + trail + after;
  return { value: next, caret: before.length + lead.length + block.length };
}
