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
