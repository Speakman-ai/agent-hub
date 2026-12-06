/**
 * Keyboard shortcuts and the menu bar of a Code mode window.
 *
 * The editor is the browser build of VS Code in a WebContentsView, so a key
 * can land in three places: the editor page, the Agent Hub panel page, or the
 * application menu. One table, `CODE_MODE_SHORTCUTS`, says who handles each
 * key and is the source for both the `before-input-event` routing on the
 * window's views and the macOS menu bar shown while a Code mode window has
 * focus:
 *
 * - `editor`: the key goes to the editor untouched. The macOS menu item shows
 *   the same accelerator and runs the same command when clicked, so whichever
 *   of page or menu sees the key first, one command runs.
 * - `route`: main swallows the key while the editor has focus and asks the
 *   extension to run an allowlisted command (`EDITOR_COMMANDS`). Used where the
 *   web workbench's own binding is missing or wrong inside Electron, such as
 *   Close Editor, which must never fall through to closing the window.
 * - `shell`: window management main runs itself (focus switch, panel and
 *   browser toggles, close and quit through the unsaved files check, Cloud mode).
 *
 * While the debug browser has focus, `BROWSER_PANE_SHORTCUTS` gives a few keys
 * their browser meaning (new tab, close tab, reload, and so on); every other
 * key except the shell keys goes to the page.
 *
 * Electron runs here only through the menu template types, so this module
 * runs under plain Node in tests.
 */
import type { MenuItemConstructorOptions } from 'electron';
import { CLOSE_EDITOR_OR_WINDOW, type EditorCommandId } from './code-mode-editor-protocol.js';
import {
  TOGGLE_BROWSER_ACCELERATOR,
  TOGGLE_HUB_PANEL_ACCELERATOR,
  CODE_VIEW_FOCUS_ACCELERATOR,
} from './app-menu.js';

export type CodeModePane = 'editor' | 'panel' | 'browser';

export type CodeModeShellAction =
  | 'switchFocus'
  | 'togglePanel'
  | 'toggleBrowser'
  | 'cloudMode'
  | 'codeMode'
  | 'closeWindow'
  | 'quit';

/** Moves keyboard focus between the editor and the Agent Hub panel. */
export const SWITCH_FOCUS_ACCELERATOR = 'CmdOrCtrl+Alt+P';

export type ShortcutMenu = 'File' | 'Edit' | 'Selection' | 'View' | 'Window';

export interface CodeModeShortcut {
  id: string;
  label: string;
  /** Electron accelerator on macOS; null when the item has none there. */
  mac: string | null;
  /** Electron accelerator on Windows and Linux; null when it has none there. */
  other: string | null;
  handler: 'editor' | 'route' | 'shell';
  command?: EditorCommandId;
  shell?: CodeModeShellAction;
  /** What the key does while the panel has focus; without it the panel keeps the key. */
  inPanel?: CodeModeShellAction;
  /** What the key does while the editor is not up (still loading, or failed). */
  unready?: CodeModeShellAction;
  /** Shell keys that only exist where there is no menu bar to carry them. */
  only?: 'darwin' | 'other';
  menu?: ShortcutMenu;
}

export const CODE_MODE_SHORTCUTS: readonly CodeModeShortcut[] = [
  // File
  {
    id: 'newFile',
    label: 'New Text File',
    mac: 'Cmd+N',
    other: 'Ctrl+N',
    handler: 'route',
    command: 'workbench.action.files.newUntitledFile',
    menu: 'File',
  },
  {
    id: 'save',
    label: 'Save',
    mac: 'Cmd+S',
    other: 'Ctrl+S',
    handler: 'editor',
    command: 'workbench.action.files.save',
    menu: 'File',
  },
  {
    id: 'saveAs',
    label: 'Save As…',
    mac: 'Cmd+Shift+S',
    other: 'Ctrl+Shift+S',
    handler: 'editor',
    command: 'workbench.action.files.saveAs',
    menu: 'File',
  },
  {
    id: 'saveAll',
    label: 'Save All',
    mac: 'Cmd+Alt+S',
    other: null,
    handler: 'editor',
    command: 'workbench.action.files.saveAll',
    menu: 'File',
  },
  {
    id: 'revert',
    label: 'Revert File',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'workbench.action.files.revert',
    menu: 'File',
  },
  {
    id: 'closeEditor',
    label: 'Close Editor',
    mac: 'Cmd+W',
    other: 'Ctrl+W',
    handler: 'route',
    command: CLOSE_EDITOR_OR_WINDOW,
    inPanel: 'closeWindow',
    unready: 'closeWindow',
    menu: 'File',
  },
  {
    id: 'closeWindow',
    label: 'Close Window',
    mac: 'Cmd+Shift+W',
    other: 'Ctrl+Shift+W',
    handler: 'shell',
    shell: 'closeWindow',
    menu: 'File',
  },
  // Edit
  {
    id: 'find',
    label: 'Find',
    mac: 'Cmd+F',
    other: 'Ctrl+F',
    handler: 'editor',
    command: 'actions.find',
    menu: 'Edit',
  },
  {
    id: 'replace',
    label: 'Replace',
    mac: 'Cmd+Alt+F',
    other: 'Ctrl+H',
    handler: 'editor',
    command: 'editor.action.startFindReplaceAction',
    menu: 'Edit',
  },
  {
    id: 'findInFiles',
    label: 'Find in Files',
    mac: 'Cmd+Shift+F',
    other: 'Ctrl+Shift+F',
    handler: 'editor',
    command: 'workbench.action.findInFiles',
    menu: 'Edit',
  },
  {
    id: 'replaceInFiles',
    label: 'Replace in Files',
    mac: 'Cmd+Shift+H',
    other: 'Ctrl+Shift+H',
    handler: 'editor',
    command: 'workbench.action.replaceInFiles',
    menu: 'Edit',
  },
  {
    id: 'commentLine',
    label: 'Toggle Line Comment',
    mac: 'Cmd+/',
    other: 'Ctrl+/',
    handler: 'editor',
    command: 'editor.action.commentLine',
    menu: 'Edit',
  },
  {
    id: 'blockComment',
    label: 'Toggle Block Comment',
    mac: 'Shift+Alt+A',
    other: 'Shift+Alt+A',
    handler: 'editor',
    command: 'editor.action.blockComment',
    menu: 'Edit',
  },
  // Selection. Keys that also move the caret in a text field (Alt+Up and the
  // like) are left off the menu items, so the panel's composer keeps them.
  {
    id: 'expandSelection',
    label: 'Expand Selection',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.smartSelect.expand',
    menu: 'Selection',
  },
  {
    id: 'shrinkSelection',
    label: 'Shrink Selection',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.smartSelect.shrink',
    menu: 'Selection',
  },
  {
    id: 'copyLineUp',
    label: 'Copy Line Up',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.copyLinesUpAction',
    menu: 'Selection',
  },
  {
    id: 'copyLineDown',
    label: 'Copy Line Down',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.copyLinesDownAction',
    menu: 'Selection',
  },
  {
    id: 'moveLineUp',
    label: 'Move Line Up',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.moveLinesUpAction',
    menu: 'Selection',
  },
  {
    id: 'moveLineDown',
    label: 'Move Line Down',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.moveLinesDownAction',
    menu: 'Selection',
  },
  {
    id: 'cursorAbove',
    label: 'Add Cursor Above',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.insertCursorAbove',
    menu: 'Selection',
  },
  {
    id: 'cursorBelow',
    label: 'Add Cursor Below',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'editor.action.insertCursorBelow',
    menu: 'Selection',
  },
  {
    id: 'nextOccurrence',
    label: 'Add Next Occurrence',
    mac: 'Cmd+D',
    other: 'Ctrl+D',
    handler: 'editor',
    command: 'editor.action.addSelectionToNextFindMatch',
    menu: 'Selection',
  },
  {
    id: 'allOccurrences',
    label: 'Select All Occurrences',
    mac: 'Cmd+Shift+L',
    other: 'Ctrl+Shift+L',
    handler: 'editor',
    command: 'editor.action.selectHighlights',
    menu: 'Selection',
  },
  // View
  // Restore the actual upstream menu so dynamically contributed, contextual and
  // extension-only commands remain reachable without maintaining a second copy.
  {
    id: 'editorMenu',
    label: 'Toggle Editor Menu',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'workbench.action.toggleMenuBar',
    menu: 'View',
  },
  {
    id: 'commandPalette',
    label: 'Command Palette…',
    mac: 'Cmd+Shift+P',
    other: 'Ctrl+Shift+P',
    handler: 'editor',
    command: 'workbench.action.showCommands',
    menu: 'View',
  },
  {
    id: 'quickOpen',
    label: 'Go to File…',
    mac: 'Cmd+P',
    other: 'Ctrl+P',
    handler: 'editor',
    command: 'workbench.action.quickOpen',
    menu: 'View',
  },
  {
    id: 'workspaceSymbol',
    label: 'Go to Symbol in Workspace…',
    mac: 'Cmd+T',
    other: 'Ctrl+T',
    handler: 'editor',
    command: 'workbench.action.showAllSymbols',
    menu: 'View',
  },
  {
    id: 'explorer',
    label: 'Explorer',
    mac: 'Cmd+Shift+E',
    other: 'Ctrl+Shift+E',
    handler: 'editor',
    command: 'workbench.view.explorer',
    menu: 'View',
  },
  {
    id: 'search',
    label: 'Search',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'workbench.view.search',
    menu: 'View',
  },
  {
    id: 'scm',
    label: 'Source Control',
    mac: 'Ctrl+Shift+G',
    other: 'Ctrl+Shift+G',
    handler: 'editor',
    command: 'workbench.view.scm',
    menu: 'View',
  },
  {
    id: 'extensions',
    label: 'Extensions',
    mac: 'Cmd+Shift+X',
    other: 'Ctrl+Shift+X',
    handler: 'editor',
    command: 'workbench.view.extensions',
    menu: 'View',
  },
  {
    id: 'problems',
    label: 'Problems',
    mac: 'Cmd+Shift+M',
    other: 'Ctrl+Shift+M',
    handler: 'editor',
    command: 'workbench.actions.view.problems',
    menu: 'View',
  },
  {
    id: 'terminal',
    label: 'Terminal',
    mac: 'Ctrl+`',
    other: 'Ctrl+`',
    handler: 'editor',
    command: 'workbench.action.terminal.toggleTerminal',
    menu: 'View',
  },
  {
    id: 'sidebar',
    label: 'Toggle Primary Side Bar',
    mac: 'Cmd+B',
    other: 'Ctrl+B',
    handler: 'editor',
    command: 'workbench.action.toggleSidebarVisibility',
    menu: 'View',
  },
  {
    id: 'bottomPanel',
    label: 'Toggle Bottom Panel',
    mac: 'Cmd+J',
    other: 'Ctrl+J',
    handler: 'editor',
    command: 'workbench.action.togglePanel',
    menu: 'View',
  },
  {
    id: 'settings',
    label: 'Settings',
    mac: 'Cmd+,',
    other: 'Ctrl+,',
    handler: 'editor',
    command: 'workbench.action.openSettings',
    menu: 'View',
  },
  {
    id: 'keybindings',
    label: 'Keyboard Shortcuts',
    mac: null,
    other: null,
    handler: 'editor',
    command: 'workbench.action.openGlobalKeybindings',
    menu: 'View',
  },
  // Shell
  {
    id: 'switchFocus',
    label: 'Switch Focus: Editor, Browser and Agent Hub',
    mac: 'Cmd+Alt+P',
    other: 'Ctrl+Alt+P',
    handler: 'shell',
    shell: 'switchFocus',
    menu: 'View',
  },
  {
    id: 'togglePanel',
    label: 'Toggle Agent Hub Panel',
    mac: TOGGLE_HUB_PANEL_ACCELERATOR.replace('CmdOrCtrl', 'Cmd'),
    other: TOGGLE_HUB_PANEL_ACCELERATOR.replace('CmdOrCtrl', 'Ctrl'),
    handler: 'shell',
    shell: 'togglePanel',
    menu: 'View',
  },
  {
    id: 'toggleBrowser',
    label: 'Toggle Browser',
    mac: TOGGLE_BROWSER_ACCELERATOR.replace('CmdOrCtrl', 'Cmd'),
    other: TOGGLE_BROWSER_ACCELERATOR.replace('CmdOrCtrl', 'Ctrl'),
    handler: 'shell',
    shell: 'toggleBrowser',
    menu: 'View',
  },
  // On Windows and Linux a Code mode window has no Electron menu bar, so the
  // app-level keys the menu carries elsewhere are handled here.
  {
    id: 'cloudMode',
    label: 'Cloud mode',
    mac: null,
    other: 'Ctrl+Shift+1',
    handler: 'shell',
    shell: 'cloudMode',
    only: 'other',
  },
  {
    id: 'codeMode',
    label: 'Code mode',
    mac: null,
    other: 'Ctrl+Shift+2',
    handler: 'shell',
    shell: 'codeMode',
    only: 'other',
  },
  // Quit through the unsaved files check. On Windows this takes Ctrl+Q from the
  // editor's Quick Open View, which stays in the command palette.
  {
    id: 'quit',
    label: 'Quit',
    mac: null,
    other: 'Ctrl+Q',
    handler: 'shell',
    shell: 'quit',
    only: 'other',
  },
];

/** The shortcut's accelerator on `platform`; null when it has none there. */
export function shortcutAccelerator(
  shortcut: CodeModeShortcut,
  platform: NodeJS.Platform,
): string | null {
  if (shortcut.only === 'darwin' && platform !== 'darwin') return null;
  if (shortcut.only === 'other' && platform === 'darwin') return null;
  return platform === 'darwin' ? shortcut.mac : shortcut.other;
}

export type BrowserKeyAction =
  | 'newTab'
  | 'closeTab'
  | 'reload'
  | 'back'
  | 'forward'
  | 'focusAddress'
  | 'devtools'
  | 'nextTab'
  | 'previousTab';

export interface BrowserPaneShortcut {
  id: BrowserKeyAction;
  label: string;
  mac: string;
  other: string;
}

/**
 * Keys with a browser meaning while the debug browser (a page or its address
 * bar) has focus. In the editor the same keys keep the editor's meaning:
 * Cmd/Ctrl+W closes a tab here and an editor there.
 */
export const BROWSER_PANE_SHORTCUTS: readonly BrowserPaneShortcut[] = [
  { id: 'newTab', label: 'New Tab', mac: 'Cmd+T', other: 'Ctrl+T' },
  { id: 'closeTab', label: 'Close Tab', mac: 'Cmd+W', other: 'Ctrl+W' },
  { id: 'reload', label: 'Reload', mac: 'Cmd+R', other: 'Ctrl+R' },
  { id: 'back', label: 'Back', mac: 'Cmd+[', other: 'Ctrl+[' },
  { id: 'forward', label: 'Forward', mac: 'Cmd+]', other: 'Ctrl+]' },
  { id: 'focusAddress', label: 'Focus Address Bar', mac: 'Cmd+L', other: 'Ctrl+L' },
  { id: 'devtools', label: 'Open DevTools', mac: 'Cmd+Alt+I', other: 'Ctrl+Shift+I' },
  { id: 'nextTab', label: 'Next Tab', mac: 'Cmd+Shift+]', other: 'Ctrl+Shift+]' },
  { id: 'previousTab', label: 'Previous Tab', mac: 'Cmd+Shift+[', other: 'Ctrl+Shift+[' },
];

/** The accelerator-to-command map for one platform, for tests and the docs. */
export function shortcutMap(platform: NodeJS.Platform): Array<{
  id: string;
  accelerator: string;
  handler: CodeModeShortcut['handler'];
  target: string;
}> {
  return CODE_MODE_SHORTCUTS.flatMap((s) => {
    const accelerator = shortcutAccelerator(s, platform);
    if (!accelerator) return [];
    return [{ id: s.id, accelerator, handler: s.handler, target: s.command ?? s.shell ?? '' }];
  });
}

interface ParsedAccelerator {
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
  /** The key as the layout names it: an upper case letter, a digit or a punctuation mark. */
  key: string;
}

const PUNCTUATION_CODES: Record<string, string> = {
  '`': 'Backquote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  ';': 'Semicolon',
  "'": 'Quote',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  '-': 'Minus',
  '=': 'Equal',
};

const CODE_PUNCTUATION: Record<string, string> = Object.fromEntries(
  Object.entries(PUNCTUATION_CODES).map(([key, code]) => [code, key]),
);

/** Parse an accelerator into modifiers and the key it names. */
export function parseAccelerator(
  accelerator: string,
  platform: NodeJS.Platform,
): ParsedAccelerator | null {
  const parts = accelerator.split('+');
  // "Cmd++" style plus keys are not used in the table.
  const key = parts.pop();
  if (!key) return null;
  const out: ParsedAccelerator = {
    meta: false,
    control: false,
    alt: false,
    shift: false,
    key: '',
  };
  for (const raw of parts) {
    const mod = raw.toLowerCase();
    if (mod === 'cmd' || mod === 'command' || mod === 'super' || mod === 'meta') out.meta = true;
    else if (mod === 'ctrl' || mod === 'control') out.control = true;
    else if (mod === 'cmdorctrl' || mod === 'commandorcontrol') {
      if (platform === 'darwin') out.meta = true;
      else out.control = true;
    } else if (mod === 'alt' || mod === 'option') out.alt = true;
    else if (mod === 'shift') out.shift = true;
    else return null;
  }
  if (/^[A-Za-z]$/.test(key)) out.key = key.toUpperCase();
  else if (/^[0-9]$/.test(key) || PUNCTUATION_CODES[key]) out.key = key;
  else return null;
  return out;
}

/**
 * The key a press names, following the keyboard layout as Electron's own
 * accelerators do: on AZERTY the key at the QWERTY W position types Z, so
 * Ctrl plus that key is Undo, not Close Editor. Falls back to the physical
 * key only when the layout gives no plain character for it: Option on macOS
 * turns P into a symbol, Shift turns 1 into !, a non-Latin layout types its
 * own letters, and a dead key types nothing.
 */
export function pressedKey(input: Pick<KeyInput, 'key' | 'code'>): string | null {
  const k = input.key;
  if (typeof k === 'string' && k.length === 1) {
    if (/^[A-Za-z]$/.test(k)) return k.toUpperCase();
    if (/^[0-9]$/.test(k) || PUNCTUATION_CODES[k]) return k;
  }
  const letter = /^Key([A-Z])$/.exec(input.code);
  if (letter) return letter[1];
  const digit = /^Digit([0-9])$/.exec(input.code);
  if (digit) return digit[1];
  return CODE_PUNCTUATION[input.code] ?? null;
}

/** The subset of Electron's `Input` the routing reads. */
export interface KeyInput {
  type: string;
  /** The character the layout gives (DOM `key`); preferred over `code`. */
  key?: string;
  /** The physical key (DOM `code`); used when `key` is not a plain character. */
  code: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
}

/** Whether the key press is `accelerator` on `platform`. */
function pressMatches(
  input: KeyInput,
  pressed: string,
  accelerator: string,
  platform: NodeJS.Platform,
): boolean {
  const p = parseAccelerator(accelerator, platform);
  return (
    !!p &&
    p.key === pressed &&
    p.meta === !!input.meta &&
    p.control === !!input.control &&
    p.alt === !!input.alt &&
    p.shift === !!input.shift
  );
}

/** The browser key the press matches on `platform`, if any. */
export function matchBrowserShortcut(
  input: KeyInput,
  platform: NodeJS.Platform,
): BrowserPaneShortcut | null {
  if (input.type !== 'keyDown') return null;
  const pressed = pressedKey(input);
  if (!pressed) return null;
  return (
    BROWSER_PANE_SHORTCUTS.find((s) =>
      pressMatches(input, pressed, platform === 'darwin' ? s.mac : s.other, platform),
    ) ?? null
  );
}

/** The shortcut whose accelerator the key press matches on `platform`, if any. */
export function matchShortcut(input: KeyInput, platform: NodeJS.Platform): CodeModeShortcut | null {
  if (input.type !== 'keyDown') return null;
  const pressed = pressedKey(input);
  if (!pressed) return null;
  for (const s of CODE_MODE_SHORTCUTS) {
    const accelerator = shortcutAccelerator(s, platform);
    if (!accelerator) continue;
    if (pressMatches(input, pressed, accelerator, platform)) return s;
  }
  return null;
}

export type KeyRoute =
  | { action: 'pass' }
  | { action: 'route'; command: EditorCommandId }
  | { action: 'shell'; shell: CodeModeShellAction }
  | { action: 'browser'; browser: BrowserKeyAction };

/**
 * What main does with a key pressed in one of the window's views, before the
 * page or the menu sees it. Anything but `pass` is swallowed. A routed key
 * passes through while the editor extension is not connected, so the editor
 * still gets its own binding.
 */
export function routeKey(
  input: KeyInput,
  opts: { platform: NodeJS.Platform; pane: CodeModePane; editorConnected: boolean },
): KeyRoute {
  const s = matchShortcut(input, opts.platform);
  if (s?.handler === 'shell' && s.shell) return { action: 'shell', shell: s.shell };
  if (opts.pane === 'browser') {
    const b = matchBrowserShortcut(input, opts.platform);
    return b ? { action: 'browser', browser: b.id } : { action: 'pass' };
  }
  if (!s) return { action: 'pass' };
  if (opts.pane === 'panel') {
    // On macOS the menu bar carries the panel's meaning of the key.
    if (s.inPanel && opts.platform !== 'darwin') return { action: 'shell', shell: s.inPanel };
    return { action: 'pass' };
  }
  if (s.handler !== 'route' || !s.command) return { action: 'pass' };
  if (opts.editorConnected) return { action: 'route', command: s.command };
  return s.unready ? { action: 'shell', shell: s.unready } : { action: 'pass' };
}

/** Editor actions that work from chat as well as the editor in the hosted layout. */
export const HOSTED_EDITOR_SHORTCUT_IDS = new Set([
  'closeEditor',
  'newFile',
  'workspaceSymbol',
  'quickOpen',
  'commandPalette',
  'settings',
  'terminal',
]);

export interface CodeModeMenuHandlers {
  /** Which pane of the focused Code mode window has keyboard focus. */
  focusedPane(): CodeModePane | null;
  /** Hosted menus stay in Code mode during a popup, but cannot steal its keys. */
  hosted?: boolean;
  blocked?(): boolean;
  editorReady(): boolean;
  runCommand(command: EditorCommandId): void;
  shell(action: CodeModeShellAction): void;
  /** Undo, redo and select all in the panel's focused text field. */
  panelEdit(action: 'undo' | 'redo' | 'selectAll'): void;
}

type ClickEvent = { triggeredByAccelerator?: boolean };

/**
 * The macOS File, Edit, Selection and View menus while a Code mode window has
 * focus. An editor item clicked with the mouse always reaches the editor; one
 * fired by its key only when the editor has focus, so the panel keeps the key.
 * Editor items are disabled until the editor is ready.
 *
 * `extra` holds the shell's own items for each menu (Open Folder, Cloud mode,
 * and so on); they come first.
 */
export function codeModeMenuTemplate(
  handlers: CodeModeMenuHandlers,
  extra: Partial<Record<ShortcutMenu, MenuItemConstructorOptions[]>> = {},
): MenuItemConstructorOptions[] {
  const ready = handlers.editorReady();
  const item = (s: CodeModeShortcut): MenuItemConstructorOptions => {
    const accelerator =
      handlers.hosted && s.id === 'switchFocus'
        ? CODE_VIEW_FOCUS_ACCELERATOR
        : shortcutAccelerator(s, 'darwin');
    const base: MenuItemConstructorOptions = {
      id: `code-mode:${s.id}`,
      label: s.label,
      ...(accelerator ? { accelerator } : {}),
    };
    if (s.handler === 'shell' && s.shell) {
      const shell = s.shell;
      return {
        ...base,
        click: () => {
          if (!handlers.blocked?.()) handlers.shell(shell);
        },
      };
    }
    const command = s.command!;
    const { inPanel, unready } = s;
    return {
      ...base,
      enabled: ready || (!handlers.hosted && !!unready),
      click: (_item: unknown, _win: unknown, event: ClickEvent) => {
        if (handlers.blocked?.()) return;
        const pane = handlers.focusedPane();
        if (
          event?.triggeredByAccelerator &&
          pane !== 'editor' &&
          !(handlers.hosted && pane === 'panel' && HOSTED_EDITOR_SHORTCUT_IDS.has(s.id))
        ) {
          if (pane === 'panel' && inPanel) handlers.shell(inPanel);
          return;
        }
        if (!handlers.editorReady()) {
          if (!handlers.hosted && unready) handlers.shell(unready);
          return;
        }
        handlers.runCommand(
          handlers.hosted && s.id === 'closeEditor'
            ? 'workbench.action.closeActiveEditor'
            : command,
        );
      },
    };
  };
  const section = (menu: ShortcutMenu) =>
    CODE_MODE_SHORTCUTS.filter((s) => s.menu === menu).map((s) =>
      item(handlers.hosted && s.id === 'togglePanel' ? { ...s, label: 'Toggle Chat Column' } : s),
    );
  // Undo, redo and select all go to whichever pane has focus: the editor's
  // own command there, the text field's native action in the panel.
  const paneEdit = (
    label: string,
    accelerator: string,
    command: EditorCommandId,
    native: 'undo' | 'redo' | 'selectAll',
  ): MenuItemConstructorOptions => ({
    label,
    accelerator,
    click: () => {
      if (!handlers.blocked?.() && handlers.focusedPane() === 'editor' && handlers.editorReady()) {
        handlers.runCommand(command);
      } else handlers.panelEdit(native);
    },
  });
  const sep: MenuItemConstructorOptions = { type: 'separator' };
  const withExtra = (menu: ShortcutMenu, items: MenuItemConstructorOptions[]) => {
    const own = extra[menu] ?? [];
    return own.length ? [...own, sep, ...items] : items;
  };
  return [
    { label: 'File', submenu: withExtra('File', section('File')) },
    {
      label: 'Edit',
      submenu: withExtra('Edit', [
        paneEdit('Undo', 'Cmd+Z', 'undo', 'undo'),
        paneEdit('Redo', 'Shift+Cmd+Z', 'redo', 'redo'),
        sep,
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        sep,
        ...section('Edit'),
      ]),
    },
    {
      label: 'Selection',
      submenu: withExtra('Selection', [
        paneEdit('Select All', 'Cmd+A', 'editor.action.selectAll', 'selectAll'),
        sep,
        ...section('Selection'),
      ]),
    },
    { label: 'View', submenu: withExtra('View', section('View')) },
  ];
}
