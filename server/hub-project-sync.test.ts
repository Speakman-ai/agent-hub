import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  detachHubProjectFolder,
  dropHubProjects,
  syncAllHubProjects,
  syncHubProjects,
  type HubProjectSyncDeps,
} from './hub-project-sync.js';
import { ProjectLinkError, type RemoteProjectEntry } from './remote-project-link.js';
import type { RemoteHub } from './remote-hubs.js';
import type { Project } from './types.js';

const HUB: RemoteHub = {
  id: 'hub-1',
  url: 'https://hub.example.com',
  label: 'Example',
  keyId: 'k',
  keyPrefix: 'ahub_x',
  mintedByUs: true,
  user: { id: 'u', email: 'me@example.com', username: null },
  addedAt: '2026-12-01T00:00:00Z',
  lastVerifiedAt: null,
  status: 'ok',
  statusMessage: null,
};

function hubRow(id: string, remoteId: string, extra: Partial<Project> = {}): Project {
  return {
    id,
    name: remoteId,
    cwd: '',
    ahw: `/tmp/${id}`,
    agents: [],
    workInPlace: true,
    remoteLink: {
      hubId: HUB.id,
      hubUrl: HUB.url,
      projectId: remoteId,
      projectName: remoteId,
      gitRemoteName: '',
      linkedAt: '2026-12-01T00:00:00Z',
      gateway: true,
    },
    ...extra,
  };
}

let prevMode: string | undefined;
let projects: Project[];
let entries: RemoteProjectEntry[];
let deps: HubProjectSyncDeps;
let removed: string[];

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  projects = [];
  entries = [];
  removed = [];
  deps = {
    getProjects: () => projects,
    saveProjects: vi.fn(),
    broadcast: vi.fn(),
    idTaken: (id) => projects.some((p) => p.id === id || p.agents.some((a) => a.id === id)),
    buildProject: (row) => ({
      id: row.id,
      name: row.name,
      cwd: row.cwd,
      ahw: `/tmp/${row.id}`,
      agents: [
        {
          id: row.agentId || `${row.id}-dev`,
          name: `${row.name} Dev`,
          engine: row.engine,
          systemPrompt: '',
          heartbeat: { enabled: false, interval: '', prompt: '' },
        },
      ],
    }),
    removeProjectData: (p) => removed.push(p.id),
    busySessionIds: () => [],
    now: () => new Date('2026-12-15T00:00:00Z'),
    listHubs: async () => [HUB],
    listEntries: async () => entries,
    infoOf: async (_hub, entry) => ({
      id: entry.id,
      name: typeof entry.name === 'string' ? entry.name : entry.id,
      source: 'hub',
      hosted: true,
      cloneUrl: null,
      githubRepo: null,
      devAgentId: `${entry.id}-dev`,
    }),
  };
});

afterEach(() => {
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

describe('syncHubProjects', () => {
  it('adds every Hub project as a folderless gateway row', async () => {
    entries = [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
    ];
    const result = await syncHubProjects(deps, HUB.id);
    expect(result.added).toEqual(['alpha', 'beta']);
    expect(projects.map((p) => [p.id, p.name, p.cwd, p.remoteLink?.gateway])).toEqual([
      ['alpha', 'Alpha', '', true],
      ['beta', 'Beta', '', true],
    ]);
    expect(projects[0].agents[0].id).toBe('alpha-dev');
    expect(deps.saveProjects).toHaveBeenCalledTimes(1);
    expect(deps.broadcast).toHaveBeenCalledWith({
      type: 'projects_updated',
      reason: 'hub-project-sync',
    });
  });

  it('skips the Hub system project and projects already in the app', async () => {
    projects = [hubRow('alpha', 'alpha', { cwd: '/code/alpha' })];
    entries = [
      { id: 'alpha', name: 'alpha' },
      { id: '__hub__', kind: 'system' } as RemoteProjectEntry,
    ];
    const result = await syncHubProjects(deps, HUB.id);
    expect(result.added).toEqual([]);
    expect(projects).toHaveLength(1);
    expect(deps.saveProjects).not.toHaveBeenCalled();
  });

  it('removes folderless rows the Hub no longer lists but keeps rows with a folder', async () => {
    projects = [
      hubRow('gone', 'gone'),
      hubRow('worked-on', 'worked-on', { cwd: '/code/worked-on' }),
      hubRow('kept', 'kept'),
    ];
    entries = [{ id: 'kept', name: 'kept' }];
    const result = await syncHubProjects(deps, HUB.id);
    expect(result.removed).toEqual(['gone']);
    expect(removed).toEqual(['gone']);
    expect(projects.map((p) => p.id)).toEqual(['worked-on', 'kept']);
  });

  it('does not remove a row with work in flight', async () => {
    projects = [hubRow('gone', 'gone')];
    deps.busySessionIds = () => ['s1'];
    const result = await syncHubProjects(deps, HUB.id);
    expect(result.removed).toEqual([]);
    expect(projects).toHaveLength(1);
  });

  it('leaves rows of other Hubs alone', async () => {
    const other = hubRow('other', 'other');
    other.remoteLink!.hubId = 'hub-2';
    other.remoteLink!.hubUrl = 'https://other.example.com';
    projects = [other];
    await syncHubProjects(deps, HUB.id);
    expect(projects.map((p) => p.id)).toEqual(['other']);
  });

  it('removes nothing when the project list cannot be read', async () => {
    projects = [hubRow('alpha', 'alpha')];
    deps.listEntries = async () => {
      throw new ProjectLinkError('unreachable', 502, 'down');
    };
    await expect(syncHubProjects(deps, HUB.id)).rejects.toMatchObject({ code: 'unreachable' });
    expect(projects).toHaveLength(1);
  });

  it('carries a Hub rename over unless the local name was changed', async () => {
    projects = [hubRow('alpha', 'alpha'), hubRow('beta', 'beta', { name: 'My Beta' })];
    entries = [
      { id: 'alpha', name: 'Alpha 2' },
      { id: 'beta', name: 'Beta 2' },
    ];
    const result = await syncHubProjects(deps, HUB.id);
    expect(result.renamed).toEqual(['alpha', 'beta']);
    expect(projects.map((p) => [p.name, p.remoteLink?.projectName])).toEqual([
      ['Alpha 2', 'Alpha 2'],
      ['My Beta', 'Beta 2'],
    ]);
  });

  it('skips a project whose details fail and adds the rest', async () => {
    entries = [{ id: 'bad' }, { id: 'good' }];
    const infoOf = deps.infoOf!;
    deps.infoOf = async (hub, entry) => {
      if (entry.id === 'bad') throw new ProjectLinkError('unreachable', 502, 'nope');
      return infoOf(hub, entry);
    };
    const result = await syncHubProjects(deps, HUB.id);
    expect(result.added).toEqual(['good']);
    expect(result.skipped).toEqual(['bad']);
  });

  it('refuses a signed-out Hub', async () => {
    deps.listHubs = async () => [{ ...HUB, status: 'signed_out' }];
    await expect(syncHubProjects(deps, HUB.id)).rejects.toMatchObject({ code: 'signed_out' });
  });

  it('suffixes the id when a local project already uses it', async () => {
    projects = [{ id: 'alpha', name: 'Mine', cwd: '/code/mine', ahw: '/tmp/a', agents: [] }];
    entries = [{ id: 'alpha', name: 'Alpha' }];
    await syncHubProjects(deps, HUB.id);
    expect(projects.map((p) => p.id)).toEqual(['alpha', 'alpha-2']);
  });
});

describe('dropHubProjects', () => {
  it('removes the folderless rows of a removed Hub only', async () => {
    projects = [hubRow('a', 'a'), hubRow('b', 'b', { cwd: '/code/b' })];
    expect(await dropHubProjects(deps, HUB)).toEqual(['a']);
    expect(projects.map((p) => p.id)).toEqual(['b']);
  });
});

describe('a Hub removed while one of its projects was busy', () => {
  it('drops the project on a later round once it is idle', async () => {
    projects = [hubRow('a', 'a'), hubRow('b', 'b', { cwd: '/code/b' })];
    let busy = true;
    deps.busySessionIds = () => (busy ? ['s1'] : []);
    expect(await dropHubProjects(deps, HUB)).toEqual([]);
    expect(projects.map((p) => p.id)).toEqual(['a', 'b']);

    // The sign-in is gone now; the periodic round still finds the row.
    deps.listHubs = async () => [];
    await syncAllHubProjects(deps);
    expect(projects.map((p) => p.id)).toEqual(['a', 'b']);

    busy = false;
    await syncAllHubProjects(deps);
    expect(projects.map((p) => p.id)).toEqual(['b']);
    expect(removed).toEqual(['a']);
  });

  it('leaves rows of Hubs that are still signed in', async () => {
    projects = [hubRow('a', 'a')];
    entries = [{ id: 'a', name: 'a' }];
    await syncAllHubProjects(deps);
    expect(projects.map((p) => p.id)).toEqual(['a']);
  });
});

describe('detachHubProjectFolder', () => {
  it('clears the folder and keeps the Hub link', async () => {
    const p = hubRow('a', 'a', { cwd: '/code/a' });
    p.remoteLink!.gitRemoteName = 'origin';
    projects = [p];
    const out = await detachHubProjectFolder(deps, p);
    expect(out.cwd).toBe('');
    expect(out.remoteLink?.gateway).toBe(true);
    expect(out.remoteLink?.gitRemoteName).toBe('');
    expect(deps.saveProjects).toHaveBeenCalled();
  });

  it('refuses while a Local session is working', async () => {
    const p = hubRow('a', 'a', { cwd: '/code/a' });
    deps.busySessionIds = () => ['s1'];
    await expect(detachHubProjectFolder(deps, p)).rejects.toMatchObject({
      code: 'sessions_busy',
    });
    expect(p.cwd).toBe('/code/a');
  });

  it('refuses a project that is not on a Hub', async () => {
    const p: Project = { id: 'x', name: 'x', cwd: '/code/x', ahw: '/tmp/x', agents: [] };
    await expect(detachHubProjectFolder(deps, p)).rejects.toMatchObject({
      code: 'not_hub_project',
    });
  });
});
