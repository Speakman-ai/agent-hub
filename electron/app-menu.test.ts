import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  OPEN_FOLDER_CHANNEL,
  OPEN_RECENT_FOLDER_CHANNEL,
  TOGGLE_HUB_PANEL_ACCELERATOR,
  SET_UP_MENU_LABEL,
  fileMenuTemplate,
  helpMenuTemplate,
  viewModeMenuItems,
} from './app-menu.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('File menu', () => {
  it('offers Open Folder… on CmdOrCtrl+O and calls the handler on click', () => {
    const onOpenFolder = vi.fn();
    const menu = fileMenuTemplate(onOpenFolder);
    expect(menu.label).toBe('File');
    const items = menu.submenu as Array<{
      label?: string;
      accelerator?: string;
      click?: () => void;
    }>;
    const open = items.find((i) => i.label === 'Open Folder…');
    expect(open?.accelerator).toBe('CmdOrCtrl+O');
    open?.click?.();
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
  });

  it('main process sends, and preload listens on, the same channel', () => {
    const main = readFileSync(path.join(here, 'main.ts'), 'utf8');
    const preload = readFileSync(path.join(here, 'preload.cjs'), 'utf8');
    expect(main).toMatch(/webContents\.send\(OPEN_FOLDER_CHANNEL\)/);
    expect(preload).toContain(`'${OPEN_FOLDER_CHANNEL}'`);
  });
});

describe('File > Open Recent', () => {
  type Item = {
    label?: string;
    type?: string;
    enabled?: boolean;
    click?: () => void;
    submenu?: Item[];
  };
  const openRecent = (folders: string[], onOpen = vi.fn(), onClear = vi.fn()) => {
    const items = fileMenuTemplate(vi.fn(), undefined, { folders, onOpen, onClear })
      .submenu as Item[];
    return items.find((i) => i.label === 'Open Recent')!.submenu!;
  };

  it('lists the folders in the given order and opens the one picked', () => {
    const onOpen = vi.fn();
    const items = openRecent(['/home/me/b', '/home/me/a'], onOpen);
    expect(items.map((i) => i.label ?? i.type)).toEqual([
      '/home/me/b',
      '/home/me/a',
      'separator',
      'Clear Recently Opened',
    ]);
    items[1].click?.();
    expect(onOpen).toHaveBeenCalledWith('/home/me/a');
  });

  it('clears the list, and disables Clear when there is nothing to clear', () => {
    const onClear = vi.fn();
    openRecent(['/x'], vi.fn(), onClear)
      .find((i) => i.label === 'Clear Recently Opened')
      ?.click?.();
    expect(onClear).toHaveBeenCalledTimes(1);
    const empty = openRecent([]);
    expect(empty[0]).toMatchObject({ label: 'No Recent Folders', enabled: false });
    expect(empty.find((i) => i.label === 'Clear Recently Opened')?.enabled).toBe(false);
  });

  it('main sends, and preload listens on, the same channels', async () => {
    const { RECENT_FOLDERS_ADD_CHANNEL } = await import('./recent-folders.js');
    const main = readFileSync(path.join(here, 'main.ts'), 'utf8');
    const preload = readFileSync(path.join(here, 'preload.cjs'), 'utf8');
    expect(main).toMatch(/send\(OPEN_RECENT_FOLDER_CHANNEL, folder\)/);
    expect(main).toContain('ipcMain.handle(RECENT_FOLDERS_ADD_CHANNEL');
    expect(preload).toContain(`'${OPEN_RECENT_FOLDER_CHANNEL}'`);
    expect(preload).toContain(`'${RECENT_FOLDERS_ADD_CHANNEL}'`);
  });
});

describe('File > Import Editor Settings…', () => {
  it('appears when a handler is given and calls it on click', () => {
    const onImport = vi.fn();
    const items = fileMenuTemplate(vi.fn(), onImport).submenu as Array<{
      label?: string;
      click?: () => void;
    }>;
    const item = items.find((i) => i.label === 'Import Editor Settings…');
    item?.click?.();
    expect(onImport).toHaveBeenCalledTimes(1);
    const without = fileMenuTemplate(vi.fn()).submenu as Array<{ label?: string }>;
    expect(without.some((i) => i.label === 'Import Editor Settings…')).toBe(false);
  });

  it('the import page preload uses the channels main handles', async () => {
    const { EDITOR_IMPORT_CHANNELS } = await import('./editor-import-window.js');
    const preload = readFileSync(path.join(here, 'editor-import-preload.cjs'), 'utf8');
    for (const channel of Object.values(EDITOR_IMPORT_CHANNELS)) {
      expect(preload).toContain(`'${channel}'`);
    }
  });
});

describe('View > Cloud mode / Code mode', () => {
  it('offers both modes with shortcuts and calls the matching handler', () => {
    const onCloudMode = vi.fn();
    const onCodeMode = vi.fn();
    const items = viewModeMenuItems({
      onCloudMode,
      onCodeMode,
      onToggleHubPanel: vi.fn(),
    }) as Array<{
      label?: string;
      accelerator?: string;
      click?: () => void;
    }>;
    const cloud = items.find((i) => i.label === 'Cloud mode');
    const code = items.find((i) => i.label === 'Code mode');
    expect(cloud?.accelerator).toBe('CmdOrCtrl+Shift+1');
    expect(code?.accelerator).toBe('CmdOrCtrl+Shift+2');
    code?.click?.();
    expect(onCodeMode).toHaveBeenCalledTimes(1);
    expect(onCloudMode).not.toHaveBeenCalled();
    cloud?.click?.();
    expect(onCloudMode).toHaveBeenCalledTimes(1);
  });
});

describe('View > Toggle Agent Hub Panel', () => {
  it('has a shortcut and calls the toggle handler', () => {
    const onToggleHubPanel = vi.fn();
    const items = viewModeMenuItems({
      onCloudMode: vi.fn(),
      onCodeMode: vi.fn(),
      onToggleHubPanel,
    }) as Array<{ label?: string; accelerator?: string; click?: () => void }>;
    const toggle = items.find((i) => i.label === 'Toggle Agent Hub Panel');
    expect(toggle?.accelerator).toBe(TOGGLE_HUB_PANEL_ACCELERATOR);
    toggle?.click?.();
    expect(onToggleHubPanel).toHaveBeenCalledTimes(1);
  });
});

describe('Help menu', () => {
  it('reopens first-run setup beside Check for Updates', () => {
    const onSetUp = vi.fn();
    const onCheckForUpdates = vi.fn();
    const menu = helpMenuTemplate({ onSetUp, onCheckForUpdates });
    expect(menu.role).toBe('help');
    const items = menu.submenu as Array<{ label?: string; click?: () => void }>;
    expect(items.map((i) => i.label)).toEqual([SET_UP_MENU_LABEL, 'Check for Updates…']);
    items[0].click?.();
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(onCheckForUpdates).not.toHaveBeenCalled();
  });

  it('main opens the desktop-setup view from Help', () => {
    const main = readFileSync(path.join(here, 'main.ts'), 'utf8');
    expect(main).toMatch(/onSetUp: \(\) => void openSettingsView\('desktop-setup'\)/);
  });
});
