import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor, cleanup, screen, fireEvent, within } from '@testing-library/react';

const ctl = vi.hoisted(() => ({
  ws: null as any,
  onSend: null as any,
  insertBlock: vi.fn(() => true),
  refSearchApi: null as any,
  openRequest: null as any,
  folder: null as any,
  forward: null as any,
  resolveProjects: null as any,
  resolveSessionsByAgent: {} as Record<string, any>,
  onNewSession: null as any,
  onFocusSession: null as any,
  createSession: null as any,
  // The active session is Consult; the new one the server hands back is not.
  CONSULT: {
    id: 's-consult',
    agent_id: 'agent-a',
    engine: 'claude-code',
    model: 'claude-opus-4-8',
    session_mode: 'consult',
  } as any,
  NEW_SESSION: {
    id: 's-new-a',
    agent_id: 'agent-a',
    engine: 'claude-code',
    model: 'claude-opus-4-8',
    session_mode: 'chat',
  } as any,
}));

(vi as any).mock('./utils/orgs.js', () => ({
  migrateFromLegacy: () => Promise.resolve(),
  fetchOrgs: () => Promise.resolve(),
  getActiveOrg: () => null,
  getOrgs: () => ({ orgs: [] }),
  getActiveOrgApiId: () => 'default',
  switchOrg: () => Promise.resolve(),
  reloadForOrgSwitch: () => {},
}));

(vi as any).mock('./utils/connection.js', () => ({
  getApiBase: () => window.location.origin,
  getConnectionConfig: () => ({ mode: 'local' }),
  getAuthHeaders: () => ({}),
  getServerBase: () => window.location.origin,
}));

(vi as any).mock('./components/Sidebar.jsx', () => ({
  default: function MockSidebar(p: any) {
    ctl.onNewSession = p.onNewSession;
    ctl.onFocusSession = p.onFocusSession;
    return <div data-testid="sidebar" data-active-session-id={p.activeSessionId || ''} />;
  },
}));

(vi as any).mock('./components/SessionSummarySidebar.jsx', () => ({
  default: function MockSessionSummary() {
    return <div data-testid="session-summary-mock" />;
  },
}));

(vi as any).mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: (callback: any) => {
    ctl.ws = callback;
    return {
      send: vi.fn(),
      connected: true,
      reconnecting: false,
      wsRef: { current: null },
    };
  },
}));
(vi as any).mock('./hooks/useDesktopNotifications.js', () => ({
  useDesktopNotifications: () => ({ notify: vi.fn() }),
}));
(vi as any).mock('./hooks/useKeyboardShortcuts.js', () => ({
  useKeyboardShortcuts: () => {},
}));
(vi as any).mock('./hooks/useVersionCheck.js', () => ({
  useVersionCheck: () => ({
    updateAvailable: false,
    serverVersion: null,
    clientVersion: '0',
    downloadUrl: '',
    dismiss: vi.fn(),
  }),
}));

(vi as any).mock('./utils/api.js', async (importOriginal: any) => {
  const mod = await importOriginal();
  const empty = { engineDefaultModels: { 'claude-code': 'claude-opus-4-8' } };
  ctl.createSession = vi.fn().mockResolvedValue(ctl.NEW_SESSION);
  return {
    ...mod,
    api: {
      ...mod.api,
      getModelConfig: vi.fn().mockResolvedValue(empty),
      getProjects: vi.fn(
        () =>
          new Promise((resolve: any) => {
            ctl.resolveProjects = resolve;
          }),
      ),
      getSessions: vi.fn(
        (agentId: any) =>
          new Promise((resolve: any) => {
            ctl.resolveSessionsByAgent[agentId] = resolve;
          }),
      ),
      createSession: (...args: any[]) => ctl.createSession(...args),
      getSession: vi.fn(async (id: string) =>
        id === ctl.NEW_SESSION.id ? ctl.NEW_SESSION : ctl.CONSULT,
      ),
      getArchivedSessions: vi.fn().mockResolvedValue([]),
      getSkills: vi.fn().mockResolvedValue([]),
      getDesigns: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn().mockResolvedValue([]),
      getSessionHandoffs: vi.fn().mockResolvedValue([]),
      getSessionProgress: vi.fn().mockResolvedValue({ steps: [] }),
      ensureSessionWorkspace: vi.fn().mockResolvedValue({ ok: true, skipped: true } as any),
      updateSession: vi.fn(async (id: string, patch: any) => ({ ...ctl.CONSULT, id, ...patch })),
    },
  };
});

const PROJECT_FIXTURE = [
  {
    id: 'proj-1',
    name: 'Project One',
    color: '#3b82f6',
    cwd: '/tmp/w1',
    ahw: '/tmp/w1',
    agents: [{ id: 'agent-a', name: 'A', color: '#3b82f6', engine: 'claude-code' }],
  },
];

vi.mock('./components/WikiBrowser', () => ({
  default: () => <div data-testid="legacy-wiki">Wiki</div>,
}));

vi.mock('./hooks/useOpenFolder', () => ({
  useOpenFolder: (deps: any) => {
    ctl.folder = deps;
    return vi.fn();
  },
}));
vi.mock('./components/SessionForwardCard', async (original) => ({
  ...(await original<typeof import('./components/SessionForwardCard')>()),
  setSessionForwardPressedHereHandler: (handler: any) => {
    ctl.forward = handler;
    return () => {
      ctl.forward = null;
    };
  },
}));
vi.mock('./components/MessageInput', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    default: forwardRef((props: any, _ref) => {
      ctl.onSend = props.onSend;
      ctl.refSearchApi = props.codeRefSearchApi;
      useImperativeHandle(_ref, () => ({ insertBlock: ctl.insertBlock }));
      return (
        <>
          <textarea data-message-composer />
          <code>src/app.ts:42:7</code>
        </>
      );
    }),
  };
});
import { openCodeMode } from './utils/codeMode';
import { api } from './utils/api';
import App from './App';

function mockFetch() {
  (globalThis as any).fetch = vi.fn((url: any) => {
    const u = String(url);
    if (u.includes('/setup/status')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ firstRun: false }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

const original = window.electronAPI;
let bridge: any;
beforeEach(() => {
  vi.clearAllMocks();
  ctl.resolveProjects = null;
  ctl.resolveSessionsByAgent = {};
  localStorage.clear();
  window.history.replaceState(null, '', '/#/chat');
  localStorage.setItem('activeAgentId', 'agent-a');
  mockFetch();
  bridge = {
    isElectron: true,
    codeModeLocalUi: true,
    desktopRunnerMachineId: 'mac-1',
    onOpenCodeViewRequest: (callback: any) => {
      ctl.openRequest = callback;
      return () => {
        ctl.openRequest = null;
      };
    },
    openCodeMode: vi.fn(async (target: any) => {
      ctl.openRequest(target);
      return { ok: true };
    }),
    codeView: {
      show: vi.fn(async () => ({ ok: true })),
      setRect: vi.fn(),
      getState: vi.fn(async () => null),
      onState: () => () => {},
      snapshot: vi.fn(async () => []),
    },
  };
  window.electronAPI = bridge;
});
afterEach(() => {
  cleanup();
  window.electronAPI = original;
});
async function start(rows = [ctl.CONSULT]) {
  render(<App />);
  await waitFor(() => expect(ctl.resolveProjects).toBeTypeOf('function'));
  await act(async () => ctl.resolveProjects(PROJECT_FIXTURE));
  await waitFor(() => expect(ctl.resolveSessionsByAgent['agent-a']).toBeTypeOf('function'));
  await act(async () => ctl.resolveSessionsByAgent['agent-a'](rows));
  if (rows.length) await act(async () => ctl.onFocusSession('agent-a', rows[0].id));
}

describe('explicit local session opens in the main window', () => {
  it.each(['composer', 'folder'] as const)(
    'opens from %s in the hosted Code view',
    async (source) => {
      await start();
      if (source === 'composer') await act(async () => ctl.onNewSession('agent-a'));
      if (source === 'folder')
        await act(async () => {
          const session = await ctl.folder.startSession('agent-a');
          ctl.folder.openSession(session, PROJECT_FIXTURE[0], { created: true });
        });
      await waitFor(() =>
        expect(bridge.codeView.show).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: ctl.NEW_SESSION.id, projectId: 'proj-1' }),
        ),
      );
      expect(screen.getByTestId('code-view')).toBeTruthy();
      expect(bridge.openCodeMode).not.toHaveBeenCalled();
    },
  );

  it('keeps a forwarded Hub session this computer runs out of the editor', async () => {
    await start();
    const session = { ...ctl.NEW_SESSION, runner_kind: 'desktop', runner_machine_id: 'mac-1' };
    await act(async () => ctl.ws({ type: 'session_created', agentId: 'agent-a', session }));
    await act(async () =>
      ctl.forward({
        agentId: 'agent-a',
        projectId: 'proj-1',
        sessionId: session.id,
        machineId: 'mac-1',
      }),
    );
    expect(bridge.codeView.show).not.toHaveBeenCalled();
    expect(bridge.openCodeMode).not.toHaveBeenCalled();
  });

  it('adds automated sessions without changing the selected session or its view', async () => {
    await start();
    fireEvent.click(screen.getByTestId('code-view-toggle-code'));
    await waitFor(() => expect(bridge.codeView.show).toHaveBeenCalled());
    bridge.codeView.show.mockClear();
    await act(async () =>
      ctl.ws({ type: 'session_created', agentId: 'agent-a', session: ctl.NEW_SESSION }),
    );
    expect(screen.getByTestId('sidebar').getAttribute('data-active-session-id')).toBe(
      ctl.CONSULT.id,
    );
    expect(screen.getByTestId('code-view-toggle-code')).toHaveAttribute('aria-pressed', 'true');
    expect(bridge.codeView.show).not.toHaveBeenCalled();
    expect(bridge.openCodeMode).not.toHaveBeenCalled();
  });
});

it('opens the first message of a local project in Code', async () => {
  await start([]);
  await act(async () => ctl.onSend('Build it'));
  await waitFor(() =>
    expect(bridge.codeView.show).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: ctl.NEW_SESSION.id }),
    ),
  );
  expect(bridge.openCodeMode).not.toHaveBeenCalled();
});

it('uses the folder result before its new project has arrived in the sidebar', async () => {
  await start();
  const project = {
    ...PROJECT_FIXTURE[0],
    id: 'new-project',
    agents: [{ id: 'new-agent', name: 'New agent', engine: 'claude-code' }],
  };
  const session = { ...ctl.NEW_SESSION, agent_id: 'new-agent' };
  await act(async () => {
    void ctl.folder.refreshAgents();
    ctl.folder.openSession(session, project, { created: true });
  });
  expect(bridge.openCodeMode).not.toHaveBeenCalled();
  await act(async () => ctl.resolveProjects([...PROJECT_FIXTURE, project]));
  await waitFor(() => expect(ctl.resolveSessionsByAgent['new-agent']).toBeTypeOf('function'));
  await act(async () => ctl.resolveSessionsByAgent['new-agent']([session]));
  await waitFor(() =>
    expect(bridge.codeView.show).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: session.id, projectId: project.id }),
    ),
  );
});

it('routes the public openCodeMode entry point into the current main page', async () => {
  await start();
  await act(async () => openCodeMode(ctl.CONSULT, 'proj-1'));
  await waitFor(() =>
    expect(bridge.codeView.show).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: ctl.CONSULT.id, projectId: 'proj-1' }),
    ),
  );
  expect(screen.getByTestId('code-view-toggle-code')).toHaveAttribute('aria-pressed', 'true');
});

it('keeps a later rail selection when Retry finishes', async () => {
  await start();
  bridge.codeView.show.mockResolvedValueOnce({ ok: false, error: 'Download failed' });
  await act(async () => ctl.onNewSession('agent-a'));
  expect(await screen.findByTestId('code-mode-fallback')).toHaveTextContent('Download failed');
  expect(screen.queryByTestId('code-view')).toBeNull();
  let ready!: (value: { ok: true }) => void;
  bridge.codeView.show.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        ready = resolve;
      }),
  );
  fireEvent.click(screen.getByTestId('code-mode-fallback-retry'));
  await act(async () => ctl.onFocusSession('agent-a', ctl.CONSULT.id));
  await act(async () => ready({ ok: true }));
  expect(screen.getByTestId('sidebar')).toHaveAttribute('data-active-session-id', ctl.CONSULT.id);
  expect(screen.getByTestId('code-view-toggle-chat')).toHaveAttribute('aria-pressed', 'true');
});

it('opens an uncached session of the active agent after fetching it', async () => {
  await start();
  const loadSessions = ctl.resolveSessionsByAgent['agent-a'];
  await act(async () => openCodeMode({ id: ctl.NEW_SESSION.id }, 'proj-1'));
  expect(api.getSession).toHaveBeenCalledWith(ctl.NEW_SESSION.id);
  await waitFor(() =>
    expect(bridge.codeView.show).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: ctl.NEW_SESSION.id, projectId: 'proj-1' }),
    ),
  );
  expect(screen.getByTestId('sidebar')).toHaveAttribute(
    'data-active-session-id',
    ctl.NEW_SESSION.id,
  );
  expect(screen.getByTestId('code-view-toggle-code')).toHaveAttribute('aria-pressed', 'true');
  expect(ctl.resolveSessionsByAgent['agent-a']).toBe(loadSessions);
  expect(ctl.createSession).not.toHaveBeenCalled();
});

it('opens an uncached same-agent session from folder without a session-created event', async () => {
  await start();
  await act(async () =>
    ctl.folder.openSession(ctl.NEW_SESSION, PROJECT_FIXTURE[0], { created: false }),
  );
  await waitFor(() =>
    expect(bridge.codeView.show).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: ctl.NEW_SESSION.id, projectId: 'proj-1' }),
    ),
  );
  expect(screen.getByTestId('code-view-toggle-code')).toHaveAttribute('aria-pressed', 'true');
  expect(ctl.createSession).not.toHaveBeenCalled();
});
it('mounts one whole-window status bar beneath the desktop workspace', async () => {
  await start();
  expect(screen.getAllByLabelText('Session status')).toHaveLength(1);
  const bar = screen.getByLabelText('Session status');
  expect(bar.parentElement).toHaveAttribute('data-shell-mode');
  expect(bar).toHaveTextContent('Claude');
  expect(bar).toHaveStyle({ height: '24px' });
});

it.each(['chat', 'code'] as const)(
  'keeps the session mode picker in the composer row in desktop %s, not the title bar',
  async (view) => {
    await start();
    if (view === 'code') {
      fireEvent.click(screen.getByTestId('code-view-toggle-code'));
      await waitFor(() => expect(screen.getByTestId('code-view-chat-column')).toBeTruthy());
    }
    const titleBar = screen.getByTestId('desktop-session-titlebar');
    expect(within(titleBar).queryByTestId('finalize-automation-select')).toBeNull();
    fireEvent.click(within(titleBar).getByRole('button', { name: 'Session menu' }));
    expect(
      within(screen.getByRole('dialog', { name: 'Session actions' })).queryByTestId(
        'finalize-automation-select',
      ),
    ).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getAllByTestId('finalize-automation-select')).toHaveLength(1);
    const row = screen.getByTestId('session-composer-controls');
    if (view === 'code') expect(screen.getByTestId('code-view-chat-column')).toContainElement(row);
    expect(row).toHaveClass('flex-wrap');
    expect(row).not.toHaveClass('sm:flex-nowrap');
    const picker = within(row).getByTestId('finalize-automation-select');
    expect(picker).toHaveTextContent('Consult');
    fireEvent.click(picker);
    fireEvent.click(screen.getByTestId('finalize-automation-option-merge'));
    await waitFor(() =>
      expect(api.updateSession).toHaveBeenCalledWith(
        ctl.CONSULT.id,
        expect.objectContaining({ finalize_automation: 'merge' }),
      ),
    );
    await waitFor(() =>
      expect(within(row).getByTestId('finalize-automation-select')).toHaveTextContent('Auto Merge'),
    );
  },
);

it('offers the legacy Open in Code mode action when the desktop has no codeView API', async () => {
  delete bridge.codeView;
  bridge.openCodeMode = vi.fn(async () => ({ ok: true }));
  await start();
  fireEvent.click(await screen.findByTestId('topbar-open-code-mode'));
  expect(bridge.openCodeMode).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: ctl.CONSULT.id, projectId: 'proj-1' }),
  );
});

describe('pages opened by an older desktop', () => {
  it.each([
    [true, 'chat'],
    [false, 'chat'],
    [true, 'wiki'],
  ] as const)(
    'loads the URL session (in list: %s, tab: %s) and connects its editor selection, file clicks and reference search',
    async (listed, tab) => {
      delete bridge.codeView;
      delete bridge.onOpenCodeViewRequest;
      let insert: any;
      const unsubscribe = vi.fn();
      bridge.codeMode = {
        openFile: vi.fn(async () => ({ ok: true })),
        onInsertIntoComposer: vi.fn((callback) => {
          insert = callback;
          return unsubscribe;
        }),
        searchRefs: vi.fn(async () => ({ items: [], active: null, symbols: true })),
        activeEditorRef: vi.fn(async () => ({ items: [], active: null, symbols: true })),
      };
      localStorage.setItem('activeSessionId:agent-a', ctl.CONSULT.id);
      window.history.replaceState(
        null,
        '',
        `/panel/proj-1/session/${ctl.NEW_SESSION.id}${tab === 'wiki' ? '/wiki' : ''}`,
      );
      render(<App />);
      await waitFor(() => expect(ctl.resolveProjects).toBeTypeOf('function'));
      await act(async () => ctl.resolveProjects(PROJECT_FIXTURE));
      await waitFor(() => expect(ctl.resolveSessionsByAgent['agent-a']).toBeTypeOf('function'));
      await act(async () =>
        ctl.resolveSessionsByAgent['agent-a'](
          listed ? [ctl.CONSULT, ctl.NEW_SESSION] : [ctl.CONSULT],
        ),
      );
      await waitFor(() =>
        expect(screen.getByTestId('sidebar')).toHaveAttribute(
          'data-active-session-id',
          ctl.NEW_SESSION.id,
        ),
      );
      expect(api.getSession).toHaveBeenCalledWith(ctl.NEW_SESSION.id);
      await waitFor(() =>
        expect(api.getMessages).toHaveBeenCalledWith(ctl.NEW_SESSION.id, { limit: 40 }),
      );
      if (tab === 'wiki') expect(screen.getByTestId('legacy-wiki')).toBeInTheDocument();
      await waitFor(() => expect(insert).toBeTypeOf('function'));
      act(() =>
        insert({
          path: 'src/app.ts',
          startLine: 3,
          endLine: 4,
          languageId: 'typescript',
          text: 'const x = 1;',
        }),
      );
      await waitFor(() =>
        expect(ctl.insertBlock).toHaveBeenCalledWith(expect.stringContaining('const x = 1;')),
      );
      expect(window.location.pathname).toBe(`/panel/proj-1/session/${ctl.NEW_SESSION.id}`);
      fireEvent.click(screen.getByText('src/app.ts:42:7'));
      expect(bridge.codeMode.openFile).toHaveBeenCalledWith({
        path: 'src/app.ts',
        line: 42,
        column: 7,
      });
      await ctl.refSearchApi.searchRefs({ query: 'app' });
      await ctl.refSearchApi.activeEditorRef();
      expect(bridge.codeMode.searchRefs).toHaveBeenCalledWith({ query: 'app' });
      expect(bridge.codeMode.activeEditorRef).toHaveBeenCalled();
      await act(async () => ctl.onFocusSession('agent-a', ctl.CONSULT.id));
      expect(unsubscribe).toHaveBeenCalled();
      bridge.codeMode.openFile.mockClear();
      fireEvent.click(screen.getByText('src/app.ts:42:7'));
      expect(bridge.codeMode.openFile).not.toHaveBeenCalled();
      expect(ctl.refSearchApi).toBeNull();
      cleanup();
    },
  );
});

it("opens the agent's browser in the editor when it is used in Code", async () => {
  const stateListeners = new Set<any>();
  bridge.codeView.onState = (callback: any) => {
    stateListeners.add(callback);
    return () => stateListeners.delete(callback);
  };
  bridge.codeView.showAgentBrowser = vi.fn(async () => ({ ok: true }));
  await start();
  const sid = ctl.CONSULT.id;
  await act(async () =>
    ctl.ws({
      type: 'active-tasks-snapshot',
      tasks: [{ sessionId: sid, agentId: 'agent-a', messageId: 'm-1', startedAt: Date.now() }],
    }),
  );
  await act(async () =>
    ctl.ws({
      type: 'session-event',
      sessionId: sid,
      messageId: 'm-1',
      seq: 1,
      event: { type: 'browser_tool_activity', phase: 'started', actionId: 'a-1', op: 'navigate' },
    }),
  );
  expect(bridge.codeView.showAgentBrowser).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('code-view-toggle-code'));
  await waitFor(() => expect(bridge.codeView.show).toHaveBeenCalled());
  const shown = { ...bridge.codeView.show.mock.calls[0][0], status: { state: 'ready' } };
  await act(async () =>
    stateListeners.forEach((listener) => listener({ shown, visible: true, loaded: [shown] })),
  );
  await waitFor(() =>
    expect(bridge.codeView.showAgentBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: sid, projectId: 'proj-1', auto: true }),
    ),
  );
  await act(async () => ctl.ws({ type: 'browser_login_requested', sessionId: sid }));
  await waitFor(() =>
    expect(bridge.codeView.showAgentBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: sid, auto: false }),
    ),
  );
});

it('changes the badge beside Stop Finalize from QA to waiting to land, and back', async () => {
  const row = {
    ...ctl.CONSULT,
    session_mode: 'chat',
    name: 'Fix login',
    state: 'waiting_to_land',
    finalize_status: 'running',
    finalize_phase: 'waiting_to_land',
  };
  await start([row]);
  const badge = () => screen.getByTestId('desktop-finalize-status');
  await waitFor(() => expect(badge()).toHaveTextContent('waiting to land'));

  const phaseChanged = (phase_detail: unknown) =>
    act(async () =>
      ctl.ws({
        type: 'finalize_run_phase_changed',
        run_id: 'run-1',
        session_id: row.id,
        phase: 'qa',
        status: 'running',
        phase_detail,
      }),
    );
  await phaseChanged(null);
  expect(badge()).toHaveTextContent('running qa');
  await phaseChanged({
    kind: 'waiting_for_landing_turn',
    runsAhead: 3,
    since: '2026-12-28T10:00:00Z',
  });
  expect(badge()).toHaveTextContent('waiting to land');
  await phaseChanged(null);
  expect(badge()).toHaveTextContent('running qa');
});
