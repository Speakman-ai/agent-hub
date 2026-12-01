import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import { OPEN_FOLDER_CHANNEL, fileMenuTemplate } from './app-menu.js';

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
