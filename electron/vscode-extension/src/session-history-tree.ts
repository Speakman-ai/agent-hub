/**
 * Pure helpers for the Session view: the session's commits since the
 * merge-base with its target branch, and the files those commits changed,
 * grouped by folder. Built from what main reads on the session's Hub
 * (SessionHistory in code-mode-editor-protocol.ts). No vscode import, so it
 * runs in plain tests.
 */
import type { SessionHistory } from '../../code-mode-editor-protocol.js';
import {
  EMPTY_TREE_SHA,
  STATUS_LABEL,
  STATUS_LETTER,
  basenameOf,
  changeCounts,
  changesBaseLabel,
  dirnameOf,
  groupChangesByFolder,
  type ChangeFile,
  type ChangeFolder,
  type ChangesSummary,
  type SessionCommit,
} from '../../../shared/utils/sessionChangesModel.js';

export { STATUS_LABEL, STATUS_LETTER };

/** What the view has to show right now. */
export type SessionViewState =
  | { kind: 'loading' }
  | { kind: 'disconnected' }
  | { kind: 'error'; message: string }
  | { kind: 'loaded'; history: SessionHistory };

export interface SectionNode {
  kind: 'section';
  section: 'commits' | 'changes';
}

export interface CommitNode {
  kind: 'commit';
  commit: SessionCommit;
}

export interface CommitFileNode {
  kind: 'commitFile';
  sha: string;
  parentSha: string | null;
  file: ChangeFile;
}

export interface FolderNode {
  kind: 'folder';
  folder: ChangeFolder;
}

export interface ChangeFileNode {
  kind: 'changeFile';
  file: ChangeFile;
}

export interface MessageNode {
  kind: 'message';
  text: string;
  /** Where the row sits (`root`, `commits`, `changes`, a commit sha), so ids stay unique. */
  scope: string;
}

export type SessionNode =
  | SectionNode
  | CommitNode
  | CommitFileNode
  | FolderNode
  | ChangeFileNode
  | MessageNode;

type BranchHistory = Extract<SessionHistory, { kind: 'branch' }>;

const message = (text: string, scope = 'root'): MessageNode => ({ kind: 'message', text, scope });

export const SESSION_MESSAGES = {
  loading: "Loading the session's history...",
  disconnected: 'This editor is not connected to an Agent Hub session.',
  inPlace:
    'This session works directly in the folder, with no branch of its own to compare with a target. Source Control shows the uncommitted changes, and Agent changes shows what each turn edited.',
  notGit: 'This folder is not a git repository, so there is no history to show.',
  noWorktree: 'This session has no worktree to read.',
} as const;

/** Top-level rows: the two sections, or one row saying why there are none. */
export function sessionRoots(state: SessionViewState): SessionNode[] {
  switch (state.kind) {
    case 'loading':
      return [message(SESSION_MESSAGES.loading)];
    case 'disconnected':
      return [message(SESSION_MESSAGES.disconnected)];
    case 'error':
      return [message(state.message)];
    case 'loaded': {
      const { history } = state;
      if (history.kind === 'in-place') return [message(SESSION_MESSAGES.inPlace)];
      if (history.kind === 'not-git') return [message(SESSION_MESSAGES.notGit)];
      if (history.kind === 'no-worktree') return [message(SESSION_MESSAGES.noWorktree)];
      return [
        { kind: 'section', section: 'commits' },
        { kind: 'section', section: 'changes' },
      ];
    }
  }
}

/** The target branch's name, or the merge-base's short sha when the branch is unknown. */
export function targetLabel(changes: ChangesSummary): string {
  return changesBaseLabel(changes) ?? 'the target branch';
}

export function commitsSectionLabel(history: BranchHistory): {
  label: string;
  description: string;
} {
  const n = history.commits.length;
  return { label: 'Commits', description: history.commitsTruncated ? `${n}+` : String(n) };
}

export function changesSectionLabel(history: BranchHistory): {
  label: string;
  description: string;
  tooltip: string;
} {
  const { changes } = history;
  const counts = changeCounts(changes.files);
  const files = `${counts.total}${changes.truncated ? '+' : ''} ${counts.total === 1 ? 'file' : 'files'}`;
  return {
    label: `Changes vs ${targetLabel(changes)}`,
    description: counts.total ? `${files}  +${counts.additions} -${counts.deletions}` : '',
    tooltip: `What the session's commits changed since it branched from ${targetLabel(
      changes,
    )}. Uncommitted edits are not included; Source Control shows them.`,
  };
}

export function commitRows(history: BranchHistory): SessionNode[] {
  if (!history.commits.length) {
    return [message(`No commits since ${targetLabel(history.changes)} yet.`, 'commits')];
  }
  const rows: SessionNode[] = history.commits.map((commit) => ({ kind: 'commit', commit }));
  if (history.commitsTruncated) {
    rows.push(message(`Showing the newest ${history.commits.length} commits.`, 'commits'));
  }
  return rows;
}

/** Files at the repository root first, then one row per folder. */
export function changeRows(history: BranchHistory): SessionNode[] {
  const { changes } = history;
  if (!changes.files.length) {
    return [message(`No committed changes vs ${targetLabel(changes)} yet.`, 'changes')];
  }
  const rows: SessionNode[] = [];
  for (const folder of groupChangesByFolder(changes.files)) {
    if (folder.path === '') {
      for (const file of folder.files) rows.push({ kind: 'changeFile', file });
    } else rows.push({ kind: 'folder', folder });
  }
  if (changes.truncated) {
    rows.push(message(`Showing the first ${changes.files.length} files.`, 'changes'));
  }
  return rows;
}

export function commitFileRows(
  sha: string,
  parentSha: string | null,
  files: ChangeFile[],
  truncated: boolean,
): SessionNode[] {
  if (!files.length) return [message('This commit changed no files.', sha)];
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const rows: SessionNode[] = sorted.map((file) => ({ kind: 'commitFile', sha, parentSha, file }));
  if (truncated) rows.push(message(`Showing the first ${files.length} files.`, sha));
  return rows;
}

/** `5m ago`, from an ISO date; the raw text when it does not parse. */
export function relativeTime(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

export function commitDescription(commit: SessionCommit, now: number): string {
  const when = commit.date ? relativeTime(commit.date, now) : '';
  return when ? `${commit.shortSha}  ${when}` : commit.shortSha;
}

export function commitTooltip(commit: SessionCommit): string {
  const lines = [commit.subject || '(no subject)', '', `${commit.shortSha} by ${commit.author}`];
  const at = Date.parse(commit.date);
  if (!Number.isNaN(at)) lines.push(new Date(at).toLocaleString());
  return lines.join('\n');
}

/** `+3 -1`, nothing for a binary file. */
export function lineCounts(file: ChangeFile): string {
  return file.binary ? 'binary' : `+${file.additions} -${file.deletions}`;
}

/**
 * Next to the file name: the folder when rows are flat (a commit's files),
 * where a rename came from, and the line counts.
 */
export function fileDescription(file: ChangeFile, opts: { showFolder: boolean }): string {
  const parts: string[] = [];
  const dir = dirnameOf(file.path);
  if (opts.showFolder && dir) parts.push(dir);
  if (file.oldPath && file.oldPath !== file.path) parts.push(`from ${basenameOf(file.oldPath)}`);
  parts.push(lineCounts(file));
  return parts.join('  ');
}

export function fileTooltip(file: ChangeFile): string {
  const lines = [`${STATUS_LABEL[file.status]}: ${file.path}`];
  if (file.oldPath) lines.push(`Was ${file.oldPath}`);
  lines.push(file.binary ? 'Binary file' : `+${file.additions} -${file.deletions} lines`);
  return lines.join('\n');
}

export function folderDescription(folder: ChangeFolder): string {
  const n = folder.counts.total;
  return `${n} ${n === 1 ? 'file' : 'files'}  +${folder.counts.additions} -${folder.counts.deletions}`;
}

/** The two sides a click opens, read with git in `root` (see ref-diff.ts). */
export interface SessionDiff {
  root: string;
  path: string;
  oldPath?: string;
  base: string;
  head: string;
}

/** A commit's file: the commit's first parent (the empty tree for a root commit) against the commit. */
export function commitFileDiff(root: string, node: CommitFileNode): SessionDiff {
  return {
    root,
    path: node.file.path,
    ...(node.file.oldPath ? { oldPath: node.file.oldPath } : {}),
    base: node.parentSha ?? EMPTY_TREE_SHA,
    head: node.sha,
  };
}

/**
 * A committed change: the merge-base with the target against the session's
 * latest commit. Null when the session has no commit to show.
 */
export function changeFileDiff(
  root: string,
  changes: ChangesSummary,
  file: ChangeFile,
): SessionDiff | null {
  if (!changes.headSha) return null;
  return {
    root,
    path: file.path,
    ...(file.oldPath ? { oldPath: file.oldPath } : {}),
    base: changes.baseSha ?? EMPTY_TREE_SHA,
    head: changes.headSha,
  };
}

/** Stable id of a row, so expanded commits and folders stay open across a refresh. */
export function nodeId(node: SessionNode): string {
  switch (node.kind) {
    case 'section':
      return `section:${node.section}`;
    case 'commit':
      return `commit:${node.commit.sha}`;
    case 'commitFile':
      return `commit:${node.sha}:${node.file.path}`;
    case 'folder':
      return `folder:${node.folder.path}`;
    case 'changeFile':
      return `change:${node.file.path}`;
    case 'message':
      return `message:${node.scope}:${node.text}`;
  }
}
