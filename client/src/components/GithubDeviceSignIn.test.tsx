import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

(vi as any).mock('../utils/connection.js', () => ({
  getAuthHeaders: vi.fn(() => ({ Authorization: 'Bearer test-jwt' })),
  getApiBase: vi.fn(() => '/api'),
}));

const waitMock = vi.fn();
(vi as any).mock('@shared/utils/githubDeviceFlow', async (importOriginal: any) => ({
  ...(await importOriginal()),
  waitForGithubDeviceApproval: (...args: any[]) => waitMock(...args),
}));

import GithubDeviceSignIn from './GithubDeviceSignIn';

let fetchMock: any;
beforeEach(() => {
  fetchMock = vi.fn();
  (globalThis as any).fetch = fetchMock;
  waitMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function respond(body: any, init: any = {}) {
  return { ok: init.ok ?? true, status: init.status ?? 200, json: async () => body };
}

describe('GithubDeviceSignIn', () => {
  it('renders nothing when no secretless path is available', () => {
    const { container } = render(
      <GithubDeviceSignIn
        deviceFlowAvailable={false}
        ghCliImportAvailable={false}
        onConnected={vi.fn()}
      />,
    );
    expect(container.innerHTML).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the device code, then reports the connected login', async () => {
    let approve: (v: any) => void = () => {};
    waitMock.mockReturnValue(new Promise((r) => (approve = r)));
    fetchMock.mockResolvedValueOnce(
      respond({
        flowId: 'f1',
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        expiresIn: 900,
        interval: 5,
      }),
    );
    const onConnected = vi.fn();
    render(
      <GithubDeviceSignIn
        deviceFlowAvailable
        ghCliImportAvailable={false}
        onConnected={onConnected}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Sign in with GitHub/i }));
    await waitFor(() => expect(screen.getByText('ABCD-1234')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/github/device/start',
      expect.objectContaining({ method: 'POST' }),
    );

    approve({ status: 'connected', login: 'octocat' });
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith('octocat'));
  });

  it('a cancelled flow finishing late does not unlock or replace a newer one', async () => {
    let finishA: (v: any) => void = () => {};
    waitMock
      .mockReturnValueOnce(new Promise((r) => (finishA = r)))
      .mockReturnValue(new Promise(() => {}));
    let startB: (v: any) => void = () => {};
    const starts = [
      Promise.resolve(
        respond({
          flowId: 'a',
          userCode: 'AAAA-1111',
          verificationUri: 'u',
          expiresIn: 900,
          interval: 5,
        }),
      ),
      new Promise((r) => (startB = r)),
    ];
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('/device/start') ? starts.shift() : Promise.resolve(respond({ ok: true })),
    );
    render(
      <GithubDeviceSignIn deviceFlowAvailable ghCliImportAvailable={false} onConnected={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Sign in with GitHub/i }));
    await screen.findByText('AAAA-1111');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // Cancel reaches the server, so a poll already there cannot store a token.
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/github/device/cancel',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ flowId: 'a' }) }),
    );
    fireEvent.click(screen.getByRole('button', { name: /Sign in with GitHub/i }));

    // Flow A's poll ends after it was cancelled, while B's start is pending.
    finishA({ status: 'cancelled' });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByRole('button', { name: /Sign in with GitHub/i })).toBeDisabled();

    startB(
      respond({
        flowId: 'b',
        userCode: 'BBBB-2222',
        verificationUri: 'u',
        expiresIn: 900,
        interval: 5,
      }),
    );
    await screen.findByText('BBBB-2222');
    expect(screen.queryByText('AAAA-1111')).toBeNull();
  });

  it('explains a sign-in refused on GitHub', async () => {
    waitMock.mockResolvedValue({ status: 'denied' });
    fetchMock.mockResolvedValueOnce(
      respond({ flowId: 'f1', userCode: 'X', verificationUri: 'u', expiresIn: 900, interval: 5 }),
    );
    const onConnected = vi.fn();
    render(
      <GithubDeviceSignIn
        deviceFlowAvailable
        ghCliImportAvailable={false}
        onConnected={onConnected}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Sign in with GitHub/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/cancelled on GitHub/));
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("offers this computer's gh login and imports it in one click", async () => {
    fetchMock
      .mockResolvedValueOnce(respond({ available: true, login: 'octocat' }))
      .mockResolvedValueOnce(respond({ ok: true, login: 'octocat' }));
    const onConnected = vi.fn();
    render(
      <GithubDeviceSignIn
        deviceFlowAvailable={false}
        ghCliImportAvailable
        onConnected={onConnected}
      />,
    );
    const button = await screen.findByRole('button', { name: /Continue as @octocat/ });
    fireEvent.click(button);
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith('octocat'));
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/auth/github/gh-cli',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
