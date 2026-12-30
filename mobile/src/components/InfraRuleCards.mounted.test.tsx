import { afterEach, expect, it, vi } from 'vitest';
import { signalSettings } from '@shared/utils/signals';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
const state = vi.hoisted(() => ({ projects: [] as unknown[] }));
vi.mock('../context/AppContext', () => ({ useApp: () => state }));
const api = vi.hoisted(() => ({ listInfraAlertRules: vi.fn(), updateInfraAlertRule: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: InfraRuleCards } = await import('./InfraRuleCards');
process.env.NODE_ENV = originalNodeEnv;

const rule = {
  id: 'r1',
  name: 'CPU high',
  severity: 'critical',
  metricName: 'CPUUtilization',
  stat: 'Average',
  comparisonOperator: 'GreaterThanThreshold',
  threshold: 90,
  evaluationPeriods: 2,
  datapointsToAlarm: null,
  periodS: 60,
  enabled: true,
  fileCard: false,
  cardSeverity: 'info',
};

let mounted: any = null;
afterEach(() => {
  act(() => mounted?.unmount());
  mounted = null;
});

async function show(fileCards: boolean) {
  const settings = signalSettings(null);
  settings.sources.infraAlerts.fileCards = fileCards;
  state.projects = [{ id: 'p1', signals: settings }];
  api.listInfraAlertRules.mockResolvedValue({ rules: [rule] });
  await act(async () => {
    mounted = TestRenderer.create(<InfraRuleCards projectId="p1" />);
  });
  const byId = (testID: string) => mounted.root.findAllByProps({ testID });
  return { byId, toggle: () => byId('infra-rule-card-switch-r1')[0].props };
}

it('turns the switch of a rule on', async () => {
  const { byId, toggle } = await show(true);
  expect(byId('infra-rule-cards-off')).toHaveLength(0);
  api.updateInfraAlertRule.mockResolvedValue({ ...rule, fileCard: true });
  await act(async () => toggle().onPress());
  expect(api.updateInfraAlertRule).toHaveBeenCalledWith('p1', 'r1', { fileCard: true });
  expect(toggle().accessibilityState).toEqual({ checked: true, disabled: false });
  expect(byId('infra-rule-card-severity-critical-r1')).not.toHaveLength(0);
});

it('disables the switch and says why while the project files no cards', async () => {
  const { byId, toggle } = await show(false);
  expect(byId('infra-rule-cards-off')).not.toHaveLength(0);
  expect(toggle().disabled).toBe(true);
});
