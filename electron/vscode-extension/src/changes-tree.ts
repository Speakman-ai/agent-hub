/**
 * Pure helpers for the Agent changes view: grouping a turn's files by
 * folder, the labels each row shows, and the URIs the diff editor reads.
 */
import {
  headMoveHidesFiles,
  type TurnChangeStatus,
  type TurnChangesSummary,
  type TurnFileChange,
  type TurnHead,
  type TurnHeadMove,
} from '../../code-mode-editor-protocol.js';

/** Turn-start content, served by the extension's content provider. */
export const TURN_SCHEME = 'agent-hub-turn';
/** The file as it is on disk, to compare with unsaved edits. */
export const DISK_SCHEME = 'agent-hub-disk';
/** Tree rows carry this scheme so status badges decorate only the view, not the explorer. */
export const CHANGE_SCHEME = 'agent-hub-change';

export const STATUS_LETTER: Record<TurnChangeStatus, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
};

export const STATUS_LABEL: Record<TurnChangeStatus, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Deleted',
  renamed: 'Renamed',
};

export interface FolderNode {
  kind: 'folder';
  /** Worktree-relative folder, `/`-separated. */
  path: string;
  files: FileNode[];
}

export interface FileNode {
  kind: 'file';
  turnId: string;
  change: TurnFileChange;
}

export type ChangeNode = FolderNode | FileNode;

function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

export function basename(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

/**
 * Top-level rows: files at the worktree root first, then one row per folder
 * that has changed files, holding them. Both sorted by path.
 */
export function buildChangeTree(turn: TurnChangesSummary): ChangeNode[] {
  const folders = new Map<string, FolderNode>();
  const rootFiles: FileNode[] = [];
  const sorted = [...turn.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const change of sorted) {
    const node: FileNode = { kind: 'file', turnId: turn.turnId, change };
    const dir = dirname(change.path);
    if (!dir) {
      rootFiles.push(node);
      continue;
    }
    const folder = folders.get(dir) ?? { kind: 'folder', path: dir, files: [] };
    folder.files.push(node);
    folders.set(dir, folder);
  }
  const folderNodes = [...folders.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  return [...rootFiles, ...folderNodes];
}

/** `+3 -1`, or nothing for a binary file. */
export function lineCounts(change: TurnFileChange): string {
  if (change.additions === null || change.deletions === null) return '';
  return `+${change.additions} -${change.deletions}`;
}

/** Hunks of a file to review: still pending, and all the file has now. */
export interface HunkCount {
  pending: number;
  total: number;
}

/** `3 hunks pending`. */
export function pendingHunksText(pending: number): string {
  return `${pending} ${pending === 1 ? 'hunk' : 'hunks'} pending`;
}

export function fileDescription(
  change: TurnFileChange,
  flags: { dirty: boolean; discarded: boolean; review?: HunkCount | null },
): string {
  const parts: string[] = [];
  if (flags.discarded) parts.push('discarded');
  else {
    if (change.status === 'renamed' && change.oldPath) parts.push(`from ${change.oldPath}`);
    const counts = lineCounts(change);
    if (counts) parts.push(counts);
    if (flags.review) {
      parts.push(flags.review.pending ? pendingHunksText(flags.review.pending) : 'reviewed');
    }
  }
  if (flags.dirty) parts.push('unsaved edits');
  return parts.join('  ');
}

export function fileTooltip(change: TurnFileChange, flags: { dirty: boolean }): string {
  const lines = [`${STATUS_LABEL[change.status]} during the turn: ${change.path}`];
  if (change.oldPath) lines.push(`Was ${change.oldPath}`);
  const counts = lineCounts(change);
  if (counts) lines.push(`${counts} lines`);
  if (flags.dirty) {
    lines.push(
      'You have unsaved edits in this file. Opening it compares them with the version on disk.',
    );
  }
  return lines.join('\n');
}

/** `3 files changed`, for the view badge and the status bar. */
export function changedFilesText(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'} changed during the last turn`;
}

/** Short label for a turn in the picker, in the user's local time. */
export function turnLabel(turn: TurnChangesSummary, index: number): string {
  const at = new Date(turn.finishedAt);
  const time = Number.isNaN(at.getTime())
    ? turn.finishedAt
    : at.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
  return index === 0 ? `Last turn, finished ${time}` : `Turn finished ${time}`;
}

/** `main`, or `abc1234` for a detached HEAD, or `an unborn branch`. */
export function headLabel(head: TurnHead): string {
  if (head.branch) return head.branch;
  return head.sha ? head.sha.slice(0, 7) : 'no commit';
}

/** What the move was, and for one that hides files, why. */
export function headMoveText(move: TurnHeadMove): string {
  const from = headLabel(move.from);
  const to = headLabel(move.to);
  if (!headMoveHidesFiles(move)) {
    return `This turn switched from ${from} to ${to} at the same commit. The files below are its edits.`;
  }
  const what =
    move.from.branch && move.from.branch === move.to.branch
      ? `${from} moved from ${move.from.sha?.slice(0, 7) ?? 'no commit'} to ${
          move.to.sha?.slice(0, 7) ?? 'no commit'
        } (a reset or rebase)`
      : `switched from ${from} to ${to}`;
  return `This turn ${what}, so its file changes cannot be told apart from the difference between the two commits. Source Control shows the uncommitted changes.`;
}

export function turnDetail(turn: TurnChangesSummary): string {
  const move = turn.headMove;
  if (move && headMoveHidesFiles(move)) {
    return move.from.branch && move.from.branch === move.to.branch
      ? `Moved ${headLabel(move.from)}`
      : `Switched ${headLabel(move.from)} to ${headLabel(move.to)}`;
  }
  const n = turn.files.length;
  const more = turn.truncated ? '+' : '';
  const files = n ? `${n}${more} ${n === 1 ? 'file' : 'files'} changed` : 'No files changed';
  return move
    ? `Switched ${headLabel(move.from)} to ${headLabel(move.to)}, ${files.toLowerCase()}`
    : files;
}

/** Query string for a turn-content URI: which turn, and the path to read. */
export function turnQuery(turnId: string, path: string | null): string {
  const params = new URLSearchParams({ turn: turnId });
  if (path === null) params.set('empty', '1');
  else params.set('path', path);
  return params.toString();
}

export function parseTurnQuery(query: string): { turnId: string; path: string | null } | null {
  const params = new URLSearchParams(query);
  const turnId = params.get('turn');
  if (!turnId) return null;
  if (params.get('empty') === '1') return { turnId, path: null };
  const path = params.get('path');
  return path ? { turnId, path } : null;
}
