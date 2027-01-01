import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BILLING_CONNECTION_EXAMPLE_TEXTS,
  BILLING_WALKTHROUGH_TEXTS,
  billingConnectionExample,
} from '../../../shared/utils/billingConnection.testkit';

const api = vi.hoisted(() => ({
  getBillingConnection: vi.fn(),
  connectStripe: vi.fn(),
  saveStripeWebhookSecret: vi.fn(),
  disconnectStripe: vi.fn(),
  checkBillingConnection: vi.fn(),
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
    await shown();
    expect(byId('billing-read-only')).toHaveTextContent('Only an Admin or Owner');
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });
});
