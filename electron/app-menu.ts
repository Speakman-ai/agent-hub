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

/** Shortcut for View > Toggle Agent Hub Panel; not bound by VS Code by default. */
export const TOGGLE_HUB_PANEL_ACCELERATOR = 'CmdOrCtrl+Alt+A';

/**
 * View > Cloud mode / Code mode. Cloud mode brings back the Hub window; Code
 * mode opens or focuses the current session's editor window. Neither closes
 * the other, so each keeps its state. Toggle Agent Hub Panel collapses or
 * reopens the panel in the focused Code mode window.
 */
export function viewModeMenuItems(handlers: {
  onCloudMode: () => void;
  onCodeMode: () => void;
  onToggleHubPanel: () => void;
}): MenuItemConstructorOptions[] {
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

/**
 * Help menu. Set Up Agent Hub reopens first-run setup at any time; it shows
 * the current status, so it doubles as a check of what agent chat needs.
 * Check for Updates runs an update check now and reports the result.
 */
export function helpMenuTemplate(handlers: {
  onSetUp: () => void;
  onCheckForUpdates: () => void;
}): MenuItemConstructorOptions {
  return {
    role: 'help',
    submenu: [
      { label: SET_UP_MENU_LABEL, click: () => handlers.onSetUp() },
      {
        label: 'Check for Updates…',
        click: () => handlers.onCheckForUpdates(),
      },
    ],
  };
}
