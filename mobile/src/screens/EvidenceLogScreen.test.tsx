import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVIDENCE, EVIDENCE_NOW, EVIDENCE_SHOWN } from '@shared/test/securityEvidence';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../components/ProjectScreenHeader', () => ({ default: () => null }));
const app = vi.hoisted(() => ({ projects: [] as any[] }));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const api = vi.hoisted(() => ({
  getEvidenceLog: vi.fn(),
  saveEvidenceRetention: vi.fn(),
  evidenceExportPath: vi.fn(() => '/export'),
}));
vi.mock('../utils/api', () => ({ api }));
const shareArtifact = vi.hoisted(() => vi.fn(async () => 'file:///x'));
vi.mock('../utils/artifactContent', () => ({ shareArtifact }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: EvidenceLogScreen } = await import('./EvidenceLogScreen');

const navigation = { goBack: vi.fn(), navigate: vi.fn() };
async function mount(project: any) {
  app.projects = [project];
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(EvidenceLogScreen, {
        route: { params: { projectId: project.id } },
        navigation,
      }),
    );
  });
  const all = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID);
  const read = (n: any): string =>
    typeof n === 'string' ? n : (n?.children ?? []).map(read).join(' ');
  return { tree, all, read };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(EVIDENCE_NOW);
  api.getEvidenceLog.mockResolvedValue(EVIDENCE);
});
afterEach(() => vi.restoreAllMocks());

describe('EvidenceLogScreen', () => {
  it('shows the fields the web page shows', async () => {
    const { all, read } = await mount({ id: 'p1', name: 'Shop', autonomy: { enabled: true } });
    const entries = all('evidence-entry');
    EVIDENCE_SHOWN.forEach((words, i) => {
      for (const shown of words) expect(read(entries[i])).toContain(shown);
    });
    expect(read(all('evidence-retention-note')[0])).toContain('kept for 1 year');
  });

  it('hands the export to the share sheet', async () => {
    const { all } = await mount({ id: 'p1', name: 'Shop', autonomy: { enabled: true } });
    await act(async () => all('evidence-export-json')[0].props.onPress());
    expect(shareArtifact).toHaveBeenCalledWith(
      'evidence',
      expect.objectContaining({
        ...{ contentPath: '/export', contentType: 'application/json' },
        filename: 'evidence-p1-2026-12-28-to-2027-01-03.json',
      }),
    );
  });

  it('is nothing on a project created without the option', async () => {
    const { tree } = await mount({ id: 'p2', name: 'Ordinary' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getEvidenceLog).not.toHaveBeenCalled();
  });
});
