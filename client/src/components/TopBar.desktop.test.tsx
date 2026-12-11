import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { layout } from '@shared/designTokens';
import TopBar from './TopBar';
import CodeViewToggle from './codeview/SessionViewSwitch';
import { desktopTitleBarInsets } from './codeview/DesktopSessionTitleBar';
import { useCodeViewHeld } from './codeview/useWorkbenchRect';

vi.mock('./OnDemandReviewButton', () => ({ default: () => <button>Review</button> }));
vi.mock('./HubChatBacklinks', () => ({ default: () => <button>Discussed in chat</button> }));

import { useWorkbenchOverlays } from './codeview/workbenchOverlay';
const slot = { current: document.createElement('div') };
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width: 600,
    height: 400,
  } as DOMRect);
});

const original = window.electronAPI;
afterEach(() => {
  window.electronAPI = original;
  vi.restoreAllMocks();
});

function Probe() {
  useWorkbenchOverlays(true, slot);
  return <span data-testid="held">{String(useCodeViewHeld())}</span>;
}
function header(overrides: Record<string, any> = {}) {
  const props = {
    agent: { id: 'a', name: 'Dev' },
    activeSessionId: 's1',
    activeSessionState: 'idle',
    desktopRunSession: { id: 's1', name: 'Fix preview', worktree_branch: 'fix-preview' },
    projectId: 'p',
    sessionEngine: 'codex-cli',
    sessionModel: 'gpt-6-astra',
    onEngineChange: vi.fn(),
    onModelChange: vi.fn(),
    onReasoningEffortChange: vi.fn(),
    onComputerToolChange: vi.fn(),
    computerToolSetting: { overridden: true, source: 'session' },
    onToggleSidebar: vi.fn(),
    onOpenForward: vi.fn(),
    onNewSession: vi.fn(),
    canForward: true,
    messages: [{ role: 'user', content: 'Hello' }],
    viewToggle: <CodeViewToggle view="chat" onChange={vi.fn()} codeOffered={false} />,
    desktopTitleBar: {
      projectName: 'Project',
      onRename: vi.fn().mockResolvedValue(undefined),
      finalizeStatus: 'ready_to_push',
      finalizeAction: <button>Finalize</button>,
    },
    ...overrides,
  };
  return {
    ...render(
      <>
        <TopBar {...props} />
        <Probe />
      </>,
    ),
    props,
  };
}

describe('desktop session title bar', () => {
  it('moves Review into the overflow at narrow widths and restores it after resizing', () => {
    window.electronAPI = { isElectron: true, platform: 'win32', titleBarOverlay: true };
    const width = window.innerWidth;
    try {
      window.innerWidth = 800;
      header({ desktopTitleBar: { projectName: 'Project', onRename: vi.fn() } });
      expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Session menu' }));
      expect(
        within(screen.getByRole('dialog', { name: 'Session actions' })).getByRole('button', {
          name: 'Review',
        }),
      ).toBeTruthy();
      fireEvent.keyDown(document, { key: 'Escape' });
      act(() => {
        window.innerWidth = 1440;
        window.dispatchEvent(new Event('resize'));
      });
      expect(screen.getAllByRole('button', { name: 'Review' })).toHaveLength(1);
      expect(screen.queryByRole('dialog', { name: 'Session actions' })).toBeNull();
    } finally {
      window.innerWidth = width;
    }
  });

  it('shows the browser action on the bar, and in the Session menu at narrow widths', () => {
    window.electronAPI = { isElectron: true, platform: 'darwin' };
    const width = window.innerWidth;
    try {
      window.innerWidth = 1600;
      const wide = header({
        desktopTitleBar: {
          projectName: 'Project',
          onRename: vi.fn(),
          browserAction: <button>Open browser</button>,
        },
      });
      expect(screen.getByRole('button', { name: 'Open browser' })).toBeInTheDocument();
      wide.unmount();
      window.innerWidth = 800;
      header({
        desktopTitleBar: {
          projectName: 'Project',
          onRename: vi.fn(),
          browserAction: <button>Open browser</button>,
        },
      });
      expect(screen.queryByRole('button', { name: 'Open browser' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Session menu' }));
      expect(
        within(screen.getByRole('dialog', { name: 'Session actions' })).getByRole('button', {
          name: 'Open browser',
        }),
      ).toBeInTheDocument();
    } finally {
      window.innerWidth = width;
    }
  });

  it('shows extra menu content, such as the session summary, inside the Session menu', () => {
    window.electronAPI = { isElectron: true, platform: 'darwin' };
    header({
      desktopTitleBar: {
        projectName: 'Project',
        onRename: vi.fn(),
        menuExtras: <div data-testid="menu-extra">Linked PR</div>,
      },
    });
    expect(screen.queryByTestId('menu-extra')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }));
    expect(
      within(screen.getByRole('dialog', { name: 'Session actions' })).getByTestId('menu-extra'),
    ).toHaveTextContent('Linked PR');
  });

  it('keeps the browser header unchanged even when desktop props are supplied', () => {
    delete window.electronAPI;
    header({ viewToggle: null });
    expect(screen.queryByTestId('desktop-session-titlebar')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Session menu' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Select engine' })).toBeTruthy();
    expect(screen.getByTitle('Export conversation')).toBeTruthy();
    expect(screen.queryByText('Finalize')).toBeNull();
  });

  it('uses one 40px draggable bar, preserves every header action, and holds the editor for the overflow', async () => {
    window.electronAPI = { isElectron: true, platform: 'darwin' };
    const { props } = header();
    const bar = screen.getByTestId('desktop-session-titlebar');
    expect(bar).toHaveStyle({ height: `${layout.titleBar}px` });
    expect(screen.getByTestId('desktop-titlebar-identity')).toHaveStyle({ paddingLeft: '68px' });
    expect(bar).toHaveClass('electron-drag', 'grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]');
    expect(screen.getByTestId('desktop-session-branch')).toHaveTextContent('fix-preview');
    expect(screen.getByTestId('desktop-finalize-status')).toHaveTextContent('ready to push');
    expect(screen.getByRole('button', { name: 'Rename session' })).toHaveClass('electron-no-drag');
    expect(screen.getByRole('button', { name: 'Finalize' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Select engine' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }));
    await act(async () => {});
    expect(screen.getByTestId('held')).toHaveTextContent('true');
    const menu = within(screen.getByRole('dialog', { name: 'Session actions' }));
    // Explicit inventory of all pre-existing header actions, including the
    // computer override reset and export submenu, guards against losing one.
    for (const name of [
      'Open sidebar',
      'Copy session id s1',
      'Discussed in chat',
      'Review',
      'Select engine',
      'Select reasoning effort',
      'Forward session to another agent',
      '+ New',
    ]) {
      expect(menu.getByRole('button', { name })).toBeTruthy();
    }
    // The session mode picker lives in the chat composer row, not the title bar.
    expect(within(bar).queryByTestId('finalize-automation-select')).toBeNull();
    expect(menu.queryByTestId('finalize-automation-select')).toBeNull();
    expect(menu.getByTitle('Model: GPT-6 Astra')).toBeTruthy();
    expect(menu.getByTestId('session-computer-tool-toggle')).toBeTruthy();
    expect(menu.getByTestId('session-computer-tool-reset')).toBeTruthy();
    fireEvent.click(menu.getByTitle('Export conversation'));
    for (const name of [
      'Copy Raw',
      'Copy Summary',
      'Save Raw as Note',
      'Save Summary as Note',
      'Turn into Skill',
    ]) {
      expect(menu.getByRole('button', { name })).toBeTruthy();
    }
    fireEvent.click(menu.getByRole('button', { name: 'Forward session to another agent' }));
    expect(props.onOpenForward).toHaveBeenCalledOnce();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Session actions' })).toBeNull();
    await act(async () => {});
    expect(screen.getByTestId('held')).toHaveTextContent('false');
    expect(screen.getByRole('button', { name: 'Session menu' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Rename session' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Session name' }), {
      target: { value: 'Renamed' },
    });
    await act(async () => {
      fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    });
    expect(props.desktopTitleBar.onRename).toHaveBeenCalledWith('Renamed');
  });

  it.each([
    ['darwin', undefined, 80, 12],
    ['win32', true, 12, 150],
    ['win32', undefined, 12, 12],
    ['linux', undefined, 12, 12],
  ])('reserves native controls on %s with overlay %s', (platform, titleBarOverlay, left, right) => {
    expect(desktopTitleBarInsets({ platform, titleBarOverlay })).toEqual({
      paddingLeft: left,
      paddingRight: right,
    });
  });

  it('releases the workbench and closes the menu when the selected session changes', async () => {
    window.electronAPI = { isElectron: true };
    const { rerender, props } = header();
    fireEvent.click(screen.getByRole('button', { name: 'Session menu' }));
    await act(async () => {});
    expect(screen.getByTestId('held')).toHaveTextContent('true');
    rerender(
      <>
        <TopBar {...props} activeSessionId="s2" />
        <Probe />
      </>,
    );
    await act(async () => {});
    expect(screen.getByTestId('held')).toHaveTextContent('false');
    expect(screen.queryByRole('dialog', { name: 'Session actions' })).toBeNull();
  });
});
