/** The QA screen over the real history hooks, round component and event fan-out. */
import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinalizeQaProgress } from '@shared/utils/finalizeQaProgress';
import type { QaHistoryEntry, QaHistoryPage } from '@shared/utils/qaHistory';
import type { QaReport } from '@shared/utils/qaReport';

process.env.NODE_ENV = 'development';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

const h = vi.hoisted(() => ({
  appState: new Set<(next: string) => void>(),
  app: {} as any,
  openURL: vi.fn(async (_: string) => {}),
}));
vi.mock('react-native', async () => {
  const R = await import('react');
  const FlatList = ({ data, renderItem, keyExtractor, ...props }: any) =>
    R.createElement(
      'FlatList',
      props,
      props.ListHeaderComponent,
      data.length
        ? data.map((item: any) =>
            R.createElement(R.Fragment, { key: keyExtractor(item) }, renderItem({ item })),
          )
        : props.ListEmptyComponent,
      props.ListFooterComponent,
    );
  return {
    ActivityIndicator: 'ActivityIndicator',
    AppState: {
      currentState: 'active',
      addEventListener: (_: string, cb: (next: string) => void) => {
        h.appState.add(cb);
        return { remove: () => h.appState.delete(cb) };
      },
    },
    FlatList,
    Image: 'Image',
    Linking: { openURL: h.openURL },
    Modal: 'Modal',
    Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
    RefreshControl: 'RefreshControl',
    ScrollView: 'ScrollView',
    StyleSheet: { create: (s: any) => s },
    Text: 'Text',
    TextInput: 'TextInput',
    TouchableOpacity: 'TouchableOpacity',
    View: 'View',
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/AppIcon', () => ({ default: 'AppIcon' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: 'ProjectScreenHeader' }));
vi.mock('../components/FinalizeQaBrowserView', () => ({ default: () => null }));
vi.mock('../components/QaRunVideoPlayer', () => ({ default: 'QaRunVideoPlayer' }));
vi.mock('../components/SessionArtifactViewerModal', () => ({ default: 'ArtifactViewer' }));
vi.mock('../utils/screenOrientation', () => ({ allowRotation: () => () => {} }));
vi.mock('../utils/config', () => ({
  getApiBaseUrl: () => 'https://hub.test/api',
  getAuthHeaders: () => ({}),
}));
vi.mock('../context/AppContext', () => ({ useApp: () => h.app }));
const api = vi.hoisted(() => ({
  listQaHistory: vi.fn(),
  getQaReport: vi.fn(),
  markQaMissed: vi.fn(),
  clearQaMissed: vi.fn(),
  getQaHistoryEntry: vi.fn(),
  resolveQaHistoryLink: vi.fn(),
  getQaRunEvidence: vi.fn(),
  getQaRunEnvironmentLog: vi.fn(),
  getQaRunVideo: vi.fn(),
  getFinalizeQaRound: vi.fn(),
  getQaReadiness: vi.fn(),
  getFinalizeQaSetup: vi.fn(),
  getQaSetup: vi.fn(),
  getQaSetupLink: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const { qaHistoryEvents } = await import('../utils/qaHistoryEvents');
const { default: QaScreen } = await import('./QaScreen');

const entry = (id: string, over: Partial<QaHistoryEntry> = {}): QaHistoryEntry => ({
  id,
  name: `Change ${id}`,
  open: false,
  result: 'passed',
  tone: 'ok',
  headline: 'All 2 cases passed',
  reason: null,
  mode: 'advisory',
  casesPassed: 2,
  casesTotal: 2,
  fixRounds: 0,
  at: Date.now() - 60_000,
  headSha: 'a'.repeat(40),
  videoMs: null,
  pullRequest: null,
  session: null,
  ...over,
});
const page = (over: Partial<QaHistoryPage> = {}): QaHistoryPage => ({
  open: [],
  entries: [],
  nextCursor: null,
  ...over,
});
const report = (over: Partial<QaReport> = {}): QaReport => {
  const none = { medianMs: null, slowestTenthMs: null, longestMs: null, count: 0 };
  return {
    ...{ days: 30, from: 0, to: 1, mode: 'advisory', partial: false },
    ...{ tested: 12, passed: 9, failed: 0, couldNotTest: 3, nothingToTest: 2 },
    reasons: [{ reason: 'qa_fault', changes: 3 }],
    outages: [{ from: 1_700_000_000_000, to: 1_700_000_600_000, changes: 3, ongoing: false }],
    ...{ caught: 1, caughtUnchecked: 0, wrong: 0, wrongChanges: 0, unsettled: 0 },
    ...{ flaky: 0, testData: 0, missed: 0, missedJudged: 0 },
    ...{ waited: none, fixing: none, startUp: none, testing: none },
    catches: [
      {
        ...{ entryId: '1', change: 'Change 1', caseId: 'c1', title: 'Pay', saw: 'No receipt.' },
        ...{ at: 1, videoRunId: 'q1' },
      },
    ],
    ...over,
  };
};
const round = (qaRunId: string): FinalizeQaProgress =>
  ({
    ...{ runId: 'f1', round: 1, headSha: 'a', mode: 'advisory', active: false },
    ...{ waitingForChecks: false, environment: null, plan: null, recheckQaRunId: null, qaRunId },
    ...{ watchable: false, followUp: null, withheld: false },
    cases: [
      {
        ...{ caseId: 'c1', number: 1, title: 'Pay', steps: 'Click Pay', expected: 'A receipt' },
        attempts: [{ qaRunId, verdict: 'pass' }],
      },
    ],
    outcome: {
      ...{ status: 'passed', mode: 'advisory', headSha: 'a', reasonCode: null, reason: null },
      ...{ qaRunId, cases: [{ caseId: 'c1', result: 'passed' }] },
    },
  }) as unknown as FinalizeQaProgress;
const detail = { entry: entry('1'), rounds: [{ key: 'k', at: 1, progress: round('q1') }] };

let tree: ReactTestRenderer;
const navigation = { navigate: vi.fn(), setParams: vi.fn() };
const screenFor = (params: object) => (
  <QaScreen route={{ params: { projectId: 'proj', ...params } }} navigation={navigation} />
);
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const show = async (params: object = {}) => {
  await act(async () => {
    tree = TestRenderer.create(screenFor(params));
  });
  await wait(0);
};
const update = async (params: object = {}) => {
  await act(async () => tree.update(screenFor(params)));
  await wait(0);
};
const all = (id: string, root = tree.root) =>
  root.findAll((n) => typeof n.type === 'string' && n.props.testID === id);
const textOf = (node: any): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join(' ');
const shown = () => textOf(tree.root);
/** The innermost thing to press that reads `text`. */
const pressText = (text: string, root = tree.root) =>
  act(async () => {
    const hit = root
      .findAll((n) => (n.type as unknown) === 'TouchableOpacity' && textOf(n).trim() === text)
      .at(-1);
    if (!hit) throw new Error(`nothing to press reads "${text}"`);
    hit.props.onPress();
  });
const openRow = async (index = 0) => {
  await act(async () => all('qa-entry-open')[index]!.props.onPress());
  await wait(0);
};
const list = () => all('qa-results')[0]!;
const back = () => tree.root.findByType('ProjectScreenHeader' as any).props.onBack;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  h.openURL.mockResolvedValue(undefined);
  h.app = {
    projects: [{ id: 'proj', name: 'Shop', finalizeQa: { mode: 'advisory' } }],
    connected: true,
    subscribeQaUpdates: () => () => {},
    handleOpenHandoffSession: vi.fn(),
  };
  api.listQaHistory.mockResolvedValue(page());
  api.getQaReport.mockReturnValue(new Promise(() => {}));
  api.getQaRunVideo.mockReturnValue(new Promise(() => {}));
  api.getQaReadiness.mockResolvedValue({
    ...{ level: null, canTurnOn: false, outOfDate: false, result: null, running: null },
  });
  api.getFinalizeQaSetup.mockResolvedValue({
    ...{ branch: 'main', environment: 'preview', gaps: [], configError: null },
  });
  api.getQaSetup.mockResolvedValue({ notApplicable: null, turnOn: null });
  api.getQaSetupLink.mockResolvedValue({ mayStart: true, hidden: false, offered: false });
});
afterEach(() => {
  act(() => tree.unmount());
  vi.useRealTimers();
});

describe('the list', () => {
  it('shows result, cases, fix rounds, video and links of each change', async () => {
    const running = { open: true, result: 'running', tone: 'active', headline: 'Testing' } as const;
    api.listQaHistory.mockResolvedValue(
      page({
        open: [entry('now', running)],
        entries: [
          entry('1', {
            ...{ result: 'failed', tone: 'bad', headline: '1 of 2 cases failed' },
            ...{ casesPassed: 1, fixRounds: 3, videoMs: 65_000 },
            pullRequest: { url: '/projects/proj/pulls/7', number: 7 },
            session: { id: 's1', agentId: 'dev' },
          }),
          entry('2', { pullRequest: { url: 'https://github.com/a/b/pull/9', number: null } }),
        ],
      }),
    );
    await show();
    expect(textOf(all('qa-open')[0])).toContain('In progress');
    expect(textOf(all('qa-open')[0])).toContain('Change now');
    const [, failed, passed] = all('qa-entry');
    for (const text of ['1 of 2 cases failed', '1 of 2 cases passed', '3 fix rounds', 'Video 1:05'])
      expect(textOf(failed)).toContain(text);
    await pressText('Pull request #7', failed);
    expect(navigation.navigate).toHaveBeenLastCalledWith(
      'PullRequests',
      expect.objectContaining({ projectId: 'proj', prNumber: 7 }),
    );
    await pressText('Session', failed);
    expect(h.app.handleOpenHandoffSession).toHaveBeenCalledWith('dev', 's1');
    expect(navigation.navigate).toHaveBeenLastCalledWith('Chat');
    await pressText('Pull request', passed);
    expect(h.openURL).toHaveBeenCalledWith('https://github.com/a/b/pull/9');
    // Nothing is cut on a narrow phone or with large text.
    const cut = tree.root.findAll(
      (n) => n.props.numberOfLines || n.props.allowFontScaling === false,
    );
    expect(cut).toEqual([]);
  });

  it('asks the server to filter and search', async () => {
    await show();
    expect(textOf(all('qa-empty')[0])).toContain('Nothing has been tested yet');
    expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', { result: 'tested', q: '' });
    await pressText('Nothing to test');
    await act(async () => tree.root.findByType('TextInput' as any).props.onChangeText(' pay '));
    await wait(300);
    expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', {
      result: 'nothing_to_test',
      q: 'pay',
    });
    expect(textOf(all('qa-empty')[0])).toBe('No results match.');
  });

  it('loads older results on scroll, and keeps them when a run ends', async () => {
    const at = (n: number) => ({ at: 1_700_000_000_000 - n * 1000 });
    api.listQaHistory.mockResolvedValueOnce(
      page({ entries: [entry('1', at(1)), entry('2', at(2))], nextCursor: 'c2' }),
    );
    await show();
    expect(all('qa-older')).toHaveLength(1);
    api.listQaHistory.mockResolvedValueOnce(page({ entries: [entry('3', at(3))] }));
    await act(async () => list().props.onEndReached());
    expect(api.listQaHistory.mock.calls[1]![1]).toMatchObject({ cursor: 'c2' });
    expect(all('qa-entry')).toHaveLength(3);
    expect(all('qa-older')).toHaveLength(0);

    api.listQaHistory.mockResolvedValueOnce(
      page({ entries: [entry('0', at(0)), entry('1', at(1))], nextCursor: 'c1' }),
    );
    const ended = { type: 'finalize_run_completed', project_id: 'proj' };
    qaHistoryEvents.offer(ended);
    await wait(2000);
    expect(shown().match(/Change \d/g)).toEqual(['Change 0', 'Change 1', 'Change 2', 'Change 3']);

    qaHistoryEvents.offer({ ...ended, project_id: 'other' } as object);
    qaHistoryEvents.offer({ type: 'chat' });
    await wait(2000);
    expect(api.listQaHistory).toHaveBeenCalledTimes(3);
  });

  it('does not ask for older results again by itself after that failed', async () => {
    api.listQaHistory
      .mockResolvedValueOnce(page({ entries: [entry('1')], nextCursor: 'c' }))
      .mockRejectedValueOnce(new Error('offline'));
    await show();
    await act(async () => list().props.onEndReached());
    expect(all('qa-load-failed')).toHaveLength(1);
    await act(async () => list().props.onEndReached());
    expect(api.listQaHistory).toHaveBeenCalledTimes(2);
    api.listQaHistory.mockResolvedValueOnce(page({ entries: [entry('0', { at: 1 })] }));
    await act(async () => all('qa-older')[0]!.props.onPress());
    expect(all('qa-entry')).toHaveLength(2);
    expect(all('qa-load-failed')).toHaveLength(0);
  });

  it('refreshes on a pull, spinning until the answer is in', async () => {
    await show();
    const control = () => list().props.refreshControl.props;
    let answer!: (p: QaHistoryPage) => void;
    api.listQaHistory.mockReturnValueOnce(new Promise((r) => (answer = r)));
    await act(async () => control().onRefresh());
    expect(control().refreshing).toBe(true);
    await act(async () => answer(page({ entries: [entry('1')] })));
    expect(control().refreshing).toBe(false);
    expect(all('qa-entry')).toHaveLength(1);

    api.listQaHistory.mockRejectedValueOnce(new Error('offline'));
    await act(async () => control().onRefresh());
    expect(control().refreshing).toBe(false);
  });

  it('reads again when the app returns to the foreground and when it reconnects', async () => {
    await show();
    const calls = () => api.listQaHistory.mock.calls.length;
    const setups = () => api.getQaReadiness.mock.calls.length;
    const before = [calls(), setups()];
    for (const next of ['background', 'active'])
      await act(async () => h.appState.forEach((cb) => cb(next)));
    expect([calls(), setups()]).toEqual([before[0]! + 1, before[1]! + 1]);
    h.app = { ...h.app, connected: false };
    await update();
    h.app = { ...h.app, connected: true };
    await update();
    expect(calls()).toBe(before[0]! + 2);
  });

  it('shows nothing of one project under another', async () => {
    let late!: (p: QaHistoryPage) => void;
    api.listQaHistory.mockReturnValueOnce(new Promise((r) => (late = r)));
    await show();
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('new')] }));
    await update({ projectId: 'other' });
    await act(async () => late(page({ entries: [entry('old')] })));
    expect(shown()).toContain('Change new');
    expect(shown()).not.toContain('Change old');
  });

  it('keeps the setup level and the next step on top', async () => {
    await show();
    const [line] = all('qa-setup-summary');
    expect(textOf(line)).toContain('Next: run the readiness check');
    line!.props.onPress();
    expect(navigation.navigate).toHaveBeenCalledWith(
      'Runners',
      expect.objectContaining({ projectId: 'proj' }),
    );
  });
});

describe('one result', () => {
  it('shows each case with what QA saw, without the session', async () => {
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('1')] }));
    api.getQaHistoryEntry.mockResolvedValue(detail);
    const shot = { id: 'a1', filename: 'pay.png', contentType: 'image/png' };
    const attempt = {
      ...{ qaRunId: 'q1', verdict: 'pass', actual: 'It showed one', notes: '' },
      ...{ evidence: null, screenshots: [shot] },
    };
    api.getQaRunEvidence.mockResolvedValue({
      report: { cases: [{ number: 1, attempts: [attempt] }] },
    });
    await show();
    expect(back()).toBeUndefined();
    await openRow();
    expect(shown()).toContain('Its session is no longer available.');
    await act(async () => all('finalize-qa-case-toggle')[0]!.props.onPress());
    for (const text of ['Click Pay', 'A receipt', 'It showed one']) expect(shown()).toContain(text);
    expect(api.getQaRunEvidence).toHaveBeenCalledWith('proj', 'q1');
    expect(api.getFinalizeQaRound).not.toHaveBeenCalled();
    expect(tree.root.findByType('Image' as any).props.source.uri).toBe(
      'https://hub.test/api/projects/proj/qa/runs/q1/screenshots/a1',
    );
    // The list keeps its place underneath, out of reach.
    expect(list().parent!.parent!.props.importantForAccessibility).toBe('no-hide-descendants');
    await act(async () => back()());
    expect(all('qa-detail')).toHaveLength(0);
    expect(api.listQaHistory).toHaveBeenCalledTimes(1);
  });

  it('opens the linked result once, with one player on the round that was tested', async () => {
    api.resolveQaHistoryLink.mockResolvedValue({ kind: 'entry', id: '1' });
    api.getQaHistoryEntry.mockResolvedValue({
      entry: entry('1'),
      rounds: [
        { key: 'kept', at: 2, progress: { ...round('q1'), round: 2 } },
        { key: 'tested', at: 1, progress: round('q1') },
      ],
    });
    const link = { planId: 'p1', runId: 'q1', caseId: null };
    await show({ link });
    expect(api.resolveQaHistoryLink).toHaveBeenCalledWith('proj', link);
    expect(navigation.setParams).toHaveBeenCalledWith({ link: undefined });
    await update();
    expect(api.resolveQaHistoryLink).toHaveBeenCalledTimes(1);
    expect(all('qa-video-dialog')).toHaveLength(1);
    expect(textOf(all('qa-video-dialog')[0])).toContain('QA · round 1');
    await act(async () => all('qa-video-close')[0]!.props.onPress());
    expect(all('qa-video-dialog')).toHaveLength(0);
    expect(all('qa-detail-round')).toHaveLength(2);
  });

  it.each([
    ['removed_plan', 'hand-written QA plan'],
    ['not_found', 'does not exist'],
  ])('explains a link that leads nowhere: %s', async (kind, text) => {
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('1')] }));
    api.resolveQaHistoryLink.mockResolvedValue({ kind });
    await show({ link: { planId: 'p1', runId: null, caseId: null } });
    expect(textOf(all('qa-link-notice')[0])).toContain(text);
    expect(all('qa-entry')).toHaveLength(1);
  });

  it('says so when a result is gone or cannot be read', async () => {
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('1')] }));
    api.getQaHistoryEntry.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 404 }));
    await show();
    await openRow();
    expect(shown()).toContain('This QA result does not exist');
    await act(async () => back()());
    api.getQaHistoryEntry.mockRejectedValueOnce(new Error('offline'));
    await openRow();
    expect(shown()).toContain('The QA results could not be loaded.');
    api.getQaHistoryEntry.mockResolvedValue(detail);
    await pressText('Try again');
    expect(all('qa-detail-round')).toHaveLength(1);
  });
});

describe('the report', () => {
  const press = async (id: string) => {
    await act(async () => all(id)[0]!.props.onPress());
    await wait(0);
  };

  it('advises, and each number shows its changes in the list', async () => {
    api.getQaReport.mockResolvedValue(report());
    await show();
    expect(api.getQaReport).toHaveBeenCalledWith('proj', 30);
    expect(textOf(all('qa-report-advice')[0])).toMatch(/^Stay on Advisory: /);
    expect(textOf(all('qa-report-could_not_test')[0])).toContain('3 of 12');
    expect(textOf(all('qa-report-outage')[0])).toContain('That hit 3 changes');
    expect(all('qa-report-missed')[0]!.props.disabled).toBe(true);

    await press('qa-report-could_not_test');
    const match = { result: 'all', q: '', group: 'could_not_test', days: 30 };
    expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', match);
    expect(textOf(all('qa-match')[0])).toContain('Could not test, last 30 days');
    await press('qa-report-days-7');
    expect(api.getQaReport).toHaveBeenLastCalledWith('proj', 7);
    expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', { ...match, days: 7 });
    await pressText('Show all changes');
    await wait(0);
    expect(api.listQaHistory).toHaveBeenLastCalledWith('proj', { result: 'tested', q: '' });

    await press('qa-report-details');
    expect(shown()).toContain('Wrong finding');
    await act(async () => list().props.refreshControl.props.onRefresh());
    await wait(0);
    expect(api.getQaReport).toHaveBeenCalledTimes(3);
  });

  it('opens a caught bug with its video', async () => {
    api.getQaReport.mockResolvedValue(report());
    api.getQaHistoryEntry.mockResolvedValue(detail);
    await show();
    await press('qa-report-catch');
    expect(api.getQaHistoryEntry).toHaveBeenCalledWith('proj', '1');
    expect(api.getQaRunVideo.mock.calls[0]!.slice(0, 2)).toEqual(['proj', 'q1']);
  });

  it('leaves the list alone when it cannot be read', async () => {
    api.getQaReport.mockRejectedValue(new Error('x'));
    api.listQaHistory.mockResolvedValue(page({ entries: [entry('1')] }));
    await show();
    expect(shown()).toContain('The report could not be loaded.');
    expect(all('qa-entry')).toHaveLength(1);
  });
});

it('marks a change as missed with a note, and undoes it', async () => {
  api.listQaHistory.mockResolvedValue(page({ entries: [entry('1')] }));
  api.getQaHistoryEntry.mockResolvedValue(detail);
  await show();
  await openRow();
  await pressText('QA missed this');
  const input = tree.root.findAll(
    (n) => (n.type as unknown) === 'TextInput' && /What did it miss/.test(n.props.placeholder),
  )[0]!;
  await act(async () => input.props.onChangeText('Wrong total'));
  const missed = { note: 'Wrong total', by: 'ann', at: 1 };
  api.markQaMissed.mockResolvedValue(entry('1', { missed }));
  api.getQaHistoryEntry.mockResolvedValue({ ...detail, entry: entry('1', { missed }) });
  await pressText('Mark as missed');
  await wait(0);
  expect(api.markQaMissed).toHaveBeenCalledWith('proj', '1', 'Wrong total');
  expect(shown()).toContain('Marked by ann');
  api.clearQaMissed.mockResolvedValue(entry('1'));
  api.getQaHistoryEntry.mockResolvedValue(detail);
  await pressText('Undo');
  await wait(0);
  expect(api.clearQaMissed).toHaveBeenCalledWith('proj', '1');
  expect(shown()).not.toContain('Marked by');
});
