/**
 * A session's changed files and commits as the session changes API returns
 * them (`/api/sessions/:id/changes` and `/changes/commits`), with the plain
 * logic every view of them shares: A/M/D letters, counts, and grouping by
 * folder. Used by the web Code view's Changes sidebar and the Code mode
 * editor extension's Session view. No imports, so any bundle can take it.
 */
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
  /** `committed` when only the branch's commits were diffed (`?scope=committed`). */
  scope?: 'all' | 'committed';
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
