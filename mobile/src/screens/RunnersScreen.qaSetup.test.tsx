/** The QA settings open the setup session through the provider's target-keeping helper. */
import { expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const { app } = vi.hoisted(() => ({
  app: { handleOpenHandoffSession: vi.fn(), setActiveSessionId: vi.fn() },
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: unknown) => s },
  Switch: 'Switch',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
vi.mock('../utils/api', () => ({
  api: {
    getCiRuns: async () => ({ runs: [] }),
    getProject: async () => null,
    getCiRunStats: async () => null,
  },
}));
vi.mock('../components/ProjectScreenHeader', () => ({ default: () => null }));
vi.mock('../components/FinalizeSection', () => ({ default: () => null }));
vi.mock('../components/settings/TestSelectionSection', () => ({ default: () => null }));
vi.mock('../components/settings/BaseDriftSection', () => ({ default: () => null }));
vi.mock('../components/settings/DefaultBranchAutoFixSection', () => ({ default: () => null }));
vi.mock('../components/TestSelectionViews', () => ({
  DefaultBranchHealthBanner: () => null,
  TestSelectionManifestView: () => null,
}));
vi.mock('../components/settings/FinalizeQaSection', () => ({ default: 'FinalizeQaSection' }));

const { default: RunnersScreen } = await import('./RunnersScreen');

it('opens the setup session on its own agent', async () => {
  const navigation = { navigate: vi.fn() };
  const route = { params: { projectId: 'shop', project: { id: 'shop' } } };
  let tree!: import('react-test-renderer').ReactTestRenderer;
  await act(async () => {
    tree = TestRenderer.create(<RunnersScreen route={route} navigation={navigation} />);
  });
  const section = tree.root.findByType('FinalizeQaSection' as never);
  act(() => section.props.onOpenSession({ sessionId: 's1', agentId: 'shop-dev' }));
  expect(app.handleOpenHandoffSession).toHaveBeenCalledWith('shop-dev', 's1');
  expect(app.setActiveSessionId).not.toHaveBeenCalled();
  expect(navigation.navigate).toHaveBeenCalledWith('Chat');
  act(() => tree.unmount());
});
