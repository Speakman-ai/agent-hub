import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act, create } = TestRenderer;

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn() },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('lucide-react-native', () => ({
  CheckCircle2: 'CheckCircle2',
  Circle: 'Circle',
  Clock: 'Clock',
  Layers: 'Layers',
  Play: 'Play',
  RefreshCw: 'RefreshCw',
  RotateCcw: 'RotateCcw',
  Settings: 'Settings',
  ShieldCheck: 'ShieldCheck',
  Terminal: 'Terminal',
  Users: 'Users',
  Wrench: 'Wrench',
  XCircle: 'XCircle',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
for (const file of [
  '../components/RepositoryTabsBar',
  '../components/ProjectScreenHeader',
  '../components/settings/EnvironmentsManagementSection',
  '../components/settings/ReleaseNotificationSettingsSection',
  '../components/settings/DeploySettingsEditor',
  '../components/ReleaseDigestResendPanel',
  '../components/ProductionAppCard',
]) {
  vi.doMock(file, () => ({ default: () => null }));
}
vi.mock('../utils/auth', () => ({ isAdminPlus: () => false }));

const HEALTH = {
  state: 'verified',
  url: 'https://shop.example.com/healthz',
  expectedStatus: 200,
  windowSeconds: 300,
  startTimeoutSeconds: 300,
  lastPolledAt: '2026-06-25T12:00:10.000Z',
  lastStatus: 200,
  rollsBack: null,
  cardId: null,
};
const DEPLOYMENT = {
  id: 'dep-1',
  environment: 'production',
  ref: 'sha-1',
  status: 'success',
  trigger: 'auto_rollback',
  updated_at: '2026-06-25 12:00:02',
  health: HEALTH,
};
/** An older deployment than the one the page would choose. */
const FIRST = { ...DEPLOYMENT, id: 'dep-0', environment: 'first-one', trigger: 'push' };
const app: any = { projects: [{ id: 'p1', name: 'Shop' }] };
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
vi.mock('../utils/api', () => ({
  api: {
    getDeployConfig: async () => ({
      environments: [{ name: 'production', steps: [], lastDeployment: DEPLOYMENT }],
    }),
    getProjectBranches: async () => null,
    listDeployments: async () => ({ deployments: [DEPLOYMENT] }),
    getDeployment: async (_project: string, id: string) => {
      if (id === 'dep-gone') throw new Error('not found');
      return { deployment: id === 'dep-0' ? FIRST : DEPLOYMENT, steps: [] };
    },
  },
}));

const { default: DeploymentsScreen } = await import('./DeploymentsScreen');

describe('DeploymentsScreen health check', () => {
  it('shows verified, and a live update to rolled back with its card', async () => {
    const navigation = { navigate: vi.fn() };
    const screen = () => (
      <DeploymentsScreen route={{ params: { projectId: 'p1' } }} navigation={navigation} />
    );
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(screen());
    });
    const text = () => JSON.stringify(tree.toJSON());
    expect(text()).toContain('"verified"');
    expect(text()).toContain('Answered 200 for 5 minutes.');
    expect(text()).toContain('automatic rollback');

    app.lastDeploymentHealthEvent = {
      projectId: 'p1',
      deploymentId: 'dep-1',
      health: { ...HEALTH, state: 'rolled_back', rollbackRef: 'sha-0', cardId: 'card-9' },
    };
    await act(async () => {
      tree.update(screen());
    });
    expect(text()).toContain('"rolled back"');
    expect(text()).toContain('Agent Hub restored sha-0.');
    const link = tree.root.findAll(
      (n: any) =>
        n.type === 'TouchableOpacity' &&
        JSON.stringify(n.props.children?.props?.children) === '"Open the card for this failure"',
    )[0]!;
    link.props.onPress();
    expect(navigation.navigate).toHaveBeenCalledWith('Kanban', {
      projectId: 'p1',
      cardId: 'card-9',
    });
  });
});

describe('DeploymentsScreen opened at a deployment', () => {
  it.each([
    ['dep-0', 'first-one'],
    ['dep-gone', 'production'],
    [undefined, 'production'],
  ])('for %s shows the one of %s', async (deploymentId, environment) => {
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(
        <DeploymentsScreen
          route={{ params: { projectId: 'p1', deploymentId } }}
          navigation={{ navigate: vi.fn() }}
        />,
      );
    });
    const shown = tree.root.findAll(
      (n: any) => n.type === 'Text' && [n.props.children].flat().includes(' / '),
    );
    expect(shown.map((n: any) => n.props.children[0])).toEqual([environment]);
  });
});
