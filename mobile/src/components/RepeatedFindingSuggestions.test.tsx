import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
const api = vi.hoisted(() => ({
  getRunCheckSuggestions: vi.fn(),
  dismissCheckSuggestion: vi.fn(),
  undoDismissCheckSuggestion: vi.fn(),
  startCorrectionCheck: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const { default: RepeatedFindingSuggestions } = await import('./RepeatedFindingSuggestions');
const { findingCheckSuggestionStore } = await import('../utils/correctionCheck');

const suggestion = {
  findingKey: 'fp-1',
  filePath: 'a.ts',
  category: 'correctness',
  sessionCount: 3,
  lastRaisedAt: 1,
  sourceFindingId: 'finding-9',
  sourceBody: 'x',
  examples: [{ sessionId: 's1', name: 'Fix a', agentId: 'dev', lastRaisedAt: 1 }],
  latestRoundInRun: 2,
};

const byTestId = (r: any, id: string) =>
  r.root.findAll((n: any) => n.props?.testID === id && typeof n.type === 'string');

async function mount(round: number, onOpenSession = vi.fn(), runId = 'run-1') {
  let r: any;
  await act(async () => {
    r = TestRenderer.create(
      <RepeatedFindingSuggestions runId={runId} round={round} onOpenSession={onOpenSession} />,
    );
  });
  return r;
}

beforeEach(() => {
  findingCheckSuggestionStore.clear();
  Object.values(api).forEach((f) => f.mockReset());
  api.getRunCheckSuggestions.mockResolvedValue({ projectId: 'proj', suggestions: [suggestion] });
  api.dismissCheckSuggestion.mockResolvedValue({});
  api.undoDismissCheckSuggestion.mockResolvedValue({ ok: true });
  api.startCorrectionCheck.mockResolvedValue({
    session: { sessionId: 'new', agentId: 'dev', projectId: 'proj' },
  });
});

describe('RepeatedFindingSuggestions (mobile)', () => {
  it('renders only on the latest round that raised the pattern', async () => {
    expect(byTestId(await mount(1), 'repeated-finding-suggestion')).toHaveLength(0);
    expect(byTestId(await mount(2), 'repeated-finding-suggestion')).toHaveLength(1);
  });

  it('opens an example, starts a check, and dismisses', async () => {
    const onOpenSession = vi.fn();
    const r = await mount(2, onOpenSession);
    await act(async () => byTestId(r, 'repeated-finding-example')[0].props.onPress());
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's1');

    await act(async () => byTestId(r, 'repeated-finding-turn-into-check')[0].props.onPress());
    expect(api.startCorrectionCheck).toHaveBeenCalledWith({
      sourceType: 'finding',
      sourceId: 'finding-9',
    });
    expect(onOpenSession).toHaveBeenCalledWith('dev', 'new');

    await act(async () => byTestId(r, 'repeated-finding-dismiss')[0].props.onPress());
    expect(api.dismissCheckSuggestion).toHaveBeenCalledWith('proj', 'fp-1');
    expect(byTestId(r, 'repeated-finding-suggestion')).toHaveLength(0);
    expect(byTestId(r, 'repeated-finding-dismissed')).toHaveLength(1);
  });

  it('updates mounted blocks: newer round, started check, shared dismissal', async () => {
    api.getRunCheckSuggestions
      .mockResolvedValueOnce({
        projectId: 'proj',
        suggestions: [{ ...suggestion, latestRoundInRun: 1 }],
      })
      .mockResolvedValueOnce({ projectId: 'proj', suggestions: [suggestion] });
    const r1 = await mount(1);
    expect(byTestId(r1, 'repeated-finding-suggestion')).toHaveLength(1);
    const r2 = await mount(2);
    expect(byTestId(r1, 'repeated-finding-suggestion')).toHaveLength(0);
    expect(byTestId(r2, 'repeated-finding-suggestion')).toHaveLength(1);

    const other = await mount(2, vi.fn(), 'run-2');
    await act(async () => byTestId(r2, 'repeated-finding-dismiss')[0].props.onPress());
    expect(byTestId(other, 'repeated-finding-dismissed')).toHaveLength(1);
    await act(async () =>
      byTestId(other, 'repeated-finding-dismissed')[0]
        .findAll((n: any) => typeof n.props?.onPress === 'function')[0]
        .props.onPress(),
    );
    expect(byTestId(r2, 'repeated-finding-suggestion')).toHaveLength(1);

    api.getRunCheckSuggestions.mockResolvedValue({ projectId: 'proj', suggestions: [] });
    await act(async () => byTestId(r2, 'repeated-finding-turn-into-check')[0].props.onPress());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(byTestId(r2, 'repeated-finding-suggestion')).toHaveLength(0);
    expect(byTestId(other, 'repeated-finding-suggestion')).toHaveLength(0);
  });
});
