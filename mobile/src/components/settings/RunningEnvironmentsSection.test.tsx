import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunningEnvironmentWire } from '../../../../shared/utils/runningEnvironments';

// Vitest inherits NODE_ENV=production in Agent Hub's test runner. Load the
// development React renderer explicitly so hooks flush interactively.
process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}
const { alert, appState, api, app } = vi.hoisted(() => ({
  alert: vi.fn(),
  appState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  api: {
    getRunningEnvironments: vi.fn(),
    stopRunningEnvironment: vi.fn(),
    stopAllQaEnvironments: vi.fn(),
  },
  app: { setActiveAgentId: vi.fn(), setActiveSessionId: vi.fn() },
}));
vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  Alert: { alert },
  AppState: appState,
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('../../utils/api', () => ({ api }));
vi.mock('../../context/AppContext', () => ({ useApp: () => app }));

const { default: RunningEnvironmentsSection } = await import('./RunningEnvironmentsSection');

const NOW = 1_800_000_000_000;
const env = (over: Partial<RunningEnvironmentWire> = {}): RunningEnvironmentWire => ({
  kind: 'qa',
  id: 'q1',
  project: { state: 'known', id: 'shop', name: 'Shop' },
  purpose: 'finalize',
  runId: 'run-12345',
  session: { id: 's1', agentId: 'dev' },
  prNumber: null,
  commit: 'abc1234',
  runsOn: 'hub',
  runner: null,
  status: 'ready',
  waitingReason: null,
  createdAt: NOW - 300_000,
  deadlineAt: null,
  cleanup: null,
  canStop: true,
  ...over,
});
const pr = env({ kind: 'pr', id: 'p1', runId: null, session: null, prNumber: 12 });
const answer = (environments: RunningEnvironmentWire[]) => ({
  organization: 'Acme',
  now: NOW,
  environments,
  qaSlots: { used: 2, perHub: 20, perProject: 5 },
  sweep: {
    removed24h: 2,
    removed7d: 9,
    entries: [
      {
        outcome: 'failed',
        kind: 'local',
        owner: null,
        reason: 'it is past its time limit',
        error: null,
        attempts: 3,
        at: NOW,
      },
    ],
  },
});
const navigation = { navigate: vi.fn(), isFocused: vi.fn(() => true), addListener: () => () => {} };

let r: any;
async function render(environments: RunningEnvironmentWire[]) {
  api.getRunningEnvironments.mockResolvedValue(answer(environments));
  await act(async () => {
    r = TestRenderer.create(<RunningEnvironmentsSection navigation={navigation} />);
  });
}
const text = () =>
  r.root
    .findAll((n: any) => n.type === 'Text')
    .map((n: any) => n.children.join(''))
    .join('\n');
const press = (testID: string) => act(async () => r.root.findByProps({ testID }).props.onPress());
/** Press the confirming button of the last alert. */
const confirm = () => act(async () => alert.mock.calls.at(-1)![2][1].onPress());

beforeEach(() => {
  vi.clearAllMocks();
  navigation.isFocused.mockReturnValue(true);
});
afterEach(async () => {
  await act(async () => r.unmount());
  vi.useRealTimers();
});

describe('RunningEnvironmentsSection (mobile)', () => {
  it('shows the same words as web: state, sweep counts, and an empty list', async () => {
    await render([
      env({
        status: 'stopped',
        cleanup: { attempts: 4, since: 0, nextAt: null, error: 'docker is down', stuck: true },
      }),
    ]);
    expect(text()).toContain('Cleanup failed 4 times, retrying');
    expect(text()).toContain('docker is down');
    expect(text()).toContain('2 removed in the last 24 hours, 9 in the last 7 days');
    expect(text()).toContain('Could not be removed, tried 3 times');
    expect(r.root.findAllByProps({ testID: 'stop-all-qa' })).toHaveLength(0);
    await act(async () => r.unmount());
    await render([]);
    expect(text()).toContain('Nothing is running.');
  });

  it('stops one and all QA environments, each after a confirm', async () => {
    await render([env(), pr]);
    await press('environment-stop-p1');
    expect(alert.mock.calls[0]![1]).toContain('preview link');
    expect(api.stopRunningEnvironment).not.toHaveBeenCalled();
    await confirm();
    expect(api.stopRunningEnvironment).toHaveBeenCalledWith('pr', 'p1');
    await press('stop-all-qa');
    await confirm();
    expect(api.stopAllQaEnvironments).toHaveBeenCalledTimes(1);
    expect(api.getRunningEnvironments).toHaveBeenCalledTimes(3);
  });

  it('opens the session of the Finalize run, or the pull request', async () => {
    await render([env(), pr]);
    await press('environment-open-q1');
    expect(app.setActiveSessionId).toHaveBeenCalledWith('s1');
    expect(navigation.navigate).toHaveBeenLastCalledWith('Chat');
    await press('environment-open-p1');
    expect(navigation.navigate).toHaveBeenLastCalledWith('PullRequests', {
      projectId: 'shop',
      prNumber: 12,
    });
  });

  it('refreshes by itself only while it is on screen', async () => {
    vi.useFakeTimers();
    await render([]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
    expect(api.getRunningEnvironments).toHaveBeenCalledTimes(2);
    navigation.isFocused.mockReturnValue(false);
    await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
    expect(api.getRunningEnvironments).toHaveBeenCalledTimes(2);
  });
});
