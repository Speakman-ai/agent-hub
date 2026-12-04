/**
 * Inline edit: `Agent Hub: Edit selection` asks for an instruction, sends it
 * with the selected lines (or the cursor's line) through the model gateway in
 * the desktop app, and previews the answer in place as it streams.
 *
 * The buffer is not touched until Accept. While an edit is pending, the
 * lines it would remove are struck through, a comment-style zone under the
 * lines shows the streamed diff, and lenses above them offer Accept, Reject
 * and Refine. Accept replaces the lines in one edit with undo stops on both
 * sides, so one undo brings the original back. Reject only clears the
 * preview: the text, undo history, dirty state and auto-save never saw the
 * proposal. Refine asks again with the pending proposal as the model's
 * starting point, and is still one edit when accepted.
 *
 * One edit is pending per document. An edit inside its lines, or a rewrite of
 * them (an agent turn), cancels it; edits elsewhere move it along.
 *
 * Instructions are kept in memory for the input's history and nowhere else;
 * no prompt or code is logged.
 */
import path from 'path';
import * as vscode from 'vscode';
import type { AiRequest, AiStreamResult } from '../../code-mode-ai-protocol.js';
import { SKIP_GIT_IGNORED_SETTING, type AiGuard } from './ai-guard.js';
import type { BridgeSend } from './bridge-client.js';
import { fence, gutterBar } from './editor-decorations.js';
import {
  buildEditRequest,
  checkSelectionSize,
  editErrorText,
  editPreview,
  editSpan,
  INLINE_EDIT_LIMITS,
  parseEditAnswer,
  rememberInstruction,
  targetIndent,
  type EditRound,
} from './inline-edit-model.js';

export const INLINE_EDIT_COMMANDS = {
  inlineEdit: 'agentHub.inlineEdit',
  inlineAccept: 'agentHub.inlineEdit.accept',
  inlineReject: 'agentHub.inlineEdit.reject',
  inlineRefine: 'agentHub.inlineEdit.refine',
} as const;

/** Context key: `streaming` or `ready` while the active editor's document has a pending edit. */
export const INLINE_EDIT_STATE_KEY = 'agentHub.inlineEditState';
export const INLINE_EDIT_CONTROLLER_ID = 'agentHub.inlineEdit';
/** How often the streamed preview is redrawn at most. */
const RENDER_MS = 60;
const OPEN_SETTINGS = 'Open AI providers';

export type StreamEdit = (
  request: AiRequest,
  opts: { signal: AbortSignal; onDelta: (text: string) => void },
) => Promise<AiStreamResult>;

export interface AskInstruction {
  (opts: { title: string; placeholder: string; history: string[] }): Promise<string | undefined>;
}

interface Pending {
  doc: vscode.TextDocument;
  /** Offsets of the lines in the document: start of the first, end of the last (no line break). */
  start: number;
  end: number;
  original: string[];
  eol: string;
  indent: string;
  generate: boolean;
  before: string[];
  after: string[];
  relPath: string;
  /**
   * The selection when the edit started, as offsets from `start`, so it
   * moves with the edit when text above it changes.
   */
  selection: { anchor: number; active: number } | null;
  rounds: EditRound[];
  instruction: string;
  proposal: string[];
  raw: string;
  phase: 'streaming' | 'ready';
  abort: AbortController | null;
  thread: vscode.CommentThread;
  renderTimer: ReturnType<typeof setTimeout> | null;
}

export interface InlineEdit {
  /** The pending edit's state for a document, for tests and the status of the lenses. */
  pending(doc: vscode.TextDocument): {
    phase: 'streaming' | 'ready';
    proposal: string[];
    original: string[];
    rounds: number;
  } | null;
}

const keyOf = (doc: vscode.TextDocument) => doc.uri.toString();
const mod = process.platform === 'darwin' ? 'Cmd' : 'Ctrl';

/** The default input: a quick pick whose first row is what is typed, then recent instructions. */
export const quickPickInstruction: AskInstruction = ({ title, placeholder, history }) =>
  new Promise((resolve) => {
    const pick = vscode.window.createQuickPick();
    pick.title = title;
    pick.placeholder = placeholder;
    pick.matchOnDescription = false;
    const recent = history.map((label) => ({ label, description: 'recent' }));
    pick.items = recent;
    let done = false;
    pick.onDidChangeValue((value) => {
      const typed = value.trim();
      pick.items = typed
        ? [{ label: typed, alwaysShow: true }, ...recent.filter((r) => r.label !== typed)]
        : recent;
    });
    pick.onDidAccept(() => {
      done = true;
      const chosen = pick.selectedItems[0]?.label ?? pick.value;
      pick.hide();
      resolve(chosen.trim() || undefined);
    });
    pick.onDidHide(() => {
      pick.dispose();
      if (!done) resolve(undefined);
    });
    pick.show();
  });

export function registerInlineEdit(
  context: vscode.ExtensionContext,
  opts: {
    stream: StreamEdit | null;
    send: BridgeSend | null;
    folder: string | undefined;
    /** The git-ignore rule and provider readiness; without it neither applies. */
    guard?: AiGuard | null;
    ask?: AskInstruction;
    renderMs?: number;
  },
): InlineEdit {
  const ask = opts.ask ?? quickPickInstruction;
  const renderMs = opts.renderMs ?? RENDER_MS;
  const edits = new Map<string, Pending>();
  let history: string[] = [];
  /** Set while Accept writes, so its own change does not cancel anything. */
  let applying: string | null = null;
  const lensesChanged = new vscode.EventEmitter<void>();

  const span = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    overviewRulerColor: '#a371f7',
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    gutterIconPath: gutterBar('#a371f7'),
    gutterIconSize: 'contain',
  });
  const removed = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.removedLineBackground'),
    textDecoration: 'line-through',
    opacity: '0.7',
  });
  const status = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor('editorGhostText.foreground'),
      margin: '0 0 0 2em',
    },
  });

  const controller = vscode.comments.createCommentController(
    INLINE_EDIT_CONTROLLER_ID,
    'Agent Hub edit',
  );

  const pos = (doc: vscode.TextDocument, offset: number) => doc.positionAt(offset);
  const rangeOf = (p: Pending) => new vscode.Range(pos(p.doc, p.start), pos(p.doc, p.end));
  const lineOf = (p: Pending) => pos(p.doc, p.start).line;

  function relPathOf(doc: vscode.TextDocument): string {
    if (doc.uri.scheme === 'file' && opts.folder) {
      const rel = path.relative(opts.folder, path.resolve(doc.uri.fsPath));
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel))
        return rel.split(path.sep).join('/');
    }
    return path.basename(doc.uri.path) || 'untitled';
  }

  function editorsOf(doc: vscode.TextDocument): vscode.TextEditor[] {
    return vscode.window.visibleTextEditors.filter((e) => keyOf(e.document) === keyOf(doc));
  }

  function setStateContext(): void {
    const doc = vscode.window.activeTextEditor?.document;
    const p = doc ? edits.get(keyOf(doc)) : undefined;
    void vscode.commands.executeCommand('setContext', INLINE_EDIT_STATE_KEY, p?.phase ?? '');
  }

  function statusText(p: Pending): string {
    if (p.phase === 'streaming')
      return `Agent Hub is writing${p.rounds.length ? ' a refinement' : ''}... Esc to stop`;
    return `${mod}+Enter to accept, Esc to reject`;
  }

  function threadBody(p: Pending): vscode.MarkdownString {
    const preview = editPreview(p.original, p.proposal, p.phase === 'streaming');
    const counts = `+${preview.added} -${preview.deleted}`;
    const head =
      p.phase === 'streaming'
        ? `Writing: *${p.instruction}*`
        : `**${counts}** for *${p.instruction}*`;
    const body = preview.text ? fence(preview.text, 'diff') : '_No change yet._';
    const md = new vscode.MarkdownString(`${head}\n\n${body}`);
    md.supportThemeIcons = true;
    return md;
  }

  function decorate(editor: vscode.TextEditor): void {
    const p = edits.get(keyOf(editor.document));
    if (!p) {
      editor.setDecorations(span, []);
      editor.setDecorations(removed, []);
      editor.setDecorations(status, []);
      return;
    }
    const first = lineOf(p);
    const preview = editPreview(p.original, p.proposal, p.phase === 'streaming');
    editor.setDecorations(
      span,
      p.original.map(
        (_, i) =>
          new vscode.Range(new vscode.Position(first + i, 0), new vscode.Position(first + i, 0)),
      ),
    );
    editor.setDecorations(
      removed,
      preview.removed.map(
        (i) =>
          new vscode.Range(
            new vscode.Position(first + i, 0),
            new vscode.Position(first + i, p.original[i].length),
          ),
      ),
    );
    const last = first + p.original.length - 1;
    editor.setDecorations(status, [
      {
        range: new vscode.Range(
          new vscode.Position(last, p.original[p.original.length - 1].length),
          new vscode.Position(last, p.original[p.original.length - 1].length),
        ),
        renderOptions: { after: { contentText: statusText(p) } },
      },
    ]);
  }

  function render(p: Pending): void {
    if (p.renderTimer) {
      clearTimeout(p.renderTimer);
      p.renderTimer = null;
    }
    if (edits.get(keyOf(p.doc)) !== p) return;
    p.thread.range = rangeOf(p);
    p.thread.label =
      p.phase === 'streaming' ? 'Agent Hub edit: writing' : 'Agent Hub edit: review the change';
    p.thread.contextValue = `agentHubInlineEdit ${p.phase}`;
    p.thread.comments = [
      {
        body: threadBody(p),
        mode: vscode.CommentMode.Preview,
        author: { name: 'Agent Hub edit' },
      },
    ];
    for (const editor of editorsOf(p.doc)) decorate(editor);
    lensesChanged.fire();
    setStateContext();
  }

  function renderSoon(p: Pending): void {
    if (p.renderTimer) return;
    p.renderTimer = setTimeout(() => render(p), renderMs);
  }

  /** Drop a pending edit and its preview; the document is not touched. */
  function clear(p: Pending, restoreSelection: boolean): void {
    if (edits.get(keyOf(p.doc)) !== p) return;
    edits.delete(keyOf(p.doc));
    p.abort?.abort();
    p.abort = null;
    if (p.renderTimer) clearTimeout(p.renderTimer);
    p.thread.dispose();
    for (const editor of editorsOf(p.doc)) {
      decorate(editor);
      if (restoreSelection && p.selection) {
        editor.selection = new vscode.Selection(
          pos(p.doc, p.start + p.selection.anchor),
          pos(p.doc, p.start + p.selection.active),
        );
      }
    }
    lensesChanged.fire();
    setStateContext();
  }

  function showError(message: string, openSettings: boolean): void {
    const actions = openSettings && opts.send ? [OPEN_SETTINGS] : [];
    void vscode.window
      .showWarningMessage(`Agent Hub edit: ${message}`, ...actions)
      .then(async (choice) => {
        if (choice !== OPEN_SETTINGS || !opts.send) return;
        const reply = await opts.send({ type: 'openAiProviders' });
        if (!reply.ok) void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
      });
  }

  const OPEN_SETTING = 'Open setting';

  /** False (after telling the user why) when the rule keeps this file from the model. */
  async function allowedToSend(doc: vscode.TextDocument): Promise<boolean> {
    if (!opts.guard || !(await opts.guard.ignored(doc.uri))) return true;
    const why =
      opts.guard.peekIgnored(doc.uri) === true
        ? 'git ignores this file'
        : opts.guard.waiting(doc.uri)
          ? 'git has not said yet whether it ignores this file'
          : 'git could not say whether it ignores this file';
    void vscode.window
      .showWarningMessage(
        `Agent Hub edit: ${why}, so it is not sent to a model. To allow it, turn off ${SKIP_GIT_IGNORED_SETTING}.`,
        OPEN_SETTING,
      )
      .then((choice) => {
        if (choice === OPEN_SETTING) {
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            SKIP_GIT_IGNORED_SETTING,
          );
        }
      });
    return false;
  }

  /**
   * The document still holds the original lines where the edit sits, as
   * whole lines: a change that joined a neighbouring line onto them (its line
   * break deleted) leaves the text equal but the edit mid-line.
   */
  function intact(p: Pending): boolean {
    const range = rangeOf(p);
    if (range.start.character !== 0) return false;
    if (p.doc.lineAt(range.end.line).text.length !== range.end.character) return false;
    const text = p.doc.getText(range);
    return text.replace(/\r\n/g, '\n') === p.original.join('\n');
  }

  /**
   * Ask the gateway for a proposal for `p.instruction`. On failure the first
   * round clears the edit; a refine goes back to the proposal before it.
   */
  async function run(p: Pending): Promise<void> {
    if (!opts.stream) return;
    const built = buildEditRequest({
      instruction: p.instruction,
      original: p.original,
      before: p.before,
      after: p.after,
      languageId: p.doc.languageId,
      relPath: p.relPath,
      generate: p.generate,
      rounds: p.rounds,
    });
    if (!built.ok) {
      showError(built.message, false);
      return backOff(p);
    }
    // Checked again right before sending: the file may have become ignored
    // while the instruction was typed. Nothing below awaits before the request.
    if (!(await allowedToSend(p.doc))) {
      if (edits.get(keyOf(p.doc)) === p) backOff(p);
      return;
    }
    if (edits.get(keyOf(p.doc)) !== p) return;
    const abort = new AbortController();
    p.abort = abort;
    p.raw = '';
    p.phase = 'streaming';
    const previous = p.proposal;
    p.proposal = [];
    render(p);
    const parse = (raw: string, partial: boolean) =>
      parseEditAnswer(raw, {
        indent: p.indent,
        partial,
        keepLeadingBlank: !p.generate && !p.original[0]?.trim(),
        generate: p.generate,
        original: p.original,
      });
    const result = await opts.stream(built.value, {
      signal: abort.signal,
      onDelta: (text) => {
        if (abort.signal.aborted || edits.get(keyOf(p.doc)) !== p) return;
        p.raw += text;
        p.proposal = parse(p.raw, true);
        renderSoon(p);
      },
    });
    if (p.abort === abort) p.abort = null;
    if (abort.signal.aborted || edits.get(keyOf(p.doc)) !== p) return;
    if (!result.ok) {
      const text = editErrorText(result.error);
      if (text) showError(text.message, text.openSettings);
      p.proposal = previous;
      return backOff(p);
    }
    if (result.finishReason === 'length') {
      showError('The answer was cut off at the output limit. Select fewer lines.', false);
      p.proposal = previous;
      return backOff(p);
    }
    if (result.finishReason === 'content_filter') {
      showError('The provider withheld the answer.', false);
      p.proposal = previous;
      return backOff(p);
    }
    if (!result.text.trim()) {
      showError('The model sent back nothing. Try another instruction.', false);
      p.proposal = previous;
      return backOff(p);
    }
    p.proposal = parse(result.text, false);
    p.phase = 'ready';
    render(p);
  }

  /** After a failed or stopped request: the first round ends the edit, a refine returns to its last proposal. */
  function backOff(p: Pending): void {
    const last = p.rounds.pop();
    if (!last) return clear(p, true);
    p.instruction = last.instruction;
    p.proposal = last.proposal;
    p.phase = 'ready';
    p.abort = null;
    render(p);
  }

  async function start(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage('Agent Hub edit: open a file to edit first.');
      return;
    }
    if (!opts.stream) {
      void vscode.window.showWarningMessage(
        'Agent Hub: this editor is not connected to the Agent Hub desktop app.',
      );
      return;
    }
    if (opts.guard?.providers()?.edit === false) {
      showError(
        'no AI provider is set up for inline edit. Add a key in Settings, AI providers.',
        true,
      );
      return;
    }
    const doc = editor.document;
    if (!(await allowedToSend(doc))) return;
    const existing = edits.get(keyOf(doc));
    if (existing) {
      const choice = await vscode.window.showWarningMessage(
        'Agent Hub edit: this file already has a pending edit. Discard it and start a new one?',
        { modal: true },
        'Discard',
      );
      if (choice !== 'Discard') return;
      // The new edit acts on the selection now, not the one the old edit saved.
      clear(existing, false);
    }
    const s = editSpan(editor.selection, (line) => doc.lineAt(line).text);
    const lines: string[] = [];
    for (let l = s.startLine; l <= s.endLine; l++) lines.push(doc.lineAt(l).text);
    const size = checkSelectionSize(lines);
    if (!size.ok) {
      void vscode.window.showWarningMessage(`Agent Hub edit: ${size.message}`);
      return;
    }
    const where =
      s.startLine === s.endLine
        ? `line ${s.startLine + 1}`
        : `lines ${s.startLine + 1} to ${s.endLine + 1}`;
    const instruction = await ask({
      title: s.generate ? `Agent Hub: Write code at ${where}` : `Agent Hub: Edit ${where}`,
      placeholder: s.generate
        ? 'Describe the code to write here'
        : 'Describe the change to the selected lines',
      history,
    });
    if (!instruction?.trim()) return;
    history = rememberInstruction(history, instruction);
    // The text may have changed while the input was open.
    if (s.endLine >= doc.lineCount) return;
    const now: string[] = [];
    for (let l = s.startLine; l <= s.endLine; l++) now.push(doc.lineAt(l).text);
    if (now.join('\n') !== lines.join('\n')) {
      void vscode.window.showInformationMessage(
        'Agent Hub edit: the lines changed while you typed. Select them and try again.',
      );
      return;
    }
    if (edits.has(keyOf(doc))) return;
    const before: string[] = [];
    for (let l = Math.max(0, s.startLine - INLINE_EDIT_LIMITS.contextLines); l < s.startLine; l++) {
      before.push(doc.lineAt(l).text);
    }
    const after: string[] = [];
    const lastAfter = Math.min(doc.lineCount - 1, s.endLine + INLINE_EDIT_LIMITS.contextLines);
    for (let l = s.endLine + 1; l <= lastAfter; l++) after.push(doc.lineAt(l).text);
    const startPos = new vscode.Position(s.startLine, 0);
    const endPos = new vscode.Position(s.endLine, lines[lines.length - 1].length);
    const thread = controller.createCommentThread(doc.uri, new vscode.Range(startPos, endPos), []);
    thread.canReply = false;
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    const p: Pending = {
      doc,
      start: doc.offsetAt(startPos),
      end: doc.offsetAt(endPos),
      original: lines,
      eol: doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
      indent: targetIndent(lines, before, s.generate),
      generate: s.generate,
      before,
      after,
      relPath: relPathOf(doc),
      selection: {
        anchor: doc.offsetAt(editor.selection.anchor) - doc.offsetAt(startPos),
        active: doc.offsetAt(editor.selection.active) - doc.offsetAt(startPos),
      },
      rounds: [],
      instruction: instruction.trim(),
      proposal: [],
      raw: '',
      phase: 'streaming',
      abort: null,
      thread,
      renderTimer: null,
    };
    edits.set(keyOf(doc), p);
    await run(p);
  }

  /** The pending edit a command acts on: a lens's document, or the active editor's. */
  function target(uri?: vscode.Uri | string): Pending | undefined {
    if (uri) return edits.get(typeof uri === 'string' ? uri : uri.toString());
    // A comment thread title action passes the thread.
    const doc = vscode.window.activeTextEditor?.document;
    return doc ? edits.get(keyOf(doc)) : undefined;
  }

  const argUri = (arg: unknown): vscode.Uri | string | undefined => {
    if (typeof arg === 'string' || arg instanceof vscode.Uri) return arg;
    const thread = arg as { uri?: vscode.Uri } | undefined;
    return thread?.uri;
  };

  async function accept(arg?: unknown): Promise<void> {
    const p = target(argUri(arg));
    if (!p) return;
    if (p.phase !== 'ready') {
      void vscode.window.showInformationMessage(
        'Agent Hub edit: the answer is still being written. Wait for it, or press Esc to stop.',
      );
      return;
    }
    if (!intact(p)) {
      clear(p, false);
      void vscode.window.showWarningMessage(
        'Agent Hub edit: the lines changed under the pending edit, so it was cancelled.',
      );
      return;
    }
    let range = rangeOf(p);
    let text = p.proposal.join(p.eol);
    if (!p.proposal.length) {
      // Nothing replaces the lines: take their line break too.
      const endLine = range.end.line;
      if (endLine + 1 < p.doc.lineCount)
        range = new vscode.Range(range.start, new vscode.Position(endLine + 1, 0));
      else if (range.start.line > 0) {
        const prev = range.start.line - 1;
        range = new vscode.Range(
          new vscode.Position(prev, p.doc.lineAt(prev).text.length),
          range.end,
        );
      }
      text = '';
    }
    const editor = editorsOf(p.doc)[0];
    const startLine = range.start.line;
    clear(p, false);
    applying = keyOf(p.doc);
    let ok = false;
    try {
      if (editor) {
        ok = await editor.edit((b) => b.replace(range, text), {
          undoStopBefore: true,
          undoStopAfter: true,
        });
      } else {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(p.doc.uri, range, text);
        ok = await vscode.workspace.applyEdit(edit);
      }
    } finally {
      applying = null;
    }
    if (!ok) {
      void vscode.window.showWarningMessage('Agent Hub edit: the editor refused the edit.');
      return;
    }
    if (editor && p.proposal.length) {
      const endLine = startLine + p.proposal.length - 1;
      editor.selection = new vscode.Selection(
        new vscode.Position(startLine, 0),
        new vscode.Position(endLine, p.proposal[p.proposal.length - 1].length),
      );
    }
  }

  /** Esc: stop a stream (a refine goes back to its last proposal), or drop the pending edit. */
  function reject(arg?: unknown): void {
    const p = target(argUri(arg));
    if (!p) return;
    if (p.phase === 'streaming' && p.rounds.length) {
      p.abort?.abort();
      p.abort = null;
      p.proposal = [];
      backOff(p);
      return;
    }
    clear(p, true);
  }

  async function refine(arg?: unknown): Promise<void> {
    const p = target(argUri(arg));
    if (!p) return;
    if (p.phase !== 'ready') return;
    const instruction = await ask({
      title: 'Agent Hub: Refine the pending edit',
      placeholder: 'What should change in the proposal?',
      history,
    });
    if (!instruction?.trim() || edits.get(keyOf(p.doc)) !== p || p.phase !== 'ready') return;
    // The file may have been added to .gitignore since the edit started.
    if (!(await allowedToSend(p.doc))) return;
    if (edits.get(keyOf(p.doc)) !== p || p.phase !== 'ready') return;
    history = rememberInstruction(history, instruction);
    p.rounds.push({ instruction: p.instruction, proposal: p.proposal });
    p.instruction = instruction.trim();
    await run(p);
  }

  /** Move the edit with changes above it; cancel it for a change that reaches its lines. */
  function onChange(e: vscode.TextDocumentChangeEvent): void {
    const p = edits.get(keyOf(e.document));
    if (!p || applying === keyOf(e.document)) return;
    let shift = 0;
    for (const c of e.contentChanges) {
      const from = c.rangeOffset;
      const to = c.rangeOffset + c.rangeLength;
      // Ranges are end-exclusive: a deletion ending at the start leaves the
      // lines alone, while an insertion exactly at the start lands in them.
      const before = c.rangeLength > 0 ? to <= p.start : from < p.start;
      if (before) shift += c.text.length - c.rangeLength;
      else if (from > p.end) continue;
      else return cancelChanged(p);
    }
    p.start += shift;
    p.end += shift;
    if (!intact(p)) return cancelChanged(p);
    if (shift) render(p);
  }

  function cancelChanged(p: Pending): void {
    clear(p, false);
    void vscode.window.showInformationMessage(
      'Agent Hub edit: the lines being edited changed, so the pending edit was cancelled.',
    );
  }

  const lenses: vscode.CodeLensProvider = {
    onDidChangeCodeLenses: lensesChanged.event,
    provideCodeLenses(doc) {
      const p = edits.get(keyOf(doc));
      if (!p) return [];
      const at = new vscode.Range(pos(doc, p.start), pos(doc, p.start));
      const uri = keyOf(doc);
      if (p.phase === 'streaming') {
        return [
          new vscode.CodeLens(at, {
            title: '$(loading~spin) Agent Hub edit: writing',
            command: '',
          }),
          new vscode.CodeLens(at, {
            title: 'Stop (Esc)',
            command: INLINE_EDIT_COMMANDS.inlineReject,
            arguments: [uri],
          }),
        ];
      }
      return [
        new vscode.CodeLens(at, {
          title: `$(check) Accept edit (${mod}+Enter)`,
          command: INLINE_EDIT_COMMANDS.inlineAccept,
          arguments: [uri],
        }),
        new vscode.CodeLens(at, {
          title: '$(discard) Reject edit (Esc)',
          command: INLINE_EDIT_COMMANDS.inlineReject,
          arguments: [uri],
        }),
        new vscode.CodeLens(at, {
          title: '$(edit) Refine edit',
          command: INLINE_EDIT_COMMANDS.inlineRefine,
          arguments: [uri],
        }),
      ];
    },
  };

  context.subscriptions.push(
    span,
    removed,
    status,
    controller,
    lensesChanged,
    {
      dispose: () => {
        for (const p of [...edits.values()]) clear(p, false);
      },
    },
    vscode.languages.registerCodeLensProvider([{ scheme: 'file' }, { scheme: 'untitled' }], lenses),
    vscode.workspace.onDidChangeTextDocument((e) => onChange(e)),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const p = doc ? edits.get(keyOf(doc)) : undefined;
      if (p) clear(p, false);
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => {
      for (const editor of vscode.window.visibleTextEditors) decorate(editor);
    }),
    vscode.window.onDidChangeActiveTextEditor(() => setStateContext()),
    vscode.commands.registerCommand(INLINE_EDIT_COMMANDS.inlineEdit, () => start()),
    vscode.commands.registerCommand(INLINE_EDIT_COMMANDS.inlineAccept, (arg?: unknown) =>
      accept(arg),
    ),
    vscode.commands.registerCommand(INLINE_EDIT_COMMANDS.inlineReject, (arg?: unknown) =>
      reject(arg),
    ),
    vscode.commands.registerCommand(INLINE_EDIT_COMMANDS.inlineRefine, (arg?: unknown) =>
      refine(arg),
    ),
  );

  return {
    pending(doc) {
      const p = edits.get(keyOf(doc));
      return p
        ? { phase: p.phase, proposal: p.proposal, original: p.original, rounds: p.rounds.length }
        : null;
    },
  };
}
