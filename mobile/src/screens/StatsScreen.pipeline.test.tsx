import { expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

vi.mock('react-native', () => ({
  ...{ View: 'View', Text: 'Text', ScrollView: 'ScrollView' },
  ...{ TouchableOpacity: 'TouchableOpacity', ActivityIndicator: 'ActivityIndicator' },
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: 'ProjectScreenHeader' }));
vi.mock('../components/OutcomesPanel', () => ({ default: 'OutcomesPanel' }));
vi.mock('../components/QualityPanel', () => ({ default: 'QualityPanel' }));
vi.mock('../components/PipelinePanel', () => ({ default: 'PipelinePanel' }));
vi.mock('../utils/api', () => {
  const never = () => new Promise(() => {});
  return { api: { getProjectStats: never, getProjectSessionHistory: never } };
});
const handleOpenHandoffSession = vi.fn();
vi.mock('../context/AppContext', () => ({ useApp: () => ({ handleOpenHandoffSession }) }));

const { default: StatsScreen } = await import('./StatsScreen');

it('opens the cards and sessions of the pipeline panel', async () => {
  const navigate = vi.fn();
  const project = { id: 'p1', name: 'Shop' };
  let tree: any;
  await act(async () => {
    tree = TestRenderer.create(
      <StatsScreen
        route={{ params: { projectId: 'p1', project } }}
        navigation={{ navigate, goBack: vi.fn() }}
      />,
    );
  });
  const panel = tree.root.findByType('PipelinePanel').props;
  expect(panel.projectId).toBe('p1');
  panel.onOpenCard('c1');
  expect(navigate).toHaveBeenLastCalledWith('Kanban', { projectId: 'p1', project, cardId: 'c1' });
  panel.onOpenSession('dev', 's1');
  expect(handleOpenHandoffSession).toHaveBeenCalledWith('dev', 's1');
  expect(navigate).toHaveBeenLastCalledWith('Chat');
});
