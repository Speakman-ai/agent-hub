import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ...Object.fromEntries(
    ['View', 'Text', 'TextInput', 'TouchableOpacity', 'ScrollView', 'Modal', 'Switch'].map((n) => [
      n,
      n,
    ]),
  ),
  ActivityIndicator: 'ActivityIndicator',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  FlatList: ({ data, renderItem }: any) => data.map((item: any) => renderItem({ item })),
  StyleSheet: { create: (s: any) => s, hairlineWidth: 1, absoluteFillObject: {} },
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn() },
  Platform: { OS: 'ios', select: (o: any) => o.ios },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('@react-navigation/native', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => void) => useEffect(effect, [effect]) };
});
const app = vi.hoisted(() => ({
  agents: [],
  kanbanRefreshKey: 0,
  kanbanRefreshProjectIds: new Set(),
  acknowledgeKanbanRefresh: vi.fn(),
}));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
vi.mock('../utils/config', () => ({ getServerBaseUrl: () => '' }));
vi.mock('../utils/clipboard', () => ({ copyToClipboard: vi.fn() }));
const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(),
  getCardComments: vi.fn(async (): Promise<unknown[]> => []),
  getModelConfig: vi.fn(async () => ({})),
}));
vi.mock('../utils/api', () => ({ api }));
for (const name of [
  'ProjectViewTabs',
  'AcceptanceCasesCard',
  'EscapedDefectsCard',
  'KanbanColumnsModal',
  'LinkedTodosPanel',
  'HubChatBacklinks',
]) {
  vi.doMock(`../components/${name}`, () => ({ default: name }));
}

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: KanbanScreen } = await import('./KanbanScreen');
process.env.NODE_ENV = originalNodeEnv;

let view: any = null;
afterEach(() => {
  act(() => view?.unmount());
  view = null;
});

const card = (id: string, more: object) => ({
  ...{ id, title: id, column_id: 'todo', position: 0, priority: 'high', blockers: [], blocks: [] },
  ...more,
});

async function show(cardId?: string) {
  api.getProjectBoard.mockResolvedValue({
    columns: [{ id: 'todo', name: 'To Do', position: 0 }],
    epics: [],
    cards: [
      card('c1', { labels: 'signal,log-issue', signal_source: 'log_issue' }),
      card('c2', { labels: null, signal_source: null }),
    ],
  });
  await act(async () => {
    view = TestRenderer.create(
      <KanbanScreen route={{ params: { projectId: 'p1', cardId } }} navigation={{}} />,
    );
  });
}

it('marks the cards the Hub filed from a production signal', async () => {
  await show();
  const badges = view.root.findAll(
    (node: any) => node.type === 'View' && node.props.testID === 'signal-source-badge',
  );
  expect(badges).toHaveLength(1);
});

it('opens the card a link names, with its labels and comments', async () => {
  api.getCardComments.mockResolvedValue([{ id: 'm1', content: 'Seen again', author: 'Hub' }]);
  await show('c1');
  const values = view.root.findAllByType('TextInput').map((input: any) => input.props.value);
  expect(values).toContain('signal,log-issue');
  expect(api.getCardComments).toHaveBeenCalledWith('p1', 'c1');
  expect(JSON.stringify(view.toJSON())).toContain('Seen again');
});
