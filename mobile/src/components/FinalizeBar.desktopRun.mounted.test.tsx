import { describe, expect, it, vi } from 'vitest';

// Touchables record their props by testID so the test can read and press them.
const touchables = new Map<string, any>();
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

describe('FinalizeBar on a desktop-run session', () => {
  it('says where Finalize must start instead of calling the Hub', async () => {
    const onError = vi.fn();
    await act(async () => {
      TestRenderer.create(
        React.createElement(FinalizeBar, {
          projectId: 'p1',
          sessionId: 's1',
          session: {
            id: 's1',
            session_mode: 'chat',
            runner_kind: 'desktop',
            runner_machine_id: 'mac-1',
            runner_machine_name: 'Ana Mac',
          },
          hasChanges: false,
          onError,
        }),
      );
    });
    const finalize = touchables.get('finalize-code-changes-button');
    expect(finalize.disabled).toBe(false);
    expect(finalize.accessibilityHint).toBe(
      'Runs on Ana Mac. Start Finalize from the desktop app there.',
    );
    await act(async () => {
      await finalize.onPress();
    });
    expect(onError).toHaveBeenCalledWith(
      'Runs on Ana Mac. Start Finalize from the desktop app there.',
    );
    expect(startFinalizeRunForSession).not.toHaveBeenCalled();
  });

  it('offers the modes a session on a machine can use and disables the rest with the reason', async () => {
    await act(async () => {
      TestRenderer.create(
        React.createElement(FinalizeBar, {
          projectId: 'p1',
          sessionId: 's1',
          session: {
            id: 's1',
            session_mode: 'chat',
            runner_kind: 'desktop',
            runner_machine_id: 'mac-1',
            runner_machine_name: 'Ana Mac',
          },
          hasChanges: false,
        }),
      );
    });
    const option = (v: string) => touchables.get(`finalize-automation-option-${v}`);
    expect(option('design').disabled).toBe(true);
    for (const v of ['scoping', 'consult', 'merge', 'orchestrate']) {
      expect(option(v).disabled, v).toBe(false);
    }
  });

  it('offers Review with another engine under a run whose machine review could not start it', async () => {
    startFinalizeRunForSession.mockClear();
    const run = {
      id: 'r1',
      status: 'failed',
      phase_detail: JSON.stringify({
        kind: 'review_engine_unavailable',
        machine: 'Ana Mac',
        engine: 'codex-cli',
        failure: 'not_installed',
        usableEngines: ['claude-code'],
        ref: null,
      }),
    };
    await act(async () => {
      TestRenderer.create(
        React.createElement(FinalizeBar, {
          projectId: 'p1',
          sessionId: 's1',
          session: {
            id: 's1',
            session_mode: 'chat',
            runner_kind: 'desktop',
            runner_machine_id: 'mac-1',
            runner_machine_name: 'Ana Mac',
          },
          hasChanges: true,
          status: 'failed',
          run,
        }),
      );
    });
    const pick = touchables.get('finalize-review-engine-claude-code');
    expect(pick).toBeTruthy();
    await act(async () => {
      await pick.onPress();
    });
    expect(startFinalizeRunForSession).toHaveBeenCalledWith('p1', 's1', {
      reviewerEngine: 'claude-code',
      rememberReviewerEngine: false,
    });
  });
});
