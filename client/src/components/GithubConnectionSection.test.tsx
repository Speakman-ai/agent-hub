import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

(vi as any).mock('../utils/connection.js', () => ({
  getAuthHeaders: vi.fn(() => ({ Authorization: 'Bearer test-jwt' })),
  getApiBase: vi.fn(() => '/api'),
}));

import GithubConnectionSection from './GithubConnectionSection';

let fetchMock: any;
beforeEach(() => {
  fetchMock = vi.fn();
  (globalThis as any).fetch = fetchMock;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function respond(body: any, init: any = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  };
}

describe('GithubConnectionSection', () => {
  it('renders the connect button when the user is not linked', async () => {
    (fetchMock as any).mockResolvedValueOnce(
      respond({ connected: false, login: null, serverConfigured: true }),
    );

    render(<GithubConnectionSection />);

    await waitFor(() => {
      expect(screen.getByText(/Sign in with GitHub/i)).toBeInTheDocument();
    });
    expect(fetchMock!).toHaveBeenCalledWith(
      '/api/auth/github/status',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('renders the connected state with the GitHub login', async () => {
    (fetchMock as any).mockResolvedValueOnce(
      respond({
        connected: true,
        login: 'speakmanra',
        connectedAt: '2026-04-20T00:00:00.000Z',
        serverConfigured: true,
      }),
    );

    render(<GithubConnectionSection />);

    await waitFor(() => {
      expect(screen.getByText('@speakmanra')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /disconnect/i })).toBeInTheDocument();
  });

  it('falls back to a personal access token when the server has no OAuth credentials', async () => {
    (fetchMock as any).mockResolvedValueOnce(
      respond({ connected: false, login: null, serverConfigured: false }),
    );

    render(<GithubConnectionSection />);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /Paste a personal access token/i }),
      ).toBeInTheDocument();
    });
    // OAuth button is hidden (server can't complete that flow); the PAT button takes its place.
    expect(screen.queryByRole('button', { name: /Sign in with GitHub/i })).toBeNull();
  });

  it('uses device-flow sign-in instead of the web redirect when a device client ID is set', async () => {
    (fetchMock as any).mockResolvedValueOnce(
      respond({
        connected: false,
        login: null,
        serverConfigured: true,
        deviceFlowAvailable: true,
        ghCliImportAvailable: false,
      }),
    );

    render(<GithubConnectionSection />);

    await screen.findByTestId('github-device-sign-in');
    expect(screen.getAllByRole('button', { name: /Sign in with GitHub/i })).toHaveLength(1);
    expect(screen.queryByText(/OAuth is not configured/i)).toBeNull();
  });

  it('patOnly mode shows the token input directly and never the OAuth path', async () => {
    // Even when the server HAS OAuth configured, patOnly suppresses the OAuth
    // button + warning and drops straight into the PAT form (setup wizard).
    (fetchMock as any).mockResolvedValueOnce(
      respond({ connected: false, login: null, serverConfigured: true }),
    );

    render(<GithubConnectionSection patOnly />);

    // Token field is visible without clicking any "paste a token" button.
    expect(await screen.findByTestId('github-pat-input')).toBeInTheDocument();
    // No OAuth sign-in button, no "use a token instead" / "paste a token" button,
    // no Cancel (nothing to fall back to), and no OAuth-not-configured warning.
    expect(screen.queryByRole('button', { name: /Sign in with GitHub/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /personal access token/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /use a token instead/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^cancel$/i })).toBeNull();
    expect(screen.queryByText(/OAuth is not configured on this server/i)).toBeNull();
  });

  it('disconnects and refetches status on click', async () => {
    (fetchMock as any)
      .mockResolvedValueOnce(
        respond({
          connected: true,
          login: 'speakmanra',
          connectedAt: '2026-04-20T00:00:00.000Z',
          serverConfigured: true,
        }),
      )
      .mockResolvedValueOnce(respond({ ok: true })) // DELETE response
      .mockResolvedValueOnce(respond({ connected: false, login: null, serverConfigured: true }));

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(<GithubConnectionSection />);

    await waitFor(() => screen.getByText('@speakmanra'));
    fireEvent.click(screen.getByRole('button', { name: /disconnect/i } as any) as any);

    await waitFor(() => {
      expect(screen.getByText(/Sign in with GitHub/i)).toBeInTheDocument();
    });
    expect(confirmSpy!).toHaveBeenCalled();
    // status + delete + status = 3 calls
    expect(fetchMock!).toHaveBeenCalledTimes(3);
  });

  it('saves a personal access token via POST /auth/github/connect-token', async () => {
    fetchMock
      // initial status
      .mockResolvedValueOnce(respond({ connected: false, login: null, serverConfigured: false }))
      // POST connect-token
      .mockResolvedValueOnce(respond({ ok: true, login: 'speakmanra' }))
      // refetch status after save
      .mockResolvedValueOnce(
        respond({
          connected: true,
          login: 'speakmanra',
          connectedAt: '2026-04-30T00:00:00.000Z',
          serverConfigured: false,
        }),
      );

    render(<GithubConnectionSection />);

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Paste a personal access token/i }),
      ).toBeInTheDocument(),
    );
    fireEvent.click(
      screen.getByRole('button', { name: /Paste a personal access token/i } as any) as any,
    );

    const input = await screen.findByTestId('github-pat-input');
    fireEvent.change(input, { target: { value: 'ghp_abc123' } } as any);
    fireEvent.click(screen.getByRole('button', { name: /save token/i } as any) as any);

    await waitFor(() => expect(screen.getByText('@speakmanra')).toBeInTheDocument());

    // The POST call carries the token in the JSON body.
    const postCall = (fetchMock as any).mock.calls.find(
      (c: any) => c[0] === '/api/auth/github/connect-token',
    );
    expect(postCall!).toBeDefined();
    expect(postCall[1].method).toBe('POST');
    expect(JSON.parse(postCall[1].body)).toEqual({ token: 'ghp_abc123' });
  });

  it('surfaces a server-side rejection of an invalid token', async () => {
    (fetchMock as any)
      .mockResolvedValueOnce(respond({ connected: false, login: null, serverConfigured: false }))
      .mockResolvedValueOnce(
        respond({ error: 'Invalid GitHub token (GitHub rejected it)' }, { ok: false, status: 400 }),
      );

    render(<GithubConnectionSection />);

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Paste a personal access token/i }),
      ).toBeInTheDocument(),
    );
    fireEvent.click(
      screen.getByRole('button', { name: /Paste a personal access token/i } as any) as any,
    );

    const input = await screen.findByTestId('github-pat-input');
    fireEvent.change(input, { target: { value: 'ghp_bogus' } } as any);
    fireEvent.click(screen.getByRole('button', { name: /save token/i } as any) as any);

    await waitFor(() => {
      expect(screen.getByText(/invalid github token/i)).toBeInTheDocument();
    });
    // Still on the input step — token didn't clear, no transition to "connected".
    expect(screen.queryByText(/connected as/i)).toBeNull();
  });
});
