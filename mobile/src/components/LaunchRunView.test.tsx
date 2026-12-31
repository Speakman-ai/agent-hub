import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTONOMY_SPEND,
  AUTONOMY_STATE,
  LAUNCH_LIVE,
  PLAN_APPROVAL,
  launchAt,
} from '@shared/test/launchRun';

process.env.NODE_ENV = 'development';

const openURL = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Linking: { openURL },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('./ProjectScreenHeader', () => ({ default: () => null }));
const app = vi.hoisted(() => ({
  projects: [] as any[],
  refreshProjects: vi.fn(),
  setActiveAgentId: vi.fn(),
  setActiveSessionId: vi.fn(),
}));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = vi.hoisted(() => ({
  getLaunchRun: vi.fn(),
  retryLaunchRun: vi.fn(),
  getApproval: vi.fn(),
  answerApproval: vi.fn(),
  getProjectAutonomy: vi.fn(),
  pauseProject: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: LaunchRunScreen } = await import('../screens/LaunchRunScreen');
const { launchRunEvents } = await import('../utils/launchRunEvents');

const navigation = { goBack: vi.fn(), navigate: vi.fn() };
const SHOP = { id: 'p1', name: 'Shop', autonomy: { enabled: true }, hasLaunch: true };

async function mount(project: any = SHOP) {
  app.projects = [project];
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(LaunchRunScreen, {
        route: { params: { projectId: project.id } },
        navigation,
      }),
    );
  });
  const all = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID);
  const read = (n: any): string =>
    typeof n === 'string' ? n : (n?.children ?? []).map(read).join(' ');
  return {
    tree,
    all,
    text: (testID: string) => read(all(testID)[0]),
    press: (testID: string) => act(async () => all(testID)[0].props.onPress()),
  };
}
const announce = (projectId = 'p1') =>
  act(async () => launchRunEvents.emit({ type: 'launch_run_updated', projectId }));

beforeEach(() => {
  vi.clearAllMocks();
  api.getLaunchRun.mockResolvedValue(launchAt('plan', { wait: 'planning' }));
  api.getApproval.mockResolvedValue(PLAN_APPROVAL);
  api.answerApproval.mockResolvedValue({ approval: PLAN_APPROVAL, ruleId: null });
  api.getProjectAutonomy.mockResolvedValue(AUTONOMY_STATE);
});

describe('the launch of a project', () => {
  it('is not there, and nothing is asked for, on a project without one', async () => {
    const { tree } = await mount({ id: 'plain', name: 'Plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getLaunchRun).not.toHaveBeenCalled();
    expect(api.getProjectAutonomy).not.toHaveBeenCalled();
  });

  it('shows the steps, spend and Pause, and follows its events', async () => {
    const { text, all, press } = await mount();
    expect(text('launch-step-plan')).toContain('In progress');
    expect(text('launch-step-verify')).toContain('Not started');
    for (const line of AUTONOMY_SPEND) expect(text('launch-spend')).toContain(line);
    expect(all('launch-retry')).toHaveLength(0);
    api.getLaunchRun.mockResolvedValue(launchAt('first_phase', { wait: 'epic_building' }));
    await announce('other');
    expect(text('launch-step-plan')).toContain('In progress');
    await announce();
    expect(text('launch-step-plan')).toContain('Done');
    await press('autonomy-bar-pause');
    expect(api.pauseProject).toHaveBeenCalled();
  });

  it('answers the approval of the plan', async () => {
    api.getLaunchRun.mockResolvedValue(
      launchAt('approve_plan', { wait: 'plan_approval', approvalId: PLAN_APPROVAL.id }),
    );
    const { text, all, press } = await mount();
    expect(text('launch-approval')).toContain('start epic First version');
    api.getLaunchRun.mockResolvedValue(launchAt('approve_plan', { wait: 'plan_approval' }));
    await press('launch-approval-allow_once');
    expect(api.answerApproval).toHaveBeenCalledWith(PLAN_APPROVAL.id, 'allow_once');
    expect(all('launch-approval')).toHaveLength(0);
    expect(text('launch-answered')).toContain('Allowed once.');
  });

  it('names who has to answer a request that went to someone else', async () => {
    api.getApproval.mockRejectedValue(Object.assign(new Error('no'), { status: 404 }));
    api.getLaunchRun.mockResolvedValue(
      launchAt('deploy', { wait: 'deploy_approval', approvalId: 'x' }),
    );
    const { text, all } = await mount();
    expect(text('launch-waiting-for')).toBe('Ada has to act.');
    expect(all('launch-approval')).toHaveLength(0);
  });

  it('shows why a step failed, and retries it', async () => {
    api.getLaunchRun.mockResolvedValue(
      launchAt('plan', { fail: 'plan_asked', detail: 'Which colour?' }),
    );
    const { text, all, press } = await mount();
    expect(text('launch-step-plan')).toMatch(/Failed.*asked a person something.*Which colour\?/);
    api.getLaunchRun.mockResolvedValue(launchAt('plan', { wait: 'planning' }));
    await press('launch-retry');
    expect(api.retryLaunchRun).toHaveBeenCalledWith('p1');
    expect(all('launch-retry')).toHaveLength(0);
  });

  it('opens the live app, the epic, the session and the deployment', async () => {
    api.getLaunchRun.mockResolvedValue(LAUNCH_LIVE);
    api.getSession.mockResolvedValue({ id: 'plan-session', agent_id: 'p1-dev' });
    const { press } = await mount();
    await press('launch-live');
    expect(openURL).toHaveBeenCalledWith(LAUNCH_LIVE.liveUrl);
    await press('launch-link-build-epic');
    expect(navigation.navigate).toHaveBeenLastCalledWith(
      'EpicDetail',
      expect.objectContaining({ projectId: 'p1', epicId: 'epic-1' }),
    );
    await press('launch-link-deploy-deployment');
    expect(navigation.navigate).toHaveBeenLastCalledWith(
      'Deployments',
      expect.objectContaining({ projectId: 'p1', deploymentId: 'deploy-1' }),
    );
    await press('launch-link-plan-session');
    expect(app.setActiveAgentId).toHaveBeenCalledWith('p1-dev');
    expect(app.setActiveSessionId).toHaveBeenCalledWith('plan-session');
    expect(navigation.navigate).toHaveBeenLastCalledWith('Chat');
  });
});
