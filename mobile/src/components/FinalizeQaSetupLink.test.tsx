import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('./QaRunVideo', () => ({
  useQaRunVideos: () => ({ controls: null, caseLinks: () => null, dialog: null }),
  QaRunVideoButton: () => null,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  Image: 'Image',
  Linking: { openURL: vi.fn() },
  Platform: { OS: 'ios', select: (o: any) => o.ios ?? o.default },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock('./AppIcon', () => ({ default: 'AppIcon' }));
vi.mock('./SessionArtifactViewerModal', () => ({ default: 'ArtifactViewer' }));
const events = vi.hoisted(() => ({ listeners: new Set<(e: object) => void>() }));
vi.mock('../context/AppContext', () => {
  const subscribeQaUpdates = (fn: (e: object) => void) => {
    events.listeners.add(fn);
    return () => events.listeners.delete(fn);
  };
  return { useApp: () => ({ subscribeQaUpdates }) };
});
const api = vi.hoisted(() => ({
  getQaSetupLink: vi.fn(),
  setQaSetupLinkHidden: vi.fn(),
  startQaSetup: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const { renderTimelineSystemMessage } = await import('./FinalizeTimelineBlocks');

const onOpenSession = vi.fn();
const offer = (offered: boolean) =>
  api.getQaSetupLink.mockResolvedValue({ mayStart: true, hidden: !offered, offered });

/** The timeline line of a run that skipped QA. */
async function show(reasonCode: string) {
  const progress = {
    runId: 'r1',
    round: 1,
    headSha: 'a',
    mode: 'advisory',
    active: false,
    cases: [],
    environment: null,
    plan: null,
    outcome: { status: 'skipped', mode: 'advisory', headSha: 'a', reasonCode, reason: 'Skipped.' },
    followUp: { kind: 'none' },
  };
  const metadata = JSON.stringify({ kind: 'finalize_qa_round', runId: 'r1', progress });
  const block = renderTimelineSystemMessage(
    { id: 'm1', role: 'system', content: '', metadata },
    { projectId: 'p1', onOpenSession },
  );
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(<>{block}</>);
  });
  return r;
}
const labelled = (r: ReactTestRenderer, label: string) =>
  r.root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityLabel === label);
const press = (r: ReactTestRenderer, label: string) =>
  act(async () => labelled(r, label)[0]!.props.onPress());

beforeEach(() => {
  vi.resetAllMocks();
  offer(true);
});

describe('"Set up QA" on a skipped round', () => {
  it('starts the setup session and opens it', async () => {
    api.startQaSetup.mockResolvedValue({ sessionId: 's9', agentId: 'dev' });
    const r = await show('no_environment');
    await press(r, 'Set up QA');
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's9');
  });

  it('is left out for other skips and where the server does not offer it', async () => {
    expect(labelled(await show('review_only_run'), 'Set up QA')).toHaveLength(0);
    expect(api.getQaSetupLink).not.toHaveBeenCalled();
    offer(false);
    expect(labelled(await show('no_environment'), 'Set up QA')).toHaveLength(0);
  });

  it('can be hidden for the project, and follows someone else hiding it', async () => {
    const r = await show('no_qa_agent');
    const other = await show('no_qa_agent');
    await press(r, 'Hide this link for the project');
    expect(api.setQaSetupLinkHidden).toHaveBeenCalledWith('p1', true);
    expect(labelled(r, 'Set up QA')).toHaveLength(0);
    offer(false);
    await act(async () => {
      for (const fn of events.listeners) fn({ projectId: 'p1', action: 'setup_updated' });
    });
    expect(labelled(other, 'Set up QA')).toHaveLength(0);
  });
});
