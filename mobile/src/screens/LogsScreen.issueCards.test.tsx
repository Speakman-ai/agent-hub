import type { ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

const listLogIssues = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  FlatList: 'FlatList',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: any) => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: 'ProjectScreenHeader' }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({}) }));
vi.mock('./LogSourcesScreen', () => ({ LogSourcesPanel: 'LogSourcesPanel' }));
vi.mock('../hooks/useLogTail', () => ({ useLogTail: () => ({ records: [] }) }));
vi.mock('../utils/api', () => ({ api: { listLogIssues } }));

const { IssuesView } = await import('./LogsScreen');
const { emitIssueCardsChanged } = await import('../utils/issueCardEvents');

const page = (cardColumn: string) => ({
  issues: [
    {
      ...{ id: 'i1', projectId: 'p1', fingerprint: 'f', title: 'boom', status: 'open' },
      ...{ firstSeen: 1e18, lastSeen: 1e18, eventCount: 1 },
      signalCard: { cardId: 'c1', cardShortId: 7, cardColumn, cardState: 'open' },
    },
  ],
  nextCursor: null,
});

it('follows a card that changes on the board of its project', async () => {
  vi.useFakeTimers();
  listLogIssues.mockResolvedValue(page('To Do'));
  let view!: ReactTestRenderer;
  await act(async () => {
    view = TestRenderer.create(<IssuesView projectId="p1" />);
  });
  const label = () =>
    view.root.findByProps({ testID: 'log-issue-card-label' }).props.children as string;
  expect(label()).toBe('Card #7 · To Do');

  listLogIssues.mockResolvedValue(page('Done'));
  await act(async () => {
    emitIssueCardsChanged('other');
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(label()).toBe('Card #7 · To Do');
  await act(async () => {
    emitIssueCardsChanged('p1');
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(label()).toBe('Card #7 · Done');
  expect(listLogIssues).toHaveBeenLastCalledWith('p1', { ids: 'i1' });
  act(() => view.unmount());
  vi.useRealTimers();
});
