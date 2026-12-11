/** Main-window shortcuts. Legacy Code windows keep their existing bindings. */
import type { MenuItemConstructorOptions } from 'electron';
import { CODE_VIEW_FOCUS_ACCELERATOR } from './app-menu.js';
import {
  CODE_MODE_SHORTCUTS,
  HOSTED_EDITOR_SHORTCUT_IDS,
  shortcutAccelerator,
  type CodeModeShellAction,
  matchShortcut,
  parseAccelerator,
  pressedKey,
  routeKey,
  type CodeModePane,
  type KeyInput,
  type KeyRoute,
} from './code-mode-shortcuts.js';

export const SESSION_VIEW_CHANNEL = 'menu:session-view';
export const SESSION_VIEWS = ['chat', 'code', 'board', 'repo', 'wiki'] as const;
export type SessionView = (typeof SESSION_VIEWS)[number];
/**
 * Chat | Code | Board | Repository are the top bar's Cmd/Ctrl+1/2/3/4, the same keys the page
 * binds (client/src/utils/shortcuts.ts), so they also work while the editor or
 * the debug browser has focus. Wiki is a More page and keeps its chord.
 */
export const SESSION_VIEW_ACCELERATORS: Array<{ view: SessionView; accelerator: string }> = [
  { view: 'chat', accelerator: 'CmdOrCtrl+1' },
  { view: 'code', accelerator: 'CmdOrCtrl+2' },
  { view: 'board', accelerator: 'CmdOrCtrl+3' },
  { view: 'repo', accelerator: 'CmdOrCtrl+4' },
  { view: 'wiki', accelerator: 'CmdOrCtrl+Alt+Shift+4' },
];

const SESSION_VIEW_LABELS: Record<SessionView, string> = {
  chat: 'Chat',
  code: 'Code',
  board: 'Board',
  repo: 'Repository',
  wiki: 'Wiki',
};

export function sessionViewMenuItems(
  show: (view: SessionView) => void,
): MenuItemConstructorOptions[] {
  return SESSION_VIEW_ACCELERATORS.map(({ view, accelerator }) => ({
    label: `${SESSION_VIEW_LABELS[view]} view`,
    accelerator,
    click: () => show(view),
  }));
}

export function matchSessionView(input: KeyInput, platform: NodeJS.Platform): SessionView | null {
  if (input.type !== 'keyDown') return null;
  return (
    SESSION_VIEW_ACCELERATORS.find(({ accelerator }) => {
      const p = parseAccelerator(accelerator, platform)!;
      return (
        p.key === pressedKey(input) &&
        p.meta === !!input.meta &&
        p.control === !!input.control &&
        p.alt === !!input.alt &&
        p.shift === !!input.shift
      );
    })?.view ?? null
  );
}

/** Browser tab keys keep their browser meaning; text editing stays in chat. */
export function routeCodeViewKey(
  input: KeyInput,
  opts: {
    platform: NodeJS.Platform;
    pane: CodeModePane;
    editorConnected: boolean;
    active: boolean;
    blocked: boolean;
  },
): KeyRoute | { action: 'view'; view: SessionView } | { action: 'consume' } {
  if (opts.blocked) return { action: 'pass' };
  const view = matchSessionView(input, opts.platform);
  if (view) return { action: 'view', view };
  if (!opts.active) return { action: 'pass' };
  const focus = parseAccelerator(CODE_VIEW_FOCUS_ACCELERATOR, opts.platform)!;
  if (
    input.type === 'keyDown' &&
    pressedKey(input) === focus.key &&
    input.meta === focus.meta &&
    input.control === focus.control &&
    input.alt === focus.alt &&
    input.shift === focus.shift
  )
    return { action: 'shell', shell: 'switchFocus' };
  const shortcut = matchShortcut(input, opts.platform);
  // The former window-switch keys collide with editor defaults. In the main
  // window only the session-view bindings above switch views.
  if (
    shortcut?.shell === 'cloudMode' ||
    shortcut?.shell === 'codeMode' ||
    shortcut?.shell === 'switchFocus'
  )
    return { action: 'pass' };
  if (opts.pane !== 'browser' && shortcut && HOSTED_EDITOR_SHORTCUT_IDS.has(shortcut.id)) {
    // Consume even while starting: Cmd+W must never close the main window.
    if (!opts.editorConnected) return { action: 'consume' };
    return {
      action: 'route',
      command:
        shortcut.id === 'closeEditor' ? 'workbench.action.closeActiveEditor' : shortcut.command!,
    };
  }
  return routeKey(input, opts);
}

/** Main-window View menu outside the macOS editor menu. Pane items are enabled only in Code. */
export function mainWindowViewMenuItems(handlers: {
  showView(view: SessionView): void;
  shell(action: CodeModeShellAction): void;
  codeActive: boolean;
  toggleEditorMenu?(): void;
  platform: NodeJS.Platform;
}): MenuItemConstructorOptions[] {
  return [
    ...sessionViewMenuItems(handlers.showView),
    ...(handlers.toggleEditorMenu
      ? [
          {
            label: 'Toggle Editor Menu',
            enabled: handlers.codeActive,
            click: () => {
              if (handlers.codeActive) handlers.toggleEditorMenu?.();
            },
          },
        ]
      : []),
    { type: 'separator' },
    ...CODE_MODE_SHORTCUTS.filter((s) =>
      ['switchFocus', 'togglePanel', 'toggleBrowser'].includes(s.id),
    ).map((s) => ({
      label: s.id === 'togglePanel' ? 'Toggle Chat Column' : s.label,
      accelerator:
        s.id === 'switchFocus'
          ? CODE_VIEW_FOCUS_ACCELERATOR
          : (shortcutAccelerator(s, handlers.platform) ?? undefined),
      enabled: handlers.codeActive,
      click: () => {
        if (handlers.codeActive) handlers.shell(s.shell!);
      },
    })),
    { type: 'separator' },
  ];
}
