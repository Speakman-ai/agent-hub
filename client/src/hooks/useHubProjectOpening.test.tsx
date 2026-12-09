import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { api, type RemoteHubWire } from '../utils/api';
import {
  hubGatewaySeedToken,
  resetHubGatewayStatusesForTest,
  seedHubGatewayStatuses,
} from '../utils/hubGatewayStatus';
import {
  noteProjectChoice,
  readPendingHubProject,
  writePendingHubProject,
  type StartupProject,
} from '../utils/startupHubProject';
import { useHubProjectOpening } from './useHubProjectOpening';

const HUB = 'https://hub.acme.dev';
const link = { gateway: true, hubId: 'h1', hubUrl: HUB };
const projects: StartupProject[] = [
  { id: 'a', agents: [{ id: 'dev-a' }], remoteLink: link },
  { id: 'b', agents: [{ id: 'dev-b' }], remoteLink: link },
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

describe('useHubProjectOpening', () => {
  it('opens the project chosen after sign-in, not the pending one, when the Hub recovers meanwhile', async () => {
    // An earlier launch fell back from Hub project A.
    writePendingHubProject('a');
    const finishers: Array<() => void> = [];
    const select = vi.fn();
    const reopen = vi.fn();
    const { result } = renderHook(() =>
      useHubProjectOpening({
        enabled: true,
        projects,
        refresh: () => new Promise<void>((resolve) => finishers.push(resolve)),
        select,
        reopen,
      }),
    );

    // The person signs in and picks B on the same Hub.
    let choosing: Promise<void> = Promise.resolve();
    act(() => {
      choosing = result.current.selectAfterSignIn('b');
    });
    expect(readPendingHubProject()).toBeNull();

    // The gateway reaches the Hub while B's project list refresh runs.
    await act(async () => {
      seedHubGatewayStatuses(
        [
          { projectId: 'a', status: 'ok', hub: 'hub.acme.dev' },
          { projectId: 'b', status: 'ok', hub: 'hub.acme.dev' },
        ],
        hubGatewaySeedToken(),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(finishers).toHaveLength(1);

    await act(async () => {
      finishers[0]();
      await choosing;
    });
    expect(select).toHaveBeenCalledWith('b');
    expect(reopen).not.toHaveBeenCalled();
  });

  it('acceptChoice forgets the pending project and drops a queued reopen', async () => {
    writePendingHubProject('a');
    seedHubGatewayStatuses(
      [{ projectId: 'a', status: 'ok', hub: 'hub.acme.dev' }],
      hubGatewaySeedToken(),
    );
    const finishers: Array<() => void> = [];
    const reopen = vi.fn();
    const { result } = renderHook(() =>
      useHubProjectOpening({
        enabled: true,
        projects,
        refresh: () => new Promise<void>((resolve) => finishers.push(resolve)),
        select: vi.fn(),
        reopen,
      }),
    );
    // The mount check queues the reopen of A.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(finishers).toHaveLength(1);
    act(() => result.current.acceptChoice());
    await act(async () => {
      finishers[0]();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(reopen).not.toHaveBeenCalled();
    expect(readPendingHubProject()).toBeNull();
  });

  it('keeps the pending project from opening while a picked project waits for its login', async () => {
    writePendingHubProject('a');
    const reopen = vi.fn();
    renderHook(() =>
      useHubProjectOpening({
        enabled: true,
        projects,
        refresh: async () => {},
        select: vi.fn(),
        reopen,
      }),
    );
    // The person picks signed-out B: the picker notes the choice before the login.
    noteProjectChoice();
    // A's Hub recovers while B's login window is open.
    await act(async () => {
      seedHubGatewayStatuses(
        [{ projectId: 'a', status: 'ok', hub: 'hub.acme.dev' }],
        hubGatewaySeedToken(),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(reopen).not.toHaveBeenCalled();
  });
});
