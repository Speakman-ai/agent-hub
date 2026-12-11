import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/codeMode', () => ({
  codeModeAvailable: () => true,
  codeModeElsewhereReason: () => null,
}));
vi.mock('../../utils/currentHubUrl', () => ({ currentHubUrl: () => 'https://hub.example.com' }));
vi.mock('../EpicView', () => ({
  default: ({ epicId }: { epicId: string }) => <div data-testid="epic-view">{epicId}</div>,
}));
const getSessionSummary = vi.fn();
const getBoardCards = vi.fn();
vi.mock('../../utils/api', () => ({
  api: {
    getSessionSummary: (...a: unknown[]) => getSessionSummary(...a),
    getBoardCards: (...a: unknown[]) => getBoardCards(...a),
    getOnDemandReview: vi.fn(async () => ({ review: null, history: [], running: false })),
    listOnDemandReviewBranches: vi.fn(async () => ({ branches: [], supported: true })),
  },
}));

import { workbenchOverlay, WORKBENCH_OVERLAY_SELECTOR } from './workbenchOverlay';
import OnDemandReviewButton from '../OnDemandReviewButton';
import MessageInput from '../MessageInput';
import DesktopSessionTitleBar from './DesktopSessionTitleBar';
import CodeViewFrame from './CodeViewFrame';
import CodeViewToggle from './SessionViewSwitch';
import { useCodeModeMenu } from '../../hooks/useCodeModeMenu';
import { useCodeView, type UseCodeViewParams } from './useCodeView';
import { CODE_VIEW_LAYOUT_KEY, type CodeViewApi, type MainViewTarget } from './codeViewModel';

type Listener = (event: any) => void;

function fakeCodeView() {
  const listeners: Record<string, Set<Listener>> = {
    state: new Set(),
    insertIntoComposer: new Set(),
    focusPanelTab: new Set(),
    toggleChat: new Set(),
    paneFocus: new Set(),
  };
  const sub = (name: string) => (cb: Listener) => {
    listeners[name].add(cb);
    return () => listeners[name].delete(cb);
  };
  const api = {
    show: vi.fn(async () => ({ ok: true as const })),
    setRect: vi.fn(),
    close: vi.fn(async () => ({ ok: true as const })),
    getState: vi.fn(async () => ({ shown: null, visible: false, loaded: [] })),
    onState: vi.fn(sub('state')),
    snapshot: vi.fn(async () => [
      { x: 10, y: 20, width: 600, height: 400, dataUrl: 'data:image/png;base64,AA==' },
    ]),
    openFile: vi.fn(async () => ({ ok: true as const })),
    onInsertIntoComposer: vi.fn(sub('insertIntoComposer')),
    onFocusPanelTab: vi.fn(sub('focusPanelTab')),
    onToggleChat: vi.fn(sub('toggleChat')),
    onPaneFocus: vi.fn(sub('paneFocus')),
  };
  const emit = (name: string, event: unknown) => {
    for (const l of [...listeners[name]]) l(event);
  };
  return { api: api as unknown as CodeViewApi & typeof api, emit };
}

const REF = { hubUrl: 'https://hub.example.com', projectId: 'p', sessionId: 's1' };

function Harness(
  props: Partial<UseCodeViewParams> & {
    api: CodeViewApi;
    startInCode?: boolean;
    composer?: ReactNode;
    connected?: boolean;
  },
) {
  const { api, startInCode = true, composer, connected, ...rest } = props;
  const params: UseCodeViewParams = {
    enabled: true,
    session: { id: 's1', project_id: 'p', linked_epic_id: 'e1' },
    projectId: 'p',
    onSessionPage: true,
    insertIntoComposer: () => true,
    sendToAgent: () => undefined,
    notify: () => undefined,
    openView: () => undefined,
    openLog: () => undefined,
    api,
    hubUrl: REF.hubUrl,
    ...rest,
  };
  const controller = useCodeView(params);
  const started = useRef(false);
  if (startInCode && !started.current && controller.offered) {
    started.current = true;
    queueMicrotask(() => controller.setView('code'));
  }
  return (
    <>
      {controller.offered ? (
        <CodeViewToggle
          view={controller.view}
          onChange={(v) => v !== 'repo' && controller.setView(v)}
        />
      ) : null}
      <CodeViewFrame
        controller={controller}
        epic={{}}
        onOpenView={params.openView}
        connected={connected}
      >
        <div data-testid="chat">
          {composer ?? <textarea aria-label="Message" data-message-composer />}
          chat <code data-file-ref="">src/app.ts:42</code>
          <a href="/projects/p/board?card=c9">card link</a>
        </div>
      </CodeViewFrame>
    </>
  );
}

let rects: Map<string, DOMRect>;
const rectOf = (x: number, y: number, width: number, height: number) =>
  ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height }) as DOMRect;

beforeEach(() => {
  localStorage.clear();
  rects = new Map([
    ['code-view-workbench', rectOf(220, 40, 800, 600)],
    ['code-view', rectOf(220, 40, 1200, 600)],
  ]);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const id = this.getAttribute('data-testid') ?? '';
    return (
      rects.get(id) ??
      (this.matches(WORKBENCH_OVERLAY_SELECTOR) ? rectOf(300, 50, 250, 300) : rectOf(0, 0, 0, 0))
    );
  });
  getSessionSummary.mockResolvedValue({ linkedCard: { id: 'c1', columnName: 'In Progress' } });
  getBoardCards.mockResolvedValue([
    { id: 'c1', title: 'Session card', description: 'Do it' },
    { id: 'c9', title: 'Other card', description: '' },
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('CodeViewFrame', () => {
  it('keeps the transcript and editor visible while the Hub reconnects, only in Code', async () => {
    const { api } = fakeCodeView();
    const view = render(<Harness api={api} connected={false} />);
    await flush();
    expect(
      screen.getByText('Hub offline').closest('.code-pane-state')?.getAttribute('data-state'),
    ).toBe('offline');
    expect(screen.getByTestId('chat')).toBeTruthy();
    expect(screen.getByTestId('code-view-workbench')).toBeTruthy();
    view.rerender(<Harness api={api} connected />);
    expect(screen.queryByText('Hub offline')).toBeNull();
    view.rerender(<Harness api={api} connected={false} />);
    fireEvent.click(screen.getByTestId('code-view-toggle-chat'));
    await flush();
    expect(screen.queryByText('Hub offline')).toBeNull();
  });

  it('scopes shared chrome to Code and reserves only one pixel for the chat seam', async () => {
    const { api } = fakeCodeView();
    render(<Harness api={api} />);
    await flush();
    expect(screen.getByTestId('code-view').classList.contains('code-view-surface')).toBe(true);
    expect(screen.getByTestId('code-view-divider').style.width).toBe('1px');
    expect(screen.getByRole('tab', { name: 'Chat' }).classList.contains('code-pane-tab')).toBe(
      true,
    );
    const chat = screen.getByTestId('chat');
    fireEvent.click(screen.getByTestId('code-view-toggle-chat'));
    await flush();
    expect(chat.closest('.code-view-surface')).toBeNull();
    expect(screen.getByTestId('chat')).toBe(chat);
  });

  it.each([false, true])(
    'holds the workbench for the real title bar Review branch menu with left chat (collapsed=%s)',
    async (collapsed) => {
      vi.stubGlobal('innerWidth', 1440);
      localStorage.setItem(CODE_VIEW_LAYOUT_KEY, JSON.stringify({ side: 'left', collapsed }));
      const { api } = fakeCodeView();
      const view = render(
        <>
          <DesktopSessionTitleBar
            session={{ id: 's1', name: 'Review session' }}
            onRename={vi.fn()}
            viewToggle={<CodeViewToggle view="code" onChange={vi.fn()} />}
            reviewAction={
              <OnDemandReviewButton
                session={{
                  id: 's1',
                  runner_kind: 'desktop',
                  runner_machine_id: 'm1',
                  runner_online: true,
                  owner_user_id: 'u1',
                }}
                currentUserId="u1"
                machineId="m1"
                localServer={false}
              />
            }
          >
            Session actions
          </DesktopSessionTitleBar>
          <Harness api={api} />
        </>,
      );
      await flush();
      const rect = { x: 220, y: 40, width: 800, height: 600 };
      expect(api.setRect).toHaveBeenLastCalledWith(rect);
      fireEvent.click(screen.getByRole('button', { name: 'Choose the branch to review against' }));
      await screen.findByRole('textbox', { name: 'Branch to review against' });
      await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
      expect(api.snapshot).toHaveBeenCalled();
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(rect));
      fireEvent.click(screen.getByRole('button', { name: 'Choose the branch to review against' }));
      await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
      fireEvent.mouseDown(document.body);
      await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(rect));
      view.unmount();
    },
  );

  it('shows the session and reports the workbench rectangle, then null when the Code view leaves', async () => {
    const { api } = fakeCodeView();
    const view = render(<Harness api={api} />);
    await flush();
    expect(screen.getByTestId('code-view')).toBeTruthy();
    expect(api.show).toHaveBeenCalledWith(REF);
    expect(api.setRect).toHaveBeenLastCalledWith({ x: 220, y: 40, width: 800, height: 600 });

    // A window resize (or zoom, which resizes the viewport) moves it.
    rects.set('code-view-workbench', rectOf(60, 40, 960, 600));
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(api.setRect).toHaveBeenLastCalledWith({ x: 60, y: 40, width: 960, height: 600 });

    // Another view of the main window: hidden, and the chat is still there.
    view.rerender(<Harness api={api} onSessionPage={false} />);
    await flush();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
    expect(screen.queryByTestId('code-view')).toBeNull();
    expect(screen.getByTestId('chat')).toBeTruthy();

    view.rerender(<Harness api={api} />);
    await flush();
    expect(api.setRect).toHaveBeenLastCalledWith({ x: 60, y: 40, width: 960, height: 600 });

    view.unmount();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
  });

  it('reports null when switching to the Chat view with the toggle', async () => {
    const { api } = fakeCodeView();
    render(<Harness api={api} />);
    await flush();
    fireEvent.click(screen.getByTestId('code-view-toggle-chat'));
    await flush();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
    expect(screen.getByTestId('chat')).toBeTruthy();
  });

  it('offers no Code view without the API or for a session that cannot open here', async () => {
    render(<Harness api={null as unknown as CodeViewApi} />);
    await flush();
    expect(screen.queryByTestId('code-view-toggle')).toBeNull();
    expect(screen.queryByTestId('code-view')).toBeNull();
    expect(screen.getByTestId('chat')).toBeTruthy();
  });

  it('hides the workbench behind a snapshot while the divider is dragged, then saves the width', async () => {
    const { api } = fakeCodeView();
    render(<Harness api={api} />);
    await flush();
    const divider = screen.getByTestId('code-view-divider');
    fireEvent.pointerDown(divider, { button: 0, pointerId: 1, clientX: 1040 });
    await flush();
    expect(api.snapshot).toHaveBeenCalled();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
    expect(document.querySelector('[data-testid="code-view-workbench"] img')).toBeTruthy();

    // Row is 220..1420; chat on the right, so the pointer at 920 makes it 500 wide.
    fireEvent.pointerMove(divider, { pointerId: 1, clientX: 920 });
    fireEvent.pointerUp(divider, { pointerId: 1, clientX: 920 });
    await flush();
    expect(JSON.parse(localStorage.getItem(CODE_VIEW_LAYOUT_KEY) ?? '{}')).toMatchObject({
      width: 500,
    });
    expect(screen.getByTestId('code-view-chat-column').style.width).toBe('500px');
    expect(api.setRect).toHaveBeenLastCalledWith({ x: 220, y: 40, width: 800, height: 600 });
  });

  it('hides the workbench while a modal dialog is open and restores it when it closes', async () => {
    const { api } = fakeCodeView();
    render(<Harness api={api} />);
    await flush();
    expect(api.setRect).toHaveBeenLastCalledWith({ x: 220, y: 40, width: 800, height: 600 });

    // A step log or any other modal dialog, drawn over the whole window.
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    for (const [key, value] of Object.entries(workbenchOverlay)) dialog.setAttribute(key, value);
    document.body.appendChild(dialog);
    await flush();
    await flush();
    expect(api.snapshot).toHaveBeenCalled();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));

    dialog.remove();
    await flush();
    await flush();
    expect(api.setRect).toHaveBeenLastCalledWith({ x: 220, y: 40, width: 800, height: 600 });
  });

  it('leaves the workbench alone for dialogs when the Code view is not on screen', async () => {
    const { api } = fakeCodeView();
    render(<Harness api={api} startInCode={false} />);
    await flush();
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    for (const [key, value] of Object.entries(workbenchOverlay)) dialog.setAttribute(key, value);
    document.body.appendChild(dialog);
    await flush();
    expect(api.snapshot).not.toHaveBeenCalled();
    expect(api.setRect.mock.calls.every(([rect]) => rect === null)).toBe(true);
    dialog.remove();
  });

  it('moves the chat to the left and collapses it, saved on the machine', async () => {
    const { api, emit } = fakeCodeView();
    const view = render(<Harness api={api} />);
    await flush();
    fireEvent.click(screen.getByTestId('code-view-chat-menu'));
    await flush();
    fireEvent.click(screen.getByTestId('code-view-move-chat'));
    await flush();
    expect(screen.getByTestId('code-view-chat-column').style.order).toBe('0');
    expect(JSON.parse(localStorage.getItem(CODE_VIEW_LAYOUT_KEY) ?? '{}')).toMatchObject({
      side: 'left',
    });

    act(() => emit('toggleChat', { ...REF, type: 'toggleChat' }));
    expect(screen.getByTestId('code-view-show-chat')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(CODE_VIEW_LAYOUT_KEY) ?? '{}')).toMatchObject({
      collapsed: true,
    });

    // Survives a restart: a fresh mount reads the saved layout.
    view.unmount();
    render(<Harness api={api} />);
    await flush();
    expect(screen.getByTestId('code-view-show-chat')).toBeTruthy();
    fireEvent.click(screen.getByTestId('code-view-show-chat'));
    expect(screen.getByTestId('code-view-chat-column').style.order).toBe('0');
  });

  it('puts editor inserts into the composer on the Chat tab', async () => {
    const { api, emit } = fakeCodeView();
    const insertIntoComposer = vi.fn(() => true);
    render(<Harness api={api} insertIntoComposer={insertIntoComposer} />);
    await flush();
    fireEvent.click(screen.getByTestId('code-view-tab-card'));
    const insert = { path: 'a.ts', startLine: 1, endLine: 2, languageId: 'ts', text: 'x' };
    act(() => emit('insertIntoComposer', { ...REF, type: 'insertIntoComposer', insert }));
    expect(insertIntoComposer).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('code-view-tab-chat').getAttribute('aria-selected')).toBe('true');

    // Another session's editor does not write into this composer.
    act(() =>
      emit('insertIntoComposer', {
        ...REF,
        sessionId: 'other',
        type: 'insertIntoComposer',
        insert,
      }),
    );
    expect(insertIntoComposer).toHaveBeenCalledTimes(1);
  });

  it('routes the editor tab requests to the column or the main view', async () => {
    const { api, emit } = fakeCodeView();
    const openView = vi.fn();
    const openLog = vi.fn();
    render(<Harness api={api} openView={openView} openLog={openLog} />);
    await flush();

    act(() =>
      emit('focusPanelTab', {
        ...REF,
        type: 'focusPanelTab',
        tab: 'board',
        target: { cardId: 'c9' },
      }),
    );
    await flush();
    expect(screen.getByTestId('code-view-tab-card').getAttribute('aria-selected')).toBe('true');
    expect((await screen.findByTestId('code-view-card-title')).textContent).toBe('Other card');

    act(() => emit('focusPanelTab', { ...REF, type: 'focusPanelTab', tab: 'epic' }));
    expect(screen.getByTestId('epic-view').textContent).toBe('e1');

    const log = { runId: 'r1', stepIndex: 3, name: 'test' };
    act(() =>
      emit('focusPanelTab', { ...REF, type: 'focusPanelTab', tab: 'chat', target: { log } }),
    );
    expect(openLog).toHaveBeenCalledWith(log);
    expect(screen.getByTestId('code-view-tab-chat').getAttribute('aria-selected')).toBe('true');

    act(() => emit('focusPanelTab', { ...REF, type: 'focusPanelTab', tab: 'wiki' }));
    expect(openView).toHaveBeenLastCalledWith({ view: 'wiki', wikiProjectId: 'p' });
    act(() => emit('focusPanelTab', { ...REF, type: 'focusPanelTab', tab: 'board' }));
    expect(openView).toHaveBeenLastCalledWith({ view: 'kanban:p' });
  });

  it('opens file references in the editor and card links in the column', async () => {
    const { api } = fakeCodeView();
    render(<Harness api={api} />);
    await flush();
    fireEvent.click(screen.getByText('src/app.ts:42'));
    expect(api.openFile).toHaveBeenCalledWith({ ...REF, path: 'src/app.ts', line: 42 });

    fireEvent.click(screen.getByText('card link'));
    await flush();
    expect(screen.getByTestId('code-view-tab-card').getAttribute('aria-selected')).toBe('true');
  });

  it('shows a failed start with Retry while the chat stays usable', async () => {
    const { api } = fakeCodeView();
    api.show.mockResolvedValueOnce({ ok: false, error: 'No room' } as never);
    render(<Harness api={api} />);
    await flush();
    expect(screen.queryByTestId('code-view')).toBeNull();
    expect(screen.getByTestId('code-mode-fallback').textContent).toContain('No room');
    expect(screen.getByTestId('chat')).toBeTruthy();
    fireEvent.click(screen.getByTestId('code-mode-fallback-retry'));
    await flush();
    expect(api.show).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('code-view-status').textContent).toContain('Opening the editor');
  });
});

/** Real main-route transitions, including unmounting the chat on Board/Wiki. */
function RoutedHarness({ api }: { api: CodeViewApi | null }) {
  const [target, navigate] = useState<MainViewTarget>({ view: 'chat' });
  const [sessionId, selectSession] = useState<string | null>('s1');
  const controller = useCodeView({
    enabled: true,
    session: sessionId ? { id: sessionId } : null,
    projectId: 'p',
    onSessionPage: target.view === 'chat',
    currentView: target.view,
    wikiProjectId: target.wikiProjectId,
    api,
    hubUrl: REF.hubUrl,
    openView: navigate,
    openLog: vi.fn(),
    insertIntoComposer: () => true,
    sendToAgent: vi.fn(),
    notify: vi.fn(),
  });
  useCodeModeMenu({ id: sessionId } as never, 'p', vi.fn(), {
    active: controller.sessionViewActive,
    setView: controller.setView,
  });
  return (
    <>
      <span data-testid="route">{target.view}</span>
      <span data-testid="selected">{sessionId}</span>
      {controller.sessionViewActive && (
        <div data-testid="session-bar">
          <CodeViewToggle
            view={controller.view}
            onChange={(v) => v !== 'repo' && controller.setView(v)}
          />
        </div>
      )}
      <button onClick={() => navigate({ view: 'settings' })}>Settings</button>
      <button onClick={() => navigate({ view: 'kanban:p' })}>Standalone board</button>
      <button
        onClick={() => {
          selectSession('s2');
          navigate({ view: 'chat' });
        }}
      >
        Second session
      </button>
      <button
        onClick={() => {
          selectSession('s1');
          navigate({ view: 'chat' });
        }}
      >
        First session
      </button>
      <button
        onClick={() => {
          selectSession(null);
          navigate({ view: 'kanban:p' });
        }}
      >
        No session
      </button>
      {target.view === 'chat' && (
        <CodeViewFrame controller={controller} epic={{}} onOpenView={controller.openMainView}>
          <div data-testid="session-chat">Session chat</div>
        </CodeViewFrame>
      )}
    </>
  );
}

describe('session views in the main window', () => {
  it('routes Board/Wiki through existing pages, hides the workbench and returns to the same session', async () => {
    const { api } = fakeCodeView();
    render(<RoutedHarness api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Code' }));
    await flush();
    expect(api.show).toHaveBeenCalledWith(REF);
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    await flush();
    expect(screen.getByTestId('route')).toHaveTextContent('kanban:p');
    expect(screen.getByTestId('selected')).toHaveTextContent('s1');
    expect(screen.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('session-chat')).toBeNull();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
    fireEvent.click(screen.getByRole('button', { name: 'Code' }));
    await flush();
    expect(screen.getByTestId('session-chat')).toBeTruthy();
    expect(api.show).toHaveBeenLastCalledWith(REF);
    expect(api.setRect).toHaveBeenLastCalledWith({ x: 220, y: 40, width: 800, height: 600 });
    expect(api.close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
    await flush();
    expect(screen.queryByTestId('code-view')).toBeNull();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
  });

  it('remembers each session view in memory and keeps standalone project pages independent', async () => {
    const { api } = fakeCodeView();
    render(<RoutedHarness api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    fireEvent.click(screen.getByRole('button', { name: 'Second session' }));
    await flush();
    expect(screen.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'First session' }));
    await flush();
    expect(screen.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('route')).toHaveTextContent('kanban:p');
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByTestId('session-bar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Standalone board' }));
    expect(screen.queryByTestId('session-bar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'No session' }));
    expect(screen.queryByTestId('session-bar')).toBeNull();
  });

  it('falls back to the changes view if this window can no longer host the editor', async () => {
    const { api } = fakeCodeView();
    const view = render(<RoutedHarness api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Code' }));
    await flush();
    view.rerender(<RoutedHarness api={null} />);
    await flush();
    expect(screen.getByRole('button', { name: 'Code' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('code-view')).toBeNull();
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
  });

  it('routes editor Board and Wiki requests into the same switch state', async () => {
    const { api, emit } = fakeCodeView();
    render(<RoutedHarness api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Code' }));
    await flush();
    act(() => emit('focusPanelTab', { ...REF, tab: 'board' }));
    await flush();
    expect(screen.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');
    act(() => emit('focusPanelTab', { ...REF, tab: 'wiki' }));
    await flush();
    // Wiki is a More page: the session keeps its bar, none of the three is marked.
    expect(screen.getByTestId('route')).toHaveTextContent('wiki');
    for (const name of ['Chat', 'Code', 'Board'])
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(api.setRect).toHaveBeenLastCalledWith(null));
  });
});

it('keyboard focus reveals chat and focuses its composer, marking the column focused only for chat', async () => {
  const { api, emit } = fakeCodeView();
  render(
    <Harness
      api={api}
      composer={<MessageInput onSend={vi.fn()} onCancel={vi.fn()} disabled={false} />}
    />,
  );
  await flush();
  const composer = screen.getByRole('textbox');
  const fileInput = screen.getByTestId('chat').querySelector('input[type="file"]');
  expect(fileInput).toHaveClass('hidden');
  expect(fileInput).not.toBeDisabled();
  expect(
    fileInput!.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  // MessageInput focuses on mount; move focus away so only the keyboard request can restore it.
  screen.getByRole('button', { name: 'Code' }).focus();
  expect(composer).not.toHaveFocus();
  act(() => emit('toggleChat', REF));
  await flush();
  expect(screen.getByTestId('code-view-chat-column')).toHaveClass('hidden');
  act(() => {
    emit('focusPanelTab', { ...REF, tab: 'chat' });
    emit('paneFocus', { ...REF, pane: 'panel' });
  });
  await waitFor(() => expect(composer).toHaveFocus());
  const column = () => screen.getByTestId('code-view-chat-column');
  expect(column()).toHaveAttribute('data-chat-focused');
  // No visible ring: the column is marked for state only.
  expect(column().querySelector('.border-gh-accent')).toBeNull();
  act(() => emit('paneFocus', { ...REF, sessionId: 'other', pane: 'editor' }));
  expect(column()).toHaveAttribute('data-chat-focused');
  act(() => emit('paneFocus', { ...REF, pane: 'editor' }));
  expect(column()).not.toHaveAttribute('data-chat-focused');
});

it('native view requests share title-bar navigation and keep the session on Board and Wiki', async () => {
  let request!: (view: 'chat' | 'code' | 'board' | 'wiki') => void;
  window.electronAPI = {
    onSessionViewRequest: (cb) => {
      request = cb;
      return () => {};
    },
  };
  const { api } = fakeCodeView();
  const mounted = render(<RoutedHarness api={api} />);
  try {
    for (const [view, route] of [
      ['code', 'chat'],
      ['board', 'kanban:p'],
      ['wiki', 'wiki'],
      ['chat', 'chat'],
    ] as const) {
      act(() => request(view));
      await flush();
      expect(screen.getByTestId('selected')).toHaveTextContent('s1');
      expect(screen.getByTestId('route')).toHaveTextContent(route);
      if (view !== 'wiki')
        expect(
          screen.getByRole('button', { name: view[0].toUpperCase() + view.slice(1) }),
        ).toHaveAttribute('aria-pressed', 'true');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    act(() => request('code'));
    expect(screen.getByTestId('route')).toHaveTextContent('settings');
  } finally {
    mounted.unmount();
    delete window.electronAPI;
  }
});

it('cancels pending composer focus when leaving Code instead of replaying it on return', async () => {
  const { api, emit } = fakeCodeView();
  render(<Harness api={api} />);
  await flush();
  act(() => emit('focusPanelTab', { ...REF, tab: 'chat' }));
  fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
  fireEvent.click(screen.getByRole('button', { name: 'Code' }));
  await flush();
  expect(screen.getByRole('textbox', { name: 'Message' })).not.toHaveFocus();
});
