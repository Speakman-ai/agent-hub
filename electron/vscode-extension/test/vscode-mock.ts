/**
 * The slice of the `vscode` API the Agent Hub extension uses, recorded for
 * assertions. Aliased as `vscode` in electron/vitest.config.ts.
 */
import { vi } from 'vitest';

export interface MockStatusBarItem {
  id: string;
  alignment: number;
  priority: number;
  name: string;
  text: string;
  tooltip: string;
  command: string | { command: string; arguments?: unknown[] } | undefined;
  backgroundColor: ThemeColor | undefined;
  visible: boolean;
  show(): void;
  hide(): void;
  dispose(): void;
}

type Listener<T> = (value: T) => unknown;

export const mockState = {
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  statusItems: [] as MockStatusBarItem[],
  windowStateListeners: [] as Array<Listener<{ focused: boolean }>>,
  workspaceFolders: undefined as Array<{ uri: { fsPath: string } }> | undefined,
  activeTextEditor: undefined as unknown,
  /** Paths openTextDocument refuses, as VS Code does for a missing file. */
  missingFiles: new Set<string>(),
  shown: [] as Array<{ path: string; selection: Range; revealed: Range | null }>,
  /** Notebooks open in the editor; `isDirty` marks unsaved notebook edits. */
  notebookDocuments: [] as Array<{ uri: Uri; isDirty: boolean }>,
  /** Documents open in the editor; `isDirty` marks unsaved edits. */
  textDocuments: [] as Array<{ uri: Uri; isDirty: boolean; getText?: () => string }>,
  /** Built-in commands run (`vscode.diff`, `setContext`, view focus). */
  executed: [] as Array<{ id: string; args: unknown[] }>,
  treeViews: [] as MockTreeView[],
  contentProviders: new Map<string, { provideTextDocumentContent(uri: Uri): unknown }>(),
  decorationProviders: [] as Array<{ provideFileDecoration(uri: Uri): unknown }>,
  textDocumentListeners: [] as Array<Listener<unknown>>,
  /** File sizes `workspace.fs.stat` reports, by path; missing paths throw. */
  fileSizes: new Map<string, number>(),
  /** Answers for the next `showWarningMessage` / `showInformationMessage` calls, in order. */
  answers: [] as Array<string | undefined>,
  quickPickAnswer: undefined as unknown,
  /** Quick picks made with `window.createQuickPick`, newest last. */
  quickPicks: [] as MockQuickPick[],
  /** Workspace settings `workspace.getConfiguration().get` reads. */
  settings: new Map<string, unknown>(),
  /** Lines written to output channels, by channel name. */
  output: new Map<string, string[]>(),
  /** URIs handed to `env.openExternal`. */
  opened: [] as string[],
  /** The last text written to the clipboard. */
  clipboard: '',
  /** File text `workspace.fs.readFile` and `openTextDocument` return, by path. */
  fileContents: new Map<string, string>(),
  commentControllers: [] as MockCommentController[],
  /** Answers for the next `showInputBox` calls, in order. */
  inputAnswers: [] as Array<string | undefined>,
  editListeners: [] as Array<Listener<unknown>>,
  diagnosticCollections: [] as MockDiagnosticCollection[],
  codeActionProviders: [] as Array<{
    selector: unknown;
    provider: { provideCodeActions(doc: unknown, range: unknown, ctx: unknown): unknown };
  }>,
  openListeners: [] as Array<Listener<unknown>>,
  closeListeners: [] as Array<Listener<unknown>>,
  /** Editors on screen; `window.visibleTextEditors`. */
  visibleEditors: [] as MockTextEditor[],
  codeLensProviders: [] as Array<{
    selector: unknown;
    provider: {
      onDidChangeCodeLenses?: unknown;
      provideCodeLenses(doc: unknown): CodeLens[] | undefined;
    };
  }>,
  /** Edits passed to `workspace.applyEdit`, in order. */
  appliedEdits: [] as WorkspaceEdit[],
  decorationTypes: [] as Array<{ key: string; options: unknown }>,
  configListeners: [] as Array<Listener<unknown>>,
  readOnlySchemes: new Set<string>(),
  activeEditorListeners: [] as Array<Listener<unknown>>,
  inlineProviders: [] as Array<{ selector: unknown; provider: unknown }>,
  /** `extensions.getExtension` answers, by id. */
  extensions: new Map<string, unknown>(),
  /** File system watchers, by glob. */
  watchers: [] as MockFileSystemWatcher[],
  renameListeners: [] as Array<Listener<unknown>>,
};

export interface MockFileSystemWatcher {
  glob: string;
  matches(fsPath: string): boolean;
  fire(kind: 'create' | 'change' | 'delete', fsPath: string): void;
}

export class RelativePattern {
  readonly baseUri: Uri;
  constructor(
    base: Uri | string,
    readonly pattern: string,
  ) {
    this.baseUri = typeof base === 'string' ? Uri.file(base) : base;
  }
}

/** A watcher glob as an absolute-path matcher: `**` spans folders, `*` stays in one. */
function watcherRegExp(glob: string | RelativePattern): RegExp {
  const full =
    typeof glob === 'string' ? glob : `${glob.baseUri.fsPath.replace(/\/+$/, '')}/${glob.pattern}`;
  let re = '';
  for (let i = 0; i < full.length; i++) {
    const c = full[i];
    if (c === '*' && full[i + 1] === '*' && full[i + 2] === '/') {
      re += '(?:.*/)?';
      i += 2;
    } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+?^$()|[\]\\{}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** A change to a file, delivered to the watchers whose pattern matches its path. */
export function fireWatchedFile(kind: 'create' | 'change' | 'delete', fsPath: string): void {
  for (const w of mockState.watchers) if (w.matches(fsPath)) w.fire(kind, fsPath);
}

export function fireRename(oldPath: string, newPath: string): void {
  const event = { files: [{ oldUri: Uri.file(oldPath), newUri: Uri.file(newPath) }] };
  for (const l of mockState.renameListeners) l(event);
}

export const extensions = {
  getExtension: vi.fn((id: string) => mockState.extensions.get(id)),
};

export interface MockCommentThread {
  uri: Uri;
  range: Range;
  comments: ReadonlyArray<Record<string, unknown>>;
  collapsibleState: number;
  canReply: boolean;
  contextValue?: string;
  label?: string;
  state?: number;
  disposed: boolean;
  dispose(): void;
}

export interface MockCommentController {
  id: string;
  label: string;
  options?: unknown;
  threads: MockCommentThread[];
  dispose(): void;
}

/** An in-memory `ExtensionContext.workspaceState`; pass the same one again to model a reload. */
export function memento(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    store,
    get: (key: string) => store.get(key),
    update: async (key: string, value: unknown) => {
      store.set(key, value);
    },
    keys: () => [...store.keys()],
  };
}

export interface MockTreeView {
  id: string;
  provider: {
    getChildren(node?: unknown): unknown;
    getTreeItem(node: unknown): TreeItem;
  };
  title: string | undefined;
  description: string | undefined;
  message: string | undefined;
  badge: { value: number; tooltip: string } | undefined;
  visible: boolean;
  reveal: ReturnType<typeof vi.fn>;
  /** Shows or hides the view, as the user switching side bar views does. */
  setVisible(visible: boolean): void;
  onDidChangeVisibility(listener: (e: { visible: boolean }) => void): { dispose(): void };
  dispose(): void;
}

export function resetVscodeMock(): void {
  mockState.commands.clear();
  mockState.statusItems.length = 0;
  mockState.windowStateListeners.length = 0;
  window.state.focused = true;
  mockState.workspaceFolders = undefined;
  mockState.settings.clear();
  mockState.output.clear();
  mockState.activeTextEditor = undefined;
  window.tabGroups.activeTabGroup.activeTab = undefined;
  mockState.missingFiles.clear();
  mockState.shown.length = 0;
  mockState.textDocuments.length = 0;
  mockState.notebookDocuments.length = 0;
  mockState.executed.length = 0;
  mockState.treeViews.length = 0;
  mockState.contentProviders.clear();
  mockState.decorationProviders.length = 0;
  mockState.textDocumentListeners.length = 0;
  mockState.fileSizes.clear();
  mockState.answers.length = 0;
  mockState.fileContents.clear();
  mockState.commentControllers.length = 0;
  mockState.inputAnswers.length = 0;
  mockState.editListeners.length = 0;
  mockState.diagnosticCollections.length = 0;
  mockState.codeActionProviders.length = 0;
  mockState.openListeners.length = 0;
  mockState.closeListeners.length = 0;
  mockState.quickPickAnswer = undefined;
  mockState.quickPicks.length = 0;
  mockState.visibleEditors.length = 0;
  mockState.codeLensProviders.length = 0;
  mockState.appliedEdits.length = 0;
  mockState.decorationTypes.length = 0;
  mockState.configListeners.length = 0;
  mockState.readOnlySchemes.clear();
  mockState.activeEditorListeners.length = 0;
  mockState.inlineProviders.length = 0;
  mockState.extensions.clear();
  mockState.watchers.length = 0;
  mockState.renameListeners.length = 0;
  mockState.opened.length = 0;
  mockState.clipboard = '';
  window.showInformationMessage.mockClear();
  window.showErrorMessage.mockClear();
  window.showWarningMessage.mockClear();
  window.showQuickPick.mockClear();
  window.showInputBox.mockClear();
}

/** An edit to an open document, as onDidChangeTextDocument reports it. */
export function fireDocumentEdit(
  fsPath: string,
  changes: Array<{ range: Range; text: string }>,
): void {
  const event = { document: { uri: Uri.file(fsPath) }, contentChanges: changes };
  for (const l of mockState.editListeners) l(event);
}

export function fireDocumentOpen(fsPath: string): void {
  for (const l of mockState.openListeners) l({ uri: Uri.file(fsPath) });
}

export function fireDocumentClose(fsPath: string): void {
  for (const l of mockState.closeListeners) l({ uri: Uri.file(fsPath) });
}

export const CommentMode = { Editing: 0, Preview: 1 } as const;
export const CommentThreadCollapsibleState = { Collapsed: 0, Expanded: 1 } as const;
export const CommentThreadState = { Unresolved: 0, Resolved: 1 } as const;

export class MarkdownString {
  constructor(readonly value: string = '') {}
}

export const comments = {
  createCommentController: vi.fn((id: string, label: string) => {
    const controller: MockCommentController & {
      createCommentThread(uri: Uri, range: Range, comments: unknown[]): MockCommentThread;
    } = {
      id,
      label,
      threads: [],
      dispose: () => {},
      createCommentThread(uri, range, list) {
        const thread: MockCommentThread = {
          uri,
          range,
          comments: list as MockCommentThread['comments'],
          collapsibleState: CommentThreadCollapsibleState.Collapsed,
          canReply: true,
          disposed: false,
          dispose: () => {
            thread.disposed = true;
          },
        };
        controller.threads.push(thread);
        return thread;
      },
    };
    mockState.commentControllers.push(controller);
    return controller;
  }),
};

/** Fire the text-document listeners, as typing or saving would. */
export function fireTextDocumentChange(): void {
  for (const l of mockState.textDocumentListeners) l({});
}

export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 } as const;

export class Diagnostic {
  source?: string;
  code?: string | number;
  constructor(
    public range: Range,
    public message: string,
    public severity: number = DiagnosticSeverity.Error,
  ) {}
}

export interface MockDiagnosticCollection {
  name: string;
  /** Diagnostics by URI string. */
  entries: Map<string, Diagnostic[]>;
  /** URI strings passed to `set`, in order; `clear` and `delete` are logged as `clear` / `delete:<uri>`. */
  log: string[];
  disposed: boolean;
  set(uri: Uri, diagnostics: Diagnostic[]): void;
  delete(uri: Uri): void;
  clear(): void;
  get(uri: Uri): Diagnostic[] | undefined;
  dispose(): void;
}

export class CodeActionKind {
  static readonly QuickFix = new CodeActionKind('quickfix');
  constructor(readonly value: string) {}
}

export class CodeAction {
  diagnostics?: Diagnostic[];
  command?: { command: string; title: string; arguments?: unknown[] };
  constructor(
    readonly title: string,
    readonly kind?: CodeActionKind,
  ) {}
}

export class CodeLens {
  constructor(
    readonly range: Range,
    readonly command?: { title: string; command: string; arguments?: unknown[] },
  ) {}
}

/** A settings change, as onDidChangeConfiguration reports it. */
export function fireConfigurationChange(key: string): void {
  const event = {
    affectsConfiguration: (section: string) => key === section || key.startsWith(`${section}.`),
  };
  for (const l of mockState.configListeners) l(event);
}

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 } as const;
export const InlineCompletionTriggerKind = { Invoke: 0, Automatic: 1 } as const;

export class InlineCompletionItem {
  constructor(
    public insertText: string,
    public range?: Range,
  ) {}
}

export const languages = {
  getDiagnostics: vi.fn(() => []),
  onDidChangeDiagnostics: vi.fn(() => disposable()),
  registerInlineCompletionItemProvider: vi.fn((selector: unknown, provider: unknown) => {
    const entry = { selector, provider };
    mockState.inlineProviders.push(entry);
    return disposable(() => {
      const i = mockState.inlineProviders.indexOf(entry);
      if (i >= 0) mockState.inlineProviders.splice(i, 1);
    });
  }),
  registerCodeLensProvider: vi.fn(
    (selector: unknown, provider: (typeof mockState.codeLensProviders)[number]['provider']) => {
      mockState.codeLensProviders.push({ selector, provider });
      return disposable();
    },
  ),
  createDiagnosticCollection: vi.fn((name: string) => {
    const c: MockDiagnosticCollection = {
      name,
      entries: new Map(),
      log: [],
      disposed: false,
      set(uri, diagnostics) {
        c.entries.set(uri.toString(), diagnostics);
        c.log.push(uri.toString());
      },
      delete(uri) {
        c.entries.delete(uri.toString());
        c.log.push(`delete:${uri.toString()}`);
      },
      clear() {
        c.entries.clear();
        c.log.push('clear');
      },
      get: (uri) => c.entries.get(uri.toString()),
      dispose() {
        c.entries.clear();
        c.disposed = true;
      },
    };
    mockState.diagnosticCollections.push(c);
    return c;
  }),
  registerCodeActionsProvider: vi.fn(
    (
      selector: unknown,
      provider: { provideCodeActions(doc: unknown, range: unknown, ctx: unknown): unknown },
    ) => {
      mockState.codeActionProviders.push({ selector, provider });
      return disposable();
    },
  ),
};

export const StatusBarAlignment = { Left: 1, Right: 2 } as const;
export const TextEditorRevealType = { InCenterIfOutsideViewport: 2 } as const;

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

export class Range {
  constructor(
    readonly start: Position,
    readonly end: Position,
  ) {}
}

export class Selection extends Range {
  constructor(
    readonly anchor: Position,
    readonly active: Position,
  ) {
    super(anchor, active);
  }
  get isEmpty(): boolean {
    return this.start.line === this.end.line && this.start.character === this.end.character;
  }
}

export const EndOfLine = { LF: 1, CRLF: 2 } as const;
export const OverviewRulerLane = { Left: 1, Center: 2, Right: 4, Full: 7 } as const;

export class WorkspaceEdit {
  readonly edits: Array<{ uri: Uri; range: Range; text: string }> = [];
  replace(uri: Uri, range: Range, text: string): void {
    this.edits.push({ uri, range, text });
  }
}

/**
 * An open document whose text edits change, as the editor's would: applyEdit
 * writes into it, marks it dirty and fires the change listeners.
 */
export class MockTextDocument {
  readonly uri: Uri;
  isDirty = false;
  eol: number = EndOfLine.LF;
  version = 1;
  readonly languageId = 'typescript';
  /** Text before each undo step, oldest first; `MockTextEditor.edit` pushes and merges like the editor. */
  readonly undoStack: string[] = [];
  /** The text when last saved; an undo back to it makes the document clean again. */
  savedText: string;
  constructor(
    fsPath: string,
    public text: string,
    scheme = 'file',
  ) {
    this.uri = scheme === 'file' ? Uri.file(fsPath) : new Uri(scheme, fsPath, '');
    this.savedText = text;
  }
  get isUntitled(): boolean {
    return this.uri.scheme === 'untitled';
  }
  get lineCount(): number {
    return this.text.split('\n').length;
  }
  getText(range?: Range): string {
    if (!range) return this.text;
    return this.text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
  }
  lineAt(line: number): { text: string; range: Range } {
    const text = this.text.split('\n')[line];
    return { text, range: new Range(new Position(line, 0), new Position(line, text.length)) };
  }
  offsetAt(p: Position): number {
    const lines = this.text.split('\n');
    let o = 0;
    for (let l = 0; l < p.line; l++) o += lines[l].length + 1;
    return o + p.character;
  }
  positionAt(offset: number): Position {
    const lines = this.text.split('\n');
    let o = Math.max(0, Math.min(offset, this.text.length));
    for (let l = 0; l < lines.length; l++) {
      if (o <= lines[l].length) return new Position(l, o);
      o -= lines[l].length + 1;
    }
    return new Position(lines.length - 1, lines[lines.length - 1].length);
  }
  /** Replace the whole text, as typing or an undo would, and fire the change listeners. */
  setText(text: string, dirty = true): void {
    this.text = text;
    this.isDirty = dirty;
    this.version++;
    for (const l of mockState.editListeners) l({ document: this, contentChanges: [] });
  }
  /** Replace `[from, to)` as typing does, firing a change with its offsets. */
  replace(from: number, to: number, text: string): void {
    this.text = this.text.slice(0, from) + text + this.text.slice(to);
    this.isDirty = this.text !== this.savedText;
    this.version++;
    const change = { rangeOffset: from, rangeLength: to - from, text };
    for (const l of mockState.editListeners) l({ document: this, contentChanges: [change] });
  }
  /** Undo the last step, as the editor's Undo does. */
  undo(): void {
    const before = this.undoStack.pop();
    if (before === undefined) return;
    this.setText(before, before !== this.savedText);
  }
}

export interface MockTextEditor {
  document: { uri: Uri };
  selection: Selection;
  /** Ranges per decoration type key, from the last setDecorations. */
  decorations: Map<string, Array<{ range: Range; hoverMessage?: MarkdownString }>>;
  revealed: Range | null;
  setDecorations(type: { key: string }, ranges: unknown[]): void;
  revealRange(range: Range): void;
  /** Options of each `edit` call, in order. */
  edits: Array<{ undoStopBefore?: boolean; undoStopAfter?: boolean }>;
  edit(
    build: (b: { replace(range: Range, text: string): void }) => void,
    options?: { undoStopBefore: boolean; undoStopAfter: boolean },
  ): Promise<boolean>;
}

export function mockEditor(document: { uri: Uri }, line = 0): MockTextEditor {
  const editor: MockTextEditor = {
    document,
    selection: new Selection(new Position(line, 0), new Position(line, 0)),
    decorations: new Map(),
    revealed: null,
    setDecorations(type, ranges) {
      editor.decorations.set(
        type.key,
        ranges as Array<{ range: Range; hoverMessage?: MarkdownString }>,
      );
    },
    revealRange(range) {
      editor.revealed = range;
    },
    edits: [],
    // One undo step per call unless the call asks to merge with the previous one.
    async edit(build, options) {
      editor.edits.push({ ...options });
      const doc = editor.document;
      if (!(doc instanceof MockTextDocument)) return false;
      const ops: Array<{ range: Range; text: string }> = [];
      build({ replace: (range, text) => ops.push({ range, text }) });
      const before = doc.text;
      let text = doc.text;
      for (const op of [...ops].sort(
        (a, b) => doc.offsetAt(b.range.start) - doc.offsetAt(a.range.start),
      )) {
        text =
          text.slice(0, doc.offsetAt(op.range.start)) +
          op.text +
          text.slice(doc.offsetAt(op.range.end));
      }
      if (options?.undoStopBefore !== false || !doc.undoStack.length) doc.undoStack.push(before);
      doc.setText(text, text !== doc.savedText);
      return true;
    },
  };
  return editor;
}

export class Uri {
  constructor(
    readonly scheme: string,
    readonly path: string,
    readonly query: string,
  ) {}
  get fsPath(): string {
    return this.path;
  }
  toString(): string {
    return `${this.scheme}:${this.path}${this.query ? `?${this.query}` : ''}`;
  }
  static file(fsPath: string): Uri {
    return new Uri('file', fsPath, '');
  }
  static parse(value: string): Uri {
    const at = value.indexOf(':');
    return new Uri(value.slice(0, at), value.slice(at + 1), '');
  }
  static from(parts: { scheme: string; path?: string; query?: string }): Uri {
    return new Uri(parts.scheme, parts.path ?? '', parts.query ?? '');
  }
}

export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 } as const;

export class ThemeIcon {
  static readonly Folder = new ThemeIcon('folder');
  static readonly File = new ThemeIcon('file');
  constructor(
    readonly id: string,
    readonly color?: ThemeColor,
  ) {}
}

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class FileDecoration {
  constructor(
    readonly badge?: string,
    readonly tooltip?: string,
    readonly color?: ThemeColor,
  ) {}
}

export class TreeItem {
  id?: string;
  description?: string;
  tooltip?: string;
  iconPath?: unknown;
  contextValue?: string;
  resourceUri?: Uri;
  command?: { command: string; title: string; arguments?: unknown[] };
  constructor(
    readonly label: string | { label: string; highlights?: Array<[number, number]> },
    readonly collapsibleState: number,
  ) {}
}

export class EventEmitter<T> {
  private listeners: Array<(value: T) => void> = [];
  readonly event = (listener: (value: T) => void) => {
    this.listeners.push(listener);
    return disposable(() => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    });
  };
  fire(value: T): void {
    for (const l of this.listeners) l(value);
  }
  dispose(): void {
    this.listeners = [];
  }
}

/** `window.createQuickPick`; tests drive it with `type` and `accept`. */
export class MockQuickPick {
  items: unknown[] = [];
  selectedItems: unknown[] = [];
  value = '';
  placeholder: string | undefined;
  busy = false;
  matchOnDescription = false;
  shown = false;
  private readonly changed = new EventEmitter<string>();
  private readonly accepted = new EventEmitter<void>();
  private readonly hidden = new EventEmitter<void>();
  readonly onDidChangeValue = this.changed.event;
  readonly onDidAccept = this.accepted.event;
  readonly onDidHide = this.hidden.event;
  show(): void {
    this.shown = true;
  }
  hide(): void {
    if (!this.shown) return;
    this.shown = false;
    this.hidden.fire();
  }
  dispose(): void {
    this.hide();
  }
  /** The person types `value`. */
  type(value: string): void {
    this.value = value;
    this.changed.fire(value);
  }
  /** The person accepts `item`, or closes the pick with none. */
  accept(item: unknown): void {
    this.selectedItems = item === undefined ? [] : [item];
    if (item === undefined) this.hide();
    else this.accepted.fire();
  }
}

/** A text document over `text`; lines split on newlines. */
export function mockDocument(fsPath: string, text: string, languageId = 'typescript') {
  const lines = text.split('\n');
  return {
    uri: Uri.file(fsPath),
    languageId,
    lineCount: lines.length,
    offsetAt: (pos: Position) =>
      lines.slice(0, pos.line).reduce((n, line) => n + line.length + 1, 0) + pos.character,
    getText: (range?: Range) => {
      if (!range) return text;
      const out: string[] = [];
      for (let l = range.start.line; l <= range.end.line; l++) {
        const from = l === range.start.line ? range.start.character : 0;
        const to = l === range.end.line ? range.end.character : lines[l].length;
        out.push(lines[l].slice(from, to));
      }
      return out.join('\n');
    },
    lineAt: (line: number) => ({
      text: lines[line],
      range: new Range(new Position(line, 0), new Position(line, lines[line].length)),
    }),
    validatePosition: (pos: Position) => {
      const line = Math.min(pos.line, lines.length - 1);
      return new Position(line, Math.min(pos.character, lines[line].length));
    },
  };
}

const disposable = (fn: () => void = () => {}) => ({ dispose: fn });

export const commands = {
  registerCommand: vi.fn((id: string, handler: (...args: unknown[]) => unknown) => {
    if (mockState.commands.has(id)) throw new Error(`command '${id}' already exists`);
    mockState.commands.set(id, handler);
    return disposable(() => mockState.commands.delete(id));
  }),
  executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
    if (
      id === 'setContext' ||
      id === 'vscode.diff' ||
      id === 'workbench.action.openSettings' ||
      id.endsWith('.focus')
    ) {
      mockState.executed.push({ id, args });
      return undefined;
    }
    const handler = mockState.commands.get(id);
    if (!handler) throw new Error(`command '${id}' not found`);
    return handler(...args);
  }),
};

export class CancellationTokenSource {
  readonly token = { isCancellationRequested: false };
  cancel(): void {
    this.token.isCancellationRequested = true;
  }
  dispose(): void {}
}

export const window = {
  onDidChangeActiveTextEditor: vi.fn((listener: Listener<unknown>) => {
    mockState.activeEditorListeners.push(listener);
    return disposable();
  }),
  tabGroups: {
    all: [] as Array<{ tabs: Array<{ input: unknown; isDirty?: boolean }> }>,
    activeTabGroup: { activeTab: undefined as { input: unknown; isDirty: boolean } | undefined },
    onDidChangeTabs: vi.fn(() => disposable()),
    onDidChangeTabGroups: vi.fn(() => disposable()),
  },
  createStatusBarItem: vi.fn((id: string, alignment: number, priority: number) => {
    const item: MockStatusBarItem = {
      id,
      alignment,
      priority,
      name: '',
      text: '',
      tooltip: '',
      command: undefined,
      backgroundColor: undefined,
      visible: false,
      show: () => {
        item.visible = true;
      },
      hide: () => {
        item.visible = false;
      },
      dispose: () => {
        item.visible = false;
      },
    };
    mockState.statusItems.push(item);
    return item;
  }),
  showInformationMessage: vi.fn(
    async (_message: string, ..._items: unknown[]): Promise<string | undefined> =>
      mockState.answers.shift(),
  ),
  showWarningMessage: vi.fn(
    async (_message: string, ..._items: unknown[]): Promise<string | undefined> =>
      mockState.answers.shift(),
  ),
  showErrorMessage: vi.fn(
    async (_message: string, ..._items: unknown[]): Promise<string | undefined> =>
      mockState.answers.shift(),
  ),
  showQuickPick: vi.fn(async (_items: unknown[], _opts?: unknown) => mockState.quickPickAnswer),
  createQuickPick: vi.fn(() => {
    const pick = new MockQuickPick();
    mockState.quickPicks.push(pick);
    return pick;
  }),
  showInputBox: vi.fn(
    async (_opts?: { validateInput?(value: string): string | null }): Promise<string | undefined> =>
      mockState.inputAnswers.shift(),
  ),
  createOutputChannel: vi.fn((name: string) => {
    const lines = mockState.output.get(name) ?? [];
    mockState.output.set(name, lines);
    return {
      name,
      appendLine: (line: string) => lines.push(line),
      show: vi.fn(),
      dispose: () => {},
    };
  }),
  createTreeView: vi.fn((id: string, opts: { treeDataProvider: MockTreeView['provider'] }) => {
    const visibilityListeners: Array<(e: { visible: boolean }) => void> = [];
    const view: MockTreeView = {
      id,
      provider: opts.treeDataProvider,
      title: undefined,
      description: undefined,
      message: undefined,
      badge: undefined,
      visible: true,
      reveal: vi.fn(async () => undefined),
      setVisible(visible: boolean) {
        view.visible = visible;
        for (const l of visibilityListeners) l({ visible });
      },
      onDidChangeVisibility(listener) {
        visibilityListeners.push(listener);
        return disposable(() =>
          visibilityListeners.splice(visibilityListeners.indexOf(listener), 1),
        );
      },
      dispose: () => {},
    };
    mockState.treeViews.push(view);
    return view;
  }),
  registerFileDecorationProvider: vi.fn(
    (provider: { provideFileDecoration(uri: Uri): unknown }) => {
      mockState.decorationProviders.push(provider);
      return disposable();
    },
  ),
  get activeTextEditor() {
    return mockState.activeTextEditor;
  },
  get visibleTextEditors() {
    return mockState.visibleEditors;
  },
  state: { focused: true },
  onDidChangeTextEditorOptions: vi.fn(() => disposable()),
  onDidChangeTextEditorSelection: vi.fn((_listener: Listener<unknown>) => disposable()),
  onDidChangeVisibleTextEditors: vi.fn(() => disposable()),
  createTextEditorDecorationType: vi.fn((options: unknown) => {
    const type = { key: `decoration-${mockState.decorationTypes.length}`, options, dispose() {} };
    mockState.decorationTypes.push(type);
    return type;
  }),
  showTextDocument: vi.fn(
    async (doc: { uri: { fsPath: string } } | Uri, opts?: { selection: Range }) => {
      const entry = {
        path: doc instanceof Uri ? doc.fsPath : doc.uri.fsPath,
        selection: opts?.selection as Range,
        revealed: null as Range | null,
      };
      mockState.shown.push(entry);
      return {
        revealRange: (range: Range) => {
          entry.revealed = range;
        },
      };
    },
  ),
  onDidChangeWindowState: vi.fn((listener: Listener<{ focused: boolean }>) => {
    mockState.windowStateListeners.push(listener);
    return disposable();
  }),
};

const onTextDocument = (listener: Listener<unknown>) => {
  mockState.textDocumentListeners.push(listener);
  return disposable();
};

export const env = {
  clipboard: {
    writeText: vi.fn(async (value: string) => {
      mockState.clipboard = value;
    }),
  },
  openExternal: vi.fn(async (uri: Uri) => {
    mockState.opened.push(uri.toString());
    return true;
  }),
};

export const workspace = {
  createFileSystemWatcher: vi.fn((pattern: string | RelativePattern) => {
    const glob =
      typeof pattern === 'string' ? pattern : `${pattern.baseUri.fsPath}/${pattern.pattern}`;
    const re = watcherRegExp(pattern);
    const listeners = { create: [], change: [], delete: [] } as Record<
      'create' | 'change' | 'delete',
      Array<Listener<Uri>>
    >;
    const watcher: MockFileSystemWatcher = {
      glob,
      // A plain glob watches the workspace folders only, as VS Code does;
      // a RelativePattern watches under its base wherever it is.
      matches: (fsPath) =>
        re.test(fsPath) &&
        (typeof pattern !== 'string' ||
          (mockState.workspaceFolders ?? []).some((f) => fsPath.startsWith(`${f.uri.fsPath}/`))),
      fire: (kind, fsPath) => {
        for (const l of listeners[kind]) l(Uri.file(fsPath));
      },
    };
    mockState.watchers.push(watcher);
    const on = (kind: 'create' | 'change' | 'delete') => (l: Listener<Uri>) => {
      listeners[kind].push(l);
      return disposable();
    };
    return {
      onDidCreate: on('create'),
      onDidChange: on('change'),
      onDidDelete: on('delete'),
      dispose: () => {},
    };
  }),
  onDidRenameFiles: vi.fn((listener: Listener<unknown>) => {
    mockState.renameListeners.push(listener);
    return disposable();
  }),
  findFiles: vi.fn(async (..._args: unknown[]): Promise<Uri[]> => []),
  getConfiguration: vi.fn((section?: string) => {
    const full = (key: string) => (section ? `${section}.${key}` : key);
    return {
      get: (key: string) => mockState.settings.get(full(key)),
      update: vi.fn(async (key: string, value: unknown) => {
        mockState.settings.set(full(key), value);
        fireConfigurationChange(full(key));
      }),
    };
  }),
  onDidChangeConfiguration: vi.fn((listener: Listener<unknown>) => {
    mockState.configListeners.push(listener);
    return disposable();
  }),
  asRelativePath: vi.fn((uri: Uri | string) => {
    const p = typeof uri === 'string' ? uri : uri.fsPath;
    const root = mockState.workspaceFolders?.[0]?.uri.fsPath;
    return root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p;
  }),
  get workspaceFolders() {
    return mockState.workspaceFolders;
  },
  get textDocuments() {
    return mockState.textDocuments;
  },
  get notebookDocuments() {
    return mockState.notebookDocuments;
  },
  /** Marks every titled document and notebook saved, like the editor's Save All. */
  saveAll: vi.fn(async (includeUntitled?: boolean) => {
    for (const doc of [...mockState.textDocuments, ...mockState.notebookDocuments]) {
      if (doc.uri.scheme === 'untitled' && !includeUntitled) continue;
      doc.isDirty = false;
    }
    return true;
  }),
  onDidChangeTextDocument: vi.fn((listener: Listener<unknown>) => {
    mockState.editListeners.push(listener);
    return onTextDocument(listener);
  }),
  onDidSaveTextDocument: vi.fn(onTextDocument),
  onDidCloseTextDocument: vi.fn((listener: Listener<unknown>) => {
    mockState.closeListeners.push(listener);
    return onTextDocument(listener);
  }),
  onDidOpenTextDocument: vi.fn((listener: Listener<unknown>) => {
    mockState.openListeners.push(listener);
    return disposable();
  }),
  applyEdit: vi.fn(async (edit: WorkspaceEdit) => {
    mockState.appliedEdits.push(edit);
    for (const { uri, range, text } of edit.edits) {
      const doc = mockState.textDocuments.find((d) => d.uri.toString() === uri.toString());
      if (!(doc instanceof MockTextDocument)) return false;
      const from = doc.offsetAt(range.start);
      const to = doc.offsetAt(range.end);
      doc.setText(doc.text.slice(0, from) + text + doc.text.slice(to));
    }
    return true;
  }),
  registerTextDocumentContentProvider: vi.fn(
    (scheme: string, provider: { provideTextDocumentContent(uri: Uri): unknown }) => {
      mockState.contentProviders.set(scheme, provider);
      return disposable(() => mockState.contentProviders.delete(scheme));
    },
  ),
  fs: {
    isWritableFileSystem: vi.fn((scheme: string) => !mockState.readOnlySchemes.has(scheme)),
    stat: vi.fn(async (uri: Uri) => {
      const size = mockState.fileSizes.get(uri.fsPath);
      if (size === undefined) throw new Error(`ENOENT ${uri.fsPath}`);
      return { size };
    }),
    readFile: vi.fn(async (uri: Uri) =>
      new TextEncoder().encode(mockState.fileContents.get(uri.fsPath) ?? `disk:${uri.fsPath}`),
    ),
  },
  openTextDocument: vi.fn(async (uri: { fsPath: string }) => {
    if (mockState.missingFiles.has(uri.fsPath)) {
      throw new Error(`cannot open file://${uri.fsPath}`);
    }
    return mockDocument(
      uri.fsPath,
      mockState.fileContents.get(uri.fsPath) ?? 'line one\nline two\nline three',
    );
  }),
};
