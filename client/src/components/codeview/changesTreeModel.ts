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
import {
  STATUS_LETTER,
  STATUS_LABEL,
  changeCounts,
  dirnameOf,
  basenameOf,
  groupChangesByFolder,
  changesBaseLabel,
  EMPTY_TREE_SHA,
  type ChangeStatus,
  type ChangeFile,
  type ChangesSummary,
  type SessionCommit,
  type CommitFiles,
  type StatusLetter,
  type ChangeCounts,
  type ChangeFolder,
} from '@shared/utils/sessionChangesModel';

export {
  STATUS_LETTER,
  STATUS_LABEL,
  changeCounts,
  dirnameOf,
  basenameOf,
  groupChangesByFolder,
  changesBaseLabel,
  EMPTY_TREE_SHA,
};
export type {
  ChangeStatus,
  ChangeFile,
  ChangesSummary,
  SessionCommit,
  CommitFiles,
  StatusLetter,
  ChangeCounts,
  ChangeFolder,
};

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
