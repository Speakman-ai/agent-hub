import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const testState = vi.hoisted(() => ({
  accountKey: 'sidebarCollapsedProjects:user-a',
  cacheLoad: vi.fn<() => Promise<string[]>>(),
  cacheSaverFactory: vi.fn(),
  api: {
    getHealth: vi.fn(),
    getEpics: vi.fn().mockResolvedValue([]),
    getSessionChanges: vi.fn(),
    getSessionCommits: vi.fn(),
    getSessionCommitFiles: vi.fn(),
    getSessionFolder: vi.fn(),
    getProjectDesktopRunners: vi.fn().mockResolvedValue({ runners: [] }),
    getGoogleStatus: vi.fn(),
    getMySidebarCollapsedProjects: vi.fn(),
    putMySidebarCollapsedProject: vi.fn(),
    deleteProject: vi.fn(),
    getSessionFolders: vi.fn(),
    createSessionFolder: vi.fn(),
    renameSessionFolder: vi.fn(),
    deleteSessionFolder: vi.fn(),
    setSessionFolder: vi.fn(),
  },
  navGroups: (() => []) as (project?: any, agents?: any) => any[],
  app: {
    agents: [
      { id: 'agent-1', projectId: 'project-1', name: 'Agent', color: '#fff' },
      { id: 'agent-2', projectId: 'project-1', name: 'Second', color: '#fff' },
    ],
    projects: [{ id: 'project-1', name: 'Project One', color: '#fff' }],
    activeAgentId: 'agent-1',
    setActiveAgentId: vi.fn(),
    sessions: [],
    activeSessionId: null,
    setActiveSessionId: vi.fn(),
    handleNewSession: vi.fn(),
    handleDeleteSession: vi.fn(),
    archivedSessions: [],
    handleRestoreSession: vi.fn(),
    restoringSessionIds: new Set(),
    handleSwitchOrg: vi.fn(),
    refreshProjects: vi.fn(),
    refreshAgents: vi.fn(),
    activeTasks: {},
    finalizeStatusBySession: {},
    unreadTicketCounts: {},
    openPullCounts: {},
    securityOpenCounts: {},
    skillImprovementCounts: {} as Record<string, number>,
    activeReviews: {},
    changesReady: {},
    handleRenameSession: vi.fn(),
    handleTogglePinSession: vi.fn(),
    reloadAgentSessions: vi.fn(),
    handleReorderProjects: vi.fn(),
    handleOpenHandoffSession: vi.fn(),
    reloadMessages: vi.fn(),
    connected: true,
    reconnecting: false,
  },
}));
const sharedSaverState = vi.hoisted(() => ({ savers: [] as any[] }));

vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  Alert: { alert: vi.fn() },
  Platform: { OS: 'ios' },
  Pressable: nativeHost('Pressable'),
  ScrollView: nativeHost('ScrollView'),
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TextInput: nativeHost('TextInput'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: nativeHost('SafeAreaView') }));
// ProjectIcon renders lucide-react-native, which does not load under vitest.
vi.mock('./ProjectIcon', () => ({ default: nativeHost('ProjectIcon') }));
vi.mock('lucide-react-native', () => ({
  Laptop: nativeHost('Laptop'),
  Pin: nativeHost('Pin'),
  PinOff: nativeHost('PinOff'),
  Folder: nativeHost('Folder'),
  FolderInput: nativeHost('FolderInput'),
  FolderPlus: nativeHost('FolderPlus'),
  Check: nativeHost('Check'),
}));
vi.mock('../context/AppContext', () => ({ useApp: () => testState.app }));
vi.mock('../utils/api', () => ({ api: testState.api }));
vi.mock('../utils/config', () => ({ getApiBaseUrl: () => '', getWsUrl: () => '' }));
vi.mock('../utils/orgs', () => ({ getActiveOrg: () => null, getOrgs: () => null }));
vi.mock('../utils/project-mode', () => ({ isWorkflowProject: () => false }));
vi.mock('../utils/projectMenu', () => ({
  projectNavGroups: (project: any, agents?: any) => testState.navGroups(project, agents),
}));
vi.mock('../utils/googleSurface', () => ({
  shouldShowCalendarNav: () => false,
  shouldShowGmailNav: () => false,
  isGoogleConnected: (status: any) => !!status?.connected,
  hasChatReadScope: (status: any) => !!status?.chatRead,
}));
vi.mock('../utils/time', () => ({ daysUntilPurge: () => null, parseDate: () => null }));
vi.mock('../utils/navGroupCollapse', () => ({
  loadNavGroupCollapsed: () => Promise.resolve({}),
  mergeHydratedNavGroups: (_stored: any, current: any) => current,
  saveNavGroupCollapsed: vi.fn(),
}));
vi.mock('../utils/sidebarProjectCollapse', () => ({
  currentCollapsedProjectsKey: () => testState.accountKey,
  loadCollapsedProjects: () => testState.cacheLoad(),
  createCollapsedProjectsCacheSaver: () => testState.cacheSaverFactory(),
}));
vi.mock('@shared/utils/sidebarProjectCollapse', async () => {
  const actual = await vi.importActual<any>('@shared/utils/sidebarProjectCollapse');
  return {
    ...actual,
    createCollapsedProjectSaver: (put: any) => {
      const saver = actual.createCollapsedProjectSaver(put);
      sharedSaverState.savers.push(saver);
      return saver;
    },
  };
});
vi.mock('./BugReportButton', () => ({ default: nativeHost('BugReportButton') }));
vi.mock('./NotificationBell', () => ({ default: nativeHost('NotificationBell') }));
vi.mock('./BrandLogo', () => ({ default: nativeHost('BrandLogo') }));
vi.mock('./HubIcon', () => ({ default: nativeHost('HubIcon') }));
vi.mock('./AppIcon', () => ({ default: nativeHost('AppIcon') }));
vi.mock('./ProjectIcon', () => ({ default: nativeHost('ProjectIcon') }));
vi.mock('./SessionStateIcon', () => ({ default: nativeHost('SessionStateIcon') }));
vi.mock('./ProjectSwitcher', () => ({ default: nativeHost('ProjectSwitcher') }));
const shell = vi.hoisted(() => ({ remember: vi.fn(async () => {}), write: vi.fn(async () => {}) }));
vi.mock('../utils/simpleShell', async (importOriginal) => ({
  hubSidebarSessions: (await importOriginal<typeof import('../utils/simpleShell')>())
    .hubSidebarSessions,
  rememberPreSimpleTarget: shell.remember,
  writeShellMode: shell.write,
}));

const { default: DrawerContent } = await import('./DrawerContent');
const { getBoardFilters, resetBoardFilters, setBoardFilterOptions, setBoardFilters } =
  await import('../utils/boardFilters');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function navigation() {
  return { navigate: vi.fn(), closeDrawer: vi.fn() };
}

async function renderDrawer(nav: any) {
  let renderer!: ReactTestRenderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(<DrawerContent navigation={nav} />);
    await Promise.resolve();
  });
  return renderer;
}

async function flush() {
  await TestRenderer.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('mobile DrawerContent header and switcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sharedSaverState.savers.length = 0;
    testState.accountKey = 'sidebarCollapsedProjects:user-a';
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({
      save: vi.fn(() => Promise.resolve()),
      cancel: vi.fn(),
    }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.api.putMySidebarCollapsedProject.mockImplementation(
      () => new Promise<void>((resolve) => putRequests.push({ resolve })),
    );
    testState.navGroups = () => [];
    putRequests = [];
  });

  let putRequests: Array<{ resolve: () => void }> = [];

  it('opens the notification inbox from the header bell', async () => {
    const nav = navigation();
    const renderer = await renderDrawer(nav);
    TestRenderer.act(() =>
      renderer.root.findByProps({ testID: 'drawer-notification-bell' }).props.onPress(),
    );
    expect(nav.navigate).toHaveBeenCalledWith('Notifications');
    expect(nav.closeDrawer).toHaveBeenCalled();
  });

  it('switches to the chosen project from the drawer project switcher', async () => {
    const nav = navigation();
    const renderer = await renderDrawer(nav);
    const switcher = renderer.root.find((n: any) => n.type === 'ProjectSwitcher');
    expect(switcher.props.activeProjectId).toBe('project-1');
    expect(switcher.props.onReorder).toBe(testState.app.handleReorderProjects);
    TestRenderer.act(() => switcher.props.onSelect('project-1'));
    expect(testState.app.setActiveAgentId).toHaveBeenCalledWith('agent-1');
    expect(nav.navigate).toHaveBeenCalledWith('Chat');
    const { Alert } = (await import('react-native')) as any;
    TestRenderer.act(() => switcher.props.onAddProject());
    const buttons = Alert.alert.mock.calls.at(-1)[2];
    expect(Alert.alert.mock.calls.at(-1)[0]).toBe('Add project');
    TestRenderer.act(() => buttons.find((b: any) => b.text === 'New project').onPress());
    expect(nav.navigate).toHaveBeenCalledWith('NewProject');
    TestRenderer.act(() =>
      buttons.find((b: any) => b.text === 'Import existing project').onPress(),
    );
    expect(nav.navigate).toHaveBeenCalledWith('ImportProject');
    expect(renderer.root.findAllByProps({ testID: 'server-picker' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'server-picker-toggle' })).toHaveLength(0);
  });
});

function collectText(node: any, acc: string[] = []): string[] {
  if (!node) return acc;
  if (typeof node === 'string' || typeof node === 'number') {
    acc.push(String(node));
    return acc;
  }
  const children = node.children ?? node.props?.children;
  if (Array.isArray(children)) {
    for (const child of children) collectText(child, acc);
  } else if (children) {
    collectText(children, acc);
  }
  return acc;
}

describe('mobile DrawerContent — retired Designs chrome', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sharedSaverState.savers.length = 0;
    testState.accountKey = 'sidebarCollapsedProjects:user-a';
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({
      save: vi.fn(() => Promise.resolve()),
      cancel: vi.fn(),
    }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
  });

  it('does not render a Designs bottom-nav entry', async () => {
    const nav = navigation();
    const renderer = await renderDrawer(nav);
    const texts = collectText(renderer.toJSON());
    expect(texts).not.toContain('Designs');
    expect(nav.navigate).not.toHaveBeenCalledWith('Designs');
  });
});

describe('mobile DrawerContent — Skills pending-lesson badge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sharedSaverState.savers.length = 0;
    testState.accountKey = 'sidebarCollapsedProjects:user-a';
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({
      save: vi.fn(() => Promise.resolve()),
      cancel: vi.fn(),
    }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.app.skillImprovementCounts = {};
    testState.navGroups = () => [
      {
        key: 'ai',
        label: 'AI',
        entries: [{ key: 'skills', label: 'Skills', icon: 'Puzzle', screen: 'Skills' }],
      },
    ];
  });

  async function expandSkills(renderer: ReactTestRenderer) {
    const toggle = renderer.root.findByProps({ testID: 'drawer-nav-group-ai-project-1' });
    await TestRenderer.act(async () => {
      toggle.props.onPress();
    });
  }

  it('renders the pending-lesson badge on the project Skills row when > 0', async () => {
    testState.app.skillImprovementCounts = { 'project-1': 3 };
    const renderer = await renderDrawer(navigation());
    await expandSkills(renderer);
    renderer.root.findByProps({ testID: 'skills-pending-badge' });
    expect(collectText(renderer.toJSON())).toContain('3');
  });

  it('caps the badge at 99+', async () => {
    testState.app.skillImprovementCounts = { 'project-1': 150 };
    const renderer = await renderDrawer(navigation());
    await expandSkills(renderer);
    expect(collectText(renderer.toJSON())).toContain('99+');
  });

  it('renders no badge when the pending total is 0', async () => {
    testState.app.skillImprovementCounts = { 'project-1': 0 };
    const renderer = await renderDrawer(navigation());
    await expandSkills(renderer);
    expect(renderer.root.findAllByProps({ testID: 'skills-pending-badge' })).toHaveLength(0);
  });
});

describe('mobile DrawerContent — web sidebar order', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sharedSaverState.savers.length = 0;
    testState.accountKey = 'sidebarCollapsedProjects:user-a';
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({
      save: vi.fn(() => Promise.resolve()),
      cancel: vi.fn(),
    }));
    testState.api.getHealth.mockResolvedValue({ version: '1.2.3', gitHash: 'abc' });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.navGroups = () => [];
  });

  it('opens Organizations while keeping the agents in the drawer', async () => {
    const nav = navigation();
    const renderer = await renderDrawer(nav);
    await TestRenderer.act(async () =>
      renderer.root.findByProps({ accessibilityLabel: 'Organizations' }).props.onPress(),
    );
    expect(nav.navigate).toHaveBeenCalledWith('Organizations');
    expect(nav.closeDrawer).toHaveBeenCalled();
    expect(collectText(renderer.toJSON())).toContain('AGENTS');
  });

  const hubNav = () => ({
    ...navigation(),
    getCurrentRoute: () => ({ name: 'Hub', params: { pane: 'agent' } }),
  });

  it('lists the Hub destinations on the Hub screen, without the agents', async () => {
    const renderer = await renderDrawer(hubNav());
    const texts = collectText(renderer.toJSON());
    const hubAt = texts.indexOf('HUB');
    const chatAt = texts.indexOf('Chat');
    const calendarAt = texts.indexOf('Calendar');
    const mailAt = texts.indexOf('Mail');
    const serverAt = texts.indexOf('Server');
    const settingsAt = texts.indexOf('Settings');
    expect(hubAt).toBeGreaterThanOrEqual(0);
    expect(chatAt).toBeGreaterThan(hubAt);
    expect(calendarAt).toBeGreaterThan(chatAt);
    expect(mailAt).toBeGreaterThan(calendarAt);
    expect(serverAt).toBeGreaterThan(mailAt);
    expect(settingsAt).toBeGreaterThan(serverAt);
    expect(texts.indexOf('Chat', settingsAt)).toBe(-1);
    expect(texts).not.toContain('AGENTS');
    expect(texts).not.toContain('Support');
  });

  it('lists the agents elsewhere, without the Hub destinations', async () => {
    const renderer = await renderDrawer(navigation());
    const texts = collectText(renderer.toJSON());
    const projectsAt = texts.indexOf('AGENTS');
    const settingsAt = texts.indexOf('Settings');
    expect(projectsAt).toBeGreaterThanOrEqual(0);
    expect(settingsAt).toBeGreaterThan(projectsAt);
    // Adding a project is the switcher's Add project.
    expect(texts).not.toContain('New Project');
    expect(texts).not.toContain('Import existing project');
    expect(texts).not.toContain('HUB');
    expect(texts).not.toContain('Calendar');
    expect(texts).not.toContain('Chat');
    expect(texts).not.toContain("What's new");
    expect(texts.filter((text) => text === 'Skills')).toHaveLength(0);
  });

  it('hides Google Chat until the account can read it', async () => {
    testState.api.getGoogleStatus.mockResolvedValue({ connected: true, chatRead: false });
    const renderer = await renderDrawer(navigation());
    await TestRenderer.act(async () => {});
    expect(collectText(renderer.toJSON())).not.toContain('Google Chat');
  });

  it('lists Google Chat right after Chat and opens it as its own Hub pane', async () => {
    testState.api.getGoogleStatus.mockResolvedValue({ connected: true, chatRead: true });
    const nav = hubNav();
    const renderer = await renderDrawer(nav);
    await TestRenderer.act(async () => {});
    const texts = collectText(renderer.toJSON());
    expect(texts.indexOf('Google Chat')).toBe(texts.indexOf('Chat') + 1);
    await TestRenderer.act(async () =>
      renderer.root.findByProps({ testID: 'drawer-google-chat' }).props.onPress(),
    );
    expect(nav.navigate).toHaveBeenCalledWith('Hub', { pane: 'google-chat', tab: undefined });
  });
});

describe('mobile DrawerContent inactive-agent archive and restore', () => {
  const live = { id: 'b-live', agent_id: 'agent-2', name: 'B live', status: 'idle' };
  const archived = {
    id: 'b-archived',
    agent_id: 'agent-2',
    name: 'B archived',
    deleted_at: '2026-10-01T00:00:00Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({
      save: vi.fn(() => Promise.resolve()),
      cancel: vi.fn(),
    }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.navGroups = () => [];
    testState.app.activeAgentId = 'agent-1';
    testState.app.reloadAgentSessions.mockImplementation(async (agentId: string) =>
      agentId === 'agent-2'
        ? { sessions: [live], archived: [archived] }
        : { sessions: [], archived: [] },
    );
  });

  const texts = (node: any): string[] =>
    node.findAll((n: any) => n.type === 'Text').flatMap((n: any) => [n.props.children].flat());

  async function expandSecondAgent() {
    const renderer = await renderDrawer(navigation());
    await flush();
    await TestRenderer.act(async () => {
      renderer.root.findByProps({ accessibilityLabel: 'Expand Second sessions' }).props.onPress();
    });
    await flush();
    return renderer;
  }

  it("moves a deleted inactive-agent session into that agent's archive", async () => {
    testState.app.handleDeleteSession.mockResolvedValue(undefined);
    const { Alert } = (await import('react-native')) as any;
    const renderer = await expandSecondAgent();
    const row = renderer.root
      .findByProps({ testID: 'agent-sessions-list' })
      .findAll((n: any) => n.type === 'TouchableOpacity' && n.props.onLongPress)[0];
    TestRenderer.act(() => row.props.onLongPress());
    const buttons = Alert.alert.mock.calls.at(-1)[2];
    await TestRenderer.act(async () => {
      buttons.find((b: any) => b.text === 'Delete').onPress();
    });
    await flush();

    expect(testState.app.handleDeleteSession).toHaveBeenCalledWith('b-live');
    const list = renderer.root.findAllByProps({ testID: 'agent-sessions-list' });
    expect(list.flatMap(texts)).not.toContain('B live');
    const section = renderer.root.findByProps({ testID: 'archived-sessions-section' });
    expect(texts(section).join('')).toContain('Archived (2)');
  });

  it("moves a restored inactive-agent session back into that agent's live list", async () => {
    testState.app.handleRestoreSession.mockResolvedValue({
      id: 'b-archived',
      agent_id: 'agent-2',
      name: 'B archived',
    });
    const renderer = await expandSecondAgent();
    const section = renderer.root.findByProps({ testID: 'archived-sessions-section' });
    TestRenderer.act(() => {
      section.findAll((n: any) => n.type === 'TouchableOpacity')[0].props.onPress();
    });
    const restore = renderer.root
      .findByProps({ testID: 'archived-sessions-list' })
      .findAll((n: any) => n.type === 'TouchableOpacity')[0];
    await TestRenderer.act(async () => {
      restore.props.onPress();
    });
    await flush();

    expect(testState.app.handleRestoreSession).toHaveBeenCalledWith('b-archived');
    expect(renderer.root.findAllByProps({ testID: 'archived-sessions-section' })).toHaveLength(0);
    const list = renderer.root.findByProps({ testID: 'agent-sessions-list' });
    expect(texts(list)).toEqual(expect.arrayContaining(['B archived', 'B live']));
  });
});

describe('mobile DrawerContent inactive-agent cache refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({
      save: vi.fn(() => Promise.resolve()),
      cancel: vi.fn(),
    }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.navGroups = () => [];
    testState.app.activeAgentId = 'agent-1';
    (testState.app as any).sessions = [];
  });

  const listText = (renderer: ReactTestRenderer) =>
    renderer.root
      .findAllByProps({ testID: 'agent-sessions-list' })
      .flatMap((node: any) =>
        node.findAll((n: any) => n.type === 'Text').flatMap((n: any) => [n.props.children].flat()),
      );

  const toggle = async (renderer: ReactTestRenderer, label: string) => {
    await TestRenderer.act(async () => {
      renderer.root.findByProps({ accessibilityLabel: label }).props.onPress();
    });
    await flush();
  };

  const rerenderDrawer = async (renderer: ReactTestRenderer, nav: any) => {
    await TestRenderer.act(async () => {
      renderer.update(<DrawerContent navigation={nav} />);
    });
    await flush();
  };

  it('refetches an inactive agent on every expand', async () => {
    testState.app.reloadAgentSessions
      .mockResolvedValueOnce({ sessions: [{ id: 'x', name: 'Old row' }], archived: [] })
      .mockResolvedValueOnce({ sessions: [{ id: 'y', name: 'New row' }], archived: [] });
    const renderer = await renderDrawer(navigation());
    await flush();
    await toggle(renderer, 'Expand Second sessions');
    expect(listText(renderer)).toContain('Old row');
    await toggle(renderer, 'Collapse Second sessions');
    await toggle(renderer, 'Expand Second sessions');
    expect(testState.app.reloadAgentSessions).toHaveBeenCalledTimes(2);
    expect(listText(renderer)).toContain('New row');
    expect(listText(renderer)).not.toContain('Old row');
  });

  it('refreshes an open agent list after that agent stops being active', async () => {
    const nav = navigation();
    testState.app.reloadAgentSessions.mockResolvedValueOnce({
      sessions: [{ id: 'x', name: 'Before' }],
      archived: [],
    });
    const renderer = await renderDrawer(nav);
    await flush();
    await toggle(renderer, 'Expand Second sessions');
    expect(listText(renderer)).toContain('Before');

    // Agent 2 becomes active and gains a session through AppContext.
    testState.app.activeAgentId = 'agent-2';
    (testState.app as any).sessions = [{ id: 'z', name: 'Created while active' }];
    await rerenderDrawer(renderer, nav);
    expect(listText(renderer)).toContain('Created while active');

    testState.app.reloadAgentSessions.mockResolvedValueOnce({
      sessions: [
        { id: 'z', name: 'Created while active' },
        { id: 'x', name: 'Before' },
      ],
      archived: [],
    });
    testState.app.activeAgentId = 'agent-1';
    (testState.app as any).sessions = [];
    await rerenderDrawer(renderer, nav);
    expect(testState.app.reloadAgentSessions).toHaveBeenLastCalledWith('agent-2');
    expect(listText(renderer)).toContain('Created while active');
  });
});

describe('mobile DrawerContent Simple entry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({ save: vi.fn(), cancel: vi.fn() }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
  });

  it('remembers the open build session as the Full Hub return target', async () => {
    const app = testState.app as any;
    app.sessions = [{ id: 'build-1', session_mode: null }];
    app.activeSessionId = 'build-1';
    const nav = navigation();
    const renderer = await renderDrawer(nav);
    TestRenderer.act(() =>
      renderer.root.findByProps({ testID: 'drawer-open-simple' }).props.onPress(),
    );
    expect(shell.remember).toHaveBeenCalledWith('agent-1', 'build-1', null);
    expect(shell.write).toHaveBeenCalledWith('simple');
    expect(nav.navigate).toHaveBeenCalledWith('Simple');
    app.sessions = [];
    app.activeSessionId = null;
  });
});

describe('mobile DrawerContent pinned sessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({ save: vi.fn(), cancel: vi.fn() }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.navGroups = () => [];
    testState.app.activeAgentId = 'agent-1';
    (testState.app as any).sessions = [
      { id: 'new', agent_id: 'agent-1', name: 'Newest' },
      { id: 'old', agent_id: 'agent-1', name: 'Oldest', pinned_at: '2026-01-01 00:00:00' },
    ];
  });

  it('lists pinned sessions first and toggles the pin', async () => {
    testState.app.handleTogglePinSession.mockResolvedValue('2026-01-02 00:00:00');
    const renderer = await renderDrawer(navigation());
    await flush();
    await TestRenderer.act(async () => {
      renderer.root.findByProps({ accessibilityLabel: 'Expand Agent sessions' }).props.onPress();
    });
    await flush();
    const list = renderer.root.findByProps({ testID: 'agent-sessions-list' });
    const names = list
      .findAll((n: any) => n.type === 'Text')
      .flatMap((n: any) => [n.props.children].flat())
      .filter((t: any) => t === 'Newest' || t === 'Oldest');
    expect(names).toEqual(['Oldest', 'Newest']);
    expect(list.findAllByProps({ testID: 'session-pinned-icon-old' }).length).toBeGreaterThan(0);

    const toggle = list.findAll(
      (n: any) => n.type === 'TouchableOpacity' && n.props.testID === 'session-pin-toggle-new',
    )[0];
    expect(toggle.props.accessibilityLabel).toBe('Pin session');
    await TestRenderer.act(async () => {
      await toggle.props.onPress();
    });
    expect(testState.app.handleTogglePinSession).toHaveBeenCalledWith('new', true);
  });
});

describe('mobile DrawerContent session folders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({ save: vi.fn(), cancel: vi.fn() }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.api.getSessionFolders.mockResolvedValue({
      folders: [
        { id: 'f1', agentId: 'agent-1', name: 'Infra', position: 0, createdAt: '2026-01-01' },
      ],
      assignments: { filed: 'f1' },
    });
    testState.api.setSessionFolder.mockResolvedValue({});
    testState.navGroups = () => [];
    testState.app.activeAgentId = 'agent-1';
    (testState.app as any).sessions = [
      { id: 'loose', agent_id: 'agent-1', name: 'Loose' },
      { id: 'filed', agent_id: 'agent-1', name: 'Filed' },
    ];
  });

  async function openAgent() {
    const renderer = await renderDrawer(navigation());
    await flush();
    await TestRenderer.act(async () => {
      renderer.root.findByProps({ accessibilityLabel: 'Expand Agent sessions' }).props.onPress();
    });
    await flush();
    return renderer;
  }

  const textsIn = (node: any) =>
    node
      .findAll((n: any) => n.type === 'Text')
      .flatMap((n: any) => [n.props.children].flat())
      .filter((t: any) => typeof t === 'string');

  it('loads folders on expand and groups filed sessions under them', async () => {
    const renderer = await openAgent();
    expect(testState.api.getSessionFolders).toHaveBeenCalledWith('agent-1');
    const folder = renderer.root.findAll(
      (n: any) => n.type === 'View' && n.props.testID === 'session-folder-f1',
    )[0];
    expect(textsIn(folder)).toContain('Filed');
    expect(textsIn(folder)).not.toContain('Loose');
  });

  it('moves a session into a folder from the picker', async () => {
    const renderer = await openAgent();
    const move = renderer.root.findAll(
      (n: any) => n.type === 'TouchableOpacity' && n.props.testID === 'session-folder-move-loose',
    )[0];
    await TestRenderer.act(async () => {
      move.props.onPress();
    });
    const picker = renderer.root.findAll(
      (n: any) => n.type === 'View' && n.props.testID === 'session-folder-menu-loose',
    )[0];
    const option = picker.findAll(
      (n: any) => n.type === 'TouchableOpacity' && textsIn(n).includes('Infra'),
    )[0];
    await TestRenderer.act(async () => {
      option.props.onPress();
    });
    await flush();
    expect(testState.api.setSessionFolder).toHaveBeenCalledWith('loose', 'f1');
    const folder = renderer.root.findAll(
      (n: any) => n.type === 'View' && n.props.testID === 'session-folder-f1',
    )[0];
    expect(textsIn(folder)).toEqual(expect.arrayContaining(['Loose', 'Filed']));
  });
});

describe('mobile run sections', () => {
  it('groups machine sessions and epics, targets creation, and blocks an offline machine', async () => {
    const previous = { ...testState.app };
    const { publishDesktopRunnerStatus } = await import('@shared/utils/desktopRunSession');
    const nav = navigation();
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({
      save: vi.fn(async () => {}),
      cancel: vi.fn(),
    }));
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({ sidebarCollapsedProjects: [] });
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getSessionFolders.mockResolvedValue({ folders: [], assignments: {} });
    testState.api.getProjectDesktopRunners.mockResolvedValue({
      runners: [{ machineId: 'mac', machineName: 'Ryan Mac', linked: true }],
    });
    testState.api.getEpics.mockResolvedValue([
      {
        id: 'e',
        name: 'Machine epic',
        manager_state: 'orchestrating',
        run_target_machine_id: 'mac',
      },
    ]);
    testState.navGroups = () => [];
    Object.assign(testState.app, {
      agents: [{ id: 'agent-1', projectId: 'project-1', name: 'Agent', color: '#fff' }],
      projects: [{ id: 'project-1', name: 'Project' }],
      activeAgentId: 'agent-1',
      archivedSessions: [],
      sessions: [
        { id: 'hub', name: 'Cloud chat' },
        {
          id: 'local',
          name: 'Local chat',
          runner_kind: 'desktop',
          runner_machine_id: 'mac',
          runner_machine_name: 'Ryan Mac',
        },
      ],
    });
    testState.app.handleNewSession.mockReset().mockResolvedValue(undefined);
    const renderer = await renderDrawer(nav);
    const texts = (node: any) =>
      node.findAll((n: any) => n.type === 'Text').flatMap((n: any) => [n.props.children].flat());
    try {
      await TestRenderer.act(async () =>
        renderer.root.findByProps({ accessibilityLabel: 'Expand Agent sessions' }).props.onPress(),
      );
      const local = renderer.root.findByProps({ testID: 'session-section-agent-1-machine:mac' });
      const cloud = renderer.root.findByProps({ testID: 'session-section-agent-1-cloud' });
      expect(texts(local)).toContain('Local chat');
      expect(texts(local)).toContain('Machine epic');
      expect(texts(cloud)).not.toContain('Local chat');
      await TestRenderer.act(async () =>
        local.findByProps({ accessibilityLabel: 'New session in Ryan Mac' }).props.onPress(),
      );
      expect(testState.app.handleNewSession).toHaveBeenCalledWith('agent-1', {
        runner: { kind: 'desktop', machineId: 'mac' },
      });
      expect(nav.navigate).toHaveBeenCalledWith('Chat');
      testState.app.handleNewSession.mockClear();
      testState.api.getProjectDesktopRunners.mockResolvedValue({ runners: [] });
      await TestRenderer.act(async () =>
        publishDesktopRunnerStatus({
          type: 'desktop_runner_status',
          machineId: 'mac',
          online: false,
        }),
      );
      await TestRenderer.act(async () =>
        local.findByProps({ accessibilityLabel: 'New session in Ryan Mac' }).props.onPress(),
      );
      expect(testState.app.handleNewSession).not.toHaveBeenCalled();
      expect(texts(local)).toContain('Offline: Ryan Mac is not connected');
    } finally {
      TestRenderer.act(() => renderer.unmount());
      Object.assign(testState.app, previous);
      testState.api.getProjectDesktopRunners.mockResolvedValue({ runners: [] });
      testState.api.getEpics.mockResolvedValue([]);
    }
  });
});

describe('mobile drawer: selected project only, agents nest their run locations', () => {
  const onMac = (id: string, name: string) => ({
    id,
    name,
    runner_kind: 'desktop',
    runner_machine_id: 'mac',
    runner_machine_name: 'Ryan Mac',
  });
  const texts = (node: any) =>
    node.findAll((n: any) => n.type === 'Text').flatMap((n: any) => [n.props.children].flat());
  const agentHeaders = (renderer: ReactTestRenderer) =>
    renderer.root.findAll(
      (n: any) =>
        n.type === 'TouchableOpacity' &&
        /^(Collapse|Expand) .* sessions$/.test(n.props.accessibilityLabel || ''),
    );
  const hostRows = (renderer: ReactTestRenderer, testID: string) =>
    renderer.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID);
  let previous: any;
  beforeEach(() => {
    vi.clearAllMocks();
    previous = { ...testState.app };
    testState.cacheLoad.mockResolvedValue([]);
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getSessionFolders.mockResolvedValue({ folders: [], assignments: {} });
    testState.api.getProjectDesktopRunners.mockResolvedValue({
      runners: [{ machineId: 'mac', machineName: 'Ryan Mac', linked: true }],
    });
    testState.api.getEpics.mockResolvedValue([]);
    testState.navGroups = () => [];
  });
  afterEach(() => {
    Object.assign(testState.app, previous);
    testState.api.getProjectDesktopRunners.mockResolvedValue({ runners: [] });
  });

  it('renders only the selected project and swaps when the active agent moves project', async () => {
    Object.assign(testState.app, {
      projects: [
        { id: 'p1', name: 'One' },
        { id: 'p2', name: 'Two' },
        { id: 'p3', name: 'Three' },
      ],
      agents: [
        { id: 'a1', projectId: 'p1', name: 'One Dev', color: '#fff' },
        { id: 'b1', projectId: 'p2', name: 'Two Dev', color: '#fff' },
        { id: 'b2', projectId: 'p2', name: 'Two Docs', color: '#fff' },
        { id: 'c1', projectId: 'p3', name: 'Three Dev', color: '#fff' },
      ],
      activeAgentId: 'b1',
      sessions: [],
    });
    const renderer = await renderDrawer(navigation());
    try {
      expect(hostRows(renderer, 'drawer-project-row-p2')).toHaveLength(1);
      expect(hostRows(renderer, 'drawer-project-row-p1')).toHaveLength(0);
      expect(hostRows(renderer, 'drawer-project-row-p3')).toHaveLength(0);
      const all = texts(renderer.root);
      expect(all).toContain('Two Dev');
      expect(all).toContain('Two Docs');
      expect(all).not.toContain('One Dev');
      expect(all).not.toContain('Three Dev');
      expect(agentHeaders(renderer)).toHaveLength(2);

      testState.app.activeAgentId = 'c1';
      await TestRenderer.act(async () => {
        renderer.update(<DrawerContent navigation={navigation()} />);
        await Promise.resolve();
      });
      expect(hostRows(renderer, 'drawer-project-row-p3')).toHaveLength(1);
      expect(texts(renderer.root)).not.toContain('Two Dev');
      expect(agentHeaders(renderer)).toHaveLength(1);
    } finally {
      TestRenderer.act(() => renderer.unmount());
    }
  });

  it('keeps a running epic visible when the agent shows actionable sessions only', async () => {
    testState.api.getEpics.mockResolvedValue([
      {
        id: 'e',
        name: 'Running epic',
        manager_state: 'orchestrating',
        manager_agent_id: 'agent-1',
      },
    ]);
    Object.assign(testState.app, {
      projects: [{ id: 'project-1', name: 'Project' }],
      agents: [{ id: 'agent-1', projectId: 'project-1', name: 'Agent', color: '#fff' }],
      activeAgentId: 'agent-1',
      archivedSessions: [],
      activeTasks: {},
      changesReady: {},
      sessions: [{ id: 'idle', name: 'Idle chat' }],
    });
    const renderer = await renderDrawer(navigation());
    try {
      await TestRenderer.act(async () =>
        renderer.root.findByProps({ accessibilityLabel: 'Expand Agent sessions' }).props.onPress(),
      );
      await flush();
      await TestRenderer.act(async () =>
        renderer.root.findByProps({ accessibilityLabel: 'Show actionable only' }).props.onPress(),
      );
      expect(texts(renderer.root)).not.toContain('Idle chat');
      const cloud = renderer.root.findByProps({ testID: 'session-section-agent-1-cloud' });
      expect(texts(cloud)).toContain('Running epic');
    } finally {
      TestRenderer.act(() => renderer.unmount());
      testState.api.getEpics.mockResolvedValue([]);
    }
  });

  it('shows each agent once with Cloud and machine sections and routes each +', async () => {
    Object.assign(testState.app, {
      projects: [{ id: 'project-1', name: 'Project' }],
      agents: [
        { id: 'agent-1', projectId: 'project-1', name: 'Agent', color: '#fff' },
        { id: 'agent-2', projectId: 'project-1', name: 'Second', color: '#fff' },
      ],
      activeAgentId: 'agent-1',
      archivedSessions: [],
      sessions: [{ id: 'a-cloud', name: 'Agent cloud' }, onMac('a-mac', 'Agent mac')],
      reloadAgentSessions: vi.fn(async () => ({
        sessions: [{ id: 's-cloud', name: 'Second cloud' }, onMac('s-mac', 'Second mac')],
        archived: [],
      })),
    });
    testState.app.handleNewSession.mockReset().mockResolvedValue(undefined);
    const renderer = await renderDrawer(navigation());
    try {
      for (const name of ['Agent', 'Second']) {
        await TestRenderer.act(async () =>
          renderer.root
            .findByProps({ accessibilityLabel: `Expand ${name} sessions` })
            .props.onPress(),
        );
      }
      await flush();
      expect(agentHeaders(renderer)).toHaveLength(2);
      const section = (id: string) =>
        renderer.root.findByProps({ testID: `session-section-${id}` });
      expect(texts(section('agent-1-cloud'))).toContain('Agent cloud');
      expect(texts(section('agent-1-machine:mac'))).toContain('Agent mac');
      expect(texts(section('agent-2-cloud'))).toContain('Second cloud');
      expect(texts(section('agent-2-machine:mac'))).toContain('Second mac');
      expect(texts(section('agent-1-cloud'))).not.toContain('Second cloud');
      expect(texts(section('agent-2-machine:mac'))).not.toContain('Agent mac');
      for (const name of ['Agent cloud', 'Agent mac', 'Second cloud', 'Second mac']) {
        expect(texts(renderer.root).filter((t: any) => t === name)).toHaveLength(1);
      }

      const plus = (id: string, label: string) =>
        TestRenderer.act(async () =>
          section(id)
            .findByProps({ accessibilityLabel: `New session in ${label}` })
            .props.onPress(),
        );
      await plus('agent-2-machine:mac', 'Ryan Mac');
      expect(testState.app.handleNewSession).toHaveBeenLastCalledWith('agent-2', {
        runner: { kind: 'desktop', machineId: 'mac' },
      });
      await plus('agent-2-cloud', 'Cloud');
      expect(testState.app.handleNewSession).toHaveBeenLastCalledWith('agent-2', undefined);
      await plus('agent-1-machine:mac', 'Ryan Mac');
      expect(testState.app.handleNewSession).toHaveBeenLastCalledWith('agent-1', {
        runner: { kind: 'desktop', machineId: 'mac' },
      });
    } finally {
      TestRenderer.act(() => renderer.unmount());
    }
  });
});

describe('mobile drawer follows the Chat, Code and Board tabs', () => {
  const routeNav = (name: string, params?: Record<string, unknown>) => ({
    ...navigation(),
    getCurrentRoute: () => ({ name, params }),
  });
  const project = { id: 'project-1', name: 'Project One', color: '#fff' };
  beforeEach(() => {
    vi.clearAllMocks();
    testState.cacheLoad.mockResolvedValue([]);
    testState.cacheSaverFactory.mockImplementation(() => ({ save: vi.fn(), cancel: vi.fn() }));
    testState.api.getHealth.mockResolvedValue({});
    testState.api.getGoogleStatus.mockResolvedValue({ connected: false });
    testState.api.getMySidebarCollapsedProjects.mockResolvedValue({
      sidebarCollapsedProjects: [],
    });
    testState.api.getEpics.mockResolvedValue([{ id: 'e1', title: 'Launch', color: '#f00' }]);
    testState.navGroups = () => [];
  });
  const sessionsShown = (renderer: ReactTestRenderer) =>
    renderer.root.findAll((n) => n.props.testID === 'drawer-project-row-project-1').length > 0;
  const byTestId = (renderer: ReactTestRenderer, id: string) =>
    renderer.root.findAll((n) => n.props.testID === id);

  it('Chat lists sessions', async () => {
    const renderer = await renderDrawer(routeNav('Chat'));
    expect(sessionsShown(renderer)).toBe(true);
    expect(byTestId(renderer, 'drawer-board-panel')).toHaveLength(0);
    expect(byTestId(renderer, 'drawer-code-panel')).toHaveLength(0);
  });

  it('Board shows search, epics, labels and people, all on the shared board filters', async () => {
    resetBoardFilters();
    setBoardFilterOptions('project-1', {
      labels: ['bug'],
      users: [{ id: 'u1', username: 'ana' }],
    });
    const nav = routeNav('Kanban', { projectId: 'project-1', project });
    const renderer = await renderDrawer(nav);
    await flush();
    expect(sessionsShown(renderer)).toBe(false);
    expect(collectText(renderer.toJSON())).not.toContain('HOME');
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-board-search')[0].props.onChangeText('login'),
    );
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-board-label-bug')[0].props.onPress(),
    );
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-board-user-u1')[0].props.onPress(),
    );
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-board-epic-e1')[0].props.onPress(),
    );
    expect(getBoardFilters('project-1')).toEqual({
      epicId: 'e1',
      query: 'login',
      labels: ['bug'],
      userIds: ['u1'],
    });
    expect(nav.navigate).toHaveBeenCalledWith('Kanban', { projectId: 'project-1', project });
    await TestRenderer.act(async () => byTestId(renderer, 'drawer-board-clear')[0].props.onPress());
    expect(getBoardFilters('project-1')).toEqual({
      epicId: null,
      query: '',
      labels: [],
      userIds: [],
    });
  });

  it('keeps the drawer and the board modal on one epic selection', async () => {
    resetBoardFilters();
    testState.api.getEpics.mockResolvedValue([
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
    ]);
    const renderer = await renderDrawer(routeNav('Kanban', { projectId: 'project-1', project }));
    await flush();
    const pick = (id: string) =>
      TestRenderer.act(async () =>
        byTestId(renderer, `drawer-board-epic-${id}`)[0].props.onPress(),
      );
    const selected = (id: string) =>
      byTestId(renderer, `drawer-board-epic-${id}`).find((n) => n.props.accessibilityState)?.props
        .accessibilityState.selected;
    await pick('a');
    // The board's own epic modal writes the same store.
    await TestRenderer.act(async () => setBoardFilters('project-1', { epicId: 'b' }));
    expect(selected('b')).toBe(true);
    expect(selected('a')).toBe(false);
    await pick('a');
    expect(getBoardFilters('project-1').epicId).toBe('a');
    expect(selected('a')).toBe(true);
  });

  it('Code shows the session Changes, Commits and All files and opens what is picked', async () => {
    testState.api.getSessionChanges.mockResolvedValue({
      diffBase: 'branch',
      files: [{ path: 'src/a.ts', status: 'modified', additions: 2, deletions: 1 }],
    });
    testState.api.getSessionCommits.mockResolvedValue({
      commits: [{ sha: 'c1', shortSha: 'c1', subject: 'Fix login' }],
      truncated: false,
    });
    testState.api.getSessionCommitFiles.mockResolvedValue({
      sha: 'c1',
      parentSha: null,
      files: [{ path: 'src/b.ts', status: 'added' }],
    });
    testState.api.getSessionFolder.mockImplementation(async (_id: string, path: string) =>
      path
        ? { entries: [{ name: 'c.ts', path: 'src/c.ts', directory: false }] }
        : { entries: [{ name: 'src', path: 'src', directory: true }] },
    );
    const nav = routeNav('SessionChanges', {
      projectId: 'project-1',
      sessionId: 's1',
      sessionName: 'Fix',
    });
    const renderer = await renderDrawer(nav);
    await flush();
    await flush();
    expect(sessionsShown(renderer)).toBe(false);
    expect(byTestId(renderer, 'drawer-code-panel').length).toBeGreaterThan(0);

    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-code-change-src/a.ts')[0].props.onPress(),
    );
    expect(nav.navigate).toHaveBeenLastCalledWith(
      'SessionChanges',
      expect.objectContaining({ sessionId: 's1', focusPath: 'src/a.ts' }),
    );

    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-code-commit-c1')[0].props.onPress(),
    );
    await flush();
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-code-commit-file-src/b.ts')[0].props.onPress(),
    );
    expect(nav.navigate).toHaveBeenLastCalledWith(
      'SessionFile',
      expect.objectContaining({ sessionId: 's1', path: 'src/b.ts', commitSha: 'c1' }),
    );

    expect(byTestId(renderer, 'drawer-code-file-src')).toHaveLength(0);
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-section-files-toggle')[0].props.onPress(),
    );
    await flush();
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-code-file-src')[0].props.onPress(),
    );
    await flush();
    await TestRenderer.act(async () =>
      byTestId(renderer, 'drawer-code-file-src/c.ts')[0].props.onPress(),
    );
    expect(nav.navigate).toHaveBeenLastCalledWith(
      'SessionFile',
      expect.objectContaining({ sessionId: 's1', path: 'src/c.ts' }),
    );
    expect(nav.navigate.mock.lastCall?.[1]).not.toHaveProperty('commitSha');
  });

  it('Code with no session asks for one', async () => {
    const renderer = await renderDrawer(routeNav('SessionChanges', { projectId: 'project-1' }));
    expect(sessionsShown(renderer)).toBe(false);
    expect(byTestId(renderer, 'drawer-code-pick').length).toBeGreaterThan(0);
  });
});
