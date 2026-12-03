import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditorImport, parseImportChoices, type EditorImportDeps } from './editor-import.js';
import type { EditorSource } from './editor-import-sources.js';

function listTree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
}

describe('editor import flow', () => {
  let root: string;
  let source: EditorSource;
  let deps: EditorImportDeps;
  let profileUser: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'ah-import-flow-'));
    const user = path.join(root, 'Code', 'User');
    mkdirSync(user, { recursive: true });
    writeFileSync(path.join(user, 'settings.json'), '{ "editor.fontSize": 13, }');
    source = {
      id: 'vscode',
      name: 'VS Code',
      userDir: user,
      extensionsDir: path.join(root, '.vscode', 'extensions'),
      settingsPath: path.join(user, 'settings.json'),
      keybindingsPath: null,
      snippetFiles: [],
      sourceExtensions: [
        { id: 'a.one', version: '1', builtIn: false },
        { id: 'b.two', version: '1', builtIn: false },
        { id: 'c.three', version: '1', builtIn: false },
        { id: 'ms-vscode.cpptools', version: '1', builtIn: false },
      ],
    };
    profileUser = path.join(root, 'profile', 'user-data', 'User');
    deps = {
      discover: vi.fn(async () => [source]),
      profile: async () => ({
        userDir: profileUser,
        extensionsDir: path.join(root, 'profile', 'ext'),
      }),
      lookupExtensions: vi.fn(async (ids: string[]) => {
        return new Map(
          ids.map((id) => [
            id,
            id === 'ms-vscode.cpptools'
              ? ({ status: 'not-found' } as const)
              : ({ status: 'found', version: '9' } as const),
          ]),
        );
      }),
      installExtension: vi.fn(async (id: string) => {
        if (id === 'b.two') throw new Error('download failed');
      }),
      writeFile: async (file, content) => writeFileSync(file, content),
      statePath: path.join(root, 'userData', 'code-mode-import.json'),
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('offers once per machine, and only when an editor is found', async () => {
    const flow = createEditorImport(deps);
    const [first, second] = await Promise.all([flow.claimOffer(), flow.claimOffer()]);
    expect([first, second]).toEqual([true, false]);
    expect(await flow.claimOffer()).toBe(false);
    // A fresh app start reads the saved flag.
    expect(await createEditorImport(deps).claimOffer()).toBe(false);
  });

  it('does not offer, or remember an offer, when no editor is installed', async () => {
    const flow = createEditorImport({ ...deps, discover: async () => [] });
    expect(await flow.claimOffer()).toBe(false);
    expect(existsSync(deps.statePath)).toBe(false);
  });

  it('writes nothing to the profile before apply', async () => {
    const flow = createEditorImport(deps);
    await flow.listSources();
    const preview = await flow.preview('vscode');
    expect(preview.plan.settings.add).toEqual([{ key: 'editor.fontSize', value: 13 }]);
    expect(listTree(path.join(root, 'profile'))).toEqual([]);
    expect(deps.installExtension).not.toHaveBeenCalled();
  });

  it('applies only a previewed plan, and one failed install does not stop the rest', async () => {
    const flow = createEditorImport(deps);
    await expect(flow.apply('made-up', parseImportChoices({}))).rejects.toThrow(/Preview/);
    const preview = await flow.preview('vscode');
    const progress = vi.fn();
    const result = await flow.apply(preview.token, parseImportChoices({}), progress);
    expect(deps.installExtension).toHaveBeenCalledTimes(3);
    expect(result.installed).toEqual(['a.one', 'c.three']);
    expect(result.failed).toEqual([{ id: 'b.two', error: 'download failed' }]);
    expect(result.skipped).toEqual([{ id: 'ms-vscode.cpptools', reason: 'not on Open VSX' }]);
    expect(result.settings).toBe(1);
    expect(result.reloadNeeded).toBe(true);
    expect(progress).toHaveBeenCalledWith({
      phase: 'extension',
      id: 'c.three',
      index: 2,
      total: 3,
    });
    // A token is spent once.
    await expect(flow.apply(preview.token, parseImportChoices({}))).rejects.toThrow(/Preview/);
  });

  it('a stale preview is refused and must be previewed again', async () => {
    const flow = createEditorImport(deps);
    const preview = await flow.preview('vscode');
    expect(preview.plan).not.toHaveProperty('snapshot');
    mkdirSync(profileUser, { recursive: true });
    writeFileSync(path.join(profileUser, 'settings.json'), '{ "editor.fontSize": 18 }');
    await expect(flow.apply(preview.token, parseImportChoices({}))).rejects.toThrow(
      /Preview the import again/,
    );
    expect(deps.installExtension).not.toHaveBeenCalled();
    const fresh = await flow.preview('vscode');
    expect(fresh.plan.settings.conflicts).toEqual([
      { key: 'editor.fontSize', current: 18, incoming: 13 },
    ]);
  });

  it('skips installs when the user unticks them', async () => {
    const flow = createEditorImport(deps);
    const preview = await flow.preview('vscode');
    const result = await flow.apply(
      preview.token,
      parseImportChoices({ installExtensions: false }),
    );
    expect(deps.installExtension).not.toHaveBeenCalled();
    expect(result.reloadNeeded).toBe(false);
  });

  it('a rerun after applying shows no changes', async () => {
    deps.installExtension = vi.fn(async () => {
      const ext = path.join(root, 'profile', 'ext');
      mkdirSync(ext, { recursive: true });
      writeFileSync(
        path.join(ext, 'extensions.json'),
        JSON.stringify(
          ['a.one', 'b.two', 'c.three'].map((id) => ({ identifier: { id }, version: '9' })),
        ),
      );
    });
    const flow = createEditorImport(deps);
    await flow.apply((await flow.preview('vscode')).token, parseImportChoices({}));
    const again = (await flow.preview('vscode')).plan;
    expect(again.settings.add).toEqual([]);
    expect(again.settings.conflicts).toEqual([]);
    expect(again.extensionPlan.install).toEqual([]);
    expect(again.extensionPlan.alreadyInstalled).toEqual(['a.one', 'b.two', 'c.three']);
  });
});

describe('parseImportChoices', () => {
  it('defaults to keeping Code mode values and installing extensions', () => {
    expect(parseImportChoices(null)).toEqual({
      overwriteSettings: false,
      overwriteKeybindings: false,
      overwriteSnippets: false,
      installExtensions: true,
    });
    expect(
      parseImportChoices({ overwriteSettings: 'yes', installExtensions: false }),
    ).toMatchObject({
      overwriteSettings: false,
      installExtensions: false,
    });
  });
});
