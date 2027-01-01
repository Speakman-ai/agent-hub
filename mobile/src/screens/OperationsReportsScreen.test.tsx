import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REPORT,
  REPORTS,
  REPORT_PARTS,
  REPORT_SETTLING,
  REPORT_SHOWN,
} from '@shared/test/operationsReport';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: () => null }));
const app = vi.hoisted(() => ({
  projects: [] as any[],
  setActiveAgentId: vi.fn(),
  setActiveSessionId: vi.fn(),
}));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = vi.hoisted(() => ({
  getOperationsReports: vi.fn(),
  getOperationsReport: vi.fn(),
  saveOperationsReportSchedule: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: OperationsReportsScreen } = await import('./OperationsReportsScreen');
const { REPORT_SETTLING_REFRESH_MS } = await import('@shared/hooks/useOperationsReports');
const { notificationRouteToNavigation, routeInboxNotification } =
  await import('../utils/notificationRouting');

const navigation = { goBack: vi.fn(), navigate: vi.fn(), setParams: vi.fn() };
const shop = { id: 'p1', name: 'Shop', hasLaunch: true, autonomy: { enabled: true } };
async function mount(project: any, reportId?: string) {
  app.projects = [project];
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(OperationsReportsScreen, {
        route: { params: { projectId: project.id, reportId } },
        navigation,
      }),
    );
  });
  const all = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID);
  const read = (n: any): string =>
    typeof n === 'string' ? n : (n?.children ?? []).map(read).join('');
  return { tree, all, text: (testID: string) => read(all(testID)[0]) };
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getOperationsReports.mockResolvedValue(REPORTS);
  api.getOperationsReport.mockResolvedValue(REPORT);
  api.saveOperationsReportSchedule.mockResolvedValue(REPORTS);
});

describe('OperationsReportsScreen', () => {
  it('shows the fields the web page shows', async () => {
    const { text } = await mount(shop, 'r1');
    for (const [id, shown] of Object.entries(REPORT_SHOWN)) expect(text(id)).toBe(shown);
    for (const [id, words] of Object.entries(REPORT_PARTS)) {
      for (const shown of words) expect(text(id)).toContain(shown);
    }
  });

  it('shows the summary and the email problem once they are there, then stops asking', async () => {
    vi.useFakeTimers();
    try {
      api.getOperationsReport.mockResolvedValue(REPORT_SETTLING);
      const { all, text } = await mount(shop, 'r1');
      expect(all('report-period')).toHaveLength(1);
      expect(all('report-summary')).toHaveLength(0);

      api.getOperationsReport.mockResolvedValue(REPORT);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPORT_SETTLING_REFRESH_MS);
      });
      expect(text('report-summary')).toBe('2 cards were finished.');
      expect(all('report-email-note')).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * REPORT_SETTLING_REFRESH_MS);
      });
      expect(api.getOperationsReport).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens what an item is about', async () => {
    const { all } = await mount(shop, 'r1');
    const links = all('report-link');
    act(() => links.forEach((link: any) => link.props.onPress()));
    expect(navigation.navigate.mock.calls.map(([screen]) => screen)).toEqual([
      'Deployments',
      'LaunchRun',
      'Chat',
      'EpicDetail',
    ]);
    expect(app.setActiveSessionId).toHaveBeenCalledWith('s1');
    expect(navigation.navigate).toHaveBeenLastCalledWith('EpicDetail', {
      ...{ projectId: 'p1', project: shop, epicId: 'e1' },
    });
  });

  it('lists the reports and saves the schedule', async () => {
    const { all, text } = await mount(shop);
    expect(text('reports-item')).toContain('3 things waiting for you');
    act(() => all('reports-item')[0].props.onPress());
    expect(navigation.setParams).toHaveBeenCalledWith({ reportId: 'r1' });
    act(() => all('reports-every')[0].props.onPress());
    act(() => all('reports-every-month')[0].props.onPress());
    await act(async () => all('reports-save')[0].props.onPress());
    expect(api.saveOperationsReportSchedule).toHaveBeenCalledWith('p1', {
      ...{ every: 'month', weekday: 1, hour: 8 },
    });
  });

  it.each([undefined, { enabled: false }])(
    'shows and loads nothing while the option is absent or off (%o)',
    async (autonomy) => {
      const { tree } = await mount({ id: 'plain', autonomy });
      expect(tree.toJSON()).toBeNull();
      expect(api.getOperationsReports).not.toHaveBeenCalled();
    },
  );
});

it('opens the report from its inbox item', () => {
  const route = routeInboxNotification({
    ...{ id: 'n', category: 'operations_report', projectId: 'p1' },
    data: { projectId: 'p1', reportId: 'r1' },
  } as never);
  expect(notificationRouteToNavigation(route)).toEqual({
    ...{ screen: 'OperationsReports', params: { projectId: 'p1', reportId: 'r1' } },
  });
});
