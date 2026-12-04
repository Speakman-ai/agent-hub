import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => ({ count: 0 }));

vi.mock('electron', () => {
  class BrowserWindow {
    webContents = {
      ipc: { handle: vi.fn(), on: vi.fn() },
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      send: vi.fn(),
    };
    constructor() {
      created.count += 1;
    }
    on() {}
    once() {}
    show() {}
    focus() {}
    close() {}
    isDestroyed() {
      return false;
    }
    loadFile() {
      return Promise.resolve();
    }
  }
  return { BrowserWindow };
});

import { createEditorImport, type EditorImportDeps } from './editor-import.js';
import { createEditorImportWindows } from './editor-import-window.js';
import type { EditorSource } from './editor-import-sources.js';

const source = {
  id: 'cursor',
  name: 'Cursor',
  userDir: '/x',
  settingsPath: '/x/settings.json',
  keybindingsPath: null,
  snippetFiles: [],
  sourceExtensions: [],
} as unknown as EditorSource;

let root: string;
let deps: EditorImportDeps;

beforeEach(() => {
  created.count = 0;
  root = mkdtempSync(path.join(os.tmpdir(), 'setup-offer-'));
  deps = {
    discover: async () => [source],
    profile: async () => ({ userDir: root, extensionsDir: root }),
    lookupExtensions: async () => new Map(),
    installExtension: async () => {},
    writeFile: async () => {},
    statePath: path.join(root, 'code-mode-import.json'),
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function windows() {
  return createEditorImportWindows({
    flow: createEditorImport(deps),
    html: 'editor-import.html',
    preload: 'p.cjs',
  });
}

describe('import offer shared by first-run setup and the first Code mode window', () => {
  it('setup asks first, so the first Code mode window does not ask again', async () => {
    expect(await windows().claimForSetup()).toBe(true);
    // A later app start, first Code mode window.
    await windows().offerOnce(null);
    expect(created.count).toBe(0);
  });

  it('Code mode asked first, so setup does not ask again', async () => {
    await windows().offerOnce(null);
    expect(created.count).toBe(1);
    expect(await windows().claimForSetup()).toBe(false);
  });

  it('setup does not ask when no editor is installed', async () => {
    deps.discover = async () => [];
    expect(await windows().claimForSetup()).toBe(false);
  });
});
