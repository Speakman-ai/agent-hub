import { describe, expect, it, vi, beforeEach } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

vi.mock('./QaRunVideo', () => ({
  useQaRunVideos: () => ({ controls: null, caseLinks: () => null, dialog: null }),
  QaRunVideoButton: () => null,
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  ActivityIndicator: nativeHost('ActivityIndicator'),
  Linking: { openURL: vi.fn(() => Promise.resolve()) },
  Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
const startFinalizeRun = vi.fn(async () => ({}));
const startFinalizeRunForSession = vi.fn(async () => ({}));
vi.mock('./AppIcon', () => ({ default: nativeHost('AppIcon') }));
vi.mock('./SessionArtifactViewerModal', () => ({ default: nativeHost('ArtifactViewer') }));
vi.mock('../utils/api', () => ({
  api: { startFinalizeRun, startFinalizeRunForSession, startOnDemandReview: vi.fn() },
}));

const { FinalizeReviewEngineBlock, FinalizeEngineChoice } = await import('./FinalizeReviewEngine');
const { renderTimelineSystemMessage } = await import('./FinalizeTimelineBlocks');

function render(element: any) {
  let renderer: any;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  return renderer;
}

const byTestId = (renderer: any, id: string) =>
  renderer.root.findAll((n: any) => n.props?.testID === id && typeof n.type === 'string');

const textOf = (renderer: any) =>
  renderer.root
    .findAll((n: any) => n.type === 'Text')
    .map((n: any) => [n.props.children].flat().join(''))
    .join(' ');

const note = (engineChoices: string[]) => ({
  content: '**Finalize stopped on Ryans-MBP.** Codex could not start on Ryans-MBP.',
  metadata: JSON.stringify({
    kind: 'finalize_review_engine',
    reviewEngine: {
      projectId: 'p1',
      sessionId: 's1',
      cardId: 'c1',
      machine: 'Ryans-MBP',
      engine: 'codex-cli',
      engineChoices,
    },
  }),
});

beforeEach(() => {
  startFinalizeRun.mockClear();
  startFinalizeRunForSession.mockClear();
});

describe('Finalize Review with another engine (mobile)', () => {
  it('renders the stop note in the timeline with the usable engines', () => {
    const element = renderTimelineSystemMessage(note(['claude-code', 'cursor-agent']));
    const renderer = render(element);
    expect(byTestId(renderer, 'finalize-review-engine-block')).toHaveLength(1);
    expect(byTestId(renderer, 'finalize-review-engine-claude-code')).toHaveLength(1);
    expect(byTestId(renderer, 'finalize-review-engine-cursor-agent')).toHaveLength(1);
  });

  it('restarts Finalize with the picked engine, with nothing kept on the machine', async () => {
    const renderer = render(<FinalizeReviewEngineBlock message={note(['claude-code'])} />);
    expect(byTestId(renderer, 'finalize-review-remember-engine')).toHaveLength(0);
    await act(async () => {
      byTestId(renderer, 'finalize-review-engine-claude-code')[0].props.onPress();
    });
    expect(startFinalizeRun).toHaveBeenCalledWith('p1', 'c1', {
      reviewerEngine: 'claude-code',
    });
  });

  it('uses the session route when there is no card', async () => {
    const renderer = render(
      <FinalizeEngineChoice
        projectId="p1"
        cardId={null}
        sessionId="s1"
        machine="Ryans-MBP"
        engineChoices={['grok-cli']}
      />,
    );
    await act(async () => {
      byTestId(renderer, 'finalize-review-engine-grok-cli')[0].props.onPress();
    });
    expect(startFinalizeRunForSession).toHaveBeenCalledWith('p1', 's1', {
      reviewerEngine: 'grok-cli',
    });
  });

  it('says what to install when no engine can start there', () => {
    const renderer = render(<FinalizeReviewEngineBlock message={note([])} />);
    expect(byTestId(renderer, 'finalize-review-other-engine')).toHaveLength(0);
    expect(textOf(renderer)).toContain('Install or sign in to Claude Code, Codex, Cursor or Grok');
  });
});
