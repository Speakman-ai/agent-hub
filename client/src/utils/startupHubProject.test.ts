import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteHubWire } from './api';
import {
  hubGatewaySeedToken,
  resetHubGatewayStatusesForTest,
  seedHubGatewayStatuses,
  type HubGatewayProjectState,
} from './hubGatewayStatus';
import {
  chooseStartupProject,
  launchChoiceApplies,
  launchSelection,
  loadDesktopStartupChoice,
  noteProjectChoice,
  noteProjectShown,
  pendingHubProjectReady,
  readPendingHubProject,
  readRecentProjectIds,
  verifyProjectHub,
  writePendingHubProject,
  type StartupProject,
} from './startupHubProject';

const HUB = 'https://hub.acme.dev';

const agents = [{ id: 'dev' }];
const projects: StartupProject[] = [
  { id: 'scripts', agents },
  { id: 'site', agents },
  { id: 'billing', agents, remoteLink: { gateway: true, hubId: 'h1', hubUrl: HUB } },
];

function hub(status: RemoteHubWire['status']): RemoteHubWire {
  return {
    id: 'h1',
    url: HUB,
    label: 'Acme',
    keyId: 'k',
    keyPrefix: 'ahub_x',
    mintedByUs: true,
    user: null,
    addedAt: '2026-12-09T00:00:00Z',
    lastVerifiedAt: null,
    status,
    statusMessage: null,
  };
}

function gateway(map: Record<string, HubGatewayProjectState['status']>) {
  return (id: string): HubGatewayProjectState | null =>
    map[id] ? { status: map[id], hub: 'hub.acme.dev' } : null;
}

beforeEach(() => {
  localStorage.clear();
  resetHubGatewayStatusesForTest();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('chooseStartupProject', () => {
  const base = {
    lastProjectId: 'billing',
    projects,
    recentProjectIds: ['billing', 'site', 'scripts'],
  };

  it('opens the last project when its Hub is signed in', () => {
    expect(
      chooseStartupProject({ ...base, hubs: [hub('ok')], gateway: gateway({ billing: 'ok' }) }),
    ).toEqual({ kind: 'open', projectId: 'billing' });
  });

  it('falls back to the most recent local project when the Hub is signed out', () => {
    expect(
      chooseStartupProject({ ...base, hubs: [hub('signed_out')], gateway: gateway({}) }),
    ).toEqual({
      kind: 'fallback',
      projectId: 'site',
      pendingProjectId: 'billing',
      marker: 'signed_out',
    });
  });

  it('falls back when the Hub is offline', () => {
    expect(
      chooseStartupProject({
        ...base,
        hubs: [hub('ok')],
        gateway: gateway({ billing: 'offline' }),
      }),
    ).toMatchObject({ kind: 'fallback', projectId: 'site', marker: 'offline' });
  });

  it('uses the first local project without recency, and the start screen without one', () => {
    expect(
      chooseStartupProject({
        ...base,
        recentProjectIds: [],
        hubs: [hub('unreachable')],
        gateway: gateway({}),
      }),
    ).toMatchObject({ kind: 'fallback', projectId: 'scripts' });
    expect(
      chooseStartupProject({
        ...base,
        projects: projects.filter((p) => p.remoteLink),
        hubs: [hub('signed_out')],
        gateway: gateway({}),
      }),
    ).toEqual({
      kind: 'fallback',
      projectId: null,
      pendingProjectId: 'billing',
      marker: 'signed_out',
    });
  });

  it('keeps a local last project as it is', () => {
    expect(
      chooseStartupProject({ ...base, lastProjectId: 'scripts', hubs: [], gateway: gateway({}) }),
    ).toEqual({ kind: 'open', projectId: 'scripts' });
  });
});

describe('pendingHubProjectReady', () => {
  it('waits for the Hub to be signed in and reached', () => {
    const input = { pendingProjectId: 'billing', projects };
    expect(
      pendingHubProjectReady({ ...input, hubs: [hub('signed_out')], gateway: gateway({}) }),
    ).toBe(false);
    // Signed in again, the gateway has not reached the Hub yet.
    expect(pendingHubProjectReady({ ...input, hubs: [hub('ok')], gateway: gateway({}) })).toBe(
      false,
    );
    expect(
      pendingHubProjectReady({ ...input, hubs: [hub('ok')], gateway: gateway({ billing: 'ok' }) }),
    ).toBe(true);
    expect(
      pendingHubProjectReady({ ...input, hubs: null, gateway: gateway({ billing: 'ok' }) }),
    ).toBe(false);
  });
});

describe('verifyProjectHub', () => {
  it('takes the verified status', async () => {
    const verify = vi.fn().mockResolvedValue({ hub: hub('signed_out') });
    const out = await verifyProjectHub([hub('ok')], projects[2], verify);
    expect(verify).toHaveBeenCalledWith('h1');
    expect(out[0].status).toBe('signed_out');
  });

  it('counts a Hub that does not answer in time as offline', async () => {
    vi.useFakeTimers();
    const pending = verifyProjectHub([hub('ok')], projects[2], () => new Promise(() => {}), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending)[0].status).toBe('unreachable');
  });

  it('skips local projects and Hubs already known to be signed out', async () => {
    const verify = vi.fn();
    await verifyProjectHub([hub('ok')], projects[0], verify);
    await verifyProjectHub([hub('signed_out')], projects[2], verify);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('loadDesktopStartupChoice', () => {
  const api = (status: RemoteHubWire['status']) => ({
    listRemoteHubs: vi.fn().mockResolvedValue({ available: true, hubs: [hub('ok')] }),
    listHubGatewayProjects: vi.fn().mockResolvedValue({
      projects: [{ projectId: 'billing', status: 'unknown', hub: 'hub.acme.dev' }],
    }),
    verifyRemoteHub: vi.fn().mockResolvedValue({ hub: hub(status) }),
  });

  it('verifies the last Hub project and falls back when its key was revoked', async () => {
    noteProjectShown('scripts');
    noteProjectShown('site');
    // The project shown last is local: it opens as it is.
    expect(await loadDesktopStartupChoice(projects, null, api('signed_out'))).toEqual({
      kind: 'open',
      projectId: 'site',
    });

    writePendingHubProject('billing');
    expect(await loadDesktopStartupChoice(projects, null, api('signed_out'))).toEqual({
      kind: 'fallback',
      projectId: 'site',
      pendingProjectId: 'billing',
      marker: 'signed_out',
    });
  });

  it('finds the last Hub project on a cold start where its Hub listed no agents', async () => {
    noteProjectShown('site');
    noteProjectShown('billing');
    const cold = projects.map((p) => (p.remoteLink ? { ...p, agents: [] } : p));
    const deps = api('unreachable');
    deps.verifyRemoteHub.mockRejectedValue(
      Object.assign(new Error('down'), { code: 'unreachable' }),
    );
    // The stored agent is missing from the list, so App passes none.
    expect(await loadDesktopStartupChoice(cold, null, deps)).toEqual({
      kind: 'fallback',
      projectId: 'site',
      pendingProjectId: 'billing',
      marker: 'offline',
    });
  });

  it('keeps the recency it started with while the Hub checks run', async () => {
    noteProjectShown('scripts');
    noteProjectShown('site');
    noteProjectShown('billing');
    const deps = api('signed_out');
    // The window shows a placeholder project during the checks.
    deps.listRemoteHubs.mockImplementation(async () => {
      noteProjectShown('scripts');
      return { available: true, hubs: [hub('ok')] };
    });
    expect(await loadDesktopStartupChoice(projects, null, deps)).toMatchObject({
      kind: 'fallback',
      projectId: 'site',
      pendingProjectId: 'billing',
    });
  });

  it('takes the project shown last, not the stored agent, as the last project', async () => {
    // Chat in local 'scripts', then the Board of Hub project 'billing': the
    // switch keeps the active agent in 'scripts'.
    const withOwnAgents: StartupProject[] = [
      { id: 'scripts', agents: [{ id: 'a-scripts' }] },
      { id: 'site', agents: [{ id: 'a-site' }] },
      { ...projects[2], agents: [{ id: 'a-billing' }] },
    ];
    noteProjectShown('site');
    noteProjectShown('scripts');
    noteProjectShown('billing');
    expect(await loadDesktopStartupChoice(withOwnAgents, 'a-scripts', api('signed_out'))).toEqual({
      kind: 'fallback',
      projectId: 'scripts',
      pendingProjectId: 'billing',
      marker: 'signed_out',
    });
  });

  it('skips the choice for a session link and drops an earlier pending project', () => {
    writePendingHubProject('billing');
    expect(launchChoiceApplies(false)).toBe(true);
    expect(readPendingHubProject()).toBe('billing');
    expect(launchChoiceApplies(true)).toBe(false);
    expect(readPendingHubProject()).toBeNull();
  });

  it('applies nothing when the person picks a project during the Hub checks', async () => {
    noteProjectShown('site');
    noteProjectShown('billing');
    let answer: (v: { hub: RemoteHubWire }) => void = () => {};
    const deps = api('signed_out');
    deps.verifyRemoteHub.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const pendingChoice = loadDesktopStartupChoice(projects, null, deps);
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.verifyRemoteHub).toHaveBeenCalled();
    // The window is usable: the person opens a local project meanwhile.
    noteProjectChoice();
    answer({ hub: hub('signed_out') });
    const choice = await pendingChoice;
    expect(choice).toEqual({ kind: 'superseded' });
    expect(launchSelection(choice, { projects, storedAgentId: null, viewProjectId: null })).toEqual(
      { keep: true },
    );
    expect(readPendingHubProject()).toBeNull();
  });

  it('falls back when the gateway learned a sign-out the saved record does not show yet', async () => {
    noteProjectShown('site');
    noteProjectShown('billing');
    const deps = api('ok');
    // The Hub rejected the key over the live connection; the saved record
    // still reads ok because it is updated after the status is published.
    deps.listHubGatewayProjects.mockResolvedValue({
      projects: [
        {
          projectId: 'billing',
          status: 'signed_out',
          hub: 'hub.acme.dev',
          rejectedSignIns: ['h1'],
        },
      ],
    });
    expect(await loadDesktopStartupChoice(projects, null, deps)).toEqual({
      kind: 'fallback',
      projectId: 'site',
      pendingProjectId: 'billing',
      marker: 'signed_out',
    });
    expect(deps.verifyRemoteHub).not.toHaveBeenCalled();
  });

  it('reopens the remembered Hub project once its Hub is signed in', async () => {
    writePendingHubProject('billing');
    seedHubGatewayStatuses(
      [{ projectId: 'billing', status: 'ok', hub: 'hub.acme.dev' }],
      hubGatewaySeedToken(),
    );
    const deps = api('ok');
    deps.listHubGatewayProjects.mockResolvedValue({
      projects: [{ projectId: 'billing', status: 'ok', hub: 'hub.acme.dev' }],
    });
    expect(await loadDesktopStartupChoice(projects, 'dev', deps)).toEqual({
      kind: 'open',
      projectId: 'billing',
      restored: true,
    });
    expect(deps.verifyRemoteHub).not.toHaveBeenCalled();
  });
});

describe('recency and pending storage', () => {
  it('keeps the most recent first without repeats', () => {
    noteProjectShown('a');
    noteProjectShown('b');
    noteProjectShown('a');
    expect(readRecentProjectIds()).toEqual(['a', 'b']);
  });

  it('remembers and forgets the pending Hub project', () => {
    writePendingHubProject('billing');
    expect(readPendingHubProject()).toBe('billing');
    writePendingHubProject(null);
    expect(readPendingHubProject()).toBeNull();
  });
});

describe('launchSelection', () => {
  const own: StartupProject[] = [
    { id: 'scripts', agents: [{ id: 'a-scripts' }] },
    { id: 'site', agents: [{ id: 'a-site' }, { id: 'a-site-2' }] },
    { id: 'billing', agents: [{ id: 'a-billing' }], remoteLink: projects[2].remoteLink },
  ];
  const ctx = (
    currentView: string,
    storedAgentId: string | null = null,
    viewProjectId: string | null = currentView.includes(':') ? currentView.split(':')[1] : null,
  ) => ({
    projects: own,
    storedAgentId,
    viewProjectId,
  });

  it('opens a recovered pending Hub project on relaunch from the Hub landing page', async () => {
    // An offline launch fell back and remembered 'billing'; now its Hub answers.
    writePendingHubProject('billing');
    seedHubGatewayStatuses(
      [{ projectId: 'billing', status: 'ok', hub: 'hub.acme.dev' }],
      hubGatewaySeedToken(),
    );
    const choice = await loadDesktopStartupChoice(own, 'a-scripts', {
      listRemoteHubs: vi.fn().mockResolvedValue({ available: true, hubs: [hub('ok')] }),
      listHubGatewayProjects: vi.fn().mockResolvedValue({
        projects: [{ projectId: 'billing', status: 'ok', hub: 'hub.acme.dev' }],
      }),
      verifyRemoteHub: vi.fn(),
    });
    expect(choice).toEqual({ kind: 'open', projectId: 'billing', restored: true });
    expect(launchSelection(choice, ctx('hub', 'a-scripts'))).toEqual({
      agentId: 'a-billing',
      pending: null,
      view: 'chat',
    });
    expect(launchSelection(choice, ctx('desktop-setup'))).toMatchObject({ view: 'chat' });
  });

  it('keeps the view and the stored agent for an ordinary last project', () => {
    expect(launchSelection({ kind: 'open', projectId: 'site' }, ctx('hub', 'a-site-2'))).toEqual({
      agentId: 'a-site-2',
      pending: null,
    });
  });

  it('opens the local fallback over the landing page or another project route', () => {
    const fallback = {
      kind: 'fallback' as const,
      projectId: 'site',
      pendingProjectId: 'billing',
      marker: 'signed_out' as const,
    };
    expect(launchSelection(fallback, ctx('hub'))).toEqual({
      agentId: 'a-site',
      pending: 'billing',
      view: 'chat',
    });
    expect(launchSelection(fallback, ctx('kanban:billing'))).toMatchObject({ view: 'chat' });
    expect(launchSelection(fallback, ctx('kanban:site'))).not.toHaveProperty('view');
  });

  it('leaves a restored Wiki of the unavailable Hub project', () => {
    const fallback = {
      kind: 'fallback' as const,
      projectId: 'site',
      pendingProjectId: 'billing',
      marker: 'offline' as const,
    };
    // Wiki keeps its project in its own state, not in the route.
    expect(launchSelection(fallback, ctx('wiki', null, 'billing'))).toEqual({
      agentId: 'a-site',
      pending: 'billing',
      view: 'chat',
    });
    expect(launchSelection({ ...fallback, projectId: null }, ctx('wiki', null, 'billing'))).toEqual(
      { agentId: null, pending: 'billing', view: 'desktop-setup' },
    );
  });

  it('always navigates a fallback, whatever view the window restored', () => {
    const fallback = {
      kind: 'fallback' as const,
      projectId: 'site',
      pendingProjectId: 'billing',
      marker: 'signed_out' as const,
    };
    for (const view of ['chat', 'inbox', 'reminders', 'hub']) {
      expect(launchSelection(fallback, ctx(view))).toMatchObject({ view: 'chat' });
      expect(launchSelection({ ...fallback, projectId: null }, ctx(view, null, null))).toEqual({
        agentId: null,
        pending: 'billing',
        view: 'desktop-setup',
      });
    }
    expect(
      launchSelection({ kind: 'open', projectId: 'billing', restored: true }, ctx('inbox')),
    ).toMatchObject({ agentId: 'a-billing', view: 'chat' });
  });

  it('shows the start screen when there is no local project', () => {
    expect(
      launchSelection(
        { kind: 'fallback', projectId: null, pendingProjectId: 'billing', marker: 'offline' },
        ctx('hub'),
      ),
    ).toEqual({ agentId: null, pending: 'billing', view: 'desktop-setup' });
  });

  it('leaves the usual default alone without a choice or project', () => {
    expect(launchSelection(null, ctx('hub'))).toEqual({});
    expect(launchSelection({ kind: 'open', projectId: null }, ctx('hub'))).toEqual({});
  });

  it('falls back to the most recent local project even when it has no agents', () => {
    const withEmpty: StartupProject[] = [
      { id: 'scripts', agents: [{ id: 'a-scripts' }] },
      { id: 'empty', agents: [] },
      { id: 'billing', agents: [], remoteLink: projects[2].remoteLink },
    ];
    const choice = chooseStartupProject({
      lastProjectId: 'billing',
      projects: withEmpty,
      hubs: [hub('signed_out')],
      gateway: gateway({}),
      recentProjectIds: ['billing', 'empty', 'scripts'],
    });
    expect(choice).toMatchObject({ kind: 'fallback', projectId: 'empty' });
    expect(
      launchSelection(choice, { projects: withEmpty, storedAgentId: null, viewProjectId: null }),
    ).toEqual({ agentId: null, view: 'project-agents:empty', pending: 'billing' });
  });

  it('opens the Agents page of an empty sole local project', () => {
    const sole: StartupProject[] = [
      { id: 'empty', agents: [] },
      { id: 'billing', agents: [], remoteLink: projects[2].remoteLink },
    ];
    const choice = chooseStartupProject({
      lastProjectId: 'billing',
      projects: sole,
      hubs: [hub('ok')],
      gateway: gateway({ billing: 'offline' }),
      recentProjectIds: [],
    });
    expect(choice).toMatchObject({ kind: 'fallback', projectId: 'empty', marker: 'offline' });
    expect(
      launchSelection(choice, { projects: sole, storedAgentId: null, viewProjectId: 'billing' }),
    ).toEqual({ agentId: null, view: 'project-agents:empty', pending: 'billing' });
  });
});
