/**
 * QaPlanDetailView "Add from feature map": selected features become one
 * add-case request each, in feature map order.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./QaRunVideo', () => ({
  useQaRunVideos: () => ({ controls: null, caseLinks: () => null, dialog: null }),
  QaRunVideoButton: () => null,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Image: 'Image',
  Linking: { openURL: vi.fn() },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('./SessionArtifactViewerModal', () => ({ default: () => null }));
vi.mock('../context/AppContext', () => ({
  useApp: () => ({ subscribeQaUpdates: () => () => undefined }),
}));

let planOverrides: Record<string, unknown> = {};
const addQaCase = vi.fn(async () => ({}));
const getFeatureMap = vi.fn(async () => ({
  project_id: 'p1',
  path: '.agent-hub/features.yaml',
  exists: true,
  content: '',
  features: [
    {
      id: 'board',
      name: 'Kanban board',
      aliases: [],
      description: null,
      route: '/board',
      steps: ['Click Board'],
      proof: ['Columns render'],
      paths: [],
    },
    {
      id: 'wiki',
      name: 'Wiki',
      aliases: [],
      description: null,
      route: null,
      steps: [],
      proof: [],
      paths: [],
    },
    {
      id: 'login',
      name: 'Sign in',
      aliases: [],
      description: null,
      route: '/login',
      steps: ['Enter credentials'],
      proof: ['Dashboard shows'],
      paths: [],
    },
  ],
  error: null,
}));
vi.mock('../utils/api', () => ({
  api: {
    getQaPlan: vi.fn(async () => ({
      plan: {
        id: 'plan-1',
        projectId: 'p1',
        title: 'Plan',
        goal: '',
        targetUrl: 'https://staging.example.com',
        epicId: null,
        cardId: null,
        deployEnvironment: null,
        status: 'new',
        approved: false,
        approvedAt: null,
        approvedBy: null,
        signedOffAt: null,
        signedOffBy: null,
        autoRerun: false,
        autoFix: false,
        autoRerunTrigger: 'deployment',
        autoRerunBranch: null,
        autoRerunDelayMinutes: 0,
        maxIterations: 5,
        authoringSessionId: null,
        ...planOverrides,
      },
      links: { epic: null, card: null },
      cases: [],
      runs: [],
      signOffBlocker: null,
      autoRerun: null,
    })),
    getDeployEnvironments: vi.fn(async () => ({ environments: [] })),
    getProjectBranches: vi.fn(async () => ({ branches: [] })),
    getFeatureMap,
    addQaCase,
  },
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = await import('react-test-renderer');
const { default: QaPlanDetailView } = await import('./QaPlanDetailView');
process.env.NODE_ENV = originalNodeEnv;

const flush = () => act(async () => {});

async function mount() {
  let tree: any;
  await act(async () => {
    tree = TestRenderer.create(<QaPlanDetailView projectId="p1" planId="plan-1" />);
  });
  await flush();
  return tree;
}

const press = (tree: any, testID: string) =>
  act(async () => {
    tree.root.findByProps({ testID }).props.onPress();
  });

describe('QaPlanDetailView add from feature map', () => {
  beforeEach(() => {
    planOverrides = {};
    addQaCase.mockReset();
    addQaCase.mockResolvedValue({});
  });

  it('posts one case per selected feature, in feature map order', async () => {
    const tree = await mount();
    await press(tree, 'qa-case-add-from-feature-map');
    await flush();
    expect(getFeatureMap).toHaveBeenCalledWith('p1');

    await press(tree, 'qa-feature-option-login');
    await press(tree, 'qa-feature-option-board');
    await press(tree, 'qa-feature-picker-confirm');
    await flush();

    expect(addQaCase.mock.calls).toEqual([
      [
        'p1',
        'plan-1',
        {
          title: 'Kanban board',
          steps: '1. Open /board\n2. Click Board',
          expected: '- Columns render',
        },
      ],
      [
        'p1',
        'plan-1',
        {
          title: 'Sign in',
          steps: '1. Open /login\n2. Enter credentials',
          expected: '- Dashboard shows',
        },
      ],
    ]);
    expect(tree.root.findAllByProps({ testID: 'qa-feature-picker' })).toHaveLength(0);
    tree.unmount();
  });

  it('retries only the features not yet saved after a partial failure', async () => {
    addQaCase
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('server down'))
      .mockResolvedValue({});
    const tree = await mount();
    await press(tree, 'qa-case-add-from-feature-map');
    await flush();
    for (const id of ['board', 'wiki', 'login']) await press(tree, `qa-feature-option-${id}`);
    await press(tree, 'qa-feature-picker-confirm');
    await flush();

    const checked = (id: string) =>
      tree.root.findByProps({ testID: `qa-feature-option-${id}` }).props.accessibilityState.checked;
    expect(addQaCase).toHaveBeenCalledTimes(2);
    expect(checked('board')).toBe(false);
    expect(checked('wiki')).toBe(true);
    expect(checked('login')).toBe(true);

    await press(tree, 'qa-feature-picker-confirm');
    await flush();
    const titles = (
      addQaCase.mock.calls as unknown as Array<[string, string, { title: string }]>
    ).map((c) => c[2].title);
    expect(titles).toEqual(['Kanban board', 'Wiki', 'Wiki', 'Sign in']);
    expect(tree.root.findAllByProps({ testID: 'qa-feature-picker' })).toHaveLength(0);
    tree.unmount();
  });

  it('is not offered when the case list is locked', async () => {
    planOverrides = { status: 'done' };
    const tree = await mount();
    expect(tree.root.findAllByProps({ testID: 'qa-case-add-from-feature-map' })).toHaveLength(0);
    tree.unmount();
  });
});
