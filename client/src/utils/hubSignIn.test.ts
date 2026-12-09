import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type RemoteHubWire } from './api';
import {
  applyHubGatewayStatus,
  hubGatewayState,
  resetHubGatewayStatusesForTest,
  seedHubGatewayStatuses,
  hubGatewaySeedToken,
  subscribeRemoteHubsUpdated,
} from './hubGatewayStatus';
import {
  cancelHubSignIn,
  hubSignInEntries,
  requestHubSignIn,
  resetHubSignInsForTest,
  startHubSignIn,
} from './hubSignIn';
import {
  loadDesktopStartupChoice,
  readPendingHubProject,
  writePendingHubProject,
  type StartupProject,
} from './startupHubProject';

const URL_A = 'https://hub.acme.dev';

function hubWire(url: string): RemoteHubWire {
  return {
    id: 'h-new',
    url,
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
}

function deferredLogin() {
  const calls: Array<{
    resolve: (v: { hub: RemoteHubWire; replacedKeyRevoke: any }) => void;
    reject: (e: unknown) => void;
  }> = [];
  vi.spyOn(api, 'addRemoteHub').mockImplementation(
    () => new Promise((resolve, reject) => calls.push({ resolve, reject })),
  );
  return calls;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  resetHubSignInsForTest();
  resetHubGatewayStatusesForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hubSignIn', () => {
  it('opens one prompt for many hub_auth failures and waits for the person', async () => {
    const logins = deferredLogin();
    const results = [1, 2, 3].map(() => requestHubSignIn({ url: `${URL_A}/`, reason: 'hub_auth' }));
    expect(hubSignInEntries()).toEqual([
      expect.objectContaining({
        key: URL_A,
        phase: 'confirm',
        prompt: true,
        label: 'hub.acme.dev',
      }),
    ]);
    expect(api.addRemoteHub).not.toHaveBeenCalled();

    startHubSignIn(URL_A);
    // Picking a project of the same Hub joins the open sign-in.
    const select = requestHubSignIn({ url: URL_A, reason: 'select' });
    expect(api.addRemoteHub).toHaveBeenCalledTimes(1);
    logins[0].resolve({ hub: hubWire(URL_A), replacedKeyRevoke: null });
    const all = await Promise.all([...results, select]);
    expect(all.map((r) => r.status)).toEqual(['signed_in', 'signed_in', 'signed_in', 'signed_in']);
    expect(hubSignInEntries()).toEqual([]);
  });

  it('stays quiet on hub_auth after a cancel until the person asks again', async () => {
    deferredLogin();
    const first = requestHubSignIn({ url: URL_A, reason: 'hub_auth' });
    cancelHubSignIn(URL_A);
    expect(await first).toEqual({ status: 'cancelled' });

    expect(await requestHubSignIn({ url: URL_A, reason: 'hub_auth' })).toEqual({
      status: 'cancelled',
    });
    expect(hubSignInEntries()).toEqual([]);

    void requestHubSignIn({ url: URL_A, reason: 'user' });
    expect(hubSignInEntries()).toEqual([
      expect.objectContaining({ key: URL_A, phase: 'signing_in', prompt: false }),
    ]);
  });

  it('treats a closed login window as a cancel', async () => {
    const logins = deferredLogin();
    const result = requestHubSignIn({ url: URL_A, reason: 'select' });
    logins[0].reject(Object.assign(new Error('closed'), { code: 'cancelled' }));
    expect(await result).toEqual({ status: 'cancelled' });
    expect(hubSignInEntries()).toEqual([]);
  });

  it('keeps a failed login open with its error for a retry', async () => {
    const logins = deferredLogin();
    const result = requestHubSignIn({ url: URL_A, reason: 'select' });
    logins[0].reject(Object.assign(new Error('Hub said no'), { code: 'mint_failed' }));
    await flush();
    expect(hubSignInEntries()).toEqual([
      expect.objectContaining({ phase: 'error', error: 'Hub said no' }),
    ]);
    startHubSignIn(URL_A);
    logins[1].resolve({ hub: hubWire(URL_A), replacedKeyRevoke: null });
    expect((await result).status).toBe('signed_in');
  });

  it('forgets the launch fallback project on cancel, even if the login completes later', async () => {
    const logins = deferredLogin();
    writePendingHubProject('billing');
    const result = requestHubSignIn({ url: URL_A, reason: 'select' });
    cancelHubSignIn(URL_A);
    expect(await result).toEqual({ status: 'cancelled' });
    logins[0].resolve({ hub: hubWire(URL_A), replacedKeyRevoke: null });
    await flush();
    expect(readPendingHubProject()).toBeNull();
  });

  it('joins a login still running after its prompt was cancelled', async () => {
    const logins = deferredLogin();
    void requestHubSignIn({ url: URL_A, reason: 'select' });
    cancelHubSignIn(URL_A);
    const again = requestHubSignIn({ url: URL_A, reason: 'select' });
    expect(api.addRemoteHub).toHaveBeenCalledTimes(1);
    logins[0].resolve({ hub: hubWire(URL_A), replacedKeyRevoke: null });
    expect((await again).status).toBe('signed_in');
  });

  it('clears needs-login on every project of the Hub after a sign-in', async () => {
    seedHubGatewayStatuses(
      [
        { projectId: 'a1', status: 'signed_out', hub: 'hub.acme.dev' },
        { projectId: 'a2', status: 'signed_out', hub: 'hub.acme.dev' },
        { projectId: 'b1', status: 'signed_out', hub: 'other.dev' },
      ],
      hubGatewaySeedToken(),
    );
    const updated = vi.fn();
    const off = subscribeRemoteHubsUpdated(updated);
    const logins = deferredLogin();
    const result = requestHubSignIn({ url: URL_A, reason: 'user' });
    logins[0].resolve({ hub: hubWire(URL_A), replacedKeyRevoke: null });
    await result;
    off();
    expect(hubGatewayState('a1')?.status).toBe('unknown');
    expect(hubGatewayState('a2')?.status).toBe('unknown');
    expect(hubGatewayState('b1')?.status).toBe('signed_out');
    expect(updated).toHaveBeenCalled();
    // The gateway's next report still wins.
    applyHubGatewayStatus('a1', 'ok');
    expect(hubGatewayState('a1')?.status).toBe('ok');
  });

  it('voids a launch choice still running its Hub checks when a prompt is cancelled', async () => {
    deferredLogin();
    const projects: StartupProject[] = [
      { id: 'scripts', agents: [{ id: 'dev' }] },
      {
        id: 'billing',
        agents: [{ id: 'dev-b' }],
        remoteLink: { gateway: true, hubId: 'h1', hubUrl: URL_A },
      },
    ];
    writePendingHubProject('billing');
    let answer: (v: { hub: RemoteHubWire }) => void = () => {};
    const verifyRemoteHub = vi.fn(
      () =>
        new Promise<{ hub: RemoteHubWire }>((resolve) => {
          answer = resolve;
        }),
    );
    const launch = loadDesktopStartupChoice(projects, null, {
      listRemoteHubs: async () => ({ available: true, hubs: [{ ...hubWire(URL_A), id: 'h1' }] }),
      listHubGatewayProjects: async () => ({ projects: [] }),
      verifyRemoteHub,
    });
    await flush();
    expect(verifyRemoteHub).toHaveBeenCalled();

    // A hub_auth prompt for that Hub is cancelled while the check runs.
    void requestHubSignIn({ url: URL_A, reason: 'hub_auth' });
    cancelHubSignIn(URL_A);
    answer({ hub: { ...hubWire(URL_A), id: 'h1', status: 'signed_out' } });
    expect(await launch).toEqual({ kind: 'superseded' });
    expect(readPendingHubProject()).toBeNull();
  });
});
