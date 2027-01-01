import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCES, SOURCES_SHOWN, SOURCES_UNKNOWN } from '@shared/test/projectAcquisition';
import { SOURCES_COPY, sourcePeriod } from '@shared/utils/projectAcquisition';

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
const app = vi.hoisted(() => ({ projects: [] as any[] }));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = vi.hoisted(() => ({ getProjectAcquisition: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProjectSourcesScreen } = await import('./ProjectSourcesScreen');

const navigation = { goBack: vi.fn(), navigate: vi.fn() };
async function mount(project: any) {
  app.projects = [project];
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(ProjectSourcesScreen, {
        route: { params: { projectId: project.id } },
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

const shop = { id: 'p1', autonomy: { enabled: true } };
beforeEach(() => {
  api.getProjectAcquisition.mockReset().mockResolvedValue(SOURCES);
});

describe('ProjectSourcesScreen', () => {
  /** The cells of each row of a table. The name is the first text of its cell. */
  const rows = (root: any): string[][] => {
    const texts = (n: any): string[] =>
      typeof n === 'string' ? [n] : (n?.children ?? []).flatMap(texts);
    return root
      .findAll(
        (n: any) => n.type === 'View' && ['sources-row', 'sources-total'].includes(n.props.testID),
      )
      .map(texts)
      .map((all: string[]) => [all[0], ...all.slice(-3)]);
  };

  it('shows the figures the web page shows', async () => {
    const { all, text } = await mount(shop);
    for (const [part, shown] of Object.entries(SOURCES_SHOWN)) {
      expect(rows(all(part)[0])).toEqual(shown);
    }
    expect(text('sources-status')).toBe(
      'Counted until 2026-12-28 10:05 UTC. Sign-up page: /sign-up',
    );
    expect(text('sources-landing')).toContain('Other pages1');
    for (const note of SOURCES_COPY.about) expect(text('sources-about')).toContain(note);
  });

  it('asks for the last 30 days, and for another period when chosen', async () => {
    const { tree } = await mount(shop);
    expect(api.getProjectAcquisition).toHaveBeenLastCalledWith('p1', sourcePeriod(30));
    const button = tree.root.findAll(
      (n: any) => n.type === 'TouchableOpacity' && n.props.accessibilityState?.selected === false,
    )[0];
    await act(async () => button.props.onPress());
    expect(api.getProjectAcquisition).toHaveBeenLastCalledWith('p1', sourcePeriod(7));
  });

  it('says unknown, not zero, without a sign-up page', async () => {
    api.getProjectAcquisition.mockResolvedValue(SOURCES_UNKNOWN);
    const { all, text } = await mount(shop);
    expect(rows(all('sources-period')[0])[0]).toEqual(['Direct', '2', 'Unknown', 'Unknown']);
    expect(text('sources-status')).toContain('No feature is marked.');
  });

  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProjectAcquisition).not.toHaveBeenCalled();
  });
});
