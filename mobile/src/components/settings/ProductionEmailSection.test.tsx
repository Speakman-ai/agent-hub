import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRODUCTION_EMAIL_EXAMPLE_TEXTS,
  productionEmailExample,
} from '../../../../shared/utils/productionEmail.testkit';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({
  getProductionEmail: vi.fn(),
  answerAnnouncement: vi.fn(),
  resumeAnnouncements: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProductionEmailSection } = await import('./ProductionEmailSection');

beforeEach(() => {
  vi.resetAllMocks();
  api.getProductionEmail.mockResolvedValue(productionEmailExample());
});

async function mount(project: any = { id: 'p1', autonomy: {} }) {
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(ProductionEmailSection, { project, revision: 1 }),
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

describe('ProductionEmailSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProductionEmail).not.toHaveBeenCalled();
  });

  it('shows everything the web settings show', async () => {
    const { text } = await mount();
    for (const [id, texts] of PRODUCTION_EMAIL_EXAMPLE_TEXTS) {
      for (const t of texts) expect(text(id), id).toContain(t);
    }
  });

  it('answers an announcement and ends a stop', async () => {
    const { press } = await mount();
    await press('announcement-allow-a1');
    expect(api.answerAnnouncement).toHaveBeenLastCalledWith('p1', 'a1', true);
    await press('announcement-deny-a1');
    expect(api.answerAnnouncement).toHaveBeenLastCalledWith('p1', 'a1', false);
    await press('email-resume');
    expect(api.resumeAnnouncements).toHaveBeenCalledWith('p1');
  });

  it('gives someone who may not answer no working button', async () => {
    api.getProductionEmail.mockResolvedValue({ ...productionEmailExample(), canManage: false });
    const { find, text } = await mount();
    expect(text('email-read-only')).toContain('Only an Admin or Owner');
    for (const id of ['announcement-allow-a1', 'announcement-deny-a1', 'email-resume']) {
      expect(find(id).props.disabled).toBe(true);
    }
  });
});
