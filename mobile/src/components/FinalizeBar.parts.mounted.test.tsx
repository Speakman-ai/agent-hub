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
vi.mock('../utils/api', () => ({
  api: {
    startFinalizeRunForSession,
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
const FinalizeBar = (await import('./FinalizeBar')).default;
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
