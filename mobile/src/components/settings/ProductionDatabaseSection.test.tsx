import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRODUCTION_DATABASE_EXAMPLE_FIELDS,
  productionDatabaseExample,
} from '../../../../shared/utils/productionDatabase.testkit';

process.env.NODE_ENV = 'development';

const alert = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
  Alert: { alert },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({
  getProductionDatabase: vi.fn(),
  restoreProductionDatabase: vi.fn(),
  switchProductionDatabase: vi.fn(),
  deleteProductionDatabase: vi.fn(),
  changeProductionDatabasePassword: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProductionDatabaseSection } = await import('./ProductionDatabaseSection');

/** Press this button of the next question. */
const answer = (label: string) =>
  alert.mockImplementationOnce((_title, _text, buttons) =>
    buttons.find((b: any) => b.text === label).onPress(),
  );

beforeEach(() => vi.resetAllMocks());

async function mount(over = {}, project: any = { id: 'p1', autonomy: { enabled: true } }) {
  api.getProductionDatabase.mockResolvedValue(productionDatabaseExample(over));
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(React.createElement(ProductionDatabaseSection, { project }));
  });
  const find = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID)[0];
  const text = (testID: string) => {
    const read = (n: any): string =>
      typeof n === 'string' ? n : (n?.children ?? []).map(read).join('');
    return read(find(testID));
  };
  const press = (testID: string) => act(async () => find(testID).props.onPress());
  const buttons = () => tree.root.findAll((n: any) => n.type === 'TouchableOpacity');
  return { tree, find, text, press, buttons };
}

describe('ProductionDatabaseSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({}, { id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProductionDatabase).not.toHaveBeenCalled();
  });

  it('shows the same fields, restores and databases as the web section', async () => {
    const { text, find } = await mount();
    for (const [key, shown] of Object.entries(PRODUCTION_DATABASE_EXAMPLE_FIELDS)) {
      expect(text(`database-${key}`)).toContain(shown);
    }
    expect(text('database-restore-r1')).toContain('2026-12-28 12:30:00 UTC: Done');
    expect(text('database-copy-d1')).toContain('Used by the app.');
    expect(find('database-use-d1')).toBeUndefined();
  });

  it('restores to the typed time, and only after asking', async () => {
    const { find, press } = await mount();
    await act(async () => find('database-restore-time').props.onChangeText('2026-12-29 08:15:30'));
    answer('Cancel');
    await press('database-restore');
    expect(api.restoreProductionDatabase).not.toHaveBeenCalled();
    answer('Continue');
    await press('database-restore');
    expect(api.restoreProductionDatabase).toHaveBeenCalledWith('p1', '2026-12-29T08:15:30.000Z');
  });

  it('switches, deletes and changes the password', async () => {
    const { press } = await mount();
    for (const button of ['use-d2', 'delete-d2', 'change-password']) {
      answer('Continue');
      await press(`database-${button}`);
    }
    expect(api.switchProductionDatabase).toHaveBeenCalledWith('p1', 'd2');
    expect(api.deleteProductionDatabase).toHaveBeenCalledWith('p1', 'd2');
    expect(api.changeProductionDatabasePassword).toHaveBeenCalledWith('p1');
  });

  it('is read only for someone below Admin', async () => {
    const { buttons, find } = await mount({ canManage: false });
    expect(buttons().every((b: any) => b.props.disabled)).toBe(true);
    expect(find('database-restore-time').props.editable).toBe(false);
    expect(find('database-read-only')).toBeDefined();
  });
});
