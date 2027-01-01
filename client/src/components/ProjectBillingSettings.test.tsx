import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_CONNECTION_EXAMPLE_TEXTS,
  BILLING_WALKTHROUGH_TEXTS,
  billingConnectionExample,
} from '../../../shared/utils/billingConnection.testkit';
import {
  BILLING_PLANS_EXAMPLE_TEXTS,
  billingPlansExample,
} from '../../../shared/utils/billingPlans.testkit';

const api = vi.hoisted(() => ({
  getBillingConnection: vi.fn(),
  connectStripe: vi.fn(),
  saveStripeWebhookSecret: vi.fn(),
  disconnectStripe: vi.fn(),
  checkBillingConnection: vi.fn(),
  getBillingPlans: vi.fn(),
  changeBillingPlans: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import ProjectBillingSettings from './ProjectBillingSettings';

const byId = (id: string) => screen.getByTestId(id);
const type = (id: string, value: string) => fireEvent.change(byId(id), { target: { value } });
const empty = () => ({ ...billingConnectionExample(), live: null, sandbox: null, request: null });
const refusal = (body: { error: string; code: string; sharedWith?: unknown }) =>
  Object.assign(new Error(`409: ${body.error}`), { status: 409, body });

beforeEach(() => {
  vi.resetAllMocks();
  api.getBillingConnection.mockResolvedValue(billingConnectionExample());
  api.getBillingPlans.mockResolvedValue(billingPlansExample());
});

async function shown() {
  const view = render(<ProjectBillingSettings project={{ id: 'p1', autonomy: {} }} revision={1} />);
  await screen.findByTestId('project-billing');
  return view;
}
async function fill() {
  api.getBillingConnection.mockResolvedValue(empty());
  const view = await shown();
  fireEvent.click(byId('billing-connect-live'));
  expect(byId('billing-submit-live')).toBeDisabled();
  type('billing-hub-key-live', 'rk_live_h');
  type('billing-app-key-live', 'rk_live_a');
  fireEvent.click(byId('billing-levelsConfirmed-live'));
  fireEvent.click(byId('billing-managedPayments-live'));
  return view;
}
const sent = {
  ...{ hubKey: 'rk_live_h', appKey: 'rk_live_a' },
  ...{ levelsConfirmed: true, managedPayments: true },
};

describe('ProjectBillingSettings', () => {
  it('says that escalations come from Stripe and are not tracked', async () => {
    await shown();
    expect(byId('billing-escalations')).toHaveTextContent(/support email address.*48 hours/);
  });

  it('shows and loads nothing for a project created without the option', async () => {
    const { container } = render(<ProjectBillingSettings project={{ id: 'plain' }} />);
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(api.getBillingConnection).not.toHaveBeenCalled();
  });

  it('shows how both accounts stand', async () => {
    await shown();
    for (const [id, texts] of BILLING_CONNECTION_EXAMPLE_TEXTS) {
      for (const text of texts) expect(byId(id)).toHaveTextContent(text);
    }
  });

  it('walks through Stripe with the permissions of each key', async () => {
    api.getBillingConnection.mockResolvedValue(empty());
    await shown();
    for (const text of BILLING_WALKTHROUGH_TEXTS) {
      expect(byId('billing-steps-live')).toHaveTextContent(text);
    }
    expect(byId('billing-steps-sandbox')).toHaveTextContent('Create sandbox');
  });

  it('takes the keys masked, sends them once and forgets them', async () => {
    const { container } = await fill();
    for (const id of ['hub-key', 'app-key', 'webhook']) {
      expect(byId(`billing-${id}-live`)).toHaveAttribute('type', 'password');
    }
    api.connectStripe.mockResolvedValueOnce({});
    fireEvent.click(byId('billing-submit-live'));
    await waitFor(() => expect(screen.queryByTestId('billing-form-live')).toBeNull());
    expect(api.connectStripe).toHaveBeenCalledWith('p1', 'live', sent);
    fireEvent.click(byId('billing-connect-live'));
    expect(byId('billing-hub-key-live')).toHaveValue('');
    expect(container.innerHTML).not.toContain('rk_live_h');
  });

  it('says why keys were refused, beside the account they were for', async () => {
    await fill();
    const error = 'The Hub key has the permission "Payouts", which it must not have.';
    api.connectStripe.mockRejectedValueOnce(refusal({ error, code: 'stripe_key_refused' }));
    fireEvent.click(byId('billing-submit-live'));
    expect((await screen.findByTestId('billing-problem-live')).textContent).toBe(error);
    expect(screen.queryByTestId('billing-problem-sandbox')).toBeNull();
    expect(screen.queryByTestId('billing-share-live')).toBeNull();
  });

  it('shares an account only after a second, explicit confirmation', async () => {
    await fill();
    const sharedWith = [{ id: 'other', name: 'Other' }];
    api.connectStripe.mockRejectedValueOnce(
      refusal({ error: 'Used by Other.', code: 'stripe_account_shared', sharedWith }),
    );
    fireEvent.click(byId('billing-submit-live'));
    fireEvent.click(await screen.findByTestId('billing-share-live'));
    await waitFor(() =>
      expect(api.connectStripe).toHaveBeenLastCalledWith('p1', 'live', {
        ...sent,
        confirmSharedWith: ['other'],
      }),
    );
  });

  it('asks for the account ID once Stripe did not say it', async () => {
    await fill();
    expect(screen.queryByTestId('billing-account-live')).toBeNull();
    api.connectStripe.mockRejectedValueOnce(
      refusal({ error: 'Enter it.', code: 'stripe_account_unknown' }),
    );
    fireEvent.click(byId('billing-submit-live'));
    await screen.findByTestId('billing-account-live');
    type('billing-account-live', 'acct_1');
    fireEvent.click(byId('billing-submit-live'));
    await waitFor(() =>
      expect(api.connectStripe).toHaveBeenLastCalledWith('p1', 'live', {
        ...sent,
        accountId: 'acct_1',
      }),
    );
  });

  it('checks, stores a signing secret, and asks before it disconnects', async () => {
    await shown();
    fireEvent.click(byId('billing-check'));
    await waitFor(() => expect(api.checkBillingConnection).toHaveBeenCalledWith('p1'));
    await waitFor(() => expect(byId('billing-webhook-only-live')).toBeEnabled());
    type('billing-webhook-only-live', 'whsec_x');
    fireEvent.click(byId('billing-webhook-save-live'));
    await waitFor(() => expect(byId('billing-webhook-only-live')).toHaveValue(''));
    expect(api.saveStripeWebhookSecret).toHaveBeenCalledWith('p1', 'live', 'whsec_x');
    fireEvent.click(byId('billing-disconnect-sandbox'));
    expect(api.disconnectStripe).not.toHaveBeenCalled();
    fireEvent.click(byId('billing-disconnect-confirm-sandbox'));
    await waitFor(() => expect(api.disconnectStripe).toHaveBeenCalledWith('p1', 'sandbox'));
  });

  it('gives someone who may not change it no working button', async () => {
    api.getBillingConnection.mockResolvedValue({ ...billingConnectionExample(), canChange: false });
    api.getBillingPlans.mockResolvedValue({ ...billingPlansExample(), canChange: false });
    await shown();
    await screen.findByTestId('plan-add');
    expect(byId('billing-read-only')).toHaveTextContent('Only an Admin or Owner');
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });
});

describe('plans', () => {
  const TEAM = {
    ...{ name: 'Team', billing: 'month', price: 20, currency: 'usd', trialDays: 14 },
    taxCode: 'txcd_10103001',
    limits: { lowest: 15, highest: 30, step: 5, everyDays: 30 },
  };
  const withPlans = async () => {
    await shown();
    await screen.findByTestId('plan-add');
  };

  it('shows nothing for a project created without the option', async () => {
    render(<ProjectBillingSettings project={{ id: 'plain' }} />);
    await act(async () => {});
    expect(api.getBillingPlans).not.toHaveBeenCalled();
  });

  it('shows prices, limits, Stripe and the app apart, and every change with its reason', async () => {
    await withPlans();
    for (const [id, texts] of BILLING_PLANS_EXAMPLE_TEXTS) {
      for (const text of texts) expect(byId(id)).toHaveTextContent(text);
    }
    expect(screen.queryByTestId('plan-withdraw-c1')).toBeNull();
    fireEvent.click(byId('plan-withdraw-c2'));
    await waitFor(() =>
      expect(api.changeBillingPlans).toHaveBeenCalledWith('p1', {
        ...{ action: 'withdraw', changeId: 'c2' },
      }),
    );
  });

  it('adds a plan with its limits and looks at the connection again', async () => {
    await withPlans();
    fireEvent.click(byId('plan-add'));
    for (const [field, value] of [
      ...[['name', 'Team'] as const, ['price', '20'] as const, ['trialDays', '14'] as const],
      ...[['lowest', '15'] as const, ['highest', '30'] as const, ['step', '5'] as const],
    ]) {
      type(`plan-${field}-new`, value);
    }
    api.changeBillingPlans.mockResolvedValueOnce({});
    fireEvent.click(byId('plan-save-new'));
    await waitFor(() => expect(screen.queryByTestId('plan-form-new')).toBeNull());
    expect(api.changeBillingPlans).toHaveBeenCalledWith('p1', { action: 'save', plan: TEAM });
    expect(api.getBillingConnection).toHaveBeenCalledTimes(2);
  });

  it('sends a usage price to be refused, and shows why beside the form', async () => {
    await withPlans();
    fireEvent.click(byId('plan-add'));
    type('plan-name-new', 'Metered');
    type('plan-billing-new', 'usage');
    const error = 'Usage-based prices are not possible: Stripe Managed Payments does not.';
    api.changeBillingPlans.mockRejectedValueOnce(refusal({ error, code: 'not_supported' }));
    fireEvent.click(byId('plan-save-new'));
    await waitFor(() => expect(byId('plan-problem-new')).toHaveTextContent(error));
    expect(byId('plan-name-new')).toHaveValue('Metered');
  });

  it('looks again once an account was connected', async () => {
    const mode = { ...billingPlansExample(), plans: [], changes: [] };
    api.getBillingPlans.mockResolvedValue({ ...mode, mode: null });
    await fill();
    await waitFor(() => expect(byId('project-plans')).toHaveTextContent('Connect a Stripe'));
    api.getBillingPlans.mockResolvedValue({ ...mode, mode: 'live' });
    api.getBillingConnection.mockResolvedValue(billingConnectionExample());
    api.connectStripe.mockResolvedValueOnce({});
    fireEvent.click(byId('billing-submit-live'));
    await waitFor(() => expect(byId('project-plans')).not.toHaveTextContent('Connect a Stripe'));
  });

  it('sends nothing that is no number', async () => {
    await withPlans();
    fireEvent.click(byId('plan-edit-plan-1'));
    expect(byId('plan-price-plan-1')).toHaveValue('25');
    type('plan-price-plan-1', 'a lot');
    fireEvent.click(byId('plan-save-plan-1'));
    await waitFor(() => expect(byId('plan-problem-plan-1')).toHaveTextContent('as numbers'));
    expect(api.changeBillingPlans).not.toHaveBeenCalled();
  });

  it('asks before a plan goes off sale, and offers nothing to who may not change it', async () => {
    await withPlans();
    fireEvent.click(byId('plan-archive-plan-1'));
    expect(api.changeBillingPlans).not.toHaveBeenCalled();
    api.getBillingPlans.mockResolvedValue({ ...billingPlansExample(), canChange: false });
    await act(async () => void fireEvent.click(byId('plan-archive-confirm-plan-1')));
    expect(api.changeBillingPlans).toHaveBeenCalledWith('p1', {
      ...{ action: 'archive', planId: 'plan-1' },
    });
    await waitFor(() => expect(byId('plan-add')).toBeDisabled());
  });
});
