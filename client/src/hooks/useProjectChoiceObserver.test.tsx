import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { api, type RemoteHubWire } from '../utils/api';
import {
  hubGatewaySeedToken,
  resetHubGatewayStatusesForTest,
  seedHubGatewayStatuses,
} from '../utils/hubGatewayStatus';
import {
  projectChoiceEpoch,
  readPendingHubProject,
  writePendingHubProject,
  type StartupProject,
} from '../utils/startupHubProject';
import { useHubProjectOpening } from './useHubProjectOpening';
import { useProjectChoiceObserver } from './useProjectChoiceObserver';

const HUB = 'https://hub.acme.dev';
const projects: StartupProject[] = [
  { id: 'local', agents: [{ id: 'dev-l' }] },
  { id: 'b', agents: [{ id: 'dev-b' }] },
  { id: 'a', agents: [{ id: 'dev-a' }], remoteLink: { gateway: true, hubId: 'h1', hubUrl: HUB } },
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

describe('useProjectChoiceObserver', () => {
  it('counts a shown-project change as a choice unless the app announced it', () => {
    const { result, rerender } = renderHook(({ id }) => useProjectChoiceObserver(id), {
      initialProps: { id: null as string | null },
    });
    const start = projectChoiceEpoch();
    // The first project shown after load is not a choice.
    rerender({ id: 'local' });
    expect(projectChoiceEpoch()).toBe(start);

    // The app's own open (the launch fallback, a reopen).
    act(() => result.current());
    rerender({ id: 'a' });
    expect(projectChoiceEpoch()).toBe(start);

    // Any later change, from any path, is the person's.
    writePendingHubProject('a');
    rerender({ id: 'b' });
    expect(projectChoiceEpoch()).toBe(start + 1);
    expect(readPendingHubProject()).toBeNull();
  });

  it('an announcement does not carry over to a later change', () => {
    const { result, rerender } = renderHook(({ id }) => useProjectChoiceObserver(id), {
      initialProps: { id: 'local' as string | null },
    });
    act(() => result.current());
    // A commit without a project change uses up the announcement.
    rerender({ id: 'local' });
    const before = projectChoiceEpoch();
    rerender({ id: 'b' });
    expect(projectChoiceEpoch()).toBe(before + 1);
  });

  it('keeps a pending Hub project from replacing a session opened from a notification', async () => {
    // The launch fell back from offline Hub project A to the local project.
    writePendingHubProject('a');
    const reopen = vi.fn();
    const { rerender } = renderHook(
      ({ shown }) => {
        useProjectChoiceObserver(shown);
        useHubProjectOpening({
          enabled: true,
          projects,
          refresh: async () => {},
          select: vi.fn(),
          reopen,
        });
      },
      { initialProps: { shown: 'local' } },
    );
    // A notification click opens a session in B (not through the picker).
    rerender({ shown: 'b' });
    // A's Hub recovers.
    await act(async () => {
      seedHubGatewayStatuses(
        [{ projectId: 'a', status: 'ok', hub: 'hub.acme.dev' }],
        hubGatewaySeedToken(),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(reopen).not.toHaveBeenCalled();
    expect(readPendingHubProject()).toBeNull();
  });
});
