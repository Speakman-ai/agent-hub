/**
 * Hunk-by-hunk review of the latest agent turn in the editor. Every text
 * file the turn changed is read at turn start and turn end, and the agent's
 * edits (start to end) are placed in the file as it is now. Pending hunks
 * are highlighted, with Accept and Reject CodeLens actions above each and
 * Accept all / Reject all at the top of the file; the Agent changes view
 * counts them per file.
 *
 * Edits made after the turn are never review hunks, so Reject and Reject all
 * leave them alone, unless one overlaps an agent edit, which then holds both.
 * Reject is an ordinary edit of the open document: it can be undone, it
 * leaves the file unsaved, and nothing is written to disk behind the editor.
 * Accept only marks the agent edits reviewed. Their keys come from the turn
 * start and end, so decisions hold however the current text moves.
 *
 * Only the newest turn is reviewed. When another turn becomes the newest,
 * its start is the new baseline and decisions about the earlier one are
 * dropped.
 */
import path from 'path';
import * as vscode from 'vscode';
import {
  MAX_DIFF_BYTES,
  type TurnChangesSummary,
  type TurnFileChange,
} from '../../code-mode-editor-protocol.js';
import { CHANGES_COMMANDS, type AgentChanges } from './agent-changes.js';
import type { BridgeSend } from './bridge-client.js';
import { pendingHunksText, type FileNode, type HunkCount } from './changes-tree.js';
import {
  deletionLine,
  diffLines,
  hunkAtLine,
  lineEdit,
  revertHunks,
  reviewHunks,
  reviewHunksWithoutEnd,
  splitLines,
  type Hunk,
  type ReviewHunk,
} from './hunks.js';

export const HUNK_COMMANDS = {
  accept: 'agentHub.hunk.accept',
  reject: 'agentHub.hunk.reject',
  acceptAll: 'agentHub.hunk.acceptAll',
  rejectAll: 'agentHub.hunk.rejectAll',
  next: 'agentHub.hunk.next',
  previous: 'agentHub.hunk.previous',
} as const;

/** Context key: the active editor has hunks pending review. */
export const PENDING_HUNKS_KEY = 'agentHub.hasPendingHunks';
/** Files diffed at once for the view's counts; the rest wait their turn. */
export const COUNT_BATCH = 8;
/** Where accepted hunks are kept across window reloads. */
export const HUNK_STATE_KEY = 'agentHub.hunkReview';
const RECOMPUTE_MS = 200;

interface StoredReview {
  turnId: string;
  accepted: Record<string, string[]>;
}

/** A file at turn start and as the turn left it, with the agent's edits between them. */
interface TurnSides {
  base: string[];
  /** Null when the turn end could not be read: every difference from turn start is then reviewed. */
  end: string[] | null;
  agent: Hunk[] | null;
}

type FileReview =
  | { status: 'queued' }
  | { status: 'loading' }
  /**
   * Binary, too large, or gone: the whole-file diff in the view still works.
   * `sides` is kept when only the current text was the problem, so opening
   * the file in the editor can diff it after all.
   */
  | { status: 'off'; sides?: TurnSides }
  | { status: 'ready'; sides: TurnSides; hunks: ReviewHunk[]; lineCount: number };

export interface HunkReview {
  /** Hunks of a file and which are pending; null when not computed. */
  hunks(relPath: string): { hunks: ReviewHunk[]; pending: ReviewHunk[] } | null;
  counts(relPath: string): HunkCount | null;
  /** Run debounced recomputes now and wait for pending reads. */
  settle(): Promise<void>;
}

const svg = (color: string) =>
  vscode.Uri.parse(
    `data:image/svg+xml;base64,${Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="16"><rect width="4" height="16" fill="${color}"/></svg>`,
    ).toString('base64')}`,
  );

function fence(text: string): string {
  let longest = 2;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}\n${text}\n${ticks}`;
}

function removedHover(h: Hunk): vscode.MarkdownString {
  return new vscode.MarkdownString(
    `**Agent Hub: before the turn**\n\n${fence(h.baseLines.join('\n'))}`,
  );
}

const pos = (line: number, character = 0) => new vscode.Position(line, character);
const lineRange = (line: number) => new vscode.Range(pos(line), pos(line));

export function registerHunkReview(
  context: vscode.ExtensionContext,
  opts: { send: BridgeSend | null; folder: string | undefined; changes: AgentChanges },
): HunkReview {
  const { send, folder, changes } = opts;
  const memory = context.workspaceState;
  let turn: TurnChangesSummary | null = null;
  const files = new Map<string, FileReview>();
  let accepted = new Map<string, Set<string>>();
  const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; fromDisk: boolean }>();
  const inFlight = new Set<Promise<unknown>>();
  const lensesChanged = new vscode.EventEmitter<void>();

  const added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    gutterIconPath: svg('#2ea043'),
    gutterIconSize: 'contain',
  });
  const modified = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.modifiedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    gutterIconPath: svg('#1f6feb'),
    gutterIconSize: 'contain',
  });
  const deletedAbove = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor('editorGutter.deletedBackground'),
    borderStyle: 'solid',
    borderWidth: '2px 0 0 0',
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  // A deletion at the end of the file marks the bottom of the last line.
  const deletedBelow = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor('editorGutter.deletedBackground'),
    borderStyle: 'solid',
    borderWidth: '0 0 2px 0',
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  const absolute = (relPath: string): string | null =>
    folder ? path.join(folder, ...relPath.split('/')) : null;

  function relPathOf(uri: vscode.Uri | undefined): string | null {
    if (!uri || uri.scheme !== 'file' || !folder) return null;
    const rel = path.relative(folder, path.resolve(uri.fsPath));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
  }

  function documentFor(relPath: string): vscode.TextDocument | undefined {
    const abs = absolute(relPath);
    if (!abs) return undefined;
    return vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === 'file' && path.resolve(d.uri.fsPath) === abs,
    );
  }

  /** The latest turn's change for a path. */
  function changeFor(relPath: string): TurnFileChange | undefined {
    return turn?.files.find((f) => f.path === relPath);
  }

  const acceptedIn = (relPath: string) => accepted.get(relPath) ?? new Set<string>();

  /** Hunks with an agent edit not yet accepted. */
  function pendingOf(relPath: string): ReviewHunk[] {
    const file = files.get(relPath);
    if (file?.status !== 'ready') return [];
    const done = acceptedIn(relPath);
    return file.hunks.filter((h) => h.keys.some((k) => !done.has(k)));
  }

  function counts(relPath: string): HunkCount | null {
    const file = files.get(relPath);
    if (file?.status !== 'ready') return null;
    return { pending: pendingOf(relPath).length, total: file.hunks.length };
  }

  function persist(): void {
    if (!turn) return;
    const stored: StoredReview = {
      turnId: turn.turnId,
      accepted: Object.fromEntries([...accepted].map(([p, keys]) => [p, [...keys]])),
    };
    void memory.update(HUNK_STATE_KEY, stored);
  }

  function track<T>(work: Promise<T>): Promise<T> {
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
    return work;
  }

  // Every write to a file's entry takes a new ticket. A read that awaited
  // something applies its result only if no newer write or read came since
  // and the turn is the same, so a slow read never overwrites newer state.
  const tickets = new Map<string, number>();
  function ticket(relPath: string): number {
    const n = (tickets.get(relPath) ?? 0) + 1;
    tickets.set(relPath, n);
    return n;
  }
  const stillNewest = (relPath: string, n: number, turnId: string) =>
    tickets.get(relPath) === n && turn?.turnId === turnId;

  /**
   * The single place review state is derived: the agent's edits placed in
   * `text`, or off when it is not something to diff.
   */
  function update(relPath: string, sides: TurnSides, text: string | null): void {
    ticket(relPath);
    if (text === null || text.length > MAX_DIFF_BYTES || text.slice(0, 8000).includes('\0')) {
      files.set(relPath, { status: 'off', sides });
      return;
    }
    const now = splitLines(text);
    const hunks =
      sides.end && sides.agent
        ? reviewHunks(sides.agent, sides.end, now)
        : reviewHunksWithoutEnd(sides.base, now);
    files.set(relPath, { status: 'ready', sides, hunks, lineCount: now.length });
  }

  /** The file on disk: its text, undefined when there is none, null when too large or unreadable. */
  async function diskText(relPath: string): Promise<string | null | undefined> {
    const abs = absolute(relPath);
    if (!abs) return null;
    const uri = vscode.Uri.file(abs);
    let size: number;
    try {
      size = (await vscode.workspace.fs.stat(uri)).size;
    } catch {
      return undefined;
    }
    if (size > MAX_DIFF_BYTES) return null;
    try {
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch {
      return null;
    }
  }

  /** The paths a changed file may be at now: its own, or the old one after a discard undid a rename. */
  const pathsOf = (change: TurnFileChange) => [
    change.path,
    ...(change.oldPath ? [change.oldPath] : []),
  ];

  /** Read every path of a changed file from disk; only `textNow` turns this into text. */
  async function readDisk(change: TurnFileChange): Promise<Array<string | null | undefined>> {
    return Promise.all(pathsOf(change).map((p) => diskText(p)));
  }

  /**
   * What a changed file holds now, decided at the moment state is derived:
   * an open document always wins over a disk read, which may have started
   * before the document opened or was edited. A missing file is empty text,
   * so a deleted file reviews as one deletion and an added file a discard
   * removed has nothing left. A rename a discard undid is read at its old path.
   */
  function textNow(change: TurnFileChange, disk: Array<string | null | undefined>): string | null {
    const paths = pathsOf(change);
    for (let i = 0; i < paths.length; i++) {
      const doc = documentFor(paths[i]);
      if (doc) return doc.getText();
      if (disk[i] !== undefined) return disk[i]!;
    }
    return '';
  }

  /** Text of a `turnFile` reply: '' for a file that did not exist, null when not text. */
  async function snapshotText(
    turnId: string,
    relPath: string,
    at: 'start' | 'end',
  ): Promise<string | null> {
    if (!send) return null;
    const reply = await send({
      type: 'turnFile',
      turnId,
      path: relPath,
      ...(at === 'end' ? { at } : {}),
    });
    const content = reply.ok ? reply.file : undefined;
    return content?.kind === 'text' ? content.text : content?.kind === 'absent' ? '' : null;
  }

  /** Files waiting to be counted, and how many are being read now. */
  let queue: string[] = [];
  let loading = 0;

  /** Count every file in bounded batches, so a large turn does not flood the bridge. */
  function enqueue(relPaths: string[]): void {
    for (const rel of relPaths) {
      if (files.has(rel) || !changeFor(rel)) continue;
      files.set(rel, { status: 'queued' });
      queue.push(rel);
    }
    pump();
  }

  function pump(): void {
    while (loading < COUNT_BATCH && queue.length) {
      const rel = queue.shift()!;
      if (files.get(rel)?.status === 'queued') load(rel);
    }
  }

  /** Review a file of the latest turn now, ahead of the queue: it is open in the editor. */
  function open(relPath: string): void {
    const status = files.get(relPath)?.status;
    if (status === undefined || status === 'queued') load(relPath);
  }

  /**
   * Read a file at turn start and turn end and place the agent's edits in its
   * current text. The end tells the agent's edits from the user's later ones.
   */
  function load(relPath: string): void {
    const change = changeFor(relPath);
    if (!change || !send || !turn) {
      files.delete(relPath);
      return;
    }
    const turnId = turn.turnId;
    const n = ticket(relPath);
    files.set(relPath, { status: 'loading' });
    loading++;
    void track(
      (async () => {
        try {
          const [base, end] = await Promise.all([
            snapshotText(turnId, change.oldPath ?? change.path, 'start'),
            snapshotText(turnId, change.path, 'end'),
          ]);
          if (!stillNewest(relPath, n, turnId)) return;
          if (base === null) {
            files.set(relPath, { status: 'off' });
            paint();
            return;
          }
          const baseLines = splitLines(base);
          const endLines = end === null ? null : splitLines(end);
          const sides: TurnSides = {
            base: baseLines,
            end: endLines,
            agent: endLines ? diffLines(baseLines, endLines) : null,
          };
          const disk = await readDisk(change);
          if (!stillNewest(relPath, n, turnId)) return;
          update(relPath, sides, textNow(change, disk));
          paint();
        } finally {
          if (turn?.turnId === turnId) loading--;
          pump();
        }
      })(),
    );
  }

  /** Diff again from the open document, right away. */
  /**
   * The turn sides of a file that can be diffed again: a reviewed file, or
   * one that is off only because its current text was not diffable (too
   * large, binary, unreadable) and may be again after an edit or an undo.
   * Every recompute path goes through this, so none of them strands a file.
   */
  function sidesOf(relPath: string): TurnSides | undefined {
    const file = files.get(relPath);
    return file && 'sides' in file ? file.sides : undefined;
  }

  function recomputeNow(relPath: string): void {
    const sides = sidesOf(relPath);
    const doc = documentFor(relPath);
    if (sides && doc) update(relPath, sides, doc.getText());
  }

  /** Diff again from the document or the disk, e.g. after a close or a discard. */
  function refresh(relPath: string): void {
    const sides = sidesOf(relPath);
    const change = changeFor(relPath);
    if (!sides || !change || !turn) return;
    const turnId = turn.turnId;
    const n = ticket(relPath);
    void track(
      (async () => {
        const disk = await readDisk(change);
        if (!stillNewest(relPath, n, turnId)) return;
        update(relPath, sides, textNow(change, disk));
        paint();
      })(),
    );
  }

  function schedule(relPath: string, fromDisk = false): void {
    if (!sidesOf(relPath)) return;
    const prior = timers.get(relPath);
    if (prior) clearTimeout(prior.timer);
    // A close stays a disk read even if an edit event lands after it.
    const disk = fromDisk || !!prior?.fromDisk;
    timers.set(relPath, {
      timer: setTimeout(() => runScheduled(relPath, disk), RECOMPUTE_MS),
      fromDisk: disk,
    });
  }

  function runScheduled(relPath: string, fromDisk: boolean): void {
    timers.delete(relPath);
    if (fromDisk || !documentFor(relPath)) return refresh(relPath);
    recomputeNow(relPath);
    paint();
  }

  function decorate(editor: vscode.TextEditor): void {
    const rel = relPathOf(editor.document.uri);
    const file = rel ? files.get(rel) : undefined;
    const pending = rel && file?.status === 'ready' ? pendingOf(rel) : [];
    const lineCount = file?.status === 'ready' ? file.lineCount : 0;
    const addedRanges: vscode.DecorationOptions[] = [];
    const modifiedRanges: vscode.DecorationOptions[] = [];
    const above: vscode.DecorationOptions[] = [];
    const below: vscode.DecorationOptions[] = [];
    for (const h of pending) {
      if (h.lines.length) {
        const target = h.baseLines.length ? modifiedRanges : addedRanges;
        h.lines.forEach((_, i) => {
          const line = h.start + i;
          target.push({
            range: lineRange(line),
            hoverMessage: i === 0 && h.baseLines.length ? removedHover(h) : undefined,
          });
        });
        continue;
      }
      const line = deletionLine(h, lineCount);
      (h.start >= lineCount ? below : above).push({
        range: lineRange(line),
        hoverMessage: removedHover(h),
      });
    }
    editor.setDecorations(added, addedRanges);
    editor.setDecorations(modified, modifiedRanges);
    editor.setDecorations(deletedAbove, above);
    editor.setDecorations(deletedBelow, below);
  }

  function setPendingContext(): void {
    const rel = relPathOf(vscode.window.activeTextEditor?.document.uri);
    void vscode.commands.executeCommand(
      'setContext',
      PENDING_HUNKS_KEY,
      !!rel && pendingOf(rel).length > 0,
    );
  }

  function paint(): void {
    for (const editor of vscode.window.visibleTextEditors) decorate(editor);
    lensesChanged.fire();
    setPendingContext();
    changes.redrawCounts();
  }

  const lenses: vscode.CodeLensProvider = {
    onDidChangeCodeLenses: lensesChanged.event,
    provideCodeLenses(document) {
      const rel = relPathOf(document.uri);
      const file = rel ? files.get(rel) : undefined;
      if (!rel || file?.status !== 'ready') return [];
      const pending = pendingOf(rel);
      if (!pending.length) return [];
      const out: vscode.CodeLens[] = [
        new vscode.CodeLens(lineRange(0), {
          title: `Accept all (${pendingHunksText(pending.length)})`,
          command: HUNK_COMMANDS.acceptAll,
          arguments: [rel],
        }),
        new vscode.CodeLens(lineRange(0), {
          title: 'Reject all',
          command: HUNK_COMMANDS.rejectAll,
          arguments: [rel],
        }),
      ];
      for (const h of pending) {
        const line = h.lines.length ? h.start : deletionLine(h, file.lineCount);
        out.push(
          new vscode.CodeLens(lineRange(line), {
            title: 'Accept',
            command: HUNK_COMMANDS.accept,
            arguments: [rel, h.key],
          }),
          !h.rejectable
            ? new vscode.CodeLens(lineRange(line), {
                title: "Reject unavailable: can't tell your edits from the agent's here",
                command: HUNK_COMMANDS.reject,
                arguments: [rel, h.key],
              })
            : new vscode.CodeLens(lineRange(line), {
                title: 'Reject',
                command: HUNK_COMMANDS.reject,
                arguments: [rel, h.key],
              }),
        );
      }
      return out;
    },
  };

  /** The file and hunk a command acts on: its arguments, or the cursor in the active editor. */
  function target(relPath?: string, key?: string): { rel: string; hunk?: ReviewHunk } | null {
    if (typeof relPath === 'string') {
      recomputeNow(relPath);
      const hunk = key ? pendingOf(relPath).find((h) => h.key === key) : undefined;
      return { rel: relPath, hunk };
    }
    const editor = vscode.window.activeTextEditor;
    const rel = relPathOf(editor?.document.uri);
    if (!editor || !rel) return null;
    recomputeNow(rel);
    const file = files.get(rel);
    const lineCount = file?.status === 'ready' ? file.lineCount : 0;
    return { rel, hunk: hunkAtLine(pendingOf(rel), editor.selection.active.line, lineCount) };
  }

  function accept(keys: string[], rel: string): void {
    if (!keys.length) return;
    const done = acceptedIn(rel);
    for (const k of keys) done.add(k);
    accepted.set(rel, done);
    persist();
    paint();
  }

  /**
   * Whole-file rejects go through the view's discard, which confirms first:
   * a file the turn added is deleted, one it deleted is restored.
   */
  async function discardInView(rel: string): Promise<void> {
    const change = changeFor(rel);
    if (!change || !turn) return;
    const node: FileNode = { kind: 'file', turnId: turn.turnId, change };
    await vscode.commands.executeCommand(CHANGES_COMMANDS.discard, node);
  }

  async function revert(rel: string, hunks: Hunk[]): Promise<void> {
    const doc = documentFor(rel);
    if (!doc || !hunks.length) return;
    const before = splitLines(doc.getText());
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const edit = lineEdit(before, revertHunks(before, hunks), eol);
    if (!edit) return;
    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.replace(
      doc.uri,
      new vscode.Range(
        pos(edit.start.line, edit.start.character),
        pos(edit.end.line, edit.end.character),
      ),
      edit.text,
    );
    if (!(await vscode.workspace.applyEdit(workspaceEdit))) {
      void vscode.window.showWarningMessage(`Agent Hub: could not revert the change in ${rel}.`);
      return;
    }
    recomputeNow(rel);
    paint();
  }

  const gone = () =>
    void vscode.window.showInformationMessage(
      'Agent Hub: that change is no longer in the file. It may have been edited or reverted.',
    );

  /** One hunk goes back as an edit of the document, whatever the file's status. */
  async function rejectOne(relPath?: string, key?: string): Promise<void> {
    const t = target(relPath, key);
    if (!t) return;
    if (!t.hunk) return gone();
    if (!t.hunk.rejectable) return refuseUnattributed(1);
    await revert(t.rel, [t.hunk]);
  }

  /**
   * The user's lines cannot be told from the agent's in these hunks (the
   * turn end is unknown, or a diff was too large to do line by line), so
   * they are left as they are.
   */
  function refuseUnattributed(count: number): void {
    void vscode.window.showWarningMessage(
      `Agent Hub: ${count === 1 ? 'this change was' : `${count} changes were`} not rejected, because your edits there cannot be told from the agent's. Accept ${count === 1 ? 'it' : 'them'}, or use Discard on the file to restore its turn-start content.`,
    );
  }

  function acceptOne(relPath?: string, key?: string): void {
    const t = target(relPath, key);
    if (!t) return;
    if (!t.hunk) return gone();
    accept(t.hunk.keys, t.rel);
  }

  /**
   * A command's file: a path from a lens, a row of the view, or the active
   * editor. A row of an earlier turn is refused: only the newest is reviewed.
   */
  function fileArg(arg?: string | FileNode): { rel?: string } | null {
    if (typeof arg === 'string') return { rel: arg };
    if (arg?.kind !== 'file') return {};
    if (arg.turnId !== turn?.turnId) {
      void vscode.window.showInformationMessage(
        'Agent Hub: only the changes of the last turn can be accepted or rejected.',
      );
      return null;
    }
    return { rel: arg.change.path };
  }

  async function rejectAll(arg?: string | FileNode): Promise<void> {
    const file = fileArg(arg);
    const t = file && target(file.rel);
    if (!t) return;
    const pending = pendingOf(t.rel);
    if (!pending.length) return;
    // The whole file goes or comes back: confirmed through the view's discard.
    const status = changeFor(t.rel)?.status;
    if (status === 'added' || status === 'deleted') return discardInView(t.rel);
    const exact = pending.filter((h) => h.rejectable);
    await revert(t.rel, exact);
    if (exact.length < pending.length) refuseUnattributed(pending.length - exact.length);
  }

  function acceptAll(arg?: string | FileNode): void {
    const file = fileArg(arg);
    const t = file && target(file.rel);
    if (!t) return;
    accept(
      pendingOf(t.rel).flatMap((h) => h.keys),
      t.rel,
    );
  }

  function step(direction: 1 | -1): void {
    const editor = vscode.window.activeTextEditor;
    const rel = relPathOf(editor?.document.uri);
    const file = rel ? files.get(rel) : undefined;
    if (!editor || !rel || file?.status !== 'ready') return;
    const lines = pendingOf(rel)
      .map((h) => (h.lines.length ? h.start : deletionLine(h, file.lineCount)))
      .sort((a, b) => a - b);
    if (!lines.length) return;
    const at = editor.selection.active.line;
    const next =
      direction === 1
        ? (lines.find((l) => l > at) ?? lines[0])
        : ([...lines].reverse().find((l) => l < at) ?? lines[lines.length - 1]);
    editor.selection = new vscode.Selection(pos(next), pos(next));
    editor.revealRange(lineRange(next), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  /** Follow the newest turn: a different one resets the review. */
  function onTurns(): void {
    const latest = changes.latest();
    if ((latest?.turnId ?? null) === (turn?.turnId ?? null)) return;
    const firstLoad = turn === null;
    if (!firstLoad) {
      const left = [...files.keys()].reduce((n, rel) => n + (counts(rel)?.pending ?? 0), 0);
      if (left) {
        void vscode.window.showInformationMessage(
          `Agent Hub: the changes to review now come from a newer turn. ${pendingHunksText(left)} from the earlier turn ${left === 1 ? 'is' : 'are'} no longer highlighted.`,
        );
      }
    }
    for (const t of timers.values()) clearTimeout(t.timer);
    timers.clear();
    files.clear();
    turn = latest;
    const stored = memory?.get<StoredReview>(HUNK_STATE_KEY);
    accepted = new Map();
    if (firstLoad && latest && stored?.turnId === latest.turnId) {
      for (const [p, keys] of Object.entries(stored.accepted ?? {})) {
        if (Array.isArray(keys)) accepted.set(p, new Set(keys));
      }
    }
    persist();
    // Open files first, then every text file the turn changed, so the view
    // can count pending hunks before any is opened. Binary files have no line counts.
    queue = [];
    loading = 0;
    for (const doc of vscode.workspace.textDocuments) {
      const rel = relPathOf(doc.uri);
      if (rel) open(rel);
    }
    enqueue((latest?.files ?? []).filter((f) => f.additions !== null).map((f) => f.path));
    paint();
  }

  context.subscriptions.push(
    added,
    modified,
    deletedAbove,
    deletedBelow,
    lensesChanged,
    { dispose: () => timers.forEach((t) => clearTimeout(t.timer)) },
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, lenses),
    changes.onDidChange(() => onTurns()),
    // A discard rewrote the file on disk: derive its review state again.
    changes.onDidDiscard((node) => {
      if (node.turnId !== turn?.turnId) return;
      refresh(node.change.path);
    }),
    changes.onDidOpenFile((node) => {
      if (node.turnId === turn?.turnId) open(node.change.path);
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      const rel = relPathOf(doc?.uri);
      if (!rel) return;
      const sides = sidesOf(rel);
      const opened = documentFor(rel);
      // The document can hold unsaved text the disk read did not see.
      if (sides && opened) {
        update(rel, sides, opened.getText());
        paint();
      } else open(rel);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      const rel = relPathOf(e?.document?.uri);
      if (rel) schedule(rel);
    }),
    // Closing drops unsaved edits: the file on disk is what is left to review.
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const rel = relPathOf(doc?.uri);
      if (rel) schedule(rel, true);
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => paint()),
    vscode.window.onDidChangeActiveTextEditor(() => setPendingContext()),
    vscode.commands.registerCommand(HUNK_COMMANDS.accept, (rel?: string, key?: string) =>
      acceptOne(rel, key),
    ),
    vscode.commands.registerCommand(HUNK_COMMANDS.reject, (rel?: string, key?: string) =>
      rejectOne(rel, key),
    ),
    vscode.commands.registerCommand(HUNK_COMMANDS.acceptAll, (arg?: string | FileNode) =>
      acceptAll(arg),
    ),
    vscode.commands.registerCommand(HUNK_COMMANDS.rejectAll, (arg?: string | FileNode) =>
      rejectAll(arg),
    ),
    vscode.commands.registerCommand(HUNK_COMMANDS.next, () => step(1)),
    vscode.commands.registerCommand(HUNK_COMMANDS.previous, () => step(-1)),
  );

  changes.setReviewCounts((turnId, relPath) => (turnId === turn?.turnId ? counts(relPath) : null));
  onTurns();

  return {
    hunks(relPath) {
      const file = files.get(relPath);
      return file?.status === 'ready' ? { hunks: file.hunks, pending: pendingOf(relPath) } : null;
    },
    counts,
    async settle() {
      for (const [rel, t] of [...timers]) {
        clearTimeout(t.timer);
        runScheduled(rel, t.fromDisk);
      }
      while (inFlight.size) await Promise.all([...inFlight]);
    },
  };
}
