import { afterEach, describe, expect, it, vi } from 'vitest';

const codeModeAvailable = vi.fn(() => true);
vi.mock('../../utils/codeMode', () => ({
  codeModeAvailable: (...args: unknown[]) => codeModeAvailable(...(args as [])),
}));

import {
  CHAT_MIN_WIDTH,
  CODE_VIEW_LAYOUT_KEY,
  DEFAULT_CODE_VIEW_LAYOUT,
  WORKBENCH_MIN_WIDTH,
  chatWidthAtPointer,
  clampChatWidth,
  codeViewApi,
  codeViewOffered,
  codeViewWorkbenchHeld,
  describeCodeViewStatus,
  holdCodeViewWorkbench,
  readCodeViewLayout,
  routeFocusPanelTab,
  routePanelLink,
  withoutSidePanes,
  writeCodeViewLayout,
  type CodeViewApi,
} from './codeViewModel';
import { codeViewUsesEditorSidebar } from './codeViewModel';

function fakeApi(): CodeViewApi {
  return {
    show: vi.fn(),
    setRect: vi.fn(),
    close: vi.fn(),
    getState: vi.fn(),
    onState: vi.fn(),
    snapshot: vi.fn(),
    onInsertIntoComposer: vi.fn(),
    onFocusPanelTab: vi.fn(),
    onToggleChat: vi.fn(),
  } as unknown as CodeViewApi;
}

afterEach(() => {
  delete (window as { electronAPI?: unknown }).electronAPI;
  localStorage.clear();
  codeModeAvailable.mockReturnValue(true);
});

describe('when the Code view is offered', () => {
  it('needs the desktop app to expose codeView with every method the page calls', () => {
    expect(codeViewApi()).toBeNull();
    window.electronAPI = { codeView: { show: vi.fn(), setRect: vi.fn() } as never };
    expect(codeViewApi()).toBeNull();
    const api = fakeApi();
    window.electronAPI = { codeView: api };
    expect(codeViewApi()).toBe(api);
  });

  it('is offered only with the API and a session that opens in Code mode here', () => {
    const session = { id: 's1' };
    expect(codeViewOffered(session, null)).toBe(false);
    expect(codeViewOffered(session, fakeApi())).toBe(true);
    codeModeAvailable.mockReturnValue(false);
    expect(codeViewOffered(session, fakeApi())).toBe(false);
  });
});

describe('saved layout', () => {
  it('defaults to chat on the right at 380px, open', () => {
    expect(readCodeViewLayout()).toEqual({ side: 'right', width: 380, collapsed: false });
    expect(DEFAULT_CODE_VIEW_LAYOUT.width).toBe(380);
  });

  it('round-trips side, width and collapsed state', () => {
    writeCodeViewLayout({ side: 'left', width: 512, collapsed: true });
    expect(readCodeViewLayout()).toEqual({ side: 'left', width: 512, collapsed: true });
  });

  it('falls back on malformed or out-of-range values', () => {
    localStorage.setItem(CODE_VIEW_LAYOUT_KEY, '{not json');
    expect(readCodeViewLayout()).toEqual(DEFAULT_CODE_VIEW_LAYOUT);
    localStorage.setItem(CODE_VIEW_LAYOUT_KEY, JSON.stringify({ side: 'top', width: 20 }));
    expect(readCodeViewLayout()).toEqual({
      side: 'right',
      width: CHAT_MIN_WIDTH,
      collapsed: false,
    });
  });

  it('keeps both sides at their minimum widths', () => {
    expect(clampChatWidth(100)).toBe(CHAT_MIN_WIDTH);
    expect(clampChatWidth(900, 1000)).toBe(1000 - WORKBENCH_MIN_WIDTH);
    expect(clampChatWidth(500, 1000)).toBe(500);
    // A row too narrow for both: the chat keeps its minimum.
    expect(clampChatWidth(500, 400)).toBe(CHAT_MIN_WIDTH);
  });

  it('measures the dragged width from the chat side of the row', () => {
    const row = { left: 100, right: 1100 };
    expect(chatWidthAtPointer('right', row, 700)).toBe(400);
    expect(chatWidthAtPointer('left', row, 500)).toBe(400);
  });
});

describe('editor tab requests', () => {
  it('opens chat, a card and an epic in the column', () => {
    expect(routeFocusPanelTab({ tab: 'chat' }, 'p')).toEqual({
      kind: 'column',
      column: { tab: 'chat' },
    });
    const log = { log: { runId: 'r', stepIndex: 2, name: null } };
    expect(routeFocusPanelTab({ tab: 'chat', target: log }, 'p')).toEqual({
      kind: 'column',
      column: { tab: 'chat' },
      log,
    });
    expect(routeFocusPanelTab({ tab: 'board', target: { cardId: 'c1' } }, 'p')).toEqual({
      kind: 'column',
      column: { tab: 'card', cardId: 'c1' },
    });
    expect(routeFocusPanelTab({ tab: 'epic', target: { epicId: 'e1' } }, 'p')).toEqual({
      kind: 'column',
      column: { tab: 'epic', epicId: 'e1' },
    });
    expect(routeFocusPanelTab({ tab: 'epic' }, 'p')).toEqual({
      kind: 'column',
      column: { tab: 'epic', epicId: null },
    });
  });

  it('sends the board without a card and the wiki to the main view', () => {
    expect(routeFocusPanelTab({ tab: 'board' }, 'p')).toEqual({
      kind: 'view',
      target: { view: 'kanban:p' },
    });
    expect(routeFocusPanelTab({ tab: 'wiki' }, 'p')).toEqual({
      kind: 'view',
      target: { view: 'wiki', wikiProjectId: 'p' },
    });
  });
});

describe('links clicked in the column', () => {
  it('keeps this project’s card and epic in the column', () => {
    expect(routePanelLink({ tab: 'board', projectId: 'p', cardId: 'c' }, 'p')).toEqual({
      kind: 'column',
      column: { tab: 'card', cardId: 'c' },
    });
    expect(routePanelLink({ tab: 'epic', projectId: 'p', epicId: 'e' }, 'p')).toEqual({
      kind: 'column',
      column: { tab: 'epic', epicId: 'e' },
    });
  });

  it('changes the main view for everything else, never a window', () => {
    expect(routePanelLink({ tab: 'board', projectId: 'q', cardId: 'c' }, 'p')).toEqual({
      kind: 'view',
      target: { view: 'kanban:q', focusCardId: 'c' },
    });
    expect(routePanelLink({ tab: 'epic', projectId: 'p', epicId: null }, 'p')).toEqual({
      kind: 'view',
      target: { view: 'epics:p' },
    });
    expect(routePanelLink({ tab: 'wiki', projectId: 'p', slug: 'x' }, 'p')).toEqual({
      kind: 'view',
      target: { view: 'wiki', wikiProjectId: 'p', wikiSlug: 'x' },
    });
  });
});

describe('workbench holds and side panes', () => {
  it('counts holds and releases each once', () => {
    expect(codeViewWorkbenchHeld()).toBe(false);
    const a = holdCodeViewWorkbench();
    const b = holdCodeViewWorkbench();
    a();
    a();
    expect(codeViewWorkbenchHeld()).toBe(true);
    b();
    expect(codeViewWorkbenchHeld()).toBe(false);
  });

  it('hides the right side panes only in the Code view', () => {
    const flags = {
      showSessionTerminalPane: true,
      showSessionPreviewPane: true,
      terminalOpen: true,
    };
    expect(withoutSidePanes(flags, false)).toBe(flags);
    expect(withoutSidePanes(flags, true)).toEqual({
      showSessionTerminalPane: false,
      showSessionPreviewPane: false,
      terminalOpen: true,
    });
  });

  it('describes the editor states the workbench area shows', () => {
    expect(describeCodeViewStatus({ state: 'ready' })).toBeNull();
    expect(describeCodeViewStatus({ state: 'download', receivedBytes: 50, totalBytes: 200 })).toBe(
      'Downloading the editor 25%',
    );
    expect(describeCodeViewStatus({ state: 'error', message: 'boom' })).toBe('boom');
  });
});

describe('codeViewUsesEditorSidebar', () => {
  const env = { localUi: true, pageOrigin: 'http://localhost:3051' };

  it("is true only for the local UI's own sessions", () => {
    expect(codeViewUsesEditorSidebar({ hubUrl: 'http://localhost:3051' }, env)).toBe(true);
    expect(codeViewUsesEditorSidebar({ hubUrl: 'http://localhost:3051/' }, env)).toBe(true);
    expect(codeViewUsesEditorSidebar({ hubUrl: 'https://hub.test' }, env)).toBe(false);
    expect(
      codeViewUsesEditorSidebar({ hubUrl: 'http://localhost:3051' }, { ...env, localUi: false }),
    ).toBe(false);
    expect(codeViewUsesEditorSidebar(null, env)).toBe(false);
    expect(codeViewUsesEditorSidebar({ hubUrl: 'not a url' }, env)).toBe(false);
  });
});
