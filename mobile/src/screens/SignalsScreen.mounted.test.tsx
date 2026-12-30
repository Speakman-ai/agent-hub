import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { signalSettings, type SignalListItem } from '@shared/utils/signals';

vi.mock('react-native', async () => {
  const { createElement, Fragment } = await import('react');
  return {
    ActivityIndicator: 'ActivityIndicator',
    FlatList: (p: any) =>
      createElement(
        Fragment,
        null,
        p.ListHeaderComponent,
        p.data.length
          ? p.data.map((item: any) =>
              createElement(Fragment, { key: p.keyExtractor(item) }, p.renderItem({ item })),
            )
          : p.ListEmptyComponent,
        p.ListFooterComponent,
      ),
    StyleSheet: { create: (s: any) => s },
    Text: 'Text',
    TouchableOpacity: 'TouchableOpacity',
    View: 'View',
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: 'ProjectScreenHeader' }));
vi.mock('../hooks/useEventsMissed', () => {
  const subscribe = () => () => {};
  return { useEventsMissed: () => subscribe };
});
const app = vi.hoisted(() => ({
  projects: [] as unknown[],
  setActiveAgentId: vi.fn(),
  setActiveSessionId: vi.fn(),
}));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = vi.hoisted(() => ({ listSignals: vi.fn(), getSession: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: SignalsScreen } = await import('./SignalsScreen');
const { emitIssueCardsChanged } = await import('../utils/issueCardEvents');
process.env.NODE_ENV = originalNodeEnv;

const signal = (id: string, more: Partial<SignalListItem> = {}): SignalListItem => ({
  ...{ id, source: 'log_issue', sourceId: id, title: `Problem ${id}`, count: 3 },
  ...{ firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-02T00:00:00Z', resolvedAt: null },
  ...{ cardId: null, cardTitle: null, cardShortId: null, cardColumn: null, cardState: null },
  ...{ previousCardId: null, sessionId: null, heldReason: null, heldDetail: null },
  ...more,
});
const page = (signals: SignalListItem[], nextCursor: string | null = null, total?: number) => ({
  ...{ signals, nextCursor, total: total ?? signals.length },
});
const navigate = vi.fn();
let mounted: any = null;

beforeEach(() => {
  vi.resetAllMocks();
  app.projects = [{ id: 'p1' }];
  api.listSignals.mockResolvedValue(page([]));
});
afterEach(() => {
  act(() => mounted?.unmount());
  mounted = null;
  vi.useRealTimers();
});

async function show() {
  await act(async () => {
    mounted = TestRenderer.create(
      <SignalsScreen
        route={{ params: { projectId: 'p1' } }}
        navigation={{ navigate, goBack: vi.fn() }}
      />,
    );
  });
}
const els = (testID: string): any[] =>
  mounted.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID);
const textOf = (node: any): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const press = (testID: string) => act(async () => els(testID)[0].props.onPress());

it('shows source, count, card with its state, and marks what is held back', async () => {
  api.listSignals.mockResolvedValue(
    page([
      signal('a', { cardId: 'c1', cardShortId: 7, cardColumn: 'To Do', cardState: 'open' }),
      signal('b', { source: 'infra_alert', count: 1, heldReason: 'daily_limit', heldDetail: 'x9' }),
    ]),
  );
  await show();
  const [first, second] = els('signal-row').map(textOf);
  expect(first).toContain('Log issue');
  expect(first).toContain('Seen 3 times');
  expect(first).toContain('Card #7 · To Do');
  expect(second).toContain('Infra alert');
  expect(second).toContain('Seen once');
  expect(second).toContain('No card');
  expect(els('signal-held').map(textOf)).toEqual(['Not filed: the daily card limit is reachedx9']);
});

it('filters by source and by held', async () => {
  await show();
  expect(api.listSignals).toHaveBeenLastCalledWith('p1', { limit: 20 });
  await press('signals-filter-source');
  await press('signals-filter-source-bug_report');
  expect(api.listSignals).toHaveBeenLastCalledWith('p1', { source: 'bug_report', limit: 20 });
  await press('signals-filter-held');
  await press('signals-filter-held-true');
  expect(api.listSignals).toHaveBeenLastCalledWith('p1', {
    ...{ source: 'bug_report', held: true, limit: 20 },
  });
  expect(textOf(els('signals-empty')[0])).toBe('No signal matches these filters.');
});

it('adds the next page by cursor', async () => {
  api.listSignals.mockResolvedValue(page([signal('a')], 'next', 2));
  await show();
  expect(textOf(els('signals-total')[0])).toBe('1 of 2');
  api.listSignals.mockResolvedValue(page([signal('a'), signal('b')], null, 2));
  await press('signals-more');
  expect(api.listSignals).toHaveBeenLastCalledWith('p1', { limit: 20, cursor: 'next' });
  expect(els('signal-row')).toHaveLength(2);
  expect(els('signals-more')).toHaveLength(0);
});

it('says when signals are off and links to the settings', async () => {
  await show();
  expect(textOf(els('signals-empty')[0])).toContain('Production signals are off');
  await press('signals-turn-on');
  expect(navigate).toHaveBeenCalledWith('SignalsSettings', {
    ...{ projectId: 'p1', project: app.projects[0] },
  });
});

it('says that there is nothing yet while signals are on', async () => {
  const signals = signalSettings(null);
  signals.sources.logIssues.fileCards = true;
  app.projects = [{ id: 'p1', signals }];
  await show();
  expect(textOf(els('signals-empty')[0])).toContain('No signals yet');
  expect(els('signals-turn-on')).toHaveLength(0);
});

it('reads again when signals of this project change, and not for another', async () => {
  vi.useFakeTimers();
  await show();
  const emit = (projectId: string) =>
    act(async () => {
      emitIssueCardsChanged(projectId);
      await vi.advanceTimersByTimeAsync(500);
    });
  await emit('other');
  expect(api.listSignals).toHaveBeenCalledTimes(1);
  api.listSignals.mockResolvedValue(page([signal('a')]));
  await emit('p1');
  expect(api.listSignals).toHaveBeenCalledTimes(2);
  expect(els('signal-row')).toHaveLength(1);
});

it('opens the card and the session, and says when the session cannot be opened', async () => {
  api.listSignals.mockResolvedValue(
    page([signal('a', { cardId: 'c1', cardState: 'open', sessionId: 's1' })]),
  );
  api.getSession.mockResolvedValueOnce({ id: 's1', agent_id: 'dev' });
  await show();
  await press('signal-card');
  expect(navigate).toHaveBeenLastCalledWith('Kanban', {
    ...{ projectId: 'p1', project: app.projects[0], cardId: 'c1' },
  });
  await press('signal-session');
  expect(app.setActiveAgentId).toHaveBeenCalledWith('dev');
  expect(app.setActiveSessionId).toHaveBeenCalledWith('s1');
  expect(navigate).toHaveBeenLastCalledWith('Chat');

  navigate.mockClear();
  api.getSession.mockRejectedValueOnce(new Error('404: Session not found'));
  await press('signal-session');
  expect(navigate).not.toHaveBeenCalled();
  expect(textOf(mounted.root)).toContain('This session cannot be opened.');
});
