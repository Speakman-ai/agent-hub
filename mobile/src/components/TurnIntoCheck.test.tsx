import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const alert = vi.fn();
vi.mock('./QaRunVideo', () => ({
  useQaRunVideos: () => ({ controls: null, caseLinks: () => null, dialog: null }),
  QaRunVideoButton: () => null,
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  Alert: { alert: (...a: unknown[]) => alert(...a) },
  Linking: { openURL: vi.fn(() => Promise.resolve()) },
  Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('./AppIcon', () => ({ default: nativeHost('AppIcon') }));
vi.mock('./SessionArtifactViewerModal', () => ({ default: nativeHost('ArtifactViewer') }));
const startCorrectionCheckApi = vi.fn();
vi.mock('../utils/api', () => ({
  api: {
    startCorrectionCheck: (...a: unknown[]) => startCorrectionCheckApi(...a),
    getRunCheckSuggestions: () => Promise.resolve({ projectId: 'p', suggestions: [] }),
  },
}));

const { renderTimelineSystemMessage } = await import('./FinalizeTimelineBlocks');
const { startCorrectionCheck } = await import('../utils/correctionCheck');

beforeEach(() => {
  alert.mockReset();
  startCorrectionCheckApi.mockReset().mockResolvedValue({
    session: { sessionId: 's-new', agentId: 'dev', projectId: 'p', name: 'Check', ref: '' },
  });
});

describe('Turn into a check (mobile)', () => {
  it('starts a check from a review finding and opens the session', async () => {
    const onOpenSession = vi.fn();
    const message = {
      id: 'm1',
      role: 'system',
      content: '',
      created_at: '2026-11-30T20:00:00Z',
      metadata: JSON.stringify({
        kind: 'finalize_review_round',
        runId: 'run-1',
        round: 1,
        verdict: 'changes_requested',
        threads: [{ id: 'thread-9', file_path: 'a.ts', line_start: 3, body: 'Use the wrapper.' }],
      }),
    };
    let renderer: any;
    act(() => {
      renderer = TestRenderer.create(
        renderTimelineSystemMessage(message, { onOpenSession }) as any,
      );
    });
    const button = renderer.root.find(
      (n: any) => n.props?.testID === 'turn-into-check' && typeof n.type === 'string',
    );
    await act(async () => {
      await button.props.onPress();
    });
    expect(startCorrectionCheckApi).toHaveBeenCalledWith({
      sourceType: 'finding',
      sourceId: 'thread-9',
    });
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's-new');
  });

  it('alerts instead of opening when the session cannot start', async () => {
    startCorrectionCheckApi.mockRejectedValueOnce(new Error('no Dev agent'));
    const onOpenSession = vi.fn();
    const id = await startCorrectionCheck({ sourceType: 'message', sourceId: 'm1' }, onOpenSession);
    expect(id).toBeNull();
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith('Could not start the check', 'no Dev agent');
  });
});
