import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  productOwnerSettings,
  type ProductOwnerWire,
  type ProductRunWire,
} from '@shared/utils/productOwner';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({ getProductOwner: vi.fn(), updateProject: vi.fn() }));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProductOwnerSection } = await import('./ProductOwnerSection');

const run: ProductRunWire = {
  ...{ id: 'r1', trigger: 'schedule', state: 'started', sessionId: 's1' },
  ...{ epicId: 'e1', epicName: 'Search', reason: null, approvalId: null, result: null },
  leftOut: [],
  case: {
    ...{ goal: 'Find a tool', measureId: 'loans', measureName: 'Loans', direction: 'up' },
    ...{ why: 'People ask for it.', alternatives: 'A map.', notDoing: 'No map.' },
    ...{ boundary: 'No shop.', leftOut: [], reviews: [] },
  },
  ...{ createdAt: '2026-12-31T10:00:00.000Z', epicStartedAt: null },
  ...{ epicShippedAt: null, endedAt: null },
};
let server: ProductOwnerWire;

beforeEach(() => {
  vi.clearAllMocks();
  server = {
    ...{ projectId: 'p1', settings: productOwnerSettings(null), canChange: true },
    ...{ hold: null, nextLookAt: null, runs: [run] },
  };
  api.getProductOwner.mockImplementation(async () => structuredClone(server));
  api.updateProject.mockResolvedValue({});
});

async function mount(project: { id: string; autonomy?: unknown }) {
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(<ProductOwnerSection project={project} />);
  });
  const find = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID)[0];
  return { tree, find, json: () => JSON.stringify(tree.toJSON()) };
}

describe('ProductOwnerSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProductOwner).not.toHaveBeenCalled();
  });

  it('shows what a run that builds nothing left broken, and why', async () => {
    const leftOut = [{ id: 'card-7', reason: 'A test page.' }];
    server.runs = [{ ...run, state: 'nothing_to_do', case: null, epicName: null, leftOut }];
    const { find, json } = await mount({ id: 'p1', autonomy: {} });
    await act(async () => find('product-run-toggle').props.onPress());
    expect(json()).toContain('card-7: A test page.');
  });

  it('opens the written case and saves a changed bound', async () => {
    const { find, json } = await mount({ id: 'p1', autonomy: {} });
    expect(json()).not.toContain('People ask for it.');
    await act(async () => find('product-run-toggle').props.onPress());
    expect(json()).toContain('People ask for it.');
    await act(async () => find('product-owner-maxEpicsPerWeek').props.onChangeText('2'));
    await act(async () => find('product-owner-save').props.onPress());
    expect(api.updateProject).toHaveBeenCalledWith('p1', {
      autonomy: { productOwner: { maxEpicsPerWeek: 2 } },
    });
  });
});
