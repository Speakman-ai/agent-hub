/**
 * Answers the desktop app's `unsavedQuery`: which files in this editor have
 * unsaved edits, after saving them all when asked. The app asks before it
 * restarts to install an update, so nothing is lost.
 */
import path from 'path';
import * as vscode from 'vscode';
import { UNSAVED_FILES_MAX, type UnsavedQuery } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { worktreeRelative } from './selection.js';

/** Notebook cells are text documents too; their notebook is reported instead. */
const NOTEBOOK_CELL_SCHEME = 'vscode-notebook-cell';

/**
 * Unsaved documents by name: worktree-relative when inside the folder, else
 * the file name. Pass text documents and notebooks together: a notebook edit
 * such as deleting a cell leaves only the notebook dirty.
 */
export function unsavedFileNames(
  docs: readonly {
    isDirty: boolean;
    isUntitled?: boolean;
    uri: { fsPath: string; scheme: string };
  }[],
  folder: string | undefined,
): string[] {
  const names: string[] = [];
  for (const doc of docs) {
    if (!doc.isDirty || doc.uri.scheme === NOTEBOOK_CELL_SCHEME) continue;
    const fsPath = doc.uri.fsPath;
    const rel = folder && doc.uri.scheme === 'file' ? worktreeRelative(folder, fsPath) : null;
    const name = rel ?? (path.basename(fsPath) || 'Untitled');
    if (names.includes(name)) continue;
    names.push(name);
    if (names.length >= UNSAVED_FILES_MAX) break;
  }
  return names;
}

/**
 * Dirty editor tabs that point at a file. Custom editors (an image or binary
 * editor from an extension) keep their own document, which is neither a text
 * document nor a notebook, so their tab is the only place their unsaved state
 * shows. Text and notebook tabs repeat documents already listed; names are
 * deduplicated.
 */
export function dirtyTabDocuments(): { isDirty: boolean; uri: vscode.Uri }[] {
  const out: { isDirty: boolean; uri: vscode.Uri }[] = [];
  for (const group of vscode.window.tabGroups?.all ?? []) {
    for (const tab of group.tabs as readonly { isDirty?: boolean; input: unknown }[]) {
      if (!tab.isDirty) continue;
      const uri = (tab.input as { uri?: unknown } | null)?.uri;
      if (uri instanceof vscode.Uri) out.push({ isDirty: true, uri });
    }
  }
  return out;
}

export function registerUnsavedFiles(deps: {
  send: BridgeSend | null;
  folder: string | undefined;
}): { onQuery(query: UnsavedQuery): Promise<void> } {
  return {
    async onQuery(query) {
      if (!deps.send) return;
      if (query.save) {
        try {
          // Untitled files need a Save As dialog: only when the person is
          // there to answer it (closing a window or quitting). Otherwise, and
          // when they cancel a dialog, they are reported as unsaved below.
          await vscode.workspace.saveAll(query.untitled === true);
        } catch {
          // Whatever stayed unsaved is reported.
        }
      }
      const files = unsavedFileNames(
        [
          ...vscode.workspace.notebookDocuments,
          ...vscode.workspace.textDocuments,
          ...dirtyTabDocuments(),
        ],
        deps.folder,
      );
      try {
        await deps.send({ type: 'unsavedAnswer', answer: { queryId: query.queryId, files } });
      } catch {
        // Main times the query out and says it could not check this editor.
      }
    },
  };
}
