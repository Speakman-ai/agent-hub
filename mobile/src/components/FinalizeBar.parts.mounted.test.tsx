import { describe, expect, it, vi } from 'vitest';

// Touchables record their props by testID so the test can read and press them.
const touchables = new Map<string, any>();

function textOf(node: any): string {
  if (typeof node === 'string') return node;
  return (node?.children ?? []).map(textOf).join('');
}
vi.mock('react-native', () => {
  function TouchableOpacity(props: any) {
    if (props.testID) touchables.set(props.testID, props);
    return props.children ?? null;
  }
  return {
    View: 'View',
    Text: 'Text',
    TouchableOpacity,
    ActivityIndicator: 'ActivityIndicator',
    StyleSheet: { create: (s: any) => s },
    Alert: { alert: vi.fn() },
    Modal: 'Modal',
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Platform: { OS: 'ios' },
  };
});
const startFinalizeRunForSession = vi.fn();
const pushFinalizeRun = vi.fn();
const pushSessionToGithub = vi.fn().mockResolvedValue({ ok: true });
vi.mock('../utils/api', () => ({
  api: {
    startFinalizeRunForSession,
    pushFinalizeRun,
    pushSessionToGithub,
    startFinalizeRun: vi.fn(),
    updateSession: vi.fn(),
    startOnDemandReview: vi.fn(),
  },
}));
vi.mock('./AppIcon', () => ({ default: () => null }));
vi.mock('./SessionSummarySheet', () => ({ default: () => null }));
vi.mock('./DiscardChangesButton', () => ({ default: () => null }));
vi.mock('./SessionQaControl', () => ({ default: () => null }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({ dismissChangesReady: vi.fn() }) }));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { act, default: TestRenderer } = await import('react-test-renderer');
const { default: FinalizeBar, PUSH_NEEDS_FINALIZE_MESSAGE } = await import('./FinalizeBar');
const { Alert } = await import('react-native');
process.env.NODE_ENV = originalNodeEnv;

const running = {
  projectId: 'p1',
  sessionId: 's1',
  session: { id: 's1', session_mode: 'chat' },
  status: 'running',
  phase: 'checks',
  run: { id: 'r1', status: 'running' },
};

function mount(props: any) {
  touchables.clear();
  let renderer: any;
  act(() => {
    renderer = TestRenderer.create(React.createElement(FinalizeBar, props));
  });
  return renderer;
}

describe('FinalizeBar parts', () => {
  it('actions part renders the buttons as menu rows without the status lines', () => {
    const r = mount({ ...running, part: 'actions' });
    const finalize = touchables.get('finalize-code-changes-button');
    expect(finalize).toBeTruthy();
    expect(finalize.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ alignSelf: 'stretch' })]),
    );
    expect(r.root.findAll((n: any) => n.type === 'ScrollView' && n.props.horizontal)).toHaveLength(
      0,
    );
    expect(textOf(r.toJSON())).not.toContain('…');
  });

  it('status part shows a running Finalize without any buttons', () => {
    const r = mount({ ...running, part: 'status' });
    expect(touchables.size).toBe(0);
    expect(textOf(r.toJSON())).toContain('…');
  });

  it('status part renders nothing while no run is active', () => {
    const r = mount({ ...running, status: null, run: null, part: 'status' });
    expect(r.toJSON()).toBeNull();
  });
});

describe('FinalizeBar push anyway', () => {
  const failed = {
    projectId: 'p1',
    sessionId: 's1',
    status: 'failed',
    run: { id: 'r1', status: 'failed' },
    hasChanges: true,
    part: 'actions',
  };

  it('explains instead of offering push anyway outside Build sessions', () => {
    (Alert.alert as any).mockClear();
    mount({ ...failed, session: { id: 's1', session_mode: 'chat', finalize_automation: 'merge' } });
    act(() => touchables.get('finalize-push-button').onPress());
    expect(Alert.alert).toHaveBeenCalledWith('Push changes', PUSH_NEEDS_FINALIZE_MESSAGE);
    expect(pushFinalizeRun).not.toHaveBeenCalled();
  });

  it('offers push anyway in a Build session', () => {
    (Alert.alert as any).mockClear();
    mount({
      ...failed,
      session: { id: 's1', session_mode: 'chat', finalize_automation: 'manual' },
    });
    act(() => touchables.get('finalize-push-button').onPress());
    const buttons = (Alert.alert as any).mock.calls[0][2];
    expect(buttons.map((b: any) => b.text)).toContain('Push anyway');
  });
});

describe('FinalizeBar push without a Finalize run', () => {
  const noRun = {
    projectId: 'p1',
    sessionId: 's1',
    status: null,
    run: null,
    hasChanges: true,
    part: 'actions',
  };

  it('confirms and pushes a Build session directly through the session endpoint', async () => {
    (Alert.alert as any).mockClear();
    pushSessionToGithub.mockClear();
    mount({ ...noRun, session: { id: 's1', session_mode: 'chat', finalize_automation: 'manual' } });
    const push = touchables.get('finalize-push-button');
    expect(push.disabled).toBe(false);
    act(() => push.onPress());
    const buttons = (Alert.alert as any).mock.calls[0][2];
    const anyway = buttons.find((b: any) => b.text === 'Push anyway');
    await act(async () => {
      await anyway.onPress();
    });
    expect(pushSessionToGithub).toHaveBeenCalledWith('p1', 's1', { force: true });
    expect(pushFinalizeRun).not.toHaveBeenCalled();
  });

  it('explains instead of pushing in an automated session with no run', () => {
    (Alert.alert as any).mockClear();
    pushSessionToGithub.mockClear();
    mount({ ...noRun, session: { id: 's1', session_mode: 'chat', finalize_automation: 'push' } });
    act(() => touchables.get('finalize-push-button').onPress());
    expect(Alert.alert).toHaveBeenCalledWith('Push changes', PUSH_NEEDS_FINALIZE_MESSAGE);
    expect(pushSessionToGithub).not.toHaveBeenCalled();
  });
});
