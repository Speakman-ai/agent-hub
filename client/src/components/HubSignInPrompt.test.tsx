import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import HubSignInPrompt from './HubSignInPrompt';
import { api, type RemoteHubWire } from '../utils/api';
import { noteHubAuthFailure, resetHubGatewayStatusesForTest } from '../utils/hubGatewayStatus';
import { resetHubSignInsForTest } from '../utils/hubSignIn';

const HUB = 'https://hub.acme.dev';
const projects = [{ id: 'billing', remoteLink: { gateway: true, hubUrl: HUB } }];

const saved: RemoteHubWire = {
  id: 'h1',
  url: HUB,
  label: 'Acme Hub',
  keyId: 'k',
  keyPrefix: 'ahub_x',
  mintedByUs: true,
  user: null,
  addedAt: '2026-12-09T00:00:00Z',
  lastVerifiedAt: null,
  status: 'signed_out',
  statusMessage: null,
};

beforeEach(() => {
  resetHubSignInsForTest();
  resetHubGatewayStatusesForTest();
  vi.spyOn(api, 'listRemoteHubs').mockResolvedValue({
    available: true,
    hubs: [saved],
    reuseCandidates: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const authFailure = { projectId: 'billing', hub: 'hub.acme.dev', code: 'hub_auth' };

describe('HubSignInPrompt', () => {
  it('shows one prompt for many hub_auth failures and signs in on request', async () => {
    let finish: (v: { hub: RemoteHubWire; replacedKeyRevoke: any }) => void = () => {};
    vi.spyOn(api, 'addRemoteHub').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<HubSignInPrompt projects={projects} />);
    act(() => {
      noteHubAuthFailure(authFailure);
      noteHubAuthFailure(authFailure);
      noteHubAuthFailure(authFailure);
    });
    const dialogs = await screen.findAllByTestId('hub-sign-in-prompt');
    expect(dialogs).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Sign in to Acme Hub' })).toBeInTheDocument();
    expect(api.addRemoteHub).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('hub-sign-in-prompt-start'));
    expect(api.addRemoteHub).toHaveBeenCalledWith({ source: 'login', url: HUB, label: 'Acme Hub' });
    expect(screen.getByTestId('hub-sign-in-prompt')).toHaveAttribute('data-phase', 'signing_in');
    await act(async () => {
      finish({ hub: { ...saved, status: 'ok' }, replacedKeyRevoke: null });
    });
    expect(screen.queryByTestId('hub-sign-in-prompt')).not.toBeInTheDocument();
  });

  it('stays closed after Cancel when more requests fail', async () => {
    render(<HubSignInPrompt projects={projects} />);
    act(() => noteHubAuthFailure(authFailure));
    fireEvent.click(await screen.findByTestId('hub-sign-in-prompt-cancel'));
    expect(screen.queryByTestId('hub-sign-in-prompt')).not.toBeInTheDocument();
    act(() => noteHubAuthFailure(authFailure));
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByTestId('hub-sign-in-prompt')).not.toBeInTheDocument();
  });

  it('opens from a gateway request answered hub_auth', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(authFailure), { status: 422 })),
    );
    render(<HubSignInPrompt projects={projects} />);
    await expect(api.listMyApprovals()).rejects.toMatchObject({ code: 'hub_auth', status: 422 });
    await waitFor(() => expect(screen.getByTestId('hub-sign-in-prompt')).toBeInTheDocument());
    expect(screen.getByTestId('hub-sign-in-prompt')).toHaveAttribute('data-hub', HUB);
  });
});
