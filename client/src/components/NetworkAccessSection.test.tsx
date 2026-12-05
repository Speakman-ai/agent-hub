import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    getLocalNetwork: vi.fn(),
    updateLocalNetwork: vi.fn(),
    regeneratePairingToken: vi.fn(),
  },
}));

import { api } from '../utils/api';
import NetworkAccessSection from './NetworkAccessSection';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

function status(overrides: Record<string, unknown> = {}) {
  return {
    networkAccess: false,
    boundHost: '127.0.0.1',
    port: 3051,
    restartRequired: false,
    pairingTokenSet: false,
    pairingTokenCreatedAt: null,
    upgradeNoticePending: false,
    addresses: [],
    ...overrides,
  };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});
afterEach(cleanup);

describe('NetworkAccessSection', () => {
  it('turns network access on and asks for a restart', async () => {
    mocked.getLocalNetwork.mockResolvedValue(status());
    mocked.updateLocalNetwork.mockResolvedValue(
      status({ networkAccess: true, restartRequired: true, addresses: ['http://10.0.0.5:3051'] }),
    );
    render(<NetworkAccessSection />);
    fireEvent.click(await screen.findByLabelText('Allow network access'));
    expect(mocked.updateLocalNetwork).toHaveBeenCalledWith({ networkAccess: true });
    expect(await screen.findByText('Restart Agent Hub to apply this change.')).toBeTruthy();
    expect(screen.getByText('http://10.0.0.5:3051')).toBeTruthy();
  });

  it('shows a generated token once with a copy button', async () => {
    mocked.getLocalNetwork.mockResolvedValue(status({ networkAccess: true }));
    mocked.regeneratePairingToken.mockResolvedValue({
      ...status({ networkAccess: true, pairingTokenSet: true }),
      token: 'ahpair_shown_once',
    });
    render(<NetworkAccessSection />);
    fireEvent.click(await screen.findByText('Generate token'));
    expect((await screen.findByTestId('pairing-token')).textContent).toBe('ahpair_shown_once');
    expect(screen.getByText('Copy')).toBeTruthy();
    expect(screen.getByText('Regenerate token')).toBeTruthy();
  });

  it('shows and dismisses the upgrade notice', async () => {
    mocked.getLocalNetwork.mockResolvedValue(
      status({ networkAccess: true, upgradeNoticePending: true }),
    );
    mocked.updateLocalNetwork.mockResolvedValue(status({ networkAccess: true }));
    render(<NetworkAccessSection />);
    fireEvent.click(await screen.findByText('Got it'));
    expect(mocked.updateLocalNetwork).toHaveBeenCalledWith({ dismissUpgradeNotice: true });
    await waitFor(() => expect(screen.queryByText('Got it')).toBeNull());
  });
});
