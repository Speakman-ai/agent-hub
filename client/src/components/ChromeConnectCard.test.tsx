import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    getChromeConnect: vi.fn(),
    cancelChromeConnect: vi.fn(),
  },
}));

import { api } from '../utils/api';
import ChromeConnectCard, { CHROME_CONNECT_WS_EVENT } from './ChromeConnectCard';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const request = {
  requestId: 'r1',
  sessionId: 's1',
  reason: 'Read your GitHub notifications',
  requestedAt: Date.now(),
  expiresAt: Date.now() + 900_000,
};

function emit(detail: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(new CustomEvent(CHROME_CONNECT_WS_EVENT, { detail }));
  });
}

describe('ChromeConnectCard', () => {
  beforeEach(() => {
    mocked.getChromeConnect.mockResolvedValue({
      request,
      connected: false,
      hubUrl: 'https://hub.test/',
    });
    mocked.cancelChromeConnect.mockResolvedValue({ ok: true });
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows install steps, the Hub address and the waiting status', async () => {
    render(<ChromeConnectCard sessionId="s1" />);
    expect(await screen.findByText('Connect your Chrome')).toBeTruthy();
    expect(screen.getByText(/Read your GitHub notifications/)).toBeTruthy();
    expect(screen.getByText(/Load unpacked/)).toBeTruthy();
    expect(screen.getByText(/\(https:\/\/hub\.test\)/)).toBeTruthy();
    expect(screen.getByTestId('chrome-connect-status').textContent).toMatch(/Waiting/);
  });

  it('cancels the open request and closes', async () => {
    render(<ChromeConnectCard sessionId="s1" />);
    fireEvent.click(await screen.findByTestId('chrome-connect-cancel'));
    await waitFor(() => expect(mocked.cancelChromeConnect).toHaveBeenCalledWith('s1', 'r1'));
    await waitFor(() => expect(screen.queryByTestId('chrome-connect-card')).toBeNull());
  });

  it('closes when the server says the wait ended, and ignores other sessions', async () => {
    render(<ChromeConnectCard sessionId="s1" />);
    await screen.findByTestId('chrome-connect-card');
    emit({ type: 'chrome_connect_resolved', sessionId: 's2', requestId: 'r1' });
    expect(screen.queryByTestId('chrome-connect-card')).toBeTruthy();
    emit({
      type: 'chrome_connect_resolved',
      sessionId: 's1',
      requestId: 'r1',
      outcome: 'connected',
    });
    expect(screen.queryByTestId('chrome-connect-card')).toBeNull();
  });

  it('keeps the card through a failed poll and retries until the read recovers', async () => {
    vi.useFakeTimers();
    try {
      mocked.getChromeConnect.mockRejectedValueOnce(
        Object.assign(new Error('Server error'), { status: 502 }),
      );
      render(<ChromeConnectCard sessionId="s1" />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByTestId('chrome-connect-card')).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.queryByTestId('chrome-connect-card')).toBeTruthy();

      mocked.getChromeConnect.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.queryByTestId('chrome-connect-cancel')).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(mocked.getChromeConnect).toHaveBeenCalledTimes(4);
      expect(screen.queryByTestId('chrome-connect-cancel')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes when the server says the caller cannot see the card', async () => {
    render(<ChromeConnectCard sessionId="s1" />);
    await screen.findByTestId('chrome-connect-card');
    mocked.getChromeConnect.mockRejectedValueOnce(
      Object.assign(new Error('Not found'), { status: 404 }),
    );
    emit({ type: 'chrome_connect_requested', sessionId: 's1' });
    await waitFor(() => expect(screen.queryByTestId('chrome-connect-card')).toBeNull());
  });

  it('picks up a request whose event was missed while the socket was down', async () => {
    mocked.getChromeConnect.mockResolvedValue({ request: null, connected: false, hubUrl: null });
    const view = render(<ChromeConnectCard sessionId="s1" wsConnected={false} />);
    await waitFor(() => expect(mocked.getChromeConnect).toHaveBeenCalledTimes(1));
    // The request was raised during the outage; no event arrives for it.
    mocked.getChromeConnect.mockResolvedValue({ request, connected: false, hubUrl: null });
    view.rerender(<ChromeConnectCard sessionId="s1" wsConnected />);
    expect(await screen.findByTestId('chrome-connect-card')).toBeTruthy();
  });

  it('rereads on the app reconnect event', async () => {
    mocked.getChromeConnect.mockResolvedValue({ request: null, connected: false, hubUrl: null });
    render(<ChromeConnectCard sessionId="s1" />);
    await waitFor(() => expect(mocked.getChromeConnect).toHaveBeenCalledTimes(1));
    mocked.getChromeConnect.mockResolvedValue({ request, connected: false, hubUrl: null });
    act(() => {
      window.dispatchEvent(new Event('agenthub:ws_reconnected'));
    });
    expect(await screen.findByTestId('chrome-connect-card')).toBeTruthy();
  });

  it("a Cancel answered after switching sessions leaves the other session's card", async () => {
    let answer: (v: { ok: true }) => void = () => {};
    mocked.cancelChromeConnect.mockImplementation(
      () => new Promise((r) => (answer = r as typeof answer)),
    );
    const view = render(<ChromeConnectCard sessionId="s1" />);
    fireEvent.click(await screen.findByTestId('chrome-connect-cancel'));
    const reqB = { ...request, requestId: 'r2', sessionId: 's2', reason: 'Session B' };
    mocked.getChromeConnect.mockResolvedValue({ request: reqB, connected: false, hubUrl: null });
    view.rerender(<ChromeConnectCard sessionId="s2" />);
    expect(await screen.findByText(/Session B/)).toBeTruthy();
    await act(async () => {
      answer({ ok: true });
    });
    expect(screen.queryByText(/Session B/)).toBeTruthy();
    expect(mocked.cancelChromeConnect).toHaveBeenCalledWith('s1', 'r1');
  });

  it('renders nothing when no turn waits', async () => {
    mocked.getChromeConnect.mockResolvedValue({ request: null, connected: false, hubUrl: null });
    render(<ChromeConnectCard sessionId="s1" />);
    await waitFor(() => expect(mocked.getChromeConnect).toHaveBeenCalled());
    expect(screen.queryByTestId('chrome-connect-card')).toBeNull();
  });
});
