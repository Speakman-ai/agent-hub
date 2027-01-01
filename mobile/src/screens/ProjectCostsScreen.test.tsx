import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_EVENTS,
  BILLING_EVENTS_SECTIONS,
  BILLING_EVENTS_SHOWN_TEXT,
} from '@shared/test/billingEvents';
import { COSTS, COSTS_SECTIONS, COSTS_SHOWN, COSTS_WITH_CREDIT } from '@shared/test/projectCosts';
import {
  NO_ACCOUNT,
  REVENUE,
  REVENUE_SECTIONS,
  REVENUE_SHOWN,
  UNREAD,
} from '@shared/test/projectRevenue';

process.env.NODE_ENV = 'development';

const openURL = vi.hoisted(() => vi.fn(async () => true));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Linking: { openURL },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: 'ProjectScreenHeader' }));
const app = vi.hoisted(() => ({ projects: [] as any[] }));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = vi.hoisted(() => ({
  getProjectCosts: vi.fn(),
  getProjectRevenue: vi.fn(),
  getBillingEvents: vi.fn(),
  saveBillingLevels: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProjectCostsScreen } = await import('./ProjectCostsScreen');

const navigation = { goBack: vi.fn(), navigate: vi.fn() };
async function mount(project: any) {
  app.projects = [project];
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(ProjectCostsScreen, {
        route: { params: { projectId: project.id } },
        navigation,
      }),
    );
  });
  const all = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID);
  const read = (n: any): string =>
    typeof n === 'string' ? n : (n?.children ?? []).map(read).join('');
  return { tree, all, read, text: (testID: string) => read(all(testID)[0]) };
}

beforeEach(() => {
  api.getProjectCosts.mockReset().mockResolvedValue(COSTS);
  api.getProjectRevenue.mockReset().mockResolvedValue(NO_ACCOUNT);
  api.getBillingEvents.mockReset().mockResolvedValue({ ...BILLING_EVENTS, connected: false });
  api.saveBillingLevels.mockReset().mockResolvedValue({});
});

describe('ProjectCostsScreen', () => {
  it('shows the figures the web page shows', async () => {
    const shop = { id: 'p1', autonomy: { enabled: true } };
    const { all, text } = await mount(shop);
    for (const [id, shown] of Object.entries(COSTS_SHOWN)) expect(text(id)).toBe(shown);
    for (const [id, words] of Object.entries(COSTS_SECTIONS)) {
      for (const shown of words) expect(text(id)).toContain(shown);
    }
    expect(all('costs-day')).toHaveLength(2);
    expect(all('costs-day-credits')).toHaveLength(0);
    act(() => all('costs-cap-settings')[0].props.onPress());
    expect(navigation.navigate).toHaveBeenCalledWith('ProjectSettings', {
      projectId: 'p1',
      project: shop,
    });
  });

  const title = (tree: any) => tree.root.findByType('ProjectScreenHeader').props.title;

  it('shows the income the web page shows', async () => {
    api.getProjectRevenue.mockResolvedValue(REVENUE);
    const { tree, text } = await mount({ id: 'p1', autonomy: { enabled: true } });
    expect(title(tree)).toBe('Costs and revenue');
    for (const [id, shown] of Object.entries(REVENUE_SHOWN)) expect(text(id), id).toBe(shown);
    for (const [id, words] of Object.entries(REVENUE_SECTIONS)) {
      for (const shown of words) expect(text(id)).toContain(shown);
    }
  });

  it('shows cost only without a Stripe account', async () => {
    const { tree, text } = await mount({ id: 'p1', autonomy: { enabled: true } });
    expect(api.getProjectRevenue).toHaveBeenCalledWith('p1');
    expect(title(tree)).toBe('Costs');
    expect(text('project-costs-page')).not.toMatch(/revenue|income/i);
  });

  it('says why income is unknown instead of showing zero', async () => {
    api.getProjectRevenue.mockResolvedValue(UNREAD);
    const { all, text } = await mount({ id: 'p1', autonomy: { enabled: true } });
    expect(text('revenue-problem')).toBe(UNREAD.problem);
    expect(text('revenue-compare-net')).toBe('Not readable');
    expect(all('revenue-subscriptions')).toHaveLength(0);
  });

  it('lists the billing events the web page lists', async () => {
    api.getBillingEvents.mockResolvedValue(BILLING_EVENTS);
    const { all, read, text } = await mount({ id: 'p1', autonomy: { enabled: true } });
    const shown = all('billing-event');
    expect(shown).toHaveLength(3);
    BILLING_EVENTS_SHOWN_TEXT.forEach((words, i) => {
      for (const word of words) expect(read(shown[i])).toContain(word);
    });
    for (const [id, words] of Object.entries(BILLING_EVENTS_SECTIONS)) {
      for (const word of words) expect(text(id)).toContain(word);
    }
    shown[1].findByType('TouchableOpacity').props.onPress();
    expect(openURL).toHaveBeenCalledWith(BILLING_EVENTS.events[1]!.link);
  });

  it('saves both levels', async () => {
    api.getBillingEvents.mockResolvedValue(BILLING_EVENTS);
    const { all } = await mount({ id: 'p1', autonomy: { enabled: true } });
    act(() => all('billing-level-refund_rate')[0].props.onChangeText('5'));
    await act(async () => all('billing-levels-save')[0].props.onPress());
    expect(api.saveBillingLevels).toHaveBeenCalledWith('p1', {
      dispute_rate: 0.75,
      refund_rate: 5,
    });
  });

  it('draws a credit below the line', async () => {
    api.getProjectCosts.mockResolvedValue(COSTS_WITH_CREDIT);
    const { all, text } = await mount({ id: 'p1', autonomy: { enabled: true } });
    expect(text('costs-days')).toContain('Below the line: credits and refunds.');
    expect(all('costs-day-credits')[0].children[1].props.style.height).toBe('100%');
  });

  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProjectCosts).not.toHaveBeenCalled();
    expect(api.getProjectRevenue).not.toHaveBeenCalled();
    expect(api.getBillingEvents).not.toHaveBeenCalled();
  });
});
