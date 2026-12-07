import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';

const listHubGatewayProjects = vi.fn();
vi.mock('../utils/api', () => ({
  api: { listHubGatewayProjects: () => listHubGatewayProjects() },
}));
vi.mock('../utils/codeMode', () => ({ isDesktopLocalUi: () => true }));

import HubGatewayOfflineBanner from './HubGatewayOfflineBanner';
import { applyHubGatewayStatus, resetHubGatewayStatusesForTest } from '../utils/hubGatewayStatus';

beforeEach(() => {
  resetHubGatewayStatusesForTest();
  listHubGatewayProjects.mockReset();
  listHubGatewayProjects.mockResolvedValue({
    projects: [{ projectId: 'local-a', hub: 'hub.example.com', status: 'ok' }],
  });
});

describe('HubGatewayOfflineBanner', () => {
  it('shows the linked project offline while its Hub is down and clears on recovery', async () => {
    render(<HubGatewayOfflineBanner projectId="local-a" />);
    await waitFor(() => expect(listHubGatewayProjects).toHaveBeenCalled());
    expect(screen.queryByTestId('hub-gateway-offline')).toBeNull();

    act(() => applyHubGatewayStatus('local-a', 'offline'));
    const banner = screen.getByTestId('hub-gateway-offline');
    expect(banner.textContent).toContain('offline');
    expect(banner.textContent).toContain('hub.example.com');

    act(() => applyHubGatewayStatus('local-a', 'ok'));
    expect(screen.queryByTestId('hub-gateway-offline')).toBeNull();
  });

  it('says signed out, and ignores other projects', async () => {
    render(<HubGatewayOfflineBanner projectId="local-a" />);
    act(() => applyHubGatewayStatus('local-b', 'offline'));
    expect(screen.queryByTestId('hub-gateway-offline')).toBeNull();
    act(() => applyHubGatewayStatus('local-a', 'signed_out'));
    expect(screen.getByTestId('hub-gateway-offline').dataset.status).toBe('signed_out');
  });

  it('starts offline when the local server already knows the Hub is down', async () => {
    listHubGatewayProjects.mockResolvedValue({
      projects: [{ projectId: 'local-a', hub: 'hub.example.com', status: 'offline' }],
    });
    render(<HubGatewayOfflineBanner projectId="local-a" />);
    await screen.findByTestId('hub-gateway-offline');
  });

  it('keeps a live status that arrives while the project list is loading', async () => {
    let answer: (v: unknown) => void = () => {};
    listHubGatewayProjects.mockReturnValue(new Promise((r) => (answer = r)));
    render(<HubGatewayOfflineBanner projectId="local-a" />);
    await waitFor(() => expect(listHubGatewayProjects).toHaveBeenCalled());
    // The list was captured as ok, then the Hub dropped before it arrived.
    act(() => applyHubGatewayStatus('local-a', 'offline'));
    await act(async () => {
      answer({ projects: [{ projectId: 'local-a', hub: 'hub.example.com', status: 'ok' }] });
    });
    const banner = screen.getByTestId('hub-gateway-offline');
    expect(banner.dataset.status).toBe('offline');
    expect(banner.textContent).toContain('hub.example.com');
  });

  it('shows recovery that arrives while a list saying offline is loading', async () => {
    let answer: (v: unknown) => void = () => {};
    listHubGatewayProjects.mockReturnValue(new Promise((r) => (answer = r)));
    render(<HubGatewayOfflineBanner projectId="local-a" />);
    await waitFor(() => expect(listHubGatewayProjects).toHaveBeenCalled());
    act(() => applyHubGatewayStatus('local-a', 'ok'));
    await act(async () => {
      answer({ projects: [{ projectId: 'local-a', hub: 'hub.example.com', status: 'offline' }] });
    });
    expect(screen.queryByTestId('hub-gateway-offline')).toBeNull();
  });

  it('drops the warning once the project is unlinked', async () => {
    listHubGatewayProjects.mockResolvedValue({
      projects: [{ projectId: 'local-a', hub: 'hub.example.com', status: 'offline' }],
    });
    const { unmount } = render(<HubGatewayOfflineBanner projectId="local-a" />);
    await screen.findByTestId('hub-gateway-offline');
    // The server forgets the link and says so.
    act(() => applyHubGatewayStatus('local-a', 'unknown'));
    expect(screen.queryByTestId('hub-gateway-offline')).toBeNull();
    unmount();

    // Even without that event, a list that no longer has the project clears it.
    act(() => applyHubGatewayStatus('local-a', 'offline'));
    listHubGatewayProjects.mockResolvedValue({ projects: [] });
    render(<HubGatewayOfflineBanner projectId="plain" />);
    await waitFor(() => expect(listHubGatewayProjects).toHaveBeenCalledTimes(2));
    render(<HubGatewayOfflineBanner projectId="local-a" />);
    await waitFor(() => expect(screen.queryByTestId('hub-gateway-offline')).toBeNull());
  });
});
