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
};

export function resetVscodeMock(): void {
  mockState.commands.clear();
  mockState.statusItems.length = 0;
  mockState.windowStateListeners.length = 0;
  mockState.workspaceFolders = undefined;
  window.showInformationMessage.mockClear();
  window.showWarningMessage.mockClear();
}

export const StatusBarAlignment = { Left: 1, Right: 2 } as const;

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
  onDidChangeWindowState: vi.fn((listener: Listener<{ focused: boolean }>) => {
    mockState.windowStateListeners.push(listener);
    return disposable();
  }),
};

export const workspace = {
  get workspaceFolders() {
    return mockState.workspaceFolders;
  },
};
