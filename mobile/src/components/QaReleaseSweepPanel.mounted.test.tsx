/**
 * Mobile release sweep summary on the QA screen, and its settings section.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: any) => s },
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../context/AppContext', () => ({
  useApp: () => ({ subscribeQaUpdates: () => () => {} }),
}));

const sweep = {
  id: 'sw1',
  projectId: 'p1',
  environment: 'staging',
  deploymentId: 'd1',
  deploymentRef: 'v1.2.3',
  targetUrl: 'https://staging.example.com',
  status: 'finished',
  planId: 'plan-1',
  runId: 'run-1',
  sessionId: 's1',
  featureTotal: 3,
  featureCap: 20,
  tokenBudget: 1_000_000,
  tokensUsed: 400_000,
  budgetExhausted: false,
  error: null,
  createdAt: '2026-11-30 12:00:00',
  finishedAt: '2026-11-30 12:10:00',
  counts: { checked: 2, passed: 1, failed: 1, skipped: 1 },
  features: [
    {
      featureId: 'settings',
      name: 'Settings',
      caseId: 'c2',
      verdict: 'fail',
      actual: 'Blank page',
      screenshotArtifactIds: [],
      findingCardId: 'card-9',
    },
  ],
  skipped: [{ featureId: 'wiki', name: 'Wiki', reason: 'blocked', detail: 'login wall' }],
};
const SETTINGS = {
  autoFix: false,
  featureCap: 20,
  tokenBudget: 3_000_000,
  targets: [],
  environments: ['staging'],
};
const getQaReleaseSweepSettings = vi.fn(
  async (_p: string): Promise<unknown> => ({
    settings: SETTINGS,
  }),
);
const updateQaReleaseSweepSettings = vi.fn(async (_p: string, input: any) => ({
  settings: { ...input, environments: ['staging'] },
}));
vi.mock('../utils/api', () => ({
  api: {
    listQaReleaseSweeps: vi.fn(async () => ({ sweeps: [sweep] })),
    getQaReleaseSweepSettings: (...a: unknown[]) => (getQaReleaseSweepSettings as any)(...a),
    updateQaReleaseSweepSettings: (...a: unknown[]) => (updateQaReleaseSweepSettings as any)(...a),
  },
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = await import('react-test-renderer');
const { default: QaReleaseSweepPanel } = await import('./QaReleaseSweepPanel');
const { default: QaReleaseSweepSettings } = await import('./QaReleaseSweepSettings');
process.env.NODE_ENV = originalNodeEnv;

const textOf = (tree: any) =>
  tree.root
    .findAll((n: any) => n.type === 'Text')
    .map((n: any) => [n.props.children].flat().join(''))
    .join('\n');

describe('mobile QaReleaseSweepPanel', () => {
  it('shows counts, then failures with a card link and skipped features with reasons', async () => {
    const onOpenCard = vi.fn();
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(
        <QaReleaseSweepPanel projectId="p1" onOpenPlan={vi.fn()} onOpenCard={onOpenCard} />,
      );
    });
    expect(textOf(tree)).toContain('2 checked · 1 passed · 1 failed · 1 skipped');
    const toggle = tree.root.find((n: any) => n.props?.testID === 'qa-sweep-toggle-sw1');
    await act(async () => toggle.props.onPress());
    expect(textOf(tree)).toContain('Wiki: blocked (login wall)');
    expect(textOf(tree)).toContain('Blank page');
    const card = tree.root
      .findAll((n: any) => n.type === 'TouchableOpacity')
      .find((n: any) => textOf({ root: n }).includes('Card'));
    await act(async () => card.props.onPress());
    expect(onOpenCard).toHaveBeenCalledWith('card-9');
  });
});

describe('mobile QaReleaseSweepSettings', () => {
  it('keeps auto-fix off by default and saves an opted-in environment', async () => {
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(<QaReleaseSweepSettings projectId="p1" />);
    });
    const autoFix = tree.root.find((n: any) => n.props?.testID === 'qa-sweep-autofix');
    expect(autoFix.props.value).toBe(false);
    const enable = tree.root.find(
      (n: any) => n.props?.accessibilityLabel === 'Sweep after deploys to staging',
    );
    await act(async () => enable.props.onValueChange(true));
    const url = tree.root.find(
      (n: any) => n.props?.accessibilityLabel === 'Target URL for staging',
    );
    await act(async () => url.props.onChangeText('https://staging.example.com'));
    const save = tree.root.find((n: any) => n.props?.testID === 'qa-release-sweep-save');
    await act(async () => save.props.onPress());
    expect(updateQaReleaseSweepSettings).toHaveBeenCalledWith('p1', {
      autoFix: false,
      featureCap: 20,
      tokenBudget: 3_000_000,
      targets: [
        { environment: 'staging', enabled: true, targetUrl: 'https://staging.example.com' },
      ],
    });
  });

  it("never saves one project's values to another while the new project loads or fails", async () => {
    let resolveB!: (v: unknown) => void;
    getQaReleaseSweepSettings.mockImplementation((p: string) =>
      p === 'a'
        ? Promise.resolve({ settings: { ...SETTINGS, autoFix: true, featureCap: 7 } })
        : p === 'b'
          ? new Promise((r) => (resolveB = r))
          : Promise.reject(new Error('settings unavailable')),
    );
    updateQaReleaseSweepSettings.mockClear();
    const saveButton = (tree: any) =>
      tree.root.findAll((n: any) => n.props?.testID === 'qa-release-sweep-save')[0];
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(<QaReleaseSweepSettings projectId="a" />);
    });
    expect(saveButton(tree)).toBeTruthy();

    await act(async () => tree.update(<QaReleaseSweepSettings projectId="b" />));
    expect(saveButton(tree)).toBeUndefined();
    await act(async () => resolveB({ settings: SETTINGS }));
    const autoFix = tree.root.find((n: any) => n.props?.testID === 'qa-sweep-autofix');
    expect(autoFix.props.value).toBe(false);
    const cap = tree.root.find((n: any) => n.props?.accessibilityLabel === 'Feature cap per run');
    expect(cap.props.value).toBe('20');

    await act(async () => tree.update(<QaReleaseSweepSettings projectId="c" />));
    expect(textOf(tree)).toContain('settings unavailable');
    expect(saveButton(tree)).toBeUndefined();
    expect(updateQaReleaseSweepSettings).not.toHaveBeenCalled();
  });

  it('drops a save response that lands after a project switch', async () => {
    let resolveSave!: (v: unknown) => void;
    getQaReleaseSweepSettings.mockImplementation(async (p: string) => ({
      settings: p === 'a' ? { ...SETTINGS, featureCap: 7 } : SETTINGS,
    }));
    updateQaReleaseSweepSettings.mockImplementationOnce(
      () => new Promise((r) => (resolveSave = r)) as never,
    );
    let tree: any;
    await act(async () => {
      tree = TestRenderer.create(<QaReleaseSweepSettings projectId="a" />);
    });
    const save = () => tree.root.find((n: any) => n.props?.testID === 'qa-release-sweep-save');
    await act(async () => {
      save().props.onPress();
    });
    await act(async () => tree.update(<QaReleaseSweepSettings projectId="b" />));
    await act(async () => resolveSave({ settings: { ...SETTINGS, featureCap: 7 } }));
    const cap = tree.root.find((n: any) => n.props?.accessibilityLabel === 'Feature cap per run');
    expect(cap.props.value).toBe('20');
    expect(textOf(tree)).not.toContain('Saved.');
    expect(save().props.disabled).toBe(false);
  });
});
