import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { api, type RemoteHubWire } from '../utils/api';
import {
  hubGatewaySeedToken,
  resetHubGatewayStatusesForTest,
  seedHubGatewayStatuses,
} from '../utils/hubGatewayStatus';
import {
  launchChoiceApplies,
  writePendingHubProject,
  type StartupProject,
} from '../utils/startupHubProject';
import { usePendingHubProject } from './usePendingHubProject';

const HUB = 'https://hub.acme.dev';
const projects: StartupProject[] = [
  { id: 'scripts', agents: [{ id: 'dev' }] },
  {
    id: 'billing',
    agents: [{ id: 'dev' }],
    remoteLink: { gateway: true, hubId: 'h1', hubUrl: HUB },
  },
];

const hub: RemoteHubWire = {
  id: 'h1',
  url: HUB,
  label: 'Acme',
  keyId: 'k',
  keyPrefix: 'ahub_x',
  mintedByUs: true,
  user: null,
  addedAt: '2026-12-09T00:00:00Z',
  lastVerifiedAt: null,
  status: 'ok',
  statusMessage: null,
};

beforeEach(() => {
  localStorage.clear();
  resetHubGatewayStatusesForTest();
  vi.spyOn(api, 'listRemoteHubs').mockResolvedValue({
    available: true,
    hubs: [hub],
    reuseCandidates: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('usePendingHubProject', () => {
  it('opens a project made pending after its Hub already recovered', async () => {
    const open = vi.fn();
    renderHook(() => usePendingHubProject({ enabled: true, projects, open }));
    // The Hub signed in and the gateway reached it while startup was deciding.
    seedHubGatewayStatuses(
      [{ projectId: 'billing', status: 'ok', hub: 'hub.acme.dev' }],
      hubGatewaySeedToken(),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(open).not.toHaveBeenCalled();
    // Startup records its fallback afterwards: no Hub event follows.
    writePendingHubProject('billing');
    await waitFor(() => expect(open).toHaveBeenCalledWith('billing'));
  });

  it('checks a project already pending when it mounts', async () => {
    seedHubGatewayStatuses(
      [{ projectId: 'billing', status: 'ok', hub: 'hub.acme.dev' }],
      hubGatewaySeedToken(),
    );
    writePendingHubProject('billing');
    const open = vi.fn();
    renderHook(() => usePendingHubProject({ enabled: true, projects, open }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('billing'));
  });

  it('leaves a session link alone when the Hub of an earlier pending project recovers', async () => {
    writePendingHubProject('billing');
    // The window opened from a session link.
    launchChoiceApplies(true);
    const open = vi.fn();
    renderHook(() => usePendingHubProject({ enabled: true, projects, open }));
    seedHubGatewayStatuses(
      [{ projectId: 'billing', status: 'ok', hub: 'hub.acme.dev' }],
      hubGatewaySeedToken(),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(open).not.toHaveBeenCalled();
  });
});
