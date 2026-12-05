import { describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import {
  BROWSER_PANE_SHORTCUTS,
  CODE_MODE_SHORTCUTS,
  codeModeMenuTemplate,
  matchShortcut,
  parseAccelerator,
  routeKey,
  shortcutMap,
  type CodeModeMenuHandlers,
  type KeyInput,
} from './code-mode-shortcuts.js';
import {
  CLOSE_EDITOR_OR_WINDOW,
  EDITOR_COMMANDS,
  parseEditorBridgeEvent,
} from './code-mode-editor-protocol.js';

function key(code: string, mods: Partial<KeyInput> = {}): KeyInput {
  return { type: 'keyDown', code, meta: false, control: false, alt: false, shift: false, ...mods };
}

const mac = { meta: true };
const ctrl = { control: true };

describe('Code mode accelerator map', () => {
  it('maps the editor keys the card names on each platform', () => {
    const want = {
      closeEditor: CLOSE_EDITOR_OR_WINDOW,
      newFile: 'workbench.action.files.newUntitledFile',
      workspaceSymbol: 'workbench.action.showAllSymbols',
      quickOpen: 'workbench.action.quickOpen',
      commandPalette: 'workbench.action.showCommands',
      settings: 'workbench.action.openSettings',
      terminal: 'workbench.action.terminal.toggleTerminal',
    };
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const map = new Map(shortcutMap(platform).map((m) => [m.id, m]));
      for (const [id, command] of Object.entries(want)) expect(map.get(id)?.target).toBe(command);
    }
    const macMap = new Map(shortcutMap('darwin').map((m) => [m.id, m.accelerator]));
    expect(macMap.get('closeEditor')).toBe('Cmd+W');
    expect(macMap.get('commandPalette')).toBe('Cmd+Shift+P');
    expect(macMap.get('settings')).toBe('Cmd+,');
    expect(macMap.get('terminal')).toBe('Ctrl+`');
    const winMap = new Map(shortcutMap('win32').map((m) => [m.id, m.accelerator]));
    expect(winMap.get('closeEditor')).toBe('Ctrl+W');
    expect(winMap.get('quickOpen')).toBe('Ctrl+P');
  });

  it('gives every accelerator one meaning per platform', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const seen = new Map<string, string>();
      for (const { id, accelerator } of shortcutMap(platform)) {
        const p = parseAccelerator(accelerator, platform);
        expect(p, `${id} parses on ${platform}`).not.toBeNull();
        const norm = JSON.stringify(p);
        expect(seen.get(norm), `${id} collides on ${platform}`).toBeUndefined();
        seen.set(norm, id);
      }
    }
  });

  it('only routes commands on the bridge allowlist', () => {
    for (const s of CODE_MODE_SHORTCUTS) {
      if (s.command) expect(EDITOR_COMMANDS).toContain(s.command);
    }
  });

  it('quits with Ctrl+Q on Windows and Linux; Cmd+Q on macOS is the app menu Quit', () => {
    expect(matchShortcut(key('KeyQ', ctrl), 'linux')?.shell).toBe('quit');
    expect(matchShortcut(key('KeyQ', ctrl), 'win32')?.shell).toBe('quit');
    expect(
      routeKey(key('KeyQ', ctrl), { platform: 'win32', pane: 'editor', editorConnected: true }),
    ).toEqual({ action: 'shell', shell: 'quit' });
    expect(matchShortcut(key('KeyQ', mac), 'darwin')).toBeNull();
  });

  it('matches by physical key, so Shift and Alt do not change the letter', () => {
    expect(matchShortcut(key('KeyP', { ...mac, shift: true }), 'darwin')?.id).toBe(
      'commandPalette',
    );
    expect(matchShortcut(key('KeyP', mac), 'darwin')?.id).toBe('quickOpen');
    expect(matchShortcut(key('KeyP', { ...mac, alt: true }), 'darwin')?.id).toBe('switchFocus');
    expect(matchShortcut(key('Backquote', ctrl), 'darwin')?.id).toBe('terminal');
    expect(matchShortcut({ ...key('KeyW', mac), type: 'keyUp' }, 'darwin')).toBeNull();
  });
});

describe('keyboard layouts', () => {
  const linuxEditor = {
    platform: 'linux' as const,
    pane: 'editor' as const,
    editorConnected: true,
  };

  it('on AZERTY, Ctrl+Z (the QWERTY W position) is left to the editor as Undo', () => {
    expect(matchShortcut(key('KeyW', { ...ctrl, key: 'z' }), 'linux')).toBeNull();
    expect(routeKey(key('KeyW', { ...ctrl, key: 'z' }), linuxEditor)).toEqual({ action: 'pass' });
    expect(
      routeKey(key('KeyW', { ...mac, key: 'z' }), { ...linuxEditor, platform: 'darwin' }),
    ).toEqual({ action: 'pass' });
  });

  it('on AZERTY, Ctrl+W (the QWERTY Z position) is Close Editor', () => {
    expect(routeKey(key('KeyZ', { ...ctrl, key: 'w' }), linuxEditor)).toEqual({
      action: 'route',
      command: CLOSE_EDITOR_OR_WINDOW,
    });
    expect(
      routeKey(key('KeyZ', { ...mac, key: 'w' }), { ...linuxEditor, platform: 'darwin' }),
    ).toEqual({
      action: 'route',
      command: CLOSE_EDITOR_OR_WINDOW,
    });
  });

  it('on AZERTY, Ctrl+Q (the QWERTY A position) quits and Ctrl+A does not', () => {
    expect(matchShortcut(key('KeyA', { ...ctrl, key: 'q' }), 'win32')?.id).toBe('quit');
    expect(matchShortcut(key('KeyQ', { ...ctrl, key: 'a' }), 'win32')).toBeNull();
  });

  it('follows the layout for punctuation: AZERTY comma sits on the QWERTY M position', () => {
    expect(matchShortcut(key('KeyM', { ...mac, key: ',' }), 'darwin')?.id).toBe('settings');
    expect(matchShortcut(key('KeyM', { ...mac, key: 'm' }), 'darwin')).toBeNull();
  });

  it('falls back to the physical key when the layout gives no plain character', () => {
    // Option+P types a symbol on macOS; Shift+1 types !; Cyrillic types its own letter.
    expect(matchShortcut(key('KeyP', { ...mac, alt: true, key: 'π' }), 'darwin')?.id).toBe(
      'switchFocus',
    );
    expect(matchShortcut(key('Digit1', { ...ctrl, shift: true, key: '!' }), 'linux')?.id).toBe(
      'cloudMode',
    );
    expect(matchShortcut(key('KeyW', { ...ctrl, key: 'ц' }), 'linux')?.id).toBe('closeEditor');
    expect(matchShortcut(key('Backquote', { ...ctrl, key: 'Dead' }), 'darwin')?.id).toBe(
      'terminal',
    );
  });
});

describe('routing a key before the page or menu sees it', () => {
  const editor = { platform: 'darwin' as const, pane: 'editor' as const, editorConnected: true };

  it('sends Cmd/Ctrl+W in the editor to Close Editor, never to closing the window', () => {
    expect(routeKey(key('KeyW', mac), editor)).toEqual({
      action: 'route',
      command: CLOSE_EDITOR_OR_WINDOW,
    });
    expect(
      routeKey(key('KeyW', ctrl), { platform: 'win32', pane: 'editor', editorConnected: true }),
    ).toEqual({ action: 'route', command: CLOSE_EDITOR_OR_WINDOW });
  });

  it('closes the window on Cmd+W while the editor is not up', () => {
    expect(routeKey(key('KeyW', mac), { ...editor, editorConnected: false })).toEqual({
      action: 'shell',
      shell: 'closeWindow',
    });
  });

  it('lets the editor keep its own keys untouched', () => {
    for (const k of [
      key('KeyP', mac),
      key('KeyP', { ...mac, shift: true }),
      key('KeyT', mac),
      key('Comma', mac),
      key('Backquote', ctrl),
      key('KeyB', mac),
      key('KeyZ', mac),
    ]) {
      expect(routeKey(k, editor)).toEqual({ action: 'pass' });
    }
  });

  it('runs New Text File itself, and leaves Cmd+N to the editor until the extension connects', () => {
    expect(routeKey(key('KeyN', mac), editor)).toEqual({
      action: 'route',
      command: 'workbench.action.files.newUntitledFile',
    });
    expect(routeKey(key('KeyN', mac), { ...editor, editorConnected: false })).toEqual({
      action: 'pass',
    });
  });

  it('keeps the panel keys as they were', () => {
    const panelMac = { platform: 'darwin' as const, pane: 'panel' as const, editorConnected: true };
    expect(routeKey(key('KeyN', mac), panelMac)).toEqual({ action: 'pass' });
    expect(routeKey(key('KeyP', mac), panelMac)).toEqual({ action: 'pass' });
    // macOS: the menu bar closes the window for Cmd+W in the panel.
    expect(routeKey(key('KeyW', mac), panelMac)).toEqual({ action: 'pass' });
    // Windows and Linux have no menu bar here, so main closes it.
    expect(
      routeKey(key('KeyW', ctrl), { platform: 'linux', pane: 'panel', editorConnected: true }),
    ).toEqual({ action: 'shell', shell: 'closeWindow' });
  });

  it('switches focus and toggles the panel from either pane', () => {
    for (const pane of ['editor', 'panel'] as const) {
      expect(routeKey(key('KeyP', { ...mac, alt: true }), { ...editor, pane })).toEqual({
        action: 'shell',
        shell: 'switchFocus',
      });
      expect(routeKey(key('KeyA', { ...mac, alt: true }), { ...editor, pane })).toEqual({
        action: 'shell',
        shell: 'togglePanel',
      });
    }
  });

  it('carries Cloud mode and Code mode keys on Windows and Linux, where the window has no menu bar', () => {
    const linux = { platform: 'linux' as const, pane: 'editor' as const, editorConnected: true };
    expect(routeKey(key('Digit1', { ...ctrl, shift: true }), linux)).toEqual({
      action: 'shell',
      shell: 'cloudMode',
    });
    expect(routeKey(key('Digit1', { ...mac, shift: true }), editor)).toEqual({ action: 'pass' });
  });
});

describe('the editor command allowlist on the bridge', () => {
  it('parses an allowed command and refuses any other', () => {
    expect(
      parseEditorBridgeEvent({
        id: 'e1',
        type: 'runCommand',
        command: 'workbench.action.quickOpen',
      }),
    ).toEqual({ id: 'e1', type: 'runCommand', command: 'workbench.action.quickOpen' });
    expect(
      parseEditorBridgeEvent({
        id: 'e2',
        type: 'runCommand',
        command: 'workbench.action.terminal.sendSequence',
      }),
    ).toBeNull();
    expect(parseEditorBridgeEvent({ id: 'e3', type: 'runCommand' })).toBeNull();
  });
});

type Item = MenuItemConstructorOptions & {
  click?: (item: unknown, win: unknown, event: { triggeredByAccelerator?: boolean }) => void;
};

type Fn = ReturnType<typeof vi.fn>;

function handlers(over: Partial<Record<keyof CodeModeMenuHandlers, Fn>> = {}) {
  return {
    focusedPane: vi.fn(() => 'editor'),
    editorReady: vi.fn(() => true),
    runCommand: vi.fn(),
    shell: vi.fn(),
    panelEdit: vi.fn(),
    ...over,
  } as unknown as CodeModeMenuHandlers & Record<keyof CodeModeMenuHandlers, Fn>;
}

function items(template: MenuItemConstructorOptions[], menu: string): Item[] {
  const m = template.find((t) => t.label === menu);
  return (Array.isArray(m?.submenu) ? m.submenu : []) as Item[];
}

function byLabel(template: MenuItemConstructorOptions[], menu: string, label: string): Item {
  const item = items(template, menu).find((i) => i.label === label);
  if (!item) throw new Error(`${menu} > ${label} missing`);
  return item;
}

describe('macOS menu bar for a focused Code mode window', () => {
  it('has File, Edit, Selection and View wired to editor commands', () => {
    const h = handlers();
    const t = codeModeMenuTemplate(h, { File: [{ label: 'Open Folder…' }] });
    expect(t.map((m) => m.label)).toEqual(['File', 'Edit', 'Selection', 'View']);
    expect(items(t, 'File')[0].label).toBe('Open Folder…');
    byLabel(t, 'View', 'Command Palette…').click!(null, null, {});
    byLabel(t, 'Selection', 'Move Line Up').click!(null, null, {});
    byLabel(t, 'Edit', 'Find in Files').click!(null, null, {});
    expect(h.runCommand.mock.calls.map((c) => c[0])).toEqual([
      'workbench.action.showCommands',
      'editor.action.moveLinesUpAction',
      'workbench.action.findInFiles',
    ]);
    expect(
      items(t, 'Edit')
        .map((i) => i.role)
        .filter(Boolean),
    ).toEqual(['cut', 'copy', 'paste']);
  });

  it('shows each editor item with the key the editor uses, so page or menu runs the same command', () => {
    const t = codeModeMenuTemplate(handlers());
    const table = new Map(shortcutMap('darwin').map((m) => [m.accelerator, m]));
    const seen = new Set<string>();
    for (const menu of ['File', 'Edit', 'Selection', 'View']) {
      for (const item of items(t, menu)) {
        if (!item.accelerator) continue;
        const acc = String(item.accelerator);
        expect(seen.has(acc), `${acc} used twice`).toBe(false);
        seen.add(acc);
        const entry = table.get(acc);
        if (entry) expect(item.id).toBe(`code-mode:${entry.id}`);
      }
    }
    // Nothing on these menus takes Cmd+W away from Close Editor.
    expect(byLabel(t, 'File', 'Close Editor').accelerator).toBe('Cmd+W');
  });

  it('ignores an editor key pressed in the panel, so the panel keeps its meaning', () => {
    const h = handlers({ focusedPane: vi.fn(() => 'panel') });
    const t = codeModeMenuTemplate(h);
    byLabel(t, 'View', 'Go to File…').click!(null, null, { triggeredByAccelerator: true });
    expect(h.runCommand).not.toHaveBeenCalled();
    // Cmd+W in the panel closes the window, as before.
    byLabel(t, 'File', 'Close Editor').click!(null, null, { triggeredByAccelerator: true });
    expect(h.shell).toHaveBeenCalledWith('closeWindow');
    // A mouse click always reaches the editor.
    byLabel(t, 'View', 'Go to File…').click!(null, null, {});
    expect(h.runCommand).toHaveBeenCalledWith('workbench.action.quickOpen');
  });

  it('disables editor items until the editor is ready; Close Editor then closes the window', () => {
    const h = handlers({ editorReady: vi.fn(() => false) });
    const t = codeModeMenuTemplate(h);
    expect(byLabel(t, 'View', 'Go to File…').enabled).toBe(false);
    const close = byLabel(t, 'File', 'Close Editor');
    expect(close.enabled).toBe(true);
    close.click!(null, null, {});
    expect(h.shell).toHaveBeenCalledWith('closeWindow');
    expect(h.runCommand).not.toHaveBeenCalled();
  });

  it('sends Undo and Select All to the pane with focus', () => {
    const editorH = handlers();
    let t = codeModeMenuTemplate(editorH);
    byLabel(t, 'Edit', 'Undo').click!(null, null, {});
    byLabel(t, 'Selection', 'Select All').click!(null, null, {});
    expect(editorH.runCommand.mock.calls.map((c) => c[0])).toEqual([
      'undo',
      'editor.action.selectAll',
    ]);
    const panelH = handlers({ focusedPane: vi.fn(() => 'panel') });
    t = codeModeMenuTemplate(panelH);
    byLabel(t, 'Edit', 'Undo').click!(null, null, {});
    byLabel(t, 'Edit', 'Redo').click!(null, null, {});
    expect(panelH.panelEdit.mock.calls.map((c) => c[0])).toEqual(['undo', 'redo']);
    expect(panelH.runCommand).not.toHaveBeenCalled();
  });

  it('runs shell items itself', () => {
    const h = handlers();
    const t = codeModeMenuTemplate(h);
    byLabel(t, 'View', 'Switch Focus: Editor, Browser and Agent Hub').click!(null, null, {});
    byLabel(t, 'View', 'Toggle Agent Hub Panel').click!(null, null, {});
    byLabel(t, 'View', 'Toggle Browser').click!(null, null, {});
    byLabel(t, 'File', 'Close Window').click!(null, null, {});
    expect(h.shell.mock.calls.map((c) => c[0])).toEqual([
      'switchFocus',
      'togglePanel',
      'toggleBrowser',
      'closeWindow',
    ]);
  });
});

describe('debug browser keys', () => {
  const browserMac = {
    platform: 'darwin' as const,
    pane: 'browser' as const,
    editorConnected: true,
  };
  const browserLinux = { ...browserMac, platform: 'linux' as const };

  it('toggles the browser with Cmd/Ctrl+Alt+U from every pane, and the editor does not bind it', () => {
    for (const pane of ['editor', 'panel', 'browser'] as const) {
      expect(routeKey(key('KeyU', { ...mac, alt: true }), { ...browserMac, pane })).toEqual({
        action: 'shell',
        shell: 'toggleBrowser',
      });
      expect(routeKey(key('KeyU', { ...ctrl, alt: true }), { ...browserLinux, pane })).toEqual({
        action: 'shell',
        shell: 'toggleBrowser',
      });
    }
    // Not one of the editor keys the table passes to the editor.
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const toggle = shortcutMap(platform).find((m) => m.id === 'toggleBrowser')!;
      const editorKeys = shortcutMap(platform).filter((m) => m.handler !== 'shell');
      expect(editorKeys.map((m) => m.accelerator)).not.toContain(toggle.accelerator);
    }
  });

  it('gives tab keys their browser meaning only while the browser has focus', () => {
    expect(routeKey(key('KeyW', mac), browserMac)).toEqual({
      action: 'browser',
      browser: 'closeTab',
    });
    expect(routeKey(key('KeyT', ctrl), browserLinux)).toEqual({
      action: 'browser',
      browser: 'newTab',
    });
    expect(routeKey(key('KeyR', mac), browserMac)).toEqual({
      action: 'browser',
      browser: 'reload',
    });
    expect(routeKey(key('BracketLeft', mac), browserMac)).toEqual({
      action: 'browser',
      browser: 'back',
    });
    expect(routeKey(key('KeyL', ctrl), browserLinux)).toEqual({
      action: 'browser',
      browser: 'focusAddress',
    });
    expect(routeKey(key('KeyI', { ...ctrl, shift: true }), browserLinux)).toEqual({
      action: 'browser',
      browser: 'devtools',
    });
    expect(routeKey(key('BracketRight', { ...mac, shift: true }), browserMac)).toEqual({
      action: 'browser',
      browser: 'nextTab',
    });
    expect(routeKey(key('BracketLeft', { ...ctrl, shift: true }), browserLinux)).toEqual({
      action: 'browser',
      browser: 'previousTab',
    });
    // The editor keeps Cmd+W as Close Editor and Cmd+T as Go to Symbol.
    const editor = { ...browserMac, pane: 'editor' as const };
    expect(routeKey(key('KeyW', mac), editor)).toEqual({
      action: 'route',
      command: CLOSE_EDITOR_OR_WINDOW,
    });
    expect(routeKey(key('KeyT', mac), editor)).toEqual({ action: 'pass' });
    // Other editor keys go to the page untouched.
    expect(routeKey(key('KeyP', mac), browserMac)).toEqual({ action: 'pass' });
    expect(routeKey(key('KeyC', mac), browserMac)).toEqual({ action: 'pass' });
  });

  it('keeps the shell keys in the browser, and no browser key shadows one', () => {
    expect(routeKey(key('KeyP', { ...mac, alt: true }), browserMac)).toEqual({
      action: 'shell',
      shell: 'switchFocus',
    });
    expect(routeKey(key('KeyQ', ctrl), browserLinux)).toEqual({ action: 'shell', shell: 'quit' });
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const shell = shortcutMap(platform)
        .filter((m) => m.handler === 'shell')
        .map((m) => JSON.stringify(parseAccelerator(m.accelerator, platform)));
      const seen = new Set<string>();
      for (const b of BROWSER_PANE_SHORTCUTS) {
        const p = JSON.stringify(
          parseAccelerator(platform === 'darwin' ? b.mac : b.other, platform),
        );
        expect(p, `${b.id} parses on ${platform}`).not.toBe('null');
        expect(shell, `${b.id} on ${platform}`).not.toContain(p);
        expect(seen.has(p), `${b.id} collides on ${platform}`).toBe(false);
        seen.add(p);
      }
    }
  });
});
