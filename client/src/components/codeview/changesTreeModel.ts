/**
 * The Changes sidebar's plain logic: grouping a session's changed files by
 * folder with A/M/D markers and counts, the base label, which diff a click
 * opens, and the guard that keeps a late answer for another session or base
 * from replacing the current one. No React here.
 *
 * The data comes from the session changes API (`/api/sessions/:id/changes`
 * and `/changes/commits`), so the same model serves the desktop editor and a
 * browser diff viewer.
 */
import type { CodeFilesRequest } from '@shared/codeViewFiles';
import { kanbanEventTargetsProject } from '@shared/utils/kanbanRefresh';

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-changed';

export interface ChangeFile {
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  additions: number;
  deletions: number;
  binary?: boolean;
  untracked?: boolean;
}

/** The `/changes` response, as far as the sidebar reads it. */
export interface ChangesSummary {
  diffBase: 'branch' | 'working-tree';
  notGitRepo?: boolean;
  baseBranch: string | null;
  baseSha: string | null;
  headSha: string | null;
  branch: string | null;
  files: ChangeFile[];
  truncated: boolean;
}

export interface SessionCommit {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string;
}

export interface CommitFiles {
  sha: string;
  parentSha: string | null;
  files: ChangeFile[];
  truncated: boolean;
}

/** What a click in the sidebar asks to see. */
export type ChangeSelection =
  | { kind: 'change'; path: string; oldPath?: string; status: ChangeStatus }
  | {
      kind: 'commit';
      sha: string;
      parentSha: string | null;
      path: string;
      oldPath?: string;
      status: ChangeStatus;
    };

export type StatusLetter = 'A' | 'M' | 'D' | 'R' | 'C' | 'T';

export const STATUS_LETTER: Record<ChangeStatus, StatusLetter> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  'type-changed': 'T',
};

export const STATUS_LABEL: Record<ChangeStatus, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Deleted',
  renamed: 'Renamed',
  copied: 'Copied',
  'type-changed': 'Type changed',
};

export interface ChangeCounts {
  total: number;
  added: number;
  modified: number;
  deleted: number;
  additions: number;
  deletions: number;
}

/** A: added or copied. D: deleted. Everything else counts as modified. */
export function changeCounts(files: readonly ChangeFile[]): ChangeCounts {
  const counts = { total: 0, added: 0, modified: 0, deleted: 0, additions: 0, deletions: 0 };
  for (const f of files) {
    counts.total++;
    if (f.status === 'added' || f.status === 'copied') counts.added++;
    else if (f.status === 'deleted') counts.deleted++;
    else counts.modified++;
    counts.additions += f.additions || 0;
    counts.deletions += f.deletions || 0;
  }
  return counts;
}

export interface ChangeFolder {
  /** `''` for files at the repository root. */
  path: string;
  files: Array<ChangeFile & { name: string }>;
  counts: ChangeCounts;
}

export function dirnameOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(0, i) : '';
}

export function basenameOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

/** Files grouped by their folder: root first, then folders by path, files by name in each. */
export function groupChangesByFolder(files: readonly ChangeFile[]): ChangeFolder[] {
  const byFolder = new Map<string, Array<ChangeFile & { name: string }>>();
  for (const f of files) {
    const folder = dirnameOf(f.path);
    const list = byFolder.get(folder) ?? [];
    list.push({ ...f, name: basenameOf(f.path) });
    byFolder.set(folder, list);
  }
  return [...byFolder.entries()]
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
    .map(([path, list]) => {
      const sorted = list.sort((x, y) => x.name.localeCompare(y.name));
      return { path, files: sorted, counts: changeCounts(sorted) };
    });
}

/** The base shown at the top of the sidebar. */
export function changesBaseLabel(summary: ChangesSummary | null): string | null {
  if (!summary) return null;
  if (summary.diffBase === 'working-tree') return 'HEAD';
  return summary.baseBranch ?? summary.baseSha?.slice(0, 7) ?? null;
}

/** Git's empty tree: the left side of a root commit, where every file is new. */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * The editor diff a selection opens: a change is the base against the disk,
 * a commit file is the commit's parent against the commit. Null when the
 * session has no base to diff against yet.
 */
export function diffRequestFor(
  selection: ChangeSelection,
  summary: ChangesSummary | null,
): Extract<CodeFilesRequest, { op: 'diff' }> | null {
  const rename = selection.oldPath ? { oldPath: selection.oldPath } : {};
  if (selection.kind === 'commit') {
    return {
      op: 'diff',
      path: selection.path,
      ...rename,
      base: selection.parentSha ?? EMPTY_TREE_SHA,
      head: selection.sha,
    };
  }
  const base = summary?.baseSha;
  if (!base) return null;
  return { op: 'diff', path: selection.path, ...rename, base };
}

/** Stable identity of a selection, for highlighting the row it came from. */
export function selectionKey(selection: ChangeSelection | null): string {
  if (!selection) return '';
  return selection.kind === 'commit'
    ? `commit:${selection.sha}:${selection.path}`
    : `change:${selection.path}`;
}

/**
 * The selection to keep after the change list reloads: a change the session
 * no longer has, or any selection after the base moved, is dropped.
 */
export function reconcileSelection(
  selection: ChangeSelection | null,
  previous: ChangesSummary | null,
  next: ChangesSummary,
): ChangeSelection | null {
  if (!selection) return null;
  if (previous && previous.baseSha !== next.baseSha) return null;
  if (selection.kind === 'commit') return selection;
  return next.files.some((f) => f.path === selection.path) ? selection : null;
}

/**
 * Orders answers for one sidebar: each load takes a ticket, and only the
 * newest ticket for the current scope (session and base hint) may apply.
 */
export function createLoadGate() {
  let seq = 0;
  let scope = '';
  return {
    /** Starts a load for `nextScope`; answers of every earlier load become stale. */
    begin(nextScope: string) {
      scope = nextScope;
      const ticket = ++seq;
      return { isCurrent: () => ticket === seq && scope === nextScope };
    },
    /** Invalidates every load in flight (the sidebar unmounted or changed session). */
    cancel() {
      seq++;
    },
  };
}

/**
 * Whether a `kanban_update` can move the Code view session's base. The server
 * resolves the base through the linked card and its epic, and every card or
 * epic edit (a new epic target included) broadcasts this event for the project.
 */
export function boardUpdateMovesChangesBase(
  event: { projectId?: unknown } | null | undefined,
  session: { projectId: string } | null | undefined,
): boolean {
  return kanbanEventTargetsProject(event?.projectId, session?.projectId);
}
