import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  OPEN_FOLDER_CHANNEL,
  TOGGLE_HUB_PANEL_ACCELERATOR,
  fileMenuTemplate,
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
