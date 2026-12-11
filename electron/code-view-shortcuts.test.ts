import { describe, expect, it, vi } from 'vitest';
import {
  routeCodeViewKey,
  matchSessionView,
  sessionViewMenuItems,
  mainWindowViewMenuItems,
  SESSION_VIEW_ACCELERATORS,
} from './code-view-shortcuts.js';
import {
  codeModeMenuTemplate,
  parseAccelerator,
  type KeyInput,
  type CodeModePane,
} from './code-mode-shortcuts.js';
import { EDITOR_COMMANDS } from './code-mode-editor-protocol.js';

function input(accelerator: string, platform: NodeJS.Platform): KeyInput {
  const parsed = parseAccelerator(accelerator, platform)!;
  return { type: 'keyDown', code: '', ...parsed };
}

for (const platform of ['darwin', 'linux', 'win32'] as const) {
  describe(`hosted shortcuts on ${platform}`, () => {
    const route = (
      key: string,
      pane: CodeModePane,
      active = true,
      blocked = false,
      editorConnected = true,
    ) =>
      routeCodeViewKey(input(key, platform), { platform, pane, active, blocked, editorConnected });
    it.each(['chat', 'board', 'wiki'])('leaves existing app keys alone in %s', () => {
      for (const key of ['W', 'N', 'T', 'P', 'Shift+P', ',', '`']) {
        expect(route(`CmdOrCtrl+${key}`, 'panel', false)).toEqual({ action: 'pass' });
      }
    });
    it.each(['editor', 'panel'] as const)(
      'routes editor keys from %s without closing the window',
      (pane) => {
        const keys = {
          W: 'workbench.action.closeActiveEditor',
          N: 'workbench.action.files.newUntitledFile',
          T: 'workbench.action.showAllSymbols',
          P: 'workbench.action.quickOpen',
          'Shift+P': 'workbench.action.showCommands',
          ',': 'workbench.action.openSettings',
        };
        for (const [key, command] of Object.entries(keys)) {
          expect(route(`CmdOrCtrl+${key}`, pane)).toEqual({ action: 'route', command });
          expect(EDITOR_COMMANDS).toContain(command);
        }
        expect(route('Ctrl+`', pane)).toEqual({
          action: 'route',
          command: 'workbench.action.terminal.toggleTerminal',
        });
        expect(route('CmdOrCtrl+W', pane, true, false, false)).not.toEqual({
          action: 'shell',
          shell: 'closeWindow',
        });
      },
    );
    it('keeps browser and chat editing semantics', () => {
      expect(route('CmdOrCtrl+W', 'browser')).toEqual({ action: 'browser', browser: 'closeTab' });
      expect(route('CmdOrCtrl+T', 'browser')).toEqual({ action: 'browser', browser: 'newTab' });
      expect(route('CmdOrCtrl+P', 'browser')).toEqual({ action: 'pass' });
      expect(route('CmdOrCtrl+Z', 'panel')).toEqual({ action: 'pass' });
      expect(route('CmdOrCtrl+Alt+P', 'editor')).toEqual({ action: 'pass' });
    });
    it.each(['editor', 'browser', 'panel'] as const)(
      'cycles focus and toggles panes from %s',
      (pane) => {
        for (const [key, shell] of [
          ['Shift+P', 'switchFocus'],
          ['A', 'togglePanel'],
          ['U', 'toggleBrowser'],
        ]) {
          expect(route(`CmdOrCtrl+Alt+${key}`, pane)).toEqual({ action: 'shell', shell });
        }
        for (const { accelerator, view } of SESSION_VIEW_ACCELERATORS) {
          expect(route(accelerator, pane)).toEqual({ action: 'view', view });
          expect(route(accelerator, pane, false)).toEqual({ action: 'view', view });
          expect(route(accelerator, pane, true, true)).toEqual({ action: 'pass' });
        }
        for (const key of ['W', 'N', 'P', 'Alt+P', 'Alt+A', 'Alt+U']) {
          expect(route(`CmdOrCtrl+${key}`, pane, true, true)).toEqual({ action: 'pass' });
        }
      },
    );
  });
}

describe('main-window menus', () => {
  it.each(['chat', 'board', 'wiki', 'code'])('offers every view binding in %s', () => {
    const show = vi.fn();
    const menu = sessionViewMenuItems(show);
    expect(menu.map((i) => i.accelerator)).toEqual(
      SESSION_VIEW_ACCELERATORS.map((s) => s.accelerator),
    );
    expect(menu.map((i) => i.label)).toContain('Repository view');
    menu.forEach((item) => (item.click as () => void)());
    expect(show.mock.calls.flat()).toEqual(['chat', 'code', 'board', 'repo', 'wiki']);
  });
  it.each(['editor', 'panel', 'browser'] as const)(
    'Code menu respects %s and popup focus',
    (pane) => {
      const runCommand = vi.fn();
      const shell = vi.fn();
      let blocked = false;
      const menu = codeModeMenuTemplate(
        {
          hosted: true,
          blocked: () => blocked,
          focusedPane: () => pane,
          editorReady: () => true,
          runCommand,
          shell,
          panelEdit: vi.fn(),
        },
        { View: sessionViewMenuItems(vi.fn()) },
      );
      expect(menu.map((i) => i.label)).toEqual(['File', 'Edit', 'Selection', 'View']);
      const file = menu[0].submenu as Array<{ id: string; click: (...args: unknown[]) => void }>;
      const close = file.find((i) => i.id === 'code-mode:closeEditor')!;
      close.click(null, null, { triggeredByAccelerator: true });
      expect(runCommand).toHaveBeenCalledTimes(pane === 'browser' ? 0 : 1);
      runCommand.mockClear();
      close.click(null, null, {});
      expect(runCommand).toHaveBeenCalledWith('workbench.action.closeActiveEditor');
      runCommand.mockClear();
      blocked = true;
      close.click(null, null, {});
      expect(runCommand).not.toHaveBeenCalled();
      expect(shell).not.toHaveBeenCalled();
    },
  );
});

it.each(['chat', 'code', 'board', 'wiki'])(
  'enables pane menu actions only in Code, not %s',
  (view) => {
    const shell = vi.fn();
    const items = mainWindowViewMenuItems({
      showView: vi.fn(),
      shell,
      codeActive: view === 'code',
      platform: 'win32',
    });
    const panes = items.filter((i) => i.enabled !== undefined);
    expect(panes).toHaveLength(3);
    expect(panes.map((i) => i.accelerator)).toEqual([
      'CmdOrCtrl+Alt+Shift+P',
      'Ctrl+Alt+A',
      'Ctrl+Alt+U',
    ]);
    panes.forEach((item) => (item.click as () => void)());
    expect(shell.mock.calls.flat()).toEqual(
      view === 'code' ? ['switchFocus', 'togglePanel', 'toggleBrowser'] : [],
    );
  },
);

it.each(['win32', 'linux'] as const)(
  'keeps the complete upstream menu reachable from the %s native menu',
  (platform) => {
    const toggleEditorMenu = vi.fn();
    for (const codeActive of [false, true]) {
      const items = mainWindowViewMenuItems({
        showView: vi.fn(),
        shell: vi.fn(),
        codeActive,
        platform,
        toggleEditorMenu,
      });
      const item = items.find((i) => i.label === 'Toggle Editor Menu')!;
      expect(item.enabled).toBe(codeActive);
      (item.click as () => void)();
    }
    expect(toggleEditorMenu).toHaveBeenCalledTimes(1);
  },
);

it('routes the macOS native menu to the upstream menu including commands absent from the palette', () => {
  const runCommand = vi.fn();
  const menu = codeModeMenuTemplate({
    hosted: true,
    focusedPane: () => 'panel',
    editorReady: () => true,
    runCommand,
    shell: vi.fn(),
    panelEdit: vi.fn(),
  });
  const view = menu.find((m) => m.label === 'View')!;
  const items = view.submenu as Array<{ id: string; click: (...args: unknown[]) => void }>;
  items.find((i) => i.id === 'code-mode:editorMenu')!.click(null, null, {});
  expect(runCommand).toHaveBeenCalledWith('workbench.action.toggleMenuBar');
});

describe('top bar view keys from the editor and debug browser', () => {
  const press = (
    key: string,
    mods: Partial<Record<'meta' | 'control' | 'alt' | 'shift', boolean>>,
  ) => ({
    type: 'keyDown',
    key,
    code: `Digit${key}`,
    meta: false,
    control: false,
    alt: false,
    shift: false,
    ...mods,
  });
  it.each([
    ['darwin', { meta: true }],
    ['win32', { control: true }],
    ['linux', { control: true }],
  ] as const)(
    'Cmd/Ctrl+1/2/3/4 switch to Chat, Code, Board and Repository on %s',
    (platform, mods) => {
      for (const pane of ['editor', 'browser', 'panel'] as const) {
        for (const [key, view] of [
          ['1', 'chat'],
          ['2', 'code'],
          ['3', 'board'],
          ['4', 'repo'],
        ] as const) {
          expect(
            routeCodeViewKey(press(key, mods), {
              platform,
              pane,
              editorConnected: true,
              active: true,
              blocked: false,
            }),
          ).toEqual({ action: 'view', view });
        }
      }
      expect(matchSessionView(press('1', { ...mods, alt: true }), platform)).toBeNull();
    },
  );

  it('matches the keys the page binds', () => {
    expect(SESSION_VIEW_ACCELERATORS.slice(0, 3).map((s) => s.accelerator)).toEqual([
      'CmdOrCtrl+1',
      'CmdOrCtrl+2',
      'CmdOrCtrl+3',
    ]);
  });
});
