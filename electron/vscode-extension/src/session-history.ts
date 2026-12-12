/**
 * The Session view: what the session's branch has committed, which Source
 * Control cannot show because agents commit as they go. Two sections: the
 * commits since the merge-base with the target branch (each expands to its
 * files, a click diffs the file against the commit's parent), and the files
 * those commits changed against the target (a click diffs the merge-base
 * against the latest commit). Uncommitted edits stay in Source Control.
 *
 * Data comes from the session's Hub through main (`sessionHistory`,
 * `sessionCommitFiles`); diffs are read with git in the worktree
 * (ref-diff.ts). Refreshes when a turn ends, when HEAD moves (a commit, a
 * checkout, a reset: the worktree's HEAD reflog changes), and on demand.
 */
import fs from 'fs';
import path from 'path';
import * as vscode from 'vscode';
import type { SessionHistory } from '../../code-mode-editor-protocol.js';
import type { CommitFiles } from '../../../shared/utils/sessionChangesModel.js';
import type { BridgeSend } from './bridge-client.js';
import { gitHeadPath } from './branch.js';
import { openRefDiff } from './ref-diff.js';
import {
  STATUS_LABEL,
  STATUS_LETTER,
  changeFileDiff,
  changeRows,
  changesSectionLabel,
  commitDescription,
  commitFileDiff,
  commitFileRows,
  commitRows,
  commitTooltip,
  commitsSectionLabel,
  fileDescription,
  fileTooltip,
  folderDescription,
  nodeId,
  sessionRoots,
  type SessionDiff,
  type SessionNode,
  type SessionViewState,
} from './session-history-tree.js';

export const SESSION_VIEW_ID = 'agentHub.session';
export const SESSION_COMMANDS = {
  refreshSession: 'agentHub.session.refresh',
  openSessionDiff: 'agentHub.session.openDiff',
} as const;
/** Tree rows carry this scheme so status badges decorate only this view. */
export const SESSION_SCHEME = 'agent-hub-session';
/** Waits for a burst of HEAD writes (a rebase, a commit's several files) to settle. */
const HEAD_SETTLE_MS = 400;

const STATUS_COLORS: Record<string, string> = {
  added: 'gitDecoration.addedResourceForeground',
  copied: 'gitDecoration.addedResourceForeground',
  deleted: 'gitDecoration.deletedResourceForeground',
  renamed: 'gitDecoration.renamedResourceForeground',
};

export interface SessionHistoryView {
  /** Reload now (or once the view is shown, while it is hidden). */
  refresh(): Promise<void>;
  /** A turn finished: its commits may have moved the branch. */
  onTurnEnded(): void;
  /**
   * Show the view without taking keyboard focus, once its first load is in,
   * so the chat composer keeps focus. Falls back to opening the container.
   */
  revealWithoutFocus(): Promise<void>;
}

export interface SessionHistoryDeps {
  send: BridgeSend | null;
  folder: string | undefined;
  /** Tests pass a clock; defaults to `Date.now`. */
  now?: () => number;
  /** Tests open diffs here instead of through git. */
  openDiff?: (diff: SessionDiff) => Promise<void>;
  /** Watches the worktree's HEAD; null skips it (tests). */
  watchHead?: ((folder: string, onMove: () => void) => vscode.Disposable) | null;
}

/** Calls `onMove` when the worktree's HEAD or its reflog is written. Polls their stat. */
export function watchHeadMoves(folder: string, onMove: () => void): vscode.Disposable {
  const head = gitHeadPath(folder);
  if (!head) return { dispose: () => {} };
  const files = [head, path.join(path.dirname(head), 'logs', 'HEAD')];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listener = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onMove();
    }, HEAD_SETTLE_MS);
  };
  for (const file of files) fs.watchFile(file, { interval: 2_000, persistent: false }, listener);
  return {
    dispose: () => {
      if (timer) clearTimeout(timer);
      for (const file of files) fs.unwatchFile(file, listener);
    },
  };
}

export function registerSessionHistory(
  context: vscode.ExtensionContext,
  deps: SessionHistoryDeps,
): SessionHistoryView {
  const { send, folder } = deps;
  const now = deps.now ?? Date.now;
  const openDiff =
    deps.openDiff ??
    ((diff: SessionDiff) => openRefDiff({ ...diff, type: 'openDiff', id: 'session-view' }));

  let state: SessionViewState = send && folder ? { kind: 'loading' } : { kind: 'disconnected' };
  // The same row objects until the state changes: reveal finds rows by identity.
  let roots = sessionRoots(state);
  let seq = 0;
  let stale = true;
  let firstLoad: Promise<void> | null = null;
  // A commit never changes, so its files are kept for as long as the session lists it.
  const commitFiles = new Map<string, CommitFiles>();

  const changed = new vscode.EventEmitter<SessionNode | undefined>();
  const decorationsChanged = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();

  const branchHistory = (): Extract<SessionHistory, { kind: 'branch' }> | null =>
    state.kind === 'loaded' && state.history.kind === 'branch' ? state.history : null;

  function fileUri(file: { path: string; status: string }, scope: string): vscode.Uri {
    return vscode.Uri.from({
      scheme: SESSION_SCHEME,
      path: `/${file.path}`,
      query: new URLSearchParams({ status: file.status, scope }).toString(),
    });
  }

  async function loadCommitFiles(sha: string, parentScope: string): Promise<SessionNode[]> {
    const cached = commitFiles.get(sha);
    const files =
      cached ??
      (await (async () => {
        if (!send) return null;
        const reply = await send({ type: 'sessionCommitFiles', sha });
        if (!reply.ok || !reply.commitFiles) {
          return { error: reply.ok ? 'The Hub sent no files for this commit.' : reply.message };
        }
        commitFiles.set(sha, reply.commitFiles);
        return reply.commitFiles;
      })());
    if (!files) return [];
    if ('error' in files) return [{ kind: 'message', text: files.error, scope: parentScope }];
    return commitFileRows(files.sha, files.parentSha, files.files, files.truncated);
  }

  const provider: vscode.TreeDataProvider<SessionNode> = {
    onDidChangeTreeData: changed.event,
    getChildren: async (node) => {
      if (!node) return roots;
      const history = branchHistory();
      if (node.kind === 'section') {
        if (!history) return [];
        return node.section === 'commits' ? commitRows(history) : changeRows(history);
      }
      if (node.kind === 'commit') return loadCommitFiles(node.commit.sha, node.commit.sha);
      if (node.kind === 'folder') {
        return node.folder.files.map((file) => ({ kind: 'changeFile', file }) as SessionNode);
      }
      return [];
    },
    // Only top-level rows are ever revealed.
    getParent: () => undefined,
    getTreeItem: (node) => {
      const Collapsed = vscode.TreeItemCollapsibleState.Collapsed;
      const Expanded = vscode.TreeItemCollapsibleState.Expanded;
      const None = vscode.TreeItemCollapsibleState.None;
      const history = branchHistory();
      let item: vscode.TreeItem;
      switch (node.kind) {
        case 'message':
          item = new vscode.TreeItem(node.text, None);
          item.tooltip = node.text;
          break;
        case 'section': {
          if (node.section === 'commits') {
            const { label, description } = history
              ? commitsSectionLabel(history)
              : { label: 'Commits', description: '' };
            item = new vscode.TreeItem(label, Expanded);
            item.description = description;
            item.iconPath = new vscode.ThemeIcon('git-commit');
            item.tooltip = "The session's commits since it branched, newest first.";
          } else {
            const labels = history ? changesSectionLabel(history) : null;
            item = new vscode.TreeItem(labels?.label ?? 'Changes', Expanded);
            item.description = labels?.description ?? '';
            item.tooltip = labels?.tooltip;
            item.iconPath = new vscode.ThemeIcon('git-compare');
          }
          break;
        }
        case 'commit':
          item = new vscode.TreeItem(node.commit.subject || '(no subject)', Collapsed);
          item.description = commitDescription(node.commit, now());
          item.tooltip = commitTooltip(node.commit);
          item.iconPath = new vscode.ThemeIcon('git-commit');
          break;
        case 'folder':
          item = new vscode.TreeItem(node.folder.path, Expanded);
          item.description = folderDescription(node.folder);
          item.iconPath = vscode.ThemeIcon.Folder;
          break;
        case 'commitFile':
        case 'changeFile': {
          const { file } = node;
          item = new vscode.TreeItem(path.posix.basename(file.path), None);
          item.resourceUri = fileUri(file, node.kind === 'commitFile' ? node.sha : 'changes');
          item.description = fileDescription(file, { showFolder: node.kind === 'commitFile' });
          item.tooltip = fileTooltip(file);
          item.contextValue = 'agentHubSessionFile';
          item.command = {
            command: SESSION_COMMANDS.openSessionDiff,
            title: 'Open changes',
            arguments: [node],
          };
          break;
        }
      }
      item.id = nodeId(node);
      return item;
    },
  };

  const view = vscode.window.createTreeView(SESSION_VIEW_ID, {
    treeDataProvider: provider,
    showCollapseAll: true,
  });

  function render(): void {
    roots = sessionRoots(state);
    const history = branchHistory();
    view.description = history ? (history.changes.branch ?? undefined) : undefined;
    changed.fire(undefined);
    decorationsChanged.fire(undefined);
  }

  async function load(): Promise<void> {
    if (!send || !folder) {
      state = { kind: 'disconnected' };
      render();
      return;
    }
    stale = false;
    const ticket = ++seq;
    const reply = await send({ type: 'sessionHistory' });
    if (ticket !== seq) return;
    if (!reply.ok) state = { kind: 'error', message: reply.message };
    else if (!reply.history) state = { kind: 'error', message: 'The Hub sent no history.' };
    else {
      state = { kind: 'loaded', history: reply.history };
      if (reply.history.kind === 'branch') {
        const listed = new Set(reply.history.commits.map((c) => c.sha));
        for (const sha of commitFiles.keys()) if (!listed.has(sha)) commitFiles.delete(sha);
      }
    }
    render();
  }

  /** Loads now while the view is shown; while hidden, on the next show. */
  function refresh(): Promise<void> {
    if (!view.visible && firstLoad) {
      stale = true;
      return Promise.resolve();
    }
    return load();
  }

  async function open(node: SessionNode | undefined): Promise<void> {
    if (!node || !folder) return;
    if (node.kind === 'commitFile') return openDiff(commitFileDiff(folder, node));
    if (node.kind !== 'changeFile') return;
    const history = branchHistory();
    const diff = history ? changeFileDiff(folder, history.changes, node.file) : null;
    if (!diff) {
      void vscode.window.showInformationMessage('Agent Hub: the session has no commit to compare.');
      return;
    }
    return openDiff(diff);
  }

  const headWatch =
    folder && send && deps.watchHead !== null
      ? (deps.watchHead ?? watchHeadMoves)(folder, () => void refresh())
      : null;

  context.subscriptions.push(
    view,
    changed,
    decorationsChanged,
    vscode.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: decorationsChanged.event,
      provideFileDecoration(uri) {
        if (uri.scheme !== SESSION_SCHEME) return undefined;
        const status = new URLSearchParams(uri.query).get('status') as keyof typeof STATUS_LETTER;
        if (!status || !(status in STATUS_LETTER)) return undefined;
        const color = STATUS_COLORS[status] ?? 'gitDecoration.modifiedResourceForeground';
        return new vscode.FileDecoration(
          STATUS_LETTER[status],
          STATUS_LABEL[status],
          new vscode.ThemeColor(color),
        );
      },
    }),
    view.onDidChangeVisibility((e) => {
      if (e.visible && stale) void load();
    }),
    vscode.commands.registerCommand(SESSION_COMMANDS.refreshSession, () => load()),
    vscode.commands.registerCommand(SESSION_COMMANDS.openSessionDiff, (node?: SessionNode) =>
      open(node),
    ),
    { dispose: () => headWatch?.dispose() },
  );

  firstLoad = load();

  return {
    refresh,
    onTurnEnded: () => void refresh(),
    async revealWithoutFocus() {
      await firstLoad;
      const [first] = roots;
      try {
        if (!first) throw new Error('nothing to reveal');
        await view.reveal(first, { focus: false, select: false });
      } catch {
        await vscode.commands.executeCommand(`workbench.view.extension.agentHub`);
      }
    },
  };
}
