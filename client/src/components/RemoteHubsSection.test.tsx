import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    listRemoteHubs: vi.fn(),
    addRemoteHub: vi.fn(),
    verifyRemoteHub: vi.fn(),
    removeRemoteHub: vi.fn(),
    setRemoteHubRunnerAllowed: vi.fn(),
    setRemoteHubAutomatedTurns: vi.fn(),
    setRemoteHubWorkerSessionCap: vi.fn(),
    setRemoteHubReviewerEngine: vi.fn(),
  },
}));

import { api } from '../utils/api';
import RemoteHubsSection, { workerCapPlaceholder } from './RemoteHubsSection';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

function hub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'h1',
    url: 'https://hub.example.com',
    label: 'hub.example.com',
    keyId: 'k1',
    keyPrefix: 'ahub_abcdefg',
    mintedByUs: true,
    user: { id: 'u1', email: 'dev@example.com', username: null },
    addedAt: '2026-12-01T00:00:00.000Z',
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
    status: 'ok',
    statusMessage: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [hub()], reuseCandidates: [] });
});
afterEach(() => cleanup());

describe('RemoteHubsSection', () => {
  it('lists each Hub with its user and status', async () => {
    render(<RemoteHubsSection />);
    const row = await screen.findByTestId('remote-hub-h1');
    expect(row).toHaveTextContent('https://hub.example.com');
    expect(row).toHaveTextContent('dev@example.com');
    expect(row).toHaveTextContent('Signed in');
  });

  it('shows a revoked key as signed out with the reason', async () => {
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ status: 'signed_out', statusMessage: 'The Hub rejected the saved key.' })],
      reuseCandidates: [],
    });
    render(<RemoteHubsSection />);
    const row = await screen.findByTestId('remote-hub-h1');
    expect(row).toHaveTextContent('Signed out');
    expect(row).toHaveTextContent('The Hub rejected the saved key.');
  });

  it('turns local sessions on for a Hub and shows the connection state', async () => {
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { allowed: false, state: 'off', message: null } })],
      reuseCandidates: [],
    });
    mocked.setRemoteHubRunnerAllowed.mockResolvedValue({
      hub: hub({ runner: { allowed: true, state: 'connected', message: null } }),
    });
    render(<RemoteHubsSection />);
    const toggle = (await screen.findByTestId('remote-hub-runner-h1')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByTestId('remote-hub-h1')).toHaveTextContent(
      'Allow local sessions from hub.example.com',
    );
    fireEvent.click(toggle);
    await waitFor(() => expect(mocked.setRemoteHubRunnerAllowed).toHaveBeenCalledWith('h1', true));
    await waitFor(() => expect(screen.getByTestId('remote-hub-h1')).toHaveTextContent('Connected'));
  });

  it('allows automated turns only once local sessions are allowed, on by default', async () => {
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { allowed: false, state: 'off', message: null } })],
      reuseCandidates: [],
    });
    const { rerender } = render(<RemoteHubsSection />);
    const off = (await screen.findByTestId('remote-hub-automated-h1')) as HTMLInputElement;
    expect(off.disabled).toBe(true);
    expect(off.checked).toBe(false);
    expect(screen.getByTestId('remote-hub-h1')).toHaveTextContent(
      'Epics, pollers, reviews and other automation you started on hub.example.com can run turns here.',
    );

    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { allowed: true, state: 'connected', message: null } })],
      reuseCandidates: [],
    });
    mocked.setRemoteHubAutomatedTurns.mockResolvedValue({
      hub: hub({
        runner: { allowed: true, automatedTurns: false, state: 'connected', message: null },
      }),
    });
    rerender(
      <div key="again">
        <RemoteHubsSection />
      </div>,
    );
    await waitFor(() =>
      expect((screen.getByTestId('remote-hub-automated-h1') as HTMLInputElement).disabled).toBe(
        false,
      ),
    );
    const on = screen.getByTestId('remote-hub-automated-h1') as HTMLInputElement;
    expect(on.checked).toBe(true);
    fireEvent.click(on);
    await waitFor(() =>
      expect(mocked.setRemoteHubAutomatedTurns).toHaveBeenCalledWith('h1', false),
    );
    await waitFor(() =>
      expect((screen.getByTestId('remote-hub-automated-h1') as HTMLInputElement).checked).toBe(
        false,
      ),
    );
  });

  it('sets how many epic workers run here, only while automated turns are allowed', async () => {
    const runner = { allowed: true, state: 'connected', message: null };
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { ...runner, automatedTurns: false } })],
      reuseCandidates: [],
    });
    const { rerender } = render(<RemoteHubsSection />);
    const off = (await screen.findByTestId('remote-hub-worker-cap-h1')) as HTMLInputElement;
    expect(off.disabled).toBe(true);
    expect(off.value).toBe('');
    expect(off.placeholder).toBe('Hub default');
    expect(screen.getByTestId('remote-hub-h1')).toHaveTextContent(
      'More workers finish an epic sooner, but each runs its own agent and worktree on this computer.',
    );

    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { ...runner, automatedTurns: true, workerSessionCap: null } })],
      reuseCandidates: [],
    });
    mocked.setRemoteHubWorkerSessionCap.mockImplementation(async (_id, cap) => ({
      hub: hub({ runner: { ...runner, automatedTurns: true, workerSessionCap: cap } }),
    }));
    rerender(
      <div key="again">
        <RemoteHubsSection />
      </div>,
    );
    await waitFor(() =>
      expect((screen.getByTestId('remote-hub-worker-cap-h1') as HTMLInputElement).disabled).toBe(
        false,
      ),
    );
    const field = () => screen.getByTestId('remote-hub-worker-cap-h1') as HTMLInputElement;
    // Leaving it empty does not write a value.
    fireEvent.blur(field());
    expect(mocked.setRemoteHubWorkerSessionCap).not.toHaveBeenCalled();

    fireEvent.change(field(), { target: { value: '50' } });
    fireEvent.blur(field());
    await waitFor(() => expect(mocked.setRemoteHubWorkerSessionCap).toHaveBeenCalledWith('h1', 32));
    await waitFor(() => expect(field().value).toBe('32'));

    fireEvent.change(field(), { target: { value: '' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() =>
      expect(mocked.setRemoteHubWorkerSessionCap).toHaveBeenLastCalledWith('h1', null),
    );
  });

  it("shows the Hub's default worker cap as the placeholder once the Hub has sent it", async () => {
    const runner = { allowed: true, state: 'connected', message: null, automatedTurns: true };
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { ...runner, workerSessionCap: null, hubWorkerSessionCap: 2 } })],
      reuseCandidates: [],
    });
    render(<RemoteHubsSection />);
    const field = (await screen.findByTestId('remote-hub-worker-cap-h1')) as HTMLInputElement;
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('2');
    expect(screen.getByTestId('remote-hub-h1')).toHaveTextContent(
      "Leave it empty to use the Hub's default of 2.",
    );
  });

  it('words the placeholder for a known or unknown Hub default', () => {
    expect(workerCapPlaceholder(3)).toEqual({
      placeholder: '3',
      fallback: "the Hub's default of 3",
    });
    for (const unknown of [null, undefined]) {
      expect(workerCapPlaceholder(unknown)).toEqual({
        placeholder: 'Hub default',
        fallback: 'the Hub default',
      });
    }
  });

  it('keeps the saved worker cap when the field holds text the browser cannot parse', async () => {
    const runner = { allowed: true, state: 'connected', message: null, automatedTurns: true };
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { ...runner, workerSessionCap: 4 } })],
      reuseCandidates: [],
    });
    mocked.setRemoteHubWorkerSessionCap.mockImplementation(async (_id, cap) => ({
      hub: hub({ runner: { ...runner, workerSessionCap: cap } }),
    }));
    render(<RemoteHubsSection />);
    const field = (await screen.findByTestId('remote-hub-worker-cap-h1')) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe('4'));

    // Typing "-" into a number input leaves value empty with badInput set.
    let badInput = true;
    Object.defineProperty(field, 'validity', {
      configurable: true,
      get: () => ({ badInput }),
    });
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(mocked.setRemoteHubWorkerSessionCap).not.toHaveBeenCalled();
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByTestId('remote-hub-h1')).toHaveTextContent(
      'Enter a whole number from 1 to 32, or leave it empty for the Hub default.',
    );

    // Deliberately clearing the field still resets to the Hub default.
    badInput = false;
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() =>
      expect(mocked.setRemoteHubWorkerSessionCap).toHaveBeenCalledWith('h1', null),
    );
  });

  it('hides the local sessions toggle outside the desktop app', async () => {
    render(<RemoteHubsSection />);
    await screen.findByTestId('remote-hub-h1');
    expect(screen.queryByTestId('remote-hub-runner-h1')).toBeNull();
  });

  it('re-verifies and updates the row', async () => {
    mocked.verifyRemoteHub.mockResolvedValue({ hub: hub({ status: 'signed_out' }) });
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByLabelText('Re-verify https://hub.example.com'));
    await waitFor(() => expect(mocked.verifyRemoteHub).toHaveBeenCalledWith('h1'));
    await waitFor(() =>
      expect(screen.getByTestId('remote-hub-h1')).toHaveTextContent('Signed out'),
    );
  });

  it('signs out after confirming and reports a failed remote revoke', async () => {
    mocked.removeRemoteHub.mockResolvedValue({
      ok: true,
      remoteRevoke: { status: 'failed', message: 'network error' },
    });
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByLabelText('Sign out of https://hub.example.com'));
    await waitFor(() => expect(mocked.removeRemoteHub).toHaveBeenCalledWith('h1'));
    expect(await screen.findByRole('status')).toHaveTextContent('did not revoke the key');
  });

  it('lists saved sign-ins only, and signs in again to a signed-out Hub', async () => {
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ status: 'signed_out', statusMessage: 'Key revoked' })],
      reuseCandidates: [],
    });
    mocked.addRemoteHub.mockResolvedValue({ hub: hub(), replacedKeyRevoke: { status: 'skipped' } });
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByTestId('remote-hub-sign-in-again-h1'));
    expect(screen.getByLabelText('Hub URL')).toHaveValue('https://hub.example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() =>
      expect(mocked.addRemoteHub).toHaveBeenCalledWith({
        source: 'login',
        url: 'https://hub.example.com',
      }),
    );
  });

  it("signs in through the Hub's page by default, with the API key behind a link", async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockResolvedValue({ hub: hub(), replacedKeyRevoke: { status: 'skipped' } });
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByText('Sign in to a Hub'));
    expect(screen.queryByLabelText(/Personal API key/)).toBeNull();
    expect(screen.getByTestId('remote-hub-sign-in')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Hub URL'), {
      target: { value: 'https://hub.example.com' },
    });
    fireEvent.click(screen.getByTestId('remote-hub-sign-in'));
    await waitFor(() =>
      expect(mocked.addRemoteHub).toHaveBeenCalledWith({
        source: 'login',
        url: 'https://hub.example.com',
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('remote-hub-add')).toBeNull());
  });

  it('says nothing when the sign-in window is closed without signing in', async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockRejectedValue(
      Object.assign(new Error('The sign-in window was closed.'), { code: 'cancelled' }),
    );
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByText('Sign in to a Hub'));
    fireEvent.change(screen.getByLabelText('Hub URL'), {
      target: { value: 'https://hub.example.com' },
    });
    fireEvent.click(screen.getByTestId('remote-hub-sign-in'));
    await waitFor(() => expect(screen.getByTestId('remote-hub-sign-in')).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('remote-hub-add')).toBeInTheDocument();
  });

  it('has no Sign in again for a Hub that is signed in', async () => {
    render(<RemoteHubsSection />);
    await screen.findByTestId('remote-hub-h1');
    expect(screen.queryByTestId('remote-hub-sign-in-again-h1')).toBeNull();
  });

  it('offers the existing sign-in when the app has one', async () => {
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [],
      reuseCandidates: [{ url: 'https://team.example.com', kind: 'session' }],
    });
    mocked.addRemoteHub.mockResolvedValue({ hub: hub() });
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByText('Sign in to a Hub'));
    fireEvent.click(screen.getByLabelText('Use my existing sign-in for https://team.example.com'));
    await waitFor(() =>
      expect(mocked.addRemoteHub).toHaveBeenCalledWith({
        source: 'reuse',
        url: 'https://team.example.com',
      }),
    );
  });

  it('adds a Hub by URL and personal key and shows a rejection', async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: true, hubs: [], reuseCandidates: [] });
    mocked.addRemoteHub.mockRejectedValue(new Error('The Hub rejected this key.'));
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByText('Sign in to a Hub'));
    fireEvent.change(screen.getByLabelText('Hub URL'), {
      target: { value: 'https://hub.example.com' },
    });
    fireEvent.click(screen.getByText('Use an API key instead'));
    fireEvent.change(screen.getByLabelText(/Personal API key/), {
      target: { value: 'ahub_secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with key' }));
    await waitFor(() =>
      expect(mocked.addRemoteHub).toHaveBeenCalledWith({
        source: 'manual',
        url: 'https://hub.example.com',
        apiKey: 'ahub_secret',
      }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('The Hub rejected this key.');
  });

  it('warns when the key an add replaced could not be revoked', async () => {
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [],
      reuseCandidates: [{ url: 'https://team.example.com', kind: 'session' }],
    });
    mocked.addRemoteHub.mockResolvedValue({
      hub: hub(),
      replacedKeyRevoke: { status: 'failed', message: 'fetch failed' },
    });
    render(<RemoteHubsSection />);
    fireEvent.click(await screen.findByText('Sign in to a Hub'));
    fireEvent.click(screen.getByLabelText('Use my existing sign-in for https://team.example.com'));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'could not be revoked (fetch failed)',
    );
  });

  it('explains when not running in the desktop app', async () => {
    mocked.listRemoteHubs.mockResolvedValue({ available: false, hubs: [], reuseCandidates: [] });
    render(<RemoteHubsSection />);
    expect(await screen.findByTestId('remote-hubs-unavailable')).toBeTruthy();
    expect(screen.queryByText('Sign in to a Hub')).toBeNull();
  });

  it("shows this computer's saved review engine and changes it", async () => {
    const runner = { allowed: true, state: 'connected', message: null, automatedTurns: true };
    mocked.listRemoteHubs.mockResolvedValue({
      available: true,
      hubs: [hub({ runner: { ...runner, reviewerEngine: 'claude-code' } })],
      reuseCandidates: [],
    });
    mocked.setRemoteHubReviewerEngine.mockImplementation(async (_id, engine) => ({
      hub: hub({ runner: { ...runner, reviewerEngine: engine } }),
    }));
    render(<RemoteHubsSection />);
    const select = (await screen.findByTestId(
      'remote-hub-reviewer-engine-h1',
    )) as HTMLSelectElement;
    expect(select.value).toBe('claude-code');
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "The reviewer agent's engine",
      'Claude Code',
      'Codex',
      'Cursor',
      'Grok',
    ]);
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(mocked.setRemoteHubReviewerEngine).toHaveBeenCalledWith('h1', null));
    await waitFor(() =>
      expect((screen.getByTestId('remote-hub-reviewer-engine-h1') as HTMLSelectElement).value).toBe(
        '',
      ),
    );
  });
});
