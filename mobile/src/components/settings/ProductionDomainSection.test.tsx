import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRODUCTION_DOMAIN_EXAMPLE_TEXTS,
  productionDomainExample,
} from '../../../../shared/utils/productionDomain.testkit';

process.env.NODE_ENV = 'development';

const alert = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
  Alert: { alert },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  Linking: { openURL: vi.fn() },
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({
  getProductionDomain: vi.fn(),
  setProductionDomain: vi.fn(),
  removeProductionDomain: vi.fn(),
  checkProductionDomain: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProductionDomainSection } = await import('./ProductionDomainSection');

beforeEach(() => {
  vi.resetAllMocks();
  api.getProductionDomain.mockResolvedValue(productionDomainExample());
});

async function mount(project: any = { id: 'p1', autonomy: {} }) {
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(ProductionDomainSection, { project, revision: 1 }),
    );
  });
  const find = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID)[0];
  const text = (testID: string) => {
    const read = (n: any): string =>
      typeof n === 'string' ? n : (n?.children ?? []).map(read).join('');
    return read(find(testID));
  };
  const press = (testID: string) => act(async () => find(testID).props.onPress());
  return { tree, find, text, press };
}

describe('ProductionDomainSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProductionDomain).not.toHaveBeenCalled();
  });

  it('shows everything the web settings show', async () => {
    const { text } = await mount();
    for (const [id, texts] of PRODUCTION_DOMAIN_EXAMPLE_TEXTS) {
      for (const t of texts) expect(text(id), id).toContain(t);
    }
  });

  it('changes, checks and removes a domain, and asks before it removes one', async () => {
    const { find, press } = await mount();
    await act(async () => find('domain-input').props.onChangeText('example.net'));
    await press('domain-save');
    expect(api.setProductionDomain).toHaveBeenLastCalledWith('p1', 'example.net');
    expect(find('domain-input').props.value).toBe('');
    await press('domain-check-example.com');
    expect(api.checkProductionDomain).toHaveBeenCalledWith('p1');
    await press('domain-check-example.org');
    expect(api.setProductionDomain).toHaveBeenLastCalledWith('p1', 'example.org');
    await press('domain-remove-example.com');
    expect(api.removeProductionDomain).not.toHaveBeenCalled();
    await act(async () => alert.mock.calls[0]![2][1].onPress());
    expect(api.removeProductionDomain).toHaveBeenCalledWith('p1', 'example.com');
  });

  it('gives someone who may not change it no working button', async () => {
    api.getProductionDomain.mockResolvedValue({ ...productionDomainExample(), canChange: false });
    const { find, text } = await mount();
    expect(text('domain-read-only')).toContain('Only an Admin or Owner');
    for (const id of ['domain-save', 'domain-check-example.com', 'domain-remove-example.com']) {
      expect(find(id).props.disabled).toBe(true);
    }
    expect(find('domain-input').props.editable).toBe(false);
  });
});
