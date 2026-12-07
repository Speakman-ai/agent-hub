import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  Modal: ({ visible, children }: any) => (visible ? children : null),
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('./HubIcon', () => ({ default: 'HubIcon' }));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));

const project = { id: 'p1', name: 'Alpha', gitHost: 'agenthub' };
const other = { id: 'p2', name: 'Beta' };
const app = vi.hoisted(() => ({ current: {} as any }));
vi.mock('../context/AppContext', () => ({ useApp: () => app.current }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProjectViewTabs, projectViewTarget } = await import('./ProjectViewTabs');

function mount(state: any, active: any = 'chat', projectId?: string) {
  app.current = {
    projects: [project, other],
    agents: [
      { id: 'a1', projectId: 'p1' },
      { id: 'b1', projectId: 'p2' },
    ],
    activeAgentId: 'a1',
    activeAgent: { id: 'a1', projectId: 'p1' },
    sessions: [{ id: 's1', name: 'Fix login' }],
    activeSessionId: 's1',
    setActiveAgentId: vi.fn(),
    setActiveSessionId: vi.fn(),
    handleOpenHandoffSession: vi.fn(),
    ...state,
  };
  const navigation = { navigate: vi.fn() };
  let tree!: ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      React.createElement(ProjectViewTabs, { navigation, active, projectId }),
    );
  });
  const press = (testID: string) =>
    act(() => {
      tree.root.findByProps({ testID }).props.onPress();
    });
  return { tree, navigation, press };
}

describe('projectViewTarget', () => {
  it('opens the session changes for Code, or the pick state without a session', () => {
    expect(projectViewTarget('code', project, { id: 's1', name: 'x' })).toMatchObject({
      screen: 'SessionChanges',
      params: { sessionId: 's1', projectId: 'p1', hosted: true },
    });
    expect(projectViewTarget('code', project, null)).toEqual({
      screen: 'SessionChanges',
      params: { projectId: 'p1' },
    });
    expect(projectViewTarget('board', project, null)).toEqual({
      screen: 'Kanban',
      params: { projectId: 'p1', project },
    });
    expect(projectViewTarget('chat', project, null)).toEqual({ screen: 'Chat' });
  });
});

describe('ProjectViewTabs', () => {
  it('shows Chat, Code, Board and More with the active one selected', () => {
    const { tree } = mount({}, 'board');
    const tabs = tree.root.findAll((n: any) => n.props.accessibilityRole === 'tab');
    expect(tabs.map((t: any) => t.props.testID)).toEqual([
      'project-view-tab-chat',
      'project-view-tab-code',
      'project-view-tab-board',
      'project-view-tab-more',
    ]);
    expect(tabs.map((t: any) => t.props.accessibilityState.selected)).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });

  it('acts on the selected session', () => {
    const { press, navigation } = mount({});
    press('project-view-tab-code');
    expect(navigation.navigate).toHaveBeenCalledWith(
      'SessionChanges',
      expect.objectContaining({ sessionId: 's1' }),
    );
    press('project-view-tab-board');
    expect(navigation.navigate).toHaveBeenLastCalledWith('Kanban', { projectId: 'p1', project });
  });

  it('holds every other project page in More', () => {
    const { tree, press, navigation } = mount({});
    press('project-view-tab-more');
    const entries = tree.root
      .findAll((n: any) => String(n.props.testID || '').startsWith('project-view-more-'))
      .filter((n: any) => n.props.testID !== 'project-view-more-sheet')
      .map((n: any) => n.props.testID.slice('project-view-more-'.length));
    expect(entries).toContain('wiki');
    expect(entries).toContain('qa');
    expect(entries).toContain('repo');
    expect(entries).not.toContain('board');
    press('project-view-more-wiki');
    expect(navigation.navigate).toHaveBeenLastCalledWith('Wiki', { projectId: 'p1', project });
  });

  it("opens the displayed project's chat, not the active agent's in another project", () => {
    const { press, navigation } = mount({}, 'board', 'p2');
    press('project-view-tab-chat');
    expect(app.current.setActiveAgentId).toHaveBeenCalledWith('b1');
    expect(navigation.navigate).toHaveBeenLastCalledWith('Chat', undefined);
    // Another project's selected session is not this project's Code.
    press('project-view-tab-code');
    expect(navigation.navigate).toHaveBeenLastCalledWith('SessionChanges', { projectId: 'p2' });
  });

  it('keeps the active agent when Chat is for its own project', () => {
    const { press } = mount({});
    press('project-view-tab-chat');
    expect(app.current.setActiveAgentId).not.toHaveBeenCalled();
  });

  it("opens the Agents page of a project without an active agent, never another project's chat", () => {
    const { press, navigation } = mount(
      {
        projects: [project, other],
        agents: [
          { id: 'a1', projectId: 'p1' },
          { id: 'b1', projectId: 'p2', active: false },
        ],
      },
      'board',
      'p2',
    );
    press('project-view-tab-chat');
    expect(app.current.setActiveAgentId).not.toHaveBeenCalled();
    expect(navigation.navigate).toHaveBeenCalledTimes(1);
    expect(navigation.navigate).toHaveBeenCalledWith('ProjectAgents', {
      projectId: 'p2',
      project: other,
    });
  });
});
