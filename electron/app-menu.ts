import type { MenuItemConstructorOptions } from 'electron';

/** IPC channel the File > Open Folder… menu item sends to the renderer. */
export const OPEN_FOLDER_CHANNEL = 'menu:open-folder';

/**
 * File menu for the desktop shell. Open Folder… asks the renderer to run its
 * one-step Open Folder flow; the renderer ignores it when connected to a
 * hosted Hub, where opening a local folder does not apply.
 */
export function fileMenuTemplate(onOpenFolder: () => void): MenuItemConstructorOptions {
  return {
    label: 'File',
    submenu: [
      {
        label: 'Open Folder…',
        accelerator: 'CmdOrCtrl+O',
        click: () => onOpenFolder(),
      },
    ],
  };
}

/**
 * View > Cloud mode / Code mode. Cloud mode brings back the Hub window; Code
 * mode opens or focuses the current session's editor window. Neither closes
 * the other, so each keeps its state.
 */
export function viewModeMenuItems(handlers: {
  onCloudMode: () => void;
  onCodeMode: () => void;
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
    { type: 'separator' },
  ];
}
