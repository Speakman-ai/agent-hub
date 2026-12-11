import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('./ProjectViewTabs', () => ({ default: 'ProjectViewTabs' }));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: RepositoryTabsBar } = await import('./RepositoryTabsBar');

function mount(project: any, active: any) {
  const navigation = { navigate: vi.fn() };
  let tree: any;
  act(() => {
    tree = TestRenderer.create(
      React.createElement(RepositoryTabsBar, { navigation, project, active }),
    );
  });
  return { tree, navigation };
}

describe('RepositoryTabsBar', () => {
  it('marks Repository in the view switch and lists the tabs the project has', () => {
    const project = { id: 'p1', gitHost: 'agenthub' };
    const { tree, navigation } = mount(project, 'pulls');
    expect(tree.root.findByType('ProjectViewTabs' as any).props.active).toBe('repo');
    const tabs = tree.root.findAll((n: any) => n.props.accessibilityRole === 'tab');
    expect(tabs.map((t: any) => t.props.testID)).toEqual([
      'repository-tab-code',
      'repository-tab-pulls',
      'repository-tab-deployments',
    ]);
    act(() => tree.root.findByProps({ testID: 'repository-tab-deployments' }).props.onPress());
    expect(navigation.navigate).toHaveBeenCalledWith('Deployments', { projectId: 'p1', project });
  });

  it('shows no tab row when Deployments is the only tab', () => {
    const { tree } = mount({ id: 'p2' }, 'deployments');
    expect(tree.root.findAll((n: any) => n.props.testID === 'repository-tabs')).toHaveLength(0);
  });
});
