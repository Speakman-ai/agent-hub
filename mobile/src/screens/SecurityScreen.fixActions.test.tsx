import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    StyleSheet: { create: (s: any) => s },
    ActivityIndicator: 'ActivityIndicator',
    Alert: { alert: vi.fn() },
    FlatList: ({ ListHeaderComponent }: any) =>
      React.createElement('FlatList', null, ListHeaderComponent),
    ScrollView: 'ScrollView',
    Text: 'Text',
    TouchableOpacity: 'TouchableOpacity',
    View: 'View',
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
vi.mock('../context/SidebarContext', async () => {
  const React = await import('react');
  return { SidebarContext: React.createContext({ openSidebar: () => {} }) };
});
const app = {
  projects: [{ id: 'p', name: 'P', gitHost: 'agenthub' }],
  refreshSecurityOpenCounts: vi.fn(),
};
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = {
  listSecurityFindings: vi.fn(),
  getSecurityScanRuns: vi.fn(),
  startSecurityScan: vi.fn(),
  runSecurityScan: vi.fn(),
  fixAllSecurityFindings: vi.fn(),
};
vi.mock('../utils/api', () => ({ api }));
vi.mock('../components/security/DependencyFindingCard', () => ({ default: 'Dep' }));
vi.mock('../components/security/ScanFindingRow', () => ({ default: 'Row' }));
vi.mock('../components/security/ScanFindingDetailSheet', () => ({ default: 'Sheet' }));
vi.mock('../components/security/SecurityAutomationControls', () => ({ default: 'Automation' }));
vi.mock('../components/security/SecurityRunPanel', () => ({
  AllCategoriesRunSummary: 'Summary',
  CategoryRunHeader: 'RunHeader',
}));
vi.mock('../components/security/SecurityExtras', () => ({
  AiTriageToggle: 'AiTriage',
  AutofixTabToggle: 'AutofixTab',
  ConnectAwsEmptyState: 'ConnectAws',
  SecretsAllowlistNote: 'Allowlist',
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: SecurityScreen } = await import('./SecurityScreen');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const has = (r: ReactTestRenderer, id: string) => r.root.findAllByProps({ testID: id }).length > 0;
const press = (r: ReactTestRenderer, id: string) =>
  act(async () => {
    await r.root.findAllByProps({ testID: id })[0]!.props.onPress();
  });

describe('SecurityScreen fix actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.listSecurityFindings.mockResolvedValue({ findings: [] });
    api.getSecurityScanRuns.mockResolvedValue({
      inProgress: null,
      categories: Object.fromEntries(
        ['dependency', 'secret', 'code', 'iac', 'cloud'].map((c) => [
          c,
          { enabled: true, latest: [] },
        ]),
      ),
      tools: [],
    });
    api.startSecurityScan.mockResolvedValue({ runGroupId: 'g' });
    api.fixAllSecurityFindings.mockResolvedValue({ sessions: [], skipped: [] });
  });

  async function mount() {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = TestRenderer.create(<SecurityScreen route={{ params: { projectId: 'p' } }} />);
    });
    return r;
  }

  it('acts on the open chip and hides on Cloud', async () => {
    const r = await mount();
    await press(r, 'security-autofix');
    expect(api.startSecurityScan).toHaveBeenLastCalledWith(
      'p',
      ['dependency', 'secret', 'code', 'iac'],
      { autoPr: true },
    );

    await press(r, 'security-tab-secret');
    await press(r, 'security-autofix');
    expect(api.startSecurityScan).toHaveBeenLastCalledWith('p', ['secret'], { autoPr: true });
    await press(r, 'security-fixall');
    await press(r, 'security-fixall-high');
    expect(api.fixAllSecurityFindings).toHaveBeenCalledWith('p', {
      minSeverity: 'high',
      categories: ['secret'],
    });
    expect(api.runSecurityScan).not.toHaveBeenCalled();

    await press(r, 'security-tab-cloud');
    expect(has(r, 'security-autofix')).toBe(false);
    expect(has(r, 'security-fixall')).toBe(false);
  });

  it('has a Live site chip only where the server reports the category', async () => {
    expect(has(await mount(), 'security-tab-live_site')).toBe(false);
    api.getSecurityScanRuns.mockResolvedValue({
      ...{ inProgress: null, tools: [] },
      categories: { live_site: { enabled: true, latest: [] } },
    });
    const r = await mount();
    expect(has(r, 'security-tab-live_site')).toBe(true);
    await press(r, 'security-tab-live_site');
    expect(has(r, 'security-fixall')).toBe(false);
    await press(r, 'security-scan-now');
    expect(api.startSecurityScan).toHaveBeenLastCalledWith('p', ['live_site']);
  });
});
