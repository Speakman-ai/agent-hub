/**
 * The Agent changes view: files the worktree changed during the last turn
 * (or an earlier one picked from the history), each opening as a diff of
 * its turn-start content against the file now.
 *
 * Unsaved edits are never overwritten from here. VS Code already reloads a
 * clean editor when the agent writes its file and raises a conflict on save
 * for a dirty one; this view marks dirty files the turn changed, opens them
 * as a compare of the unsaved buffer with the agent's version on disk, and
 * refuses to discard a file while it has unsaved edits.
 */
import path from 'path';
import * as vscode from 'vscode';
import {
  headMoveHidesFiles,
  MAX_DIFF_BYTES,
  SHOW_AGENT_CHANGES,
  type TurnChangesSummary,
  type TurnFileChange,
  type TurnFileContent,
} from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import {
  basename,
  buildChangeTree,
  headMoveText,
  CHANGE_SCHEME,
  changedFilesText,
  DISK_SCHEME,
  fileDescription,
  fileTooltip,
  parseTurnQuery,
  pendingHunksText,
  STATUS_LETTER,
  TURN_SCHEME,
  turnDetail,
  turnLabel,
  turnQuery,
  type ChangeNode,
  type FileNode,
  type HunkCount,
} from './changes-tree.js';

export const CHANGES_VIEW_ID = 'agentHub.changes';

export const CHANGES_COMMANDS = {
  show: SHOW_AGENT_CHANGES,
  pickTurn: 'agentHub.pickTurn',
  refresh: 'agentHub.refreshChanges',
  open: 'agentHub.openChange',
  discard: 'agentHub.discardChange',
  initRepo: 'agentHub.initRepository',
} as const;

/** Context key the view's welcome text switches on. */
export const CHANGES_STATE_KEY = 'agentHub.changesState';
/** Context key: the view shows the newest turn, whose rows can be reviewed. */
export const CHANGES_LATEST_KEY = 'agentHub.changesShowLatest';
export type ChangesState = 'disconnected' | 'notGit' | 'noTurns' | 'switched' | 'empty' | 'files';

/** A changed file as it is on disk now. */
type CurrentFile = { path: string; abs: string; size: number };

/** Turns the history keeps in memory. */
const MAX_TURNS = 10;

const STATUS_COLOR: Record<string, string> = {
  A: 'gitDecoration.addedResourceForeground',
  M: 'gitDecoration.modifiedResourceForeground',
  D: 'gitDecoration.deletedResourceForeground',
  R: 'gitDecoration.renamedResourceForeground',
};

export interface AgentChanges {
  /** A turn finished; show it as the latest. */
  onTurnChanges(turn: TurnChangesSummary): void;
  /** A turn's snapshot was dropped; stop showing it. */
  onTurnRemoved(turnId: string): void;
  /** Reload the history from main. */
  refresh(): Promise<void>;
  /** Exposed for tests. */
  roots(): ChangeNode[];
  isDirty(relPath: string): boolean;
  current(): TurnChangesSummary | null;
  /** The turns the history holds, newest first. */
  list(): TurnChangesSummary[];
  /** The newest turn, whichever one the view shows. */
  latest(): TurnChangesSummary | null;
  /** The turn list or the view changed. */
  onDidChange: vscode.Event<void>;
  /** A file row of the view was opened. */
  onDidOpenFile: vscode.Event<FileNode>;
  /** A file's changes were discarded on disk. */
  onDidDiscard: vscode.Event<FileNode>;
  /** Where per-file hunk counts come from, for the latest turn's rows and the badge. */
  setReviewCounts(source: ReviewCounts): void;
  /** Redraw rows and badge after review counts changed. */
  redrawCounts(): void;
}

/** Hunks of a latest-turn file still to review, or null when not computed. */
export type ReviewCounts = (turnId: string, relPath: string) => HunkCount | null;

export function registerAgentChanges(
  context: vscode.ExtensionContext,
  send: BridgeSend | null,
  folder: string | undefined,
): AgentChanges {
  let turns: TurnChangesSummary[] = [];
  let selected: string | null = null;
  /** Main said the folder is not a git repository; turns cannot be tracked until it is. */
  let notGit = false;
  const discarded = new Set<string>();
  const turnContent = new Map<string, string>();
  const changed = new vscode.EventEmitter<ChangeNode | undefined>();
  const decorationsChanged = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  const didChange = new vscode.EventEmitter<void>();
  const didOpenFile = new vscode.EventEmitter<FileNode>();
  const didDiscard = new vscode.EventEmitter<FileNode>();
  let reviewCounts: ReviewCounts = () => null;
  /** Counts only describe the newest turn: hunks are reviewed against its start. */
  const countsFor = (turnId: string, relPath: string): HunkCount | null =>
    turnId === turns[0]?.turnId ? reviewCounts(turnId, relPath) : null;

  const current = (): TurnChangesSummary | null =>
    turns.find((t) => t.turnId === selected) ?? turns[0] ?? null;

  const absolute = (relPath: string): string | null =>
    folder ? path.join(folder, ...relPath.split('/')) : null;

  function dirtyDocument(relPath: string): vscode.TextDocument | undefined {
    const abs = absolute(relPath);
    if (!abs) return undefined;
    return vscode.workspace.textDocuments.find(
      (d) => d.isDirty && d.uri.scheme === 'file' && path.resolve(d.uri.fsPath) === abs,
    );
  }

  const isDirty = (relPath: string) => !!dirtyDocument(relPath);
  /**
   * The path of an unsaved buffer the change touches: its own path, or for a
   * rename the old one, whose buffer the agent's rename left behind.
   */
  const dirtyPathOf = (change: TurnFileChange): string | null =>
    [change.path, ...(change.oldPath ? [change.oldPath] : [])].find(isDirty) ?? null;
  const discardKey = (turnId: string, relPath: string) => `${turnId}\n${relPath}`;

  const provider: vscode.TreeDataProvider<ChangeNode> = {
    onDidChangeTreeData: changed.event,
    getChildren: (node) => {
      if (node) return node.kind === 'folder' ? node.files : [];
      const turn = current();
      return turn ? buildChangeTree(turn) : [];
    },
    getTreeItem: (node) => {
      if (node.kind === 'folder') {
        const item = new vscode.TreeItem(node.path, vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = vscode.ThemeIcon.Folder;
        item.contextValue = 'agentHubFolder';
        item.id = `${node.files[0]?.turnId ?? ''}:dir:${node.path}`;
        return item;
      }
      const { change, turnId } = node;
      const dirty = !!dirtyPathOf(change);
      const wasDiscarded = discarded.has(discardKey(turnId, change.path));
      const item = new vscode.TreeItem(basename(change.path), vscode.TreeItemCollapsibleState.None);
      item.id = `${turnId}:file:${change.path}`;
      // A custom scheme keeps the file-type icon and lets only this view show the status badge.
      item.resourceUri = vscode.Uri.from({
        scheme: CHANGE_SCHEME,
        path: `/${change.path}`,
        query: `status=${STATUS_LETTER[change.status]}`,
      });
      const review = countsFor(turnId, change.path);
      item.description = fileDescription(change, { dirty, discarded: wasDiscarded, review });
      item.tooltip = fileTooltip(change, { dirty });
      if (dirty) item.iconPath = new vscode.ThemeIcon('warning');
      item.contextValue = wasDiscarded
        ? 'agentHubChangeDiscarded'
        : dirty
          ? 'agentHubChangeDirty'
          : 'agentHubChange';
      item.command = { command: CHANGES_COMMANDS.open, title: 'Open changes', arguments: [node] };
      return item;
    },
  };

  const view = vscode.window.createTreeView(CHANGES_VIEW_ID, {
    treeDataProvider: provider,
    showCollapseAll: true,
  });
  const statusItem = vscode.window.createStatusBarItem(
    'agentHub.changes',
    vscode.StatusBarAlignment.Left,
    99,
  );
  statusItem.name = 'Agent Hub changes';
  statusItem.command = CHANGES_COMMANDS.show;

  function render(): void {
    const turn = current();
    const state: ChangesState = !send
      ? 'disconnected'
      : notGit
        ? 'notGit'
        : !turn
          ? 'noTurns'
          : turn.headMove && headMoveHidesFiles(turn.headMove)
            ? 'switched'
            : turn.files.length
              ? 'files'
              : 'empty';
    void vscode.commands.executeCommand('setContext', CHANGES_STATE_KEY, state);
    // Welcome content is static, so the branch names go in the view's message.
    view.message = turn?.headMove ? headMoveText(turn.headMove) : undefined;
    const latest = turns[0];
    // Review actions on rows apply to the newest turn only.
    void vscode.commands.executeCommand(
      'setContext',
      CHANGES_LATEST_KEY,
      !!turn && turn === latest,
    );
    view.title = turn && turn !== latest ? 'Agent changes (earlier turn)' : 'Agent changes';
    view.description = turn ? turnDetail(turn) : undefined;
    const count = latest?.files.length ?? 0;
    view.badge = viewBadge(latest, count);
    if (count) {
      statusItem.text = `$(diff) ${count}`;
      statusItem.tooltip = `${changedFilesText(count)}. Click to review.`;
      statusItem.show();
    } else statusItem.hide();
    dirtyMark = dirtySignature();
    changed.fire(undefined);
    decorationsChanged.fire(undefined);
    didChange.fire();
  }

  /**
   * Pending hunks once any file of the latest turn has been counted, nothing
   * when every counted item is reviewed, else the changed-file count.
   */
  function viewBadge(
    latest: TurnChangesSummary | undefined,
    count: number,
  ): vscode.ViewBadge | undefined {
    if (!latest || !count) return undefined;
    let pending = 0;
    let counted = 0;
    for (const f of latest.files) {
      const c = countsFor(latest.turnId, f.path);
      if (!c) continue;
      counted++;
      pending += c.pending;
    }
    if (counted && !pending) return undefined;
    if (pending) {
      return {
        value: pending,
        tooltip: `${pendingHunksText(pending)} in ${counted} ${counted === 1 ? 'file' : 'files'}; ${changedFilesText(count)}`,
      };
    }
    return { value: count, tooltip: changedFilesText(count) };
  }

  function redrawCounts(): void {
    const latest = turns[0];
    view.badge = viewBadge(latest, latest?.files.length ?? 0);
    changed.fire(undefined);
  }

  // Main's list of turns is the truth; the local list is that answer plus the
  // pushes and removals that came after it. Every change gets a sequence
  // number, so a turns answer that was requested earlier keeps only what
  // happened after its request: turns pushed since are added, turns removed
  // since stay removed, and anything else main no longer lists is dropped.
  let seq = 0;
  const pushedAt = new Map<string, number>();
  const removedAt = new Map<string, number>();
  /** Sequence number at which the newest applied turns request was sent. */
  let appliedFrom = -1;

  const newestFirst = (a: TurnChangesSummary, b: TurnChangesSummary) =>
    a.finishedAt < b.finishedAt ? 1 : a.finishedAt > b.finishedAt ? -1 : 0;

  function addTurn(turn: TurnChangesSummary): void {
    seq++;
    pushedAt.set(turn.turnId, seq);
    removedAt.delete(turn.turnId);
    turns = [turn, ...turns.filter((t) => t.turnId !== turn.turnId)].slice(0, MAX_TURNS);
  }

  function removeTurn(turnId: string): void {
    seq++;
    removedAt.set(turnId, seq);
    pushedAt.delete(turnId);
    turns = turns.filter((t) => t.turnId !== turnId);
    if (selected === turnId) selected = null;
  }

  async function refresh(): Promise<void> {
    if (!send) return render();
    // Each request takes its own number, so two refreshes out at once are ordered.
    const sentAt = ++seq;
    const reply = await send({ type: 'turns' });
    if (sentAt >= appliedFrom) {
      if (!reply.ok && reply.error === 'not-git') notGit = true;
      else if (reply.ok) notGit = false;
    }
    // An answer to an older request than one already applied knows less.
    if (reply.ok && reply.turns && sentAt >= appliedFrom) {
      appliedFrom = sentAt;
      const after = (at: number | undefined) => at !== undefined && at > sentAt;
      const listed = reply.turns.filter((t) => !after(removedAt.get(t.turnId)));
      const known = new Set(listed.map((t) => t.turnId));
      const pushedSince = turns.filter(
        (t) => !known.has(t.turnId) && after(pushedAt.get(t.turnId)),
      );
      turns = [...listed, ...pushedSince].sort(newestFirst).slice(0, MAX_TURNS);
      if (selected && !turns.some((t) => t.turnId === selected)) selected = null;
      // Marks older than this answer are settled by it.
      for (const marks of [pushedAt, removedAt]) {
        for (const [id, at] of marks) if (at <= sentAt) marks.delete(id);
      }
    }
    render();
  }

  async function fetchTurnFile(turnId: string, relPath: string): Promise<TurnFileContent | null> {
    if (!send) return null;
    const reply = await send({ type: 'turnFile', turnId, path: relPath });
    if (!reply.ok) {
      void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
      return null;
    }
    return reply.file ?? null;
  }

  function turnUri(turnId: string, relPath: string | null, shown: string): vscode.Uri {
    return vscode.Uri.from({
      scheme: TURN_SCHEME,
      path: `/${shown}`,
      query: turnQuery(turnId, relPath),
    });
  }

  /**
   * A NUL byte near the start, the same test git uses for turn-start content.
   * Call only after the size check: the read loads the whole file.
   */
  async function isBinaryOnDisk(abs: string): Promise<boolean> {
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(abs));
      return bytes.subarray(0, 8000).includes(0);
    } catch {
      return false;
    }
  }

  /** What the diff shows, from whether the file existed at turn start and exists now. */
  function diffLabel(existedAtStart: boolean, existsNow: boolean): string {
    if (!existedAtStart && existsNow) return 'added since the turn started';
    if (existedAtStart && !existsNow) return 'deleted since the turn started';
    return 'turn start ↔ now';
  }

  /** The reason a file opens as a notice instead of a diff, or null. */
  function notDiffable(content: TurnFileContent, relPath: string): string | null {
    if (content.kind === 'binary') return `${relPath} is a binary file, so there is no text diff.`;
    if (content.kind === 'tooLarge') {
      return `${relPath} was too large to diff at the start of the turn.`;
    }
    return null;
  }

  async function currentSize(relPath: string): Promise<number | null> {
    const abs = absolute(relPath);
    if (!abs) return null;
    try {
      return (await vscode.workspace.fs.stat(vscode.Uri.file(abs))).size;
    } catch {
      return null;
    }
  }

  /** The unsaved buffer next to the agent's version on disk. */
  // VS Code keeps a virtual document open under its URI and never asks the
  // provider again, so each compare reads the disk afresh under a new URI.
  let diskVersion = 0;

  /** Why the file on disk now opens as a notice instead of a diff, or null. */
  async function notDiffableNow(now: CurrentFile | null): Promise<string | null> {
    if (!now) return null;
    // Size first, so a huge file is never read just to find out it is huge.
    if (now.size > MAX_DIFF_BYTES) return `${now.path} is too large to diff.`;
    if (await isBinaryOnDisk(now.abs)) {
      return `${now.path} is a binary file, so there is no text diff.`;
    }
    return null;
  }

  async function showNotice(notice: string, now: CurrentFile | null): Promise<void> {
    const open = 'Open file';
    const pick = await vscode.window.showInformationMessage(notice, ...(now ? [open] : []));
    if (pick === open && now) await vscode.window.showTextDocument(vscode.Uri.file(now.abs));
  }

  /** The agent's version on disk (`now`, or `diskPath` when gone) against the unsaved buffer at `dirtyPath`. */
  async function compareWithDisk(
    now: CurrentFile | null,
    diskPath: string,
    dirtyPath: string,
  ): Promise<void> {
    // The buffer is left as it is either way: no reload, revert or save.
    const notice = await notDiffableNow(now);
    if (notice) return showNotice(notice, now);
    const abs = absolute(dirtyPath)!;
    const disk = vscode.Uri.from({
      scheme: DISK_SCHEME,
      path: `/${diskPath}`,
      query: `v=${++diskVersion}`,
    });
    const what =
      diskPath === dirtyPath
        ? basename(diskPath)
        : `${basename(dirtyPath)} → ${basename(diskPath)}`;
    await vscode.commands.executeCommand(
      'vscode.diff',
      disk,
      vscode.Uri.file(abs),
      `${what} (agent's version on disk ↔ your unsaved edits)`,
    );
  }

  /**
   * Where the changed file is on disk now: its path, or for a rename the old
   * path when the rename was undone; null when neither exists.
   */
  async function currentFile(change: TurnFileChange): Promise<CurrentFile | null> {
    for (const p of [change.path, ...(change.oldPath ? [change.oldPath] : [])]) {
      const size = await currentSize(p);
      if (size !== null) return { path: p, abs: absolute(p)!, size };
    }
    return null;
  }

  async function openChange(node: FileNode): Promise<void> {
    didOpenFile.fire(node);
    const { change, turnId } = node;
    const abs = absolute(change.path);
    if (!abs) return;
    const dirtyPath = dirtyPathOf(change);
    if (dirtyPath) {
      const compare = "Compare with the agent's version";
      const message =
        dirtyPath === change.path
          ? `${change.path} has unsaved edits, and the agent changed it on disk.`
          : `${dirtyPath} has unsaved edits, and the agent renamed it to ${change.path}.`;
      const pick = await vscode.window.showWarningMessage(
        `${message} Your edits are kept; compare them with the agent's version before saving.`,
        compare,
        'Show turn changes',
      );
      if (pick === compare) {
        const now = await currentFile(change);
        return compareWithDisk(now, now?.path ?? change.path, dirtyPath);
      }
      if (pick !== 'Show turn changes') return;
    }
    // The row records what the turn did; the diff shows what is there now. A
    // discard, a later turn or the user may have brought a file back or
    // removed it since, so the right side comes from the disk, not the status.
    const startPath = change.oldPath ?? change.path;
    const before = await fetchTurnFile(turnId, startPath);
    if (!before) return;
    const now = await currentFile(change);
    // Both sides decide: a file can turn binary during the turn, or be added as one.
    const notice = notDiffable(before, startPath) ?? (await notDiffableNow(now));
    if (notice) return showNotice(notice, now);
    const left = turnUri(turnId, before.kind === 'text' ? startPath : null, startPath);
    if (before.kind === 'text') turnContent.set(left.toString(), before.text);
    const right = now ? vscode.Uri.file(now.abs) : turnUri(turnId, null, change.path);
    const what = diffLabel(before.kind !== 'absent', now !== null);
    await vscode.commands.executeCommand(
      'vscode.diff',
      left,
      right,
      `${basename(now?.path ?? change.path)} (${what})`,
      { preview: true },
    );
  }

  async function discardChange(node: FileNode | undefined): Promise<void> {
    if (!node || node.kind !== 'file' || !send) return;
    const { change, turnId } = node;
    const dirtyPath = dirtyPathOf(change);
    if (dirtyPath) {
      void vscode.window.showWarningMessage(
        `Agent Hub: ${dirtyPath} has unsaved edits. Save or revert them first; discarding would replace them.`,
      );
      return;
    }
    const detail =
      change.status === 'added'
        ? `${change.path} was added during the turn and will be deleted.`
        : change.status === 'deleted'
          ? `${change.path} was deleted during the turn and will be restored.`
          : change.status === 'renamed'
            ? `${change.path} goes back to ${change.oldPath} with its content from the start of the turn.`
            : `${change.path} goes back to its content from the start of the turn.`;
    const confirm = 'Discard';
    const pick = await vscode.window.showWarningMessage(
      `Discard the changes to ${basename(change.path)}?`,
      { modal: true, detail: `${detail} This cannot be undone from Agent Hub.` },
      confirm,
    );
    if (pick !== confirm) return;
    const reply = await send({ type: 'discardFile', turnId, path: change.path });
    if (!reply.ok) {
      void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
      return;
    }
    discarded.add(discardKey(turnId, change.path));
    render();
    didDiscard.fire(node);
  }

  async function pickTurn(): Promise<void> {
    await refresh();
    if (!turns.length) {
      void vscode.window.showInformationMessage('Agent Hub: no finished turns yet.');
      return;
    }
    const items = turns.map((turn, i) => ({
      label: turnLabel(turn, i),
      description: turnDetail(turn),
      turnId: turn.turnId,
    }));
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: 'Show the changes from which turn?',
    });
    // The turn may have been removed while the picker was open.
    if (!pick || !turns.some((t) => t.turnId === pick.turnId)) return;
    selected = pick.turnId === turns[0]?.turnId ? null : pick.turnId;
    render();
  }

  const content: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: async (uri) => {
      const cached = turnContent.get(uri.toString());
      if (cached !== undefined) return cached;
      const parsed = parseTurnQuery(uri.query);
      if (!parsed || parsed.path === null) return '';
      const file = await fetchTurnFile(parsed.turnId, parsed.path);
      return file?.kind === 'text' ? file.text : '';
    },
  };

  const diskContent: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: async (uri) => {
      const abs = absolute(uri.path.replace(/^\//, ''));
      if (!abs) return '';
      try {
        return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(abs)));
      } catch {
        return '';
      }
    },
  };

  const decorations: vscode.FileDecorationProvider = {
    onDidChangeFileDecorations: decorationsChanged.event,
    provideFileDecoration: (uri) => {
      if (uri.scheme !== CHANGE_SCHEME) return undefined;
      const letter = new URLSearchParams(uri.query).get('status') ?? '';
      if (!STATUS_COLOR[letter]) return undefined;
      return new vscode.FileDecoration(
        letter,
        undefined,
        new vscode.ThemeColor(STATUS_COLOR[letter]),
      );
    },
  };

  // Dirty marks follow the editor: typing, saving, reverting and closing all
  // change them. Redraw only when the set of dirty changed files differs.
  let dirtyMark = '';
  const dirtySignature = () =>
    (current()?.files ?? [])
      .filter((f) => dirtyPathOf(f))
      .map((f) => f.path)
      .join('\n');
  const rerender = () => {
    const next = dirtySignature();
    if (next === dirtyMark) return;
    dirtyMark = next;
    changed.fire(undefined);
  };

  /** Agent changes need git: offer `git init` in the folder, after the user confirms. */
  async function initRepository(): Promise<void> {
    if (!send) return;
    const where = folder ? path.basename(folder) : 'this folder';
    const answer = await vscode.window.showWarningMessage(
      `Initialize a git repository in ${where}?`,
      {
        modal: true,
        detail:
          'Agent Hub runs git init in the folder so it can show what each agent turn changed. Nothing is committed.',
      },
      'Initialize',
    );
    if (answer !== 'Initialize') return;
    const reply = await send({ type: 'initRepo' });
    if (!reply.ok) {
      void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
      return;
    }
    await refresh();
  }

  context.subscriptions.push(
    view,
    statusItem,
    changed,
    decorationsChanged,
    didChange,
    didOpenFile,
    didDiscard,
    vscode.workspace.registerTextDocumentContentProvider(TURN_SCHEME, content),
    vscode.workspace.registerTextDocumentContentProvider(DISK_SCHEME, diskContent),
    vscode.window.registerFileDecorationProvider(decorations),
    vscode.commands.registerCommand(CHANGES_COMMANDS.show, async () => {
      await vscode.commands.executeCommand(`${CHANGES_VIEW_ID}.focus`);
    }),
    vscode.commands.registerCommand(CHANGES_COMMANDS.pickTurn, () => pickTurn()),
    vscode.commands.registerCommand(CHANGES_COMMANDS.refresh, () => refresh()),
    vscode.commands.registerCommand(CHANGES_COMMANDS.initRepo, () => initRepository()),
    vscode.commands.registerCommand(CHANGES_COMMANDS.open, (node: FileNode) => openChange(node)),
    vscode.commands.registerCommand(CHANGES_COMMANDS.discard, (node: FileNode) =>
      discardChange(node),
    ),
    vscode.workspace.onDidChangeTextDocument(() => rerender()),
    vscode.workspace.onDidSaveTextDocument(() => rerender()),
    vscode.workspace.onDidCloseTextDocument(() => rerender()),
  );

  render();
  void refresh();

  return {
    onTurnChanges(turn) {
      addTurn(turn);
      // A new turn replaces whatever older turn was being looked at.
      selected = null;
      render();
    },
    onTurnRemoved(turnId) {
      removeTurn(turnId);
      render();
    },
    refresh,
    roots: () => {
      const turn = current();
      return turn ? buildChangeTree(turn) : [];
    },
    isDirty,
    current,
    list: () => [...turns],
    latest: () => turns[0] ?? null,
    onDidChange: didChange.event,
    onDidOpenFile: didOpenFile.event,
    onDidDiscard: didDiscard.event,
    setReviewCounts(source) {
      reviewCounts = source;
      redrawCounts();
    },
    redrawCounts,
  };
}
