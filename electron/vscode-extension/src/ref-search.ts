/**
 * Answers the panel composer's `@` picker: worktree files by fuzzy name and
 * workspace symbols, searched with the editor's own APIs.
 *
 * Files come from `workspace.findFiles` with one exclude glob that holds the
 * user's `files.exclude` plus dependency and build folders, so those folders
 * never use up the candidate budget; git-ignored paths are dropped after,
 * since the stable API does not read ignore files. Open and recently opened
 * files go through the same checks and rank first. Symbols come from the workspace symbol providers, which depend on the
 * language servers that are running; when none answers, the answer holds
 * files only. A newer query cancels the one still running.
 */
import { execFile } from 'child_process';
import * as vscode from 'vscode';
import {
  EDITOR_BRIDGE_MAX_BODY_BYTES,
  messageBytes,
  REF_RESULT_MAX,
  type ActiveEditorRef,
  type RefAnswer,
  type RefItem,
  type RefQuery,
} from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { selectedLines, worktreeRelative } from './selection.js';

/** Folders never offered, ignored or not. */
export const SKIPPED_DIRS = new Set([
  '.git',
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
]);
/** How many files `findFiles` may return before ranking. */
export const FILE_CANDIDATES_MAX = 2000;
const FILES_MAX = 30;
const SYMBOLS_MAX = 20;
/** Symbol providers can be slow to start; the picker does not wait for them. */
export const SYMBOL_TIMEOUT_MS = 1500;
const RECENT_MAX = 50;
/** Paths per visibility check (one findFiles include or one git check-ignore). */
export const VISIBILITY_BATCH = 200;
/** Git-ignored folders folded into the exclude glob; more are still caught by the per-path check. */
const IGNORED_DIRS_MAX = 200;

export interface SymbolHit {
  name: string;
  container: string;
  kind: string;
  /** Absolute path. */
  filePath: string;
  /** 0-based, as VS Code reports them. */
  startLine: number;
  endLine: number;
}

export interface LineAndCharacter {
  line: number;
  character: number;
}

export interface CancelToken {
  readonly isCancellationRequested: boolean;
}

/** What the search reads from the editor; the real one is `vscodeRefSearchHost`. */
export interface RefSearchHost {
  /** Absolute paths matching `include`, with `files.exclude` applied. */
  /** Absolute paths matching `include` and not `exclude`. */
  findFiles(
    include: string,
    exclude: string,
    maxResults: number,
    token: CancelToken,
  ): Promise<string[]>;
  /** The `files.exclude` setting: glob -> true, false or a `when` clause. */
  filesExclude(): Record<string, unknown>;
  /** Undefined when no provider answered (or it failed). */
  workspaceSymbols(query: string, token: CancelToken): Promise<SymbolHit[] | undefined>;
  /** Absolute paths of files open in editor tabs. */
  openFiles(): string[];
  /** Absolute paths, most recently active first. */
  recentFiles(): string[];
  /** Worktree-relative paths git ignores, out of `paths`. */
  ignored(paths: string[]): Promise<Set<string>>;
  /** Worktree-relative folders git ignores as a whole (`dist/`, `gen/`), without the slash. */
  ignoredDirs(): Promise<string[]>;
  activeEditor(): {
    filePath: string;
    /** 0-based; null when nothing is selected. */
    selection: { start: LineAndCharacter; end: LineAndCharacter } | null;
  } | null;
}

/** Glob character class for one query character, case-insensitive. */
function globChar(c: string): string {
  if (/[A-Za-z]/.test(c)) return `[${c.toLowerCase()}${c.toUpperCase()}]`;
  if (/[0-9_-]/.test(c)) return c;
  // Glob syntax and anything unusual matches any one character; ranking filters exactly.
  return '?';
}

/**
 * The `findFiles` include glob for a query: file names holding the query's
 * last path segment as a subsequence. `foo` -> `**\/*[fF]*[oO]*[oO]*`.
 */
export function fileGlob(query: string): string {
  const last = query.split('/').pop() ?? '';
  const chars = [...last].filter((c) => !/\s/.test(c)).slice(0, 40);
  if (chars.length === 0) return '**/*';
  return `**/*${chars.map((c) => `${globChar(c)}*`).join('')}`;
}

/** `a{b,c{d,e}}` -> `ab`, `acd`, `ace`. Globs without braces come back as they are. */
export function expandBraces(glob: string): string[] {
  const open = glob.indexOf('{');
  if (open < 0) return [glob];
  let depth = 0;
  const cuts: number[] = [];
  let close = -1;
  for (let i = open; i < glob.length; i++) {
    const c = glob[i];
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      close = i;
      break;
    } else if (c === ',' && depth === 1) cuts.push(i);
  }
  if (close < 0) return [glob];
  const parts: string[] = [];
  let from = open + 1;
  for (const cut of [...cuts, close]) {
    parts.push(glob.slice(from, cut));
    from = cut + 1;
  }
  const head = glob.slice(0, open);
  const tails = expandBraces(glob.slice(close + 1));
  return parts.flatMap((p) => expandBraces(head + p).flatMap((h) => tails.map((t) => h + t)));
}

/**
 * The exclude glob for `findFiles`: the user's `files.exclude` entries that
 * are on (a `when` clause cannot be expressed in a glob and is left out),
 * plus the folders we never offer. Passing any exclude replaces the default
 * `files.exclude`, so it has to be folded in here. Braces are expanded so the
 * result is one flat `{a,b,c}` list.
 */
export function excludeGlob(
  filesExclude: Record<string, unknown>,
  ignoredDirs: string[] = [],
): string {
  const globs = new Set<string>();
  for (const [glob, on] of Object.entries(filesExclude ?? {})) {
    if (on !== true) continue;
    for (const g of expandBraces(glob)) {
      if (g && !g.includes(',')) globs.add(g);
    }
  }
  for (const dir of SKIPPED_DIRS) globs.add(`**/${dir}/**`);
  for (const dir of ignoredDirs.slice(0, IGNORED_DIRS_MAX)) {
    if (dir && !inSkippedDir(`${dir}/x`)) globs.add(`${literalGlob(dir)}/**`);
  }
  return `{${[...globs].join(',')}}`;
}

/** A glob that matches exactly `rel`: glob syntax becomes a one-character class. */
function literalGlob(rel: string): string {
  return rel.replace(/[[\]{}*?,!]/g, (c) => `[${c}]`);
}

/**
 * The open and recent files that a search would also return: not excluded,
 * not in a skipped folder, not git-ignored, still on disk.
 */
async function visibleFiles(
  host: RefSearchHost,
  folder: string,
  rels: string[],
  exclude: string,
  token: CancelToken,
): Promise<Set<string>> {
  const candidates = [...new Set(rels.filter((r) => !inSkippedDir(r)))];
  const visible = new Set<string>();
  for (let i = 0; i < candidates.length; i += VISIBILITY_BATCH) {
    if (token.isCancellationRequested) break;
    const batch = candidates.slice(i, i + VISIBILITY_BATCH);
    const include = `{${batch.map(literalGlob).join(',')}}`;
    const found = new Set(
      relList(folder, await host.findFiles(include, exclude, batch.length, token)),
    );
    for (const r of await notIgnored(
      host,
      batch.filter((r) => found.has(r)),
    ))
      visible.add(r);
  }
  return visible;
}

/** The paths git does not ignore. */
async function notIgnored(host: RefSearchHost, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const ignored = await host.ignored(paths);
  return new Set(paths.filter((p) => !ignored.has(p)));
}

/**
 * The first `max` items of `ranked` whose path passes `check`, in rank order.
 * Paths are checked in batches as the walk goes, so a run of hidden items at
 * the top never leaves the result short while visible ones remain further down.
 */
export async function takeVisible<T>(
  ranked: T[],
  pathOf: (item: T) => string,
  max: number,
  check: (paths: string[]) => Promise<Set<string>>,
  token: CancelToken,
): Promise<T[]> {
  const out: T[] = [];
  const verdict = new Map<string, boolean>();
  let i = 0;
  while (i < ranked.length && out.length < max && !token.isCancellationRequested) {
    const batch = new Set<string>();
    for (let j = i; j < ranked.length && batch.size < VISIBILITY_BATCH; j++) {
      const p = pathOf(ranked[j]);
      if (!verdict.has(p)) batch.add(p);
    }
    if (batch.size > 0) {
      const ok = await check([...batch]);
      for (const p of batch) verdict.set(p, ok.has(p));
    }
    for (; i < ranked.length && out.length < max; i++) {
      const seen = verdict.get(pathOf(ranked[i]));
      if (seen === undefined) break;
      if (seen) out.push(ranked[i]);
    }
  }
  return out;
}

/** Whether any folder on the path is one we never offer. */
export function inSkippedDir(rel: string): boolean {
  const parts = rel.split('/');
  return parts.slice(0, -1).some((p) => SKIPPED_DIRS.has(p));
}

/**
 * Fuzzy match score of `query` against `text` (both compared lowercase), or
 * null when the query is not a subsequence. Rewards a prefix, contiguous
 * runs and matches at word starts.
 */
export function subsequenceScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const c of q) {
    const at = t.indexOf(c, ti);
    if (at < 0) return null;
    score += 1;
    if (at === prev + 1) score += 3;
    if (
      at === 0 ||
      /[/._\-\s]/.test(t[at - 1]) ||
      (text[at] !== t[at] && text[at - 1] === t[at - 1])
    ) {
      score += 2;
    }
    prev = at;
    ti = at + 1;
  }
  if (t.startsWith(q)) score += 6;
  if (t === q) score += 10;
  // Shorter targets win ties.
  return score - t.length / 100;
}

/** Score of a file for `query`: name matches beat path matches, open and recent files get a boost. */
export function fileScore(
  query: string,
  rel: string,
  boost: { open: boolean; recentRank: number | null },
): number | null {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  let score: number | null;
  if (query.includes('/')) {
    score = subsequenceScore(query, rel);
  } else {
    const byName = subsequenceScore(query, name);
    const byPath = byName === null ? subsequenceScore(query, rel) : null;
    score = byName !== null ? byName + 20 : byPath;
  }
  if (score === null) return null;
  if (boost.open) score += 15;
  if (boost.recentRank !== null) score += Math.max(0, 10 - boost.recentRank);
  return score;
}

function fileItem(rel: string): RefItem {
  return { kind: 'file', name: rel.slice(rel.lastIndexOf('/') + 1), path: rel };
}

function relList(folder: string, paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    const rel = worktreeRelative(folder, p);
    if (rel && !out.includes(rel)) out.push(rel);
  }
  return out;
}

async function searchFiles(
  host: RefSearchHost,
  folder: string,
  query: string,
  max: number,
  token: CancelToken,
): Promise<RefItem[]> {
  const open = relList(folder, host.openFiles());
  const recent = relList(folder, host.recentFiles());
  const worked = [...open, ...recent.filter((r) => !open.includes(r))];
  // Git-ignored folders go into the exclude too, so a large generated folder
  // cannot use up the findFiles cap before the per-path ignore check runs.
  const exclude = excludeGlob(host.filesExclude(), await host.ignoredDirs());
  const q = query.trim();
  if (!q) {
    // Nothing typed yet: what the user has been working in, under the same rules as a search.
    const visible = await visibleFiles(host, folder, worked, exclude, token);
    return worked
      .filter((r) => visible.has(r))
      .slice(0, max)
      .map(fileItem);
  }
  const [found, visibleWorked] = await Promise.all([
    host.findFiles(fileGlob(q), exclude, FILE_CANDIDATES_MAX, token),
    // Open and recent files that match are offered even when the search hit its cap first.
    visibleFiles(
      host,
      folder,
      worked.filter((r) => fileScore(q, r, { open: false, recentRank: null }) !== null),
      exclude,
      token,
    ),
  ]);
  if (token.isCancellationRequested) return [];
  const openSet = new Set(open);
  const scored: Array<{ rel: string; score: number }> = [];
  const foundRels = relList(folder, found);
  for (const rel of [...foundRels, ...[...visibleWorked].filter((r) => !foundRels.includes(r))]) {
    if (inSkippedDir(rel)) continue;
    const recentRank = recent.indexOf(rel);
    const score = fileScore(q, rel, {
      open: openSet.has(rel),
      recentRank: recentRank < 0 ? null : recentRank,
    });
    if (score !== null) scored.push({ rel, score });
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  // findFiles already applied files.exclude; git ignores are checked down the ranking.
  const visible = await takeVisible(
    scored.map((s) => s.rel),
    (r) => r,
    max,
    (paths) => notIgnored(host, paths),
    token,
  );
  return visible.map(fileItem);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

async function searchSymbols(
  host: RefSearchHost,
  folder: string,
  query: string,
  max: number,
  token: CancelToken,
  timeoutMs: number,
): Promise<{ items: RefItem[]; answered: boolean }> {
  const q = query.trim();
  // Symbol names have no slashes; a path-like query is for files.
  if (!q || q.includes('/')) return { items: [], answered: false };
  const hits = await withTimeout(host.workspaceSymbols(q, token), timeoutMs);
  if (!hits || hits.length === 0) return { items: [], answered: false };
  const scored: Array<{ item: RefItem; score: number }> = [];
  for (const h of hits) {
    const rel = worktreeRelative(folder, h.filePath);
    if (!rel || inSkippedDir(rel)) continue;
    const score = subsequenceScore(q, h.name);
    if (score === null) continue;
    const startLine = Math.max(0, h.startLine) + 1;
    scored.push({
      score,
      item: {
        kind: 'symbol',
        name: h.name,
        path: rel,
        ...(h.container ? { container: h.container } : {}),
        ...(h.kind ? { symbolKind: h.kind } : {}),
        startLine,
        endLine: Math.max(startLine, h.endLine + 1),
      },
    });
  }
  scored.sort((a, b) => b.score - a.score);
  // Symbols live in files; offer only those in files a file search would offer.
  const exclude = excludeGlob(host.filesExclude(), await host.ignoredDirs());
  const visible = await takeVisible(
    scored.map((s) => s.item),
    (item) => item.path,
    max,
    (paths) => visibleFiles(host, folder, paths, exclude, token),
    token,
  );
  return { items: visible, answered: true };
}

export function activeRef(host: RefSearchHost, folder: string): ActiveEditorRef | null {
  const editor = host.activeEditor();
  if (!editor) return null;
  const rel = worktreeRelative(folder, editor.filePath);
  if (!rel) return null;
  const sel = editor.selection;
  return {
    path: rel,
    selection: sel ? selectedLines(sel.start, sel.end) : null,
  };
}

/** Drop items from the end until the answer fits in one bridge message. */
export function fitAnswer(answer: RefAnswer): RefAnswer {
  const items = [...answer.items];
  const size = () => messageBytes({ type: 'refAnswer', answer: { ...answer, items } });
  while (items.length > 0 && size() > EDITOR_BRIDGE_MAX_BODY_BYTES) items.pop();
  return { ...answer, items };
}

/** The answer to one query. */
export async function answerRefQuery(
  host: RefSearchHost,
  folder: string,
  query: RefQuery,
  token: CancelToken,
  opts: { symbolTimeoutMs?: number } = {},
): Promise<RefAnswer> {
  const active = activeRef(host, folder);
  if (query.op === 'active') {
    return { searchId: query.searchId, items: [], active, symbols: false };
  }
  const limit = Math.min(query.limit, REF_RESULT_MAX);
  const wantFiles = query.kind !== 'symbol';
  const wantSymbols = query.kind !== 'file';
  const [files, symbols] = await Promise.all([
    wantFiles
      ? searchFiles(host, folder, query.query, Math.min(limit, FILES_MAX), token)
      : Promise.resolve([]),
    wantSymbols
      ? searchSymbols(
          host,
          folder,
          query.query,
          Math.min(limit, SYMBOLS_MAX),
          token,
          opts.symbolTimeoutMs ?? SYMBOL_TIMEOUT_MS,
        )
      : Promise.resolve({ items: [], answered: false }),
  ]);
  return fitAnswer({
    searchId: query.searchId,
    items: [...files, ...symbols.items].slice(0, limit),
    active,
    symbols: symbols.answered,
  });
}

/** `git check-ignore` over the paths; an error (not a repository) ignores nothing. */
export function gitIgnored(folder: string, paths: string[]): Promise<Set<string>> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['check-ignore', '--stdin', '-z'],
      { cwd: folder, timeout: 2000, maxBuffer: 1024 * 1024 },
      (_err, stdout) => {
        // Exit 1 means none ignored; any output names ignored paths either way.
        resolve(
          new Set(
            String(stdout ?? '')
              .split('\0')
              .filter(Boolean),
          ),
        );
      },
    );
    child.stdin?.end(paths.join('\0'));
  });
}

/**
 * Folders git ignores as a whole, collapsed to the top ignored folder
 * (`git ls-files --others --ignored --exclude-standard --directory`). Cached
 * briefly per folder since every keystroke asks; an error ignores nothing.
 */
export function gitIgnoredDirs(folder: string, ttlMs = 30_000): Promise<string[]> {
  const cached = ignoredDirsCache.get(folder);
  if (cached && Date.now() - cached.at < ttlMs) return cached.dirs;
  const dirs = new Promise<string[]>((resolve) => {
    execFile(
      'git',
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd: folder, timeout: 3000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        resolve(
          String(stdout ?? '')
            .split('\0')
            .filter((p) => p.endsWith('/'))
            .map((p) => p.slice(0, -1)),
        );
      },
    );
  });
  ignoredDirsCache.set(folder, { at: Date.now(), dirs });
  return dirs;
}
const ignoredDirsCache = new Map<string, { at: number; dirs: Promise<string[]> }>();

const SYMBOL_KIND_NAMES: Record<number, string> = {
  4: 'Class',
  5: 'Method',
  6: 'Property',
  7: 'Field',
  8: 'Constructor',
  9: 'Enum',
  10: 'Interface',
  11: 'Function',
  12: 'Variable',
  13: 'Constant',
  22: 'EnumMember',
  23: 'Struct',
  25: 'Operator',
  26: 'TypeParameter',
};

/** The editor's side of the search, over the stable VS Code API. */
export function vscodeRefSearchHost(folder: string, recent: () => string[]): RefSearchHost {
  return {
    filesExclude() {
      const value = vscode.workspace.getConfiguration('files').get('exclude');
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    },
    async findFiles(include, exclude, maxResults, token) {
      const uris = await vscode.workspace.findFiles(
        include,
        exclude,
        maxResults,
        token as vscode.CancellationToken,
      );
      return uris.filter((u) => u.scheme === 'file').map((u) => u.fsPath);
    },
    async workspaceSymbols(query) {
      const found = await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>(
        'vscode.executeWorkspaceSymbolProvider',
        query,
      );
      if (!Array.isArray(found)) return undefined;
      return found
        .filter((s) => s.location?.uri?.scheme === 'file' && s.location.range)
        .map((s) => ({
          name: s.name,
          container: s.containerName ?? '',
          kind: SYMBOL_KIND_NAMES[s.kind] ?? '',
          filePath: s.location.uri.fsPath,
          startLine: s.location.range.start.line,
          endLine: s.location.range.end.line,
        }));
    },
    openFiles() {
      const out: string[] = [];
      for (const group of vscode.window.tabGroups?.all ?? []) {
        for (const tab of group.tabs) {
          const input = tab.input as { uri?: vscode.Uri } | undefined;
          if (input?.uri?.scheme === 'file') out.push(input.uri.fsPath);
        }
      }
      return out;
    },
    recentFiles: recent,
    ignored: (paths) => gitIgnored(folder, paths),
    ignoredDirs: () => gitIgnoredDirs(folder),
    activeEditor() {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') return null;
      const sel = editor.selection;
      return {
        filePath: editor.document.uri.fsPath,
        selection: sel && !sel.isEmpty ? { start: sel.start, end: sel.end } : null,
      };
    },
  };
}

/**
 * Wires the search to the bridge: `onQuery` takes a `refQuery` event and posts
 * the answer. Keeps the recently active files for ranking.
 */
export function registerRefSearch(
  context: vscode.ExtensionContext,
  deps: { send: BridgeSend | null; folder: string | undefined; host?: RefSearchHost },
): { onQuery(query: RefQuery): Promise<void> } {
  const recent: string[] = [];
  const remember = (editor: vscode.TextEditor | undefined) => {
    if (editor?.document.uri.scheme !== 'file') return;
    const p = editor.document.uri.fsPath;
    const at = recent.indexOf(p);
    if (at >= 0) recent.splice(at, 1);
    recent.unshift(p);
    if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;
  };
  remember(vscode.window.activeTextEditor);
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(remember));
  const host =
    deps.host ?? (deps.folder ? vscodeRefSearchHost(deps.folder, () => [...recent]) : null);
  let running: vscode.CancellationTokenSource | null = null;

  return {
    async onQuery(query) {
      const { send, folder } = deps;
      if (!send || !folder || !host) return;
      // Only searches supersede each other; an `active` read is quick and stands alone.
      let source: vscode.CancellationTokenSource | null = null;
      if (query.op === 'search') {
        running?.cancel();
        source = new vscode.CancellationTokenSource();
        running = source;
      }
      const token: CancelToken = source?.token ?? { isCancellationRequested: false };
      try {
        const answer = await answerRefQuery(host, folder, query, token);
        if (token.isCancellationRequested) return;
        await send({ type: 'refAnswer', answer });
      } catch {
        // Main times the search out; the picker shows nothing.
      } finally {
        if (source && running === source) running = null;
        source?.dispose();
      }
    },
  };
}
