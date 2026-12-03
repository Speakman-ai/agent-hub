import type { MenuItemConstructorOptions } from 'electron';

/** IPC channel the File > Open Folder… menu item sends to the renderer. */
export const OPEN_FOLDER_CHANNEL = 'menu:open-folder';

/**
 * File menu for the desktop shell. Open Folder… asks the renderer to run its
 * one-step Open Folder flow; the renderer ignores it when connected to a
 * hosted Hub, where opening a local folder does not apply. Import Editor
 * Settings… brings Cursor or VS Code settings into Code mode, after a preview.
 */
export function fileMenuTemplate(
  onOpenFolder: () => void,
  onImportEditorSettings?: () => void,
): MenuItemConstructorOptions {
  const submenu: MenuItemConstructorOptions[] = [
    {
      label: 'Open Folder…',
      accelerator: 'CmdOrCtrl+O',
      click: () => onOpenFolder(),
    },
  ];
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
