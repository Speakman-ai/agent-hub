import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverEditorSources,
  editorConfigRoot,
  editorSourceLocations,
  readExtensionManifest,
} from './editor-import-sources.js';

const byId = (locs: ReturnType<typeof editorSourceLocations>) =>
  Object.fromEntries(locs.map((l) => [l.id, l]));

describe('editor source paths per OS', () => {
  it('macOS uses Application Support and dot-folders in home', () => {
    const locs = byId(editorSourceLocations({ platform: 'darwin', home: '/Users/ana', env: {} }));
    expect(locs.cursor.userDir).toBe('/Users/ana/Library/Application Support/Cursor/User');
    expect(locs.cursor.extensionsDir).toBe('/Users/ana/.cursor/extensions');
    expect(locs.vscode.userDir).toBe('/Users/ana/Library/Application Support/Code/User');
    expect(locs.vscode.extensionsDir).toBe('/Users/ana/.vscode/extensions');
    expect(locs['vscode-insiders'].userDir).toBe(
      '/Users/ana/Library/Application Support/Code - Insiders/User',
    );
    expect(locs.vscodium.extensionsDir).toBe('/Users/ana/.vscode-oss/extensions');
  });

  it('Windows uses %APPDATA% and %USERPROFILE% with backslashes', () => {
    const locs = byId(
      editorSourceLocations({
        platform: 'win32',
        home: 'C:\\Users\\ana',
        env: { APPDATA: 'D:\\Roaming' },
      }),
    );
    expect(locs.cursor.userDir).toBe('D:\\Roaming\\Cursor\\User');
    expect(locs.vscode.userDir).toBe('D:\\Roaming\\Code\\User');
    expect(locs.cursor.extensionsDir).toBe('C:\\Users\\ana\\.cursor\\extensions');
    expect(locs.vscode.extensionsDir).toBe('C:\\Users\\ana\\.vscode\\extensions');
  });

  it('Windows without APPDATA falls back to AppData\\Roaming', () => {
    expect(editorConfigRoot({ platform: 'win32', home: 'C:\\Users\\ana', env: {} })).toBe(
      'C:\\Users\\ana\\AppData\\Roaming',
    );
  });

  it('Linux uses ~/.config, or an absolute XDG_CONFIG_HOME', () => {
    expect(
      byId(editorSourceLocations({ platform: 'linux', home: '/home/ana', env: {} })).cursor.userDir,
    ).toBe('/home/ana/.config/Cursor/User');
    const xdg = byId(
      editorSourceLocations({
        platform: 'linux',
        home: '/home/ana',
        env: { XDG_CONFIG_HOME: '/data/cfg' },
      }),
    );
    expect(xdg.vscode.userDir).toBe('/data/cfg/Code/User');
    expect(xdg.vscode.extensionsDir).toBe('/home/ana/.vscode/extensions');
  });

  it('Linux ignores a relative XDG_CONFIG_HOME, as the XDG spec says', () => {
    expect(
      editorConfigRoot({ platform: 'linux', home: '/home/ana', env: { XDG_CONFIG_HOME: 'cfg' } }),
    ).toBe('/home/ana/.config');
  });
});

describe('discoverEditorSources', () => {
  let home: string;
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function write(rel: string, content: string) {
    const file = path.join(home, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  it('lists editors with files on disk and reads the extensions manifest', async () => {
    home = mkdtempSync(path.join(os.tmpdir(), 'ah-import-home-'));
    write('.config/Cursor/User/settings.json', '{}');
    write('.config/Cursor/User/snippets/ts.json', '{}');
    write('.config/Cursor/User/snippets/all.code-snippets', '{}');
    write('.config/Cursor/User/snippets/notes.txt', 'x');
    write(
      '.cursor/extensions/extensions.json',
      JSON.stringify([
        { identifier: { id: 'esbenp.prettier-vscode' }, version: '11.0.0' },
        { identifier: { id: 'Anysphere.cursorpyright' }, version: '1.0.0' },
        { identifier: { id: 'esbenp.prettier-vscode' }, version: '10.0.0' },
        { identifier: { id: 'some.builtin' }, version: '1.0.0', metadata: { isBuiltin: true } },
        { nope: true },
      ]),
    );
    write('.config/Code/User/keybindings.json', '[]');

    const sources = await discoverEditorSources({ platform: 'linux', home, env: {} });
    expect(sources.map((s) => s.id)).toEqual(['cursor', 'vscode']);
    const cursor = sources[0];
    expect(cursor.settingsPath).toBe(path.join(home, '.config/Cursor/User/settings.json'));
    expect(cursor.keybindingsPath).toBeNull();
    expect(cursor.snippetFiles).toEqual(['all.code-snippets', 'ts.json']);
    expect(cursor.sourceExtensions).toEqual([
      { id: 'anysphere.cursorpyright', version: '1.0.0', builtIn: true },
      { id: 'esbenp.prettier-vscode', version: '11.0.0', builtIn: false },
      { id: 'some.builtin', version: '1.0.0', builtIn: true },
    ]);
    expect(sources[1].keybindingsPath).toBe(path.join(home, '.config/Code/User/keybindings.json'));
    expect(sources[1].sourceExtensions).toEqual([]);
  });

  it('finds nothing in an empty home', async () => {
    home = mkdtempSync(path.join(os.tmpdir(), 'ah-import-home-'));
    expect(await discoverEditorSources({ platform: 'linux', home, env: {} })).toEqual([]);
  });

  it('treats a missing or broken manifest as no extensions', async () => {
    home = mkdtempSync(path.join(os.tmpdir(), 'ah-import-home-'));
    expect(await readExtensionManifest(path.join(home, 'nope'))).toEqual([]);
    write('ext/extensions.json', '{not json');
    expect(await readExtensionManifest(path.join(home, 'ext'))).toEqual([]);
  });
});
