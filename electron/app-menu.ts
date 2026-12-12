import type { MenuItemConstructorOptions } from 'electron';

/** IPC channel the File > Open Folder… menu item sends to the renderer. */
export const OPEN_FOLDER_CHANNEL = 'menu:open-folder';
/** IPC channel a File > Open Recent item sends to the renderer, with the folder path. */
export const OPEN_RECENT_FOLDER_CHANNEL = 'menu:open-recent-folder';

export interface RecentFoldersMenu {
  folders: string[];
  onOpen(folder: string): void;
  onClear(): void;
}

/**
 * File menu for the desktop shell. Open Folder… asks the renderer to run its
 * one-step Open Folder flow; the renderer ignores it when connected to a
 * hosted Hub, where opening a local folder does not apply. Import Editor
 * Settings… brings Cursor or VS Code settings into Code mode, after a preview.
 * Open Recent lists folders opened before, newest first; picking one reopens
 * its project's last session.
 */
export function fileMenuTemplate(
  onOpenFolder: () => void,
  onImportEditorSettings?: () => void,
  recent?: RecentFoldersMenu,
): MenuItemConstructorOptions {
  const submenu: MenuItemConstructorOptions[] = [
    {
      label: 'Open Folder…',
      accelerator: 'CmdOrCtrl+O',
      click: () => onOpenFolder(),
    },
  ];
  if (recent) submenu.push({ label: 'Open Recent', submenu: openRecentItems(recent) });
  if (onImportEditorSettings) {
    submenu.push(
      { type: 'separator' },
      {
        label: 'Import Editor Settings…',
        click: () => onImportEditorSettings(),
      },
    );
  }
  return { label: 'File', submenu };
}

/** Hosted focus cycle: Alt+Cmd+P is the editor's Preserve Case on macOS. */
export const CODE_VIEW_FOCUS_ACCELERATOR = 'CmdOrCtrl+Alt+Shift+P';

/** Shortcut for View > Toggle Agent Hub Panel; not bound by VS Code by default. */
export const TOGGLE_HUB_PANEL_ACCELERATOR = 'CmdOrCtrl+Alt+A';

/** Shortcut for View > Toggle Browser; not bound by VS Code by default. */
export const TOGGLE_BROWSER_ACCELERATOR = 'CmdOrCtrl+Alt+U';

/**
 * View > Cloud mode / Code mode. Cloud mode brings back the Hub window; Code
 * mode opens or focuses the current session's editor window. Neither closes
 * the other, so each keeps its state. Toggle Agent Hub Panel collapses or
 * reopens the panel in the focused Code mode window; Toggle Browser shows or
 * hides its debug browser.
 */
export function viewModeMenuItems(
  handlers: {
    onCloudMode: () => void;
    onCodeMode: () => void;
    onToggleHubPanel: () => void;
    onToggleBrowser?: () => void;
  },
  opts: { codeMode?: boolean } = {},
): MenuItemConstructorOptions[] {
  // Where the editor cannot run, Code mode is left out of the menu entirely.
  if (opts.codeMode === false) {
    return [
      {
        label: 'Cloud mode',
        accelerator: 'CmdOrCtrl+Shift+1',
        click: () => handlers.onCloudMode(),
      },
      { type: 'separator' },
    ];
  }
  return [
    {
      label: 'Cloud mode',
      accelerator: 'CmdOrCtrl+Shift+1',
      click: () => handlers.onCloudMode(),
    },
    {
      label: 'Code mode',
      accelerator: 'CmdOrCtrl+Shift+2',
      click: () => handlers.onCodeMode(),
    },
    {
      label: 'Toggle Agent Hub Panel',
      accelerator: TOGGLE_HUB_PANEL_ACCELERATOR,
      click: () => handlers.onToggleHubPanel(),
    },
    ...(handlers.onToggleBrowser
      ? [
          {
            label: 'Toggle Browser',
            accelerator: TOGGLE_BROWSER_ACCELERATOR,
            click: () => handlers.onToggleBrowser?.(),
          },
        ]
      : []),
    { type: 'separator' },
  ];
}

export function openRecentItems(recent: RecentFoldersMenu): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = recent.folders.map((folder) => ({
    label: folder,
    click: () => recent.onOpen(folder),
  }));
  if (!items.length) items.push({ label: 'No Recent Folders', enabled: false });
  items.push(
    { type: 'separator' },
    {
      label: 'Clear Recently Opened',
      enabled: recent.folders.length > 0,
      click: () => recent.onClear(),
    },
  );
  return items;
}

export const SET_UP_MENU_LABEL = 'Set Up Agent Hub';

export const REPLAY_TOUR_MENU_LABEL = 'Replay Tour';

/**
 * Help menu. Set Up Agent Hub reopens first-run setup at any time; it shows
 * the current status, so it doubles as a check of what agent chat needs.
 * Replay Tour runs the main app tour again. Check for Updates runs an update
 * check now and reports the result.
 */
export function helpMenuTemplate(handlers: {
  onSetUp: () => void;
  onReplayTour: () => void;
  onCheckForUpdates: () => void;
}): MenuItemConstructorOptions {
  return {
    role: 'help',
    submenu: [
      { label: SET_UP_MENU_LABEL, click: () => handlers.onSetUp() },
      { label: REPLAY_TOUR_MENU_LABEL, click: () => handlers.onReplayTour() },
      {
        label: 'Check for Updates…',
        click: () => handlers.onCheckForUpdates(),
      },
    ],
  };
}

/**
 * Fit the menu to Windows and Linux, where each window carries its own menu
 * bar and there is no application menu: About moves to Help, Quit becomes
 * File > Exit (Quit on Linux), and macOS-only roles go. macOS is unchanged.
 *
 * `appMenuLabel` names the macOS application menu (the first one).
 */
export function adaptMenuForPlatform(
  template: MenuItemConstructorOptions[],
  platform: NodeJS.Platform,
  appMenuLabel: string,
): MenuItemConstructorOptions[] {
  if (platform === 'darwin') return template;
  const MAC_ONLY_ROLES = new Set(['zoom', 'front', 'hide', 'hideOthers', 'unhide', 'services']);
  const appMenu = template.find((m) => m.label === appMenuLabel);
  const appItems = Array.isArray(appMenu?.submenu) ? appMenu.submenu : [];
  const hasAbout = appItems.some((i) => i.role === 'about');
  const hasQuit = appItems.some((i) => i.role === 'quit');
  const strip = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    items
      .filter((i) => !(i.role && MAC_ONLY_ROLES.has(i.role)))
      .map((i) => (Array.isArray(i.submenu) ? { ...i, submenu: strip(i.submenu) } : i));
  return strip(template.filter((m) => m !== appMenu)).map((menu) => {
    const items = Array.isArray(menu.submenu) ? menu.submenu : null;
    if (!items) return menu;
    if (menu.label === 'File' && hasQuit) {
      return {
        ...menu,
        submenu: [
          ...items,
          { type: 'separator' },
          { role: 'quit', label: platform === 'win32' ? 'Exit' : 'Quit' },
        ],
      };
    }
    if (menu.role === 'help' && hasAbout) {
      return {
        ...menu,
        submenu: [
          ...items,
          { type: 'separator' },
          { role: 'about', label: `About ${appMenuLabel}` },
        ],
      };
    }
    return menu;
  });
}
