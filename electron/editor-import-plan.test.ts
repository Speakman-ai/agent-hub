import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  statSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_IMPORT_CHOICES,
  applyImportFiles,
  applyKeybindingEdits,
  applySettingsEdits,
  canonicalKey,
  buildImportPlan,
  droppedSettingReason,
  parseJsonc,
  planExtensions,
  planKeybindings,
  planSettings,
  type CodeModeProfile,
  type ExtensionLookup,
} from './editor-import-plan.js';
import type { EditorSource } from './editor-import-sources.js';

const CURSOR_SETTINGS = `{
  // Theme from Cursor
  "workbench.colorTheme": "One Dark Pro",
  "editor.fontSize": 14,
  "editor.tabSize": 2, /* block comment */
  "cursor.cpp.enablePartialAccepts": true,
  "telemetry.telemetryLevel": "off",
  "redhat.telemetry.enabled": false,
  "settingsSync.ignoredSettings": [],
  "update.mode": "none",
  "remote.SSH.remotePlatform": {},
  "window.titleBarStyle": "custom",
  "window.commandCenter": true,
  "[python]": { "editor.formatOnSave": true, },
}
`;

describe('parseJsonc', () => {
  it('accepts comments and trailing commas', () => {
    const r = parseJsonc(CURSOR_SETTINGS, {});
    expect(r.ok).toBe(true);
    expect((r as { value: Record<string, unknown> }).value['[python]']).toEqual({
      'editor.formatOnSave': true,
    });
  });

  it('reports syntax errors instead of guessing', () => {
    expect(parseJsonc('{"a": }', {}).ok).toBe(false);
  });

  it('treats a blank file as the fallback', () => {
    expect(parseJsonc('  \n', [])).toEqual({ ok: true, value: [] });
  });

  it('treats a file with only comments as the fallback', () => {
    expect(parseJsonc('// Place your key bindings in this file\n', [])).toEqual({
      ok: true,
      value: [],
    });
  });

  it('rejects a top level of the wrong kind', () => {
    expect(parseJsonc('[]', {})).toEqual({
      ok: false,
      error: 'top-level array where an object belongs',
    });
    expect(parseJsonc('{}', [])).toEqual({
      ok: false,
      error: 'top-level object where an array belongs',
    });
    expect(parseJsonc('null', {}).ok).toBe(false);
    expect(parseJsonc('"x"', []).ok).toBe(false);
  });
});

describe('settings merge', () => {
  it('lists keys to add, conflicts, unchanged and dropped with reasons', () => {
    const plan = planSettings(CURSOR_SETTINGS, '{ "editor.fontSize": 16, "editor.tabSize": 2 }');
    expect(plan.error).toBeNull();
    expect(plan.add.map((a) => a.key)).toEqual([
      'workbench.colorTheme',
      'window.commandCenter',
      '[python]',
    ]);
    expect(plan.conflicts).toEqual([{ key: 'editor.fontSize', current: 16, incoming: 14 }]);
    expect(plan.unchanged).toBe(1);
    expect(Object.fromEntries(plan.dropped.map((d) => [d.key, d.reason]))).toEqual({
      'cursor.cpp.enablePartialAccepts': 'Cursor only',
      'telemetry.telemetryLevel': 'telemetry',
      'redhat.telemetry.enabled': 'telemetry',
      'settingsSync.ignoredSettings': 'settings sync',
      'update.mode': 'app updates',
      'remote.SSH.remotePlatform': 'remote development',
      'window.titleBarStyle': 'desktop window only',
    });
  });

  it('drops the settings Agent Hub enforces, so an import cannot turn Copilot or trust back on', () => {
    expect(droppedSettingReason('chat.disableAIFeatures')).toBe('set by Agent Hub');
    expect(droppedSettingReason('security.workspace.trust.enabled')).toBe('set by Agent Hub');
    expect(droppedSettingReason('github.copilot.enable')).toBe('Copilot is off in Code mode');
    expect(droppedSettingReason('editor.inlineSuggest.enabled')).toBeNull();
  });

  it('does not drop editor keys that merely mention the cursor', () => {
    expect(droppedSettingReason('editor.cursorStyle')).toBeNull();
  });

  it('keeps Code mode values by default and replaces them when chosen', () => {
    const target = '{\n    // mine\n    "editor.fontSize": 16\n}\n';
    const plan = planSettings(CURSOR_SETTINGS, target);
    const kept = applySettingsEdits(target, plan, false);
    const keptValue = parseJsonc(kept.text, {}) as { value: Record<string, unknown> };
    expect(keptValue.value['editor.fontSize']).toBe(16);
    expect(keptValue.value['workbench.colorTheme']).toBe('One Dark Pro');
    expect(kept.text).toContain('// mine');
    expect(kept.count).toBe(plan.add.length);

    const replaced = applySettingsEdits(target, plan, true);
    expect(
      (parseJsonc(replaced.text, {}) as { value: Record<string, unknown> }).value[
        'editor.fontSize'
      ],
    ).toBe(14);
    expect(replaced.count).toBe(plan.add.length + 1);
  });

  it('refuses to edit a Code mode settings.json that does not parse', () => {
    const plan = planSettings(CURSOR_SETTINGS, '{ "a": ');
    expect(plan.error).toMatch(/Code mode settings.json/);
    expect(plan.add).toEqual([]);
  });
});

describe('keybindings merge', () => {
  const source = `[
    // Cursor keys
    { "key": "cmd+k", "command": "aipopup.action.modal.generate" },
    { "key": "cmd+i", "command": "composer.startComposerPrompt" },
    { "key": "cmd+shift+d", "command": "editor.action.copyLinesDownAction" },
    { "key": "cmd+b", "command": "workbench.action.toggleSidebarVisibility", "when": "editorFocus" },
    { "key": "ctrl+g", "command": "workbench.action.gotoLine" },
  ]`;
  const target = `[
    { "key": "cmd+b", "command": "editor.action.blockComment", "when": "editorFocus" },
    { "key": "ctrl+g", "command": "workbench.action.gotoLine" }
  ]`;

  it('adds new ones, flags clashes, drops Cursor commands', () => {
    const plan = planKeybindings(source, target);
    expect(plan.add.map((k) => k.command)).toEqual(['editor.action.copyLinesDownAction']);
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0].incoming.command).toBe('workbench.action.toggleSidebarVisibility');
    expect(plan.conflicts[0].current[0].command).toBe('editor.action.blockComment');
    expect(plan.dropped.map((d) => d.binding.command)).toEqual([
      'aipopup.action.modal.generate',
      'composer.startComposerPrompt',
    ]);
    expect(plan.unchanged).toBe(1);
  });

  it('keeps clashing Code mode bindings by default, replaces them when chosen', () => {
    const plan = planKeybindings(source, target);
    const kept = parseJsonc(applyKeybindingEdits(target, plan, false).text, []) as {
      value: Array<{ command: string }>;
    };
    // New bindings go first in source order, so the Code mode ones win overlaps.
    expect(kept.value.map((k) => k.command)).toEqual([
      'editor.action.copyLinesDownAction',
      'workbench.action.toggleSidebarVisibility',
      'editor.action.blockComment',
      'workbench.action.gotoLine',
    ]);
    const replaced = parseJsonc(applyKeybindingEdits(target, plan, true).text, []) as {
      value: Array<{ command: string }>;
    };
    // The source block goes last in its own order; nothing else is removed.
    expect(replaced.value.map((k) => k.command)).toEqual([
      'editor.action.blockComment',
      'editor.action.copyLinesDownAction',
      'workbench.action.toggleSidebarVisibility',
      'workbench.action.gotoLine',
    ]);
  });
});

describe('canonical shortcuts', () => {
  it('ignores modifier order, separators and cmd/win/meta spelling', () => {
    expect(canonicalKey('shift+ctrl+p')).toBe('ctrl+shift+p');
    expect(canonicalKey('Ctrl-Shift-P')).toBe('ctrl+shift+p');
    expect(canonicalKey('cmd+alt+k  win+shift+c')).toBe('alt+meta+k shift+meta+c');
    expect(canonicalKey('ctrl+[KeyA]')).toBe('ctrl+[keya]');
  });

  it('treats differently ordered modifiers as the same shortcut, on import and rerun', () => {
    const commands = (text: string) =>
      (parseJsonc(text, []) as { value: Array<{ command: string }> }).value.map((k) => k.command);
    const source = '[{ "key": "shift+ctrl+p", "command": "A" }]';
    let target = '[{ "key": "ctrl+shift+p", "command": "B" }]';
    const first = planKeybindings(source, target);
    expect(first.add).toEqual([]);
    expect(first.conflicts.map((c) => c.incoming.command)).toEqual(['A']);
    target = applyKeybindingEdits(target, first, false).text;
    expect(commands(target)).toEqual(['A', 'B']);
    const rerun = planKeybindings(source, target);
    expect(rerun.unchanged).toBe(0);
    expect(rerun.conflicts.map((c) => c.present)).toEqual([true]);
    const settled = planKeybindings(source, applyKeybindingEdits(target, rerun, true).text);
    expect(settled.conflicts).toEqual([]);
    expect(settled.unchanged).toBe(1);
  });

  it('counts the same binding spelled differently as unchanged', () => {
    const plan = planKeybindings(
      '[{ "key": "shift+cmd+k", "command": "A" }]',
      '[{ "key": "meta+shift+k", "command": "A" }]',
    );
    expect(plan.unchanged).toBe(1);
    expect(plan.add).toEqual([]);
  });
});

describe('keybindings with overlapping conditions or chords', () => {
  it('flags an unconditional binding against a conditional one on the same key', () => {
    const target = '[{ "key": "ctrl+b", "command": "mine", "when": "editorTextFocus" }]';
    const source = '[{ "key": "ctrl+b", "command": "theirs" }]';
    const plan = planKeybindings(source, target);
    expect(plan.add).toEqual([]);
    expect(plan.conflicts.map((c) => c.incoming.command)).toEqual(['theirs']);
    const kept = parseJsonc(applyKeybindingEdits(target, plan, false).text, []) as {
      value: Array<{ command: string }>;
    };
    expect(kept.value.map((k) => k.command)).toEqual(['theirs', 'mine']);
    const replaced = parseJsonc(applyKeybindingEdits(target, plan, true).text, []) as {
      value: Array<{ command: string }>;
    };
    expect(replaced.value.map((k) => k.command)).toEqual(['mine', 'theirs']);
  });

  it('flags a chord that starts with an existing binding key', () => {
    const plan = planKeybindings(
      '[{ "key": "ctrl+k ctrl+c", "command": "theirs" }]',
      '[{ "key": "ctrl+k", "command": "mine" }]',
    );
    expect(plan.conflicts).toHaveLength(1);
  });

  it('keeps a binding both editors share when overwriting, in source order', () => {
    const a = '{ "key": "ctrl+b", "command": "A", "when": "editorTextFocus" }';
    const b = '{ "key": "ctrl+b", "command": "B", "when": "terminalFocus" }';
    const target = `[${a}]`;
    const source = `[${a}, ${b}]`;
    const plan = planKeybindings(source, target);
    expect(plan.unchanged).toBe(1);
    expect(plan.conflicts.map((c) => c.incoming.command)).toEqual(['B']);
    const commands = (overwrite: boolean) =>
      (
        parseJsonc(applyKeybindingEdits(target, plan, overwrite).text, []) as {
          value: Array<{ command: string }>;
        }
      ).value.map((k) => k.command);
    expect(commands(true)).toEqual(['A', 'B']);
    expect(commands(false)).toEqual(['B', 'A']);
  });

  it('overwrite never removes a Code mode binding the source does not have', () => {
    const target =
      '[{ "key": "ctrl+b", "command": "mine" }, { "key": "ctrl+q", "command": "other" }]';
    const plan = planKeybindings('[{ "key": "ctrl+b", "command": "theirs" }]', target);
    const out = parseJsonc(applyKeybindingEdits(target, plan, true).text, []) as {
      value: Array<{ command: string }>;
    };
    expect(out.value.map((k) => k.command)).toEqual(['mine', 'other', 'theirs']);
  });

  it('changes nothing when every source binding is already there', () => {
    const target = '[{ "key": "ctrl+b", "command": "mine" }]';
    const plan = planKeybindings(target, target);
    expect(applyKeybindingEdits(target, plan, true)).toEqual({ text: target, count: 0 });
  });

  it('a default import followed by an overwrite rerun makes the source win', () => {
    const commands = (text: string) =>
      (parseJsonc(text, []) as { value: Array<{ command: string }> }).value.map((k) => k.command);
    const source = '[{ "key": "ctrl+b", "command": "A" }]';
    let target = '[{ "key": "ctrl+b", "command": "B" }]';

    const first = planKeybindings(source, target);
    target = applyKeybindingEdits(target, first, false).text;
    expect(commands(target)).toEqual(['A', 'B']);

    // A is in the file but B still overrides it: a conflict, not unchanged.
    const rerun = planKeybindings(source, target);
    expect(rerun.unchanged).toBe(0);
    expect(rerun.conflicts).toEqual([
      {
        incoming: { key: 'ctrl+b', command: 'A' },
        current: [{ key: 'ctrl+b', command: 'B' }],
        present: true,
      },
    ]);
    // Keeping Code mode's binding again changes nothing.
    expect(applyKeybindingEdits(target, rerun, false)).toEqual({ text: target, count: 0 });

    const overwritten = applyKeybindingEdits(target, rerun, true);
    expect(overwritten.count).toBe(1);
    expect(commands(overwritten.text)).toEqual(['B', 'A']);

    // Once the source wins, a further rerun has nothing left to do.
    const settled = planKeybindings(source, overwritten.text);
    expect(settled.conflicts).toEqual([]);
    expect(settled.unchanged).toBe(1);
  });

  it('a source binding overridden by a later source binding is not a conflict', () => {
    const a = '{ "key": "ctrl+b", "command": "A" }';
    const b = '{ "key": "ctrl+b", "command": "B" }';
    const plan = planKeybindings(`[${a}, ${b}]`, `[${b}]`);
    expect(plan.conflicts).toEqual([]);
    expect(plan.add.map((k) => k.command)).toEqual(['A']);
    expect(plan.unchanged).toBe(1);
    const commands = (
      parseJsonc(applyKeybindingEdits(`[${b}]`, plan, false).text, []) as {
        value: Array<{ command: string }>;
      }
    ).value.map((k) => k.command);
    expect(commands).toEqual(['A', 'B']);
  });

  it('never lets a plain addition land after an existing binding', () => {
    const target = '[{ "key": "ctrl+a", "command": "mine" }]';
    const plan = planKeybindings('[{ "key": "ctrl+z", "command": "theirs" }]', target);
    const out = parseJsonc(applyKeybindingEdits(target, plan, false).text, []) as {
      value: Array<{ command: string }>;
    };
    expect(out.value.map((k) => k.command)).toEqual(['theirs', 'mine']);
  });
});

describe('keybindings with args', () => {
  const target = '[{ "key": "ctrl+1", "command": "type", "args": { "text": "A" } }]';
  const source = '[{ "key": "ctrl+1", "command": "type", "args": { "text": "B" } }]';

  it('treats the same command with other args as a clash, kept by default', () => {
    const plan = planKeybindings(source, target);
    expect(plan.add).toEqual([]);
    expect(plan.conflicts).toHaveLength(1);
    const kept = parseJsonc(applyKeybindingEdits(target, plan, false).text, []) as {
      value: Array<{ args: { text: string } }>;
    };
    expect(kept.value.map((k) => k.args.text)).toEqual(['B', 'A']);
    const replaced = parseJsonc(applyKeybindingEdits(target, plan, true).text, []) as {
      value: Array<{ args: { text: string } }>;
    };
    expect(replaced.value.map((k) => k.args.text)).toEqual(['A', 'B']);
  });

  it('counts an identical binding with identical args as unchanged', () => {
    const plan = planKeybindings(target, target);
    expect(plan.unchanged).toBe(1);
    expect(plan.conflicts).toEqual([]);
  });
});

describe('extension plan', () => {
  const source = {
    name: 'Cursor',
    sourceExtensions: [
      { id: 'anysphere.cursorpyright', version: '1', builtIn: true },
      { id: 'esbenp.prettier-vscode', version: '11', builtIn: false },
      { id: 'ms-python.vscode-pylance', version: '2', builtIn: false },
      { id: 'dbaeumer.vscode-eslint', version: '3', builtIn: false },
      { id: 'flaky.ext', version: '1', builtIn: false },
    ],
  } as unknown as EditorSource;

  it('installs found ones and lists skipped ids with reasons', () => {
    const lookups = new Map<string, ExtensionLookup>([
      ['esbenp.prettier-vscode', { status: 'found', version: '12.4.0' }],
      ['ms-python.vscode-pylance', { status: 'not-found' }],
      ['flaky.ext', { status: 'error', error: 'ETIMEDOUT' }],
    ]);
    const plan = planExtensions(source, new Set(['dbaeumer.vscode-eslint']), lookups);
    expect(plan.install).toEqual([{ id: 'esbenp.prettier-vscode', version: '12.4.0' }]);
    expect(plan.alreadyInstalled).toEqual(['dbaeumer.vscode-eslint']);
    expect(plan.skipped).toEqual([
      { id: 'anysphere.cursorpyright', reason: 'built into Cursor' },
      { id: 'ms-python.vscode-pylance', reason: 'not on Open VSX' },
      { id: 'flaky.ext', reason: 'Open VSX lookup failed: ETIMEDOUT' },
    ]);
  });
});

describe('applying with fixture files', () => {
  let root: string;
  let source: EditorSource;
  let profile: CodeModeProfile;
  const writeFile = async (file: string, content: string) => writeFileSync(file, content);

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'ah-import-plan-'));
    const srcUser = path.join(root, 'Cursor', 'User');
    mkdirSync(path.join(srcUser, 'snippets'), { recursive: true });
    writeFileSync(path.join(srcUser, 'settings.json'), CURSOR_SETTINGS);
    writeFileSync(
      path.join(srcUser, 'keybindings.json'),
      '[{ "key": "ctrl+g", "command": "x.y" },]',
    );
    writeFileSync(path.join(srcUser, 'snippets', 'new.json'), '{"a":1}');
    writeFileSync(path.join(srcUser, 'snippets', 'both.json'), '{"from":"cursor"}');
    writeFileSync(path.join(srcUser, 'snippets', 'same.json'), '{"s":1}');
    source = {
      id: 'cursor',
      name: 'Cursor',
      userDir: srcUser,
      extensionsDir: path.join(root, 'ext'),
      settingsPath: path.join(srcUser, 'settings.json'),
      keybindingsPath: path.join(srcUser, 'keybindings.json'),
      snippetFiles: ['both.json', 'new.json', 'same.json'],
      sourceExtensions: [],
    };
    profile = { userDir: path.join(root, 'profile', 'User'), extensionsDir: path.join(root, 'pe') };
    mkdirSync(path.join(profile.userDir, 'snippets'), { recursive: true });
    writeFileSync(path.join(profile.userDir, 'settings.json'), '{ "editor.fontSize": 16 }');
    writeFileSync(path.join(profile.userDir, 'snippets', 'both.json'), '{"mine":true}');
    writeFileSync(path.join(profile.userDir, 'snippets', 'same.json'), '{"s":1}');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const plan = () =>
    buildImportPlan({ source, profile, installedExtensions: new Set(), lookups: new Map() });

  it('plans snippets: add new, flag differing, count same', async () => {
    const p = await plan();
    expect(p.snippets).toEqual({
      add: [
        {
          name: 'new.json',
          current: '',
          incoming: '{"a":1}',
          snippets: { added: ['a'], changed: [], removed: [] },
        },
      ],
      conflicts: [
        {
          name: 'both.json',
          current: '{"mine":true}',
          incoming: '{"from":"cursor"}',
          snippets: { added: ['from'], changed: [], removed: ['mine'] },
        },
      ],
      unchanged: 1,
      failed: [],
    });
  });

  it('leaves out a snippet file it cannot read instead of treating it as missing', async () => {
    // A directory in place of the file fails the read with EISDIR, not ENOENT,
    // and does so even when the tests run as root.
    source.snippetFiles = [...source.snippetFiles, 'locked.json'];
    writeFileSync(path.join(source.userDir, 'snippets', 'locked.json'), '{"from":"cursor"}');
    const locked = path.join(profile.userDir, 'snippets', 'locked.json');
    mkdirSync(locked);
    const p = await plan();
    expect(p.snippets.add.map((f) => f.name)).toEqual(['new.json']);
    expect(p.snippets.conflicts.map((f) => f.name)).toEqual(['both.json']);
    expect(p.snippets.failed).toEqual([{ name: 'locked.json', error: expect.any(String) }]);
    expect(p.snapshot[locked]).toBeUndefined();

    const result = await applyImportFiles({
      plan: p,
      source,
      profile,
      choices: { ...DEFAULT_IMPORT_CHOICES, overwriteSnippets: true },
      writeFile,
    });
    expect(result.snippets).toBe(2);
    expect(statSync(locked).isDirectory()).toBe(true);
  });

  it('imports the other sections when settings.json cannot be read', async () => {
    const settingsFile = path.join(profile.userDir, 'settings.json');
    rmSync(settingsFile);
    mkdirSync(settingsFile);
    const p = await plan();
    expect(p.settings.error).toMatch(/Could not read settings.json/);
    expect(p.snapshot[settingsFile]).toBeUndefined();

    const result = await applyImportFiles({
      plan: p,
      source,
      profile,
      choices: { ...DEFAULT_IMPORT_CHOICES, overwriteSettings: true },
      writeFile,
    });
    expect(result).toMatchObject({ settings: 0, keybindings: 1, snippets: 1 });
    expect(statSync(settingsFile).isDirectory()).toBe(true);
    expect(existsSync(path.join(profile.userDir, 'settings.before-import.json'))).toBe(false);
    expect(existsSync(path.join(profile.userDir, 'snippets', 'new.json'))).toBe(true);
  });

  it('imports the other sections when keybindings.json cannot be read', async () => {
    const keybindings = path.join(profile.userDir, 'keybindings.json');
    mkdirSync(keybindings);
    const p = await plan();
    expect(p.keybindings.error).toMatch(/Could not read keybindings.json/);

    const result = await applyImportFiles({
      plan: p,
      source,
      profile,
      choices: DEFAULT_IMPORT_CHOICES,
      writeFile,
    });
    expect(result.keybindings).toBe(0);
    expect(result.settings).toBeGreaterThan(0);
    expect(result.snippets).toBe(1);
    expect(statSync(keybindings).isDirectory()).toBe(true);
  });

  it('still refuses a stale settings.json when keybindings.json cannot be read', async () => {
    mkdirSync(path.join(profile.userDir, 'keybindings.json'));
    const p = await plan();
    const settingsFile = path.join(profile.userDir, 'settings.json');
    writeFileSync(settingsFile, '{ "editor.fontSize": 18 }');
    await expect(
      applyImportFiles({ plan: p, source, profile, choices: DEFAULT_IMPORT_CHOICES, writeFile }),
    ).rejects.toThrow(/settings.json changed after the preview/);
    expect(readFileSync(settingsFile, 'utf8')).toBe('{ "editor.fontSize": 18 }');
  });

  it('leaves a settings.json whose top level is not an object, and imports the rest', async () => {
    const settingsFile = path.join(profile.userDir, 'settings.json');
    writeFileSync(settingsFile, '[]');
    const p = await plan();
    expect(p.settings.error).toMatch(/top-level array where an object belongs/);
    expect(p.settings.add).toEqual([]);

    const result = await applyImportFiles({
      plan: p,
      source,
      profile,
      choices: { ...DEFAULT_IMPORT_CHOICES, overwriteSettings: true },
      writeFile,
    });
    expect(result).toMatchObject({ settings: 0, keybindings: 1, snippets: 1 });
    expect(readFileSync(settingsFile, 'utf8')).toBe('[]');
  });

  it('leaves a keybindings.json whose top level is not an array, and imports the rest', async () => {
    const keybindings = path.join(profile.userDir, 'keybindings.json');
    writeFileSync(keybindings, '{}');
    const p = await plan();
    expect(p.keybindings.error).toMatch(/top-level object where an array belongs/);

    const result = await applyImportFiles({
      plan: p,
      source,
      profile,
      choices: { ...DEFAULT_IMPORT_CHOICES, overwriteKeybindings: true },
      writeFile,
    });
    expect(result.keybindings).toBe(0);
    expect(result.settings).toBeGreaterThan(0);
    expect(result.snippets).toBe(1);
    expect(readFileSync(keybindings, 'utf8')).toBe('{}');
  });

  it('reports a source settings.json whose top level is not an object', async () => {
    writeFileSync(source.settingsPath!, '"editor.fontSize"');
    const p = await plan();
    expect(p.settings.error).toMatch(/source settings.json has a top-level string/);
  });

  it('imports into a keybindings.json that holds only a comment', async () => {
    const keybindings = path.join(profile.userDir, 'keybindings.json');
    writeFileSync(keybindings, '// Place your key bindings in this file\n');
    const p = await plan();
    expect(p.keybindings.error).toBeNull();
    const result = await applyImportFiles({
      plan: p,
      source,
      profile,
      choices: DEFAULT_IMPORT_CHOICES,
      writeFile,
    });
    expect(result.keybindings).toBe(1);
    const out = parseJsonc(readFileSync(keybindings, 'utf8'), []) as {
      value: Array<{ command: string }>;
    };
    expect(out.value.map((k) => k.command)).toEqual(['x.y']);
  });

  it('stops Apply when a previewed file can no longer be read', async () => {
    const p = await plan();
    const snippet = path.join(profile.userDir, 'snippets', 'new.json');
    mkdirSync(snippet);
    await expect(
      applyImportFiles({ plan: p, source, profile, choices: DEFAULT_IMPORT_CHOICES, writeFile }),
    ).rejects.toThrow(/EISDIR/);
    expect(statSync(snippet).isDirectory()).toBe(true);
    expect(existsSync(path.join(profile.userDir, 'settings.before-import.json'))).toBe(false);
  });

  it('writes the plan, keeps existing snippets, and backs up settings once', async () => {
    const result = await applyImportFiles({
      plan: await plan(),
      source,
      profile,
      choices: DEFAULT_IMPORT_CHOICES,
      writeFile,
    });
    expect(result.settings).toBeGreaterThan(0);
    expect(result.keybindings).toBe(1);
    expect(result.snippets).toBe(1);
    const backup = path.join(profile.userDir, 'settings.before-import.json');
    expect(result.backups).toEqual([backup]);
    expect(readFileSync(backup, 'utf8')).toBe('{ "editor.fontSize": 16 }');
    expect(readFileSync(path.join(profile.userDir, 'snippets', 'both.json'), 'utf8')).toBe(
      '{"mine":true}',
    );
    // keybindings.json did not exist, so there is nothing to back up.
    expect(existsSync(path.join(profile.userDir, 'keybindings.before-import.json'))).toBe(false);

    // A second import with overwrite keeps the first backup.
    const again = await applyImportFiles({
      plan: await plan(),
      source,
      profile,
      choices: { ...DEFAULT_IMPORT_CHOICES, overwriteSettings: true, overwriteSnippets: true },
      writeFile,
    });
    expect(again.backups).toEqual([]);
    expect(readFileSync(backup, 'utf8')).toBe('{ "editor.fontSize": 16 }');
    const settings = parseJsonc(
      readFileSync(path.join(profile.userDir, 'settings.json'), 'utf8'),
      {},
    ) as { value: Record<string, unknown> };
    expect(settings.value['editor.fontSize']).toBe(14);
    expect(readFileSync(path.join(profile.userDir, 'snippets', 'both.json'), 'utf8')).toBe(
      '{"from":"cursor"}',
    );
  });

  it('refuses a plan whose Code mode settings changed after the preview', async () => {
    const p = await plan();
    expect(p.settings.add.map((a) => a.key)).toContain('workbench.colorTheme');
    const settingsFile = path.join(profile.userDir, 'settings.json');
    const edited = '{ "editor.fontSize": 16, "workbench.colorTheme": "Mine" }';
    writeFileSync(settingsFile, edited);
    await expect(
      applyImportFiles({ plan: p, source, profile, choices: DEFAULT_IMPORT_CHOICES, writeFile }),
    ).rejects.toThrow(/settings.json changed after the preview/);
    expect(readFileSync(settingsFile, 'utf8')).toBe(edited);
    expect(existsSync(path.join(profile.userDir, 'snippets', 'new.json'))).toBe(false);
  });

  it('refuses a plan when a snippet file appeared after the preview', async () => {
    const p = await plan();
    const snippet = path.join(profile.userDir, 'snippets', 'new.json');
    writeFileSync(snippet, '{"mine":2}');
    await expect(
      applyImportFiles({ plan: p, source, profile, choices: DEFAULT_IMPORT_CHOICES, writeFile }),
    ).rejects.toThrow(/new.json changed after the preview/);
    expect(readFileSync(snippet, 'utf8')).toBe('{"mine":2}');
  });

  it('rechecks each file right before writing it', async () => {
    const p = await plan();
    const snippet = path.join(profile.userDir, 'snippets', 'new.json');
    const keybindings = path.join(profile.userDir, 'keybindings.json');
    // The user saves two later files while settings.json is being written.
    const racingWrite = async (file: string, content: string) => {
      writeFileSync(file, content);
      if (file.endsWith('settings.json')) {
        writeFileSync(keybindings, '[{ "key": "ctrl+g", "command": "mine" }]');
        writeFileSync(snippet, '{"mine":3}');
      }
    };
    await expect(
      applyImportFiles({
        plan: p,
        source,
        profile,
        choices: DEFAULT_IMPORT_CHOICES,
        writeFile: racingWrite,
      }),
    ).rejects.toThrow(/keybindings.json changed after the preview/);
    expect(readFileSync(keybindings, 'utf8')).toBe('[{ "key": "ctrl+g", "command": "mine" }]');
    expect(readFileSync(snippet, 'utf8')).toBe('{"mine":3}');
  });

  it('writes the content the preview read, not a newer source file', async () => {
    const p = await plan();
    writeFileSync(path.join(source.userDir, 'snippets', 'new.json'), '{"changed":1}');
    await expect(
      applyImportFiles({ plan: p, source, profile, choices: DEFAULT_IMPORT_CHOICES, writeFile }),
    ).rejects.toThrow(/new.json changed after the preview/);
  });

  it('never writes to the source editor', async () => {
    const before = readFileSync(source.settingsPath!, 'utf8');
    await applyImportFiles({
      plan: await plan(),
      source,
      profile,
      choices: { ...DEFAULT_IMPORT_CHOICES, overwriteSettings: true },
      writeFile,
    });
    expect(readFileSync(source.settingsPath!, 'utf8')).toBe(before);
  });
});
