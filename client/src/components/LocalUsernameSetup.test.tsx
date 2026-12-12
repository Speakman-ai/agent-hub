import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

(vi as any).mock('../utils/connection.js', () => ({
  getAuthHeaders: vi.fn(() => ({})),
  getApiBase: vi.fn(() => '/api'),
}));

const localSetupMock = vi.fn();
(vi as any).mock('../utils/auth', () => ({
  localSetup: (...args: any[]) => localSetupMock(...args),
}));

import LocalUsernameSetup from './LocalUsernameSetup';

function respond(body: any) {
  return { ok: true, status: 200, json: async () => body };
}

let fetchMock: any;
beforeEach(() => {
  fetchMock = vi.fn();
  (globalThis as any).fetch = fetchMock;
  localSetupMock.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => vi.restoreAllMocks());

describe('LocalUsernameSetup', () => {
  it('Continue as @login connects GitHub and uses the login as the username', async () => {
    fetchMock.mockImplementation((url: string, init?: any) => {
      if (url.endsWith('/auth/github/status')) {
        return Promise.resolve(
          respond({ connected: false, deviceFlowAvailable: false, ghCliImportAvailable: true }),
        );
      }
      if (url.endsWith('/auth/github/gh-cli') && init?.method === 'POST') {
        return Promise.resolve(respond({ ok: true, login: 'octocat' }));
      }
      if (url.endsWith('/auth/github/gh-cli')) {
        return Promise.resolve(respond({ available: true, login: 'octocat' }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    const onComplete = vi.fn().mockResolvedValue(undefined);
    render(<LocalUsernameSetup onComplete={onComplete} />);

    fireEvent.click(await screen.findByRole('button', { name: /Continue as @octocat/ }));
    await waitFor(() => expect(onComplete).toHaveBeenCalled());
    expect(localSetupMock).toHaveBeenCalledWith({ baseUrl: '/api', username: 'octocat' });
  });

  it('shows only the username form when no GitHub sign-in is available', async () => {
    fetchMock.mockResolvedValue(
      respond({ connected: false, deviceFlowAvailable: false, ghCliImportAvailable: false }),
    );
    render(<LocalUsernameSetup onComplete={vi.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId('local-setup-github')).toBeNull();
    expect(screen.getByTestId('local-username')).toBeInTheDocument();
  });
});
