import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_CONNECTION_EXAMPLE_TEXTS,
  BILLING_WALKTHROUGH_TEXTS,
  billingConnectionExample,
} from '../../../../shared/utils/billingConnection.testkit';
import {
  BILLING_PLANS_EXAMPLE_TEXTS,
  billingPlansExample,
} from '../../../../shared/utils/billingPlans.testkit';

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
  getBillingConnection: vi.fn(),
  connectStripe: vi.fn(),
  saveStripeWebhookSecret: vi.fn(),
  disconnectStripe: vi.fn(),
  checkBillingConnection: vi.fn(),
  getBillingPlans: vi.fn(),
  changeBillingPlans: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProjectBillingSettings } = await import('./ProjectBillingSettings');

const empty = () => ({ ...billingConnectionExample(), live: null, sandbox: null, request: null });

beforeEach(() => {
  vi.resetAllMocks();
  api.getBillingConnection.mockResolvedValue(billingConnectionExample());
  api.getBillingPlans.mockResolvedValue(billingPlansExample());
});

async function mount(project: any = { id: 'p1', autonomy: {} }) {
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(ProjectBillingSettings, { project, revision: 1 }),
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
  const type = (testID: string, value: string) =>
    act(async () => find(testID).props.onChangeText(value));
  return { tree, find, text, press, type };
}

describe('ProjectBillingSettings', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getBillingConnection).not.toHaveBeenCalled();
  });

  it('shows everything the web settings show', async () => {
    const { text } = await mount();
    for (const [id, texts] of BILLING_CONNECTION_EXAMPLE_TEXTS) {
      for (const t of texts) expect(text(id), id).toContain(t);
    }
  });

  it('walks through Stripe, takes the keys masked and forgets them once saved', async () => {
    api.getBillingConnection.mockResolvedValue(empty());
    const { find, text, press, type } = await mount();
    for (const t of BILLING_WALKTHROUGH_TEXTS) expect(text('billing-steps-live')).toContain(t);
    await press('billing-connect-live');
    for (const id of ['hub-key', 'app-key', 'webhook']) {
      expect(find(`billing-${id}-live`).props.secureTextEntry).toBe(true);
    }
    await type('billing-hub-key-live', 'rk_live_h');
    await type('billing-app-key-live', 'rk_live_a');
    await press('billing-levelsConfirmed-live');
    await press('billing-managedPayments-live');
    const sent = {
      ...{ hubKey: 'rk_live_h', appKey: 'rk_live_a' },
      ...{ levelsConfirmed: true, managedPayments: true },
    };
    const body = {
      ...{ error: 'Used by Other.', code: 'stripe_account_shared' },
      sharedWith: [{ id: 'other', name: 'Other' }],
    };
    api.connectStripe.mockRejectedValueOnce(Object.assign(new Error(body.error), { body }));
    await press('billing-submit-live');
    expect(api.connectStripe).toHaveBeenLastCalledWith('p1', 'live', sent);
    expect(text('billing-problem-live')).toContain('Used by Other.');
    await press('billing-share-live');
    expect(api.connectStripe).toHaveBeenLastCalledWith('p1', 'live', {
      ...sent,
      confirmSharedWith: ['other'],
    });
    expect(find('billing-form-live')).toBeUndefined();
    await press('billing-connect-live');
    expect(find('billing-hub-key-live').props.value).toBe('');
  });

  it('asks before it disconnects', async () => {
    const { press } = await mount();
    await press('billing-disconnect-live');
    expect(api.disconnectStripe).not.toHaveBeenCalled();
    await act(async () => alert.mock.calls[0]![2][1].onPress());
    expect(api.disconnectStripe).toHaveBeenCalledWith('p1', 'live');
  });

  it('gives someone who may not change it no working button', async () => {
    api.getBillingConnection.mockResolvedValue({ ...billingConnectionExample(), canChange: false });
    api.getBillingPlans.mockResolvedValue({ ...billingPlansExample(), canChange: false });
    const { tree, text } = await mount();
    expect(text('billing-read-only')).toContain('Only an Admin or Owner');
    for (const b of tree.root.findAll((n: any) => n.type === 'TouchableOpacity')) {
      expect(b.props.disabled).toBe(true);
    }
  });
});

describe('plans', () => {
  it('loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getBillingPlans).not.toHaveBeenCalled();
  });

  it('shows the same plans, limits and changes as the web', async () => {
    const { text } = await mount();
    for (const [id, texts] of BILLING_PLANS_EXAMPLE_TEXTS) {
      for (const part of texts) expect(text(id)).toContain(part);
    }
  });

  it('adds a plan with its limits', async () => {
    const { press, type, find } = await mount();
    await press('plan-add');
    await type('plan-name-new', 'Studio');
    await press('plan-billing-new-year');
    await type('plan-price-new', '120');
    await type('plan-highest-new', '150');
    await press('plan-save-new');
    expect(api.changeBillingPlans).toHaveBeenCalledWith('p1', {
      action: 'save',
      plan: {
        ...{ name: 'Studio', billing: 'year', price: 120, currency: 'usd', trialDays: 0 },
        taxCode: 'txcd_10103001',
        limits: { lowest: null, highest: 150, step: null, everyDays: 30 },
      },
    });
    expect(find('plan-form-new')).toBeUndefined();
  });

  it('asks before a plan goes off sale', async () => {
    const { press } = await mount();
    await press('plan-archive-plan-1');
    expect(api.changeBillingPlans).not.toHaveBeenCalled();
    const [, , buttons] = alert.mock.calls.at(-1)!;
    await act(async () => buttons[1].onPress());
    expect(api.changeBillingPlans).toHaveBeenCalledWith('p1', {
      ...{ action: 'archive', planId: 'plan-1' },
    });
  });
});
