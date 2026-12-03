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
  command: string | undefined;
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
};

export function resetVscodeMock(): void {
  mockState.commands.clear();
  mockState.statusItems.length = 0;
  mockState.windowStateListeners.length = 0;
  mockState.workspaceFolders = undefined;
  mockState.activeTextEditor = undefined;
  mockState.missingFiles.clear();
  mockState.shown.length = 0;
  window.showInformationMessage.mockClear();
  window.showWarningMessage.mockClear();
}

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

export const Uri = {
  file: (fsPath: string) => ({ scheme: 'file', fsPath }),
};

/** A text document over `text`; lines split on newlines. */
export function mockDocument(fsPath: string, text: string, languageId = 'typescript') {
  const lines = text.split('\n');
  return {
    uri: { scheme: 'file', fsPath },
    languageId,
    lineAt: (line: number) => ({
      text: lines[line],
      range: new Range(new Position(line, 0), new Position(line, lines[line].length)),
    }),
    getText: (range: Range) => {
      const out: string[] = [];
      for (let l = range.start.line; l <= range.end.line; l++) {
        const from = l === range.start.line ? range.start.character : 0;
        const to = l === range.end.line ? range.end.character : lines[l].length;
        out.push(lines[l].slice(from, to));
      }
      return out.join('\n');
    },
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
    const handler = mockState.commands.get(id);
    if (!handler) throw new Error(`command '${id}' not found`);
    return handler(...args);
  }),
};

export const window = {
  createStatusBarItem: vi.fn((id: string, alignment: number, priority: number) => {
    const item: MockStatusBarItem = {
      id,
      alignment,
      priority,
      name: '',
      text: '',
      tooltip: '',
      command: undefined,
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
  showInformationMessage: vi.fn(async (_message: string) => undefined),
  showWarningMessage: vi.fn(async (_message: string) => undefined),
  get activeTextEditor() {
    return mockState.activeTextEditor;
  },
  showTextDocument: vi.fn(async (doc: { uri: { fsPath: string } }, opts: { selection: Range }) => {
    const entry = {
      path: doc.uri.fsPath,
      selection: opts.selection,
      revealed: null as Range | null,
    };
    mockState.shown.push(entry);
    return {
      revealRange: (range: Range) => {
        entry.revealed = range;
      },
    };
  }),
  onDidChangeWindowState: vi.fn((listener: Listener<{ focused: boolean }>) => {
    mockState.windowStateListeners.push(listener);
    return disposable();
  }),
};

export const workspace = {
  get workspaceFolders() {
    return mockState.workspaceFolders;
  },
  openTextDocument: vi.fn(async (uri: { fsPath: string }) => {
    if (mockState.missingFiles.has(uri.fsPath)) {
      throw new Error(`cannot open file://${uri.fsPath}`);
    }
    return mockDocument(uri.fsPath, 'line one\nline two\nline three');
  }),
};
